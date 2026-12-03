import * as path from "path";
import * as vscode from "vscode";
import type { MergeFromWebview, MergeInit, MergeSideLabel, MergeToWebview } from "../shared/mergeProtocol";
import type { ConflictSide } from "../shared/protocol";
import { GitError, type Git } from "./git";
import { Highlighter } from "./highlighter";
import { keyOf } from "./repoTracker";
import { mergeChunks } from "./threeWayMerge";

/**
 * 仿 WebStorm 的合并窗口（Merge Revisions）：编辑器区的 webview 标签页，
 * 左「你的改动」/ 中「结果」/ 右「传入的改动」三栏对齐显示，按改动块用 >> / << 接受、✕ 忽略。
 * 点「应用」时把结果写回工作区文件并 git add。
 */

export interface MergeToolRequest {
    root: string;
    /** 仓库内的相对路径 */
    file: string;
    /** 左栏（你的改动）取暂存区第几阶段：合并时是 2（ours），变基时是 3 */
    mineStage: 2 | 3;
    labels: Record<ConflictSide, MergeSideLabel>;
    /** 双方新增：没有第 1 阶段（共同祖先） */
    noBase: boolean;
}

export interface MergeToolHost {
    /** 整个文件用某一边并标记为已解决 */
    acceptSide(root: string, file: string, side: ConflictSide): Promise<void>;
    /** 改用 VS Code 内置合并编辑器打开 */
    openBuiltin(root: string, file: string): Promise<void>;
    refresh(): void;
}

interface Session {
    panel: vscode.WebviewPanel;
    request: MergeToolRequest;
    /** 结果末尾是否带换行（沿用左栏版本） */
    finalNewline: boolean;
}

/** 按 \n 拆行（去掉行尾 \r），末尾换行单独记下，不算一行空行 */
function splitLines(buf: Buffer): { lines: string[]; finalNewline: boolean } {
    const text = buf.toString("utf8");
    if (!text) {
        return { lines: [], finalNewline: false };
    }
    const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
    const finalNewline = lines[lines.length - 1] === "";
    if (finalNewline) {
        lines.pop();
    }
    return { lines, finalNewline };
}

function errorText(e: unknown): string {
    return e instanceof GitError ? e.message : e instanceof Error ? e.message : String(e);
}

