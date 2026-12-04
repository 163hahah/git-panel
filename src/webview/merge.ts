import type { MergeChunk, MergeFromWebview, MergeInit, MergeToWebview } from "../shared/mergeProtocol.js";
import type { ConflictSide } from "../shared/protocol.js";
import { inlinePair, textHtml } from "./diffView.js";

/**
 * 合并窗口（仿 WebStorm 的 Merge Revisions）：左「你的改动」/ 中「结果」/ 右「传入的改动」三栏按改动块对齐。
 * 每个改动块在栏与栏之间有 » / « 接受、✕ 忽略（SVG 图标）；冲突块接受一边后另一边变成「追加」。
 * 不冲突的改动打开时自动应用，只剩冲突等处理。结果栏里的改动块可以双击直接编辑。
 */

declare function acquireVsCodeApi(): {
    postMessage(message: unknown): void;
    getState(): unknown;
    setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const post = (m: MergeFromWebview) => vscode.postMessage(m);

interface UiState {
    /** 折叠大段未改动的内容 */
    fold: boolean;
    /** 长行自动换行 */
    wrap: boolean;
}
const ui: UiState = { fold: true, wrap: false, ...((vscode.getState() as Partial<UiState> | undefined) ?? {}) };
const saveUi = () => vscode.setState(ui);

/** 改动块里某一边的处理状态；na 表示这一边没改（不需要处理） */
type SideState = "na" | "pending" | "applied" | "ignored";

interface ChunkState {
    mine: SideState;
    theirs: SideState;
    /** 已接受的边，按接受的先后；结果 = 这些边的内容依次拼接，为空时是 base 的内容 */
    order: ConflictSide[];
    /** 手动编辑过的结果 */
    manual?: string[];
}

/** 三栏：0 左（你的改动）/ 1 结果 / 2 右（传入） */
type Col = 0 | 1 | 2;

/** 折叠时未改动段前后保留的行数 */
const kContext = 4;
/** 被折叠的行少于这么多时不折叠 */
const kMinFold = 4;
const kUndoLimit = 200;

let data: MergeInit | undefined;
let states: ChunkState[] = [];
let undoStack: string[] = [];
let redoStack: string[] = [];
/** 正在编辑的改动块 */
let editing: number | undefined;
/** 编辑结果时一级缩进的写法（Tab 或若干空格），打开文件时按文件内容识别 */
let indentUnit = "    ";
/** 上 / 下一处定位到的改动块 */
let focused = -1;
let busy = false;
/** 已展开的折叠段（以段首在 base 里的行下标标识） */
const expanded = new Set<number>();
/** 三栏各自的横向滚动偏移（不换行时） */
const sx: [number, number, number] = [0, 0, 0];
/** 三个版本每行的显示宽度（字符数，Tab 按 4 对齐、中文等宽字符算 2） */
let maxCols: Record<"base" | ConflictSide, number> = { base: 0, mine: 0, theirs: 0 };

const app = document.getElementById("app")!;

// ------------------------------------------------------------------ 工具

function esc(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const kWide = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/;

function visualWidth(s: string): number {
    let w = 0;
    for (const ch of s) {
        if (ch === "\t") {
            w += 4 - (w % 4);
        } else {
            w += kWide.test(ch) || ch.codePointAt(0)! > 0xffff ? 2 : 1;
        }
    }
    return w;
}

const kIcons = {
    branch: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.6-3.2 2.4-6.2 3.9"/></svg>`,
    commit: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="2.6"/><path d="M1 8h4.4M10.6 8H15"/></svg>`,
};

/** 标题里的 $(git-branch) / $(git-commit) 换成图标 */
function labelHtml(s: string | undefined): string {
    return esc(s ?? "")
        .replace(/\$\(git-branch\)\s*/g, kIcons.branch)
        .replace(/\$\(git-commit\)\s*/g, kIcons.commit)
        .replace(/\$\([a-z-]+\)\s*/g, "");
}

// ------------------------------------------------------------------ 改动块的状态

/** 什么都没处理：改了的边都待处理 */
function pristine(c: MergeChunk): ChunkState {
    return {
        mine: c.kind === "theirs" ? "na" : "pending",
        theirs: c.kind === "mine" ? "na" : "pending",
        order: [],
    };
}

/** 打开时的状态：不冲突的改动自动应用 */
function initial(c: MergeChunk): ChunkState {
    if (c.kind === "conflict") {
        return pristine(c);
    }
    if (c.kind === "both") {
        return { mine: "applied", theirs: "applied", order: ["mine"] };
    }
    const s = pristine(c);
    s[c.kind] = "applied";
    s.order = [c.kind];
    return s;
}

function range(r: [number, number]): number[] {
    const out: number[] = [];
    for (let k = r[0]; k < r[1]; k++) {
        out.push(k);
    }
    return out;
}

interface ResultLine {
    s: string;
    /** 这一行来自哪个版本（取对应的语法高亮）；手动编辑的不着色 */
    from: "base" | ConflictSide | "manual";
    at: number;
}

function chunkResult(i: number): ResultLine[] {
    const d = data!;
    const c = d.chunks[i];
    const st = states[i];
    if (st.manual) {
        return st.manual.map((s) => ({ s, from: "manual", at: -1 }));
    }
    if (!st.order.length) {
        return range(c.base).map((k) => ({ s: d.base[k], from: "base", at: k }));
    }
    return st.order.flatMap((side) => range(c[side]).map((k): ResultLine => ({ s: d[side][k], from: side, at: k })));
}

function isResolved(i: number): boolean {
    const c = data!.chunks[i];
    const st = states[i];
    if (st.manual) {
        return true;
    }
    if (c.kind === "conflict") {
        return st.order.length > 0 || (st.mine === "ignored" && st.theirs === "ignored");
    }
    return st.mine !== "pending" && st.theirs !== "pending";
}

/** 还没处理的改动块数（冲突 + 被撤回的不冲突改动）；大于 0 时不允许应用 */
function unresolvedCount(): number {
    return data ? data.chunks.filter((c, i) => !isResolved(i)).length : 0;
}

/** 某一边在这个改动块里的颜色类别 */
function sideKind(c: MergeChunk, side: ConflictSide): "same" | "conflict" | "inserted" | "deleted" | "modified" {
    if ((side === "mine" && c.kind === "theirs") || (side === "theirs" && c.kind === "mine")) {
        return "same";
    }
    if (c.kind === "conflict") {
        return "conflict";
    }
    const r = c[side];
    if (r[0] === r[1]) {
        return "deleted";
    }
    return c.base[0] === c.base[1] ? "inserted" : "modified";
}

function resultTag(i: number): string {
    const d = data!;
    const c = d.chunks[i];
    const st = states[i];
    if (st.manual) {
        return "手动修改";
    }
    if (!isResolved(i)) {
        return c.kind === "conflict" ? "冲突，待处理" : "未处理";
    }
    if (!st.order.length) {
        return "保留原内容";
    }
    if (c.kind === "both") {
        return "两边改得一样";
    }
    return "用" + st.order.map((s) => d.labels[s].title).join(" + ");
}

function snapshot(): void {
    undoStack.push(JSON.stringify(states));
    if (undoStack.length > kUndoLimit) {
        undoStack.shift();
    }
    redoStack = [];
}

function applySide(i: number, side: ConflictSide): void {
    const c = data!.chunks[i];
    snapshot();
    const st = states[i];
    if (c.kind === "both") {
        states[i] = { mine: "applied", theirs: "applied", order: ["mine"] };
    } else {
        if (st.manual) {
            // 手动改过再点接受：以这一边为准重新开始
            st.manual = undefined;
            st.order = [];
        }
        st[side] = "applied";
        if (!st.order.includes(side)) {
            st.order.push(side);
        }
    }
    render();
}

function ignoreSide(i: number, side: ConflictSide): void {
    const c = data!.chunks[i];
    snapshot();
    if (c.kind === "both") {
        states[i] = { mine: "ignored", theirs: "ignored", order: [] };
    } else {
        const st = states[i];
        st[side] = "ignored";
        st.order = st.order.filter((s) => s !== side);
    }
    render();
}

function resetChunk(i: number): void {
    snapshot();
    states[i] = pristine(data!.chunks[i]);
    render();
}

function undo(): void {
    const prev = undoStack.pop();
    if (prev) {
        redoStack.push(JSON.stringify(states));
        states = JSON.parse(prev);
        editing = undefined;
        render();
    }
}

function redo(): void {
    const next = redoStack.pop();
    if (next) {
        undoStack.push(JSON.stringify(states));
        states = JSON.parse(next);
        editing = undefined;
        render();
    }
}

/** 整个文件的结果：未改动的部分取 base（三个版本相同），改动块取各自的结果 */
function resultAll(): string[] {
    const d = data!;
    const out: string[] = [];
    let b = 0;
    d.chunks.forEach((c, i) => {
        out.push(...d.base.slice(b, c.base[0]));
        out.push(...chunkResult(i).map((l) => l.s));
        b = c.base[1];
    });
    out.push(...d.base.slice(b));
    return out;
}

// ------------------------------------------------------------------ 编辑结果

function startEdit(i: number): void {
    editing = i;
    render();
    const ta = document.querySelector<HTMLTextAreaElement>("textarea.edit");
    if (ta) {
        autoGrow(ta);
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
    }
}

/**
 * 文件的缩进单位：Tab 缩进的行多就用 Tab；否则取相邻行缩进增量里最常见的 2 / 4 / 8 个空格，默认 4 个空格。
 * 三个版本一起统计。
 */
function detectIndent(d: MergeInit): string {
    let tabs = 0;
    let spaced = 0;
    const steps = new Map<number, number>();
    for (const lines of [d.base, d.mine, d.theirs]) {
        let prev = 0;
        for (const l of lines) {
            if (!l.trim()) {
                continue;
            }
            if (l[0] === "\t") {
                tabs++;
                continue;
            }
            const n = l.length - l.trimStart().length;
            if (n > 0) {
                spaced++;
            }
            const step = n - prev;
            if (step === 2 || step === 4 || step === 8) {
                steps.set(step, (steps.get(step) ?? 0) + 1);
            }
            prev = n;
        }
    }
    if (tabs > spaced) {
        return "\t";
    }
    let best = 4;
    let bestCount = 0;
    for (const [step, count] of steps) {
        if (count > bestCount) {
            best = step;
            bestCount = count;
        }
    }
    return " ".repeat(best);
}

/** 编辑框高度跟着内容走，不在框里纵向滚动（加上横向滚动条占的高度） */
function autoGrow(ta: HTMLTextAreaElement): void {
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight + (ta.offsetHeight - ta.clientHeight)}px`;
}

/**
 * 用 insertText 改文本：浏览器会把它记进编辑框自己的撤销栈，Ctrl+Z 能撤销
 * （execCommand 已标记废弃，但 VS Code 的 webview（Chromium）里可用，也是保留原生撤销的唯一办法）
 */
function insertText(ta: HTMLTextAreaElement, text: string): void {
    if (!document.execCommand("insertText", false, text)) {
        ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, "end");
        ta.dispatchEvent(new Event("input"));
    }
}

/** 编辑框里的按键：回车自动缩进、Tab / Shift+Tab 缩进、退格按缩进宽度删除。处理了返回 true */
function handleEditorKey(ta: HTMLTextAreaElement, e: KeyboardEvent): boolean {
    // 输入法组字中（如中文输入按回车上屏）不拦截
    if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) {
        return false;
    }
    const v = ta.value;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const lineStart = v.lastIndexOf("\n", start - 1) + 1;
    const unit = indentUnit;

    if (e.key === "Enter" && !e.shiftKey) {
        const before = v.slice(lineStart, start);
        const indent = /^[ \t]*/.exec(before)![0];
        const opener = /[{([:]\s*$/.test(before);
        const closer = /^\s*[}\])]/.test(v.slice(end, v.indexOf("\n", end) === -1 ? v.length : v.indexOf("\n", end)));
        if (opener && closer) {
            // 光标在一对括号中间：括号拆成三行，光标落在中间那行
            insertText(ta, `\n${indent}${unit}\n${indent}`);
            const caret = start + 1 + indent.length + unit.length;
            ta.setSelectionRange(caret, caret);
        } else {
            insertText(ta, `\n${indent}${opener ? unit : ""}`);
        }
        return true;
    }

    if (e.key === "Tab") {
        const multiLine = v.slice(start, end).includes("\n");
        if (!multiLine && !e.shiftKey) {
            insertText(ta, unit);
            return true;
        }
        // 多行整块缩进 / 取消缩进；单行 Shift+Tab 取消当前行缩进
        const blockEnd = (() => {
            // 选区正好停在下一行行首时，不算那一行
            const last = end > start && v[end - 1] === "\n" ? end - 1 : end;
            const nl = v.indexOf("\n", last);
            return nl === -1 ? v.length : nl;
        })();
        const lines = v.slice(lineStart, blockEnd).split("\n");
        const outdent = (l: string) => {
            if (l.startsWith("\t")) {
                return l.slice(1);
            }
            const n = Math.min(l.length - l.trimStart().length, unit === "\t" ? 4 : unit.length);
            return l.slice(n);
        };
        const changed = lines.map((l) => (e.shiftKey ? outdent(l) : l.trim() ? unit + l : l));
        const text = changed.join("\n");
        if (text === lines.join("\n")) {
            return true;
        }
        ta.setSelectionRange(lineStart, blockEnd);
        insertText(ta, text);
        if (multiLine) {
            ta.setSelectionRange(lineStart, lineStart + text.length);
        } else {
            // 单行：光标跟着行首的位移走
            const caret = Math.max(lineStart, start - (lines[0].length - changed[0].length));
            ta.setSelectionRange(caret, caret);
        }
        return true;
    }

    if (e.key === "Backspace" && start === end && start > lineStart && unit !== "\t") {
        const before = v.slice(lineStart, start);
        if (/^ +$/.test(before)) {
            // 光标前全是空格：删回上一个缩进位
            const n = before.length % unit.length || unit.length;
            ta.setSelectionRange(start - n, start);
            if (!document.execCommand("delete")) {
                ta.setRangeText("", start - n, start, "end");
                ta.dispatchEvent(new Event("input"));
            }
            return true;
        }
    }
    return false;
}

