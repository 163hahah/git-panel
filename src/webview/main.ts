import type {
    BranchAction,
    BranchCompareMode,
    ChangedFile,
    Commit,
    CommitAction,
    ConflictSide,
    DetailsPayload,
    ExtensionMessage,
    FileDiff,
    LogFilter,
    OperationKind,
    PathDir,
    PathMatch,
    Refs,
    RepoInfo,
    Stash,
    StashAction,
    WebviewMessage,
    WorkingAction,
    WorkingFilesAction,
} from "../shared/protocol.js";
import {
    branchCompareKey,
    conflictKindText,
    kConflictSides,
    kEmptyTree,
    kUncommitted,
    kWorkingTree,
    parseBranchCompareKey,
} from "../shared/protocol.js";
import { GraphLayout, type GraphRow } from "../shared/graph.js";
import { diffStats, renderDiff, type DiffMode } from "./diffView.js";

declare function acquireVsCodeApi(): {
    postMessage(message: unknown): void;
    getState(): unknown;
    setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const post = (m: WebviewMessage) => vscode.postMessage(m);

// ------------------------------------------------------------------ 常量与持久化 UI 状态

const kRowHeight = 22;
const kLaneWidth = 12;
const kOverscan = 15;

interface UiState {
    leftWidth: number;
    rightWidth: number;
    collapsed: Record<string, boolean>;
    /** 详情区改动文件：true 平铺列表，false 按目录树显示 */
    flatFiles: boolean;
    /** 单个文件历史的内嵌对比：并排 / 合并 */
    diffMode: DiffMode;
    /** 内嵌对比时详情区的宽度；0 表示还没调整过，按窗口宽度的一半 */
    diffWidth: number;
    /** 内嵌对比的长行自动换行；默认不换行、横向滚动 */
    diffWrap: boolean;
    /** 详情区下方提交信息的高度（拖动文件列表与提交信息之间的分隔条调整）；0 表示默认，最高占 45% */
    infoHeight: number;
}

const ui: UiState = {
    leftWidth: 220,
    rightWidth: 360,
    collapsed: {},
    flatFiles: false,
    diffMode: "split",
    diffWidth: 0,
    diffWrap: false,
    infoHeight: 0,
    ...((vscode.getState() as Partial<UiState> | undefined) ?? {}),
};
const saveUi = () => vscode.setState(ui);

// ------------------------------------------------------------------ 运行时状态

const emptyFilter = (): LogFilter => ({ branches: [], text: "", author: "", since: "", until: "", path: "", follow: false });

let repos: RepoInfo[] = [];
let current: string | null = null;
let pinned = false;
let refs: Refs | undefined;

let filter: LogFilter = emptyFilter();
let commits: Commit[] = [];
let rows: GraphRow[] = [];
let indexOf = new Map<string, number>();
let layout = new GraphLayout();
let hasMore = false;
let loading = false;
let requestId = 0;
let showGraph = true;
/** 「显示历史」后首页加载完成时自动选中第一个提交 */
let autoSelectFirst = false;

/** 列表顶部是否插入了「未提交的改动」伪行 */
let hasWorkingRow = false;
/** 收到「定位冲突文件」时日志还没加载出这一行：加载完后选中 */
let pendingConflicts = false;
/** 点了「定位到 HEAD」时 HEAD 还没加载出来：继续翻页，找到后选中 */
let pendingLocateHead = false;
/** 当前仓库已见过的提交作者（作者下拉的候选），切换仓库时清空 */
const knownAuthors = new Set<string>();
/** 选中的提交，按列表顺序（较新在前），最多 2 个 */
let selected: string[] = [];
/** 选中的是 stash（不在提交列表里）时为它的哈希 */
let selectedStash: string | undefined;
let details: DetailsPayload | undefined;
let containedIn: { hash: string; branches: string[] } | undefined;
const collapsedDirs = new Set<string>();
/** 文件/文件夹历史中，详情区也显示与历史路径无关的文件 */
let showAllFiles = false;
/** 当前高亮（已打开 diff）的文件，`from|to|path` */
let focusedFile: string | undefined;
/**
 * 「未提交的改动」里勾选的文件路径（勾选框或 Ctrl / Shift 点击），批量操作栏、右键菜单和「提交…」按它们操作。
 * 每个仓库各记一份，切到别的提交或别的仓库再回来仍保留；收到新的改动列表时去掉已不存在的文件。
 */
let pickedFiles = new Set<string>();
const pickedByRepo = new Map<string, Set<string>>();
/** Shift 点击范围选择的起点 */
let pickAnchor: string | undefined;

/** 内嵌对比：已取到的差异。key 含两侧提交哈希，内容不会变，可以一直缓存 */
const diffCache = new Map<string, FileDiff>();
/** 取差异失败的那一次（不缓存，重新选中提交时重试） */
let diffError: { key: string; diff: FileDiff } | undefined;
/** 已发出请求、还没返回的 key */
let diffPending: string | undefined;
/** 已展开的折叠段（段首行下标），换文件版本时清空 */
let diffExpanded = new Set<number>();
let diffExpandAll = false;
/** 正在显示的内嵌对比 key：重绘同一份时保留滚动位置，换版本时滚到第一处改动 */
let diffShownKey: string | undefined;
/** 双击提交行时详情还没加载完：加载完后在编辑器里打开 diff */
let pendingEditorDiff: string | undefined;

interface Label {
    text: string;
    kind: "local" | "remote" | "tag" | "head" | "stash";
    current?: boolean;
    /** stash 标签对应的 stash 哈希 */
    stash?: string;
    /** 分支标签对应的分支名（本地与远程合并显示时为本地分支名） */
    branch?: string;
}

const kOperationText: Record<OperationKind, string> = {
    merge: "合并",
    rebase: "变基",
    cherryPick: "Cherry-pick",
    revert: "Revert",
};
let labels = new Map<string, Label[]>();

// ------------------------------------------------------------------ 工具函数

function esc(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function $(id: string): HTMLElement {
    return document.getElementById(id)!;
}

function pad(n: number): string {
    return n < 10 ? "0" + n : String(n);
}

function formatDate(sec: number, full = false): string {
    const d = new Date(sec * 1000);
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (!full) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const diff = (today.getTime() - new Date(d).setHours(0, 0, 0, 0)) / 86400000;
        if (diff === 0) {
            return `今天 ${time}`;
        }
        if (diff === 1) {
            return `昨天 ${time}`;
        }
    }
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${time}${full ? ":" + pad(d.getSeconds()) : ""}`;
}

function debounce<T extends unknown[]>(fn: (...a: T) => void, ms: number): (...a: T) => void {
    let t: number | undefined;
    return (...a: T) => {
        clearTimeout(t);
        t = window.setTimeout(() => fn(...a), ms);
    };
}

let toastTimer: number | undefined;
function toast(message: string): void {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => el.classList.remove("show"), 6000);
}

function copy(text: string): void {
    void navigator.clipboard.writeText(text).then(
        () => toast(`已复制：${text.length > 60 ? text.slice(0, 60) + "…" : text}`),
        () => toast("复制失败")
    );
}

// ------------------------------------------------------------------ SVG 图标

/** 统一 16×16 线条 SVG，描边粗细 1.3，颜色跟随 currentColor */
const kTreeIcon = (body: string, fill = "none") =>
    `<svg viewBox="0 0 16 16" fill="${fill}" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const kBranchPath = `<circle cx="4.5" cy="3.5" r="1.7"/><circle cx="4.5" cy="12.5" r="1.7"/><circle cx="11.5" cy="4.5" r="1.7"/><path d="M4.5 5.2v5.6M11.5 6.2v.6c0 2.6-7 1.6-7 4"/>`;

const kTreeIcons = {
    branch: kTreeIcon(kBranchPath),
    current: kTreeIcon(`<circle cx="4.5" cy="3.5" r="1.7" fill="currentColor"/><circle cx="4.5" cy="12.5" r="1.7" fill="currentColor"/><circle cx="11.5" cy="4.5" r="1.7" fill="currentColor"/><path d="M4.5 5.2v5.6M11.5 6.2v.6c0 2.6-7 1.6-7 4"/>`),
    remote: kTreeIcon(`<path d="M4.6 12.5h6.9a2.8 2.8 0 0 0 .3-5.6 3.9 3.9 0 0 0-7.5-.3A3 3 0 0 0 4.6 12.5z"/>`),
    /** 堆叠图层：表示全部提交 / 全部分支 */
    all: kTreeIcon(`<path d="M8 2.2 2.5 5.2 8 8.2l5.5-3z"/><path d="M2.5 8 8 11l5.5-3M2.5 10.8 8 13.8l5.5-3"/>`),
    head: kTreeIcon(`<circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2" fill="currentColor"/>`),
    tag: kTreeIcon(`<path d="M2.5 2.5h5.3l5.7 5.7-5.3 5.3-5.7-5.7z"/><circle cx="5.4" cy="5.4" r="1" fill="currentColor"/>`),
    stash: kTreeIcon(`<rect x="2" y="3" width="12" height="3.2" rx=".8"/><path d="M3 6.2v6.3h10V6.2M6.5 9h3"/>`),
    checkout: kTreeIcon(`<path d="M9 3.5h3.5v9H9M2.5 8h7M6.5 5l3 3-3 3"/>`),
    compare: kTreeIcon(`<path d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13"/>`),
    pull: kTreeIcon(`<path d="M8 2.5v8.5M4.5 7.5 8 11l3.5-3.5M3 13.5h10"/>`),
    push: kTreeIcon(`<path d="M8 13.5V5M4.5 8.5 8 5l3.5 3.5M3 2.5h10"/>`),
};

const kUiIcons = {
    refresh: kTreeIcon(`<path d="M13.3 8a5.3 5.3 0 1 1-1.5-3.7l1.5 1.5"/><path d="M13.3 2.7v3.1h-3.1"/>`),
    fetch: kTreeIcon(`<path d="M12.2 10.2a2.5 2.5 0 0 0 .4-5 3.6 3.6 0 0 0-7-.6 2.7 2.7 0 0 0-.3 5.4"/><path d="M8 7v6.2M5.7 11 8 13.3 10.3 11"/>`),
    clear: kTreeIcon(`<path d="M2.5 3.5h11l-4.1 4.7v4.1l-2.8 1.3V8.2z"/><path d="M10.8 10.8 13.8 13.8M13.8 10.8l-3 3"/>`),
    search: kTreeIcon(`<circle cx="7" cy="7" r="4.2"/><path d="M10.1 10.1 13.5 13.5"/>`),
    user: kTreeIcon(`<circle cx="8" cy="5.3" r="2.6"/><path d="M3 13.3c0-2.3 2.2-3.7 5-3.7s5 1.4 5 3.7"/>`),
    folder: kTreeIcon(`<path d="M2 4.3a1 1 0 0 1 1-1h3.2l1.4 1.4H13a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>`),
    folderOpen: kTreeIcon(`<path d="M2 4.3a1 1 0 0 1 1-1h3.2l1.4 1.4H13a1 1 0 0 1 1 1v1.4H4.5L2.4 12.8"/><path d="M4.3 7.1h9.7l-1.4 5.7H2.5z"/>`),
    pin: (on: boolean) =>
        kTreeIcon(`<path d="M10.2 2.2 13.8 5.8l-1.3 1.3-.8-.3-2.5 2.5.4 2.4-1.1 1.1-2.6-2.6-3.1 3.1-.7-.7 3.1-3.1L2.6 6.9l1.1-1.1 2.4.4 2.5-2.5-.3-.8z" fill="${on ? "currentColor" : "none"}"/>`),
    star: (on: boolean) =>
        kTreeIcon(`<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.2l.7-4-2.9-2.8 4-.6z" fill="${on ? "currentColor" : "none"}"/>`),
    warn: kTreeIcon(`<path d="M8 2.5 13.8 13H2.2z"/><path d="M8 6.4v3.2"/><circle cx="8" cy="11.4" r=".6" fill="currentColor" stroke="none"/>`),
    checkCircle: kTreeIcon(`<circle cx="8" cy="8" r="5.5"/><path d="M5.4 8.2 7.2 10l3.5-3.7"/>`),
    check: kTreeIcon(`<path d="M3.2 8.4 6.4 11.6 12.8 4.8"/>`),
    /** 下拉箭头（与作者、路径框的下拉按钮同一个形状） */
    caret: `<svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    stage: kTreeIcon(`<path d="M8 3.5v9M3.5 8h9"/>`),
    unstage: kTreeIcon(`<path d="M3.5 8h9"/>`),
    open: kTreeIcon(`<path d="M9 2.5H4.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6z"/><path d="M9 2.5V6h3.5"/>`),
    rollback: kTreeIcon(`<path d="M3.5 6.5H10a3 3 0 0 1 0 6H7"/><path d="M6 3.5 3 6.5l3 3"/>`),
    split: kTreeIcon(`<rect x="2.2" y="3" width="11.6" height="10" rx="1"/><path d="M8 3v10"/>`),
    unified: kTreeIcon(`<rect x="2.2" y="3" width="11.6" height="10" rx="1"/><path d="M4.5 6.3h7M4.5 9.7h7"/>`),
    wrap: kTreeIcon(`<path d="M2.5 4.5h11M2.5 8h8.3a2.2 2.2 0 1 1 0 4.4H8.5"/><path d="M10.2 10.6 8.3 12.4l1.9 1.8"/>`),
    expand: kTreeIcon(`<path d="M3.2 6.2 8 2.8l4.8 3.4M3.2 9.8 8 13.2l4.8-3.4"/>`),
    collapse: kTreeIcon(`<path d="M3.2 3.2 8 6.5l4.8-3.3M3.2 12.8 8 9.5l4.8 3.3"/>`),
    openEditor: kTreeIcon(`<path d="M7 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9"/><path d="M9.5 2.5h4v4M8 8l5.5-5.5"/>`),
    files: kTreeIcon(`<path d="M5 2.5h4.5l3 3v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5v3h3M2.5 5.5v7.5a1 1 0 0 0 1 1h6.5"/>`),
};

/** 右键菜单图标：比较（蓝）、合并（橙）、Cherry-pick（紫）、Revert（黄）用醒目色区分易混相邻项，其余复用统一线性 SVG */
const kMenuIcons = {
    compare: `<span class="mi-compare">${kTreeIcons.compare}</span>`,
    merge: `<span class="mi-merge">${kTreeIcon(`<circle cx="4.5" cy="3.5" r="1.7"/><circle cx="4.5" cy="12.5" r="1.7"/><circle cx="11.5" cy="10" r="1.7"/><path d="M4.5 5.2v5.6M4.5 5.2c0 3 2.6 4.8 5.3 4.8"/>`)}</span>`,
    cherryPick: `<span class="mi-cherry">${kTreeIcon(`<circle cx="4.8" cy="11.3" r="2.1"/><circle cx="11.3" cy="11.3" r="2.1"/><path d="M5.1 9.2C5.7 6.2 7.3 4 9.5 2.5M11.1 9.2C10.8 6.5 10.3 4.2 9.5 2.5M9.5 2.5l3-.4"/>`)}</span>`,
    revert: `<span class="mi-revert">${kUiIcons.rollback}</span>`,
    copy: kTreeIcon(`<rect x="5" y="5" width="8" height="8.5" rx="1"/><path d="M3 10.5V3.2a1 1 0 0 1 1-1h7.2"/>`),
    browser: kTreeIcon(`<circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4M8 2.5c1.8 1.8 1.8 9.2 0 11M8 2.5c-1.8 1.8-1.8 9.2 0 11"/>`),
    newBranch: kTreeIcon(`<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 3.5v4M9.5 5.5h4"/>`),
    tag: kTreeIcons.tag,
    checkout: kTreeIcons.checkout,
    head: kTreeIcons.head,
    rebase: kTreeIcon(`<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2-3.2 2.2-5.4 3.4M8.5 3.5l1.6 1.6-1.6 1.6"/>`),
    undoCommit: kTreeIcon(`<path d="M4 5.5h6a3.5 3.5 0 0 1 0 7H6"/><path d="M6.2 3.2 3.8 5.5l2.4 2.3"/>`),
    squash: kTreeIcon(`<path d="M8 2v4M5.8 4.2 8 6.4l2.2-2.2M8 14v-4M5.8 11.8 8 9.6l2.2 2.2M3 8h10"/>`),
    reset: kTreeIcon(`<path d="M3.2 7.5a5 5 0 1 1 1.4 4.1"/><path d="M3.2 3.8v3.7H7"/>`),
    pull: kTreeIcons.pull,
    push: kTreeIcons.push,
    rename: kTreeIcon(`<path d="M10.8 2.8 13.2 5.2 6 12.4l-3.2.8.8-3.2z"/>`),
    filter: kTreeIcon(`<path d="M2.5 3.5h11l-4.2 4.8v4.2l-2.6 1.2V8.3z"/>`),
    star: kUiIcons.star(false),
    trash: kTreeIcon(`<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 8.8h5.6l.7-8.8M6.8 7v4M9.2 7v4"/>`),
    stash: kTreeIcons.stash,
    pop: kTreeIcon(`<rect x="2" y="6.5" width="12" height="6.8" rx=".8"/><path d="M8 9.8V2.5M5.5 5 8 2.5 10.5 5"/>`),
    stage: kUiIcons.stage,
    unstage: kUiIcons.unstage,
    commit: kUiIcons.check,
    ignore: kTreeIcon(`<circle cx="8" cy="8" r="5.5"/><path d="M4.2 11.8 11.8 4.2"/>`),
    diff: kUiIcons.split,
    open: kUiIcons.open,
    history: kTreeIcon(`<circle cx="8.5" cy="8" r="5"/><path d="M8.5 5.2V8l2 1.4M3.5 5.5v2.7h2.7"/>`),
    scm: kTreeIcons.branch,
    rollback: kUiIcons.rollback,
    locate: kTreeIcon(`<circle cx="8" cy="8" r="4.5"/><path d="M8 1.8v2.4M8 11.8v2.4M1.8 8h2.4M11.8 8h2.4"/>`),
};

// ------------------------------------------------------------------ 右键菜单

/** icon：菜单项前的图标（kMenuIcons 中的 HTML），用于区分容易点错的相邻项 */
type MenuItem = { label: string; run: () => void; danger?: boolean; disabled?: boolean; icon?: string } | "-";

function showMenu(x: number, y: number, items: MenuItem[]): void {
    const menu = $("menu");
    // 只要有一项带图标，其余项也留出同宽空位，保证文字左对齐
    const withIcon = items.some((item) => item !== "-" && item.icon);
    menu.innerHTML = items
        .map((item, i) =>
            item === "-"
                ? `<div class="menu-sep"></div>`
                : `<div class="menu-item${item.danger ? " danger" : ""}${item.disabled ? " disabled" : ""}" data-i="${i}">` +
                  (withIcon ? `<span class="menu-icon">${item.icon ?? ""}</span>` : "") +
                  `${esc(item.label)}</div>`
        )
        .join("");
    delete menu.dataset.owner;
    menu.classList.remove("hidden");
    menu.scrollTop = 0;
    const rect = menu.getBoundingClientRect();
    menu.style.left = Math.max(0, Math.min(x, window.innerWidth - rect.width - 4)) + "px";
    menu.style.top = Math.max(0, Math.min(y, window.innerHeight - rect.height - 4)) + "px";
    menu.onclick = (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>(".menu-item");
        if (!el || el.classList.contains("disabled")) {
            return;
        }
        hideMenu();
        const item = items[Number(el.dataset.i)];
        if (item !== "-") {
            item.run();
        }
    };
}

function hideMenu(): void {
    $("menu").classList.add("hidden");
}

// ------------------------------------------------------------------ 骨架

function buildShell(): void {
    $("app").innerHTML = `
<div class="toolbar">
  <select id="repo" title="当前仓库（随编辑器 / 源代码管理选中自动切换）"></select>
  <button id="pin" class="icon-btn" title="锁定当前仓库"></button>
  <button id="refresh" class="icon-btn" title="刷新">${kUiIcons.refresh}</button>
  <button id="fetch" class="text-btn" title="git fetch --all --prune">${kUiIcons.fetch}<span>Fetch</span></button>
  <button id="goto-head" class="icon-btn" title="定位到 HEAD">${kTreeIcons.head}</button>
  <span class="tb-sep"></span>
  <span id="f-history" class="chip active history hidden" title="正在查看该路径的历史"></span>
  <span class="input-wrap">
    <span class="input-icon">${kUiIcons.search}</span>
    <input id="f-text" type="search" placeholder="提交信息 / 哈希" spellcheck="false">
  </span>
  <span id="f-branch" class="chip branch-chip" role="button" tabindex="0" aria-haspopup="listbox"></span>
  <span class="combo input-wrap">
    <span class="input-icon">${kUiIcons.user}</span>
    <input id="f-author" type="search" placeholder="作者" list="authors" spellcheck="false">
    <button id="f-author-btn" class="combo-btn" title="选择作者"><svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
  </span>
  <datalist id="authors"></datalist>
  <input id="f-since" type="date" title="起始日期">
  <span class="dim">–</span>
  <input id="f-until" type="date" title="截止日期">
  <span class="combo input-wrap path-combo">
    <button id="f-path-pick" class="input-icon path-pick" title="选择路径：当前文件、最近使用、浏览…">${kUiIcons.folder}</button>
    <input id="f-path" type="search" placeholder="路径（相对仓库根目录）" spellcheck="false" autocomplete="off">
    <button id="f-path-btn" class="combo-btn" title="选择路径"><svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
  </span>
  <button id="f-clear" class="text-btn" title="清除全部过滤条件">${kUiIcons.clear}<span>清除</span></button>
</div>
<div id="progress" class="progress"></div>
<div id="op-banner" class="op-banner hidden"></div>
<div class="main">
  <div class="pane branches" id="branches-pane">
    <span class="input-wrap branch-search-wrap">
      <span class="input-icon">${kUiIcons.search}</span>
      <input id="branch-search" type="search" placeholder="搜索分支" spellcheck="false">
    </span>
    <div id="branch-tree" class="tree" tabindex="0"></div>
  </div>
  <div class="splitter" id="split-left"></div>
  <div class="pane log">
    <div class="log-scroll" id="log-scroll" tabindex="0">
      <div id="log-spacer"></div>
      <div id="log-rows"></div>
    </div>
    <div class="empty hidden" id="log-empty"></div>
  </div>
  <div class="splitter" id="split-right"></div>
  <div class="pane details" id="details"></div>
</div>
<div id="menu" class="menu hidden"></div>
<div id="path-pop" class="path-pop hidden"><div id="path-list" class="pp-list" tabindex="-1"></div><div id="path-foot" class="pp-foot"></div></div>
<div id="branch-pop" class="path-pop branch-pop hidden">
  <span class="input-wrap bp-search">
    <span class="input-icon">${kUiIcons.search}</span>
    <input id="bp-input" type="search" placeholder="搜索分支 / 标签" spellcheck="false" autocomplete="off">
  </span>
  <div id="branch-list" class="pp-list" tabindex="-1" role="listbox"></div>
  <div class="pp-foot">单击只看此分支 · Ctrl 点击多选 · ↑↓ 移动 · 回车选中 · Ctrl+回车 多选</div>
</div>
<div id="toast" class="toast"></div>`;

    applyPaneWidths();

    $("repo").addEventListener("change", (e) => post({ type: "selectRepo", root: (e.target as HTMLSelectElement).value }));
    $("pin").addEventListener("click", () => post({ type: "setPinned", pinned: !pinned }));
    $("refresh").addEventListener("click", () => post({ type: "refresh" }));
    $("fetch").addEventListener("click", () => post({ type: "fetch" }));
    $("goto-head").addEventListener("click", () => {
        revealHeadInTree();
        locateHead();
    });

    const onText = debounce(() => {
        const text = ($("f-text") as HTMLInputElement).value;
        const author = ($("f-author") as HTMLInputElement).value;
        const path = ($("f-path") as HTMLInputElement).value;
        if (text === filter.text && author === filter.author && path === filter.path) {
            return;
        }
        filter.text = text;
        filter.author = author;
        if (path !== filter.path) {
            // 手动输入的路径不确定是文件还是目录，不跟踪重命名
            filter.path = path;
            filter.follow = false;
        }
        renderHistoryChip();
        reloadLog(true);
    }, 400);
    for (const id of ["f-text", "f-author", "f-path"]) {
        $(id).addEventListener("input", onText);
    }
    // 作者下拉：document 的 mousedown 会先关掉菜单，这里记下按下时菜单是否已打开，再次点击时只关闭不重开
    let authorMenuWasOpen = false;
    $("f-author-btn").addEventListener("mousedown", () => {
        const menu = $("menu");
        authorMenuWasOpen = !menu.classList.contains("hidden") && menu.dataset.owner === "author";
    });
    $("f-author-btn").addEventListener("click", () => {
        if (!authorMenuWasOpen) {
            showAuthorMenu();
        }
    });
    setupPathCombo();
    for (const id of ["f-since", "f-until"]) {
        $(id).addEventListener("change", () => {
            filter.since = ($("f-since") as HTMLInputElement).value;
            filter.until = ($("f-until") as HTMLInputElement).value;
            reloadLog(true);
        });
    }
    $("f-clear").addEventListener("click", clearFilters);
    // 列表为空时提示里的「清除全部过滤」
    $("log-empty").addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest("[data-clear-filter]")) {
            clearFilters();
        }
    });
    $("f-history").addEventListener("click", (e) => {
        if ((e.target as HTMLElement).classList.contains("chip-x")) {
            filter.path = "";
            filter.follow = false;
            syncFilterInputs();
            reloadLog(true);
        }
    });
    setupBranchPop();

    $("op-banner").addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-op]");
        if (!btn) {
            return;
        }
        const op = btn.dataset.op!;
        if (op === "files") {
            showConflictFiles();
        } else {
            post({ type: "operationAction", action: op as "continue" | "skip" | "abort" });
        }
    });

    $("branch-search").addEventListener("input", renderBranches);
    $("branch-tree").addEventListener("click", onBranchClick);    $("branch-tree").addEventListener("contextmenu", onBranchContext);

    const scroll = $("log-scroll");
    scroll.addEventListener("scroll", () => {
        hideMenu();
        renderRows();
        maybeLoadMore();
    });
    scroll.addEventListener("click", onRowClick);
    // 单个文件历史：双击提交在编辑器里打开完整 diff（详情还没加载完时等加载完再开）
    scroll.addEventListener("dblclick", (e) => {
        const i = rowIndexFromEvent(e);
        if (i !== undefined && !openInlineDiffInEditor()) {
            pendingEditorDiff = commits[i].hash;
        }
    });
    scroll.addEventListener("contextmenu", onRowContext);
    scroll.addEventListener("keydown", onLogKey);
    new ResizeObserver(() => renderRows()).observe(scroll);

    $("details").addEventListener("click", onDetailsClick);
    $("details").addEventListener("dblclick", onDetailsClick);
    $("details").addEventListener("contextmenu", onDetailsContext);

    setupSplitter("split-left", () => "leftWidth", 1);
    setupSplitter("split-right", () => (diffLayout() ? "diffWidth" : "rightWidth"), -1);
    setupInfoSplitter();
    // 面板变矮时，拖动过的提交信息高度重新限制，避免把文件列表挤没
    new ResizeObserver(() => applyInfoHeight()).observe($("details"));

    document.addEventListener("mousedown", (e) => {
        const t = e.target as HTMLElement;
        if (!t.closest("#menu")) {
            hideMenu();
        }
        if (!t.closest("#path-pop") && !t.closest(".path-combo")) {
            hidePathPop();
        }
        if (!t.closest("#branch-pop") && !t.closest("#f-branch")) {
            hideBranchPop();
        }
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            hideMenu();
        }
    });
    window.addEventListener("blur", () => {
        hideMenu();
        hidePathPop();
    });
}

