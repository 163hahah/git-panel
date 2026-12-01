/**
 * 扩展端与 webview 之间的消息协议。两端都只 `import type`，编译后不产生运行时依赖。
 */

export interface RepoInfo {
    /** 仓库根目录的文件系统路径 */
    root: string;
    /** 显示名，取根目录的文件夹名 */
    name: string;
}

export interface Commit {
    hash: string;
    parents: string[];
    author: string;
    email: string;
    /** 作者时间，Unix 秒 */
    date: number;
    subject: string;
    /**
     * 单个文件的历史（--follow）中，该文件在这个提交里的路径（改名前的提交是旧路径）。
     * 合并提交等没有改动记录时为空，取较新提交的路径。
     */
    path?: string;
}

export interface LocalBranch {
    name: string;
    hash: string;
    upstream?: string;
    ahead?: number;
    behind?: number;
    /** 上游分支已在远程删除 */
    gone?: boolean;
}

export interface RemoteBranch {
    /** 例如 origin/main */
    name: string;
    remote: string;
    hash: string;
}

export interface Tag {
    name: string;
    /** 附注标签取被指向的提交 */
    hash: string;
}

export interface Stash {
    /** stash@{n} */
    ref: string;
    hash: string;
    /** 创建 stash 时所在的提交 */
    base: string;
    /** 包含未跟踪文件时，保存这些文件的第三个父提交 */
    untracked?: string;
    /** 创建时间，Unix 秒 */
    date: number;
    /** 如「WIP on main: abc123 提交信息」或「On main: 自定义说明」 */
    message: string;
}

export type OperationKind = "merge" | "rebase" | "cherryPick" | "revert";

/** 进行中、等待继续或中止的合并 / 变基 / Cherry-pick / Revert */
export interface Operation {
    kind: OperationKind;
    /** 未解决冲突的文件数 */
    conflicts: number;
    /** 变基进度，如「3/5」 */
    progress?: string;
    /** 简短说明，如「合入 feat/x」「变基 feat/x 到 1a2b3c4d」 */
    detail?: string;
}

export interface Refs {
    /** HEAD 指向的提交；空仓库时为空 */
    head?: string;
    /** 当前分支名；detached HEAD 时为空 */
    headBranch?: string;
    local: LocalBranch[];
    remote: RemoteBranch[];
    tags: Tag[];
    stashes: Stash[];
    /** 工作区和暂存区中有改动的文件数（含未跟踪文件） */
    uncommitted: number;
    operation?: Operation;
    /** 收藏的分支（本地或远程完整短名） */
    favorites: string[];
}

export interface LogFilter {
    /** 只看这些分支/引用；空数组表示全部 */
    branches: string[];
    /** 提交信息或哈希关键字 */
    text: string;
    author: string;
    /** YYYY-MM-DD */
    since: string;
    until: string;
    /** 相对仓库根目录的路径 */
    path: string;
    /** 单个文件的历史：跟踪重命名（git log --follow） */
    follow: boolean;
}

export type FileStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U";

export interface ChangedFile {
    status: FileStatus;
    path: string;
    /** 重命名/复制前的路径 */
    oldPath?: string;
    /** 未跟踪的新文件（工作区改动、stash 中的未跟踪文件） */
    untracked?: boolean;
    /** 右侧版本改取自这个提交（stash 的未跟踪文件存放在第三个父提交里） */
    rightRef?: string;
}

export interface CommitDetails {
    hash: string;
    parents: string[];
    author: string;
    email: string;
    authorDate: number;
    committer: string;
    committerEmail: string;
    commitDate: number;
    body: string;
}

export interface DetailsPayload {
    /** 选中 1 个提交时是该提交；选中 2 个时是「从 → 到」 */
    hashes: string[];
    commit?: CommitDetails;
    /** 与 files 对应的比较基准；根提交为空树 */
    from: string;
    to: string;
    files: ChangedFile[];
    /** 包含该提交的分支，异步补充 */
    containedIn?: string[];
}

/** 面板内嵌对比的数据：单个文件在两个版本之间的逐行差异，带全文上下文 */
export interface FileDiff {
    /** 每行首字符为 ' '（未改动）/ '-'（删除）/ '+'（新增），其后是行内容 */
    lines: string[];
    binary?: boolean;
    /** 文件太大，不在面板里显示 */
    tooLarge?: boolean;
    error?: string;
    /**
     * 语法高亮：old / new 的下标是行号 - 1，每行为 [起始列, 样式下标, 起始列, 样式下标, ...]，
     * 样式下标 -1 表示默认颜色。识别不出语言或文件太大时没有。
     */
    hl?: { old: number[][]; new: number[][] };
    /** 样式下标 → CSS 声明。同一主题下只追加不修改，换主题时扩展端发 highlightReset */
    hlStyles?: string[];
}