function commitEdit(): void {
    if (editing === undefined) {
        return;
    }
    const i = editing;
    editing = undefined;
    const ta = document.querySelector<HTMLTextAreaElement>("textarea.edit");
    if (ta) {
        const lines = ta.value === "" ? [] : ta.value.split(/\r?\n/);
        const current = chunkResult(i).map((l) => l.s);
        if (lines.length !== current.length || lines.some((l, k) => l !== current[k])) {
            snapshot();
            states[i].manual = lines;
        }
    }
    render();
}

function cancelEdit(): void {
    if (editing !== undefined) {
        editing = undefined;
        render();
    }
}

// ------------------------------------------------------------------ 渲染

function lineHtml(no: number, s: string, tokens: number[] | undefined, mark?: [number, number]): string {
    return `<div class="l"><span class="no">${no}</span><span class="tx"><span class="dt">${textHtml(s, tokens, mark)}</span></span></div>`;
}

/** 三个版本相同的一段：base 的 [b0, b0+len)，对应左栏从 m0、右栏从 t0、结果从 r0 起 */
function equalRows(out: string[], b0: number, m0: number, t0: number, r0: number, len: number, atStart: boolean, atEnd: boolean): void {
    if (len <= 0) {
        return;
    }
    const d = data!;
    const rows = (from: number, to: number) => {
        if (to <= from) {
            return;
        }
        const cell = (col: Col, src: "base" | ConflictSide, start: number, noStart: number) => {
            let h = "";
            for (let k = from; k < to; k++) {
                h += lineHtml(noStart + k + 1, d[src][start + k], d.hl?.[src][start + k]);
            }
            return `<div class="cell c${col}" data-col="${col}">${h}</div>`;
        };
        out.push(cell(0, "mine", m0, m0) + `<div class="gut"></div>` + cell(1, "base", b0, r0) + `<div class="gut"></div>` + cell(2, "theirs", t0, t0));
    };
    if (ui.fold && !expanded.has(b0)) {
        const head = atStart ? 0 : kContext;
        const tail = atEnd ? 0 : kContext;
        if (len - head - tail >= kMinFold) {
            rows(0, head);
            out.push(`<div class="fold" data-fold="${b0}" title="点击展开">⋯ 展开 ${len - head - tail} 行未改动的内容</div>`);
            rows(len - tail, len);
            return;
        }
    }
    rows(0, len);
}