function applyPaneWidths(): void {
    $("branches-pane").style.width = ui.leftWidth + "px";
    $("details").style.width = (diffLayout() ? diffWidth() : ui.rightWidth) + "px";
}

/** 内嵌对比时详情区的宽度：没拖动过时取窗口宽度的一半 */
function diffWidth(): number {
    return ui.diffWidth || Math.max(420, Math.round(window.innerWidth * 0.5));
}

type WidthKey = "leftWidth" | "rightWidth" | "diffWidth";

/** keyOf 在按下时求值：右侧分隔条在内嵌对比时调整的是 diffWidth */
function setupSplitter(id: string, keyOf: () => WidthKey, dir: 1 | -1): void {
    const el = $(id);
    el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const key = keyOf();
        const startX = e.clientX;
        const start = key === "diffWidth" ? diffWidth() : ui[key];
        const maxRatio = key === "diffWidth" ? 0.85 : 0.6;
        el.classList.add("active");
        const move = (ev: MouseEvent) => {
            ui[key] = Math.max(120, Math.min(window.innerWidth * maxRatio, start + (ev.clientX - startX) * dir));
            applyPaneWidths();
            renderRows();
        };
        const up = () => {
            el.classList.remove("active");
            window.removeEventListener("mousemove", move);
            window.removeEventListener("mouseup", up);
            saveUi();
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
    });
}

/** 提交信息的高度：拖动过时用保存的值（再按当前详情区高度限制一次），否则交给 CSS 默认 */
function applyInfoHeight(): void {
    const info = $("details").querySelector<HTMLElement>(".commit-info");
    if (!info) {
        return;
    }
    if (!ui.infoHeight) {
        info.style.height = "";
        info.style.maxHeight = "";
        return;
    }
    info.style.maxHeight = "none";
    info.style.height = clampInfoHeight(ui.infoHeight) + "px";
}

/** 上下都至少留 60px：文件列表（含标题栏与操作栏）和提交信息都不会被拖没 */
function clampInfoHeight(h: number): number {
    const details = $("details");
    const header = details.querySelector<HTMLElement>(".files-header")?.offsetHeight ?? 0;
    const pickBar = details.querySelector<HTMLElement>(".pick-bar")?.offsetHeight ?? 0;
    const max = Math.max(60, details.clientHeight - header - pickBar - 60);
    return Math.round(Math.max(60, Math.min(max, h)));
}

/**
 * 文件列表与提交信息之间的上下分隔条。详情区每次重绘都会重建分隔条，所以在 #details 上委托处理；
 * 双击恢复默认高度。
 */
function setupInfoSplitter(): void {
    const details = $("details");
    details.addEventListener("mousedown", (e) => {
        const bar = (e.target as HTMLElement).closest<HTMLElement>(".info-splitter");
        const info = details.querySelector<HTMLElement>(".commit-info");
        if (!bar || !info || e.button !== 0) {
            return;
        }
        e.preventDefault();
        const startY = e.clientY;
        const start = info.offsetHeight;
        bar.classList.add("active");
        const move = (ev: MouseEvent) => {
            // 分隔条往上拖，提交信息变高
            ui.infoHeight = clampInfoHeight(start - (ev.clientY - startY));
            applyInfoHeight();
        };
        const up = () => {
            bar.classList.remove("active");
            window.removeEventListener("mousemove", move);
            window.removeEventListener("mouseup", up);
            saveUi();
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
    });
    details.addEventListener("dblclick", (e) => {
        if ((e.target as HTMLElement).closest(".info-splitter")) {
            ui.infoHeight = 0;
            applyInfoHeight();
            saveUi();
        }
    });
}

// ------------------------------------------------------------------ 工具栏

function renderToolbar(): void {
    const select = $("repo") as HTMLSelectElement;
    select.innerHTML = repos.length
        ? repos.map((r) => `<option value="${esc(r.root)}"${r.root === current ? " selected" : ""}>${esc(r.name)}</option>`).join("")
        : `<option>没有 Git 仓库</option>`;
    select.title = current ? `${current}\n随编辑器 / 源代码管理选中自动切换` : "";
    const pin = $("pin");
    pin.classList.toggle("on", pinned);
    pin.title = pinned ? "已锁定：不随编辑器 / 源代码管理切换（点击解锁）" : "锁定当前仓库";
    pin.innerHTML = kUiIcons.pin(pinned);
    $("goto-head").title = refs?.head ? `定位到 HEAD（${refs.headBranch ?? `游离 ${refs.head.slice(0, 8)}`}）` : "定位到 HEAD";
    updateClearButton();
}

function updateClearButton(): void {
    const btn = document.getElementById("f-clear") as HTMLButtonElement | null;
    if (btn) {
        btn.disabled = activeFilterLabels().length === 0;
    }
}

function renderBanner(): void {
    const el = $("op-banner");
    const op = refs?.operation;
    if (!op) {
        el.classList.add("hidden");
        return;
    }
    const text = kOperationText[op.kind];
    // 状态放在操作说明前面：说明（如合并信息）很长，窄面板里会被截掉
    const status = op.conflicts
        ? `<span class="op-todo"><b>${op.conflicts}</b> 个冲突文件待解决</span>，点「解决冲突」逐个处理，全部解决后点「继续」`
        : `冲突已全部解决，点「继续」完成${text}`;
    const canSkip = op.kind === "rebase" || op.kind === "cherryPick";
    el.classList.toggle("ok", !op.conflicts);
    el.innerHTML =
        `<span class="op-icon">${op.conflicts ? kUiIcons.warn : kUiIcons.checkCircle}</span>` +
        `<span class="op-text"><b>${text}进行中</b>${op.progress ? `（${esc(op.progress)}）` : ""} — ${status}${op.detail ? ` <span class="dim">${esc(op.detail)}</span>` : ""}</span>` +
        (op.conflicts
            ? `<button class="text-btn primary" data-op="files" title="定位到冲突文件">解决冲突</button>`
            : `<button class="text-btn" data-op="files" title="查看未提交的改动">查看文件</button>`) +
        `<button class="text-btn${op.conflicts ? "" : " primary"}" data-op="continue"${op.conflicts ? ` title="还有冲突未解决"` : ""}>继续</button>` +
        (canSkip ? `<button class="text-btn" data-op="skip" title="跳过当前这个提交">跳过</button>` : "") +
        `<button class="text-btn" data-op="abort" title="回到${text}开始前的状态">中止</button>`;
    el.classList.remove("hidden");
}

/**
 * 工具栏的分支过滤标签：点击弹出分支下拉（与左侧分支树是同一个过滤条件）；有过滤时末尾的 × 清除。
 * 「待推送 / 待拉取」「比较提交」这两种特殊过滤保持原样（带 Push / Pull），点文字同样弹出下拉换分支。
 */
function renderBranchChip(): void {
    const chip = $("f-branch");
    const caret = `<span class="chip-caret">${kUiIcons.caret}</span>`;
    const pickHint = "点击选择分支；也可以在左侧分支树里点选，Ctrl 点击多选";
    if (filter.branches.length === 0) {
        chip.innerHTML = `<span class="chip-text">分支：全部</span>${caret}`;
        chip.title = pickHint;
        chip.classList.remove("active");
        return;
    }
    chip.classList.add("active");
    const clear = `<span class="chip-x" title="清除分支过滤">×</span>`;
    const track = trackFilterInfo();
    if (track) {
        const push = track.kind === "push";
        chip.innerHTML =
            `<span class="chip-text">${push ? "待推送" : "待拉取"}：${esc(track.branch)}（${track.count}）</span>` +
            caret +
            (track.count > 0
                ? push
                    ? `<span class="chip-act" data-chip-act="push" title="Push ${esc(track.branch)}">Push</span>`
                    : `<span class="chip-act" data-chip-act="pull" title="${esc(pullChipTitle(track.branch))}">Pull</span>`
                : "") +
            clear;
        chip.title = `${push ? "本地有、上游还没有的提交" : "上游有、本地还没有的提交"}\n${filter.branches[0]}\n${pickHint}`;
    } else if (filter.branches.length === 1 && filter.branches[0].includes("...")) {
        // 「比较提交」：两边各自独有的提交
        const [left, right] = filter.branches[0].split("...");
        chip.innerHTML = `<span class="chip-text">比较提交：${esc(right)} ⇄ ${esc(left)}</span>${caret}${clear}`;
        chip.title = `${right} 和 ${left} 各自独有的提交\n${filter.branches[0]}\n${pickHint}`;
    } else {
        chip.innerHTML = `<span class="chip-text">分支：${esc(filter.branches.join(", "))}</span>${caret}${clear}`;
        chip.title = `${filter.branches.join("\n")}\n${pickHint}`;
    }
}

// ------------------------------------------------------------------ 分支过滤下拉（工具栏「分支：…」）

/** all 为「全部分支」；ref 为可选的分支 / 标签 / HEAD；head 为分组标题，只做展示 */
type BranchRow =
    | { kind: "head"; text: string }
    | { kind: "all" }
    | { kind: "ref"; ref: string; label: string; icon: string; current?: boolean; fav?: boolean };

/** 每组最多列出的条数，远程分支、标签很多时避免一次渲染太多；更多的靠搜索 */
const kBranchGroupLimit = 300;
let branchRows: BranchRow[] = [];
/** 键盘 / 鼠标当前高亮的行（branchRows 下标） */
let branchActive = -1;

function isBranchPopOpen(): boolean {
    return !$("branch-pop").classList.contains("hidden");
}

function hideBranchPop(): void {
    $("branch-pop").classList.add("hidden");
}

function setupBranchPop(): void {
    const chip = $("f-branch");
    const input = $("bp-input") as HTMLInputElement;
    const list = $("branch-list");
    // 记下按下时下拉是否已打开：再次点击标签只关闭
    let wasOpen = false;
    chip.addEventListener("mousedown", (e) => {
        wasOpen = isBranchPopOpen();
        if ((e.target as HTMLElement).closest(".chip-x, .chip-act")) {
            e.preventDefault();
        }
    });
    chip.addEventListener("click", (e) => {
        const el = e.target as HTMLElement;
        if (el.classList.contains("chip-x")) {
            hideBranchPop();
            setBranchFilter([]);
            return;
        }
        if (el.dataset.chipAct === "push" || el.dataset.chipAct === "pull") {
            const track = trackFilterInfo();
            if (track && e.detail <= 1) {
                post({ type: "branchAction", action: el.dataset.chipAct, ref: track.branch, remote: false });
            }
            return;
        }
        if (wasOpen) {
            hideBranchPop();
        } else {
            showBranchPop();
        }
    });
    chip.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
            e.preventDefault();
            showBranchPop();
        }
    });
    input.addEventListener("input", () => {
        buildBranchRows();
        branchActive = firstBranchRow();
        renderBranchPop();
    });
    input.addEventListener("keydown", onBranchPopKey);
    // 焦点离开搜索框和下拉就关闭（拖动下拉滚动条时焦点落在下拉上，不关）
    const onBlur = (e: FocusEvent) => {
        const to = e.relatedTarget as HTMLElement | null;
        if (!to || !to.closest("#branch-pop")) {
            hideBranchPop();
        }
    };
    input.addEventListener("blur", onBlur);
    list.addEventListener("blur", onBlur);
    // 点行时焦点留在搜索框里，键盘可以接着操作
    list.addEventListener("mousedown", (e) => {
        if ((e.target as HTMLElement).closest(".pp-row")) {
            e.preventDefault();
        }
    });
    list.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement).closest<HTMLElement>(".pp-row[data-r]");
        if (row) {
            branchActive = Number(row.dataset.r);
            chooseBranchRow(branchActive, e.ctrlKey || e.metaKey);
        }
    });
}

