import * as path from "path";
import * as vscode from "vscode";
import type { Refs } from "../shared/protocol";
import { Actions, describeOperation } from "./actions";
import { Git } from "./git";
import type { GitExtension } from "./gitApi";
import { LogViewProvider } from "./logView";
import { MergeTool } from "./mergeTool";
import { RepoTracker } from "./repoTracker";
import { kRevisionScheme, RevisionContentProvider, workingUriOf } from "./revisionContent";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const gitExtension = vscode.extensions.getExtension<GitExtension>("vscode.git");
    if (!gitExtension) {
        void vscode.window.showWarningMessage("Git Panel 需要内置的 Git 扩展，请确认未被禁用。");
        return;
    }
    const exports = gitExtension.isActive ? gitExtension.exports : await gitExtension.activate();
    if (!exports.enabled) {
        void vscode.window.showWarningMessage("内置 Git 扩展已被禁用（git.enabled = false），Git Panel 无法工作。");
        return;
    }
    const gitApi = exports.getAPI(1);
    const git = new Git(gitApi.git.path || "git");
    const tracker = new RepoTracker(gitApi, git, context.workspaceState);

    // 状态栏：拆成相邻两项，「Git: 项目名」点击切换 Git 项目，「› 分支」点击打开分支弹窗（仿 WebStorm 右下角）
    // 两项优先级紧挨且略高于 99：其他扩展常用整数优先级（如 99），夹在两项之间会把项目名和分支名隔开
    const repoItem = vscode.window.createStatusBarItem("gitPanel.repo", vscode.StatusBarAlignment.Left, 99.0002);
    repoItem.name = "Git Panel 项目";
    repoItem.command = "gitPanel.switchRepo";
    const statusBar = vscode.window.createStatusBarItem("gitPanel.branch", vscode.StatusBarAlignment.Left, 99.0001);
    statusBar.name = "Git Panel 分支";
    statusBar.command = "gitPanel.branches";
    // 状态栏：历史图标，点击显示当前文件的历史（无打开文件时为整个仓库），再点收起
    const historyItem = vscode.window.createStatusBarItem("gitPanel.history", vscode.StatusBarAlignment.Left, 98.99);
    historyItem.name = "Git Panel 历史";
    historyItem.text = "$(history)";
    historyItem.command = "gitPanel.toggleHistory";
    historyItem.tooltip = "Git 历史：当前文件（没有打开文件时为整个仓库）\n再次点击收起面板";
    // 状态栏：对比 / 回滚当前文件，直接委托给内置 Git 命令（回滚由内置 Git 弹窗确认）
    const compareItem = vscode.window.createStatusBarItem("gitPanel.compareChanges", vscode.StatusBarAlignment.Left, 98.98);
    compareItem.name = "Git Panel 对比改动";
    compareItem.text = "$(diff)";
    compareItem.command = "gitPanel.compareChanges";
    compareItem.tooltip = "对比当前文件改动";
    const revertItem = vscode.window.createStatusBarItem("gitPanel.revertFile", vscode.StatusBarAlignment.Left, 98.97);
    revertItem.name = "Git Panel 回滚当前文件";
    revertItem.text = "$(discard)";
    revertItem.command = "gitPanel.revertFile";
    revertItem.tooltip = "回滚当前文件改动（会先确认）";
    const fileItems = [historyItem, compareItem, revertItem];

    const updateStatusBar = (refs: Refs | undefined) => {
        const info = tracker.currentInfo();
        const enabled = vscode.workspace.getConfiguration("gitPanel").get<boolean>("showStatusBarBranch", true);
        for (const item of fileItems) {
            if (info) {
                item.show();
            } else {
                item.hide();
            }
        }
        if (!enabled || !info || !refs) {
            repoItem.hide();
            statusBar.hide();
            return;
        }
        const branch = refs.local.find((b) => b.name === refs.headBranch);
        const sync = [branch?.ahead ? `↑${branch.ahead}` : "", branch?.behind ? `↓${branch.behind}` : ""]
            .filter(Boolean)
            .join(" ");
        const name = refs.headBranch ?? (refs.head ? refs.head.slice(0, 8) : "空仓库");
        const op = refs.operation;
        // 与内置 Git 的「$(repo) 仓库 $(git-branch) 分支」区分：换用源代码管理图标并加「Git:」前缀
        repoItem.text = `${op ? "$(warning)" : tracker.pinned ? "$(pinned)" : "$(source-control)"} Git: ${info.name}`;
        repoItem.tooltip =
            `Git Panel\n${info.root}\n点击：切换 Git 项目` + (tracker.pinned ? "\n已锁定当前仓库，不随编辑器切换" : "");
        statusBar.text = `$(git-branch) ${name}${sync ? " " + sync : ""}` + (op ? ` · ${describeOperation(op)}` : "");
        statusBar.tooltip =
            `Git Panel\n${info.root}\n分支：${name}${sync ? `（${sync}）` : ""}` +
            (op ? `\n${describeOperation(op)}${op.detail ? `：${op.detail}` : ""}\n点击：继续 / 中止` : "\n点击：分支与操作");
        // 扩展只能用错误/警告两种底色；锁定或有进行中的操作时用警告底色提醒，平时保持默认
        const background = tracker.pinned || op ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
        repoItem.backgroundColor = background;
        statusBar.backgroundColor = background;
        repoItem.show();
        statusBar.show();
    };

    let actions: Actions;
    const provider = new LogViewProvider(
        context.extensionUri,
        git,
        tracker,
        context.workspaceState,
        () => actions,
        updateStatusBar
    );
    actions = new Actions({
        git,
        currentRoot: () => tracker.currentInfo()?.root,
        loadRefs: (root) => provider.loadRefs(root),
        refresh: () => provider.refresh(),
        filterLog: (branches) => provider.filterLog(branches),
        compareBranchFiles: (ref, base) => provider.compareBranchFiles(ref, base),
        toggleFavorite: (root, ref) => provider.toggleFavorite(root, ref),
        showConflicts: () => provider.showConflicts(),
        globalState: context.globalState,
        openMergeTool: (request) => mergeTool.open(request),
    });
    const mergeTool = new MergeTool(context.extensionUri, git, {
        acceptSide: (root, file, side) => actions.resolveConflicts([file], side, root),
        openBuiltin: (root, file) => actions.openBuiltinMerge(root, file),
        refresh: () => provider.refresh(),
    });

    /**
     * 显示文件/文件夹的 Git 历史。
     * uri 为空时取当前编辑器的文件；仍为空则显示当前仓库的完整日志。
     * toggle 为 true（状态栏图标）且面板已在显示同一内容时，收起面板。
     */
    const showHistory = async (uri: vscode.Uri | undefined, toggle: boolean) => {
        const editorUri = vscode.window.activeTextEditor?.document.uri;
        if (!uri && editorUri?.scheme === kRevisionScheme && toggle && provider.visible) {
            // 当前是文件历史里自动打开的 diff：再次点击图标收起面板
            await vscode.commands.executeCommand("workbench.action.closePanel");
            return;
        }
        // Git Panel 打开的 diff 按对应的工作区文件处理
        const editorFile =
            editorUri?.scheme === "file"
                ? editorUri
                : editorUri?.scheme === kRevisionScheme
                  ? workingUriOf(editorUri)
                  : undefined;
        const target = uri ?? editorFile;

        let root = tracker.currentInfo()?.root;
        let relative = "";
        let follow = false;
        if (target && target.scheme === "file") {
            if (!(await tracker.selectForUri(target))) {
                if (uri) {
                    void vscode.window.showInformationMessage(`${target.fsPath} 不在 Git 仓库中。`);
                    return;
                }
            } else {
                root = tracker.currentInfo()?.root;
                if (root) {
                    relative = path.relative(root, target.fsPath).split(path.sep).join("/");
                    try {
                        follow = (await vscode.workspace.fs.stat(target)).type === vscode.FileType.File;
                    } catch {
                        // 文件已删除：仍按单个文件看历史
                        follow = true;
                    }
                }
            }
        }
        if (!root) {
            void vscode.window.showInformationMessage("没有可用的 Git 仓库。");
            return;
        }
        if (relative.startsWith("..")) {
            relative = "";
            follow = false;
        }
        if (toggle && provider.isShowing(root, relative)) {
            await vscode.commands.executeCommand("workbench.action.closePanel");
            return;
        }
        await provider.showHistory(root, relative, follow);
    };

    /**
     * 从 Git Panel 打开的只读版本（diff 任一侧，或从 diff 里单独打开的版本）跳到对应的工作区文件，
     * 光标停在同一行（仿 WebStorm 的 F4 Jump to Source）。版本内容是只读的，要改代码得改工作区文件。
     */
    const openWorkingFile = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== kRevisionScheme) {
            return;
        }
        const working = workingUriOf(editor.document.uri);
        let doc: vscode.TextDocument;
        try {
            doc = await vscode.workspace.openTextDocument(working);
        } catch {
            void vscode.window.showWarningMessage(`工作区中已不存在 ${vscode.workspace.asRelativePath(working)}（可能已改名或删除）。`);
            return;
        }
        const pos = doc.validatePosition(editor.selection.active);
        await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preview: false });
    };

    /**
     * 文件与分支比较：资源管理器 / 编辑器标签右键，或命令面板（取当前编辑器的文件）。
     * Git Panel 打开的版本文件按对应的工作区文件处理。
     */
    const compareWithBranch = async (uri?: vscode.Uri) => {
        const editorUri = vscode.window.activeTextEditor?.document.uri;
        const target =
            uri ?? (editorUri?.scheme === kRevisionScheme ? workingUriOf(editorUri) : editorUri?.scheme === "file" ? editorUri : undefined);
        if (!target || target.scheme !== "file") {
            void vscode.window.showInformationMessage("请先打开或选中一个文件。");
            return;
        }
        if (!(await tracker.selectForUri(target))) {
            void vscode.window.showInformationMessage(`${target.fsPath} 不在 Git 仓库中。`);
            return;
        }
        const root = tracker.currentInfo()?.root;
        if (!root) {
            return;
        }
        const relative = path.relative(root, target.fsPath).split(path.sep).join("/");
        await actions.compareFileWithBranch(root, relative);
    };

    /** 状态栏「Git: 项目名」：列出已知的 Git 项目，选中后切换（锁定状态下也生效，属于手动切换） */
    const switchRepo = async () => {
        const repos = tracker.list;
        if (repos.length === 0) {
            void vscode.window.showInformationMessage("没有可用的 Git 仓库。");
            return;
        }
        const cur = tracker.currentInfo()?.root;
        const picked = await vscode.window.showQuickPick(
            repos.map((r) => ({
                label: `${r.root === cur ? "$(check)" : "$(repo)"} ${r.name}`,
                description: r.root === cur ? "当前" : undefined,
                detail: r.root,
                root: r.root,
            })),
            { placeHolder: "切换 Git 项目", matchOnDetail: true }
        );
        if (picked && picked.root !== cur) {
            tracker.select(picked.root);
        }
    };

    context.subscriptions.push(
        tracker,
        provider,
        mergeTool,
        repoItem,
        statusBar,
        historyItem,
        compareItem,
        revertItem,
        vscode.window.registerWebviewViewProvider(LogViewProvider.viewId, provider, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
        vscode.workspace.registerTextDocumentContentProvider(kRevisionScheme, new RevisionContentProvider(git)),
        vscode.commands.registerCommand("gitPanel.showLog", () =>
            vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`)
        ),
        vscode.commands.registerCommand("gitPanel.showHistory", (uri?: vscode.Uri) => showHistory(uri, false)),
        vscode.commands.registerCommand("gitPanel.toggleHistory", () => showHistory(undefined, true)),
        vscode.commands.registerCommand("gitPanel.compareChanges", () => vscode.commands.executeCommand("git.openChange")),
        vscode.commands.registerCommand("gitPanel.revertFile", () => vscode.commands.executeCommand("git.clean")),
        vscode.commands.registerCommand("gitPanel.stash", () => actions.stashChanges()),
        vscode.commands.registerCommand("gitPanel.continueOperation", () => actions.operationAction("continue")),
        vscode.commands.registerCommand("gitPanel.abortOperation", () => actions.operationAction("abort")),
        vscode.commands.registerCommand("gitPanel.branches", () => actions.showBranchesPopup()),
        vscode.commands.registerCommand("gitPanel.switchRepo", switchRepo),
        vscode.commands.registerCommand("gitPanel.refresh", () => provider.refresh()),
        vscode.commands.registerCommand("gitPanel.openWorkingFile", openWorkingFile),
        vscode.commands.registerCommand("gitPanel.compareWithBranch", compareWithBranch),
        // 本扩展打开的差异对比里按 Esc 关闭（仿 WebStorm）；查找框、补全等其他 Esc 场景由 package.json 的 when 条件排除
        vscode.commands.registerCommand("gitPanel.closeDiff", async () => {
            const tab = activePanelDiffTab();
            if (tab) {
                await vscode.window.tabGroups.close(tab);
            }
        }),
        vscode.window.tabGroups.onDidChangeTabs(updateDiffContext),
        vscode.window.tabGroups.onDidChangeTabGroups(updateDiffContext),
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration("gitPanel.showStatusBarBranch")) {
                provider.refresh();
            }
        })
    );
    updateDiffContext();
}

/** 当前激活的标签页是本扩展打开的差异对比（至少一侧是历史版本 gitpanel-rev:）时返回它 */
function activePanelDiffTab(): vscode.Tab | undefined {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const input = tab?.input;
    return input instanceof vscode.TabInputTextDiff &&
        (input.original.scheme === kRevisionScheme || input.modified.scheme === kRevisionScheme)
        ? tab
        : undefined;
}

/** 维护 gitPanel.diffActive 上下文，供 Esc 关闭对比的快捷键判断 */
function updateDiffContext(): void {
    void vscode.commands.executeCommand("setContext", "gitPanel.diffActive", !!activePanelDiffTab());
}

export function deactivate(): void {}