/** 栏间与工具栏图标：16×16 线条 SVG，颜色跟随 currentColor */
const kSvg = (body: string, strokeWidth = 1.6) =>
    `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const kIgnoreIcon = kSvg(`<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>`, 1.8);
const kMergeIcons = {
    prev: kSvg(`<path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7"/>`, 1.4),
    next: kSvg(`<path d="M8 3.5v9M4.5 9 8 12.5 11.5 9"/>`, 1.4),
    undo: kSvg(`<path d="M4 6h6a3.5 3.5 0 0 1 0 7H6"/><path d="M6.3 3.7 4 6l2.3 2.3"/>`, 1.4),
    redo: kSvg(`<path d="M12 6H6a3.5 3.5 0 0 0 0 7h4"/><path d="M9.7 3.7 12 6 9.7 8.3"/>`, 1.4),
    reset: kSvg(`<path d="M3 7.5a5 5 0 1 1 1.4 4.1"/><path d="M3 3.8v3.7h3.7"/>`, 1.4),
    edit: kSvg(`<path d="M10.8 2.8 13.2 5.2 6 12.4l-3.2.8.8-3.2z"/>`, 1.4),
    check: kSvg(`<path d="M3.5 8.5 6.5 11.5 12.5 4.8"/>`, 1.6),
    ignore: kSvg(`<path d="M4.5 8h7"/>`, 1.6),
};