function showBranchPop(): void {
    hideMenu();
    hidePathPop();
    const input = $("bp-input") as HTMLInputElement;
    input.value = "";
    buildBranchRows();
    // 高亮当前过滤的第一个分支，没有过滤时高亮「全部分支」
    const at = filter.branches.length ? branchRows.findIndex((r) => r.kind === "ref" && r.ref === filter.branches[0]) : -1;
    branchActive = at >= 0 ? at : firstBranchRow();
    const pop = $("branch-pop");
    const rect = $("f-branch").getBoundingClientRect();
    const width = Math.min(340, window.innerWidth - 8);
    pop.style.width = `${width}px`;
    pop.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - width - 4))}px`;
    pop.style.top = `${rect.bottom + 2}px`;
    pop.style.maxHeight = `${Math.max(180, Math.min(480, window.innerHeight - rect.bottom - 8))}px`;
    pop.classList.remove("hidden");
    renderBranchPop(true);
    input.focus();
}

function buildBranchRows(): void {
    const rows: BranchRow[] = [];
    if (!refs) {
        branchRows = [{ kind: "head", text: "加载中…" }];
        return;
    }
    const r = refs;
    const q = ($("bp-input") as HTMLInputElement).value.trim().toLowerCase();
    const match = (name: string) => !q || name.toLowerCase().includes(q);
    const fav = new Set(r.favorites);
    const group = (title: string, items: BranchRow[]) => {
        if (!items.length) {
            return;
        }
        rows.push({ kind: "head", text: title });
        rows.push(...items.slice(0, kBranchGroupLimit));
        if (items.length > kBranchGroupLimit) {
            rows.push({ kind: "head", text: `…还有 ${items.length - kBranchGroupLimit} 个，输入关键字缩小范围` });
        }
    };
    const localRow = (name: string): BranchRow => ({
        kind: "ref",
        ref: name,
        label: name,
        icon: name === r.headBranch ? kTreeIcons.current : kTreeIcons.branch,
        current: name === r.headBranch,
        fav: fav.has(name),
    });
    const remoteRow = (name: string): BranchRow => ({ kind: "ref", ref: name, label: name, icon: kTreeIcons.remote, fav: fav.has(name) });
    if (!q) {
        rows.push({ kind: "all" });
    }
    if (r.head && (match("HEAD") || (r.headBranch && match(r.headBranch)))) {
        rows.push({ kind: "ref", ref: "HEAD", label: `HEAD（${r.headBranch ?? r.head.slice(0, 8)}）`, icon: kTreeIcons.head });
    }
    const localNames = new Set(r.local.map((b) => b.name));
    const remoteNames = r.remote.map((b) => b.name).filter((n) => !n.endsWith("/HEAD"));
    const remoteSet = new Set(remoteNames);
    group(
        "收藏",
        r.favorites.filter((n) => match(n) && (localNames.has(n) || remoteSet.has(n))).map((n) => (localNames.has(n) ? localRow(n) : remoteRow(n)))
    );
    // 当前分支排在本地分支最前面
    const locals = r.local.map((b) => b.name).filter(match);
    locals.sort((a, b) => Number(b === r.headBranch) - Number(a === r.headBranch) || a.localeCompare(b));
    group("本地分支", locals.map(localRow));
    group("远程分支", remoteNames.filter(match).sort((a, b) => a.localeCompare(b)).map(remoteRow));
    // 标签通常很多，只在搜索时列出
    if (q) {
        group(
            "标签",
            r.tags
                .map((t) => t.name)
                .filter(match)
                .map((n): BranchRow => ({ kind: "ref", ref: n, label: n, icon: kTreeIcons.tag }))
        );
    }
    if (!rows.some((x) => x.kind !== "head")) {
        rows.push({ kind: "head", text: "没有匹配的分支或标签" });
    }
    branchRows = rows;
}

function firstBranchRow(): number {
    return branchRows.findIndex((r) => r.kind !== "head");
}

function renderBranchPop(center = false): void {
    if (!isBranchPopOpen()) {
        return;
    }
    const chosen = new Set(filter.branches);
    const check = `<span class="pp-check">${kUiIcons.check}</span>`;
    $("branch-list").innerHTML = branchRows
        .map((r, i) => {
            if (r.kind === "head") {
                return `<div class="pp-head">${esc(r.text)}</div>`;
            }
            const active = i === branchActive ? " active" : "";
            if (r.kind === "all") {
                const on = !filter.branches.length;
                return (
                    `<div class="pp-row${active}${on ? " sel" : ""}" data-r="${i}" role="option" aria-selected="${on}">` +
                    `<span class="pp-icon">${kTreeIcons.all}</span><span class="pp-name">全部分支</span>${on ? check : ""}</div>`
                );
            }
            const on = chosen.has(r.ref);
            return (
                `<div class="pp-row${active}${on ? " sel" : ""}" data-r="${i}" role="option" aria-selected="${on}" title="${esc(r.ref)}">` +
                `<span class="pp-icon${r.current ? " bp-current" : ""}">${r.icon}</span>` +
                `<span class="pp-name bp-name">${esc(r.label)}</span>` +
                (r.current ? `<span class="pp-tag">当前</span>` : "") +
                (r.fav ? `<span class="bp-star" title="已收藏">${kUiIcons.star(true)}</span>` : "") +
                (on ? check : "") +
                `</div>`
            );
        })
        .join("");
    $("branch-list").querySelector(".pp-row.active")?.scrollIntoView({ block: center ? "center" : "nearest" });
}

/** 单击 / 回车：只看这一个分支并关闭；Ctrl：加入或移出多选，下拉保持打开 */
function chooseBranchRow(i: number, multi: boolean): void {
    const r = branchRows[i];
    if (!r || r.kind === "head") {
        return;
    }
    if (r.kind === "all") {
        hideBranchPop();
        if (filter.branches.length) {
            setBranchFilter([]);
        }
        return;
    }
    if (multi) {
        // 特殊过滤（待推送、比较提交）不和普通分支混在一起多选
        const set = new Set(filter.branches.filter((b) => !b.includes("..")));
        if (set.has(r.ref)) {
            set.delete(r.ref);
        } else {
            set.add(r.ref);
        }
        setBranchFilter([...set]);
        renderBranchPop();
        return;
    }
    hideBranchPop();
    if (!(filter.branches.length === 1 && filter.branches[0] === r.ref)) {
        setBranchFilter([r.ref]);
    }
}

function moveBranchActive(delta: 1 | -1): void {
    const n = branchRows.length;
    for (let k = 1; k <= n; k++) {
        const i = (branchActive + delta * k + n * 2) % n;
        if (branchRows[i].kind !== "head") {
            branchActive = i;
            break;
        }
    }
    renderBranchPop();
}

function onBranchPopKey(e: KeyboardEvent): void {
    if (e.key === "Escape") {
        e.preventDefault();
        hideBranchPop();
        $("f-branch").focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        moveBranchActive(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
        e.preventDefault();
        chooseBranchRow(branchActive, e.ctrlKey || e.metaKey);
    }
}

/** 待拉取标签上 Pull 按钮的提示：当前分支走 git pull，其他分支只快进、不动工作区 */
function pullChipTitle(branch: string): string {
    return branch === refs?.headBranch
        ? `Pull ${branch}：拉取并合并上游`
        : `更新 ${branch}：快进到上游，不切换分支、不动工作区（本地也有未推送的提交时会失败，需切到该分支再 Pull）`;
}

function renderHistoryChip(): void {
    const chip = $("f-history");
    const p = filter.path.trim();
    if (!p) {
        chip.classList.add("hidden");
        return;
    }
    chip.classList.remove("hidden");
    chip.title = `正在查看 ${p} 的历史${filter.follow ? "（跟踪重命名）" : ""}`;
    // 路径过长时从左边截断（保留文件名），× 固定在最右边不被挤掉；&lrm; 防止 rtl 截断时把首尾的 / 挪位置
    chip.innerHTML = `<span class="chip-label">历史：</span><span class="chip-text start">&lrm;${esc(p)}&lrm;</span><span class="chip-x" title="返回整个仓库">×</span>`;
}

function syncFilterInputs(): void {
    ($("f-text") as HTMLInputElement).value = filter.text;
    ($("f-author") as HTMLInputElement).value = filter.author;
    ($("f-since") as HTMLInputElement).value = filter.since;
    ($("f-until") as HTMLInputElement).value = filter.until;
    ($("f-path") as HTMLInputElement).value = filter.path;
    renderBranchChip();
    renderHistoryChip();
    updateClearButton();
}

/**
 * 选中「未提交的改动」，冲突文件在文件列表最上方。
 * 这一行还没加载出来时等日志加载完再选；被文本 / 作者 / 路径等过滤条件挡住时先清掉过滤。
 */
function showConflictFiles(): void {
    if (hasWorkingRow) {
        $("log-scroll").scrollTop = 0;
        select([kUncommitted]);
        return;
    }
    pendingConflicts = true;
    if (refs?.head && refs.uncommitted && !wantWorkingRow()) {
        filter = emptyFilter();
        syncFilterInputs();
        renderBranches();
        reloadLog(true);
    }
}

function setBranchFilter(branches: string[]): void {
    filter.branches = branches;
    renderBranchChip();
    renderBranches();
    updateClearButton();
    reloadLog(true);
}

/** 清除全部过滤条件（工具栏「清除」、列表为空时的「清除全部过滤」） */
function clearFilters(): void {
    filter = emptyFilter();
    syncFilterInputs();
    renderBranches();
    reloadLog(true);
}

/** 当前生效的过滤条件，用于列表为空时提示是哪些条件挡住了提交 */
function activeFilterLabels(): string[] {
    const labels: string[] = [];
    if (historyPath()) {
        labels.push(`历史 ${historyPath()}`);
    }
    if (filter.branches.length) {
        const track = trackFilterInfo();
        const range = filter.branches.length === 1 ? filter.branches[0] : "";
        labels.push(
            track
                ? `${track.kind === "push" ? "待推送" : "待拉取"} ${track.branch}`
                : range.includes("...")
                  ? `比较提交 ${range.split("...").reverse().join(" ⇄ ")}`
                  : `分支 ${filter.branches.join(", ")}`
        );
    }
    if (filter.text.trim()) {
        labels.push(`提交信息「${filter.text.trim()}」`);
    }
    if (filter.author.trim()) {
        labels.push(`作者 ${filter.author.trim()}`);
    }
    if (filter.since || filter.until) {
        labels.push(`日期 ${filter.since || "…"} ~ ${filter.until || "…"}`);
    }
    return labels;
}

/**
 * 提交列表只显示本地分支待推送（push）/ 待拉取（pull）的提交。
 * 再点同一个数字保持不变（和点分支一致，不切回「全部」）；退出点过滤条件上的 ×
 */
function showTrackCommits(branch: string, kind: "push" | "pull"): void {
    const upstream = refs?.local.find((b) => b.name === branch)?.upstream;
    if (!upstream) {
        return;
    }
    const range = kind === "push" ? `${upstream}..${branch}` : `${branch}..${upstream}`;
    if (filter.branches.length === 1 && filter.branches[0] === range) {
        return;
    }
    const path = historyPath();
    if (path) {
        // 看待推送 / 待拉取要看全部提交：退出单文件历史，否则路径过滤会挡掉不涉及该文件的提交，数字和列表对不上
        filter.path = "";
        filter.follow = false;
        syncFilterInputs();
        toast(`已退出 ${path} 的历史，显示全部${kind === "push" ? "待推送" : "待拉取"}提交`);
    }
    setBranchFilter([range]);
}

/** 当前分支过滤正好是某个本地分支与其上游之间的范围时，返回待推送 / 待拉取信息 */
function trackFilterInfo(): { kind: "push" | "pull"; branch: string; count: number } | undefined {
    const range = filter.branches.length === 1 ? filter.branches[0] : "";
    const i = range.indexOf("..");
    if (i <= 0 || range.includes("...")) {
        return undefined;
    }
    const from = range.slice(0, i);
    const to = range.slice(i + 2);
    for (const b of refs?.local ?? []) {
        if (!b.upstream) {
            continue;
        }
        if (from === b.upstream && to === b.name) {
            return { kind: "push", branch: b.name, count: b.ahead ?? 0 };
        }
        if (from === b.name && to === b.upstream) {
            return { kind: "pull", branch: b.name, count: b.behind ?? 0 };
        }
    }
    return undefined;
}

// ------------------------------------------------------------------ 分支树

interface TreeNode {
    name: string;
    path: string;
    children: Map<string, TreeNode>;
    branch?: { ref: string; remote: boolean; ahead?: number; behind?: number; gone?: boolean; current?: boolean };
}

function buildTree(rootPath: string, items: { name: string; display: string; data: NonNullable<TreeNode["branch"]> }[]): TreeNode {
    const root: TreeNode = { name: "", path: rootPath, children: new Map() };
    for (const item of items) {
        const parts = item.display.split("/");
        let node = root;
        parts.forEach((part, i) => {
            const leaf = i === parts.length - 1;
            const key = leaf ? "\0" + part : part;
            let child = node.children.get(key);
            if (!child) {
                child = { name: part, path: `${node.path}/${part}`, children: new Map() };
                node.children.set(key, child);
            }
            if (leaf) {
                child.branch = item.data;
            }
            node = child;
        });
    }
    return root;
}

function renderBranches(): void {
    const tree = $("branch-tree");
    if (!refs) {
        tree.innerHTML = `<div class="dim pad">加载中…</div>`;
        return;
    }
    const query = ($("branch-search") as HTMLInputElement).value.trim().toLowerCase();
    const active = new Set(filter.branches);
    const fav = new Set(refs.favorites);
    const html: string[] = [];

    const cur = refs.headBranch ?? "HEAD";
    const item = (ref: string, text: string, depth: number, b: NonNullable<TreeNode["branch"]>) => {
        const track = b.gone
            ? `<span class="track gone" title="上游已删除">gone</span>`
            : [
                  // 数字只负责查看；Push / Pull 走悬停按钮或右键菜单，避免误推
                  b.ahead ? `<span class="track" data-bact="viewAhead" title="${b.ahead} 个提交待推送，点击查看">↑${b.ahead}</span>` : "",
                  b.behind ? `<span class="track" data-bact="viewBehind" title="上游有 ${b.behind} 个新提交待拉取，点击查看">↓${b.behind}</span>` : "",
              ].join("");
        // 悬停时出现的快捷按钮：当前分支 Pull / Push，其他分支 Checkout / 比较文件；其余操作走右键菜单。
        // 按钮和星标放在 ↑↓ 数字左边，数字固定在行尾，悬停时不会被挤开（避免瞄准数字却点到 Pull / Push）
        const acts: [string, string, string][] = b.current
            ? [
                  ["pull", "Pull：拉取并合并上游", kTreeIcons.pull],
                  ["push", "Push…", kTreeIcons.push],
              ]
            : [
                  ["checkout", b.remote ? "Checkout：建本地跟踪分支" : "Checkout", kTreeIcons.checkout],
                  ["compareFiles", `比较文件：${ref} 相对 ${cur} 改了哪些文件`, kTreeIcons.compare],
              ];
        const quick = `<span class="b-acts">${acts.map(([a, t, ic]) => `<span class="b-act" data-bact="${a}" title="${esc(t)}">${ic}</span>`).join("")}</span>`;
        const icon = b.current
            ? `<span class="b-icon current" title="当前分支">${kTreeIcons.current}</span>`
            : `<span class="b-icon">${b.remote ? kTreeIcons.remote : kTreeIcons.branch}</span>`;
        return `<div class="t-item branch${active.has(ref) ? " active" : ""}${b.current ? " is-current" : ""}" data-ref="${esc(ref)}" data-remote="${b.remote ? 1 : 0}" style="padding-left:${8 + depth * 12}px" title="${esc(ref)}">${icon}<span class="t-label">${esc(text)}</span>${quick}<span class="star${fav.has(ref) ? " on" : ""}" data-star="${esc(ref)}" title="${fav.has(ref) ? "取消收藏" : "收藏"}">${kUiIcons.star(fav.has(ref))}</span>${track}</div>`;
    };
    const folder = (key: string, label: string, depth: number, count?: number) => {
        const collapsed = isCollapsed(key);
        return `<div class="t-item folder" data-folder="${esc(key)}" style="padding-left:${8 + depth * 12}px"><span class="twisty">${collapsed ? "▸" : "▾"}</span><span class="t-label">${esc(label)}</span>${count !== undefined ? `<span class="dim count">${count}</span>` : ""}</div>`;
    };
    const walk = (node: TreeNode, depth: number) => {
        const entries = [...node.children.values()].sort((a, b) => {
            const fa = a.branch ? 1 : 0;
            const fb = b.branch ? 1 : 0;
            return fa - fb || a.name.localeCompare(b.name);
        });
        for (const child of entries) {
            if (child.branch) {
                html.push(item(child.branch.ref, child.name, depth, child.branch));
            } else {
                html.push(folder(child.path, child.name, depth));
                if (!isCollapsed(child.path)) {
                    walk(child, depth + 1);
                }
            }
        }
    };

    html.push(`<div class="t-item special${filter.branches.length === 0 ? " active" : ""}" data-all="1"><span class="b-icon">${kTreeIcons.all}</span><span class="t-label">全部分支</span></div>`);
    if (refs.head) {
        html.push(`<div class="t-item special${active.has("HEAD") ? " active" : ""}" data-ref="HEAD" data-remote="0"><span class="b-icon">${kTreeIcons.head}</span><span class="t-label">HEAD（${esc(refs.headBranch ?? refs.head.slice(0, 8))}）</span></div>`);
    }

    const localData = refs.local.map((b) => ({
        name: b.name,
        display: b.name,
        data: { ref: b.name, remote: false, ahead: b.ahead, behind: b.behind, gone: b.gone, current: b.name === refs!.headBranch },
    }));
    const remoteData = refs.remote.map((b) => ({
        name: b.name,
        display: b.name,
        data: { ref: b.name, remote: true },
    }));

    // 标签按版本号倒序，新的在前
    const tagNames = [...new Set(refs.tags.map((t) => t.name))].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const tagItem = (name: string, depth: number) =>
        `<div class="t-item tag-item${active.has(name) ? " active" : ""}" data-ref="${esc(name)}" data-remote="0" data-tag="1" style="padding-left:${8 + depth * 12}px" title="标签 ${esc(name)}"><span class="b-icon">${kTreeIcons.tag}</span><span class="t-label">${esc(name)}</span></div>`;

    if (query) {
        const matches = [...localData, ...remoteData].filter((b) => b.name.toLowerCase().includes(query));
        const tagMatches = tagNames.filter((t) => t.toLowerCase().includes(query));
        html.push(folder("search", `搜索结果`, 0, matches.length + tagMatches.length));
        for (const m of matches) {
            html.push(item(m.data.ref, m.name, 1, m.data));
        }
        for (const t of tagMatches) {
            html.push(tagItem(t, 1));
        }
        tree.innerHTML = html.join("");
        return;
    }

    const favItems = [...localData, ...remoteData].filter((b) => fav.has(b.name));
    if (favItems.length) {
        html.push(folder("fav", "★ 收藏", 0, favItems.length));
        if (!isCollapsed("fav")) {
            for (const f of favItems) {
                html.push(item(f.data.ref, f.name, 1, f.data));
            }
        }
    }

    html.push(folder("local", "本地", 0, localData.length));
    if (!isCollapsed("local")) {
        walk(buildTree("local", localData), 1);
    }
    html.push(folder("remote", "远程", 0, remoteData.length));
    if (!isCollapsed("remote")) {
        walk(buildTree("remote", remoteData), 1);
    }
    if (tagNames.length) {
        html.push(folder("tags", "标签", 0, tagNames.length));
        if (!isCollapsed("tags")) {
            for (const t of tagNames) {
                html.push(tagItem(t, 1));
            }
        }
    }
    if (refs.stashes.length) {
        html.push(folder("stash", "Stash", 0, refs.stashes.length));
        if (!isCollapsed("stash")) {
            for (const s of refs.stashes) {
                const { text, branch } = stashText(s);
                html.push(
                    `<div class="t-item stash-item${selectedStash === s.hash ? " active" : ""}" data-stash="${s.hash}" style="padding-left:20px" title="${esc(s.ref)}  ${esc(s.message)}\n${formatDate(s.date, true)}\n单击查看改动，右键应用 / 恢复 / 删除">` +
                        `<span class="b-icon">${kTreeIcons.stash}</span><span class="t-label">${esc(text)}</span>${branch ? `<span class="dim stash-branch">${esc(branch)}</span>` : ""}</div>`
                );
            }
        }
    }
    tree.innerHTML = html.join("");
}

/** 标签默认折叠（数量可能很多），其他分组默认展开 */
/** 分支树定位到当前分支（游离时定位到 HEAD 项）：展开所在目录、滚动到可见处并闪烁高亮，不改变分支过滤 */
function revealHeadInTree(): void {
    if (!refs?.head) {
        return;
    }
    const branch = refs.headBranch;
    const search = $("branch-search") as HTMLInputElement;
    if (branch) {
        // 搜索词把当前分支筛掉了就清空搜索
        if (search.value.trim() && !branch.toLowerCase().includes(search.value.trim().toLowerCase())) {
            search.value = "";
        }
        // 展开「本地」及分支名每一级目录，key 与 buildTree 的 path 一致
        const parts = branch.split("/");
        let key = "local";
        ui.collapsed[key] = false;
        for (const part of parts.slice(0, -1)) {
            key = `${key}/${part}`;
            ui.collapsed[key] = false;
        }
        saveUi();
    }
    renderBranches();
    const tree = $("branch-tree");
    // 收藏区也可能有同一个分支，取最后一个（本地目录下 / 搜索结果中的那一项）
    const items = branch
        ? tree.querySelectorAll<HTMLElement>(`.t-item.branch[data-ref="${CSS.escape(branch)}"][data-remote="0"]`)
        : tree.querySelectorAll<HTMLElement>(`.t-item.special[data-ref="HEAD"]`);
    const el = items[items.length - 1];
    if (!el) {
        return;
    }
    el.scrollIntoView({ block: "nearest" });
    el.classList.remove("located");
    // 强制回流，连续点击时动画能重新播放
    void el.offsetWidth;
    el.classList.add("located");
}

function isCollapsed(key: string): boolean {
    return ui.collapsed[key] ?? key === "tags";
}

/** 「On main: 说明」→ { text: 说明, branch: main }；「WIP on main: abc123 提交」→ { text: WIP abc123 提交, branch: main } */
function stashText(s: Stash): { text: string; branch?: string } {
    const m = /^(WIP on|On) ([^:]+): ([\s\S]*)$/.exec(s.message);
    if (!m) {
        return { text: s.message || s.ref };
    }
    return { text: m[1] === "WIP on" ? `WIP ${m[3]}` : m[3], branch: m[2] };
}

function findStash(hash: string | undefined): Stash | undefined {
    return hash ? refs?.stashes.find((s) => s.hash === hash) : undefined;
}

function selectStash(hash: string): void {
    selectedStash = hash;
    selected = [hash];
    renderRows();
    renderBranches();
    details = undefined;
    containedIn = undefined;
    collapsedDirs.clear();
    renderDetails();
    post({ type: "loadDetails", hashes: [hash], stash: true });
}

/**
 * 分支间文件比较：右侧详情列出 ref（A）与 base（B）之间改动的文件。
 * mode 见 BranchCompareMode：both 两端直接对比；ref / base 只看 A / B 自分叉点以来的改动（同 MR 的 Files changed）
 */
function compareBranchFiles(ref: string, base: string, mode: BranchCompareMode): void {
    if (selectedStash) {
        selectedStash = undefined;
        renderBranches();
    }
    selected = [branchCompareKey(base, ref, mode)];
    renderRows();
    requestDetails();
}

/** 分支行上的快捷操作：悬停按钮、可点击的 ↑↓ */
function runBranchQuickAction(action: string, ref: string, remote: boolean): void {
    if (action === "viewAhead" || action === "viewBehind") {
        showTrackCommits(ref, action === "viewAhead" ? "push" : "pull");
    } else if (action === "compareFiles") {
        compareBranchFiles(ref, refs?.headBranch ?? "HEAD", "ref");
    } else {
        post({ type: "branchAction", action: action as BranchAction, ref, remote, followCheckout: action === "checkout" });
    }
}

function onBranchClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const star = target.closest<HTMLElement>("[data-star]");
    if (star) {
        post({ type: "toggleFavorite", ref: star.dataset.star! });
        return;
    }
    const quick = target.closest<HTMLElement>("[data-bact]");
    const quickRow = quick?.closest<HTMLElement>(".t-item");
    if (quick && quickRow?.dataset.ref) {
        // 连点时只执行一次
        if (e.detail <= 1) {
            runBranchQuickAction(quick.dataset.bact!, quickRow.dataset.ref, quickRow.dataset.remote === "1");
        }
        return;
    }
    const el = target.closest<HTMLElement>(".t-item");
    if (!el) {
        return;
    }
    if (el.dataset.folder) {
        const key = el.dataset.folder;
        ui.collapsed[key] = !isCollapsed(key);
        saveUi();
        renderBranches();
        return;
    }
    if (el.dataset.stash) {
        selectStash(el.dataset.stash);
        return;
    }
    if (el.dataset.all) {
        setBranchFilter([]);
        return;
    }
    const ref = el.dataset.ref;
    if (!ref) {
        return;
    }
    if (e.ctrlKey || e.metaKey) {
        const set = new Set(filter.branches);
        if (set.has(ref)) {
            set.delete(ref);
        } else {
            set.add(ref);
        }
        setBranchFilter([...set]);
    } else if (!(filter.branches.length === 1 && filter.branches[0] === ref)) {
        // 再点已选中的分支保持不变（不再切回「全部」，也不重新加载）；回到全部点「全部分支」或过滤条件上的 ×
        setBranchFilter([ref]);
    }
}

function stashMenu(s: Stash): MenuItem[] {
    const act = (action: StashAction) => () => post({ type: "stashAction", action, ref: s.ref, hash: s.hash });
    return [
        { label: "恢复（Pop：应用后删除这条 stash）", run: act("pop"), icon: kMenuIcons.pop },
        { label: "应用（Apply：保留这条 stash）", run: act("apply"), icon: kMenuIcons.stash },
        { label: "从此 stash 新建分支…", run: act("branch"), icon: kMenuIcons.newBranch },
        "-",
        { label: "查看改动", run: () => selectStash(s.hash), icon: kMenuIcons.diff },
        { label: "定位到创建时的提交", run: () => revealCommit(s.base), icon: kMenuIcons.locate },
        { label: `复制名称（${s.ref}）`, run: () => copy(s.ref), icon: kMenuIcons.copy },
        "-",
        { label: "删除（Drop）…", run: act("drop"), danger: true, icon: kMenuIcons.trash },
    ];
}

function tagMenu(name: string): MenuItem[] {
    return [
        { label: "只看此标签", run: () => setBranchFilter([name]), icon: kMenuIcons.filter },
        { label: `从 ${name} 新建分支…`, run: () => post({ type: "branchAction", action: "newBranchFrom", ref: name, remote: false }), icon: kMenuIcons.newBranch },
        "-",
        { label: "推送到远程…", run: () => post({ type: "tagAction", action: "push", name }), icon: kMenuIcons.push },
        { label: "复制标签名", run: () => copy(name), icon: kMenuIcons.copy },
        "-",
        { label: "删除本地标签…", run: () => post({ type: "tagAction", action: "delete", name }), danger: true, icon: kMenuIcons.trash },
    ];
}

function workingMenu(): MenuItem[] {
    const act = (action: WorkingAction) => () => post({ type: "workingAction", action });
    return [
        { label: "提交…", run: () => focusCommitBox([]), icon: kMenuIcons.commit },
        { label: "Stash 改动…", run: act("stash"), icon: kMenuIcons.stash },
        { label: "打开源代码管理", run: act("openScm"), icon: kMenuIcons.scm },
        "-",
        { label: "丢弃全部已跟踪文件的改动（reset --hard）…", run: act("discardAll"), danger: true, icon: kMenuIcons.rollback },
        { label: "删除未跟踪的文件（clean）…", run: act("cleanUntracked"), danger: true, icon: kMenuIcons.trash },
    ];
}

function onBranchContext(e: MouseEvent): void {
    e.preventDefault();
    const target = e.target as HTMLElement;
    const stashEl = target.closest<HTMLElement>("[data-stash]");
    if (stashEl) {
        const s = findStash(stashEl.dataset.stash);
        if (s) {
            showMenu(e.clientX, e.clientY, stashMenu(s));
        }
        return;
    }
    const el = target.closest<HTMLElement>(".t-item.branch, .t-item[data-ref]");
    if (!el || !refs) {
        return;
    }
    const ref = el.dataset.ref!;
    if (ref === "HEAD") {
        return;
    }
    if (el.dataset.tag) {
        showMenu(e.clientX, e.clientY, tagMenu(ref));
        return;
    }
    showMenu(e.clientX, e.clientY, branchMenu(ref, el.dataset.remote === "1"));
}

/** 分支右键菜单：左侧分支树和提交列表上的分支标签共用 */
function branchMenu(ref: string, remote: boolean): MenuItem[] {
    if (!refs) {
        return [];
    }
    const isCurrent = !remote && ref === refs.headBranch;
    const cur = refs.headBranch ?? "HEAD";
    const act = (action: BranchAction) => () => post({ type: "branchAction", action, ref, remote });
    const items: MenuItem[] = [];
    if (!isCurrent) {
        items.push({ label: "Checkout", run: act("checkout"), icon: kMenuIcons.checkout });
    }
    items.push({ label: `从 ${ref} 新建分支…`, run: act("newBranchFrom"), icon: kMenuIcons.newBranch });
    if (!isCurrent) {
        items.push(
            "-",
            { label: `与 ${cur} 比较文件`, run: () => compareBranchFiles(ref, cur, "ref"), icon: kMenuIcons.compare },
            { label: `与 ${cur} 比较提交`, run: act("compareWithCurrent"), icon: kMenuIcons.compare },
            { label: `合并到 ${cur}`, run: act("mergeIntoCurrent"), icon: kMenuIcons.merge },
            { label: `将 ${cur} 变基到 ${ref}`, run: act("rebaseCurrentOnto"), icon: kMenuIcons.rebase }
        );
    }
    // 目标分支弹窗选择，不限于当前分支（扩展端弹出分支列表）
    if (isCurrent) {
        items.push("-");
    }
    items.push(
        { label: "与其他分支比较…", run: act("compareWithOther"), icon: kMenuIcons.compare },
        { label: "合并到其他分支…", run: act("mergeIntoOther"), icon: kMenuIcons.merge },
        { label: `将其他分支变基到 ${ref}…`, run: act("rebaseOtherOnto"), icon: kMenuIcons.rebase }
    );
    if (!remote) {
        items.push(
            "-",
            { label: "Push…", run: act("push"), icon: kMenuIcons.push },
            { label: isCurrent ? "Pull" : "更新（快进到上游）", run: act("pull"), icon: kMenuIcons.pull },
            { label: "重命名…", run: act("rename"), icon: kMenuIcons.rename }
        );
    }
    items.push(
        "-",
        { label: "只看此分支", run: () => setBranchFilter([ref]), icon: kMenuIcons.filter },
        { label: refs.favorites.includes(ref) ? "取消收藏" : "收藏", run: () => post({ type: "toggleFavorite", ref }), icon: kMenuIcons.star },
        { label: "复制分支名", run: () => copy(ref), icon: kMenuIcons.copy }
    );
    if (!remote && !isCurrent) {
        items.push("-", { label: "删除", run: act("delete"), danger: true, icon: kMenuIcons.trash });
    }
    return items;
}

// ------------------------------------------------------------------ 提交列表

function rebuildLabels(): void {
    labels = new Map();
    if (!refs) {
        return;
    }
    const add = (hash: string, l: Label) => {
        const list = labels.get(hash);
        if (list) {
            list.push(l);
        } else {
            labels.set(hash, [l]);
        }
    };
    const remoteAt = new Map(refs.remote.map((r) => [r.name, r.hash]));
    const merged = new Set<string>();
    for (const b of refs.local) {
        // 本地分支与同名远程分支指向同一提交时合并显示，如「origin & main」
        const sameRemote = b.upstream && remoteAt.get(b.upstream) === b.hash ? b.upstream : undefined;
        if (sameRemote) {
            merged.add(sameRemote);
        }
        const text = sameRemote ? `${sameRemote.slice(0, sameRemote.indexOf("/"))} & ${b.name}` : b.name;
        const isCurrent = b.name === refs.headBranch;
        add(b.hash, {
            // 当前分支写明 HEAD，和 git log --decorate 的写法一致
            text: isCurrent ? `HEAD → ${text}` : text,
            kind: "local",
            current: isCurrent,
            branch: b.name,
        });
    }
    for (const r of refs.remote) {
        if (!merged.has(r.name)) {
            add(r.hash, { text: r.name, kind: "remote", branch: r.name });
        }
    }
    for (const t of refs.tags) {
        add(t.hash, { text: t.name, kind: "tag" });
    }
    for (const s of refs.stashes) {
        add(s.base, { text: s.ref, kind: "stash", stash: s.hash });
    }
    if (refs.head && !refs.headBranch) {
        add(refs.head, { text: "HEAD（游离）", kind: "head", current: true });
    }
    for (const list of labels.values()) {
        list.sort((a, b) => Number(!!b.current) - Number(!!a.current));
    }
}

function graphSvg(row: GraphRow, isHead: boolean, isWorking = false): string {
    const w = Math.max(row.width, 1) * kLaneWidth + 4;
    const h = kRowHeight;
    const mid = h / 2;
    const x = (c: number) => kLaneWidth / 2 + c * kLaneWidth + 2;
    const parts: string[] = [];
    for (const s of row.top) {
        const x1 = x(s.from);
        const x2 = x(s.to);
        parts.push(
            x1 === x2
                ? `<path class="g${s.color}" d="M${x1} 0V${mid}"/>`
                : `<path class="g${s.color}" d="M${x1} 0C${x1} ${mid * 0.7} ${x2} ${mid * 0.3} ${x2} ${mid}"/>`
        );
    }
    for (const s of row.bottom) {
        const x1 = x(s.from);
        const x2 = x(s.to);
        parts.push(
            x1 === x2
                ? `<path class="g${s.color}" d="M${x1} ${mid}V${h}"/>`
                : `<path class="g${s.color}" d="M${x1} ${mid}C${x1} ${mid + mid * 0.7} ${x2} ${mid + mid * 0.3} ${x2} ${h}"/>`
        );
    }
    const cx = x(row.col);
    parts.push(
        isWorking
            ? `<circle class="node working g${row.color}" cx="${cx}" cy="${mid}" r="3.5"/>`
            : isHead
            ? // 靶心：外圈 + 实心点，和普通节点区分开
              `<circle class="node head-ring g${row.color}" cx="${cx}" cy="${mid}" r="5.5"/><circle class="node f${row.color}" cx="${cx}" cy="${mid}" r="3"/>`
            : `<circle class="node f${row.color}" cx="${cx}" cy="${mid}" r="${row.merge ? 3 : 3.5}"/>`
    );
    return `<svg width="${w}" height="${h}">${parts.join("")}</svg>`;
}

function labelHtml(list: Label[] | undefined): string {
    if (!list?.length) {
        return "";
    }
    const shown = list.slice(0, 3);
    const more = list.length - shown.length;
    return (
        `<span class="labels">` +
        shown
            .map((l) => {
                const data =
                    l.kind === "tag"
                        ? ` data-tag="${esc(l.text)}"`
                        : l.kind === "stash"
                          ? ` data-stash="${l.stash}"`
                          : l.branch
                            ? ` data-branch="${esc(l.branch)}" data-remote="${l.kind === "remote" ? 1 : 0}"`
                            : "";
                const title =
                    l.kind === "stash"
                        ? `${l.text}：${findStash(l.stash)?.message ?? ""}\n单击查看改动，右键应用 / 恢复 / 删除`
                        : l.kind === "tag"
                          ? `标签 ${l.text}（右键操作）`
                          : l.kind === "local" && l.current
                            ? `当前分支 ${l.branch}（HEAD 所在位置）\n右键：Pull / Push / 新建分支等`
                            : l.branch
                              ? `${l.kind === "remote" ? "远程分支" : "分支"} ${l.text}（右键：检出 / 合并 / 变基等）`
                              : l.kind === "head"
                                ? `游离 HEAD：当前检出的是这个提交，不在任何分支上`
                                : l.text;
                const icon =
                    l.kind === "local" ? (l.current ? kTreeIcons.head : kTreeIcons.branch) : kTreeIcons[l.kind === "remote" ? "remote" : l.kind === "tag" ? "tag" : l.kind === "stash" ? "stash" : "head"];
                return `<span class="label ${l.kind}${l.current ? " current" : ""}"${data} title="${esc(title)}">${icon}${esc(l.text)}</span>`;
            })
            .join("") +
        (more > 0 ? `<span class="label more" title="${esc(list.slice(3).map((l) => l.text).join("\n"))}">+${more}</span>` : "") +
        `</span>`
    );
}

function renderRows(): void {
    const scroll = $("log-scroll");
    const container = $("log-rows");
    $("log-spacer").style.height = commits.length * kRowHeight + "px";

    const empty = $("log-empty");
    if (!current) {
        empty.textContent = "没有检测到 Git 仓库。打开某个仓库里的文件，或在资源管理器里右键项目文件夹 →「查看此项目的 Git 日志」。";
        empty.classList.remove("hidden");
    } else if (!loading && commits.length === 0) {
        const active = activeFilterLabels();
        empty.innerHTML = active.length
            ? `<div>没有匹配的提交。</div>` +
              `<div class="empty-filters">当前过滤：${esc(active.join("、"))}</div>` +
              `<a data-clear-filter>清除全部过滤</a>`
            : "没有匹配的提交。";
        empty.classList.remove("hidden");
    } else {
        empty.classList.add("hidden");
    }

    const start = Math.max(0, Math.floor(scroll.scrollTop / kRowHeight) - kOverscan);
    const end = Math.min(commits.length, Math.ceil((scroll.scrollTop + scroll.clientHeight) / kRowHeight) + kOverscan);
    const sel = new Set(selected);
    const head = refs?.head;
    const html: string[] = [];
    for (let i = start; i < end; i++) {
        const c = commits[i];
        if (c.hash === kUncommitted) {
            const op = refs?.operation;
            html.push(
                `<div class="row working${sel.has(c.hash) ? " selected" : ""}" data-i="${i}" style="top:${i * kRowHeight}px" title="单击查看改动；右键 Stash / 丢弃">` +
                    `<span class="c-subject">${showGraph ? `<span class="graph">${graphSvg(rows[i], false, true)}</span>` : `<span class="dot-gap"></span>`}` +
                    `<span class="subject-text">未提交的改动（${refs?.uncommitted ?? 0} 个文件）${op?.conflicts ? `<span class="conflict-badge">${op.conflicts} 个冲突</span>` : ""}</span></span>` +
                    `<span class="c-author"></span><span class="c-date"></span><span class="c-hash">*</span>` +
                    `</div>`
            );
            continue;
        }
        const isHead = c.hash === head;
        html.push(
            `<div class="row${sel.has(c.hash) ? " selected" : ""}${isHead ? " head" : ""}" data-i="${i}" style="top:${i * kRowHeight}px">` +
                `<span class="c-subject">${showGraph ? `<span class="graph">${graphSvg(rows[i], isHead)}</span>` : `<span class="dot-gap"></span>`}` +
                `<span class="subject-text" title="${esc(c.subject)}">${esc(c.subject)}</span>${labelHtml(labels.get(c.hash))}</span>` +
                `<span class="c-author" title="${esc(c.author)} <${esc(c.email)}>">${esc(c.author)}</span>` +
                `<span class="c-date">${formatDate(c.date)}</span>` +
                `<span class="c-hash">${c.hash.slice(0, 8)}</span>` +
                `</div>`
        );
    }
    if (loading && commits.length > 0 && hasMore) {
        html.push(`<div class="row loading-row" style="top:${commits.length * kRowHeight}px">加载更多…</div>`);
    }
    container.innerHTML = html.join("");
}

function reloadLog(resetScroll: boolean): void {
    updateClearButton();
    if (!current) {
        commits = [];
        renderRows();
        return;
    }
    requestId++;
    loading = true;
    $("progress").classList.add("on");
    // --follow 不改写父提交，图会断开，所以文件历史只显示列表
    showGraph = !(filter.text.trim() || filter.author.trim() || filter.since || filter.until || (filter.follow && filter.path.trim()));
    if (resetScroll) {
        $("log-scroll").scrollTop = 0;
    }
    post({ type: "loadLog", requestId, filter: { ...filter, branches: [...filter.branches] }, skip: 0 });
}

function maybeLoadMore(): void {
    const scroll = $("log-scroll");
    if (!hasMore || loading) {
        return;
    }
    if (scroll.scrollTop + scroll.clientHeight > commits.length * kRowHeight - 30 * kRowHeight) {
        loadNextPage();
    }
}

function loadNextPage(): void {
    loading = true;
    $("progress").classList.add("on");
    post({ type: "loadLog", requestId, filter: { ...filter, branches: [...filter.branches] }, skip: realCount() });
}

/** 滚动到 HEAD 并选中；还没加载到就继续翻页，每页返回后由 onLog 再调用一次 */
function locateHead(): void {
    const head = refs?.head;
    if (!head) {
        pendingLocateHead = false;
        toast(current ? "空仓库，还没有 HEAD" : "没有打开 Git 仓库");
        return;
    }
    if (indexOf.has(head)) {
        pendingLocateHead = false;
        revealCommit(head);
        $("log-scroll").focus();
        return;
    }
    if (loading || hasMore) {
        pendingLocateHead = true;
        if (!loading) {
            loadNextPage();
        }
        return;
    }
    pendingLocateHead = false;
    const filtered =
        filter.branches.length > 0 || !!(filter.text.trim() || filter.author.trim() || filter.since || filter.until || filter.path.trim());
    toast(filtered ? "HEAD 不在当前过滤结果中，清除过滤条件后再试" : "提交列表中没有找到 HEAD");
}

/** 已加载的真实提交数（不含「未提交的改动」伪行） */
function realCount(): number {
    return commits.length - (hasWorkingRow ? 1 : 0);
}

/** 当前过滤条件下是否在顶部显示「未提交的改动」：有改动、能看到 HEAD、没有按文本/作者/日期/路径过滤 */
function wantWorkingRow(): boolean {
    if (!refs?.head || !refs.uncommitted) {
        return false;
    }
    if (filter.text.trim() || filter.author.trim() || filter.since || filter.until || filter.path.trim()) {
        return false;
    }
    return (
        filter.branches.length === 0 ||
        filter.branches.includes("HEAD") ||
        (!!refs.headBranch && filter.branches.includes(refs.headBranch))
    );
}

function onLog(m: Extract<ExtensionMessage, { type: "log" }>): void {
    if (m.root !== current || m.requestId !== requestId) {
        return;
    }
    if (m.skip === 0) {
        commits = [];
        rows = [];
        layout = new GraphLayout();
        hasWorkingRow = wantWorkingRow();
        if (hasWorkingRow) {
            // 伪提交：父提交是 HEAD，泳道会一路连到 HEAD 节点
            const working: Commit = { hash: kUncommitted, parents: [refs!.head!], author: "", email: "", date: 0, subject: "" };
            rows.push(layout.add(working.hash, working.parents));
            commits.push(working);
        }
    } else if (m.skip !== realCount()) {
        return;
    }
    for (const c of m.commits) {
        rows.push(layout.add(c.hash, c.parents));
        commits.push(c);
    }
    indexOf = new Map(commits.map((c, i) => [c.hash, i]));
    hasMore = m.hasMore;
    loading = false;
    $("progress").classList.remove("on");

    if (m.skip === 0 && !selectedStash && !parseBranchCompareKey(selected[0] ?? "")) {
        const kept = selected.filter((h) => indexOf.has(h));
        if (kept.length !== selected.length) {
            selected = kept;
            requestDetails();
        }
    }
    updateAuthors(m.commits);
    if (m.skip === 0) {
        if (pendingConflicts) {
            pendingConflicts = false;
            if (hasWorkingRow) {
                $("log-scroll").scrollTop = 0;
                select([kUncommitted]);
            }
        }
        if (autoSelectFirst) {
            autoSelectFirst = false;
            if (commits.length && selected.length === 0) {
                select([commits[0].hash]);
                $("log-scroll").focus();
            }
        }
    }
    if (pendingLocateHead) {
        locateHead();
    }
    renderRows();
    maybeLoadMore();
}

/** 把新加载的提交作者并入候选；按仓库累积，按作者过滤后列表不会缩成只剩一个人 */
function updateAuthors(list: Commit[]): void {
    const before = knownAuthors.size;
    for (const c of list) {
        if (c.author && knownAuthors.size < 200) {
            knownAuthors.add(c.author);
        }
    }
    if (knownAuthors.size === before) {
        return;
    }
    $("authors").innerHTML = [...knownAuthors].map((n) => `<option value="${esc(n)}">`).join("");
}

function setAuthorFilter(author: string): void {
    ($("f-author") as HTMLInputElement).value = author;
    if (author !== filter.author) {
        filter.author = author;
        reloadLog(true);
    }
}

function showAuthorMenu(): void {
    const rect = $("f-author").closest(".combo")!.getBoundingClientRect();
    const cur = filter.author.trim();
    const mark = (on: boolean, text: string) => `${on ? "✓ " : "  "}${text}`;
    const items: MenuItem[] = [
        { label: mark(!cur, "全部作者"), run: () => setAuthorFilter("") },
        ...(knownAuthors.size ? ["-" as const] : []),
        ...[...knownAuthors].map((name) => ({ label: mark(name === cur, name), run: () => setAuthorFilter(name) })),
    ];
    showMenu(rect.left, rect.bottom + 2, items);
    $("menu").dataset.owner = "author";
}

// ------------------------------------------------------------------ 路径过滤下拉（仓库目录树 + 模糊查找）

/**
 * 下拉里的一行：
 * pick 为快捷项 / 最近使用 / 查找结果，点击即选中；tree 为目录树，文件点击选中、目录点击展开（右侧「选择」选中目录）；
 * clear 为清除路径过滤；head、loading 只做展示，不能选。
 */
type PathRow =
    | { kind: "head"; text: string }
    | { kind: "loading"; depth: number }
    | { kind: "clear" }
    | { kind: "pick"; path: string; dir: boolean; tag?: string }
    | { kind: "tree"; path: string; dir: boolean; depth: number };

/** 最近一次路径查找的请求号，只显示最新一次的结果 */
let pathRequestId = 0;
/** 等扩展端回数据后再弹出下拉：auto 为聚焦 / 清空输入框时（框里有内容就不弹），force 为点图标 / 下拉按钮 */
let pathPending: "" | "auto" | "force" = "";
/** browse：快捷项 + 目录树；search：输入关键字后的查找结果 */
let pathMode: "browse" | "search" = "browse";
/** 已取到的目录下一层（"" 为根目录），每次打开下拉时重新取 */
const pathTree = new Map<string, PathDir>();
const pathExpanded = new Set<string>();
let pathQuick: { current?: string; recent: PathMatch[] } = { recent: [] };
let pathResults: PathMatch[] = [];
let pathRows: PathRow[] = [];
/** 键盘 / 鼠标当前高亮的行（pathRows 下标） */
let pathActive = -1;

const kPathChevron = { open: "▾", closed: "▸" };

function isPathPopOpen(): boolean {
    return !$("path-pop").classList.contains("hidden");
}

/** 焦点在路径输入框或下拉里（拖动下拉滚动条时焦点会落到下拉上） */
function pathHasFocus(): boolean {
    const el = document.activeElement;
    return el === $("f-path") || !!el?.closest("#path-pop");
}

function hidePathPop(): void {
    $("path-pop").classList.add("hidden");
}

/** 设置路径过滤（下拉、回车、右键「只看此文件的历史」共用）；follow 为 true 表示是文件，跟踪重命名 */
function setPathFilter(path: string, follow: boolean): void {
    const p = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    ($("f-path") as HTMLInputElement).value = p;
    hidePathPop();
    if (p) {
        post({ type: "rememberPath", path: p });
    }
    if (p === filter.path && (follow && !!p) === filter.follow) {
        return;
    }
    filter.path = p;
    filter.follow = follow && !!p;
    renderHistoryChip();
    reloadLog(true);
}

function setupPathCombo(): void {
    const input = $("f-path") as HTMLInputElement;
    const list = $("path-list");
    // 记下按下时下拉是否已打开：再次点击图标 / 下拉按钮只关闭
    let wasOpen = false;
    for (const id of ["f-path-pick", "f-path-btn"]) {
        $(id).addEventListener("mousedown", (e) => {
            wasOpen = isPathPopOpen();
            e.preventDefault(); // 不让按钮抢走输入框焦点
        });
        $(id).addEventListener("click", () => {
            if (wasOpen) {
                hidePathPop();
                return;
            }
            input.focus();
            requestPathBrowse("force");
        });
    }
    input.addEventListener("focus", () => {
        if (!input.value.trim() && !isPathPopOpen()) {
            requestPathBrowse("auto");
        }
    });
    // 焦点离开输入框和下拉就关闭（拖动下拉滚动条时焦点落在下拉上，不关）
    const onBlur = (e: FocusEvent) => {
        const to = e.relatedTarget as HTMLElement | null;
        if (!to || (to !== input && !to.closest("#path-pop"))) {
            hidePathPop();
        }
    };
    input.addEventListener("blur", onBlur);
    list.addEventListener("blur", onBlur);
    const search = debounce(() => {
        if (!pathHasFocus()) {
            return;
        }
        const q = input.value.trim();
        if (q) {
            post({ type: "searchPaths", requestId: ++pathRequestId, query: q });
        } else {
            requestPathBrowse("auto");
        }
    }, 150);
    input.addEventListener("input", search);
    input.addEventListener("keydown", onPathKey);
    list.addEventListener("keydown", onPathKey);
    // 点行时焦点留在输入框里，键盘可以接着操作
    list.addEventListener("mousedown", (e) => {
        if ((e.target as HTMLElement).closest(".pp-row")) {
            e.preventDefault();
        }
    });
    list.addEventListener("click", onPathPopClick);
}

function requestPathBrowse(mode: "auto" | "force"): void {
    pathPending = pathPending === "force" ? "force" : mode;
    post({ type: "pathOptions", reveal: historyPath() });
}

function mergePathTree(tree: Record<string, PathDir>): void {
    for (const [dir, node] of Object.entries(tree)) {
        pathTree.set(dir, node);
    }
}

function onPathOptions(m: Extract<ExtensionMessage, { type: "pathOptions" }>): void {
    const input = $("f-path") as HTMLInputElement;
    const want = pathPending === "force" || (pathPending === "auto" && !input.value.trim());
    pathPending = "";
    // 期间用户可能已开始输入或点到别处
    if (m.root !== current || !want || !pathHasFocus()) {
        return;
    }
    pathTree.clear();
    mergePathTree(m.tree);
    pathExpanded.clear();
    for (const dir of Object.keys(m.tree)) {
        if (dir && dir !== m.reveal) {
            pathExpanded.add(dir);
        }
    }
    pathQuick = { current: m.current, recent: m.recent };
    pathMode = "browse";
    buildPathRows();
    // 有路径过滤时高亮目录树里的它，否则高亮第一项（当前文件）
    const at = historyPath() && m.reveal ? pathRows.findIndex((r) => r.kind === "tree" && r.path === m.reveal) : -1;
    pathActive = at >= 0 ? at : firstPathRow();
    showPathPop(true);
}

function buildPathRows(): void {
    const rows: PathRow[] = [];
    if (pathMode === "search") {
        rows.push(...pathResults.map((m): PathRow => ({ kind: "pick", path: m.path, dir: m.dir })));
        if (!rows.length) {
            rows.push({ kind: "head", text: "没有匹配的已跟踪文件，回车按输入的路径过滤" });
        }
        pathRows = rows;
        return;
    }
    const shown = new Set<string>();
    const cur = pathQuick.current;
    if (cur) {
        rows.push({ kind: "pick", path: cur, dir: false, tag: "当前文件" });
        shown.add(cur);
        const slash = cur.lastIndexOf("/");
        if (slash > 0) {
            const dir = cur.slice(0, slash);
            rows.push({ kind: "pick", path: dir, dir: true, tag: "所在目录" });
            shown.add(dir);
        }
    }
    if (historyPath()) {
        rows.push({ kind: "clear" });
    }
    const recent = pathQuick.recent.filter((m) => !shown.has(m.path));
    if (recent.length) {
        rows.push({ kind: "head", text: "最近使用" });
        rows.push(...recent.map((m): PathRow => ({ kind: "pick", path: m.path, dir: m.dir })));
    }
    rows.push({ kind: "head", text: "仓库目录" });
    const walk = (dir: string, depth: number) => {
        const node = pathTree.get(dir);
        if (!node) {
            rows.push({ kind: "loading", depth });
            return;
        }
        const join = (name: string) => (dir ? `${dir}/${name}` : name);
        for (const name of node.dirs) {
            const p = join(name);
            rows.push({ kind: "tree", path: p, dir: true, depth });
            if (pathExpanded.has(p)) {
                walk(p, depth + 1);
            }
        }
        for (const name of node.files) {
            rows.push({ kind: "tree", path: join(name), dir: false, depth });
        }
    };
    const rootNode = pathTree.get("");
    if (rootNode && !rootNode.dirs.length && !rootNode.files.length) {
        rows.push({ kind: "head", text: "（没有已跟踪的文件）" });
    } else {
        walk("", 0);
    }
    pathRows = rows;
}

function isPathSelectable(r: PathRow | undefined): boolean {
    return !!r && r.kind !== "head" && r.kind !== "loading";
}

function firstPathRow(): number {
    return pathRows.findIndex(isPathSelectable);
}

function pathRowKey(r: PathRow | undefined): string {
    return !r ? "" : r.kind === "tree" ? `t:${r.path}` : r.kind === "pick" ? `p:${r.tag ?? ""}:${r.path}` : r.kind;
}

/** 展开 / 收起后重建行，高亮停在原来那一行 */
function refreshPathRows(): void {
    const key = pathRowKey(pathRows[pathActive]);
    buildPathRows();
    const at = pathRows.findIndex((r) => pathRowKey(r) === key);
    pathActive = at >= 0 ? at : firstPathRow();
    renderPathPop();
}

function togglePathDir(dir: string, open = !pathExpanded.has(dir)): void {
    if (open) {
        pathExpanded.add(dir);
        if (!pathTree.has(dir)) {
            post({ type: "listDirs", dirs: [dir] });
        }
    } else {
        pathExpanded.delete(dir);
    }
    refreshPathRows();
}

function showPathPop(center = false): void {
    const pop = $("path-pop");
    const rect = $("f-path").closest(".combo")!.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 380), window.innerWidth - 8);
    pop.style.width = `${width}px`;
    pop.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - width - 4))}px`;
    pop.style.top = `${rect.bottom + 2}px`;
    pop.style.maxHeight = `${Math.max(160, Math.min(460, window.innerHeight - rect.bottom - 8))}px`;
    $("path-foot").textContent =
        pathMode === "browse" ? "单击文件夹展开，点「选择」看整个目录 · ↑↓ 移动 · → 展开 · ← 收起 · 回车选中" : "↑↓ 移动 · 回车选中 · 清空输入回到目录树";
    pop.classList.remove("hidden");
    renderPathPop(center);
}

