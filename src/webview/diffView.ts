import type { FileDiff } from "../shared/protocol.js";

/**
 * 详情区里的内嵌对比（单个文件历史，仿 WebStorm 的 History 面板）。
 * 输入是扩展端给的全文差异行，这里负责编行号、折叠未改动段、并排 / 合并两种布局和行内字符级标记。
 */

export type DiffMode = "split" | "unified";

/** 改动行前后保留的未改动行数，其余折叠 */
const kContext = 3;
/** 折叠段少于这么多行时直接显示，不折叠 */
const kMinFold = 4;

interface Line {
    t: " " | "-" | "+";
    s: string;
    /** 旧版本行号（新增行没有） */
    o?: number;
    /** 新版本行号（删除行没有） */
    n?: number;
    /** 双击跳转用的新版本行号：删除行取它后面那一行 */
    nl: number;
    /** 语法高亮：旧 / 新版本里这一行的 token（[起始列, 样式下标, ...]） */
    ot?: number[];
    nt?: number[];
}

function esc(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function toLines(diff: FileDiff): Line[] {
    let o = 1;
    let n = 1;
    const hl = diff.hl;
    // 行号自增放在单独的语句里：写进 hl?.old[o++] 时，没有高亮数据会被可选链整体跳过，行号就不再递增
    return diff.lines.map((raw): Line => {
        const t = raw[0] as Line["t"];
        const s = raw.slice(1);
        let line: Line;
        if (t === "-") {
            line = { t, s, o, nl: n, ot: hl?.old[o - 1] };
            o++;
        } else if (t === "+") {
            line = { t, s, n, nl: n, nt: hl?.new[n - 1] };
            n++;
        } else {
            line = { t: " ", s, o, n, nl: n, ot: hl?.old[o - 1], nt: hl?.new[n - 1] };
            o++;
            n++;
        }
        return line;
    });
}

/**
 * 一行文字的 HTML：按 token 切段套上样式类 hlN，mark 范围内再加 ch（行内改动高亮）。
 * 没有 token 也没有 mark 时就是转义后的纯文本。
 */
export function textHtml(s: string, tokens: number[] | undefined, mark: [number, number] | undefined): string {
    if (!tokens?.length && !mark) {
        return esc(s);
    }
    const cuts = new Set<number>([0, s.length]);
    for (let i = 0; tokens && i < tokens.length; i += 2) {
        cuts.add(Math.min(tokens[i], s.length));
    }
    if (mark) {
        cuts.add(mark[0]);
        cuts.add(mark[1]);
    }
    const points = [...cuts].sort((a, b) => a - b);
    let html = "";
    let t = 0;
    for (let k = 0; k + 1 < points.length; k++) {
        const a = points[k];
        const b = points[k + 1];
        if (a === b) {
            continue;
        }
        // 当前段所在的 token：起始列不超过 a 的最后一个
        while (tokens && t + 2 < tokens.length && tokens[t + 2] <= a) {
            t += 2;
        }
        const style = tokens && tokens.length && tokens[t] <= a ? tokens[t + 1] : -1;
        const cls = [style >= 0 ? `hl${style}` : "", mark && a >= mark[0] && b <= mark[1] ? "ch" : ""].filter(Boolean).join(" ");
        const text = esc(s.slice(a, b));
        html += cls ? `<span class="${cls}">${text}</span>` : text;
    }
    return html;
}

export function diffStats(diff: FileDiff): { added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const l of diff.lines) {
        if (l[0] === "+") {
            added++;
        } else if (l[0] === "-") {
            removed++;
        }
    }
    return { added, removed };
}

/**
 * 一对删除行 / 新增行的字符级标记范围：去掉公共前后缀，中间部分高亮。
 * 两行完全不同时不标记，避免整行高亮成一片。
 */
export function inlinePair(a: string, b: string): [[number, number], [number, number]] | undefined {
    const max = Math.min(a.length, b.length);
    let p = 0;
    while (p < max && a[p] === b[p]) {
        p++;
    }
    let s = 0;
    while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) {
        s++;
    }
    if (p === 0 && s === 0) {
        return undefined;
    }
    return [
        [p, a.length - s],
        [p, b.length - s],
    ];
}

type Segment = { fold: number; count: number } | { lines: Line[] };