/** 接受按钮：左边指向右（»）、右边指向左（«）；追加时单箭头 + 加号 */
function gutterIcon(side: ConflictSide, append: boolean): string {
    const right = side === "mine";
    if (append) {
        return right
            ? kSvg(`<path d="M2 5.5h4M4 3.5v4M8.5 4l4 4-4 4"/>`, 1.8)
            : kSvg(`<path d="M10 5.5h4M12 3.5v4M7.5 4l-4 4 4 4"/>`, 1.8);
    }
    return right ? kSvg(`<path d="M3 4l4 4-4 4M8.5 4l4 4-4 4"/>`, 1.8) : kSvg(`<path d="M13 4l-4 4 4 4M7.5 4l-4 4 4 4"/>`, 1.8);
}

/** 一个改动块：左栏、左间隔（✕ »）、结果、右间隔（« ✕）、右栏。返回结果栏的行数 */
function chunkRow(out: string[], i: number, r0: number): number {
    const d = data!;
    const c = d.chunks[i];
    const st = states[i];
    const resolved = isResolved(i);

    const sideCell = (side: ConflictSide, col: Col) => {
        const kind = sideKind(c, side);
        const r = c[side];
        let h = "";
        for (let k = r[0]; k < r[1]; k++) {
            // 行内标出与 base 对应行不同的部分
            const bk = c.base[0] + (k - r[0]);
            const mark = (kind === "modified" || kind === "conflict") && bk < c.base[1] ? inlinePair(d.base[bk], d[side][k])?.[1] : undefined;
            h += lineHtml(k + 1, d[side][k], d.hl?.[side][k], mark);
        }
        const state = st[side];
        const cls = [
            "cell",
            `c${col}`,
            "chunk",
            `k-${kind}`,
            r[0] === r[1] ? "empty" : "",
            state === "applied" || state === "ignored" || resolved ? "done" : "",
            state === "ignored" ? "ignored" : "",
        ];
        return `<div class="${cls.filter(Boolean).join(" ")}" data-col="${col}" data-chunk="${i}">${h}</div>`;
    };

    const gutter = (side: ConflictSide) => {
        const kind = sideKind(c, side);
        const state = st[side];
        const where = side === "mine" ? "左边" : "右边";
        let h = "";
        if (state === "pending") {
            const append = c.kind === "conflict" && st.order.length > 0 && !st.manual;
            const title = append
                ? `把${where}的这段追加到结果里（接在已选内容后面）`
                : c.kind === "conflict"
                  ? `用${where}的这段作为结果`
                  : `应用${where}的这处改动`;
            const apply = `<button class="ga apply${append ? " append" : ""}" data-act="apply" data-side="${side}" data-chunk="${i}" title="${title}">${gutterIcon(side, append)}</button>`;
            const ignore = `<button class="ga ignore" data-act="ignore" data-side="${side}" data-chunk="${i}" title="忽略${where}的这处改动">${kIgnoreIcon}</button>`;
            // 接受按钮紧挨结果栏：左缝隙「✕ »」，右缝隙「« ✕」
            h = side === "mine" ? ignore + apply : apply + ignore;
        } else if (state === "applied") {
            h = `<span class="gs" title="已应用${where}的改动">${kMergeIcons.check}</span>`;
        } else if (state === "ignored") {
            h = `<span class="gs" title="已忽略${where}的改动">${kMergeIcons.ignore}</span>`;
        }
        const cls = ["gut", "chunk", kind === "same" ? "" : `k-${kind}`, state !== "pending" || resolved ? "done" : ""];
        return `<div class="${cls.filter(Boolean).join(" ")}" data-chunk="${i}">${h}</div>`;
    };

    const res = chunkResult(i);
    let body = "";
    if (editing === i) {
        body =
            `<textarea class="edit" data-chunk="${i}" spellcheck="false" rows="${Math.max(res.length, 1) + 1}">${esc(res.map((l) => l.s).join("\n"))}</textarea>` +
            `<div class="edit-hint">Ctrl+Enter 确认 · Esc 取消 · Tab / Shift+Tab 缩进 · 缩进：${indentUnit === "\t" ? "Tab" : `${indentUnit.length} 个空格`}</div>`;
    } else {
        res.forEach((l, k) => {
            const tokens = l.from === "manual" ? undefined : d.hl?.[l.from][l.at];
            body += lineHtml(r0 + k + 1, l.s, tokens);
        });
    }
    const tag =
        editing === i
            ? ""
            : `<span class="rtag">${esc(resultTag(i))}` +
              `<a data-act="edit" data-chunk="${i}" title="编辑这一块（也可以双击）">${kMergeIcons.edit}</a>` +
              `<a data-act="reset" data-chunk="${i}" title="重置这一块，回到未处理">${kMergeIcons.reset}</a></span>`;
    const cls = [
        "cell",
        "c1",
        "chunk",
        "res",
        resolved ? "resolved" : c.kind === "conflict" ? "k-conflict" : "k-modified",
        res.length || editing === i ? "" : "empty",
        focused === i ? "focus" : "",
    ];
    out.push(
        sideCell("mine", 0) +
            gutter("mine") +
            `<div class="${cls.filter(Boolean).join(" ")}" id="chunk-${i}" data-col="1" data-chunk="${i}">${tag}${body}</div>` +
            gutter("theirs") +
            sideCell("theirs", 2)
    );
    return res.length;
}

