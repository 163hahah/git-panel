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

/**
 * 冲突类型，按 git 的 ours（暂存区第 2 阶段）/ theirs（第 3 阶段）命名。
 * 变基时 ours 是上游、theirs 是正在重放的提交，显示时由 webview 换成对应的说法。
 */
export type ConflictKind =
    | "bothModified"
    | "bothAdded"
    | "deletedByUs"
    | "deletedByThem"
    | "addedByUs"
    | "addedByThem"
    | "bothDeleted";

export interface ConflictInfo {
    kind: ConflictKind;
    /** 这次操作里出现过冲突、现在已解决（已 git add / git rm） */
    resolved?: boolean;
    /** 已解决且内容与 HEAD 相同，不算未提交的改动，只在冲突分组里列出 */
    unchanged?: boolean;
}

/** 冲突的哪一边：mine 是合并编辑器左栏（你的改动），theirs 是右栏 */
export type ConflictSide = "mine" | "theirs";

/**
 * 合并编辑器左右两栏和「用 xx」按钮的叫法。面板和合并编辑器共用，两处说法一致。
 * 变基时 git 的 ours 是上游、theirs 才是你正在重放的提交，所以左栏（mine）取第 3 阶段。
 */
export const kConflictSides: Record<OperationKind, { mine: string; theirs: string; mineStage: 2 | 3 }> = {
    merge: { mine: "本地", theirs: "传入", mineStage: 2 },
    rebase: { mine: "你的提交", theirs: "上游", mineStage: 3 },
    cherryPick: { mine: "本地", theirs: "Cherry-pick", mineStage: 2 },
    revert: { mine: "本地", theirs: "Revert", mineStage: 2 },
};

/** 冲突类型的简短说明，按操作类型换成「本地 / 传入」「你的提交 / 上游」等说法 */
export function conflictKindText(kind: ConflictKind, op: OperationKind): string {
    const sides = kConflictSides[op];
    const stageName = (stage: 2 | 3) => (stage === sides.mineStage ? sides.mine : sides.theirs);
    switch (kind) {
        case "bothModified":
            return "双方修改";
        case "bothAdded":
            return "双方新增";
        case "deletedByUs":
            return `${stageName(2)}已删除`;
        case "deletedByThem":
            return `${stageName(3)}已删除`;
        case "addedByUs":
            return `仅${stageName(2)}新增`;
        case "addedByThem":
            return `仅${stageName(3)}新增`;
        case "bothDeleted":
            return "双方删除";
    }
}

export interface ChangedFile {
    status: FileStatus;
    path: string;
    /** 重命名/复制前的路径 */
    oldPath?: string;
    /** 未跟踪的新文件（工作区改动、stash 中的未跟踪文件） */
    untracked?: boolean;
    /** 右侧版本改取自这个提交（stash 的未跟踪文件存放在第三个父提交里） */
    rightRef?: string;
    /** 进行中的合并 / 变基里的冲突文件（仅未提交的改动） */
    conflict?: ConflictInfo;
    /** 暂存状态（仅未提交的改动）：full 改动全部已暂存；partial 暂存后又有未暂存的修改；未暂存时为空 */
    staged?: "full" | "partial";
    /** 分支比较时这个文件是哪边改的（相对分叉点）：ref = A 改、base = B 改、both = 两边都改；没有分叉点时为空 */
    side?: "ref" | "base" | "both";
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
    /** 分支间文件比较（hashes 为 branchCompareKey），files 的范围见 BranchCompareMode */
    compare?: BranchCompare;
}

/**
 * 分支比较列出哪些文件：
 * both 两端直接对比（git diff B A，两边的改动都在里面）；
 * ref 只看 A 自分叉点以来的改动（git diff B...A，同 MR 的 Files changed）；base 只看 B 自分叉点以来的改动。
 */
export type BranchCompareMode = "both" | "ref" | "base";

