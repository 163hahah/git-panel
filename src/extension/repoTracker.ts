import * as path from "path";
import * as vscode from "vscode";
import type { RepoInfo } from "../shared/protocol";
import type { Git } from "./git";
import type { GitAPI, GitRepository } from "./gitApi";

/**
 * 维护仓库列表与「当前仓库」。
 *
 * 当前仓库的来源（后发生的覆盖先发生的）：
 *   1. 切换编辑器 → 当前文件所在仓库（gitPanel.followActiveEditor）
 *   2. 源代码管理「存储库」列表里选中某个仓库（gitPanel.followScmSelection）
 *   3. 资源管理器右键「查看此项目的 Git 日志」、面板下拉框手动选择
 * 锁定（pinned）后，1、2 不再切换；3 属于明确的手动操作，仍然生效。
 */
export class RepoTracker implements vscode.Disposable {
    private readonly repos = new Map<string, RepoInfo>();
    private readonly scmRepos = new Map<string, GitRepository>();
    private readonly scmSelected = new Map<string, boolean>();
    private readonly disposables: vscode.Disposable[] = [];
    private readonly repoDisposables = new Map<string, vscode.Disposable[]>();

    private _current: string | null = null;
    private _pinned = false;

    private readonly _onDidChange = new vscode.EventEmitter<void>();
    /** 仓库列表、当前仓库或锁定状态变化 */
    readonly onDidChange = this._onDidChange.event;

    private readonly _onDidChangeRepoState = new vscode.EventEmitter<string>();
    /** 某个仓库的 git 状态变化（HEAD、分支、索引等），参数是仓库根目录 */
    readonly onDidChangeRepoState = this._onDidChangeRepoState.event;

    constructor(
        private readonly gitApi: GitAPI,
        private readonly git: Git,
        private readonly memento: vscode.Memento
    ) {
        this._pinned = memento.get<boolean>("gitPanel.pinned", false);

        for (const repo of gitApi.repositories) {
            this.addScmRepo(repo);
        }
        this.disposables.push(
            gitApi.onDidOpenRepository((repo) => {
                this.addScmRepo(repo);
                if (this._current === null) {
                    this.pickInitial();
                }
                this._onDidChange.fire();
            }),
            gitApi.onDidCloseRepository((repo) => {
                const key = keyOf(repo.rootUri.fsPath);
                this.repoDisposables.get(key)?.forEach((d) => d.dispose());
                this.repoDisposables.delete(key);
                this.scmRepos.delete(key);
                this.repos.delete(key);
                if (this._current === key) {
                    this._current = null;
                    this.pickInitial();
                }
                this._onDidChange.fire();
            }),
            vscode.window.onDidChangeActiveTextEditor((editor) => {
                if (editor && this.config("followActiveEditor")) {
                    this.followUri(editor.document.uri);
                }
            })
        );
        this.pickInitial();
    }

    get current(): string | null {
        return this._current;
    }

    get pinned(): boolean {
        return this._pinned;
    }

    get list(): RepoInfo[] {
        return [...this.repos.values()].sort((a, b) =>
            a.name.localeCompare(b.name)
        );
    }

    currentInfo(): RepoInfo | undefined {
        return this._current ? this.repos.get(this._current) : undefined;
    }

    setPinned(pinned: boolean): void {
        this._pinned = pinned;
        void this.memento.update("gitPanel.pinned", pinned);
        this._onDidChange.fire();
    }

    /** 手动切换（下拉框、右键菜单），锁定状态下也生效 */
    select(root: string): void {
        const key = keyOf(root);
        if (this.repos.has(key)) {
            this.setCurrent(key);
        }
    }