function statusHtml(): string {
    const d = data!;
    const conflicts = d.chunks.map((c, i) => i).filter((i) => d.chunks[i].kind === "conflict");
    const left = conflicts.filter((i) => !isResolved(i)).length;
    const others = d.chunks.length - conflicts.length;
    const othersLeft = d.chunks.filter((c, i) => c.kind !== "conflict" && !isResolved(i)).length;
    if (!d.chunks.length) {
        return `<span class="ok">两边内容相同，没有需要处理的改动</span>`;
    }
    const parts = [
        conflicts.length
            ? left
                ? `<span class="bad">冲突 ${left} / ${conflicts.length} 处待处理</span>`
                : `<span class="ok">✓ ${conflicts.length} 处冲突已全部处理</span>`
            : `<span class="ok">没有冲突</span>`,
    ];
    if (others) {
        parts.push(othersLeft ? `不冲突的改动 ${others} 处（${othersLeft} 处未处理）` : `不冲突的改动 ${others} 处已应用`);
    }
    return parts.join(" · ");
}

function render(): void {
    if (!data) {
        return;
    }
    const d = data;
    const grid = document.getElementById("m-grid");
    if (!grid) {
        return;
    }
    const out: string[] = [];
    let b = 0;
    let m = 0;
    let t = 0;
    let r = 0;
    d.chunks.forEach((c, i) => {
        const len = c.base[0] - b;
        equalRows(out, b, m, t, r, len, b === 0, false);
        r += len;
        r += chunkRow(out, i, r);
        b = c.base[1];
        m = c.mine[1];
        t = c.theirs[1];
    });
    const tail = d.base.length - b;
    equalRows(out, b, m, t, r, tail, b === 0, true);
    r += tail;

    const digits = String(Math.max(d.mine.length, d.theirs.length, r, 1)).length;
    grid.className = `mg${ui.wrap ? " wrap" : ""}`;
    grid.style.setProperty("--digits", String(digits));
    grid.innerHTML = out.join("");

    document.getElementById("m-status")!.innerHTML = statusHtml();
    document.querySelector<HTMLButtonElement>('[data-act="undo"]')!.disabled = !undoStack.length;
    document.querySelector<HTMLButtonElement>('[data-act="redo"]')!.disabled = !redoStack.length;
    updateApplyButton();
    updateHScroll(grid, digits);
}