export interface BranchCompare {
    /** A：要看改动的分支（右键的那个分支） */
    ref: string;
    /** B：对照的分支 */
    base: string;
    mode: BranchCompareMode;
    /** 两者的分叉点；没有共同祖先时为空，此时 from 是 base 的最新提交（两端直接对比） */
    mergeBase?: string;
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

/**
 * 针对「未提交的改动」里部分文件的操作：
 * rollback 回滚到 HEAD；stash 只 Stash 这些文件；ignore 加入 .gitignore（仅未跟踪文件）；
 * stage / unstage 只暂存 / 取消暂存，不离开面板。提交走面板里的提交信息输入框（commitWithMessage）。
 */
export type WorkingFilesAction = "rollback" | "stash" | "ignore" | "stage" | "unstage";

/** 路径模糊查找的一条结果；dir 为 true 表示目录（path 不带结尾的 /） */
export interface PathMatch {
    path: string;
    dir: boolean;
}

/** 目录树的一层：子目录名、文件名（只含已跟踪的文件，各自已排序） */
export interface PathDir {
    dirs: string[];
    files: string[];
}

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
    /** followCheckout：checkout 成功后把提交列表过滤为切换到的分支（分支行悬停的 Checkout 图标） */
    | { type: "branchAction"; action: BranchAction; ref: string; remote: boolean; followCheckout?: boolean }
    | { type: "commitAction"; action: CommitAction; hash: string; subject?: string }
    /** 把 oldest ~ newest（含两端）的提交压缩成一个；newest 为空表示到 HEAD */
    | { type: "squashCommits"; oldest: string; newest?: string }
    | { type: "stashAction"; action: StashAction; ref: string; hash: string }
    | { type: "tagAction"; action: TagAction; name: string }
    | { type: "operationAction"; action: OperationAction }
    | { type: "workingAction"; action: WorkingAction }
    /** paths 为相对仓库根目录的路径；ignore 时 dirs 为整个加入 .gitignore 的目录 */
    | { type: "workingFilesAction"; action: WorkingFilesAction; paths: string[]; dirs?: string[] }
    /** 面板里的提交信息有改动：同步到 VS Code 源代码管理的提交输入框 */
    | { type: "setCommitMessage"; root: string; value: string }
    /** 用面板里的提交信息提交：paths 为勾选的文件（为空时提交整个暂存区）；push 为 true 时提交后推送（回 commitDone） */
    | { type: "commitWithMessage"; paths: string[]; message: string; push: boolean }
    /** 用 AI（Copilot / 通义灵码 / GitLens）生成提交信息：先暂存勾选的 paths，结果写进源代码管理输入框并回 commitMessage（前后各回一次 commitGenerating） */
    | { type: "generateCommitMessage"; paths: string[] }
    /** ✨ 右键：选择用哪个 AI 生成提交信息 */
    | { type: "pickCommitAi" }
    /** 生成中点了停止 */
    | { type: "cancelCommitAi" }
    /** 打开冲突文件的三栏合并（不能三栏合并的冲突改为选择用哪一边） */
    | { type: "openConflict"; path: string }
    /** 整个文件用某一边的版本并标记已解决 */
    | { type: "resolveConflicts"; paths: string[]; side: ConflictSide }
    /** 已在编辑器里手动改好：标记为已解决（git add） */
    | { type: "markResolved"; path: string }
    | { type: "toggleFavorite"; ref: string }
    /** 打开路径下拉（回 pathOptions）：reveal 为要展开定位到的路径（当前的路径过滤），为空时定位到当前编辑器的文件 */
    | { type: "pathOptions"; reveal: string }
    /** 展开目录树时取这些目录的下一层（回 pathTree）；"" 为仓库根目录 */
    | { type: "listDirs"; dirs: string[] }
    /** 按关键字在已跟踪的文件 / 目录里模糊查找（回 pathResults） */
    | { type: "searchPaths"; requestId: number; query: string }
    /** 记入最近使用的路径 */
    | { type: "rememberPath"; path: string };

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
    /** 在右侧详情打开两个分支的文件比较（「与其他分支比较…」选好分支后） */
    | { type: "compareBranches"; ref: string; base: string; mode: BranchCompareMode }
    /** 显示某个文件/文件夹的历史；path 为空表示整个仓库 */
    | { type: "showHistory"; root: string; path: string; follow: boolean }
    /** 定位到「未提交的改动」，显示冲突文件 */
    | { type: "showConflicts" }
    /** VS Code 源代码管理提交输入框的内容（在那边改了、AI 生成了，或刚切到这个仓库） */
    | { type: "commitMessage"; root: string; value: string }
    /** commitWithMessage 结束：ok 为是否已提交 */
    | { type: "commitDone"; root: string; ok: boolean }
    /** AI 生成提交信息开始 / 结束 */
    | { type: "commitGenerating"; root: string; busy: boolean }
    /** ✨ 将用哪个 AI 生成提交信息（按设置和上次成功的）；空字符串表示没有可用的 */
    | { type: "commitAi"; label: string }
    /** current：当前编辑器的文件（相对仓库根目录，不在本仓库时没有）；recent：最近使用的路径，新的在前（不在已跟踪文件里的按目录算，不跟踪重命名） */
    /** tree：根目录及 reveal 各级上层目录的下一层；reveal：实际定位到的路径（不存在时没有） */
    | { type: "pathOptions"; root: string; current?: string; recent: PathMatch[]; tree: Record<string, PathDir>; reveal?: string }
    | { type: "pathTree"; root: string; tree: Record<string, PathDir> }
    | { type: "pathResults"; root: string; requestId: number; items: PathMatch[] }
    | { type: "error"; message: string }
    | { type: "busy"; busy: boolean };

export const kEmptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** 提交列表里「未提交的改动」这一行的伪哈希 */
export const kUncommitted = "*uncommitted*";

/** DetailsPayload.to 取这个值时，右侧是工作区中的文件 */
export const kWorkingTree = "*working-tree*";

/** 分支间文件比较的伪哈希前缀，后接 JSON [base, ref, mode]，作为 loadDetails 的 hashes[0] */
export const kBranchCompare = "*branch-compare*";

export function branchCompareKey(base: string, ref: string, mode: BranchCompareMode): string {
    return kBranchCompare + JSON.stringify([base, ref, mode]);
}

export function parseBranchCompareKey(key: string): { base: string; ref: string; mode: BranchCompareMode } | undefined {
    if (!key.startsWith(kBranchCompare)) {
        return undefined;
    }
    const [base, ref, mode] = JSON.parse(key.slice(kBranchCompare.length)) as [string, string, BranchCompareMode?];
    return { base, ref, mode: mode ?? "ref" };
}