function renderPathPop(center = false): void {
    const sel = historyPath();
    const check = `<span class="pp-check" title="当前的路径过滤">${kUiIcons.check}</span>`;
    $("path-list").innerHTML = pathRows
        .map((r, i) => {
            if (r.kind === "head") {
                return `<div class="pp-head">${esc(r.text)}</div>`;
            }
            if (r.kind === "loading") {
                return `<div class="pp-loading" style="--d:${r.depth}">加载中…</div>`;
            }
            const active = i === pathActive ? " active" : "";
            if (r.kind === "clear") {
                return `<div class="pp-row${active}" data-r="${i}"><span class="pp-icon">${kUiIcons.clear}</span><span class="pp-name">整个仓库（清除路径过滤）</span></div>`;
            }
            const on = r.path === sel;
            const slash = r.path.lastIndexOf("/");
            const name = r.path.slice(slash + 1);
            if (r.kind === "tree") {
                const open = r.dir && pathExpanded.has(r.path);
                const twisty = `<span class="twisty">${r.dir ? (open ? kPathChevron.open : kPathChevron.closed) : ""}</span>`;
                const icon = r.dir ? (open ? kUiIcons.folderOpen : kUiIcons.folder) : kUiIcons.open;
                const pick = r.dir ? `<button class="pp-pick" data-pick="${i}" title="查看 ${esc(r.path)} 整个目录的历史">选择</button>` : "";
                return (
                    `<div class="pp-row tree${active}${on ? " sel" : ""}" data-r="${i}" style="--d:${r.depth}" title="${esc(r.path)}">` +
                    `${twisty}<span class="pp-icon">${icon}</span><span class="pp-name">${esc(name)}</span>${on ? check : ""}${pick}</div>`
                );
            }
            const dir = slash >= 0 ? r.path.slice(0, slash) : "";
            return (
                `<div class="pp-row${active}${on ? " sel" : ""}" data-r="${i}" title="${esc(r.path)}">` +
                (r.tag ? `<span class="pp-tag">${esc(r.tag)}</span>` : "") +
                `<span class="pp-icon">${r.dir ? kUiIcons.folder : kUiIcons.open}</span>` +
                `<span class="pp-name">${esc(name)}${r.dir ? "/" : ""}</span>` +
                (dir ? `<span class="pp-dir">${esc(dir)}</span>` : "") +
                (on ? check : "") +
                `</div>`
            );
        })
        .join("");
    $("path-list").querySelector(".pp-row.active")?.scrollIntoView({ block: center ? "center" : "nearest" });
}

