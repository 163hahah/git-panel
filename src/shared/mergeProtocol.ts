/**
 * 合并窗口（仿 WebStorm 的 Merge Revisions）扩展端与 webview 之间的消息协议。两端都只 `import type`。
 */

import type { ConflictSide } from "./protocol";

/**
 * 改动块的类型：
 * - mine / theirs：只有左边 / 右边改了，不冲突
 * - both：两边改得完全一样，不冲突
 * - conflict：两边都改了且不一样
 */
export type MergeChunkKind = "mine" | "theirs" | "both" | "conflict";

/** 一个改动块在三个版本里对应的行范围，都是 [起始行下标, 结束行下标)，从 0 开始 */
export interface MergeChunk {
    kind: MergeChunkKind;
    base: [number, number];
    mine: [number, number];
    theirs: [number, number];
}

/** 左右两栏的标题，与内置合并编辑器的标题一致；description 里可能有 $(git-branch)、$(git-commit) 图标占位 */
export interface MergeSideLabel {
    title: string;
    description?: string;
    detail?: string;
}

export interface MergeInit {
    /** 仓库内的相对路径 */
    file: string;
    labels: Record<ConflictSide, MergeSideLabel>;
    /** 双方新增（没有共同祖先）时为 true，base 为空 */
    noBase: boolean;
    base: string[];
    mine: string[];
    theirs: string[];
    chunks: MergeChunk[];
    /** 语法高亮：每行 [起始列, 样式下标, ...]；识别不出语言或文件太大时没有 */
    hl?: Record<"base" | "mine" | "theirs", number[][]>;
    hlStyles?: string[];
}

/** 扩展 → webview */
export type MergeToWebview =
    | { type: "init"; data: MergeInit }
    | { type: "error"; message: string }
    /** 正在保存 / 执行 git 时禁用按钮 */
    | { type: "busy"; busy: boolean };

/** webview → 扩展 */
export type MergeFromWebview =
    | { type: "ready" }
    /** 写回工作区文件并标记为已解决；unresolved 为还没处理的改动块数，webview 只在为 0 时发送，扩展端大于 0 时拒绝 */
    | { type: "apply"; lines: string[]; unresolved: number }
    /** 整个文件用某一边（checkout --ours/--theirs + add） */
    | { type: "acceptSide"; side: ConflictSide }
    | { type: "openBuiltin" }
    | { type: "reload" }
    | { type: "close" };