export type BranchAction =
    | "checkout"
    | "newBranchFrom"
    | "mergeIntoCurrent"
    | "rebaseCurrentOnto"
    | "compareWithCurrent"
    /** 以下三个先弹出分支选择，目标分支不限于当前分支 */
    | "compareWithOther"
    | "mergeIntoOther"
    | "rebaseOtherOnto"
    | "push"
    | "pull"
    | "rename"
    | "delete"
    | "copyName";

export type CommitAction =
    | "copyHash"
    | "copySubject"
    | "checkoutRevision"
    | "newBranch"
    | "newTag"
    | "cherryPick"
    | "revert"
    | "resetCurrent"
    | "undoCommit"
    | "openInBrowser"
    | "mergeIntoCurrent"
    /** 合并到此提交为止 → 弹出分支选择的目标分支 */
    | "mergeIntoOther";

export type StashAction = "apply" | "pop" | "drop" | "branch";

export type TagAction = "push" | "delete";

export type OperationAction = "continue" | "skip" | "abort";

/** 针对未提交改动的操作 */
export type WorkingAction = "stash" | "discardAll" | "cleanUntracked" | "openScm";

/** webview → 扩展 */
export type WebviewMessage =
    | { type: "ready" }
    | { type: "loadLog"; requestId: number; filter: LogFilter; skip: number }
    /** hashes 为 [kUncommitted] 时加载未提交的改动；stash 为 true 时按 stash 解析 */
    | { type: "loadDetails"; hashes: string[]; stash?: boolean }
    | {
          type: "openDiff";
          from: string;
          to: string;
          file: ChangedFile;
          /** 焦点留在面板，方便继续用方向键切换 */
          preserveFocus?: boolean;
      }
    /** 面板内嵌对比：取 file 在 from → to 之间的差异，key 原样带回 */
    | { type: "loadFileDiff"; key: string; from: string; to: string; file: ChangedFile }
    /** 某个版本的文件 ↔ 工作区中的文件 */
    | { type: "compareWithWorking"; ref: string; path: string; workingPath: string }
    /** 选择一个分支，比较该分支里的 path ↔ 工作区中的 path（相对仓库根目录） */
    | { type: "compareWithBranch"; path: string }
    /** line 从 1 开始，给出时光标定位到该行 */
    | { type: "openWorkingFile"; path: string; line?: number }
    | { type: "selectRepo"; root: string }
    | { type: "setPinned"; pinned: boolean }
    | { type: "refresh" }
    | { type: "fetch" }
    | { type: "branchAction"; action: BranchAction; ref: string; remote: boolean }
    | { type: "commitAction"; action: CommitAction; hash: string; subject?: string }
    /** 把 oldest ~ newest（含两端）的提交压缩成一个；newest 为空表示到 HEAD */
    | { type: "squashCommits"; oldest: string; newest?: string }
    | { type: "stashAction"; action: StashAction; ref: string; hash: string }
    | { type: "tagAction"; action: TagAction; name: string }
    | { type: "operationAction"; action: OperationAction }
    | { type: "workingAction"; action: WorkingAction }
    | { type: "toggleFavorite"; ref: string };

/** 扩展 → webview */
export type ExtensionMessage =
    | {
          type: "state";
          repos: RepoInfo[];
          current: string | null;
          pinned: boolean;
      }
    | { type: "refs"; root: string; refs: Refs }
    | {
          type: "log";
          root: string;
          requestId: number;
          skip: number;
          commits: Commit[];
          hasMore: boolean;
      }
    | { type: "details"; root: string; payload: DetailsPayload }
    | { type: "containedIn"; root: string; hash: string; branches: string[] }
    | { type: "fileDiff"; root: string; key: string; diff: FileDiff }
    /** 颜色主题变了：webview 丢掉已缓存的内嵌对比，重新取（带新配色） */
    | { type: "highlightReset" }
    | { type: "filterBranches"; branches: string[] }
    /** 显示某个文件/文件夹的历史；path 为空表示整个仓库 */
    | { type: "showHistory"; root: string; path: string; follow: boolean }
    | { type: "error"; message: string }
    | { type: "busy"; busy: boolean };

export const kEmptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** 提交列表里「未提交的改动」这一行的伪哈希 */
export const kUncommitted = "*uncommitted*";

/** DetailsPayload.to 取这个值时，右侧是工作区中的文件 */
export const kWorkingTree = "*working-tree*";