/** 按改动位置切成「显示的行」和「折叠段」。折叠段以段首行下标标识，expanded 里的段展开。 */
function segments(lines: Line[], expanded: Set<number>, expandAll: boolean): Segment[] {
    const visible = lines.map(() => expandAll);
    if (!expandAll) {
        // 前后两遍求每行到最近改动行的距离
        let last = -Infinity;
        lines.forEach((l, i) => {
            if (l.t !== " ") {
                last = i;
            }
            visible[i] = i - last <= kContext;
        });
        last = Infinity;
        for (let i = lines.length - 1; i >= 0; i--) {
            if (lines[i].t !== " ") {
                last = i;
            }
            visible[i] ||= last - i <= kContext;
        }
    }
    const result: Segment[] = [];
    let i = 0;
    while (i < lines.length) {
        let j = i;
        while (j < lines.length && visible[j] === visible[i]) {
            j++;
        }
        if (!visible[i] && j - i >= kMinFold && !expanded.has(i)) {
            result.push({ fold: i, count: j - i });
        } else {
            const prev = result[result.length - 1];
            if (prev && "lines" in prev) {
                prev.lines.push(...lines.slice(i, j));
            } else {
                result.push({ lines: lines.slice(i, j) });
            }
        }
        i = j;
    }
    return result;
}

/** 一段连续显示的行渲染成网格单元格：未改动行逐行输出，删除 + 新增块按行配对 */
function renderLines(lines: Line[], mode: DiffMode, out: string[]): void {
    const num = (no: number | undefined, cls: string) => `<div class="dn ${cls}">${no ?? ""}</div>`;
    // 内容包一层 .dt：不换行时按所在一侧的滚动偏移整体平移（用 transform，Tab 缩进也能正确跟着移动）
    const text = (html: string, cls: string, nl: number) => `<div class="dc ${cls}" data-nl="${nl}"><span class="dt">${html}</span></div>`;
    let i = 0;
    while (i < lines.length) {
        const l = lines[i];
        if (l.t === " ") {
            const right = textHtml(l.s, l.nt, undefined);
            out.push(
                mode === "split"
                    ? num(l.o, "") + text(textHtml(l.s, l.ot, undefined), "left", l.nl) + num(l.n, "") + text(right, "", l.nl)
                    : num(l.o, "") + num(l.n, "") + text(right, "", l.nl)
            );
            i++;
            continue;
        }
        const dels: Line[] = [];
        const adds: Line[] = [];
        while (i < lines.length && lines[i].t === "-") {
            dels.push(lines[i++]);
        }
        while (i < lines.length && lines[i].t === "+") {
            adds.push(lines[i++]);
        }
        const delHtml: string[] = [];
        const addHtml: string[] = [];
        for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
            const d = dels[k];
            const a = adds[k];
            const marks = d && a ? inlinePair(d.s, a.s) : undefined;
            if (d) {
                delHtml.push(textHtml(d.s, d.ot, marks?.[0]));
            }
            if (a) {
                addHtml.push(textHtml(a.s, a.nt, marks?.[1]));
            }
        }
        if (mode === "split") {
            for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
                const d = dels[k];
                const a = adds[k];
                const nl = (a ?? d).nl;
                out.push(
                    (d ? num(d.o, "del") + text(delHtml[k], "left del", nl) : num(undefined, "fill") + text("", "left fill", nl)) +
                        (a ? num(a.n, "add") + text(addHtml[k], "add", nl) : num(undefined, "fill") + text("", "fill", nl))
                );
            }
        } else {
            dels.forEach((d, k) => out.push(num(d.o, "del") + num(undefined, "del") + text(delHtml[k], "del", d.nl)));
            adds.forEach((a, k) => out.push(num(undefined, "add") + num(a.n, "add") + text(addHtml[k], "add", a.nl)));
        }
    }
}

/**
 * 渲染内嵌对比的 HTML。折叠段输出为 [data-gap] 行，点击后由调用方把段首下标加入 expanded 再重绘；
 * 每个内容单元格带 data-nl（新版本行号），双击可跳到工作区文件。wrap 为 false 时长行不换行（横向滚动由调用方处理）。
 */
export function renderDiff(diff: FileDiff, mode: DiffMode, expanded: Set<number>, expandAll: boolean, wrap: boolean): string {
    const out: string[] = [];
    for (const seg of segments(toLines(diff), expanded, expandAll)) {
        if ("fold" in seg) {
            out.push(`<div class="dfold" data-gap="${seg.fold}" title="点击展开">⋯ 展开 ${seg.count} 行未改动的内容</div>`);
        } else {
            renderLines(seg.lines, mode, out);
        }
    }
    return `<div class="diff ${mode}${wrap ? " wrap" : ""}">${out.join("")}</div>`;
}