/** 「应用」按钮：没处理完时降为次要样式、提示剩余数（仍可点，点了跳到没处理的地方）；处理完后隐藏提示 */
function updateApplyButton(): void {
    const left = unresolvedCount();
    const btn = document.querySelector<HTMLButtonElement>('[data-act="apply"]:not([data-chunk])');
    if (btn) {
        btn.classList.toggle("primary", !left);
        btn.classList.toggle("secondary", left > 0);
        btn.title = left ? `还有 ${left} 处没处理，全部处理完才能应用` : "把结果写回文件并标记为已解决（git add）";
    }
    if (!left) {
        document.getElementById("m-hint")?.classList.add("hidden");
    }
}

/** 点「应用」但还有没处理的：跳到下一处没处理的改动块，闪一下，底部给出提示 */
function blockApply(left: number): void {
    const d = data!;
    const pending = d.chunks.map((c, i) => i).filter((i) => !isResolved(i));
    const target = pending.find((i) => i >= focused) ?? pending[0];
    focus(target);
    const el = document.getElementById(`chunk-${target}`);
    if (el) {
        el.classList.remove("flash");
        void el.offsetWidth; // 重新触发动画
        el.classList.add("flash");
    }
    const hint = document.getElementById("m-hint");
    if (hint) {
        hint.textContent = `还有 ${left} 处没处理，处理完才能应用（F7 跳到下一处）`;
        hint.classList.remove("hidden");
    }
}

/** 不换行时底部三条横向滚动条：宽度按各栏最长一行估算 */
function updateHScroll(grid: HTMLElement, digits: number): void {
    const bars = document.getElementById("m-hbars")!;
    bars.classList.toggle("hidden", ui.wrap);
    if (ui.wrap) {
        return;
    }
    const probe = document.createElement("span");
    probe.className = "probe";
    probe.textContent = "0".repeat(50);
    grid.appendChild(probe);
    const cw = probe.getBoundingClientRect().width / 50 || 8;
    probe.remove();
    const manual = Math.max(0, ...states.flatMap((s) => s.manual?.map(visualWidth) ?? []));
    const widths = [maxCols.mine, Math.max(maxCols.base, maxCols.mine, maxCols.theirs, manual), maxCols.theirs];
    widths.forEach((cols, col) => {
        const bar = bars.querySelector<HTMLElement>(`[data-hb="${col}"]`)!;
        (bar.firstElementChild as HTMLElement).style.width = `${Math.ceil(cols * cw + digits * cw + 40)}px`;
        bar.scrollLeft = sx[col];
        sx[col] = bar.scrollLeft;
        grid.style.setProperty(`--sx${col}`, `${sx[col]}px`);
    });
}

function sideTitle(side: ConflictSide): string {
    const l = data!.labels[side];
    return `<b>${esc(l.title)}</b><span class="desc">${labelHtml(l.description)}</span>${l.detail ? `<span class="dim"> · ${esc(l.detail)}</span>` : ""}`;
}

