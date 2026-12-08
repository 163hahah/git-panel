import { lstat, rm, writeFile } from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type {
    BranchAction,
    ChangedFile,
    CommitAction,
    ConflictKind,
    ConflictSide,
    Operation,
    OperationAction,
    OperationKind,
    Refs,
    StashAction,
    TagAction,
    WorkingAction,
    WorkingFilesAction,
} from "../shared/protocol";
import { conflictKindText, kConflictSides } from "../shared/protocol";
import { commitAiLabel as aiLabel, generateCommitMessageWithAi, type CommitAi } from "./commitAi";
import { GitError, type Git } from "./git";
import type { GitExtension, GitRepository } from "./gitApi";
import type { MergeToolRequest } from "./mergeTool";
import { openPanelDiff, revisionUri } from "./revisionContent";

const kOperationText: Record<OperationKind, string> = {
    merge: "合并",
    rebase: "变基",
    cherryPick: "Cherry-pick",
    revert: "Revert",
};

const kOperationCommand: Record<OperationKind, string> = {
    merge: "merge",
    rebase: "rebase",
    cherryPick: "cherry-pick",
    revert: "revert",
};

/** 各冲突类型下暂存区里有没有 [第 2 阶段 ours, 第 3 阶段 theirs] 的文件 */
const kStageExists: Record<ConflictKind, [boolean, boolean]> = {
    bothModified: [true, true],
    bothAdded: [true, true],
    deletedByUs: [false, true],
    deletedByThem: [true, false],
    addedByUs: [true, false],
    addedByThem: [false, true],
    bothDeleted: [false, false],
};

/** 已为用户把合并编辑器切到过三列布局（只切一次） */
const kMergeLayoutKey = "gitPanel.mergeColumnLayoutApplied";

/** 文件前 8000 字节里有 NUL 时按二进制处理（与 git 的判断方式一致）；读不到时返回 false */
async function isBinaryFile(uri: vscode.Uri): Promise<boolean> {
    try {
        const data = await vscode.workspace.fs.readFile(uri);
        return data.subarray(0, 8000).includes(0);
    } catch {
        return false;
    }
}

/** 本地改动会被覆盖、git 拒绝切换时的报错 */
const kOverwriteError = /would be overwritten by checkout|commit your changes or stash them/i;

function errorText(e: unknown): string {
    return e instanceof GitError ? e.message : String(e);
}

/** 内置 Git 扩展中对应 root 的仓库（用于读写源代码管理的提交输入框） */
export function getGitRepository(root: string): GitRepository | undefined {
    const ext = vscode.extensions.getExtension<GitExtension>("vscode.git");
    if (!ext?.isActive) {
        return undefined;
    }
    const norm = (p: string) => (process.platform === "win32" ? vscode.Uri.file(p).fsPath.toLowerCase() : vscode.Uri.file(p).fsPath);
    const target = norm(root);
    return ext.exports.getAPI(1).repositories.find((r) => norm(r.rootUri.fsPath) === target);
}

/**
 * 远程地址 → 提交的网页地址。支持 https://、ssh://（忽略 SSH 端口）和 git@host:path 三种写法；
 * github.com 用 /commit/，bitbucket.org 用 /commits/，其他（含自建 GitLab）按 GitLab 的 /-/commit/。
 */
export function commitWebUrl(remoteUrl: string, hash: string): string | undefined {
    let scheme = "https";
    let host: string;
    let port = "";
    let repoPath: string;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remoteUrl)) {
        let u: URL;
        try {
            u = new URL(remoteUrl);
        } catch {
            return undefined;
        }
        if (u.protocol === "http:" || u.protocol === "https:") {
            scheme = u.protocol.slice(0, -1);
            port = u.port ? `:${u.port}` : "";
        } else if (u.protocol !== "ssh:" && u.protocol !== "git:") {
            return undefined;
        }
        host = u.hostname;
        repoPath = decodeURIComponent(u.pathname);
    } else {
        // scp 写法：git@host:group/project.git（排除 C:\ 这类 Windows 本地路径）
        const m = /^(?:[^@/\\]+@)?([^:/\\]{2,}):(?!\/)(.+)$/.exec(remoteUrl);
        if (!m) {
            return undefined;
        }
        host = m[1];
        repoPath = m[2];
    }
    repoPath = repoPath.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
    if (!host || !repoPath) {
        return undefined;
    }
    const base = `${scheme}://${host}${port}/${repoPath}`;
    if (host === "github.com" || host === "ssh.github.com") {
        return `https://github.com/${repoPath}/commit/${hash}`;
    }
    if (host === "bitbucket.org") {
        return `${base}/commits/${hash}`;
    }
    return `${base}/-/commit/${hash}`;
}

/** 进行中操作的一句话描述，如「合并进行中（2 个冲突文件）」 */
export function describeOperation(op: Operation): string {
    const parts = [`${kOperationText[op.kind]}进行中`];
    if (op.progress) {
        parts.push(op.progress);
    }
    return parts.join(" ") + (op.conflicts ? `（${op.conflicts} 个冲突文件）` : "（冲突已解决，可继续）");
}

/**
 * 分支、提交相关的写操作，以及状态栏分支弹窗。
 * 改动仓库的操作一律先确认；git 报错原样展示 stderr。
 */
export interface ActionHost {
    readonly git: Git;
    /** 当前仓库根目录 */
    currentRoot(): string | undefined;
    loadRefs(root: string): Promise<Refs>;
    /** 操作完成后刷新分支与日志 */
    refresh(): void;
    /** 让日志按这些分支/范围过滤 */
    filterLog(branches: string[]): void;
    /** 右侧详情打开两个分支的文件比较（两端直接对比） */
    compareBranchFiles(ref: string, base: string): void;
    toggleFavorite(root: string, ref: string): void;
    /** 打开 Git 面板并定位到「未提交的改动」里的冲突文件 */
    showConflicts(): void;
    /** 跨工作区保存的扩展状态 */
    readonly globalState: vscode.Memento;
    /** 打开仿 WebStorm 的合并窗口 */
    openMergeTool(request: MergeToolRequest): Promise<void>;
}

export class Actions {
    constructor(private readonly host: ActionHost) {}

    private get git(): Git {
        return this.host.git;
    }

    // ---------------------------------------------------------------- 通用

    private async run(
        root: string,
        title: string,
        args: string[],
        { refresh = true, env, quiet = false, input }: { refresh?: boolean; env?: Record<string, string>; quiet?: boolean; input?: string } = {}
    ): Promise<boolean> {
        try {
            await this.exec(root, title, args, env, input);
            return true;
        } catch (e) {
            if (!quiet) {
                await this.showFailure(root, title, e);
            }
            return false;
        } finally {
            if (refresh) {
                this.host.refresh();
            }
        }
    }