    /** 资源管理器右键：找到资源所在仓库；不在已知仓库里时用 git 查一次并临时加入 */
    async selectForUri(uri: vscode.Uri): Promise<boolean> {
        const known = this.findRepo(uri.fsPath);
        if (known) {
            this.setCurrent(known);
            return true;
        }
        let dir = uri.fsPath;
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.type !== vscode.FileType.Directory) {
                dir = path.dirname(dir);
            }
        } catch {
            dir = path.dirname(dir);
        }
        const top = await this.git.toplevel(dir);
        if (!top) {
            return false;
        }
        const key = keyOf(top);
        if (!this.repos.has(key)) {
            this.repos.set(key, { root: path.normalize(top), name: path.basename(top) });
        }
        this.setCurrent(key);
        return true;
    }

    rootOf(key: string): string | undefined {
        return this.repos.get(keyOf(key))?.root;
    }

    dispose(): void {
        this.disposables.forEach((d) => d.dispose());
        this.repoDisposables.forEach((ds) => ds.forEach((d) => d.dispose()));
        this._onDidChange.dispose();
        this._onDidChangeRepoState.dispose();
    }

    private config(key: "followActiveEditor" | "followScmSelection"): boolean {
        return vscode.workspace.getConfiguration("gitPanel").get<boolean>(key, true);
    }

    private addScmRepo(repo: GitRepository): void {
        const root = repo.rootUri.fsPath;
        const key = keyOf(root);
        if (this.scmRepos.has(key)) {
            return;
        }
        this.scmRepos.set(key, repo);
        this.repos.set(key, { root, name: path.basename(root) });
        this.scmSelected.set(key, repo.ui.selected);
        this.repoDisposables.set(key, [
            repo.ui.onDidChange(() => {
                const was = this.scmSelected.get(key) ?? false;
                const now = repo.ui.selected;
                this.scmSelected.set(key, now);
                // 只在「变为选中」时跟随，避免多选模式下取消选中引起跳转
                if (!was && now && !this._pinned && this.config("followScmSelection")) {
                    this.setCurrent(key);
                }
            }),
            repo.state.onDidChange(() => this._onDidChangeRepoState.fire(root)),
        ]);
    }

    private pickInitial(): void {
        const last = this.memento.get<string>("gitPanel.current");
        const editor = vscode.window.activeTextEditor;
        const fromEditor =
            editor && editor.document.uri.scheme === "file"
                ? this.findRepo(editor.document.uri.fsPath)
                : undefined;
        const selected = [...this.scmRepos.entries()].find(([, r]) => r.ui.selected)?.[0];
        const candidate =
            (this._pinned && last && this.repos.has(last) ? last : undefined) ??
            fromEditor ??
            (last && this.repos.has(last) ? last : undefined) ??
            selected ??
            this.list[0]?.root;
        if (candidate) {
            this.setCurrent(keyOf(candidate), false);
        }
    }

    private followUri(uri: vscode.Uri): void {
        if (this._pinned || uri.scheme !== "file") {
            return;
        }
        const key = this.findRepo(uri.fsPath);
        if (key && key !== this._current) {
            this.setCurrent(key);
        }
    }

    /** 找包含该路径的最深仓库（嵌套仓库时取最内层） */
    private findRepo(fsPath: string): string | undefined {
        const target = keyOf(fsPath);
        let best: string | undefined;
        for (const key of this.repos.keys()) {
            if (
                (target === key || target.startsWith(key + path.sep)) &&
                (!best || key.length > best.length)
            ) {
                best = key;
            }
        }
        return best;
    }

    private setCurrent(key: string, fire = true): void {
        if (this._current === key) {
            return;
        }
        this._current = key;
        void this.memento.update("gitPanel.current", key);
        if (fire) {
            this._onDidChange.fire();
        }
    }
}

/** 统一路径比较用的 key：规范化 + Windows 下不区分大小写 */
export function keyOf(p: string): string {
    let n = path.normalize(p);
    if (n.length > 1 && n.endsWith(path.sep)) {
        n = n.slice(0, -1);
    }
    return process.platform === "win32" ? n.toLowerCase() : n;
}
