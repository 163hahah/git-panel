import type { Event, Uri } from "vscode";

/**
 * 内置 vscode.git 扩展 API 的最小子集（完整定义见 VS Code 仓库 extensions/git/src/api/git.d.ts）。
 * 只用它拿仓库列表、监听仓库选中与状态变化；读日志、分支等直接调用 git 命令。
 */

export interface GitExtension {
    readonly enabled: boolean;
    getAPI(version: 1): GitAPI;
}

export interface GitAPI {
    readonly git: { readonly path: string };
    readonly repositories: GitRepository[];
    readonly onDidOpenRepository: Event<GitRepository>;
    readonly onDidCloseRepository: Event<GitRepository>;
}

export interface GitRepository {
    readonly rootUri: Uri;
    /** 源代码管理里的提交信息输入框 */
    readonly inputBox: { value: string };
    readonly state: {
        readonly onDidChange: Event<void>;
    };
    readonly ui: {
        readonly selected: boolean;
        readonly onDidChange: Event<void>;
    };
}
