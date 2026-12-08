import * as path from "path";
import * as vscode from "vscode";
import type {
    ChangedFile,
    ConflictKind,
    DetailsPayload,
    ExtensionMessage,
    FileDiff,
    Operation,
    PathDir,
    PathMatch,
    Refs,
    WebviewMessage,
} from "../shared/protocol";
import { kEmptyTree, kUncommitted, kWorkingTree, parseBranchCompareKey } from "../shared/protocol";
import { getGitRepository, type Actions } from "./actions";
import { cancelCommitAi, pickCommitAi } from "./commitAi";
import { GitError, type Git } from "./git";
import { Highlighter } from "./highlighter";
import { keyOf, type RepoTracker } from "./repoTracker";
import { kRevisionScheme, openPanelDiff, revisionUri, workingUriOf } from "./revisionContent";

/** 路径下拉用的索引：已跟踪文件、其中的目录、每个目录的下一层（"" 为根目录） */
interface PathIndex {
    files: string[];
    dirs: string[];
    children: Map<string, PathDir>;
}

/**
 * 底部面板里的 Log 视图（WebviewView）。
 * 负责把 webview 的请求翻译成 git 调用，并在仓库切换、仓库状态变化时推送更新。
 */
export class LogViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    static readonly viewId = "gitPanel.log";

    private view?: vscode.WebviewView;
    private readonly disposables: vscode.Disposable[] = [];
    private refsSignature = "";
    private refreshTimer?: NodeJS.Timeout;
    private watcher?: vscode.Disposable;
    private watchedRoot?: string;
    /** webview 脚本已就绪（收到 ready） */
    private ready = false;
    /** webview 未就绪时暂存的「显示历史」请求 */
    private pendingHistory?: { root: string; path: string; follow: boolean };
    /** webview 未就绪时暂存的「定位冲突文件」请求 */
    private pendingConflicts = false;
    /**
     * 每个仓库在当前这次合并 / 变基步骤里出现过的冲突文件，用来在解决后仍显示「已解决」。
     * id 区分操作和变基的每一步，换了就重新记录。只存在内存里，重启 VS Code 后从头记。
     */
    private readonly conflictHistory = new Map<string, { id: string; kinds: Map<string, ConflictKind> }>();
    /** 面板当前显示的仓库和路径过滤（取自最近一次首页日志请求） */
    private shown?: { root: string; path: string };
    private readonly highlighter = new Highlighter();
    /** 路径下拉用的已跟踪文件 / 目录列表和目录树；打开路径下拉时重新取 */
    private readonly pathIndex = new Map<string, PathIndex>();
    /**
     * 每个仓库最近一次与 webview 对齐过的提交信息（key 为 keyOf(root)）。内置 git 扩展的输入框没有变化事件，
     * 面板可见时每秒比对一次，在源代码管理那边改了（含 AI 生成）才推给 webview。
     */
    private readonly commitMsgSynced = new Map<string, string>();
    private readonly commitMsgTimer = setInterval(() => this.syncCommitMessage(), 1000);

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly git: Git,
        private readonly tracker: RepoTracker,
        private readonly memento: vscode.Memento,
        private readonly getActions: () => Actions,
        private readonly onRefs: (refs: Refs | undefined) => void
    ) {
        this.disposables.push(
            tracker.onDidChange(() => {
                this.postState();
                this.syncCommitMessage(true);
                this.refsSignature = "";
                void this.pushRefs();
                this.watchCurrent();
            }),
            tracker.onDidChangeRepoState((root) => {
                if (keyOf(root) === this.tracker.current) {
                    this.scheduleRefresh();
                }
            }),
            // 内嵌对比的语法高亮跟随颜色主题和语言扩展
            vscode.window.onDidChangeActiveColorTheme(() => this.resetHighlight(false)),
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (
                    e.affectsConfiguration("workbench.colorTheme") ||
                    e.affectsConfiguration("editor.tokenColorCustomizations") ||
                    e.affectsConfiguration("files.associations")
                ) {
                    this.resetHighlight(false);
                }
            }),
            vscode.extensions.onDidChange(() => {
                this.resetHighlight(true);
                void this.postCommitAi();
            }),
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration("gitPanel.commitMessageAI") || e.affectsConfiguration("gitlens.ai.enabled")) {
                    void this.postCommitAi();
                }
            })
        );
        this.watchCurrent();
        void this.pushRefs();
    }

    private resetHighlight(all: boolean): void {
        if (all) {
            this.highlighter.resetAll();
        } else {
            this.highlighter.resetTheme();
        }
        this.post({ type: "highlightReset" });
    }

    dispose(): void {
        this.disposables.forEach((d) => d.dispose());
        this.watcher?.dispose();
        clearTimeout(this.refreshTimer);
        clearInterval(this.commitMsgTimer);
    }

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        const webRoot = vscode.Uri.joinPath(this.extensionUri, "out", "web");
        view.webview.options = {
            enableScripts: true,
            localResourceRoots: [webRoot, vscode.Uri.joinPath(this.extensionUri, "media")],
        };
        view.webview.html = this.html(view.webview);
        view.webview.onDidReceiveMessage((m: WebviewMessage) => this.onMessage(m), undefined, this.disposables);
        view.onDidChangeVisibility(() => {
            if (view.visible) {
                this.refsSignature = "";
                void this.pushRefs();
                this.syncCommitMessage(true);
            }
        }, undefined, this.disposables);
        view.onDidDispose(() => {
            this.view = undefined;
            this.ready = false;
            this.shown = undefined;
        });
    }

    /** 外部触发：分支/提交操作完成、手动刷新 */
    refresh(): void {
        this.scheduleRefresh(0, true);
    }

    /**
     * 显示文件/文件夹历史（path 为空表示整个仓库）。调用前应已把当前仓库切到 root。
     * webview 还没就绪时先暂存，收到 ready 后再发。
     */
    async showHistory(root: string, path: string, follow: boolean): Promise<void> {
        const request = { root, path, follow };
        if (path) {
            this.rememberPath(root, path);
        }
        if (this.view && this.ready) {
            this.post({ type: "showHistory", ...request });
        } else {
            this.pendingHistory = request;
        }
        await vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
    }

    get visible(): boolean {
        return !!this.view?.visible;
    }

    /** 面板可见，且正在显示该仓库、该路径的历史 */
    isShowing(root: string, path: string): boolean {
        return (
            !!this.view?.visible &&
            !!this.shown &&
            keyOf(this.shown.root) === keyOf(root) &&
            this.shown.path === path
        );
    }

    filterLog(branches: string[]): void {
        void vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
        this.post({ type: "filterBranches", branches });
    }

    /** 右侧详情打开两个分支的文件比较 */
    compareBranchFiles(ref: string, base: string): void {
        void vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
        this.post({ type: "compareBranches", ref, base, mode: "both" });
    }

    /** 打开面板并选中「未提交的改动」，冲突文件在文件列表最上方 */
    showConflicts(): void {
        if (this.view && this.ready) {
            this.post({ type: "showConflicts" });
        } else {
            this.pendingConflicts = true;
        }
        void vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
    }

    async loadRefs(root: string): Promise<Refs> {
        const refs = await this.git.getRefs(root);
        return { ...refs, favorites: this.favorites(root) };
    }

    toggleFavorite(root: string, ref: string): void {
        const key = `gitPanel.favorites:${keyOf(root)}`;
        const list = this.memento.get<string[]>(key, []);
        const next = list.includes(ref) ? list.filter((r) => r !== ref) : [...list, ref];
        void this.memento.update(key, next).then(() => {
            this.refsSignature = "";
            void this.pushRefs();
        });
    }

    private favorites(root: string): string[] {
        return this.memento.get<string[]>(`gitPanel.favorites:${keyOf(root)}`, []);
    }

    /** 最近使用的路径过滤，按仓库分开存，新的在前，最多 8 个 */
    private recentPaths(root: string): string[] {
        return this.memento.get<string[]>(`gitPanel.recentPaths:${keyOf(root)}`, []);
    }

    private rememberPath(root: string, p: string): void {
        const clean = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
        if (!clean) {
            return;
        }
        const next = [clean, ...this.recentPaths(root).filter((r) => r !== clean)].slice(0, 8);
        void this.memento.update(`gitPanel.recentPaths:${keyOf(root)}`, next);
    }

    /** 当前编辑器里的文件（Git Panel 打开的 diff 按对应的工作区文件），相对 root；不在这个仓库里时返回 undefined */
    private currentEditorPath(root: string): string | undefined {
        const uri = vscode.window.activeTextEditor?.document.uri;
        const file = uri?.scheme === "file" ? uri : uri?.scheme === kRevisionScheme ? workingUriOf(uri) : undefined;
        if (!file || file.scheme !== "file") {
            return undefined;
        }
        const rel = path.relative(root, file.fsPath);
        return !rel || rel.startsWith("..") || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join("/");
    }

    /** 重新取已跟踪文件，推出其中的所有目录，并按目录分好下一层（目录树按层取用） */
    private async loadPathIndex(root: string): Promise<PathIndex> {
        const out = await this.git.exec(root, ["ls-files", "-z"]);
        // 冲突中的文件会按 stage 重复列出，去重
        const files = [...new Set(out.split("\0").filter(Boolean))];
        const tree = new Map<string, { dirs: Set<string>; files: string[] }>();
        const node = (dir: string) => {
            let n = tree.get(dir);
            if (!n) {
                n = { dirs: new Set(), files: [] };
                tree.set(dir, n);
            }
            return n;
        };
        node("");
        for (const f of files) {
            let parent = "";
            const parts = f.split("/");
            for (const name of parts.slice(0, -1)) {
                node(parent).dirs.add(name);
                parent = parent ? `${parent}/${name}` : name;
                node(parent);
            }
            node(parent).files.push(parts[parts.length - 1]);
        }
        const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
        const children = new Map<string, PathDir>();
        for (const [dir, n] of tree) {
            children.set(dir, { dirs: [...n.dirs].sort(byName), files: n.files.sort(byName) });
        }
        const index: PathIndex = { files, dirs: [...tree.keys()].filter(Boolean), children };
        this.pathIndex.set(keyOf(root), index);
        return index;
    }

    /** 取这些目录的下一层；不存在的目录给空 */
    private pathTree(index: PathIndex, dirs: string[]): Record<string, PathDir> {
        const out: Record<string, PathDir> = {};
        for (const d of dirs) {
            out[d] = index.children.get(d) ?? { dirs: [], files: [] };
        }
        return out;
    }

    /** 打开路径下拉：刷新文件列表，取根目录及定位路径各级上层目录的下一层，并标出最近使用的哪些是目录 */
    private async pathOptions(root: string, reveal: string): Promise<void> {
        const current = this.currentEditorPath(root);
        let index: PathIndex;
        try {
            index = await this.loadPathIndex(root);
        } catch (e) {
            console.warn("[git-panel] 读取已跟踪文件失败", e);
            index = { files: [], dirs: [], children: new Map([["", { dirs: [], files: [] }]]) };
        }
        const fileSet = new Set(index.files);
        const recent = this.recentPaths(root).map((p) => ({ path: p, dir: !fileSet.has(p) }));
        // 有路径过滤时定位到它，否则定位到当前编辑器的文件；不在已跟踪文件里的不定位
        const target = [reveal.trim().replace(/\/+$/, ""), current ?? ""].find((p) => p && (fileSet.has(p) || index.children.has(p)));
        const dirs = [""];
        if (target) {
            const parts = target.split("/");
            for (let i = 1; i < parts.length; i++) {
                dirs.push(parts.slice(0, i).join("/"));
            }
            if (index.children.has(target)) {
                dirs.push(target);
            }
        }
        this.post({ type: "pathOptions", root, current, recent, tree: this.pathTree(index, dirs), reveal: target });
    }

    /** 模糊查找：文件名 / 目录名命中优先，其次整条路径包含，最后按字符顺序出现（类似 Ctrl+P）；最多 50 条 */
    private async searchPaths(root: string, query: string): Promise<PathMatch[]> {
        const q = query.trim().toLowerCase().replace(/\\/g, "/").replace(/^\.?\/+/, "");
        if (!q) {
            return [];
        }
        const index = this.pathIndex.get(keyOf(root)) ?? (await this.loadPathIndex(root));
        const scored: { m: PathMatch; score: number }[] = [];
        const score = (p: string): number | undefined => {
            const lp = p.toLowerCase();
            const base = lp.slice(lp.lastIndexOf("/") + 1);
            if (base === q || lp === q) {
                return 0;
            }
            if (base.startsWith(q)) {
                return 1;
            }
            if (base.includes(q)) {
                return 2;
            }
            if (lp.startsWith(q)) {
                return 3;
            }
            if (lp.includes(q)) {
                return 4;
            }
            // 按顺序出现即可（s/pay → src/payment.ts）
            let k = 0;
            for (let i = 0; i < lp.length && k < q.length; i++) {
                if (lp[i] === q[k]) {
                    k++;
                }
            }
            return k === q.length ? 5 : undefined;
        };
        for (const [list, dir] of [[index.dirs, true], [index.files, false]] as const) {
            for (const p of list) {
                const s = score(p);
                if (s !== undefined) {
                    scored.push({ m: { path: p, dir }, score: s });
                }
            }
        }
        scored.sort((a, b) => a.score - b.score || a.m.path.length - b.m.path.length || a.m.path.localeCompare(b.m.path));
        return scored.slice(0, 50).map((s) => s.m);
    }

    private currentRoot(): string | undefined {
        return this.tracker.currentInfo()?.root;
    }

    private post(message: ExtensionMessage): void {
        void this.view?.webview.postMessage(message);
    }

    /** 告诉 webview ✨ 将用哪个 AI 生成提交信息 */
    private async postCommitAi(): Promise<void> {
        if (this.ready) {
            this.post({ type: "commitAi", label: await this.getActions().commitAiLabel() });
        }
    }

    /** 把当前仓库源代码管理输入框的内容推给 webview：变了才发；force 时总发（webview 刚就绪、切换了仓库、面板重新显示） */
    private syncCommitMessage(force = false): void {
        const root = this.currentRoot();
        if (!root || !this.ready || !this.view?.visible) {
            return;
        }
        const repo = getGitRepository(root);
        if (!repo) {
            return;
        }
        const value = repo.inputBox.value;
        const key = keyOf(root);
        if (!force && this.commitMsgSynced.get(key) === value) {
            return;
        }
        this.commitMsgSynced.set(key, value);
        this.post({ type: "commitMessage", root, value });
    }

    private postState(): void {
        this.post({
            type: "state",
            repos: this.tracker.list,
            current: this.currentRoot() ?? null,
            pinned: this.tracker.pinned,
        });
    }

    private scheduleRefresh(delay = 300, force = false): void {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => {
            if (force) {
                this.refsSignature = "";
            }
            void this.pushRefs(force);
        }, delay);
    }

    /** 读取分支信息；有变化才推给 webview（webview 收到后自行刷新日志） */
    private async pushRefs(force = false): Promise<void> {
        const root = this.currentRoot();
        if (!root) {
            this.onRefs(undefined);
            return;
        }
        try {
            const refs = await this.loadRefs(root);
            if (root !== this.currentRoot()) {
                return;
            }
            this.onRefs(refs);
            const signature = JSON.stringify(refs);
            if (signature === this.refsSignature && !force) {
                return;
            }
            this.refsSignature = signature;
            this.post({ type: "refs", root, refs });
        } catch (e) {
            this.onRefs(undefined);
            this.post({ type: "error", message: errorMessage(e) });
        }
    }

    /** 监听当前仓库 .git 下的 HEAD/refs，覆盖不在内置 Git 扩展管理范围内的仓库 */
    private watchCurrent(): void {
        const root = this.currentRoot();
        if (root === this.watchedRoot) {
            return;
        }
        this.watcher?.dispose();
        this.watcher = undefined;
        this.watchedRoot = root;
        if (!root) {
            return;
        }
        void this.git.gitDirs(root).then((dirs) => {
            if (root !== this.watchedRoot) {
                return;
            }
            const watchers = dirs.map((dir) => {
                const w = vscode.workspace.createFileSystemWatcher(
                    new vscode.RelativePattern(
                        vscode.Uri.file(dir),
                        "{HEAD,ORIG_HEAD,MERGE_HEAD,CHERRY_PICK_HEAD,REVERT_HEAD,packed-refs,refs/**,logs/refs/stash,rebase-merge/**,rebase-apply/**}"
                    )
                );
                const on = () => this.scheduleRefresh();
                w.onDidChange(on);
                w.onDidCreate(on);
                w.onDidDelete(on);
                return w;
            });
            this.watcher = vscode.Disposable.from(...watchers);
        }, () => undefined);
    }

    private async onMessage(m: WebviewMessage): Promise<void> {
        const root = this.currentRoot();
        try {
            switch (m.type) {
                case "ready": {
                    this.ready = true;
                    this.postState();
                    const pending = this.pendingHistory;
                    this.pendingHistory = undefined;
                    if (pending && keyOf(pending.root) === this.tracker.current) {
                        this.post({ type: "showHistory", ...pending });
                    }
                    if (this.pendingConflicts) {
                        this.pendingConflicts = false;
                        this.post({ type: "showConflicts" });
                    }
                    this.refsSignature = "";
                    this.syncCommitMessage(true);
                    void this.postCommitAi();
                    await this.pushRefs(true);
                    return;
                }
                case "selectRepo":
                    this.tracker.select(m.root);
                    return;
                case "setPinned":
                    this.tracker.setPinned(m.pinned);
                    return;
                case "refresh":
                    this.scheduleRefresh(0, true);
                    return;
                case "fetch":
                    await this.getActions().fetch();
                    return;
                case "toggleFavorite":
                    if (root) {
                        this.toggleFavorite(root, m.ref);
                    }
                    return;
                case "branchAction":
                    await this.getActions().branchAction(m.action, m.ref, m.remote, m.followCheckout);
                    return;
                case "commitAction":
                    await this.getActions().commitAction(m.action, m.hash, m.subject);
                    return;
                case "squashCommits":
                    await this.getActions().squashCommits(m.oldest, m.newest);
                    return;
                case "stashAction":
                    await this.getActions().stashAction(m.action, m.ref, m.hash);
                    return;
                case "tagAction":
                    await this.getActions().tagAction(m.action, m.name);
                    return;
                case "operationAction":
                    await this.getActions().operationAction(m.action);
                    return;
                case "workingAction":
                    await this.getActions().workingAction(m.action);
                    return;
                case "workingFilesAction":
                    await this.getActions().workingFilesAction(m.action, m.paths, m.dirs ?? []);
                    return;
                case "setCommitMessage": {
                    const repo = getGitRepository(m.root);
                    if (repo) {
                        repo.inputBox.value = m.value;
                    }
                    this.commitMsgSynced.set(keyOf(m.root), m.value);
                    return;
                }
                case "commitWithMessage": {
                    const ok = await this.getActions().commitWithMessage(m.paths, m.message, m.push).catch((e) => {
                        void vscode.window.showErrorMessage(`提交失败：${String(e)}`);
                        return false;
                    });
                    if (root) {
                        if (ok) {
                            // 提交成功：两边的提交信息都清空
                            const repo = getGitRepository(root);
                            if (repo) {
                                repo.inputBox.value = "";
                            }
                            this.commitMsgSynced.set(keyOf(root), "");
                        }
                        this.post({ type: "commitDone", root, ok });
                    }
                    return;
                }
                case "generateCommitMessage": {
                    if (!root) {
                        return;
                    }
                    this.post({ type: "commitGenerating", root, busy: true });
                    let used: string | undefined;
                    try {
                        used = await this.getActions().generateCommitMessage(m.paths, () => this.syncCommitMessage());
                    } finally {
                        // 不管生成成功与否都把输入框当前内容推一次，面板以它为准
                        this.post({ type: "commitGenerating", root, busy: false });
                        this.syncCommitMessage(true);
                        void this.postCommitAi();
                    }
                    if (used === "lingma" || used === "gitlens") {
                        // 这两个会把左侧切到源代码管理，生成完把焦点拉回面板的输入框
                        void vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
                    }
                    return;
                }
                case "pickCommitAi":
                    await pickCommitAi();
                    return;                case "cancelCommitAi":
                    cancelCommitAi();
                    return;
                case "openConflict":
                    await this.getActions().openConflict(m.path);
                    return;
                case "resolveConflicts":
                    await this.getActions().resolveConflicts(m.paths, m.side);
                    return;
                case "markResolved":
                    await this.getActions().markResolved(m.path);
                    return;
            }

            if (!root) {
                return;
            }
            switch (m.type) {
                case "pathOptions":
                    await this.pathOptions(root, m.reveal);
                    return;
                case "listDirs": {
                    const index = this.pathIndex.get(keyOf(root)) ?? (await this.loadPathIndex(root));
                    this.post({ type: "pathTree", root, tree: this.pathTree(index, m.dirs) });
                    return;
                }
                case "searchPaths":
                    this.post({ type: "pathResults", root, requestId: m.requestId, items: await this.searchPaths(root, m.query) });
                    return;
                case "rememberPath":
                    this.rememberPath(root, m.path);
                    return;
                case "loadLog": {
                    if (m.skip === 0) {
                        this.shown = { root, path: m.filter.path.trim() };
                    }
                    const pageSize = vscode.workspace.getConfiguration("gitPanel").get<number>("pageSize", 300);
                    const head = await this.git.getHead(root);
                    const { commits, hasMore } = await this.git.getLog(root, m.filter, m.skip, pageSize, !!head.head);
                    this.post({ type: "log", root, requestId: m.requestId, skip: m.skip, commits, hasMore });
                    return;
                }
                case "loadDetails":
                    await this.loadDetails(root, m.hashes, m.stash);
                    return;
                case "openDiff":
                    await this.openDiff(root, m.from, m.to, m.file, m.preserveFocus);
                    return;
                case "loadFileDiff": {
                    const s = diffSides(m.from, m.to, m.file);
                    const diff = await this.git
                        .getFileDiff(root, s.leftRef, s.leftPath, s.rightRef, s.rightPath)
                        .catch((e): FileDiff => ({ lines: [], error: errorMessage(e) }));
                    // 高亮失败不影响显示差异，只是不着色
                    await this.highlighter
                        .highlight(s.rightRef ? s.rightPath : s.leftPath, diff)
                        .catch((e) => console.warn("[git-panel] 内嵌对比语法高亮失败", e));
                    this.post({ type: "fileDiff", root, key: m.key, diff });
                    return;
                }
                case "compareWithBranch":
                    await this.getActions().compareFileWithBranch(root, m.path);
                    return;
                case "compareWithWorking": {
                    const working = vscode.Uri.file(path.join(root, m.workingPath));
                    try {
                        await vscode.workspace.fs.stat(working);
                    } catch {
                        void vscode.window.showWarningMessage(`工作区中不存在 ${m.workingPath}`);
                        return;
                    }
                    const title = `${path.basename(m.workingPath)} (${m.ref.slice(0, 8)} ↔ 工作区)`;
                    await openPanelDiff(revisionUri(root, m.ref, m.path), working, title);
                    return;
                }
                case "openWorkingFile": {
                    const uri = vscode.Uri.file(path.join(root, m.path));
                    try {
                        await vscode.workspace.fs.stat(uri);
                        const doc = await vscode.workspace.openTextDocument(uri);
                        const pos = m.line ? doc.validatePosition(new vscode.Position(m.line - 1, 0)) : undefined;
                        await vscode.window.showTextDocument(doc, {
                            preview: true,
                            selection: pos && new vscode.Range(pos, pos),
                        });
                    } catch {
                        void vscode.window.showWarningMessage(`工作区中不存在 ${m.path}`);
                    }
                    return;
                }
            }
        } catch (e) {
            if (m.type === "loadLog") {
                // 让 webview 结束加载状态
                this.post({ type: "log", root: root ?? "", requestId: m.requestId, skip: m.skip, commits: [], hasMore: false });
            }
            this.post({ type: "error", message: errorMessage(e) });
        }
    }

    private async loadDetails(root: string, hashes: string[], stash = false): Promise<void> {
        let payload: DetailsPayload;
        if (hashes[0] === kUncommitted) {
            const [files, op] = await Promise.all([
                this.git.getWorkingChanges(root),
                this.git.getOperation(root).catch(() => undefined),
            ]);
            payload = { hashes, from: "HEAD", to: kWorkingTree, files: this.withResolvedConflicts(root, op, files) };
            this.post({ type: "details", root, payload });
            return;
        }
        const compare = parseBranchCompareKey(hashes[0]);
        if (compare) {
            // 用解析出的哈希而不是分支名，打开的 diff 不会因为分支之后移动而变化
            const tip = (rev: string) => this.git.exec(root, ["rev-parse", "--verify", `${rev}^{commit}`]).then((s) => s.trim());
            const [baseHash, refHash] = await Promise.all([tip(compare.base), tip(compare.ref)]);
            const mergeBase = await this.git.exec(root, ["merge-base", baseHash, refHash]).then(
                (s) => s.trim() || undefined,
                () => undefined
            );
            // both：两端直接对比 B → A；ref / base：从分叉点到 A / B（同 MR 的 Files changed）。
            // 没有共同祖先时只能两端直接对比，ref / base 退化为 B → A / A → B
            const [from, to] =
                compare.mode === "both" || !mergeBase
                    ? compare.mode === "base"
                        ? [refHash, baseHash]
                        : [baseHash, refHash]
                    : [mergeBase, compare.mode === "ref" ? refHash : baseHash];
            // 每个文件是哪边改的：分别取两边自分叉点以来改过的路径（含重命名前的路径）
            const changedPaths = async (end: string) => {
                const set = new Set<string>();
                for (const f of await this.git.getChangedFiles(root, mergeBase!, end)) {
                    set.add(f.path);
                    if (f.oldPath) {
                        set.add(f.oldPath);
                    }
                }
                return set;
            };
            const [files, refSide, baseSide] = await Promise.all([
                this.git.getChangedFiles(root, from, to),
                mergeBase ? changedPaths(refHash) : undefined,
                mergeBase ? changedPaths(baseHash) : undefined,
            ]);
            const touched = (set: Set<string> | undefined, f: ChangedFile) => !!set && (set.has(f.path) || (!!f.oldPath && set.has(f.oldPath)));
            for (const f of files) {
                const inRef = touched(refSide, f);
                const inBase = touched(baseSide, f);
                f.side = inRef && inBase ? "both" : inRef ? "ref" : inBase ? "base" : undefined;
            }
            payload = { hashes, from, to, files, compare: { ...compare, mergeBase } };
            this.post({ type: "details", root, payload });
            return;
        }
        if (stash) {
            // 已跟踪文件：创建时的提交 → stash；未跟踪文件存放在第三个父提交里
            const commit = await this.git.getCommitDetails(root, hashes[0]);
            const [base, , untracked] = commit.parents;
            const files = await this.git.getChangedFiles(root, base, commit.hash);
            if (untracked) {
                const extra = await this.git.getChangedFiles(root, kEmptyTree, untracked);
                files.push(...extra.map((f) => ({ ...f, untracked: true, rightRef: untracked })));
            }
            payload = { hashes, commit, from: base, to: commit.hash, files };
            this.post({ type: "details", root, payload });
            return;
        }
        if (hashes.length === 2) {
            // webview 按列表顺序传入 [较新, 较旧]
            const [to, from] = hashes;
            payload = { hashes, from, to, files: await this.git.getChangedFiles(root, from, to) };
        } else {
            const commit = await this.git.getCommitDetails(root, hashes[0]);
            const from = commit.parents[0] ?? kEmptyTree;
            payload = {
                hashes,
                commit,
                from,
                to: commit.hash,
                files: await this.git.getChangedFiles(root, from, commit.hash),
            };
        }
        this.post({ type: "details", root, payload });

        if (hashes.length === 1) {
            const branches = await this.git.getContainedIn(root, hashes[0]).catch(() => undefined);
            if (branches) {
                this.post({ type: "containedIn", root, hash: hashes[0], branches });
            }
        }
    }

    /**
     * 记录这次合并 / 变基步骤里出现过的冲突文件，给已解决的标上 resolved；
     * 已解决且与 HEAD 相同（不在改动列表里）的补进列表，标 unchanged，只在冲突分组里显示。
     */
    private withResolvedConflicts(root: string, op: Operation | undefined, files: ChangedFile[]): ChangedFile[] {
        const key = keyOf(root);
        // 没有进行中的操作时（如 stash pop 冲突），只在还有冲突时记录，全部解决后就不再显示
        if (!op && !files.some((f) => f.conflict)) {
            this.conflictHistory.delete(key);
            return files;
        }
        const id = op ? `${op.kind}|${op.detail ?? ""}|${op.progress ?? ""}` : "none";
        let history = this.conflictHistory.get(key);
        if (!history || history.id !== id) {
            history = { id, kinds: new Map() };
            this.conflictHistory.set(key, history);
        }
        for (const f of files) {
            if (f.conflict) {
                history.kinds.set(f.path, f.conflict.kind);
            }
        }
        const byPath = new Map(files.map((f) => [f.path, f]));
        const result = files.map((f): ChangedFile => {
            const kind = !f.conflict && history.kinds.get(f.path);
            return kind ? { ...f, conflict: { kind, resolved: true } } : f;
        });
        for (const [p, kind] of history.kinds) {
            if (!byPath.has(p)) {
                result.push({ status: "M", path: p, conflict: { kind, resolved: true, unchanged: true } });
            }
        }
        return result;
    }

    private async openDiff(root: string, from: string, to: string, file: ChangedFile, preserveFocus = false): Promise<void> {
        const name = path.basename(file.path);
        const options: vscode.TextDocumentShowOptions = { preview: true, preserveFocus };
        if (to === kWorkingTree) {
            const working = vscode.Uri.file(path.join(root, file.path));
            if (file.status === "U") {
                // 未解决的冲突文件：三栏合并
                await this.getActions().openConflict(file.path);
                return;
            }
            if (file.conflict?.unchanged) {
                // 已解决且与 HEAD 相同，没有差异可看，直接打开文件（解决成删除时工作区里没有文件）
                try {
                    await vscode.workspace.fs.stat(working);
                } catch {
                    void vscode.window.showInformationMessage(`${file.path} 已解决，与 HEAD 相同（文件不存在）。`);
                    return;
                }
                await vscode.window.showTextDocument(working, options);
                return;
            }
            const left = revisionUri(root, file.status === "A" ? "" : "HEAD", file.oldPath ?? file.path);
            const right = file.status === "D" ? revisionUri(root, "", file.path) : working;
            await openPanelDiff(left, right, `${name} (HEAD ↔ 工作区)`, options);
            return;
        }
        const { leftRef, leftPath, rightRef, rightPath } = diffSides(from, to, file);
        const left = revisionUri(root, leftRef, leftPath);
        const right = revisionUri(root, rightRef, rightPath);
        const title = `${name} (${leftRef ? leftRef.slice(0, 8) : "新增"} ↔ ${rightRef ? rightRef.slice(0, 8) : "已删除"})`;
        await openPanelDiff(left, right, title, options);
    }

    private html(webview: vscode.Webview): string {
        const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join("");
        const web = (p: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "out", "web", p));
        const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "log.css"));
        return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Git Log</title>
</head>
<body>
<div id="app"></div>
<script type="module" nonce="${nonce}" src="${web("webview/main.js")}"></script>
</body>
</html>`;
    }
}

/** 两个提交之间某个文件的左右两侧；ref 为空表示该侧不存在（新增 / 删除） */
function diffSides(from: string, to: string, file: ChangedFile) {
    return {
        leftRef: file.status === "A" || from === kEmptyTree ? "" : from,
        leftPath: file.oldPath ?? file.path,
        rightRef: file.status === "D" ? "" : file.rightRef ?? to,
        rightPath: file.path,
    };
}

function errorMessage(e: unknown): string {
    if (e instanceof GitError) {
        return e.message;
    }
    return e instanceof Error ? e.message : String(e);
}

export { kRevisionScheme };