/** 页面骨架：工具栏、栏标题、滚动区、横向滚动条、底部按钮。每次 init 生成一次，之后只重绘 #m-grid */
function renderShell(): void {
    const d = data!;
    app.innerHTML =
        `<div class="tb">` +
        `<button class="tb-icon" data-act="prev" title="上一处（Shift+F7）">${kMergeIcons.prev}</button>` +
        `<button class="tb-icon" data-act="next" title="下一处（F7）">${kMergeIcons.next}</button>` +
        `<span class="sep"></span>` +
        `<button data-act="undo" title="撤销（Ctrl+Z）">${kMergeIcons.undo}<span>撤销</span></button>` +
        `<button data-act="redo" title="重做（Ctrl+Y）">${kMergeIcons.redo}<span>重做</span></button>` +
        `<button data-act="resetAll" title="回到刚打开时的状态（不冲突的改动已应用，冲突待处理）">${kMergeIcons.reset}<span>全部重置</span></button>` +
        `<span class="sep"></span>` +
        `<label><input type="checkbox" data-opt="fold"${ui.fold ? " checked" : ""}> 折叠未改动</label>` +
        `<label><input type="checkbox" data-opt="wrap"${ui.wrap ? " checked" : ""}> 换行</label>` +
        `<span class="legend">` +
        `<i class="k-conflict"></i>冲突<i class="k-modified"></i>修改<i class="k-inserted"></i>新增<i class="k-deleted"></i>删除<i class="lg-resolved"></i>已处理` +
        `</span>` +
        `<span class="grow"></span>` +
        `<span id="m-status" class="status"></span>` +
        `</div>` +
        `<div id="m-error" class="err hidden"></div>` +
        `<div class="hd">` +
        `<div class="h">${sideTitle("mine")}</div><div></div>` +
        `<div class="h"><b>结果</b><span class="dim">${esc(d.file)}</span></div><div></div>` +
        `<div class="h">${sideTitle("theirs")}</div>` +
        `</div>` +
        `<div id="m-scroll" class="scroll"><div id="m-grid" class="mg"></div></div>` +
        `<div id="m-hbars" class="hbars">` +
        `<div class="hb" data-hb="0"><div></div></div><div></div>` +
        `<div class="hb" data-hb="1"><div></div></div><div></div>` +
        `<div class="hb" data-hb="2"><div></div></div>` +
        `</div>` +
        `<div class="ab">` +
        `<button data-act="acceptMine" class="secondary" title="整个文件用左边的版本（checkout）">全部用${esc(d.labels.mine.title)}</button>` +
        `<button data-act="acceptTheirs" class="secondary" title="整个文件用右边的版本（checkout）">全部用${esc(d.labels.theirs.title)}</button>` +
        `<span class="grow"></span>` +
        `<span id="m-hint" class="hint hidden"></span>` +
        `<a data-act="openBuiltin" title="改用 VS Code 内置的合并编辑器（当前的选择不保留）">在内置合并编辑器中打开</a>` +
        `<button data-act="close" class="secondary">取消</button>` +
        `<button data-act="apply" class="primary" title="把结果写回文件并标记为已解决（git add）">应用</button>` +
        `</div>`;
}

function showError(message: string | undefined): void {
    const el = document.getElementById("m-error");
    if (!el) {
        app.innerHTML = `<div class="err">${esc(message ?? "")} <a data-act="reload">重试</a></div>`;
        return;
    }
    el.classList.toggle("hidden", !message);
    el.innerHTML = message ? `${esc(message)} <a data-act="reload">重新读取</a>` : "";
}

function setBusy(value: boolean): void {
    busy = value;
    app.classList.toggle("busy", value);
    app.querySelectorAll<HTMLButtonElement>(".ab button").forEach((b) => (b.disabled = value));
}

/** 定位到上 / 下一处：优先在未处理的改动块之间跳，都处理完了就在全部改动块之间跳 */
function navigate(dir: 1 | -1): void {
    const d = data;
    if (!d?.chunks.length) {
        return;
    }
    const all = d.chunks.map((c, i) => i);
    const pending = all.filter((i) => !isResolved(i));
    const pool = pending.length ? pending : all;
    const target = dir > 0 ? (pool.find((k) => k > focused) ?? pool[0]) : ([...pool].reverse().find((k) => k < focused) ?? pool[pool.length - 1]);
    focus(target);
}

function focus(i: number): void {
    focused = i;
    render();
    document.getElementById(`chunk-${i}`)?.scrollIntoView({ block: "center" });
}

function applyHighlightStyles(styles: string[] | undefined): void {
    let el = document.getElementById("m-hl");
    if (!el) {
        el = document.createElement("style");
        el.id = "m-hl";
        document.head.appendChild(el);
    }
    el.textContent = (styles ?? []).map((css, i) => `.mg .hl${i}{${css}}`).join("\n");
}

