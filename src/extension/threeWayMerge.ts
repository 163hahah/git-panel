import type { MergeChunk } from "../shared/mergeProtocol";

/**
 * 三方合并的行级比较：分别求 base→mine、base→theirs 的差异，再按 base 上的位置归并成改动块。
 * 与 git 一致，两边的改动在 base 上重叠或紧挨着就算冲突，所以冲突块和 git 写进文件的 <<<<<<< 标记对得上。
 */

/** a 的 [aStart, aEnd) 被替换成 b 的 [bStart, bEnd) */
export interface Hunk {
    aStart: number;
    aEnd: number;
    bStart: number;
    bEnd: number;
}

/** 编辑距离超过这么多时不再细分，中间整段算一个改动（避免超大差异占用过多内存） */
const kMaxEditDistance = 4000;

/** 行级差异（Myers 算法），先去掉公共前后缀 */
export function diffLines(a: string[], b: string[]): Hunk[] {
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) {
        pre++;
    }
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) {
        suf++;
    }
    const n = a.length - pre - suf;
    const m = b.length - pre - suf;
    if (n === 0 && m === 0) {
        return [];
    }
    const whole: Hunk[] = [{ aStart: pre, aEnd: pre + n, bStart: pre, bEnd: pre + m }];
    if (n === 0 || m === 0) {
        return whole;
    }

    const maxD = Math.min(n + m, kMaxEditDistance);
    const off = maxD + 1;
    // v[off + k]：对角线 k 上走得最远的 x
    const v = new Int32Array(2 * maxD + 3);
    // trace[d]：第 d 步结束时对角线 -d..d 的 v，回溯用
    const trace: Int32Array[] = [];
    let found = -1;
    for (let d = 0; d <= maxD && found < 0; d++) {
        for (let k = -d; k <= d; k += 2) {
            let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
            let y = x - k;
            while (x < n && y < m && a[pre + x] === b[pre + y]) {
                x++;
                y++;
            }
            v[off + k] = x;
            if (x >= n && y >= m) {
                found = d;
                break;
            }
        }
        trace.push(v.slice(off - d, off + d + 1));
    }
    if (found < 0) {
        return whole;
    }

    // 从终点回溯，每一步是删除 a 的一行或插入 b 的一行
    const ops: { del: boolean; x: number; y: number }[] = [];
    let x = n;
    let y = m;
    for (let d = found; d > 0; d--) {
        const prev = trace[d - 1];
        const at = (k: number) => prev[k + d - 1];
        const k = x - y;
        const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
        const prevK = down ? k + 1 : k - 1;
        const prevX = at(prevK);
        const prevY = prevX - prevK;
        ops.push({ del: !down, x: prevX, y: prevY });
        x = prevX;
        y = prevY;
    }
    ops.reverse();

    // 首尾相接的单行操作合成一个差异块
    const hunks: Hunk[] = [];
    for (const op of ops) {
        const sx = pre + op.x;
        const sy = pre + op.y;
        const ex = sx + (op.del ? 1 : 0);
        const ey = sy + (op.del ? 0 : 1);
        const last = hunks[hunks.length - 1];
        if (last && last.aEnd === sx && last.bEnd === sy) {
            last.aEnd = ex;
            last.bEnd = ey;
        } else {
            hunks.push({ aStart: sx, aEnd: ex, bStart: sy, bEnd: ey });
        }
    }
    return hunks;
}

function sameLines(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((l, i) => l === b[i]);
}

/** 三个版本 → 改动块列表（按位置排序）。改动块之外三个版本逐行相同 */
export function mergeChunks(base: string[], mine: string[], theirs: string[]): MergeChunk[] {
    type SideHunk = Hunk & { side: 0 | 1 };
    const all: SideHunk[] = [
        ...diffLines(base, mine).map((h): SideHunk => ({ ...h, side: 0 })),
        ...diffLines(base, theirs).map((h): SideHunk => ({ ...h, side: 1 })),
    ].sort((p, q) => p.aStart - q.aStart || p.side - q.side);

    const chunks: MergeChunk[] = [];
    // 未改动区域里 各边行号 - base 行号 的差
    const offset = [0, 0];
    let i = 0;
    while (i < all.length) {
        const start = all[i].aStart;
        let end = all[i].aEnd;
        let j = i + 1;
        // 重叠或紧挨着（<=）的都并进同一块，与 git 的冲突判断一致
        while (j < all.length && all[j].aStart <= end) {
            end = Math.max(end, all[j].aEnd);
            j++;
        }
        const group = all.slice(i, j);
        const range = (side: 0 | 1): [number, number] => {
            const hs = group.filter((h) => h.side === side);
            if (!hs.length) {
                return [start + offset[side], end + offset[side]];
            }
            const first = hs[0];
            const last = hs[hs.length - 1];
            offset[side] = last.bEnd - last.aEnd;
            return [first.bStart - (first.aStart - start), last.bEnd + (end - last.aEnd)];
        };
        const hasMine = group.some((h) => h.side === 0);
        const hasTheirs = group.some((h) => h.side === 1);
        const m = range(0);
        const t = range(1);
        const kind = hasMine && hasTheirs
            ? sameLines(mine.slice(m[0], m[1]), theirs.slice(t[0], t[1]))
                ? "both"
                : "conflict"
            : hasMine
              ? "mine"
              : "theirs";
        chunks.push({ kind, base: [start, end], mine: m, theirs: t });
        i = j;
    }
    return chunks;
}