function movePathActive(delta: 1 | -1): void {
    const n = pathRows.length;
    for (let k = 1; k <= n; k++) {
        const i = (pathActive + delta * k + n * 2) % n;
        if (isPathSelectable(pathRows[i])) {
            pathActive = i;
            break;
        }
    }
    renderPathPop();
}

function choosePathRow(i: number): void {
    const r = pathRows[i];
    if (r?.kind === "clear") {
        setPathFilter("", false);
    } else if (r?.kind === "pick" || r?.kind === "tree") {
        setPathFilter(r.path, !r.dir);
    }
}

function onPathPopClick(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    const pick = t.closest<HTMLElement>("[data-pick]");
    if (pick) {
        choosePathRow(Number(pick.dataset.pick));
        return;
    }
    const row = t.closest<HTMLElement>(".pp-row[data-r]");
    if (!row) {
        return;
    }
    const i = Number(row.dataset.r);
    const r = pathRows[i];
    pathActive = i;
    if (r.kind === "tree" && r.dir) {
        togglePathDir(r.path);
        return;
    }
    choosePathRow(i);
}

function onPathKey(e: KeyboardEvent): void {
    const input = $("f-path") as HTMLInputElement;
    const open = isPathPopOpen();
    if (e.key === "Escape") {
        if (open) {
            e.preventDefault();
            hidePathPop();
            input.focus();
        }
        return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (open) {
            movePathActive(e.key === "ArrowDown" ? 1 : -1);
        } else if (input.value.trim()) {
            post({ type: "searchPaths", requestId: ++pathRequestId, query: input.value.trim() });
        } else {
            requestPathBrowse("force");
        }
        return;
    }
    const r = open ? pathRows[pathActive] : undefined;
    // 目录树里 → 展开 / 进入第一个子项，← 收起 / 回到上层目录
    if (r?.kind === "tree" && pathMode === "browse" && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        if (e.key === "ArrowRight") {
            if (r.dir && !pathExpanded.has(r.path)) {
                togglePathDir(r.path, true);
            } else if (r.dir) {
                movePathActive(1);
            }
        } else if (r.dir && pathExpanded.has(r.path)) {
            togglePathDir(r.path, false);
        } else {
            const parent = r.path.slice(0, Math.max(0, r.path.lastIndexOf("/")));
            const at = parent ? pathRows.findIndex((x) => x.kind === "tree" && x.path === parent) : -1;
            if (at >= 0) {
                pathActive = at;
                renderPathPop();
            }
        }
        return;
    }
    if (e.key === "Enter") {
        e.preventDefault();
        if (isPathSelectable(r)) {
            choosePathRow(pathActive);
        } else {
            // 没选下拉项：按输入的内容过滤（不确定是文件还是目录，不跟踪重命名）
            setPathFilter(input.value, false);
        }
    }
}

function select(hashes: string[]): void {
    if (selectedStash) {
        selectedStash = undefined;
        renderBranches();
    }
    selected = hashes.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
    renderRows();
    requestDetails();
}

function requestDetails(): void {
    details = undefined;
    containedIn = undefined;
    collapsedDirs.clear();
    showAllFiles = false;
    focusedFile = undefined;
    // 勾选不在这里清空：切到别的提交再回到「未提交的改动」时仍保留（收到新列表后再去掉已不存在的文件）
    pendingEditorDiff = undefined;
    diffError = undefined;
    renderDetails();
    if (selected.length) {
        post({ type: "loadDetails", hashes: [...selected] });
    }
}

function rowIndexFromEvent(e: MouseEvent): number | undefined {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".row[data-i]");
    return el ? Number(el.dataset.i) : undefined;
}

function onRowClick(e: MouseEvent): void {
    const stashLabel = (e.target as HTMLElement).closest<HTMLElement>(".label[data-stash]");
    if (stashLabel) {
        selectStash(stashLabel.dataset.stash!);
        return;
    }
    const i = rowIndexFromEvent(e);
    if (i === undefined) {
        return;
    }
    const hash = commits[i].hash;
    // 未提交的改动、分支文件比较不参与「两个提交比较」
    if (hash === kUncommitted || selected.includes(kUncommitted) || parseBranchCompareKey(selected[0] ?? "")) {
        if (!(selected.length === 1 && selected[0] === hash)) {
            select([hash]);
        }
        return;
    }
    if (e.ctrlKey || e.metaKey) {
        if (selected.includes(hash)) {
            select(selected.filter((h) => h !== hash));
        } else {
            select(selected.length === 0 ? [hash] : [selected[0], hash]);
        }
    } else if (!(selected.length === 1 && selected[0] === hash)) {
        select([hash]);
    }
}

function onRowContext(e: MouseEvent): void {
    e.preventDefault();
    const target = e.target as HTMLElement;
    const tagLabel = target.closest<HTMLElement>(".label[data-tag]");
    if (tagLabel) {
        showMenu(e.clientX, e.clientY, tagMenu(tagLabel.dataset.tag!));
        return;
    }
    const stashLabel = target.closest<HTMLElement>(".label[data-stash]");
    if (stashLabel) {
        const s = findStash(stashLabel.dataset.stash);
        if (s) {
            showMenu(e.clientX, e.clientY, stashMenu(s));
        }
        return;
    }
    // 提交行上的分支标签：弹出与左侧分支树相同的分支菜单
    const branchLabel = target.closest<HTMLElement>(".label[data-branch]");
    if (branchLabel) {
        showMenu(e.clientX, e.clientY, branchMenu(branchLabel.dataset.branch!, branchLabel.dataset.remote === "1"));
        return;
    }
    const i = rowIndexFromEvent(e);
    if (i === undefined) {
        return;
    }
    const c = commits[i];
    if (!selected.includes(c.hash)) {
        select([c.hash]);
    }
    if (c.hash === kUncommitted) {
        showMenu(e.clientX, e.clientY, workingMenu());
        return;
    }
    const act = (action: CommitAction) => () => post({ type: "commitAction", action, hash: c.hash, subject: c.subject });
    const items: MenuItem[] = [
        { label: "复制提交哈希", run: () => copy(c.hash), icon: kMenuIcons.copy },
        { label: "复制提交信息", run: () => copy(c.subject), icon: kMenuIcons.copy },
        { label: "在浏览器中查看", run: act("openInBrowser"), icon: kMenuIcons.browser },
        "-",
        ...(filter.follow && historyPath()
            ? ([
                  {
                      label: "与本地版本比较",
                      run: () => post({ type: "compareWithWorking", ref: c.hash, path: pathInCommit(c.hash), workingPath: historyPath() }),
                      icon: kMenuIcons.compare,
                  },
                  // 与提交无关：本地文件 ↔ 所选分支里的同一文件
                  { label: "本地文件与分支比较…", run: () => post({ type: "compareWithBranch", path: historyPath() }), icon: kMenuIcons.compare },
                  "-",
              ] as MenuItem[])
            : []),
        { label: "从此提交新建分支…", run: act("newBranch"), icon: kMenuIcons.newBranch },
        { label: "新建标签…", run: act("newTag"), icon: kMenuIcons.tag },
        { label: "检出此提交（游离 HEAD）", run: act("checkoutRevision"), icon: kMenuIcons.head },
        "-",
        ...mergeItems(c),
        { label: "Cherry-pick 到当前分支", run: act("cherryPick"), icon: kMenuIcons.cherryPick },
        { label: "Revert", run: act("revert"), icon: kMenuIcons.revert },
        // 根提交、合并提交、不在当前分支上的提交由扩展端按真实提交校验并提示
        { label: "撤销提交（保留改动）…", run: act("undoCommit"), icon: kMenuIcons.undoCommit },
        // 压缩：Ctrl 选中两个提交时压缩两者之间（含两端）的提交，否则从这个提交压缩到 HEAD
        selected.length === 2 && selected.includes(c.hash) && !selected.includes(kUncommitted)
            ? { label: "压缩选中范围的提交…", run: () => post({ type: "squashCommits", oldest: selected[1], newest: selected[0] }), icon: kMenuIcons.squash }
            : { label: "从这里压缩到 HEAD…", run: () => post({ type: "squashCommits", oldest: c.hash }), icon: kMenuIcons.squash },
        { label: `将 ${refs?.headBranch ?? "HEAD"} 重置到这里…`, run: act("resetCurrent"), danger: true, icon: kMenuIcons.reset },
    ];
    showMenu(e.clientX, e.clientY, items);
}

/**
 * 提交右键菜单里的合并项：
 * 提交上有分支标签时每个分支一组（按分支名合并）；没有分支标签时合并到此提交为止。
 * 「→ 当前分支」在游离 HEAD、提交就是 HEAD 时不显示；「→ 其他分支…」由扩展端弹出分支选择，
 * 因此当前分支自己的标签也有这一项（如把当前分支合并到 staging）。已包含在目标分支里的由扩展端提示无需合并。
 */
function mergeItems(c: Commit): MenuItem[] {
    if (!refs) {
        return [];
    }
    const cur = refs.headBranch;
    const intoCurrent = !!cur && c.hash !== refs.head;
    const branches = (labels.get(c.hash) ?? []).filter((l) => l.branch);
    if (branches.length) {
        return branches.flatMap((l) => {
            const send = (action: BranchAction) => () => post({ type: "branchAction", action, ref: l.branch!, remote: l.kind === "remote" });
            const items: MenuItem[] = [];
            if (intoCurrent && l.branch !== cur) {
                items.push({ label: `合并 ${l.branch} 到 ${cur}`, run: send("mergeIntoCurrent"), icon: kMenuIcons.merge });
            }
            items.push({ label: `合并 ${l.branch} 到其他分支…`, run: send("mergeIntoOther"), icon: kMenuIcons.merge });
            return items;
        });
    }
    const send = (action: CommitAction) => () => post({ type: "commitAction", action, hash: c.hash, subject: c.subject });
    return [
        ...(intoCurrent ? [{ label: `合并到此提交为止 → ${cur}`, run: send("mergeIntoCurrent"), icon: kMenuIcons.merge }] : []),
        { label: "合并到此提交为止 → 其他分支…", run: send("mergeIntoOther"), icon: kMenuIcons.merge },
    ];
}

function onLogKey(e: KeyboardEvent): void {
    if (!commits.length) {
        return;
    }
    const scroll = $("log-scroll");
    const page = Math.max(1, Math.floor(scroll.clientHeight / kRowHeight) - 1);
    const cur = selected.length ? indexOf.get(selected[selected.length - 1]) ?? -1 : -1;
    let next: number | undefined;
    switch (e.key) {
        case "ArrowDown":
            next = cur + 1;
            break;
        case "ArrowUp":
            next = cur - 1;
            break;
        case "PageDown":
            next = cur + page;
            break;
        case "PageUp":
            next = cur - page;
            break;
        case "Home":
            next = 0;
            break;
        case "End":
            next = commits.length - 1;
            break;
        case "Enter":
            if (openInlineDiffInEditor()) {
                e.preventDefault();
            }
            return;
        case "c": {
            const hashes = selected.filter((h) => h !== kUncommitted);
            if ((e.ctrlKey || e.metaKey) && hashes.length) {
                copy(hashes.join(" "));
                e.preventDefault();
            }
            return;
        }
        default:
            return;
    }
    e.preventDefault();
    next = Math.max(0, Math.min(commits.length - 1, next));
    select([commits[next].hash]);
    const top = next * kRowHeight;
    if (top < scroll.scrollTop) {
        scroll.scrollTop = top;
    } else if (top + kRowHeight > scroll.scrollTop + scroll.clientHeight) {
        scroll.scrollTop = top + kRowHeight - scroll.clientHeight;
    }
}

function revealCommit(hash: string): void {
    const i = indexOf.get(hash);
    if (i === undefined) {
        toast("该提交不在当前已加载的列表中");
        return;
    }
    const scroll = $("log-scroll");
    scroll.scrollTop = Math.max(0, i * kRowHeight - scroll.clientHeight / 2);
    select([hash]);
}

// ------------------------------------------------------------------ 详情

interface DirNode {
    name: string;
    path: string;
    dirs: Map<string, DirNode>;
    files: ChangedFile[];
}

function buildFileTree(files: ChangedFile[]): DirNode {
    const root: DirNode = { name: "", path: "", dirs: new Map(), files: [] };
    for (const f of files) {
        const parts = f.path.split("/");
        let node = root;
        for (const part of parts.slice(0, -1)) {
            let child = node.dirs.get(part);
            if (!child) {
                child = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] };
                node.dirs.set(part, child);
            }
            node = child;
        }
        node.files.push(f);
    }
    // 只有一个子目录且没有文件的目录链压缩成一行，如 src/modules
    const compress = (node: DirNode): DirNode => {
        for (const [k, child] of node.dirs) {
            let c = child;
            while (c.files.length === 0 && c.dirs.size === 1) {
                const only = [...c.dirs.values()][0];
                c = { ...only, name: `${c.name}/${only.name}` };
            }
            node.dirs.set(k, compress(c));
        }
        return node;
    };
    return compress(root);
}

/** 正在查看历史的文件/文件夹路径；为空表示没有按路径过滤 */
function historyPath(): string {
    return filter.path.trim().replace(/\/+$/, "");
}

/** 单个文件的历史中，该文件在某个提交里的路径（改名前的提交是旧路径） */
function pathInCommit(hash: string): string {
    const i = indexOf.get(hash);
    if (filter.follow && i !== undefined) {
        // 合并提交等没有改动记录时，取较新提交里的路径
        for (let j = i; j >= 0; j--) {
            if (commits[j].path) {
                return commits[j].path!;
            }
        }
    }
    return historyPath();
}

/** 与正在查看的历史路径相关的文件；没有按路径过滤时都不相关 */
function isRelated(f: ChangedFile, d: DetailsPayload): boolean {
    const base = historyPath();
    if (!base || d.to === kWorkingTree) {
        return false;
    }
    const paths = [...new Set([base, ...d.hashes.map(pathInCommit)])];
    return [f.path, f.oldPath].some((p) => !!p && paths.some((h) => p === h || p.startsWith(h + "/")));
}

function fileKey(d: DetailsPayload, f: ChangedFile): string {
    return `${d.from}|${d.to}|${f.path}`;
}

/** 工作区中对应的文件：单个文件的历史里取当前路径（可能已改名） */
function workingPathOf(f: ChangedFile, d: DetailsPayload): string {
    return filter.follow && isRelated(f, d) ? historyPath() : f.path;
}

const kStatusText: Record<string, string> = { A: "新增", M: "修改", D: "删除", R: "重命名", C: "复制", T: "类型变更", U: "未合并" };

// ------------------------------------------------------------------ 内嵌对比（单个文件历史）

/**
 * 单个文件的历史里选中了提交、且没切到「显示全部文件」时，详情区按内嵌对比布局（宽度用 diffWidth）。
 * 详情还在加载时也按这个布局，避免宽度来回跳。
 */