export class MergeTool implements vscode.Disposable {
    private readonly sessions = new Map<string, Session>();

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly git: Git,
        private readonly host: MergeToolHost
    ) {}

    dispose(): void {
        for (const s of [...this.sessions.values()]) {
            s.panel.dispose();
        }
    }

    /** 打开冲突文件的合并窗口；同一个文件已经打开时切过去（保留已做的选择） */
    async open(request: MergeToolRequest): Promise<void> {
        const key = `${keyOf(request.root)}|${request.file}`;
        const existing = this.sessions.get(key);
        if (existing) {
            existing.request = request;
            existing.panel.reveal();
            return;
        }
        const webRoot = vscode.Uri.joinPath(this.extensionUri, "out", "web");
        const panel = vscode.window.createWebviewPanel(
            "gitPanel.merge",
            `合并：${path.basename(request.file)}`,
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [webRoot, vscode.Uri.joinPath(this.extensionUri, "media")],
            }
        );
        panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "icon.svg");
        const session: Session = { panel, request, finalNewline: true };
        this.sessions.set(key, session);
        panel.onDidDispose(() => this.sessions.delete(key));
        panel.webview.onDidReceiveMessage((m: MergeFromWebview) => this.onMessage(session, m));
        panel.webview.html = this.html(panel.webview);
    }

    private post(session: Session, message: MergeToWebview): void {
        void session.panel.webview.postMessage(message);
    }

    private async onMessage(session: Session, m: MergeFromWebview): Promise<void> {
        const { root, file } = session.request;
        try {
            switch (m.type) {
                case "ready":
                case "reload":
                    await this.load(session);
                    return;
                case "apply":
                    await this.apply(session, m.lines, m.unresolved);
                    return;
                case "acceptSide": {
                    const name = session.request.labels[m.side].title;
                    const other = session.request.labels[m.side === "mine" ? "theirs" : "mine"].title;
                    const ok = await vscode.window.showWarningMessage(
                        `整个文件用${name}的版本？`,
                        { modal: true, detail: `${file}\n${other}的所有改动都会丢弃，合并窗口里已做的选择也不保留。` },
                        `用${name}`
                    );
                    if (!ok) {
                        return;
                    }
                    await this.host.acceptSide(root, file, m.side);
                    session.panel.dispose();
                    return;
                }
                case "openBuiltin":
                    session.panel.dispose();
                    await this.host.openBuiltin(root, file);
                    return;
                case "close":
                    session.panel.dispose();
                    return;
            }
        } catch (e) {
            this.post(session, { type: "busy", busy: false });
            this.post(session, { type: "error", message: errorText(e) });
        }
    }

    /** 读出三个版本，算改动块并着色后发给 webview */
    private async load(session: Session): Promise<void> {
        const { root, file, mineStage, noBase, labels } = session.request;
        const conflicts = await this.git.getConflicts(root);
        if (!conflicts.has(file)) {
            this.post(session, { type: "error", message: `${file} 已经不是冲突状态（可能已在别处解决）。` });
            return;
        }
        const theirsStage = mineStage === 2 ? 3 : 2;
        const [baseBuf, mineBuf, theirsBuf] = await Promise.all([
            noBase ? Promise.resolve(Buffer.alloc(0)) : this.git.showFile(root, ":1", file),
            this.git.showFile(root, `:${mineStage}`, file),
            this.git.showFile(root, `:${theirsStage}`, file),
        ]);
        const base = splitLines(baseBuf);
        const mine = splitLines(mineBuf);
        const theirs = splitLines(theirsBuf);
        session.finalNewline = mine.finalNewline || theirs.finalNewline;
        const data: MergeInit = {
            file,
            labels,
            noBase,
            base: base.lines,
            mine: mine.lines,
            theirs: theirs.lines,
            chunks: mergeChunks(base.lines, mine.lines, theirs.lines),
        };
        // 每次新建着色器：取当前的颜色主题和语法，合并窗口不常开，不必常驻
        const colored = await new Highlighter()
            .highlightTexts(file, [base.lines, mine.lines, theirs.lines])
            .catch((e) => {
                console.warn("[git-panel] 合并窗口语法高亮失败", e);
                return undefined;
            });
        if (colored) {
            data.hl = { base: colored.hl[0], mine: colored.hl[1], theirs: colored.hl[2] };
            data.hlStyles = colored.styles;
        }
        this.post(session, { type: "init", data });
    }

    /** 结果写回工作区文件（走编辑器文档，编码和换行符沿用文件原来的），保存后 git add */
    private async apply(session: Session, lines: string[], unresolved: number): Promise<void> {
        const { root, file } = session.request;
        if (unresolved > 0) {
            const ok = await vscode.window.showWarningMessage(
                `还有 ${unresolved} 处改动没有处理，仍然保存并标记为已解决？`,
                { modal: true, detail: "没处理的地方在结果里保留共同祖先（base）的内容，两边在那里的改动都不会进去。" },
                "仍然应用"
            );
            if (!ok) {
                return;
            }
        }
        this.post(session, { type: "busy", busy: true });
        const uri = vscode.Uri.file(path.join(root, file));
        const doc = await vscode.workspace.openTextDocument(uri);
        if (doc.isDirty) {
            const ok = await vscode.window.showWarningMessage(
                `${file} 在编辑器里有未保存的修改，应用后会被合并结果覆盖。`,
                { modal: true },
                "覆盖"
            );
            if (!ok) {
                this.post(session, { type: "busy", busy: false });
                return;
            }
        }
        // 插入的文字会按文档自己的换行符（CRLF / LF）统一
        const text = lines.join("\n") + (session.finalNewline && lines.length ? "\n" : "");
        const edit = new vscode.WorkspaceEdit();
        edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
        if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
            throw new Error(`写入 ${file} 失败`);
        }
        await this.git.exec(root, ["add", "--", file]);
        session.panel.dispose();
        this.host.refresh();

        const remaining = await this.git.getConflicts(root).then((c) => c.size, () => -1);
        if (remaining === 0) {
            const op = await this.git.getOperation(root).catch(() => undefined);
            const cont = "继续";
            const pick = await vscode.window.showInformationMessage(
                op ? `${file} 已解决，冲突已全部解决，可以继续了。` : `${file} 已解决，冲突已全部解决。`,
                ...(op ? [cont] : [])
            );
            if (pick === cont) {
                await vscode.commands.executeCommand("gitPanel.continueOperation");
            }
        } else {
            vscode.window.setStatusBarMessage(`$(check) ${file} 已解决${remaining > 0 ? `，还有 ${remaining} 个冲突文件` : ""}`, 5000);
        }
    }

    private html(webview: vscode.Webview): string {
        const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join("");
        const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "web", "webview", "merge.js"));
        const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "merge.css"));
        return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>合并</title>
</head>
<body>
<div id="app"><div class="m-loading">正在读取冲突文件…</div></div>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    }
}