    private exec(root: string, title: string, args: string[], env?: Record<string, string>, input?: string): Thenable<string> {
        return vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: `Git: ${title}`,
            },
            () => this.git.exec(root, args, { env, input })
        );
    }

    /** 操作失败时提示；因冲突停在中途时，改为说明怎么继续或中止 */
    private async showFailure(root: string, title: string, e: unknown): Promise<void> {
        const message = errorText(e);
        const op = await this.git.getOperation(root).catch(() => undefined);
        if (op && op.conflicts > 0) {
            const pick = await vscode.window.showWarningMessage(
                `${title}：出现冲突，${op.conflicts} 个文件需要解决。`,
                {
                    modal: true,
                    detail: `在 Git 面板「未提交的改动」顶部的冲突分组里点文件，用三栏合并解决；全部解决后点面板顶部的「继续」，不想要了就点「中止」回到${kOperationText[op.kind]}前的状态。`,
                },
                "解决冲突"
            );
            if (pick) {
                this.host.showConflicts();
            }
            return;
        }
        void vscode.window.showErrorMessage(`${title} 失败：${message}`, {
            modal: message.length > 200,
        });
    }

    /**
     * 切换分支 / 提交。本地改动会被覆盖而失败时，询问是否先 Stash（含未跟踪文件）再切换，
     * 切换成功后再询问是否把改动恢复到新分支。返回是否已切换（与是否恢复改动无关）。
     */
    private async checkout(root: string, title: string, args: string[]): Promise<boolean> {
        try {
            await this.exec(root, title, args);
            this.host.refresh();
            return true;
        } catch (e) {
            if (!kOverwriteError.test(errorText(e))) {
                await this.showFailure(root, title, e);
                this.host.refresh();
                return false;
            }
        }
        const stashIt = "Stash 后切换";
        const pick = await vscode.window.showWarningMessage(
            `${title}：本地改动会被覆盖，无法直接切换。`,
            { modal: true, detail: "可以先把改动 Stash（含未跟踪文件），切换后再选择是否恢复。" },
            stashIt
        );
        if (pick !== stashIt) {
            return false;
        }
        const stashed = await this.run(
            root,
            "Stash 本地改动",
            ["stash", "push", "--include-untracked", "-m", `git-panel: ${title} 前自动保存`],
            { refresh: false }
        );
        if (!stashed) {
            this.host.refresh();
            return false;
        }
        const stashHash = (await this.git.exec(root, ["rev-parse", "stash@{0}"])).trim();
        if (!(await this.run(root, title, args))) {
            void vscode.window.showWarningMessage("切换失败，改动保存在 stash@{0}，可在 Git 面板左侧的 Stash 中恢复。");
            return false;
        }
        const restore = "恢复改动";
        const again = await vscode.window.showInformationMessage(
            "已切换。是否把刚才 Stash 的改动恢复到当前分支？",
            { modal: true, detail: "恢复执行 git stash pop；有冲突时 stash 会保留，需要手动解决。不恢复的话改动留在 Stash 列表里。" },
            restore
        );
        if (again !== restore) {
            return true;
        }
        const top = (await this.git.exec(root, ["rev-parse", "stash@{0}"]).catch(() => "")).trim();
        if (top !== stashHash) {
            void vscode.window.showWarningMessage("Stash 列表已变化，请在 Git 面板左侧的 Stash 中手动恢复。");
            return true;
        }
        await this.run(root, "恢复改动（stash pop）", ["stash", "pop", "stash@{0}"]);
        return true;
    }

    private async confirm(message: string, action: string, detail?: string): Promise<boolean> {
        const r = await vscode.window.showWarningMessage(
            message,
            { modal: true, detail },
            action
        );
        return r === action;
    }

    private async askBranchName(
        root: string,
        prompt: string,
        value = ""
    ): Promise<string | undefined> {
        return vscode.window.showInputBox({
            prompt,
            value,
            validateInput: async (v) => {
                if (!v.trim()) {
                    return "请输入分支名";
                }
                return (await this.git.isValidBranchName(root, v.trim()))
                    ? undefined
                    : "分支名不合法";
            },
        }).then((v) => v?.trim());
    }

    private requireRoot(): string | undefined {
        const root = this.host.currentRoot();
        if (!root) {
            void vscode.window.showInformationMessage("没有可用的 Git 仓库。");
        }
        return root;
    }

    // ---------------------------------------------------------------- 仓库级

    async fetch(): Promise<void> {
        const root = this.requireRoot();
        if (root) {
            await this.run(root, "Fetch", ["fetch", "--all", "--prune"]);
        }
    }

    async pullCurrent(): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const refs = await this.host.loadRefs(root);
        if (!refs.headBranch) {
            void vscode.window.showWarningMessage("当前是游离 HEAD，无法 Pull。");
            return;
        }
        await this.run(root, `Pull ${refs.headBranch}`, ["pull"]);
    }

    // ---------------------------------------------------------------- 分支

    /** followCheckout：checkout 成功后把提交列表过滤为切换到的分支（分支行悬停的 Checkout 图标） */
    async branchAction(action: BranchAction, ref: string, remote: boolean, followCheckout = false): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const refs = await this.host.loadRefs(root);
        const current = refs.headBranch;

        switch (action) {
            case "copyName":
                await vscode.env.clipboard.writeText(ref);
                return;

            case "checkout": {
                const follow = (switched: boolean, branch: string) => {
                    if (switched && followCheckout) {
                        this.host.filterLog([branch]);
                    }
                };
                if (!remote) {
                    follow(await this.checkout(root, `Checkout ${ref}`, ["checkout", ref]), ref);
                    return;
                }
                // 远程分支：已有同名本地分支就切过去，否则建跟踪分支
                const localName = ref.slice(ref.indexOf("/") + 1);
                const local = refs.local.find((b) => b.name === localName);
                if (local) {
                    const ok = await this.confirm(
                        `本地已有分支 ${localName}，切换到该本地分支？`,
                        "切换",
                        local.upstream === ref
                            ? `它已跟踪 ${ref}。切换后可用 Pull 同步远程。`
                            : `它没有跟踪 ${ref}（当前上游：${local.upstream ?? "无"}）。`
                    );
                    if (ok) {
                        follow(await this.checkout(root, `Checkout ${localName}`, ["checkout", localName]), localName);
                    }
                    return;
                }
                follow(await this.checkout(root, `Checkout ${ref}`, ["checkout", "-b", localName, "--track", ref]), localName);
                return;
            }

            case "newBranchFrom": {
                const name = await this.askBranchName(root, `从 ${ref} 新建分支`);
                if (!name) {
                    return;
                }
                const mode = await vscode.window.showQuickPick(
                    [
                        { label: "创建并切换", checkout: true },
                        { label: "仅创建", checkout: false },
                    ],
                    { placeHolder: `新分支 ${name}` }
                );
                if (!mode) {
                    return;
                }
                if (mode.checkout) {
                    await this.checkout(root, `新建分支 ${name}`, ["checkout", "-b", name, ref]);
                } else {
                    await this.run(root, `新建分支 ${name}`, ["branch", name, ref]);
                }
                return;
            }

            case "mergeIntoCurrent":
                await this.mergeIntoCurrent(root, current, ref, ref);
                return;

            case "rebaseCurrentOnto": {
                if (!current) {
                    void vscode.window.showWarningMessage("当前是游离 HEAD，无法变基。");
                    return;
                }
                if (
                    await this.confirm(
                        `将当前分支 ${current} 变基到 ${ref}？`,
                        "变基",
                        "变基会改写当前分支的提交；若已推送，之后需要强制推送。"
                    )
                ) {
                    await this.run(root, `Rebase ${current} onto ${ref}`, ["rebase", ref]);
                }
                return;
            }

            case "compareWithCurrent":
                // 两边各自独有的提交一起列出（git log 当前...ref），不再二选一
                this.host.filterLog([`${current ?? "HEAD"}...${ref}`]);
                return;

            case "compareWithOther": {
                const base = await this.pickBranch(refs, ref, `选择要与 ${ref} 比较的分支`, true);
                if (base) {
                    this.host.compareBranchFiles(ref, base);
                }
                return;
            }

            case "mergeIntoOther":
                await this.mergeIntoOther(root, refs, ref, ref);
                return;

            case "rebaseOtherOnto":
                await this.rebaseOtherOnto(root, refs, ref);
                return;

            case "push": {
                const branch = refs.local.find((b) => b.name === ref);
                if (!branch) {
                    return;
                }
                if (branch.upstream && !branch.gone) {
                    const remoteName = branch.upstream.slice(0, branch.upstream.indexOf("/"));
                    const remoteBranch = branch.upstream.slice(remoteName.length + 1);
                    if (!branch.ahead) {
                        void vscode.window.showInformationMessage(`${ref} 没有需要推送的提交。`);
                        return;
                    }
                    if (
                        await this.confirm(
                            `推送 ${ref} → ${branch.upstream}？`,
                            "推送",
                            `将推送 ${branch.ahead} 个提交。` +
                                (branch.behind ? `\n注意：远程有 ${branch.behind} 个本地没有的提交，推送会被拒绝，请先 Pull。` : "")
                        )
                    ) {
                        await this.run(root, `Push ${ref}`, ["push", remoteName, `${ref}:${remoteBranch}`]);
                    }
                    return;
                }
                const remotes = (await this.git.exec(root, ["remote"])).split(/\r?\n/).filter(Boolean);
                if (remotes.length === 0) {
                    void vscode.window.showWarningMessage("仓库没有配置远程。");
                    return;
                }
                const remoteName =
                    remotes.length === 1
                        ? remotes[0]
                        : await vscode.window.showQuickPick(remotes, { placeHolder: "推送到哪个远程？" });
                if (!remoteName) {
                    return;
                }
                if (
                    await this.confirm(
                        `发布分支 ${ref} → ${remoteName}/${ref}？`,
                        "推送",
                        "远程还没有该分支，将新建远程分支并设置为上游。"
                    )
                ) {
                    await this.run(root, `Push ${ref}`, ["push", "-u", remoteName, ref]);
                }
                return;
            }

            case "pull": {
                if (ref === current) {
                    await this.run(root, `Pull ${ref}`, ["pull"]);
                    return;
                }
                // 非当前分支：只做快进更新，不动工作区
                const branch = refs.local.find((b) => b.name === ref);
                if (!branch?.upstream || branch.gone) {
                    void vscode.window.showWarningMessage(`${ref} 没有可用的上游分支。`);
                    return;
                }
                const remoteName = branch.upstream.slice(0, branch.upstream.indexOf("/"));
                const remoteBranch = branch.upstream.slice(remoteName.length + 1);
                await this.run(root, `更新 ${ref}`, ["fetch", remoteName, `${remoteBranch}:${ref}`]);
                return;
            }

            case "rename": {
                const name = await this.askBranchName(root, `重命名分支 ${ref}`, ref);
                if (name && name !== ref) {
                    await this.run(root, `重命名 ${ref}`, ["branch", "-m", ref, name]);
                }
                return;
            }

            case "delete": {
                if (remote) {
                    void vscode.window.showWarningMessage("为安全起见，不在这里删除远程分支，请到 GitLab 操作。");
                    return;
                }
                if (ref === current) {
                    void vscode.window.showWarningMessage("不能删除当前分支。");
                    return;
                }
                if (!(await this.confirm(`删除本地分支 ${ref}？`, "删除"))) {
                    return;
                }
                try {
                    await this.git.exec(root, ["branch", "-d", ref]);
                    this.host.refresh();
                } catch (e) {
                    const message = e instanceof GitError ? e.message : String(e);
                    if (/not fully merged/i.test(message)) {
                        if (
                            await this.confirm(
                                `${ref} 有未合并的提交，仍然强制删除？`,
                                "强制删除",
                                "未合并的提交将只能通过 reflog 找回。"
                            )
                        ) {
                            await this.run(root, `删除 ${ref}`, ["branch", "-D", ref]);
                        }
                    } else {
                        void vscode.window.showErrorMessage(`删除 ${ref} 失败：${message}`);
                    }
                }
                return;
            }
        }
    }

    // ---------------------------------------------------------------- 提交

    async commitAction(action: CommitAction, hash: string, subject?: string): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const short = hash.slice(0, 8);
        const label = subject ? `${short} ${subject}` : short;

        switch (action) {
            case "copyHash":
                await vscode.env.clipboard.writeText(hash);
                void vscode.window.setStatusBarMessage(`已复制 ${short}`, 2000);
                return;
            case "copySubject":
                await vscode.env.clipboard.writeText(subject ?? "");
                return;
            case "checkoutRevision":
                if (await this.confirm(`检出提交 ${label}？`, "检出", "将进入游离 HEAD 状态。")) {
                    await this.checkout(root, `Checkout ${short}`, ["checkout", "--detach", hash]);
                }
                return;
            case "newBranch":
                await this.branchAction("newBranchFrom", hash, false);
                return;
            case "newTag":
                await this.newTag(root, hash);
                return;
            case "cherryPick":
            case "revert": {
                const details = await this.git.getCommitDetails(root, hash);
                const isMerge = details.parents.length > 1;
                const verb = action === "cherryPick" ? "Cherry-pick" : "Revert";
                if (
                    !(await this.confirm(
                        `${verb} ${label}？`,
                        verb,
                        isMerge ? "这是合并提交，将以第一个父提交为主线（-m 1）。" : undefined
                    ))
                ) {
                    return;
                }
                const args =
                    action === "cherryPick" ? ["cherry-pick"] : ["revert", "--no-edit"];
                if (isMerge) {
                    args.push("-m", "1");
                }
                args.push(hash);
                await this.run(root, `${verb} ${short}`, args);
                return;
            }
            case "resetCurrent": {
                const refs = await this.host.loadRefs(root);
                const pick = await vscode.window.showQuickPick(
                    [
                        { label: "Soft", description: "保留工作区和暂存区改动", mode: "--soft" },
                        { label: "Mixed", description: "保留工作区改动，清空暂存区", mode: "--mixed" },
                        { label: "Hard", description: "丢弃所有未提交的改动", mode: "--hard" },
                        { label: "Keep", description: "保留本地改动，冲突时中止", mode: "--keep" },
                    ],
                    { placeHolder: `将 ${refs.headBranch ?? "HEAD"} 重置到 ${label}` }
                );
                if (!pick) {
                    return;
                }
                const detail =
                    pick.mode === "--hard"
                        ? "Hard 会永久丢弃工作区和暂存区中未提交的改动，无法撤销。"
                        : "被移出分支的提交可通过 reflog 找回。";
                if (await this.confirm(`${pick.label} 重置 ${refs.headBranch ?? "HEAD"} 到 ${short}？`, "重置", detail)) {
                    await this.run(root, `Reset ${pick.mode} ${short}`, ["reset", pick.mode, hash]);
                }
                return;
            }
            case "undoCommit":
                await this.undoCommit(root, hash, label);
                return;
            case "mergeIntoCurrent": {
                const refs = await this.host.loadRefs(root);
                await this.mergeIntoCurrent(root, refs.headBranch, hash, `提交「${label}」`);
                return;
            }
            case "mergeIntoOther": {
                const refs = await this.host.loadRefs(root);
                await this.mergeIntoOther(root, refs, hash, `提交「${label}」`);
                return;
            }
            case "openInBrowser":
                await this.openCommitInBrowser(root, hash);
                return;
        }
    }

    /**
     * 把 ref（分支名或提交哈希）合并到当前分支：git merge <ref>。
     * 能快进时快进，否则生成合并提交；有冲突时停在合并中途，由面板顶部黄条继续 / 中止。
     */
    private async mergeIntoCurrent(root: string, current: string | undefined, ref: string, display: string): Promise<void> {
        if (!current) {
            void vscode.window.showWarningMessage("当前是游离 HEAD，无法合并。");
            return;
        }
        const count = await this.git.countCommits(root, `${current}..${ref}`).catch(() => undefined);
        if (count === 0) {
            void vscode.window.showInformationMessage(`${display} 已经包含在 ${current} 中，无需合并。`);
            return;
        }
        if (
            await this.confirm(
                `将${display.startsWith("提交") ? display : ` ${display} `}合并到当前分支 ${current}？`,
                "合并",
                count !== undefined ? `将合入 ${count} 个提交。` : undefined
            )
        ) {
            await this.run(root, `Merge ${ref.length === 40 ? ref.slice(0, 8) : ref} → ${current}`, ["merge", ref]);
        }
    }

    /**
     * 把 source（分支名或提交哈希）合并到弹窗选择的本地分支 target：
     * - target 就是当前分支：同 mergeIntoCurrent；
     * - target 能快进到 source：直接移动 target（update-ref 校验旧值），不切换分支、不动工作区；
     * - 否则先切换到 target 再 git merge，合并后停留在 target，有冲突时由面板顶部黄条继续 / 中止。
     */
    private async mergeIntoOther(root: string, refs: Refs, source: string, display: string): Promise<void> {
        const target = await this.pickBranch(refs, source, `将 ${display} 合并到哪个分支？`, false);
        if (!target) {
            return;
        }
        if (target === refs.headBranch) {
            await this.mergeIntoCurrent(root, target, source, display);
            return;
        }
        if (refs.operation) {
            void vscode.window.showWarningMessage(`${describeOperation(refs.operation)}，请先继续或中止后再合并到其他分支。`);
            return;
        }
        const what = display.startsWith("提交") ? display : ` ${display} `;
        const short = source.length === 40 ? source.slice(0, 8) : source;
        const count = await this.git.countCommits(root, `${target}..${source}`).catch(() => undefined);
        if (count === 0) {
            void vscode.window.showInformationMessage(`${display} 已经包含在 ${target} 中，无需合并。`);
            return;
        }
        const countText = count !== undefined ? `将合入 ${count} 个提交。\n` : "";
        const canFastForward = await this.git.exec(root, ["merge-base", "--is-ancestor", target, source]).then(
            () => true,
            () => false
        );

        if (canFastForward) {
            // 目标分支在其他工作树里检出时，直接移动分支会让那边的工作区与分支不一致
            const worktrees = await this.git.exec(root, ["worktree", "list", "--porcelain"]).catch(() => "");
            if (worktrees.split(/\r?\n/).includes(`branch refs/heads/${target}`)) {
                void vscode.window.showWarningMessage(`${target} 已在其他工作树中检出，请到那个工作树里合并。`);
                return;
            }
            if (
                !(await this.confirm(
                    `将${what}合并到 ${target}？`,
                    "合并",
                    `${countText}${target} 可以直接快进：不会切换分支，也不会改动工作区（仍停留在 ${refs.headBranch ?? "当前提交"}）。`
                ))
            ) {
                return;
            }
            const [newHash, oldHash] = (await this.git.exec(root, ["rev-parse", `${source}^{commit}`, `refs/heads/${target}`]))
                .trim()
                .split(/\s+/);
            await this.run(root, `Merge ${short} → ${target}（快进）`, [
                "update-ref",
                "-m",
                `merge ${short}: Fast-forward`,
                `refs/heads/${target}`,
                newHash,
                oldHash,
            ]);
            return;
        }

        if (
            !(await this.confirm(
                `将${what}合并到 ${target}？`,
                "切换并合并",
                `${countText}${target} 不能快进，需要先切换到 ${target}（当前在 ${refs.headBranch ?? "游离 HEAD"}）再合并，合并完成后停留在 ${target}。\n出现冲突时在 Git 面板顶部继续或中止。`
            ))
        ) {
            return;
        }
        if (await this.checkoutBranch(root, target)) {
            await this.run(root, `Merge ${short} → ${target}`, ["merge", source]);
        }
    }

    /**
     * 把弹窗选择的本地分支 target 变基到 onto：target 就是当前分支时同「将当前分支变基到」；
     * 否则先切换到 target 再 git rebase，变基后停留在 target。
     */
    private async rebaseOtherOnto(root: string, refs: Refs, onto: string): Promise<void> {
        const target = await this.pickBranch(refs, onto, `将哪个分支变基到 ${onto}？`, false);
        if (!target) {
            return;
        }
        if (target === refs.headBranch) {
            await this.branchAction("rebaseCurrentOnto", onto, false);
            return;
        }
        if (refs.operation) {
            void vscode.window.showWarningMessage(`${describeOperation(refs.operation)}，请先继续或中止后再变基其他分支。`);
            return;
        }
        const upToDate = await this.git.exec(root, ["merge-base", "--is-ancestor", onto, target]).then(
            () => true,
            () => false
        );
        if (upToDate) {
            void vscode.window.showInformationMessage(`${target} 已经包含 ${onto} 的全部提交，无需变基。`);
            return;
        }
        if (
            !(await this.confirm(
                `将 ${target} 变基到 ${onto}？`,
                "切换并变基",
                `需要先切换到 ${target}（当前在 ${refs.headBranch ?? "游离 HEAD"}），变基完成后停留在 ${target}。\n变基会改写 ${target} 的提交；若已推送，之后需要强制推送。`
            ))
        ) {
            return;
        }
        if (await this.checkoutBranch(root, target)) {
            await this.run(root, `Rebase ${target} onto ${onto}`, ["rebase", onto]);
        }
    }

    /** 切换到本地分支，返回是否已切换成功（失败、或本地改动冲突时用户取消 Stash 都返回 false） */
    private async checkoutBranch(root: string, branch: string): Promise<boolean> {
        await this.checkout(root, `Checkout ${branch}`, ["checkout", branch]);
        return (await this.host.loadRefs(root)).headBranch === branch;
    }

    /**
     * 单个文件与分支比较（仿 WebStorm 的 Compare with Branch）：选一个分支，打开「该分支里的文件 ↔ 工作区文件」的 diff。
     * 分支先解析成提交哈希再取内容，避免分支移动后编辑器还显示旧的缓存内容。file 为相对仓库根目录的路径。
     */
    async compareFileWithBranch(root: string, file: string): Promise<void> {
        const working = vscode.Uri.file(path.join(root, file));
        try {
            await vscode.workspace.fs.stat(working);
        } catch {
            void vscode.window.showWarningMessage(`工作区中不存在 ${file}`);
            return;
        }
        const refs = await this.host.loadRefs(root);
        const name = path.basename(file);
        const branch = await this.pickBranch(refs, "", `将 ${name} 与哪个分支中的版本比较？`, true);
        if (!branch) {
            return;
        }
        const hash = (await this.git.exec(root, ["rev-parse", "--verify", `${branch}^{commit}`])).trim();
        const exists = await this.git.exec(root, ["cat-file", "-e", `${hash}:${file}`]).then(
            () => true,
            () => false
        );
        if (!exists) {
            void vscode.window.showWarningMessage(`分支 ${branch} 中没有 ${file}（可能是新文件，或在该分支里路径不同）。`);
            return;
        }
        await openPanelDiff(revisionUri(root, hash, file), working, `${name} (${branch} ↔ 工作区)`);
    }

    /** 比较两个分支：按选择把日志过滤为 base..ref 或 ref..base */
    /**
     * 弹出分支选择：当前分支排最前，其次收藏，其余保持原顺序；exclude（操作的源分支）不列出。
     * 合并 / 变基的目标只能是本地分支，比较时 includeRemote 为 true 同时列出远程分支。
     */
    private async pickBranch(refs: Refs, exclude: string, placeHolder: string, includeRemote: boolean): Promise<string | undefined> {
        const fav = new Set(refs.favorites);
        const rank = (name: string) => (name === refs.headBranch ? 0 : fav.has(name) ? 1 : 2);
        const names = (list: { name: string }[]) =>
            list
                .map((b) => b.name)
                .filter((n) => n !== exclude)
                .sort((a, b) => rank(a) - rank(b));
        const local = names(refs.local);
        const remote = includeRemote ? names(refs.remote) : [];
        if (!local.length && !remote.length) {
            void vscode.window.showInformationMessage("没有其他可选的分支。");
            return undefined;
        }
        type Item = vscode.QuickPickItem & { name?: string };
        const item = (name: string, isRemote: boolean): Item => ({
            label: `${name === refs.headBranch ? "$(check)" : fav.has(name) ? "$(star-full)" : isRemote ? "$(cloud)" : "$(git-branch)"} ${name}`,
            description: name === refs.headBranch ? "当前分支" : undefined,
            name,
        });
        const items: Item[] = remote.length
            ? [
                  { label: "本地分支", kind: vscode.QuickPickItemKind.Separator },
                  ...local.map((n) => item(n, false)),
                  { label: "远程分支", kind: vscode.QuickPickItemKind.Separator },
                  ...remote.map((n) => item(n, true)),
              ]
            : local.map((n) => item(n, false));
        const pick = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
        return pick?.name;
    }

    /**
     * 撤销提交（仿 WebStorm Undo Commit）：git reset --soft <提交>^。
     * 该提交及其后的提交从当前分支移除，改动全部回到暂存区；只撤销一个提交时把提交信息填回源代码管理输入框。
     */
    private async undoCommit(root: string, hash: string, label: string): Promise<void> {
        const short = hash.slice(0, 8);
        const refs = await this.host.loadRefs(root);
        if (refs.operation) {
            void vscode.window.showWarningMessage(`${describeOperation(refs.operation)}，请先继续或中止后再撤销提交。`);
            return;
        }
        const details = await this.git.getCommitDetails(root, hash);
        if (details.parents.length === 0) {
            void vscode.window.showWarningMessage("这是仓库的第一个提交，无法撤销。");
            return;
        }
        if (details.parents.length > 1) {
            void vscode.window.showWarningMessage("合并提交不支持撤销，可用「Revert」或「重置到这里」。");
            return;
        }
        const onCurrent = await this.git.exec(root, ["merge-base", "--is-ancestor", hash, "HEAD"]).then(
            () => true,
            () => false
        );
        if (!onCurrent) {
            void vscode.window.showWarningMessage(`${short} 不在当前分支上，只能撤销当前分支的提交。`);
            return;
        }
        const count = Number((await this.git.exec(root, ["rev-list", "--count", `${hash}^..HEAD`])).trim()) || 1;
        const pushed = (await this.git.exec(root, ["branch", "-r", "--contains", hash]).catch(() => ""))
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s && !s.includes(" -> "));
        const branch = refs.headBranch ?? "HEAD";
        const lines = [
            count > 1 ? `将同时撤销它之后的 ${count - 1} 个提交（共 ${count} 个）。` : "",
            "撤销后这些提交的改动全部保留在暂存区（git reset --soft），可重新修改后再提交。",
            pushed.length
                ? `⚠️ 该提交已推送到 ${pushed.slice(0, 3).join("、")}${pushed.length > 3 ? " 等" : ""}，撤销后本地与远程分叉，需要强制推送才能同步（本插件不提供强制推送）。`
                : "",
        ].filter(Boolean);
        if (!(await this.confirm(`撤销 ${branch} 上的提交 ${label}？`, "撤销提交", lines.join("\n")))) {
            return;
        }
        if (!(await this.run(root, `撤销提交 ${short}`, ["reset", "--soft", `${hash}^`]))) {
            return;
        }
        if (count === 1) {
            // 与 WebStorm 一致：把被撤销提交的信息放回提交输入框（输入框已有内容时不覆盖）
            const repo = getGitRepository(root);
            if (repo && !repo.inputBox.value.trim()) {
                repo.inputBox.value = details.body.trim();
            }
        }
    }

    /**
     * 压缩提交（仿 WebStorm Squash Commits）：oldest ~ newest（含两端）合成一个提交。
     * 不走交互式变基：用 commit-tree 生成与 newest 内容完全相同、父提交为 oldest^ 的新提交；
     * newest 就是 HEAD 时 reset --soft 到新提交，否则把 newest 之后的提交 rebase --onto 到新提交上（内容相同，不会冲突）。
     * 作者与作者时间沿用最早的提交，与 git rebase -i 的 squash 一致。
     */
    async squashCommits(oldestRef: string, newestRef?: string): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const refs = await this.host.loadRefs(root);
        if (refs.operation) {
            void vscode.window.showWarningMessage(`${describeOperation(refs.operation)}，请先继续或中止后再压缩提交。`);
            return;
        }
        const branch = refs.headBranch;
        if (!branch) {
            void vscode.window.showWarningMessage("当前是游离 HEAD，请先检出分支再压缩提交。");
            return;
        }
        const revParse = async (ref: string) => (await this.git.exec(root, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
        const isAncestor = (a: string, b: string) =>
            this.git.exec(root, ["merge-base", "--is-ancestor", a, b]).then(
                () => true,
                () => false
            );
        const head = await revParse("HEAD");
        let oldest = await revParse(oldestRef);
        let newest = newestRef ? await revParse(newestRef) : head;
        // 列表按时间排序，选中的两个提交顺序可能与祖先关系相反
        if (oldest !== newest && !(await isAncestor(oldest, newest)) && (await isAncestor(newest, oldest))) {
            [oldest, newest] = [newest, oldest];
        }
        if (oldest === newest) {
            void vscode.window.showInformationMessage("至少需要两个提交才能压缩。");
            return;
        }
        if (!(await isAncestor(newest, head)) || !(await isAncestor(oldest, head))) {
            void vscode.window.showWarningMessage(`所选提交不在当前分支 ${branch} 上，只能压缩当前分支的提交。`);
            return;
        }
        if (!(await isAncestor(oldest, newest))) {
            void vscode.window.showWarningMessage("两个提交不在同一条提交线上，无法压缩。");
            return;
        }
        const oldestDetails = await this.git.getCommitDetails(root, oldest);
        if (oldestDetails.parents.length !== 1) {
            void vscode.window.showWarningMessage(
                oldestDetails.parents.length ? "范围中最早的提交是合并提交，不支持压缩。" : "不支持压缩仓库的第一个提交。"
            );
            return;
        }
        const base = oldestDetails.parents[0];
        // 范围内有合并提交会把合并进来的提交一起吞掉；之后有合并提交时 rebase 会把它展平，都不支持
        if ((await this.git.exec(root, ["rev-list", "--min-parents=2", `${base}..HEAD`])).trim()) {
            void vscode.window.showWarningMessage("所选范围内或之后存在合并提交，不支持压缩。可改用「重置到这里」(Soft) 后重新提交。");
            return;
        }
        // 按时间从早到晚
        const commits = (await this.git.exec(root, ["log", "--reverse", "--format=%H%x1f%s%x1f%B%x1e", `${base}..${newest}`]))
            .split("\x1e")
            .map((s) => s.replace(/^\r?\n/, ""))
            .filter(Boolean)
            .map((s) => {
                const [hash, subject, body] = s.split("\x1f");
                return { hash, subject, body: body.trim() };
            });
        const count = commits.length;
        const after = Number((await this.git.exec(root, ["rev-list", "--count", `${newest}..HEAD`])).trim());

        const first = commits[0];
        const last = commits[count - 1];
        const pick = await vscode.window.showQuickPick(
            [
                { label: "合并所有提交信息", description: `${count} 条，按时间顺序`, message: commits.map((c) => c.body).join("\n\n") },
                { label: "使用最早提交的信息", description: first.subject, message: first.body },
                { label: "使用最新提交的信息", description: last.subject, message: last.body },
                { label: "自定义提交信息…", description: "", message: "", custom: true },
            ],
            { title: `压缩 ${count} 个提交为 1 个`, placeHolder: "选择压缩后的提交信息" }
        );
        if (!pick) {
            return;
        }
        let message = pick.message;
        if ("custom" in pick) {
            const input = await vscode.window.showInputBox({
                title: `压缩 ${count} 个提交为 1 个`,
                prompt: "压缩后的提交信息",
                value: first.subject,
                validateInput: (v) => (v.trim() ? undefined : "提交信息不能为空"),
            });
            if (input === undefined) {
                return;
            }
            message = input.trim();
        }

        const pushed = (await this.git.exec(root, ["branch", "-r", "--contains", oldest]).catch(() => ""))
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s && !s.includes(" -> "));
        const listed = commits
            .slice(-10)
            .reverse()
            .map((c) => `· ${c.hash.slice(0, 8)} ${c.subject}`);
        if (count > 10) {
            listed.push(`… 以及更早的 ${count - 10} 个`);
        }
        const notes = [
            after ? `之后的 ${after} 个提交会重新接到压缩后的提交上（内容不变，提交哈希会变）。` : "",
            pushed.length
                ? `⚠️ 这些提交已推送到 ${pushed.slice(0, 3).join("、")}${pushed.length > 3 ? " 等" : ""}，压缩后需要强制推送才能同步（本插件不提供强制推送）。`
                : "",
            `原来的 HEAD 是 ${head.slice(0, 8)}，压缩后仍可通过 reflog 找回。`,
        ].filter(Boolean);
        const detail = `${listed.join("\n")}\n\n${notes.join("\n")}`;
        if (!(await this.confirm(`将 ${branch} 上的 ${count} 个提交压缩为 1 个？`, "压缩", detail))) {
            return;
        }

        const title = `压缩 ${count} 个提交`;
        let squashed: string;
        try {
            const author = (await this.git.exec(root, ["show", "-s", "--date=raw", "--format=%an%x1f%ae%x1f%ad", oldest])).trim().split("\x1f");
            squashed = (
                await this.git.exec(root, ["commit-tree", `${newest}^{tree}`, "-p", base, "-m", message], {
                    env: { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_AUTHOR_DATE: author[2] },
                })
            ).trim();
        } catch (e) {
            void vscode.window.showErrorMessage(`${title}失败：${errorText(e)}`);
            return;
        }
        if (after === 0) {
            // 新提交的内容与原 HEAD 完全相同，soft 重置不影响工作区和暂存区
            await this.run(root, title, ["reset", "--soft", squashed]);
        } else {
            await this.run(root, title, ["rebase", "--autostash", "--onto", squashed, newest]);
        }
    }

    /** 在浏览器中打开提交页面：按当前分支上游的远程（否则 origin / 第一个远程）拼出网页地址 */
    private async openCommitInBrowser(root: string, hash: string): Promise<void> {
        const remotes = await this.git.remotes(root);
        if (!remotes.length) {
            void vscode.window.showWarningMessage("当前仓库没有配置远程仓库。");
            return;
        }
        const refs = await this.host.loadRefs(root);
        const upstream = refs.local.find((b) => b.name === refs.headBranch)?.upstream;
        const upstreamRemote = upstream?.slice(0, upstream.indexOf("/"));
        const remote = remotes.find((r) => r === upstreamRemote) ?? remotes.find((r) => r === "origin") ?? remotes[0];
        const remoteUrl = (await this.git.exec(root, ["remote", "get-url", remote])).trim();
        const url = commitWebUrl(remoteUrl, hash);
        if (!url) {
            void vscode.window.showWarningMessage(`无法从远程地址生成网页链接：${remoteUrl}`);
            return;
        }
        const pushed = (await this.git.exec(root, ["branch", "-r", "--contains", hash]).catch(() => "")).trim();
        if (
            !pushed &&
            !(await this.confirm(
                `提交 ${hash.slice(0, 8)} 还没有推送到任何远程分支`,
                "仍然打开",
                "远程上找不到这个提交，网页很可能显示 404。"
            ))
        ) {
            return;
        }
        await vscode.env.openExternal(vscode.Uri.parse(url));
    }

    // ---------------------------------------------------------------- 标签

    /** 选择远程：只有一个时直接用；没有时返回 undefined */
    private async pickRemote(root: string, placeHolder: string): Promise<string | undefined> {
        const remotes = await this.git.remotes(root);
        if (remotes.length <= 1) {
            return remotes[0];
        }
        return vscode.window.showQuickPick(remotes, { placeHolder });
    }

    private async newTag(root: string, hash: string): Promise<void> {
        const short = hash.slice(0, 8);
        const refs = await this.host.loadRefs(root);
        const existing = new Set(refs.tags.map((t) => t.name));
        const name = (
            await vscode.window.showInputBox({
                prompt: `在 ${short} 上新建标签`,
                validateInput: async (v) => {
                    const n = v.trim();
                    if (!n) {
                        return "请输入标签名";
                    }
                    if (existing.has(n)) {
                        return "标签已存在";
                    }
                    return (await this.git.isValidTagName(root, n)) ? undefined : "标签名不合法";
                },
            })
        )?.trim();
        if (!name) {
            return;
        }
        const message = await vscode.window.showInputBox({
            prompt: `标签 ${name} 的说明（可选）`,
            placeHolder: "填写则创建附注标签；留空创建轻量标签",
        });
        if (message === undefined) {
            return;
        }
        const remotes = await this.git.remotes(root);
        type Mode = vscode.QuickPickItem & { remote?: string };
        const modes: Mode[] = [
            { label: "仅在本地创建" },
            ...remotes.map((r) => ({ label: `创建并推送到 ${r}`, remote: r })),
        ];
        const mode = modes.length > 1 ? await vscode.window.showQuickPick(modes, { placeHolder: `新标签 ${name}` }) : modes[0];
        if (!mode) {
            return;
        }
        const args = message.trim() ? ["tag", "-a", name, "-m", message.trim(), hash] : ["tag", name, hash];
        if (!(await this.run(root, `新建标签 ${name}`, args))) {
            return;
        }
        if (mode.remote) {
            await this.run(root, `推送标签 ${name}`, ["push", mode.remote, `refs/tags/${name}`]);
        }
    }

    async tagAction(action: TagAction, name: string): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        switch (action) {
            case "push": {
                const remote = await this.pickRemote(root, `把标签 ${name} 推送到哪个远程？`);
                if (!remote) {
                    void vscode.window.showWarningMessage("仓库没有配置远程。");
                    return;
                }
                if (await this.confirm(`推送标签 ${name} → ${remote}？`, "推送")) {
                    await this.run(root, `推送标签 ${name}`, ["push", remote, `refs/tags/${name}`]);
                }
                return;
            }
            case "delete":
                if (
                    await this.confirm(
                        `删除本地标签 ${name}？`,
                        "删除",
                        "只删除本地标签；如果已推送，远程标签仍然保留（为安全起见请到 GitLab 删除）。"
                    )
                ) {
                    await this.run(root, `删除标签 ${name}`, ["tag", "-d", name]);
                }
                return;
        }
    }

    // ---------------------------------------------------------------- Stash 与未提交的改动

    async stashChanges(): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const refs = await this.host.loadRefs(root);
        if (!refs.uncommitted) {
            void vscode.window.showInformationMessage("没有需要 Stash 的改动。");
            return;
        }
        const message = await vscode.window.showInputBox({
            prompt: "Stash 说明（可选）",
            placeHolder: "留空则使用默认说明「WIP on 分支: 提交」",
        });
        if (message === undefined) {
            return;
        }
        const mode = await vscode.window.showQuickPick(
            [
                { label: "包含未跟踪文件", description: "推荐：新建的文件也一起保存", untracked: true },
                { label: "仅已跟踪文件", description: "未跟踪的新文件留在工作区", untracked: false },
            ],
            { placeHolder: `Stash ${refs.uncommitted} 个文件的改动` }
        );
        if (!mode) {
            return;
        }
        const args = ["stash", "push"];
        if (mode.untracked) {
            args.push("--include-untracked");
        }
        if (message.trim()) {
            args.push("-m", message.trim());
        }
        await this.run(root, "Stash 改动", args);
    }

    async stashAction(action: StashAction, ref: string, hash: string): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        // stash@{n} 的编号会随新增/删除变化，执行前确认它仍是用户选中的那一条
        const now = (await this.git.exec(root, ["rev-parse", "--verify", "-q", ref], { allowExitCodes: [1] }).catch(() => "")).trim();
        if (now !== hash) {
            void vscode.window.showWarningMessage("Stash 列表已变化，请刷新后重试。");
            this.host.refresh();
            return;
        }
        const refs = await this.host.loadRefs(root);
        const message = refs.stashes.find((s) => s.hash === hash)?.message ?? "";
        switch (action) {
            case "apply":
                await this.run(root, `应用 ${ref}`, ["stash", "apply", ref]);
                return;
            case "pop":
                await this.run(root, `恢复 ${ref}`, ["stash", "pop", ref]);
                return;
            case "drop":
                if (
                    await this.confirm(
                        `删除 ${ref}？`,
                        "删除",
                        `${message}\n删除后基本无法找回。`
                    )
                ) {
                    await this.run(root, `删除 ${ref}`, ["stash", "drop", ref]);
                }
                return;
            case "branch": {
                const name = await this.askBranchName(root, `从 ${ref} 新建分支（基于创建 stash 时的提交，并恢复改动）`);
                if (name) {
                    await this.run(root, `从 ${ref} 新建分支 ${name}`, ["stash", "branch", name, ref]);
                }
                return;
            }
        }
    }

    async workingAction(action: WorkingAction): Promise<void> {
        if (action === "openScm") {
            await vscode.commands.executeCommand("workbench.view.scm");
            return;
        }
        if (action === "stash") {
            await this.stashChanges();
            return;
        }
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        if (action === "discardAll") {
            if (
                await this.confirm(
                    "丢弃全部已跟踪文件的改动？",
                    "丢弃",
                    "将执行 git reset --hard HEAD：已修改、已暂存的内容全部还原，无法撤销。未跟踪的新文件不受影响。"
                )
            ) {
                await this.run(root, "丢弃改动", ["reset", "--hard", "HEAD"]);
            }
            return;
        }
        // cleanUntracked：先预览要删的文件
        const preview = (await this.git.exec(root, ["clean", "-nd"])).split(/\r?\n/).filter(Boolean);
        if (preview.length === 0) {
            void vscode.window.showInformationMessage("没有未跟踪的文件。");
            return;
        }
        const list = preview.map((l) => l.replace(/^Would remove /, ""));
        if (
            await this.confirm(
                `删除 ${list.length} 个未跟踪的文件 / 目录？`,
                "删除",
                list.slice(0, 15).join("\n") + (list.length > 15 ? `\n… 等 ${list.length} 项` : "") + "\n\n被 .gitignore 忽略的文件不会删除。删除后无法撤销。"
            )
        ) {
            await this.run(root, "删除未跟踪文件", ["clean", "-fd"]);
        }
    }

    /**
     * 对「未提交的改动」里选中的部分文件操作。webview 传来的只是路径，状态一律按当前工作区重新读取，
     * 避免列表过时导致误判（如文件已被别处暂存或删除）。未解决的冲突文件不参与，冲突有自己的菜单。
     */
    async workingFilesAction(action: WorkingFilesAction, paths: string[], dirs: string[]): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const wanted = new Set(paths);
        const files = (await this.git.getWorkingChanges(root)).filter((f) => wanted.has(f.path) && !(f.conflict && !f.conflict.resolved));
        if (!files.length) {
            void vscode.window.showInformationMessage("选中的文件已没有可操作的改动（冲突文件请先解决）。");
            this.host.refresh();
            return;
        }
        switch (action) {
            case "rollback":
                await this.rollbackFiles(root, files);
                return;
            case "stash":
                await this.stashFiles(root, files);
                return;
            case "ignore":
                await this.ignoreFiles(root, files, dirs);
                return;
            case "stage":
            case "unstage":
                await this.toggleStaged(root, files, action === "stage");
                return;
        }
    }

    /**
     * 暂存 / 取消暂存（git add -A / git restore --staged）。操作很快，不弹进度通知，免得连续点几个文件时通知闪个不停；
     * 失败时照常提示。
     */
    private async toggleStaged(root: string, files: ChangedFile[], stage: boolean): Promise<void> {
        const args = stage
            ? ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"]
            : ["--literal-pathspecs", "restore", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"];
        try {
            const paths = await this.matchablePaths(root, Actions.pathsOf(files), stage);
            if (paths.length) {
                await this.git.exec(root, args, { input: paths.join("\0") });
            }
        } catch (e) {
            await this.showFailure(root, stage ? "暂存" : "取消暂存", e);
        } finally {
            this.host.refresh();
        }
    }

    /**
     * 去掉 git add / git restore --staged 匹配不到的路径：只要有一个路径匹配不到，整条命令就报
     * 「pathspec did not match」失败。例如已暂存删除的文件（工作区、暂存区都没有了）再暂存；
     * 取消暂存时混进了未跟踪的新文件（暂存区、HEAD 都没有）。这些路径本来就无事可做，跳过即可。
     * 暂存：工作区存在或暂存区有；取消暂存：暂存区有或 HEAD 有。
     */
    private async matchablePaths(root: string, paths: string[], stage: boolean): Promise<string[]> {
        const inIndex = await this.existsAt(root, paths, ":");
        const inHead = stage ? [] : await this.existsAt(root, paths, "HEAD:");
        const onDisk = (p: string) =>
            lstat(path.join(root, p)).then(
                () => true,
                () => false
            );
        const keep = await Promise.all(paths.map(async (p, i) => inIndex[i] || (stage ? await onDisk(p) : inHead[i])));
        return paths.filter((_, i) => keep[i]);
    }

    /** 逐个查路径在暂存区（":"）或 HEAD（"HEAD:"）里是否存在 */
    private async existsAt(root: string, paths: string[], rev: ":" | "HEAD:"): Promise<boolean[]> {
        if (!paths.length) {
            return [];
        }
        const out = await this.git.exec(root, ["cat-file", "--batch-check=%(objecttype)"], { input: paths.map((p) => `${rev}${p}\n`).join("") });
        const types = out.split("\n");
        return paths.map((_, i) => !!types[i] && !types[i].endsWith("missing"));
    }

    /** 文件涉及的全部路径：重命名 / 复制还要带上原路径 */
    private static pathsOf(files: ChangedFile[]): string[] {
        return [...new Set(files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])))];
    }

    /** 确认框里列出的文件，最多 15 个 */
    private static listText(paths: string[]): string {
        return paths.slice(0, 15).join("\n") + (paths.length > 15 ? `\n… 等 ${paths.length} 个` : "");
    }

    /**
     * 回滚到 HEAD：HEAD 里有的路径用 git restore 还原（含暂存区）；HEAD 里没有的新文件先取消暂存，再移到回收站，
     * 不用 restore 直接删，误操作还能从回收站找回。
     */
    private async rollbackFiles(root: string, files: ChangedFile[]): Promise<void> {
        const all = Actions.pathsOf(files);
        // 逐个查 HEAD 里是否有这个路径，比按状态字母推断可靠（冲突解决后、重命名等情况）
        const check = await this.git.exec(root, ["cat-file", "--batch-check=%(objecttype)"], {
            input: all.map((p) => `HEAD:${p}\n`).join(""),
        });
        const types = check.split("\n");
        const inHead = all.filter((_, i) => types[i] && !types[i].endsWith("missing"));
        const newFiles = all.filter((p) => !inHead.includes(p));
        const tracked = new Set(files.filter((f) => !f.untracked).flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])));
        const detail = [
            inHead.length ? `还原为 HEAD 版本（${inHead.length}）：\n${Actions.listText(inHead)}` : "",
            newFiles.length ? `新文件移到回收站（${newFiles.length}）：\n${Actions.listText(newFiles)}` : "",
            inHead.length ? "已修改的内容还原后无法撤销。" : "",
        ]
            .filter(Boolean)
            .join("\n\n");
        if (!(await this.confirm(`回滚 ${files.length} 个文件的改动？`, "回滚", detail))) {
            return;
        }
        const pathspec = (ps: string[]) => ps.join("\0");
        const fromFile = ["--pathspec-from-file=-", "--pathspec-file-nul"];
        try {
            if (inHead.length) {
                await this.exec(
                    root,
                    "回滚文件",
                    ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", ...fromFile],
                    undefined,
                    pathspec(inHead)
                );
            }
            const stagedNew = newFiles.filter((p) => tracked.has(p));
            if (stagedNew.length) {
                await this.exec(root, "取消暂存新文件", ["--literal-pathspecs", "restore", "--staged", ...fromFile], undefined, pathspec(stagedNew));
            }
        } catch (e) {
            await this.showFailure(root, "回滚文件", e);
            this.host.refresh();
            return;
        }
        await this.deleteFiles(root, newFiles);
        this.host.refresh();
    }

    /** 把仓库内的文件移到回收站；回收站不可用时询问是否直接删除 */
    private async deleteFiles(root: string, paths: string[]): Promise<void> {
        const base = path.resolve(root);
        const uris = paths
            .map((p) => path.resolve(base, p))
            // 只删仓库目录内的文件
            .filter((abs) => abs.startsWith(base + path.sep))
            .map((abs) => vscode.Uri.file(abs));
        const failed: vscode.Uri[] = [];
        for (const uri of uris) {
            try {
                await vscode.workspace.fs.delete(uri, { useTrash: true });
            } catch (e) {
                if (!(e instanceof vscode.FileSystemError && e.code === "FileNotFound")) {
                    failed.push(uri);
                }
            }
        }
        if (!failed.length) {
            return;
        }
        const names = failed.map((u) => path.relative(base, u.fsPath).replace(/\\/g, "/"));
        if (await this.confirm(`${failed.length} 个新文件无法移到回收站，直接删除？`, "直接删除", `${Actions.listText(names)}\n\n直接删除后无法恢复。`)) {
            for (const uri of failed) {
                try {
                    await vscode.workspace.fs.delete(uri, { useTrash: false });
                } catch (e) {
                    void vscode.window.showErrorMessage(`删除 ${path.relative(base, uri.fsPath)} 失败：${String(e)}`);
                }
            }
        }
    }

    /** 只 Stash 选中的文件（git stash push -- <paths>），选中了未跟踪文件时带上 --include-untracked */
    private async stashFiles(root: string, files: ChangedFile[]): Promise<void> {
        const message = await vscode.window.showInputBox({
            prompt: `Stash ${files.length} 个文件的改动，说明（可选）`,
            placeHolder: "留空则使用默认说明「WIP on 分支: 提交」",
        });
        if (message === undefined) {
            return;
        }
        const args = ["--literal-pathspecs", "stash", "push"];
        if (files.some((f) => f.untracked)) {
            args.push("--include-untracked");
        }
        if (message.trim()) {
            args.push("-m", message.trim());
        }
        args.push("--pathspec-from-file=-", "--pathspec-file-nul");
        // git stash push 只认暂存区里有的路径（未跟踪文件另算），已暂存删除的文件会让整条命令报 pathspec did not match。
        // 这类文件先按 HEAD 放回暂存区（变成未暂存的删除），stash 就能带上这个删除；暂存区和 HEAD 都没有的路径直接跳过
        const all = Actions.pathsOf(files);
        const matchable = new Set(await this.matchablePaths(root, all, true));
        const gone = all.filter((p) => !matchable.has(p));
        const goneInHead = await this.existsAt(root, gone, "HEAD:");
        const restore = gone.filter((_, i) => goneInHead[i]);
        const paths = all.filter((p) => matchable.has(p) || restore.includes(p));
        if (!paths.length) {
            void vscode.window.showInformationMessage("选中的文件已没有可以 Stash 的改动。");
            this.host.refresh();
            return;
        }
        if (
            restore.length &&
            !(await this.run(root, "准备 Stash 已暂存的删除", ["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], {
                input: restore.join("\0"),
                refresh: false,
            }))
        ) {
            this.host.refresh();
            return;
        }
        await this.run(root, `Stash ${files.length} 个文件`, args, { input: paths.join("\0") });
    }

    /**
     * 未跟踪文件加入仓库根目录的 .gitignore。dirs 里的目录下没有已跟踪文件时整个目录写一条 /dir/，
     * 否则逐个文件写。已跟踪的文件加进 .gitignore 也不会停止跟踪，直接跳过并说明。
     */
    private async ignoreFiles(root: string, files: ChangedFile[], dirs: string[]): Promise<void> {
        const untracked = files.filter((f) => f.untracked).map((f) => f.path);
        const skipped = files.length - untracked.length;
        if (!untracked.length) {
            void vscode.window.showInformationMessage("选中的都是已跟踪的文件，加入 .gitignore 不会停止跟踪，未做改动。");
            return;
        }
        const wholeDirs: string[] = [];
        for (const dir of dirs) {
            const tracked = await this.git.exec(root, ["--literal-pathspecs", "ls-files", "-z", "--", dir]);
            if (!tracked && untracked.some((p) => p.startsWith(dir + "/"))) {
                wholeDirs.push(dir);
            }
        }
        const single = untracked.filter((p) => !wholeDirs.some((d) => p.startsWith(d + "/")));
        // 前导 / 锚定到仓库根目录；转义通配符和行尾空格，让路径按字面匹配
        const entry = (p: string, dir: boolean) => "/" + p.replace(/[\\*?[\]]/g, "\\$&").replace(/ +$/, (s) => s.replace(/ /g, "\\ ")) + (dir ? "/" : "");
        const entries = [...wholeDirs.map((d) => entry(d, true)), ...single.map((p) => entry(p, false))];
        const uri = vscode.Uri.file(path.join(root, ".gitignore"));
        let text = "";
        try {
            text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
        } catch {
            // 还没有 .gitignore，新建
        }
        const existing = new Set(text.split(/\r?\n/).map((l) => l.trim()));
        const added = entries.filter((e) => !existing.has(e));
        if (added.length) {
            const eol = text.includes("\r\n") ? "\r\n" : "\n";
            const prefix = text && !text.endsWith("\n") ? eol : "";
            try {
                await vscode.workspace.fs.writeFile(uri, Buffer.from(text + prefix + added.join(eol) + eol, "utf8"));
            } catch (e) {
                void vscode.window.showErrorMessage(`写入 .gitignore 失败：${String(e)}`);
                return;
            }
        }
        this.host.refresh();
        void vscode.window.showInformationMessage(
            `已加入 .gitignore：${added.length ? added.join("、") : "（这些条目已存在）"}` + (skipped ? `；跳过 ${skipped} 个已跟踪的文件` : "")
        );
    }

    /**
     * 暂存勾选的文件（含未跟踪的新文件），返回它们涉及的全部路径（重命名带原路径）；没有可操作的改动或暂存失败时返回 undefined。
     * 未解决的冲突文件不参与。
     */
    private async stagePicked(root: string, paths: string[]): Promise<string[] | undefined> {
        const wanted = new Set(paths);
        const files = (await this.git.getWorkingChanges(root)).filter((f) => wanted.has(f.path) && !(f.conflict && !f.conflict.resolved));
        if (!files.length) {
            void vscode.window.showInformationMessage("勾选的文件已没有可提交的改动。");
            this.host.refresh();
            return undefined;
        }
        const all = Actions.pathsOf(files);
        // 已暂存删除等工作区里没有的路径不用 add
        const toAdd = await this.matchablePaths(root, all, true);
        if (toAdd.length) {
            const ok = await this.run(root, `暂存 ${files.length} 个文件`, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
                input: toAdd.join("\0"),
            });
            if (!ok) {
                return undefined;
            }
        }
        return all;
    }

    /**
     * 用 AI 生成提交信息（Copilot / 通义灵码 / GitLens，见 commitAi.ts）。这几个都是「暂存区有改动时只看暂存区，
     * 否则看全部改动」，所以先把勾选的文件暂存，让生成内容对上要提交的文件。
     * 结果写进源代码管理输入框，onChange 时调用方同步给面板。返回成功生成的 AI。
     */
    async generateCommitMessage(paths: string[], onChange: () => void): Promise<CommitAi | undefined> {
        const root = this.requireRoot();
        if (!root) {
            return undefined;
        }
        const repo = getGitRepository(root);
        if (!repo) {
            void vscode.window.showWarningMessage("VS Code 的 Git 扩展还没有识别这个仓库，无法用 AI 生成提交信息。");
            return undefined;
        }
        if (paths.length && !(await this.stagePicked(root, paths))) {
            return undefined;
        }
        return generateCommitMessageWithAi(repo, this.host.globalState, onChange);
    }

    /** ✨ 按钮提示里「将用哪个 AI 生成」，空字符串表示没有可用的 */
    commitAiLabel(): Promise<string> {
        return aiLabel(this.host.globalState);
    }

    /**
     * 面板里的提交信息输入框提交：paths 为勾选的文件，先暂存它们（含未跟踪的新文件），再只提交这些文件
     * （git commit -- 路径，暂存区里其他没勾选的文件不会被带上，保持已暂存）；paths 为空时提交整个暂存区。
     * 合并 / cherry-pick / revert 进行中 git 不允许只提交部分文件，此时提交整个暂存区。
     * 提交信息写进临时文件用 -F 传（标准输入要留给路径列表），换行、引号、中文都原样保留。
     * push 为 true 时提交成功后推送当前分支。返回是否已提交。
     */
    async commitWithMessage(paths: string[], message: string, push: boolean): Promise<boolean> {
        const root = this.requireRoot();
        if (!root) {
            return false;
        }
        if (!message.trim()) {
            void vscode.window.showWarningMessage("请先填写提交信息。");
            return false;
        }
        let commitPaths: string[] = [];
        if (paths.length) {
            const all = await this.stagePicked(root, paths);
            if (!all) {
                return false;
            }
            if (!(await this.git.getOperation(root).catch(() => undefined))) {
                commitPaths = await this.matchablePaths(root, all, false);
            }
        } else if (!(await this.git.exec(root, ["diff", "--cached", "--name-only", "-z"]).catch(() => "")).length) {
            void vscode.window.showInformationMessage("暂存区没有改动。请先勾选要提交的文件。");
            return false;
        }

        const msgFile = path.join(os.tmpdir(), `git-panel-commit-${process.pid}-${Date.now()}.txt`);
        await writeFile(msgFile, message, "utf8");
        let ok: boolean;
        try {
            const args = commitPaths.length
                ? ["--literal-pathspecs", "commit", "-F", msgFile, "--pathspec-from-file=-", "--pathspec-file-nul"]
                : ["commit", "-F", msgFile];
            ok = await this.run(root, "提交", args, commitPaths.length ? { input: commitPaths.join("\0") } : {});
        } finally {
            void rm(msgFile, { force: true });
        }
        if (!ok) {
            return false;
        }
        if (push) {
            await this.pushAfterCommit(root);
        } else {
            const { head, headBranch } = await this.git.getHead(root);
            void vscode.window.showInformationMessage(`已提交 ${head?.slice(0, 8) ?? ""} 到 ${headBranch ?? "游离 HEAD"}。`);
        }
        return true;
    }

    /** 「提交并推送」的推送部分：用户已选择推送，不再二次确认；没有上游时推送到远程同名分支并设为上游 */
    private async pushAfterCommit(root: string): Promise<void> {
        const refs = await this.host.loadRefs(root);
        const ref = refs.headBranch;
        if (!ref) {
            void vscode.window.showWarningMessage(`已提交，但当前是游离 HEAD，没有推送。`);
            return;
        }
        const branch = refs.local.find((b) => b.name === ref);
        if (branch?.upstream && !branch.gone) {
            if (branch.behind) {
                void vscode.window.showWarningMessage(
                    `已提交，但远程 ${branch.upstream} 有 ${branch.behind} 个本地没有的提交，推送会被拒绝，没有推送。请先 Pull 再推送。`
                );
                return;
            }
            const remoteName = branch.upstream.slice(0, branch.upstream.indexOf("/"));
            const remoteBranch = branch.upstream.slice(remoteName.length + 1);
            if (await this.run(root, `推送 ${ref} → ${branch.upstream}`, ["push", remoteName, `${ref}:${remoteBranch}`])) {
                void vscode.window.showInformationMessage(`已提交并推送到 ${branch.upstream}。`);
            }
            return;
        }
        const remotes = (await this.git.exec(root, ["remote"])).split(/\r?\n/).filter(Boolean);
        if (!remotes.length) {
            void vscode.window.showWarningMessage(`已提交，但仓库没有配置远程，没有推送。`);
            return;
        }
        const remoteName = remotes.length === 1 ? remotes[0] : await vscode.window.showQuickPick(remotes, { placeHolder: `已提交。把 ${ref} 推送到哪个远程？` });
        if (!remoteName) {
            return;
        }
        if (await this.run(root, `发布分支 ${ref} → ${remoteName}/${ref}`, ["push", "-u", remoteName, ref])) {
            void vscode.window.showInformationMessage(`已提交并发布分支到 ${remoteName}/${ref}。`);
        }
    }

    // ---------------------------------------------------------------- 冲突解决

    /**
     * 打开冲突文件：双方都有内容的文本文件用仿 WebStorm 的合并窗口（左 mine / 中 结果 / 右 theirs），
     * 删除类冲突、二进制文件等不能三栏合并的，改为选择整个文件用哪一边。
     */
    async openConflict(file: string): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const [op, conflicts] = await Promise.all([this.git.getOperation(root), this.git.getConflicts(root)]);
        const kind = conflicts.get(file);
        if (!kind) {
            void vscode.window.showInformationMessage(`${file} 的冲突已解决。`);
            this.host.refresh();
            return;
        }
        const uri = vscode.Uri.file(path.join(root, file));
        const mergeable = (kind === "bothModified" || kind === "bothAdded") && !(await isBinaryFile(uri));
        if (!mergeable) {
            await this.pickConflictSide(root, op, file, kind);
            return;
        }
        await this.host.openMergeTool({
            root,
            file,
            mineStage: kConflictSides[op?.kind ?? "merge"].mineStage,
            labels: await this.conflictLabels(root, op),
            noBase: kind === "bothAdded",
        });
    }

    /** 用 VS Code 内置合并编辑器打开冲突文件（合并窗口里「在内置合并编辑器中打开」） */
    async openBuiltinMerge(root: string, file: string): Promise<void> {
        const op = await this.git.getOperation(root);
        const uri = vscode.Uri.file(path.join(root, file));
        const sides = kConflictSides[op?.kind ?? "merge"];
        const labels = await this.conflictLabels(root, op);
        // 内置 Git 扩展管理的仓库用它的 git: 地址，合并编辑器才会出现「完成合并」按钮（完成后自动 git add）
        const managed = !!getGitRepository(root);
        const stageUri = (stage: 1 | 2 | 3) =>
            managed
                ? uri.with({ scheme: "git", query: JSON.stringify({ path: uri.fsPath, ref: `:${stage}` }) })
                : revisionUri(root, `:${stage}`, file);
        const theirsStage = sides.mineStage === 2 ? 3 : 2;
        await vscode.commands.executeCommand("_open.mergeEditor", {
            base: stageUri(1),
            input1: { uri: stageUri(sides.mineStage), ...labels.mine },
            input2: { uri: stageUri(theirsStage), ...labels.theirs },
            output: uri,
        });
        // 第一次打开时切到三列布局（仿 WebStorm）；之后尊重用户在编辑器标题栏里的选择
        if (!this.host.globalState.get<boolean>(kMergeLayoutKey)) {
            try {
                await vscode.commands.executeCommand("merge.columnLayout");
                await this.host.globalState.update(kMergeLayoutKey, true);
            } catch (e) {
                console.warn("[git-panel] 切换合并编辑器三列布局失败", e);
            }
        }
        if (!managed) {
            void vscode.window.showInformationMessage(
                "这个仓库不在内置 Git 扩展的管理范围内，合并编辑器里没有「完成合并」按钮。改好并保存后，在 Git 面板右键该文件 →「标记为已解决」。"
            );
        }
    }

    /** 合并编辑器左右两栏的标题和说明 */
    private async conflictLabels(
        root: string,
        op: Operation | undefined
    ): Promise<Record<"mine" | "theirs", { title: string; description?: string; detail?: string }>> {
        const sides = kConflictSides[op?.kind ?? "merge"];
        const commit = async (ref: string) => {
            const out = await this.git
                .exec(root, ["log", "-1", "--format=%h%x1f%s", ref])
                .catch(() => "");
            const [hash, subject] = out.trim().split("\x1f");
            return hash ? { description: `$(git-commit) ${hash}`, detail: subject } : {};
        };
        const { headBranch } = await this.git.getHead(root);
        const head = await commit("HEAD");
        const local = {
            title: sides.mine,
            description: [headBranch ? `$(git-branch) ${headBranch}` : "", head.description].filter(Boolean).join("  "),
            detail: "你的改动",
        };
        switch (op?.kind) {
            case "merge": {
                // MERGE_MSG 首行如「Merge branch 'feat/x' of https://… into main」
                const source = /^Merge (?:remote-tracking branch|branch|tag|commit) '([^']+)'/.exec(op.detail ?? "")?.[1];
                const incoming = await commit("MERGE_HEAD");
                return {
                    mine: local,
                    theirs: {
                        title: sides.theirs,
                        description: [source ? `$(git-branch) ${source}` : "", incoming.description].filter(Boolean).join("  "),
                        detail: "要合并进来的改动",
                    },
                };
            }
            case "rebase": {
                const replaying = await commit("REBASE_HEAD");
                return {
                    mine: { title: sides.mine, description: replaying.description, detail: replaying.detail ?? "正在重放的提交" },
                    theirs: { title: sides.theirs, description: head.description, detail: "变基目标及已经变基完成的提交" },
                };
            }
            case "cherryPick": {
                const picked = await commit("CHERRY_PICK_HEAD");
                return { mine: local, theirs: { title: sides.theirs, ...picked } };
            }
            case "revert": {
                const reverted = await commit("REVERT_HEAD");
                return {
                    mine: local,
                    theirs: { title: sides.theirs, description: reverted.description, detail: reverted.detail && `撤销：${reverted.detail}` },
                };
            }
            default:
                // 没有进行中的操作也会有冲突，如 stash pop / apply：右栏是 stash 里的改动
                return { mine: local, theirs: { title: sides.theirs, detail: "Stash 等传入的改动" } };
        }
    }

    /** 不能三栏合并的冲突：选择整个文件用哪一边（某一边已删除时即「删除文件」） */
    private async pickConflictSide(root: string, op: Operation | undefined, file: string, kind: ConflictKind): Promise<void> {
        const sides = kConflictSides[op?.kind ?? "merge"];
        const has = (side: ConflictSide) => kStageExists[kind][(side === "mine" ? sides.mineStage : 5 - sides.mineStage) - 2];
        const item = (side: ConflictSide) => ({
            label: `$(check) 用${sides[side]}的版本`,
            description: has(side) ? "保留文件" : "删除文件",
            side,
        });
        const working = vscode.Uri.file(path.join(root, file));
        const exists = await vscode.workspace.fs.stat(working).then(
            () => true,
            () => false
        );
        const items: (vscode.QuickPickItem & { side?: ConflictSide; open?: boolean })[] = [
            item("mine"),
            item("theirs"),
            ...(exists ? [{ label: "$(go-to-file) 在编辑器中打开", description: "手动处理后右键「标记为已解决」", open: true }] : []),
        ];
        const pick = await vscode.window.showQuickPick(items, {
            placeHolder: `${file}：${conflictKindText(kind, op?.kind ?? "merge")}，选择保留哪一边`,
        });
        if (pick?.side) {
            await this.resolveConflicts([file], pick.side);
        } else if (pick?.open) {
            await vscode.window.showTextDocument(working, { preview: true });
        }
    }

    /**
     * 整个文件用某一边的版本并标记已解决：该边有文件时 checkout --ours/--theirs 再 add，没有时 git rm。
     * 多个文件时先确认；工作区里对这些文件的手动修改会被覆盖。
     */
    async resolveConflicts(files: string[], side: ConflictSide, inRoot?: string): Promise<void> {
        const root = inRoot ?? this.requireRoot();
        if (!root) {
            return;
        }
        const [op, conflicts] = await Promise.all([this.git.getOperation(root), this.git.getConflicts(root)]);
        const targets = files.filter((f) => conflicts.has(f));
        if (!targets.length) {
            this.host.refresh();
            return;
        }
        const sides = kConflictSides[op?.kind ?? "merge"];
        const stage = side === "mine" ? sides.mineStage : sides.mineStage === 2 ? 3 : 2;
        if (
            targets.length > 1 &&
            !(await this.confirm(
                `${targets.length} 个冲突文件全部用${sides[side]}的版本？`,
                `全部用${sides[side]}`,
                `工作区里对这些文件的手动修改会被覆盖。\n${targets.slice(0, 10).join("\n")}${targets.length > 10 ? `\n…等 ${targets.length} 个` : ""}`
            ))
        ) {
            return;
        }
        const keep = targets.filter((f) => kStageExists[conflicts.get(f)!][stage - 2]);
        const remove = targets.filter((f) => !keep.includes(f));
        const title = `用${sides[side]}的版本解决冲突`;
        try {
            if (keep.length) {
                await this.exec(root, title, ["checkout", stage === 2 ? "--ours" : "--theirs", "--", ...keep]);
                await this.git.exec(root, ["add", "--", ...keep]);
            }
            if (remove.length) {
                await this.git.exec(root, ["rm", "--quiet", "-f", "--", ...remove]);
            }
        } catch (e) {
            void vscode.window.showErrorMessage(`${title} 失败：${errorText(e)}`);
        } finally {
            this.host.refresh();
        }
    }

    /** 已在编辑器里手动改好的冲突文件：保存后检查冲突标记，再 git add（文件已删除时记为删除） */
    async markResolved(file: string): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const uri = vscode.Uri.file(path.join(root, file));
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase());
        if (doc?.isDirty) {
            await doc.save();
        }
        let text: string | undefined;
        try {
            text = doc ? doc.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
        } catch {
            // 文件已删除：按删除处理
        }
        if (
            text !== undefined &&
            /^(<{7}|>{7})(\s|$)/m.test(text) &&
            !(await this.confirm(
                `${file} 里还有冲突标记（<<<<<<< / >>>>>>>），仍然标记为已解决？`,
                "仍然标记",
                "标记后这些标记会原样进入提交。"
            ))
        ) {
            return;
        }
        // -A：文件已删除时把删除记入暂存区
        await this.run(root, `标记 ${file} 为已解决`, ["add", "-A", "--", file]);
    }

    // ---------------------------------------------------------------- 进行中的合并 / 变基

    async operationAction(action: OperationAction): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const op = await this.git.getOperation(root);
        if (!op) {
            void vscode.window.showInformationMessage("当前没有进行中的合并、变基或 Cherry-pick。");
            this.host.refresh();
            return;
        }
        const text = kOperationText[op.kind];
        const cmd = kOperationCommand[op.kind];
        switch (action) {
            case "continue": {
                if (op.conflicts > 0) {
                    const pick = await vscode.window.showWarningMessage(
                        `还有 ${op.conflicts} 个冲突文件未解决。`,
                        { modal: true, detail: "在 Git 面板的冲突分组里逐个解决（三栏合并，或整个文件用某一边）后再继续。" },
                        "解决冲突"
                    );
                    if (pick) {
                        this.host.showConflicts();
                    }
                    return;
                }
                // 不弹编辑器，沿用 git 自动生成的提交信息
                await this.run(root, `继续${text}`, [cmd, "--continue"], { env: { GIT_EDITOR: "true" } });
                return;
            }
            case "skip":
                if (
                    await this.confirm(
                        `跳过当前这个提交，继续${text}？`,
                        "跳过",
                        "该提交的改动不会出现在结果中，工作区里对它的冲突处理也会丢弃。"
                    )
                ) {
                    await this.run(root, `跳过并继续${text}`, [cmd, "--skip"], { env: { GIT_EDITOR: "true" } });
                }
                return;
            case "abort":
                if (
                    await this.confirm(
                        `中止${text}？`,
                        "中止",
                        `将回到${text}开始前的状态，已解决的冲突和这次${text}产生的改动都会丢弃。`
                    )
                ) {
                    await this.run(root, `中止${text}`, [cmd, "--abort"]);
                }
                return;
        }
    }

    // ---------------------------------------------------------------- 分支弹窗

    async showBranchesPopup(): Promise<void> {
        const root = this.requireRoot();
        if (!root) {
            return;
        }
        const refs = await this.host.loadRefs(root);
        type Item = vscode.QuickPickItem & {
            run?: () => Promise<void> | void;
            branch?: { name: string; remote: boolean };
        };
        const fav = new Set(refs.favorites);
        const track = (ahead?: number, behind?: number, gone?: boolean) =>
            gone ? "上游已删除" : [ahead ? `↑${ahead}` : "", behind ? `↓${behind}` : ""].filter(Boolean).join(" ");

        const sortFav = <T extends { name: string }>(list: T[]) =>
            [...list].sort((a, b) => Number(fav.has(b.name)) - Number(fav.has(a.name)));

        const op = refs.operation;
        const opItems: Item[] = op
            ? [
                  { label: describeOperation(op), kind: vscode.QuickPickItemKind.Separator },
                  { label: `$(check) 继续${kOperationText[op.kind]}`, description: op.detail, run: () => this.operationAction("continue") },
                  ...(op.kind === "rebase" || op.kind === "cherryPick"
                      ? [{ label: "$(debug-step-over) 跳过当前提交", run: () => this.operationAction("skip") }]
                      : []),
                  { label: `$(close) 中止${kOperationText[op.kind]}`, run: () => this.operationAction("abort") },
                  ...(op.conflicts
                      ? [{ label: "$(warning) 解决冲突…", description: `${op.conflicts} 个文件`, run: () => this.host.showConflicts() }]
                      : []),
                  { label: "", kind: vscode.QuickPickItemKind.Separator },
              ]
            : [];

        const items: Item[] = [
            ...opItems,
            {
                label: "$(add) 新建分支…",
                run: () => this.branchAction("newBranchFrom", refs.headBranch ?? "HEAD", false),
            },
            { label: "$(cloud-download) Fetch", description: "fetch --all --prune", run: () => this.fetch() },
            { label: "$(arrow-down) Pull", description: refs.headBranch, run: () => this.pullCurrent() },
            ...(refs.headBranch
                ? [{ label: "$(arrow-up) Push", description: refs.headBranch, run: () => this.branchAction("push", refs.headBranch!, false) }]
                : []),
            ...(refs.uncommitted
                ? [{ label: "$(archive) Stash 改动…", description: `${refs.uncommitted} 个文件`, run: () => this.stashChanges() }]
                : []),
            { label: "本地分支", kind: vscode.QuickPickItemKind.Separator },
            ...sortFav(refs.local).map((b) => ({
                label: `${fav.has(b.name) ? "$(star-full)" : "$(git-branch)"} ${b.name}`,
                description: [b.name === refs.headBranch ? "当前" : "", track(b.ahead, b.behind, b.gone)].filter(Boolean).join("  "),
                detail: undefined,
                branch: { name: b.name, remote: false },
            })),
            { label: "远程分支", kind: vscode.QuickPickItemKind.Separator },
            ...sortFav(refs.remote).map((b) => ({
                label: `${fav.has(b.name) ? "$(star-full)" : "$(cloud)"} ${b.name}`,
                branch: { name: b.name, remote: true },
            })),
        ];

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: `${refs.headBranch ?? "游离 HEAD"} — 选择分支或操作`,
            matchOnDescription: true,
        });
        if (!picked) {
            return;
        }
        if (picked.run) {
            await picked.run();
            return;
        }
        if (picked.branch) {
            await this.showBranchMenu(root, refs, picked.branch.name, picked.branch.remote);
        }
    }

    private async showBranchMenu(root: string, refs: Refs, name: string, remote: boolean): Promise<void> {
        const isCurrent = !remote && name === refs.headBranch;
        const current = refs.headBranch ?? "HEAD";
        const entries: { label: string; action: BranchAction | "favorite" }[] = [];
        if (!isCurrent) {
            entries.push({ label: "$(check) Checkout", action: "checkout" });
        }
        entries.push({ label: `$(add) 从 ${name} 新建分支…`, action: "newBranchFrom" });
        if (!isCurrent) {
            entries.push(
                { label: `$(git-compare) 与 ${current} 比较`, action: "compareWithCurrent" },
                { label: `$(git-merge) 合并到 ${current}`, action: "mergeIntoCurrent" },
                { label: `$(repo-forked) 将 ${current} 变基到 ${name}`, action: "rebaseCurrentOnto" }
            );
        }
        entries.push(
            { label: "$(git-compare) 与其他分支比较…", action: "compareWithOther" },
            { label: "$(git-merge) 合并到其他分支…", action: "mergeIntoOther" },
            { label: `$(repo-forked) 将其他分支变基到 ${name}…`, action: "rebaseOtherOnto" }
        );
        if (!remote) {
            entries.push(
                { label: "$(arrow-up) Push", action: "push" },
                { label: isCurrent ? "$(arrow-down) Pull" : "$(arrow-down) 更新（快进）", action: "pull" },
                { label: "$(edit) 重命名…", action: "rename" }
            );
        }
        entries.push({
            label: refs.favorites.includes(name) ? "$(star-empty) 取消收藏" : "$(star-full) 收藏",
            action: "favorite",
        });
        entries.push({ label: "$(copy) 复制分支名", action: "copyName" });
        if (!remote && !isCurrent) {
            entries.push({ label: "$(trash) 删除", action: "delete" });
        }

        const pick = await vscode.window.showQuickPick(entries, { placeHolder: name });
        if (!pick) {
            return;
        }
        if (pick.action === "favorite") {
            this.host.toggleFavorite(root, name);
            return;
        }
        await this.branchAction(pick.action, name, remote);
    }
}