function diffLayout(): boolean {
    return (
        filter.follow &&
        !!historyPath() &&
        !selectedStash &&
        selected.length > 0 &&
        selected[0] !== kUncommitted &&
        !showAllFiles
    );
}

/** 内嵌对比的文件：这次提交 / 比较里与历史文件相关的唯一文件（没有或不止一个时显示文件列表） */
function inlineDiffFile(): ChangedFile | undefined {
    const d = details;
    if (!d || !diffLayout() || d.hashes.join() !== selected.join()) {
        return undefined;
    }
    const related = d.files.filter((f) => isRelated(f, d));
    return related.length === 1 ? related[0] : undefined;
}

/** 在编辑器里打开内嵌对比对应的完整 diff；当前不是内嵌对比时返回 false */
function openInlineDiffInEditor(): boolean {
    const f = inlineDiffFile();
    if (!f || !details) {
        return false;
    }
    post({ type: "openDiff", from: details.from, to: details.to, file: f });
    return true;
}

/** 已应用的样式条数。扩展端的样式表同一主题下只追加，较旧（更短）的快照不能覆盖较新的 */
let hlStylesApplied = 0;

/** 语法高亮的样式表：扩展端给的样式下标 → CSS 声明，生成 .diff .hlN 规则 */
function applyHighlightStyles(styles: string[]): void {
    if (styles.length <= hlStylesApplied) {
        return;
    }
    hlStylesApplied = styles.length;
    let el = document.getElementById("hl-styles");
    if (!el) {
        el = document.createElement("style");
        el.id = "hl-styles";
        document.head.appendChild(el);
    }
    el.textContent = styles.map((css, i) => `.diff .hl${i}{${css}}`).join("\n");
}

function diffKeyOf(d: DetailsPayload, f: ChangedFile): string {
    return `${current}|${fileKey(d, f)}|${f.oldPath ?? ""}`;
}

/** 不换行时左右两侧各自的横向偏移（像素）；合并视图只用 r。换版本时归零 */
let diffScrollX = { l: 0, r: 0 };
let diffResizeObserver: ResizeObserver | undefined;

/**
 * 不换行时的横向滚动：单元格裁掉超出部分，内容按 CSS 变量平移（左侧 --sxl，右侧 / 合并视图 --sxr）。
 * 底部滚动条并排时左右各一条、宽度与两侧对齐，拖动时各自滚动；Shift + 滚轮、触控板横向滑动时两侧一起滚动。
 * 面板宽度变化时重新计算滚动范围。
 */
function setupDiffHScroll(el: HTMLElement): void {
    diffResizeObserver?.disconnect();
    diffResizeObserver = undefined;
    const body = el.querySelector<HTMLElement>(".diff-body");
    const bar = el.querySelector<HTMLElement>(".diff-hscroll");
    const grid = body?.querySelector<HTMLElement>(".diff");
    if (!body || !bar || !grid) {
        return;
    }
    const split = grid.classList.contains("split");
    const sides = {
        l: split ? bar.querySelector<HTMLElement>(".hs-l") : null,
        r: bar.querySelector<HTMLElement>(".hs-r")!,
    };
    if (!split) {
        sides.l?.remove();
    }
    const apply = (side: "l" | "r", x: number) => {
        diffScrollX[side] = x;
        grid.style.setProperty(side === "l" ? "--sxl" : "--sxr", `${x}px`);
    };
    const measure = () => {
        // 按偏移为 0 量出每一侧最长一行超出单元格的宽度
        grid.style.setProperty("--sxl", "0px");
        grid.style.setProperty("--sxr", "0px");
        const overflow = { l: 0, r: 0 };
        grid.querySelectorAll<HTMLElement>(".dc").forEach((c) => {
            const side = c.classList.contains("left") ? "l" : "r";
            overflow[side] = Math.max(overflow[side], c.scrollWidth - c.clientWidth);
        });
        bar.classList.toggle("hidden", overflow.l <= 0 && overflow.r <= 0);
        if (sides.l) {
            // 左侧滚动条与左半边（行号 + 内容）同宽
            const leftCell = grid.querySelector<HTMLElement>(".dc.left");
            const width = leftCell ? leftCell.getBoundingClientRect().right - grid.getBoundingClientRect().left : grid.clientWidth / 2;
            sides.l.style.width = `${width}px`;
        }
        for (const side of ["l", "r"] as const) {
            const hs = sides[side];
            if (!hs) {
                continue;
            }
            const o = Math.max(0, overflow[side]);
            (hs.firstElementChild as HTMLElement).style.width = `${hs.clientWidth + o}px`;
            hs.scrollLeft = Math.min(diffScrollX[side], o);
            apply(side, hs.scrollLeft);
        }
    };
    for (const side of ["l", "r"] as const) {
        const hs = sides[side];
        hs?.addEventListener("scroll", () => apply(side, hs.scrollLeft));
    }
    body.addEventListener(
        "wheel",
        (e) => {
            const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
            if (!dx || bar.classList.contains("hidden")) {
                return;
            }
            // 滚轮 / 触控板：两侧一起滚动同样的距离（各自按自己的范围截住）；拖动底部滚动条时才单独滚一侧
            for (const hs of [sides.l, sides.r]) {
                if (hs) {
                    hs.scrollLeft += dx;
                }
            }
            e.preventDefault();
        },
        { passive: false }
    );
    let frame = 0;
    diffResizeObserver = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(measure);
    });
    diffResizeObserver.observe(body);
    measure();
}

function renderInlineDiff(el: HTMLElement, d: DetailsPayload, f: ChangedFile): void {
    const key = diffKeyOf(d, f);
    const diff = diffCache.get(key) ?? (diffError?.key === key ? diffError.diff : undefined);
    if (!diff && diffPending !== key) {
        diffPending = key;
        post({ type: "loadFileDiff", key, from: d.from, to: d.to, file: f });
    }
    const fresh = key !== diffShownKey;
    const prevBody = el.querySelector<HTMLElement>(".diff-body");
    const keepScroll = !fresh && prevBody ? prevBody.scrollTop : undefined;
    if (fresh) {
        diffExpanded = new Set();
        diffScrollX = { l: 0, r: 0 };
    }
    diffShownKey = diff ? key : undefined;
    // 新增 / 删除的文件只有一侧有内容，并排时另一半全是占位，改用单栏
    const wholeFile = f.status === "A" || f.status === "D";
    const mode: DiffMode = wholeFile ? "unified" : ui.diffMode;

    const short = (h: string) => (h === kEmptyTree ? "（无）" : `<a data-goto="${h}">${h.slice(0, 8)}</a>`);
    const name = f.path.slice(f.path.lastIndexOf("/") + 1);
    const stats = diff && !diff.binary && !diff.tooLarge && !diff.error ? diffStats(diff) : undefined;
    const openLink = `<a class="diff-act" data-open-diff title="在编辑器里打开完整 diff（双击提交或按 Enter 也可以）">${kUiIcons.openEditor}<span>编辑器打开</span></a>`;
    const header =
        `<div class="diff-header">` +
        `<span class="diff-title s-${f.status}" title="${esc(f.path)}${f.oldPath ? "\n← " + esc(f.oldPath) : ""}">` +
        `<span class="f-status">${f.status}</span> <span class="f-name">${esc(name)}</span>` +
        (f.oldPath ? ` <span class="dim">← ${esc(f.oldPath.slice(f.oldPath.lastIndexOf("/") + 1))}</span>` : "") +
        ` <span class="dim">${short(d.from)} → ${short(d.to)}</span>` +
        (stats ? ` <span class="diff-stat-add">+${stats.added}</span> <span class="diff-stat-del">−${stats.removed}</span>` : "") +
        `</span><span class="diff-actions">` +
        (wholeFile
            ? ""
            : `<span class="files-mode" title="对比方式"><a data-diff-mode="split" class="${ui.diffMode === "split" ? "active" : ""}" title="并排对比">${kUiIcons.split}<span>并排</span></a>` +
              `<a data-diff-mode="unified" class="${ui.diffMode === "unified" ? "active" : ""}" title="合并对比">${kUiIcons.unified}<span>合并</span></a></span>`) +
        `<span class="files-mode"><a data-diff-wrap class="${ui.diffWrap ? "active" : ""}" title="${ui.diffWrap ? "长行自动换行（点击改为横向滚动）" : "长行不换行，横向滚动（Shift + 滚轮）；点击改为自动换行"}">${kUiIcons.wrap}<span>换行</span></a></span>` +
        `<a class="diff-act" data-diff-expand-all title="${diffExpandAll ? "只显示改动处附近的行" : "显示整个文件"}">${diffExpandAll ? kUiIcons.collapse : kUiIcons.expand}<span>${diffExpandAll ? "折叠" : "展开"}</span></a>` +
        openLink +
        (d.files.length > 1 ? `<a class="diff-act" data-toggle-files title="列出这次${d.hashes.length === 2 ? "比较" : "提交"}改动的全部文件">${kUiIcons.files}<span>${d.files.length} 个文件</span></a>` : "") +
        `</span></div>`;

    let body: string;
    if (!diff) {
        body = `<div class="empty-details dim">加载中…</div>`;
    } else if (diff.error) {
        body = `<div class="empty-details"><span class="conflict-text">读取差异失败：${esc(diff.error)}</span><br>${openLink}</div>`;
    } else if (diff.binary) {
        body = `<div class="empty-details dim">二进制文件，无法在这里显示差异。${openLink}</div>`;
    } else if (diff.tooLarge) {
        body = `<div class="empty-details dim">文件太大，不在面板里显示差异。${openLink}</div>`;
    } else {
        const note = stats && !stats.added && !stats.removed ? `<div class="diff-note dim">文件内容没有变化（可能只改了文件权限）。</div>` : "";
        body = note + renderDiff(diff, mode, diffExpanded, diffExpandAll, ui.diffWrap);
    }
    const hscroll =
        diff && !ui.diffWrap ? `<div class="diff-hscroll hidden"><div class="hs-l"><div></div></div><div class="hs-r"><div></div></div></div>` : "";

    let footer = "";
    if (d.commit) {
        const c = d.commit;
        const subject = c.body.split("\n")[0];
        footer =
            `<div class="diff-commit" title="${esc(c.body)}"><span class="subject">${esc(subject)}</span>` +
            `<span class="dim"> · <a data-copy="${c.hash}" title="点击复制完整哈希">${c.hash.slice(0, 8)}</a> · ${esc(c.author)} · ${formatDate(c.authorDate, true)}</span></div>`;
    }

    el.innerHTML = `${header}<div class="diff-body">${body}</div>${hscroll}${footer}`;
    const bodyEl = el.querySelector<HTMLElement>(".diff-body")!;
    setupDiffHScroll(el);
    if (keepScroll !== undefined) {
        bodyEl.scrollTop = keepScroll;
    } else if (diff) {
        // 换了版本：滚到第一处改动，留出上方几行上下文
        const first = bodyEl.querySelector<HTMLElement>(".dc.del, .dc.add");
        if (first) {
            bodyEl.scrollTop = Math.max(0, first.offsetTop - bodyEl.clientHeight / 3);
        }
    }
}

function renderDetails(): void {
    const el = $("details");
    applyPaneWidths();
    if (!selected.length) {
        el.innerHTML = `<div class="empty-details dim">选择一个提交查看改动；Ctrl 点击第二个提交可比较两者。</div>`;
        return;
    }
    if (!details || details.hashes.join() !== selected.join()) {
        el.innerHTML = `<div class="empty-details dim">加载中…</div>`;
        return;
    }
    const diffFile = inlineDiffFile();
    if (diffFile) {
        renderInlineDiff(el, details, diffFile);
        return;
    }
    diffShownKey = undefined;
    diffResizeObserver?.disconnect();
    const d = details;
    const related = (f: ChangedFile) => isRelated(f, d);
    const stash = findStash(selectedStash);
    // 文件/文件夹历史：默认只列出相关文件，可切换显示全部
    const filtering = !!historyPath() && d.to !== kWorkingTree && !stash;
    const relatedFiles = filtering ? d.files.filter(related) : d.files;
    const shownFiles = filtering && !showAllFiles ? relatedFiles : d.files;
    const lines: string[] = [];
    /** 一行文件；平铺模式在文件名后用灰字显示所在目录 */
    const fileLine = (f: ChangedFile, paddingLeft: number, showDir: boolean) => {
        const idx = d.files.indexOf(f);
        const slash = f.path.lastIndexOf("/");
        const name = f.path.slice(slash + 1);
        const dir = showDir && slash > 0 ? f.path.slice(0, slash) : "";
        const letter = f.untracked ? "?" : f.status;
        const statusTitle = f.untracked ? "未跟踪的新文件" : f.status === "U" ? "冲突，单击打开解决" : kStatusText[f.status] ?? f.status;
        return (
            `<div class="f-item file s-${f.status}${f.untracked ? " untracked" : ""}${related(f) ? " related" : ""}${fileKey(d, f) === focusedFile ? " focused" : ""}${d.to === kWorkingTree && pickedFiles.has(f.path) ? " picked" : ""}" data-f="${idx}" style="padding-left:${paddingLeft}px" title="${esc(f.path)}${f.oldPath ? "\n← " + esc(f.oldPath) : ""}">` +
            (d.to === kWorkingTree && pickable(f) ? checkHtml(pickedFiles.has(f.path) ? "on" : "off", "data-check", "勾选此文件") : "") +
            `<span class="f-status" title="${statusTitle}">${letter}</span><span class="f-name">${esc(name)}</span>` +
            (f.staged === "full" ? `<span class="f-staged" title="最新改动已全部加入暂存区">已暂存</span>` : "") +
            (f.side && d.compare ? sideTag(f.side) : "") +
            (dir ? `<span class="dim f-dir">${esc(dir)}</span>` : "") +
            (f.oldPath ? `<span class="dim f-old">← ${esc(f.oldPath)}</span>` : "") +
            (d.to === kWorkingTree && pickable(f) ? fileActsHtml(f) : "") +
            `</div>`
        );
    };
    // 冲突分组：这次合并 / 变基里出现过冲突的文件，固定在最上面，不受树形 / 平铺和目录折叠影响
    const conflictFiles = d.to === kWorkingTree ? shownFiles.filter((f) => f.conflict) : [];
    const otherFiles = conflictFiles.length ? shownFiles.filter((f) => !f.conflict) : shownFiles;
    const unresolved = conflictFiles.filter((f) => !f.conflict!.resolved);
    if (conflictFiles.length) {
        const opKind = refs?.operation?.kind ?? "merge";
        const sides = kConflictSides[opKind];
        const conflictLine = (f: ChangedFile) => {
            const c = f.conflict!;
            const slash = f.path.lastIndexOf("/");
            const fname = f.path.slice(slash + 1);
            const dir = slash > 0 ? f.path.slice(0, slash) : "";
            const mergeable = c.kind === "bothModified" || c.kind === "bothAdded";
            const tip = c.resolved
                ? c.unchanged
                    ? "冲突已解决，结果与 HEAD 相同"
                    : "冲突已解决，单击查看与 HEAD 的差异"
                : mergeable
                  ? "冲突待解决，单击打开三栏合并"
                  : "冲突待解决，单击选择保留哪一边";
            const acts = c.resolved
                ? ""
                : (mergeable ? `<a data-cact="merge" title="打开三栏合并">合并…</a>` : "") +
                  `<a data-cact="mine" title="整个文件用${sides.mine}的版本">用${sides.mine}</a>` +
                  `<a data-cact="theirs" title="整个文件用${sides.theirs}的版本">用${sides.theirs}</a>`;
            return (
                `<div class="f-item file conflict-row s-${c.resolved ? f.status : "U"}${c.resolved ? " resolved" : ""}${fileKey(d, f) === focusedFile ? " focused" : ""}" data-f="${d.files.indexOf(f)}" title="${esc(f.path)}\n${tip}">` +
                // 已解决的冲突文件可以和其他改动一起勾选提交；未解决的占同样宽度，文件名保持对齐
                (c.resolved ? checkHtml(pickedFiles.has(f.path) ? "on" : "off", "data-check", "勾选此文件") : `<span class="f-check-gap"></span>`) +
                `<span class="f-status">${c.resolved ? "✓" : "U"}</span><span class="f-name">${esc(fname)}</span>` +
                (dir ? `<span class="dim f-dir">${esc(dir)}</span>` : "") +
                `<span class="c-kind">${esc(conflictKindText(c.kind, opKind))}</span>` +
                `<span class="c-right"><span class="c-acts">${acts}</span>` +
                `<span class="c-badge ${c.resolved ? "done" : "todo"}">${c.resolved ? "已解决" : "待解决"}</span></span>` +
                `</div>`
            );
        };
        const allDone = !unresolved.length;
        lines.push(
            `<div class="conflict-group${allDone ? " all-done" : ""}">` +
                `<div class="cg-head"><span class="cg-icon">${allDone ? kUiIcons.checkCircle : kUiIcons.warn}</span><b>冲突</b>` +
                `<span class="cg-progress">已解决 ${conflictFiles.length - unresolved.length}/${conflictFiles.length}</span>` +
                (allDone
                    ? `<span class="dim">${refs?.operation ? "全部解决，可以点顶部的「继续」" : "全部解决"}</span>`
                    : `<span class="cg-acts"><a data-cact-all="mine" title="全部冲突文件用${sides.mine}的版本">全部用${sides.mine}</a>` +
                      `<a data-cact-all="theirs" title="全部冲突文件用${sides.theirs}的版本">全部用${sides.theirs}</a></span>`) +
                `</div>` +
                // 未解决的排前面
                [...conflictFiles]
                    .sort((a, b) => Number(!!a.conflict!.resolved) - Number(!!b.conflict!.resolved) || a.path.localeCompare(b.path))
                    .map(conflictLine)
                    .join("") +
                `</div>`
        );
        if (otherFiles.length) {
            lines.push(`<div class="f-group-title">其他改动（${otherFiles.length}）</div>`);
        }
    }
    if (ui.flatFiles) {
        for (const f of [...otherFiles].sort((a, b) => a.path.localeCompare(b.path))) {
            lines.push(fileLine(f, 8, true));
        }
    } else {
        const walk = (node: DirNode, depth: number) => {
            for (const dir of [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
                const collapsed = collapsedDirs.has(dir.path);
                const dirCheck = d.to === kWorkingTree ? checkHtml(checkState(dirFiles(d, dir.path)), "data-check", "勾选 / 取消勾选此目录下的全部文件") : "";
                lines.push(`<div class="f-item dir" data-dir="${esc(dir.path)}" style="padding-left:${6 + depth * 14}px">${dirCheck}<span class="twisty">${collapsed ? "▸" : "▾"}</span><span class="f-dir-icon">${collapsed ? kUiIcons.folder : kUiIcons.folderOpen}</span><span class="f-name">${esc(dir.name)}</span></div>`);
                if (!collapsed) {
                    walk(dir, depth + 1);
                }
            }
            for (const f of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) {
                lines.push(fileLine(f, 20 + depth * 14, false));
            }
        };
        walk(buildFileTree(otherFiles), 0);
    }

    // 已解决且与 HEAD 相同的冲突文件不算改动
    const changedCount = d.files.filter((f) => !f.conflict?.unchanged).length;
    const stagedCount = d.files.filter((f) => f.staged === "full").length;
    const header =
        d.to === kWorkingTree
            ? `未提交的改动，${changedCount} 个文件${stagedCount ? ` · <span class="staged-text">已暂存 ${stagedCount}</span>` : ""}${unresolved.length ? `，<span class="conflict-text">${unresolved.length} 个冲突待解决</span>` : ""}`
            : stash
              ? `${esc(stash.ref)}：${d.files.length} 个文件<span class="dim">（对比创建时的提交）</span>`
              : d.compare
                ? `<span class="cmp-ab">A</span><b>${esc(d.compare.ref)}</b> ⇄ <span class="cmp-ab">B</span><b>${esc(d.compare.base)}</b>：${d.files.length} 个文件`
                : d.hashes.length === 2
                ? `比较 <a data-goto="${d.from}">${d.from.slice(0, 8)}</a> → <a data-goto="${d.to}">${d.to.slice(0, 8)}</a>，${d.files.length} 个文件`
                : `${d.files.length} 个文件${d.commit && d.commit.parents.length > 1 ? `<span class="dim">（对比第一个父提交）</span>` : ""}`;
    const base = historyPath();
    const name = esc(base.slice(base.lastIndexOf("/") + 1));
    const compareText = d.hashes.length === 2 ? `比较 <a data-goto="${d.from}">${d.from.slice(0, 8)}</a> → <a data-goto="${d.to}">${d.to.slice(0, 8)}</a>，` : "";
    const filesHeader =
        !filtering || (!showAllFiles && relatedFiles.length === d.files.length)
            ? header
            : showAllFiles
              ? `${header}<a class="files-toggle" data-toggle-files title="只列出与 ${esc(base)} 相关的文件">只看 ${name}</a>`
              : `${compareText}${name}：${relatedFiles.length} 个文件<a class="files-toggle" data-toggle-files title="同时列出这次${d.hashes.length === 2 ? "比较" : "提交"}改动的其他文件">显示全部 ${d.files.length} 个</a>`;
    const emptyText =
        filtering && !showAllFiles && d.files.length
            ? `没有改动 ${esc(base)}`
            : d.compare
              ? d.compare.mode === "both"
                  ? "两个分支的代码完全相同"
                  : d.compare.mode === "ref"
                    ? `A（${esc(d.compare.ref)}）自分叉点以来没有文件改动（可能已全部合入 ${esc(d.compare.base)}）`
                    : `B（${esc(d.compare.base)}）自分叉点以来没有文件改动`
              : "没有文件改动";

    let info = "";
    if (d.to === kWorkingTree) {
        // 常规操作说明已去掉（勾选框、按钮本身的提示足够），只在有未解决冲突时提示怎么解决
        if (unresolved.length) {
            info = `
<div class="commit-info">
  <div class="dim">冲突文件单击打开三栏合并（左右两栏分别是两边的版本，中间是结果），改好后点合并编辑器右下角的「完成合并」，也可以悬停或右键整个文件用某一边。</div>
</div>`;
        }
    } else if (stash) {
        const { text, branch } = stashText(stash);
        info = `
<div class="commit-info">
  <div class="subject">${esc(text)}</div>
  <div class="kv"><span class="k">名称</span><span class="v mono"><a data-copy="${esc(stash.ref)}" title="点击复制">${esc(stash.ref)}</a></span></div>
  <div class="kv"><span class="k">时间</span><span class="v">${formatDate(stash.date, true)}</span></div>
  ${branch ? `<div class="kv"><span class="k">分支</span><span class="v">${esc(branch)}</span></div>` : ""}
  <div class="kv"><span class="k">基于</span><span class="v mono"><a data-goto="${stash.base}">${stash.base.slice(0, 8)}</a></span></div>
  <div class="stash-actions">
    <button class="text-btn primary" data-stash-act="pop" title="应用后删除这条 stash">恢复（Pop）</button>
    <button class="text-btn" data-stash-act="apply" title="应用，保留这条 stash">应用（Apply）</button>
    <button class="text-btn danger" data-stash-act="drop">删除…</button>
  </div>
</div>`;
    } else if (d.compare) {
        const { ref, base: against, mergeBase, mode } = d.compare;
        const explain = !mergeBase
            ? "两个分支没有共同祖先，只能直接对比两端最新的提交。单击文件查看差异。"
            : mode === "both"
              ? "两端直接对比：列出两个分支最新代码中所有不同的文件，单击文件查看「B ↔ A」的差异。标签表示是哪边改的，「都改」的文件合并时最可能冲突。"
              : mode === "ref"
                ? "只看 A 从分叉点以来的改动，与 MR 的「Files changed」一致。"
                : "只看 B 从分叉点以来的改动。";
        info = `
<div class="commit-info">
  <div class="kv"><span class="k">A</span><span class="v">${esc(ref)}</span></div>
  <div class="kv"><span class="k">B</span><span class="v">${esc(against)}</span></div>
  ${mergeBase ? `<div class="kv"><span class="k">分叉点</span><span class="v mono"><a data-goto="${mergeBase}">${mergeBase.slice(0, 8)}</a></span></div>` : ""}
  <div class="dim">${explain}</div>
  <div class="stash-actions">
    <button class="text-btn" data-compare="commits" title="${esc(compareCommitsTitle(d.compare))}">查看这些提交</button>
    <button class="text-btn" data-compare="close">关闭</button>
  </div>
</div>`;
    } else if (d.commit) {
        const c = d.commit;
        const [subject, ...rest] = c.body.split("\n");
        const body = rest.join("\n").trim();
        const sameCommitter = c.committer === c.author && c.committerEmail === c.email;
        const contained =
            containedIn && containedIn.hash === c.hash
                ? containedIn.branches.length
                    ? `<div class="kv"><span class="k">分支</span><span class="v">${containedIn.branches
                          .slice(0, 12)
                          .map((b) => `<span class="label ${refs?.local.some((l) => l.name === b) ? "local" : "remote"}">${esc(b)}</span>`)
                          .join("")}${containedIn.branches.length > 12 ? `<span class="dim"> 等 ${containedIn.branches.length} 个</span>` : ""}</span></div>`
                    : `<div class="kv"><span class="k">分支</span><span class="v dim">不在任何分支上</span></div>`
                : `<div class="kv"><span class="k">分支</span><span class="v dim">查询中…</span></div>`;
        info = `
<div class="commit-info">
  <div class="subject">${esc(subject)}</div>
  ${body ? `<pre class="body">${esc(body)}</pre>` : ""}
  <div class="kv"><span class="k">提交</span><span class="v mono"><a data-copy="${c.hash}" title="点击复制">${c.hash}</a></span></div>
  <div class="kv"><span class="k">作者</span><span class="v">${esc(c.author)} &lt;${esc(c.email)}&gt;，${formatDate(c.authorDate, true)}</span></div>
  ${sameCommitter && c.commitDate === c.authorDate ? "" : `<div class="kv"><span class="k">提交者</span><span class="v">${esc(c.committer)}，${formatDate(c.commitDate, true)}</span></div>`}
  ${c.parents.length ? `<div class="kv"><span class="k">父提交</span><span class="v mono">${c.parents.map((p) => `<a data-goto="${p}">${p.slice(0, 8)}</a>`).join(" ")}</span></div>` : ""}
  ${contained}
</div>`;
    }

    const checkable = d.to === kWorkingTree ? checkableFiles(d) : [];
    const showPickBar = d.to === kWorkingTree && d.files.length > 0;
    // 提交信息输入框在重绘前后是同一个元素，只是搬了位置；innerHTML 会把它摘下来，焦点和光标要自己恢复
    const ta = commitTextarea();
    const keepFocus = !!ta && document.activeElement === ta ? { start: ta.selectionStart, end: ta.selectionEnd, scroll: ta.scrollTop } : undefined;
    el.innerHTML = `
<div class="files-header">` +
        (checkable.length ? checkHtml(checkState(checkable), "data-check-all", "全选 / 取消全选") : "") +
        `<span class="files-title">${filesHeader}</span>` +
        (d.compare?.mergeBase ? compareModeTabs(d.compare) : "") +
        `<span class="files-mode" title="改动文件的显示方式">` +
        `<a data-files-mode="tree" class="${ui.flatFiles ? "" : "active"}" title="按目录树显示">树形</a>` +
        `<a data-files-mode="flat" class="${ui.flatFiles ? "active" : ""}" title="平铺列表，目录显示在文件名后">平铺</a></span></div>` +
        (showPickBar ? `<div class="pick-bar">${pickActsHtml()}</div><div data-commit-slot></div>` : "") +
        `<div class="file-tree">${lines.join("") || `<div class="dim pad">${emptyText}</div>`}</div>
${info ? `<div class="info-splitter" title="拖动调整高度，双击恢复默认"></div>` : ""}
${info}`;
    mountCommitBox(el, keepFocus);
    updatePickBar();
    applyInfoHeight();
    el.querySelector(".f-item.related")?.scrollIntoView({ block: "nearest" });
}

/** 分支比较里文件是哪边改的标签：只标「都改」（可能冲突），A 改 / B 改 每行都有、太花，不显示 */
function sideTag(side: NonNullable<ChangedFile["side"]>): string {
    if (side !== "both") {
        return "";
    }
    return `<span class="f-side both" title="A、B 自分叉点以来都改过这个文件，合并时可能冲突">都改</span>`;
}

/** 分支比较的范围切换：全部（两端直接对比）/ 只看 A 改 / 只看 B 改 */
function compareModeTabs(c: NonNullable<DetailsPayload["compare"]>): string {
    const tabs: [BranchCompareMode, string, string][] = [
        ["both", "全部", "两端直接对比：两个分支最新代码中所有不同的文件"],
        ["ref", "只看 A 改", `只看 A（${c.ref}）从分叉点以来的改动，同 MR 的 Files changed`],
        ["base", "只看 B 改", `只看 B（${c.base}）从分叉点以来的改动`],
    ];
    return (
        `<span class="files-mode">` +
        tabs.map(([m, text, title]) => `<a data-cmp-mode="${m}" class="${c.mode === m ? "active" : ""}" title="${esc(title)}">${text}</a>`).join("") +
        `</span>`
    );
}

/** 「查看这些提交」：全部 = 两边各自独有的提交（A...B），只看一边 = 那一边独有的提交 */
function compareCommitRange(c: NonNullable<DetailsPayload["compare"]>): string {
    return c.mode === "both" ? `${c.base}...${c.ref}` : c.mode === "ref" ? `${c.base}..${c.ref}` : `${c.ref}..${c.base}`;
}

function compareCommitsTitle(c: NonNullable<DetailsPayload["compare"]>): string {
    return c.mode === "both"
        ? `提交列表显示两边各自独有的提交（${c.ref} 有 ${c.base} 没有的，以及反过来的）`
        : c.mode === "ref"
          ? `提交列表只显示 ${c.ref} 有、${c.base} 没有的提交`
          : `提交列表只显示 ${c.base} 有、${c.ref} 没有的提交`;
}

// ------------------------------------------------------------------ 提交信息输入框

/**
 * 「未提交的改动」里的提交信息输入框 + 「仅提交」「提交并推送」按钮。整个面板只建一次，每次重绘详情时搬进新位置，
 * 输入内容、光标、撤销记录都不丢。内容按仓库分开存，并与 VS Code 源代码管理的提交输入框双向同步。
 */
let commitBox: HTMLElement | undefined;
/** 输入框当前内容属于哪个仓库 */
let commitBoxRoot: string | null = null;
/** 每个仓库的提交信息草稿 */
const commitDrafts = new Map<string, string>();
/** 本地输入还没同步给扩展（防抖中）；此时以本地为准，忽略扩展推来的旧内容 */
let commitSyncTimer: number | undefined;
/** 提交中，按钮置灰，等 commitDone */
let committing = false;
/** 右键「提交…」后，等「未提交的改动」渲染出来再把焦点放进输入框 */
let pendingCommitFocus = false;
/** AI 正在生成提交信息，输入框只读、按钮置灰，等 commitGenerating busy=false */
let generating = false;
/** ✨ 将用哪个 AI 生成（扩展按设置和上次成功的推来）；空字符串表示没有可用的，undefined 表示还不知道 */
let commitAiName: string | undefined;

/** 生成中显示的停止图标：圆圈里一个实心方块 */
const kStopIcon = kTreeIcon(`<circle cx="8" cy="8" r="6.2"/><rect x="5.7" y="5.7" width="4.6" height="4.6" rx="0.8" fill="currentColor" stroke="none"/>`);
/** 已点了停止、还在等 AI 结束（GitLens 不能中途取消，要等它跑完） */
let stoppingAi = false;

const kSparkleIcon = kTreeIcon(
    `<path d="M6.5 2.2 7.7 5.8l3.6 1.2-3.6 1.2-1.2 3.6-1.2-3.6L1.7 7l3.6-1.2z"/><path d="M12.2 9.6l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5z"/>`
);

function commitTextarea(): HTMLTextAreaElement | undefined {
    return commitBox?.querySelector("textarea") ?? undefined;
}

function ensureCommitBox(): HTMLElement {
    if (commitBox) {
        return commitBox;
    }
    const box = document.createElement("div");
    box.className = "commit-box";
    box.innerHTML =
        `<div class="commit-msg-wrap">` +
        `<textarea class="commit-msg" rows="3" spellcheck="false" placeholder="提交信息（Ctrl+Enter 提交并推送）"></textarea>` +
        `<button class="icon-btn commit-ai" data-commit-ai></button>` +
        `</div>` +
        `<div class="commit-btns">` +
        `<button class="text-btn" data-commit="commit"></button>` +
        `<button class="text-btn primary" data-commit="push"></button>` +
        `</div>`;
    const ta = box.querySelector("textarea")!;
    ta.addEventListener("input", () => {
        if (commitBoxRoot) {
            commitDrafts.set(commitBoxRoot, ta.value);
        }
        clearTimeout(commitSyncTimer);
        commitSyncTimer = window.setTimeout(flushCommitSync, 300);
        updateCommitButtons();
    });
    ta.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            doCommit(true);
        }
    });
    commitBox = box;
    return box;
}