function init(d: MergeInit): void {
    data = d;
    states = d.chunks.map(initial);
    undoStack = [];
    redoStack = [];
    editing = undefined;
    focused = -1;
    expanded.clear();
    sx.fill(0);
    const maxOf = (lines: string[]) => lines.reduce((w, l) => Math.max(w, visualWidth(l)), 0);
    maxCols = { base: maxOf(d.base), mine: maxOf(d.mine), theirs: maxOf(d.theirs) };
    indentUnit = detectIndent(d);
    applyHighlightStyles(d.hlStyles);
    renderShell();
    setBusy(false);
    const first = d.chunks.findIndex((c, i) => !isResolved(i));
    if (first >= 0) {
        focus(first);
    } else {
        render();
    }
}

// ------------------------------------------------------------------ 事件

app.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const fold = t.closest<HTMLElement>("[data-fold]");
    if (fold) {
        expanded.add(Number(fold.dataset.fold));
        render();
        return;
    }
    const el = t.closest<HTMLElement>("[data-act]");
    if (!el || busy || (el as HTMLButtonElement).disabled) {
        return;
    }
    const i = el.dataset.chunk !== undefined ? Number(el.dataset.chunk) : -1;
    const side = el.dataset.side as ConflictSide;
    switch (el.dataset.act) {
        case "apply":
            if (i >= 0) {
                applySide(i, side);
            } else {
                commitEdit();
                const left = unresolvedCount();
                if (left) {
                    blockApply(left);
                } else {
                    post({ type: "apply", lines: resultAll(), unresolved: 0 });
                }
            }
            return;
        case "ignore":
            ignoreSide(i, side);
            return;
        case "edit":
            startEdit(i);
            return;
        case "reset":
            resetChunk(i);
            return;
        case "prev":
            navigate(-1);
            return;
        case "next":
            navigate(1);
            return;
        case "undo":
            undo();
            return;
        case "redo":
            redo();
            return;
        case "resetAll":
            snapshot();
            states = data!.chunks.map(initial);
            editing = undefined;
            render();
            return;
        case "acceptMine":
            post({ type: "acceptSide", side: "mine" });
            return;
        case "acceptTheirs":
            post({ type: "acceptSide", side: "theirs" });
            return;
        case "openBuiltin":
            post({ type: "openBuiltin" });
            return;
        case "close":
            post({ type: "close" });
            return;
        case "reload":
            showError(undefined);
            post({ type: "reload" });
            return;
    }
});

app.addEventListener("dblclick", (e) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>(".res[data-chunk]");
    if (cell && editing === undefined && !busy) {
        startEdit(Number(cell.dataset.chunk));
    }
});

app.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const opt = input.dataset.opt as keyof UiState | undefined;
    if (opt) {
        ui[opt] = input.checked;
        saveUi();
        render();
    }
});

app.addEventListener("input", (e) => {
    if ((e.target as HTMLElement).matches?.("textarea.edit")) {
        autoGrow(e.target as HTMLTextAreaElement);
    }
});

// 编辑框失去焦点即确认（点「应用」等按钮时先把编辑内容收进结果）
app.addEventListener("focusout", (e) => {
    if ((e.target as HTMLElement).matches?.("textarea.edit")) {
        commitEdit();
    }
});

document.addEventListener("keydown", (e) => {
    const inEditor = (e.target as HTMLElement).matches?.("textarea.edit");
    if (inEditor) {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commitEdit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            cancelEdit();
        } else if (handleEditorKey(e.target as HTMLTextAreaElement, e)) {
            e.preventDefault();
        }
        return;
    }
    if (!data || busy) {
        return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "F7") {
        e.preventDefault();
        navigate(e.shiftKey ? -1 : 1);
    } else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
    } else if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
        e.preventDefault();
        redo();
    }
});

// 不换行时：Shift + 滚轮 / 触控板横向滑动只滚动指针所在的那一栏
app.addEventListener(
    "wheel",
    (e) => {
        if (ui.wrap) {
            return;
        }
        const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
        if (!dx || (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX))) {
            return;
        }
        const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-col]");
        const bar = cell && document.querySelector<HTMLElement>(`[data-hb="${cell.dataset.col}"]`);
        if (bar) {
            bar.scrollLeft += dx;
            e.preventDefault();
        }
    },
    { passive: false }
);

// 横向滚动条（scroll 不冒泡，在捕获阶段统一处理）
app.addEventListener(
    "scroll",
    (e) => {
        const bar = e.target as HTMLElement;
        const col = bar.dataset?.hb;
        if (col === undefined) {
            return;
        }
        sx[Number(col)] = bar.scrollLeft;
        document.getElementById("m-grid")?.style.setProperty(`--sx${col}`, `${bar.scrollLeft}px`);
    },
    true
);

window.addEventListener("message", (e: MessageEvent<MergeToWebview>) => {
    const m = e.data;
    switch (m.type) {
        case "init":
            init(m.data);
            return;
        case "error":
            showError(m.message);
            return;
        case "busy":
            setBusy(m.busy);
            return;
    }
});

post({ type: "ready" });