/** 把还在防抖中的输入立即同步给扩展（写进源代码管理输入框） */
function flushCommitSync(): void {
    if (commitSyncTimer === undefined) {
        return;
    }
    clearTimeout(commitSyncTimer);
    commitSyncTimer = undefined;
    const ta = commitTextarea();
    if (ta && commitBoxRoot) {
        post({ type: "setCommitMessage", root: commitBoxRoot, value: ta.value });
    }
}

/** 重绘详情后把输入框放回占位处；换了仓库时换成那个仓库的草稿 */
function mountCommitBox(el: HTMLElement, keepFocus?: { start: number; end: number; scroll: number }): void {
    const slot = el.querySelector("[data-commit-slot]");
    if (!slot) {
        return;
    }
    const box = ensureCommitBox();
    const ta = commitTextarea()!;
    if (commitBoxRoot !== current) {
        flushCommitSync();
        commitBoxRoot = current;
        ta.value = (current && commitDrafts.get(current)) ?? "";
        keepFocus = undefined;
    }
    slot.replaceWith(box);
    updateCommitButtons();
    if (keepFocus) {
        ta.focus();
        ta.setSelectionRange(keepFocus.start, keepFocus.end);
        ta.scrollTop = keepFocus.scroll;
    } else if (pendingCommitFocus) {
        pendingCommitFocus = false;
        ta.focus();
    }
}

/** 勾选了文件时只提交这些文件，否则提交暂存区；没有可提交的或没写提交信息时置灰 */
function updateCommitButtons(): void {
    const ta = commitTextarea();
    if (!commitBox || !ta) {
        return;
    }
    const n = pickedTargets().length;
    const staged = details?.to === kWorkingTree ? details.files.filter((f) => f.staged).length : 0;
    const hasMsg = !!ta.value.trim();
    const what = n ? ` (${n})` : "";
    const ai = commitBox.querySelector<HTMLButtonElement>("button[data-commit-ai]");
    if (ai) {
        // 生成中换成红色的停止图标，点它停止生成
        ai.disabled = committing || (!generating && !details?.files.length);
        if (ai.classList.contains("busy") !== generating || !ai.innerHTML) {
            ai.classList.toggle("busy", generating);
            ai.innerHTML = generating ? kStopIcon : kSparkleIcon;
        }
        const who = commitAiName || "AI";
        ai.title = generating
            ? stoppingAi
                ? "正在停止…"
                : `${who} 正在生成提交信息…点击停止`
            : (commitAiName === ""
                  ? "没有找到可用的 AI（Copilot / 通义灵码 / GitLens），点击查看说明"
                  : n
                    ? `用 ${who} 按勾选的 ${n} 个文件生成提交信息（会先暂存它们，并覆盖输入框里的内容）`
                    : staged
                      ? `用 ${who} 按暂存区里的 ${staged} 个文件生成提交信息（会覆盖输入框里的内容）`
                      : `用 ${who} 按全部改动生成提交信息（会覆盖输入框里的内容）`) + "\n右键：选择用哪个 AI";
    }
    ta.readOnly = generating;
    const title = generating
        ? "正在生成提交信息…"
        : committing
          ? "提交中…"
        : !n && !staged
          ? "请先勾选要提交的文件"
          : !hasMsg
            ? "请先填写提交信息"
            : n
              ? `只提交勾选的 ${n} 个文件（会先暂存它们；暂存区里没勾选的文件不会一起提交）`
              : `提交暂存区里的 ${staged} 个文件`;
    commitBox.querySelectorAll<HTMLButtonElement>("button[data-commit]").forEach((b) => {
        const push = b.dataset.commit === "push";
        b.innerHTML = push ? `${kMenuIcons.push}<span>提交并推送${what}</span>` : `${kUiIcons.check}<span>仅提交${what}</span>`;
        b.disabled = committing || generating || !hasMsg || (!n && !staged);
        b.title = push && !b.disabled ? `${title}，然后推送当前分支（Ctrl+Enter）` : title;
    });
}

function doCommit(push: boolean): void {
    const ta = commitTextarea();
    if (!ta || committing || generating || details?.to !== kWorkingTree) {
        return;
    }
    if (!ta.value.trim()) {
        ta.focus();
        return;
    }
    const files = pickedTargets();
    if (!files.length && !details.files.some((f) => f.staged)) {
        return;
    }
    flushCommitSync();
    committing = true;
    updateCommitButtons();
    post({ type: "commitWithMessage", paths: files.map((f) => f.path), message: ta.value, push });
}

/** ✨：让 AI 按勾选的文件（没勾选时按暂存区，暂存区也空时按全部改动）生成提交信息，结果经 commitMessage 回填 */
function generateCommitMessage(): void {
    if (generating) {
        // 生成中再点：停止
        if (!stoppingAi) {
            stoppingAi = true;
            post({ type: "cancelCommitAi" });
            updateCommitButtons();
        }
        return;
    }
    if (committing || details?.to !== kWorkingTree) {
        return;
    }
    flushCommitSync();
    post({ type: "generateCommitMessage", paths: pickedTargets().map((f) => f.path) });
}

/** 右键「提交…」：勾选这些文件（为空时不改勾选），切到「未提交的改动」并把焦点放进提交信息输入框 */
function focusCommitBox(files: ChangedFile[]): void {
    if (files.length) {
        pickedFiles.clear();
        files.forEach((f) => pickedFiles.add(f.path));
        syncPickedDom();
    }
    const ta = commitTextarea();
    if (selected.length === 1 && selected[0] === kUncommitted && ta?.isConnected) {
        ta.focus();
        return;
    }
    pendingCommitFocus = true;
    if (!(selected.length === 1 && selected[0] === kUncommitted)) {
        showConflictFiles();
    }
}

/** 未提交的改动：标题栏里固定显示的批量操作按钮，作用于勾选的文件，没勾选时置灰 */
type PickAct = "stage" | "unstage" | "stash" | "rollback";

const kPickActs: [PickAct, string, string, string][] = [
    ["stage", "暂存", "把勾选文件的最新改动加入暂存区", kUiIcons.stage],
    ["unstage", "取消暂存", "把勾选的文件移出暂存区，改动保留在工作区", kUiIcons.unstage],
    ["stash", "Stash…", "只把勾选的文件存入 stash", kTreeIcons.stash],
    ["rollback", "回滚…", "丢弃勾选文件的改动，恢复到 HEAD（会先确认）", kUiIcons.rollback],
];

function pickedTargets(): ChangedFile[] {
    return details ? details.files.filter((f) => pickedFiles.has(f.path) && pickable(f)) : [];
}

/** 按钮只占位，置灰状态和提示由 updatePickBar 按当前勾选设置 */
function pickActsHtml(): string {
    return (
        `<span class="pick-acts">` +
        kPickActs.map(([act, text, , icon]) => `<button class="text-btn${act === "rollback" ? " danger" : ""}" data-pick-act="${act}" disabled>${icon}<span>${text}</span></button>`).join("") +
        `</span>`
    );
}

function updatePickBar(): void {
    const files = pickedTargets();
    $("details")
        .querySelectorAll<HTMLButtonElement>("button[data-pick-act]")
        .forEach((b) => {
            const act = b.dataset.pickAct as PickAct;
            // 与右键菜单一致：全部已暂存时「暂存」置灰；暂存区里没有这些文件的任何内容时「取消暂存」置灰
            b.disabled =
                !files.length ||
                (act === "stage" && files.every((f) => f.staged === "full")) ||
                (act === "unstage" && !files.some((f) => f.staged));
            const title = kPickActs.find(([a]) => a === act)![2];
            b.title = files.length ? `${title}（${files.length} 个文件）` : "先勾选文件";
        });
}

type CheckState = "on" | "off" | "mixed";

/** 未提交的改动里的勾选框（文件、目录、标题栏全选共用）；mixed 为部分勾选 */
function checkHtml(state: CheckState, attr: string, title: string): string {
    return `<span class="f-check ${state}" ${attr} role="checkbox" aria-checked="${state === "mixed" ? "mixed" : state === "on"}" title="${esc(title)}"></span>`;
}

function setCheck(el: HTMLElement, state: CheckState): void {
    el.classList.remove("on", "off", "mixed");
    el.classList.add(state);
    el.setAttribute("aria-checked", state === "mixed" ? "mixed" : String(state === "on"));
}

/** 一组文件的勾选状态：全部勾选 / 部分勾选 / 都没勾选 */
function checkState(files: ChangedFile[]): CheckState {
    const n = files.filter((f) => pickedFiles.has(f.path)).length;
    return !n ? "off" : n === files.length ? "on" : "mixed";
}

/** 可勾选的全部文件（标题栏全选的范围） */
function checkableFiles(d: DetailsPayload): ChangedFile[] {
    return d.files.filter(pickable);
}

/** 目录下的改动文件（含折叠起来看不见的）；目录树只由冲突分组以外的文件构成 */
function dirFiles(d: DetailsPayload, dir: string): ChangedFile[] {
    return d.files.filter((f) => !f.conflict && f.path.startsWith(dir + "/"));
}

/** 点击勾选框：文件切换自身；目录、全选在「全部已勾选」时全部取消，否则全部勾选 */
function onCheckClick(e: MouseEvent, check: HTMLElement): void {
    const d = details;
    if (!d) {
        return;
    }
    const file = check.hasAttribute("data-check-all") ? undefined : fileFromEvent(e);
    if (file) {
        if (pickedFiles.has(file.path)) {
            pickedFiles.delete(file.path);
        } else {
            pickedFiles.add(file.path);
        }
        pickAnchor = file.path;
    } else {
        const dir = check.closest<HTMLElement>("[data-dir]")?.dataset.dir;
        const files = dir === undefined ? checkableFiles(d) : dirFiles(d, dir);
        const uncheck = checkState(files) === "on";
        for (const f of files) {
            if (uncheck) {
                pickedFiles.delete(f.path);
            } else {
                pickedFiles.add(f.path);
            }
        }
    }
    syncPickedDom();
}

/** 按 pickedFiles 更新文件 / 目录 / 全选的勾选框和悬停按钮的提示（不重绘整个列表） */
function syncPickedDom(): void {
    const d = details;
    const el = $("details");
    el.querySelectorAll<HTMLElement>(".f-item.file[data-f]").forEach((n) => {
        const f = d?.files[Number(n.dataset.f)];
        const on = !!f && pickedFiles.has(f.path);
        n.classList.toggle("picked", on);
        const check = n.querySelector<HTMLElement>("[data-check]");
        if (check) {
            setCheck(check, on ? "on" : "off");
        }
        if (f) {
            n.querySelectorAll<HTMLElement>("[data-fact]").forEach((a) => (a.title = fileActTitle(a.dataset.fact as FileAct, f)));
        }
    });
    updatePickBar();
    if (d) {
        el.querySelectorAll<HTMLElement>(".f-item.dir[data-dir]").forEach((n) => {
            const check = n.querySelector<HTMLElement>("[data-check]");
            if (check) {
                setCheck(check, checkState(dirFiles(d, n.dataset.dir!)));
            }
        });
        const all = el.querySelector<HTMLElement>("[data-check-all]");
        if (all) {
            setCheck(all, checkState(checkableFiles(d)));
        }
    }
    updateCommitButtons();
}

/** 未提交的改动里文件行悬停时的快捷按钮；第三个按未暂存 / 已暂存显示「暂存」或「取消暂存」 */
type FileAct = "open" | "rollback" | "stage" | "unstage";

const kFileActIcons: Record<FileAct, string> = {
    open: kUiIcons.open,
    rollback: kUiIcons.rollback,
    stage: kUiIcons.stage,
    unstage: kUiIcons.unstage,
};

/** 悬停按钮作用的文件：这一行在多选里时是全部选中的文件，否则只是这一行（与右键菜单一致） */
function fileActTargets(f: ChangedFile): ChangedFile[] {
    if (!details || !pickedFiles.has(f.path)) {
        return [f];
    }
    return details.files.filter((x) => pickedFiles.has(x.path) && pickable(x));
}

function fileActTitle(act: FileAct, f: ChangedFile): string {
    if (act === "open") {
        return f.status === "D" ? "文件已删除，无法打开" : "打开工作区中的文件";
    }
    const n = pickedFiles.has(f.path) ? fileActTargets(f).length : 1;
    const what = n > 1 ? `勾选的 ${n} 个文件` : "此文件";
    switch (act) {
        case "rollback":
            return `回滚${what}…（会先确认）`;
        case "stage":
            return `暂存${what}`;
        default:
            return `取消暂存${what}`;
    }
}

function fileActsHtml(f: ChangedFile): string {
    // 只有最新改动全部已暂存才算「已暂存」；暂存后又改过的按未暂存处理，点 + 把最新改动暂存进去
    const acts: FileAct[] = ["open", "rollback", f.staged === "full" ? "unstage" : "stage"];
    return (
        `<span class="f-acts">` +
        acts
            .map((a) => `<span class="f-act${a === "open" && f.status === "D" ? " disabled" : ""}" data-fact="${a}" title="${esc(fileActTitle(a, f))}">${kFileActIcons[a]}</span>`)
            .join("") +
        `</span>`
    );
}

/** 可以多选和批量操作的文件：未解决的冲突文件有自己的处理方式，不参与 */
function pickable(f: ChangedFile): boolean {
    return !(f.conflict && !f.conflict.resolved);
}

/**
 * 处理「未提交的改动」里文件的 Ctrl / Shift 点击多选（与勾选框是同一份状态）；普通点击只查看差异，不改动勾选。
 * 返回 true 表示已作为多选处理，不再打开差异。
 */
function pickOnClick(e: MouseEvent, file: ChangedFile): boolean {
    if (!pickable(file)) {
        return false;
    }
    if (e.ctrlKey || e.metaKey) {
        if (pickedFiles.has(file.path)) {
            pickedFiles.delete(file.path);
        } else {
            pickedFiles.add(file.path);
        }
        pickAnchor = file.path;
        syncPickedDom();
        return true;
    }
    if (e.shiftKey && pickAnchor && details) {
        // 按界面上的显示顺序（树形 / 平铺）选中起点到当前之间的文件
        const order = [...$("details").querySelectorAll<HTMLElement>(".f-item.file[data-f]")]
            .map((n) => details!.files[Number(n.dataset.f)])
            .filter((f) => f && pickable(f));
        const a = order.findIndex((f) => f.path === pickAnchor);
        const b = order.findIndex((f) => f.path === file.path);
        if (a >= 0 && b >= 0) {
            pickedFiles.clear();
            for (const f of order.slice(Math.min(a, b), Math.max(a, b) + 1)) {
                pickedFiles.add(f.path);
            }
            syncPickedDom();
            return true;
        }
    }
    pickAnchor = file.path;
    return false;
}

function postFilesAction(action: WorkingFilesAction, files: ChangedFile[], dirs?: string[]): void {
    post({ type: "workingFilesAction", action, paths: files.map((f) => f.path), dirs });
}



/** 针对未提交改动里一组文件的菜单项（文件右键、目录右键共用） */
function workingFilesMenu(files: ChangedFile[], what: string, dirs?: string[]): MenuItem[] {
    const untracked = files.filter((f) => f.untracked).length;
    return [
        // 全部已暂存时「暂存」置灰；暂存区里没有这些文件的任何内容时「取消暂存」置灰（暂存后又改过的也能取消）
        { label: `暂存${what}`, run: () => postFilesAction("stage", files), disabled: files.every((f) => f.staged === "full"), icon: kMenuIcons.stage },
        { label: `取消暂存${what}`, run: () => postFilesAction("unstage", files), disabled: !files.some((f) => f.staged), icon: kMenuIcons.unstage },
        { label: `提交${what}…`, run: () => focusCommitBox(files), icon: kMenuIcons.commit },
        { label: `Stash ${what}…`, run: () => postFilesAction("stash", files), icon: kMenuIcons.stash },
        {
            label: untracked && untracked < files.length ? `加入 .gitignore（其中 ${untracked} 个未跟踪文件）` : "加入 .gitignore",
            run: () => postFilesAction("ignore", files, dirs),
            disabled: !untracked,
            icon: kMenuIcons.ignore,
        },
        "-",
        { label: `回滚${what}…`, run: () => postFilesAction("rollback", files), danger: true, icon: kMenuIcons.rollback },
    ];
}

function fileFromEvent(e: MouseEvent): ChangedFile | undefined {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-f]");
    return el && details ? details.files[Number(el.dataset.f)] : undefined;
}

function onDetailsClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const goto = target.closest<HTMLElement>("[data-goto]");
    if (goto) {
        revealCommit(goto.dataset.goto!);
        return;
    }
    const cp = target.closest<HTMLElement>("[data-copy]");
    if (cp) {
        copy(cp.dataset.copy!);
        return;
    }
    const mode = target.closest<HTMLElement>("[data-files-mode]");
    if (mode) {
        const flat = mode.dataset.filesMode === "flat";
        if (e.type === "click" && flat !== ui.flatFiles) {
            ui.flatFiles = flat;
            saveUi();
            renderDetails();
        }
        return;
    }
    if (target.closest("[data-toggle-files]")) {
        if (e.type === "click") {
            showAllFiles = !showAllFiles;
            renderDetails();
        }
        return;
    }
    // 内嵌对比
    const diffMode = target.closest<HTMLElement>("[data-diff-mode]");
    if (diffMode) {
        const mode = diffMode.dataset.diffMode as DiffMode;
        if (e.type === "click" && mode !== ui.diffMode) {
            ui.diffMode = mode;
            saveUi();
            renderDetails();
        }
        return;
    }
    if (target.closest("[data-diff-wrap]")) {
        if (e.type === "click") {
            ui.diffWrap = !ui.diffWrap;
            saveUi();
            renderDetails();
        }
        return;
    }
    if (target.closest("[data-diff-expand-all]")) {
        if (e.type === "click") {
            diffExpandAll = !diffExpandAll;
            renderDetails();
        }
        return;
    }
    const gap = target.closest<HTMLElement>("[data-gap]");
    if (gap) {
        if (e.type === "click") {
            diffExpanded.add(Number(gap.dataset.gap));
            renderDetails();
        }
        return;
    }
    if (target.closest("[data-open-diff]")) {
        if (e.type === "click") {
            openInlineDiffInEditor();
        }
        return;
    }
    const diffLine = target.closest<HTMLElement>("[data-nl]");
    if (diffLine) {
        // 双击某一行：打开工作区文件并定位到该行（行号按这一版计算，文件之后改过的话会有偏差）
        if (e.type === "dblclick") {
            post({ type: "openWorkingFile", path: historyPath(), line: Number(diffLine.dataset.nl) });
        }
        return;
    }
    const cmpMode = target.closest<HTMLElement>("[data-cmp-mode]");
    if (cmpMode) {
        const c = details?.compare;
        const mode = cmpMode.dataset.cmpMode as BranchCompareMode;
        if (c && e.type === "click" && mode !== c.mode) {
            compareBranchFiles(c.ref, c.base, mode);
        }
        return;
    }
    const compareAct = target.closest<HTMLElement>("[data-compare]");
    if (compareAct) {
        const c = details?.compare;
        if (c && e.type === "click") {
            const act = compareAct.dataset.compare;
            if (act === "commits") {
                setBranchFilter([compareCommitRange(c)]);
            } else {
                selected = [];
                requestDetails();
            }
        }
        return;
    }
    const stashAct = target.closest<HTMLElement>("[data-stash-act]");
    if (stashAct) {
        const s = findStash(selectedStash);
        if (s && e.type === "click") {
            post({ type: "stashAction", action: stashAct.dataset.stashAct as StashAction, ref: s.ref, hash: s.hash });
        }
        return;
    }
    // 未提交的改动：文件行悬停按钮（打开 / 回滚 / 提交）
    const fact = target.closest<HTMLElement>("[data-fact]");
    if (fact) {
        const f = fileFromEvent(e);
        if (e.type === "click" && f && details && !fact.classList.contains("disabled")) {
            const act = fact.dataset.fact as FileAct;
            if (act === "open") {
                post({ type: "openWorkingFile", path: f.path });
            } else {
                postFilesAction(act, fileActTargets(f));
            }
        }
        return;
    }
    // 提交信息输入框：✨ 生成、按钮提交，点输入框本身不做别的
    const aiBtn = target.closest<HTMLButtonElement>("button[data-commit-ai]");
    if (aiBtn) {
        if (e.type === "click" && !aiBtn.disabled) {
            generateCommitMessage();
        }
        return;
    }
    const commitBtn = target.closest<HTMLButtonElement>("button[data-commit]");
    if (commitBtn) {
        if (e.type === "click" && !commitBtn.disabled) {
            doCommit(commitBtn.dataset.commit === "push");
        }
        return;
    }
    if (target.closest(".commit-box")) {
        return;
    }
    // 未提交的改动：标题栏的批量操作按钮
    const pickAct = target.closest<HTMLButtonElement>("button[data-pick-act]");
    if (pickAct) {
        const files = pickedTargets();
        if (e.type === "click" && !pickAct.disabled && files.length) {
            postFilesAction(pickAct.dataset.pickAct as PickAct, files);
        }
        return;
    }
    // 未提交的改动：勾选框（文件 / 目录 / 标题栏全选），放在目录折叠之前，点目录的勾选框不折叠目录
    const check = target.closest<HTMLElement>("[data-check], [data-check-all]");
    if (check) {
        if (e.type === "click" && details?.to === kWorkingTree) {
            onCheckClick(e, check);
        }
        return;
    }
    const dir = target.closest<HTMLElement>("[data-dir]");
    if (dir && e.type === "click") {
        const p = dir.dataset.dir!;
        if (collapsedDirs.has(p)) {
            collapsedDirs.delete(p);
        } else {
            collapsedDirs.add(p);
        }
        renderDetails();
        return;
    }
    // 冲突分组：整组 / 单个文件用某一边、打开三栏合并
    const all = target.closest<HTMLElement>("[data-cact-all]");
    if (all) {
        if (e.type === "click" && details) {
            const paths = details.files.filter((f) => f.conflict && !f.conflict.resolved).map((f) => f.path);
            post({ type: "resolveConflicts", paths, side: all.dataset.cactAll as ConflictSide });
        }
        return;
    }
    const cact = target.closest<HTMLElement>("[data-cact]");
    const file = fileFromEvent(e);
    if (cact) {
        if (e.type === "click" && file) {
            const act = cact.dataset.cact!;
            if (act === "merge") {
                post({ type: "openConflict", path: file.path });
            } else {
                post({ type: "resolveConflicts", paths: [file.path], side: act as ConflictSide });
            }
        }
        return;
    }
    if (file && details && e.type === "click") {
        if (details.to === kWorkingTree && pickOnClick(e, file)) {
            return;
        }
        $("details").querySelectorAll(".f-item.focused").forEach((n) => n.classList.remove("focused"));
        target.closest(".f-item")?.classList.add("focused");
        focusedFile = fileKey(details, file);
        if (file.conflict && !file.conflict.resolved) {
            post({ type: "openConflict", path: file.path });
        } else {
            post({ type: "openDiff", from: details.from, to: details.to, file });
        }
    }
}

function onDetailsContext(e: MouseEvent): void {
    // ✨ 右键：选择用哪个 AI 生成提交信息
    if ((e.target as HTMLElement).closest("[data-commit-ai]")) {
        e.preventDefault();
        post({ type: "pickCommitAi" });
        return;
    }
    // 未提交的改动：右键目录，对目录下的全部改动文件操作
    const dirEl = (e.target as HTMLElement).closest<HTMLElement>("[data-dir]");
    if (dirEl && details?.to === kWorkingTree) {
        e.preventDefault();
        const dir = dirEl.dataset.dir!;
        const files = dirFiles(details, dir);
        if (files.length) {
            showMenu(e.clientX, e.clientY, [...workingFilesMenu(files, `此目录下的 ${files.length} 个文件`, [dir]), "-", { label: "复制相对路径", run: () => copy(dir), icon: kMenuIcons.copy }]);
        }
        return;
    }
    const file = fileFromEvent(e);
    if (!file || !details) {
        return;
    }
    e.preventDefault();
    const d = details;
    // 未提交的改动：右键已勾选的文件时对全部勾选项操作，否则只对这一个文件操作（不改动勾选，与悬停按钮一致）
    let working: MenuItem[] = [];
    if (d.to === kWorkingTree && pickable(file)) {
        const files = fileActTargets(file);
        working = [...workingFilesMenu(files, files.length > 1 ? `勾选的 ${files.length} 个文件` : "此文件"), "-"];
    }
    if (file.conflict && !file.conflict.resolved) {
        const sides = kConflictSides[refs?.operation?.kind ?? "merge"];
        const mergeable = file.conflict.kind === "bothModified" || file.conflict.kind === "bothAdded";
        showMenu(e.clientX, e.clientY, [
            { label: mergeable ? "合并…（三栏）" : "解决冲突…", run: () => post({ type: "openConflict", path: file.path }), icon: kMenuIcons.merge },
            { label: `用${sides.mine}的版本`, run: () => post({ type: "resolveConflicts", paths: [file.path], side: "mine" }), icon: kMenuIcons.checkout },
            { label: `用${sides.theirs}的版本`, run: () => post({ type: "resolveConflicts", paths: [file.path], side: "theirs" }), icon: kMenuIcons.pull },
            { label: "标记为已解决（已手动改好）", run: () => post({ type: "markResolved", path: file.path }), icon: kMenuIcons.commit },
            "-",
            { label: "打开工作区中的文件", run: () => post({ type: "openWorkingFile", path: file.path }), icon: kMenuIcons.open },
            { label: "复制相对路径", run: () => copy(file.path), icon: kMenuIcons.copy },
        ]);
        return;
    }
    showMenu(e.clientX, e.clientY, [
        ...working,
        { label: "显示差异", run: () => post({ type: "openDiff", from: d.from, to: d.to, file }), icon: kMenuIcons.diff },
        { label: "打开工作区中的文件", run: () => post({ type: "openWorkingFile", path: workingPathOf(file, d) }), disabled: file.status === "D", icon: kMenuIcons.open },
        {
            label: "与本地版本比较",
            run: () => post({ type: "compareWithWorking", ref: file.rightRef ?? d.to, path: file.path, workingPath: workingPathOf(file, d) }),
            disabled: file.status === "D" || d.to === kWorkingTree,
            icon: kMenuIcons.compare,
        },
        {
            label: "本地文件与分支比较…",
            run: () => post({ type: "compareWithBranch", path: workingPathOf(file, d) }),
            disabled: file.status === "D",
            icon: kMenuIcons.compare,
        },
        "-",
        { label: "只看此文件的历史", run: () => setPathFilter(file.path, true), icon: kMenuIcons.history },
        { label: "复制相对路径", run: () => copy(file.path), icon: kMenuIcons.copy },
    ]);
}

// ------------------------------------------------------------------ 消息

window.addEventListener("message", (event: MessageEvent<ExtensionMessage>) => {
    const m = event.data;
    switch (m.type) {
        case "state": {
            const changed = m.current !== current;
            repos = m.repos;
            current = m.current;
            pinned = m.pinned;
            renderToolbar();
            if (changed) {
                // 换成这个仓库自己的那份勾选
                pickedFiles = (current && pickedByRepo.get(current)) || new Set<string>();
                if (current) {
                    pickedByRepo.set(current, pickedFiles);
                }
                pickAnchor = undefined;
                refs = undefined;
                hideBranchPop();
                filter = emptyFilter();
                syncFilterInputs();
                ($("branch-search") as HTMLInputElement).value = "";
                commits = [];
                rows = [];
                indexOf = new Map();
                hasMore = false;
                loading = !!current;
                hasWorkingRow = false;
                pendingLocateHead = false;
                knownAuthors.clear();
                $("authors").innerHTML = "";
                selected = [];
                selectedStash = undefined;
                details = undefined;
                labels = new Map();
                $("log-scroll").scrollTop = 0;
                renderBranches();
                renderRows();
                renderDetails();
            }
            return;
        }
        case "refs":
            if (m.root !== current) {
                return;
            }
            refs = m.refs;
            // 被过滤的分支已不存在时去掉
            if (filter.branches.length) {
                const names = new Set([
                    ...refs.local.map((b) => b.name),
                    ...refs.remote.map((b) => b.name),
                    ...refs.tags.map((t) => t.name),
                    "HEAD",
                ]);
                const kept = filter.branches.filter((b) => b.includes("..") || names.has(b));
                if (kept.length !== filter.branches.length) {
                    filter.branches = kept;
                    renderBranchChip();
                }
            }
            // 正在看待推送 / 待拉取，Push / Pull 后数量变成 0：切到该分支的全部提交，不停在空列表上
            const doneTrack = trackFilterInfo();
            if (doneTrack && doneTrack.count === 0) {
                filter.branches = [doneTrack.branch];
            }
            const cmp = parseBranchCompareKey(selected[0] ?? "");
            const refExists = (n: string) => n === "HEAD" || refs!.local.some((b) => b.name === n) || refs!.remote.some((b) => b.name === n);
            if ((selectedStash && !findStash(selectedStash)) || (cmp && !(refExists(cmp.ref) && refExists(cmp.base)))) {
                // 选中的 stash 已被恢复或删除 / 比较的分支已被删除
                selectedStash = undefined;
                selected = [];
                details = undefined;
                renderDetails();
            } else if (selected[0] === kUncommitted || cmp) {
                // 改动列表 / 分支位置可能变了，重新加载
                requestDetails();
            }
            rebuildLabels();
            // 待推送 / 待拉取的数量随 refs 变化（如 Push 之后）
            renderBranchChip();
            renderBranches();
            if (isBranchPopOpen()) {
                buildBranchRows();
                branchActive = Math.min(Math.max(branchActive, firstBranchRow()), branchRows.length - 1);
                renderBranchPop();
            }
            renderBanner();
            renderToolbar();
            reloadLog(doneTrack?.count === 0);
            return;
        case "log":
            onLog(m);
            return;
        case "showConflicts":
            showConflictFiles();
            return;
        case "commitMessage": {
            // 本地还有没同步出去的输入时以本地为准
            if (m.root === commitBoxRoot && commitSyncTimer !== undefined) {
                return;
            }
            commitDrafts.set(m.root, m.value);
            const ta = commitTextarea();
            if (ta && m.root === commitBoxRoot && ta.value !== m.value) {
                ta.value = m.value;
                updateCommitButtons();
            }
            return;
        }
        case "commitAi":
            commitAiName = m.label;
            updateCommitButtons();
            return;
        case "commitGenerating":
            generating = m.busy;
            stoppingAi = false;
            updateCommitButtons();
            if (!m.busy && m.root === commitBoxRoot) {
                commitTextarea()?.focus();
            }
            return;
        case "commitDone": {
            committing = false;
            if (m.ok) {
                commitDrafts.set(m.root, "");
                const ta = commitTextarea();
                if (ta && m.root === commitBoxRoot) {
                    clearTimeout(commitSyncTimer);
                    commitSyncTimer = undefined;
                    ta.value = "";
                }
            }
            updateCommitButtons();
            return;
        }
        case "details":
            if (m.root === current && m.payload.hashes.join() === selected.join()) {
                details = m.payload;
                if (details.to === kWorkingTree) {
                    const exists = new Set(details.files.map((f) => f.path));
                    for (const p of [...pickedFiles]) {
                        if (!exists.has(p)) {
                            pickedFiles.delete(p);
                        }
                    }
                }
                renderDetails();
                if (pendingEditorDiff && selected.length === 1 && selected[0] === pendingEditorDiff) {
                    pendingEditorDiff = undefined;
                    openInlineDiffInEditor();
                }
            }
            return;
        case "highlightReset":
            // 换了颜色主题：已缓存的差异带的是旧配色，全部丢掉，当前显示的重新取
            diffCache.clear();
            diffError = undefined;
            diffPending = undefined;
            hlStylesApplied = 0;
            renderDetails();
            return;
        case "fileDiff": {
            if (m.root !== current) {
                return;
            }
            if (diffPending === m.key) {
                diffPending = undefined;
            }
            if (m.diff.hlStyles) {
                applyHighlightStyles(m.diff.hlStyles);
            }
            if (m.diff.error) {
                diffError = { key: m.key, diff: m.diff };
            } else {
                diffCache.set(m.key, m.diff);
                // 只留最近的一些，避免长时间浏览后占用过多内存
                if (diffCache.size > 50) {
                    diffCache.delete(diffCache.keys().next().value!);
                }
            }
            const f = inlineDiffFile();
            if (f && details && diffKeyOf(details, f) === m.key) {
                renderDetails();
            }
            return;
        }
        case "containedIn":
            if (m.root === current) {
                containedIn = { hash: m.hash, branches: m.branches };
                renderDetails();
            }
            return;
        case "showHistory":
            if (m.root !== current) {
                return;
            }
            filter = emptyFilter();
            filter.path = m.path;
            filter.follow = m.follow && !!m.path;
            syncFilterInputs();
            selected = [];
            selectedStash = undefined;
            renderBranches();
            details = undefined;
            renderDetails();
            autoSelectFirst = !!m.path;
            reloadLog(true);
            return;
        case "filterBranches":
            setBranchFilter(m.branches);
            return;
        case "pathOptions":
            onPathOptions(m);
            return;
        case "pathTree":
            if (m.root === current) {
                mergePathTree(m.tree);
                if (isPathPopOpen() && pathMode === "browse") {
                    refreshPathRows();
                }
            }
            return;
        case "pathResults":
            if (m.root === current && m.requestId === pathRequestId && pathHasFocus() && ($("f-path") as HTMLInputElement).value.trim()) {
                pathMode = "search";
                pathResults = m.items;
                buildPathRows();
                pathActive = firstPathRow();
                showPathPop();
            }
            return;
        case "compareBranches":
            compareBranchFiles(m.ref, m.base, m.mode);
            return;
        case "error":
            loading = false;
            $("progress").classList.remove("on");
            toast(m.message);
            renderRows();
            return;
        case "busy":
            $("progress").classList.toggle("on", m.busy);
            return;
    }
});

buildShell();
renderToolbar();
renderBranchChip();
renderBranches();
renderDetails();
post({ type: "ready" });
