import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphLayout, type GraphRow } from "../shared/graph";

/** 按顺序把 [哈希, 父提交...] 喂给布局，返回每一行 */
function layout(commits: [string, ...string[]][]): GraphRow[] {
    const g = new GraphLayout();
    return commits.map(([hash, ...parents]) => g.add(hash, parents));
}

/**
 * 相邻两行在行边界处必须接得上：上一行下半部分画到的泳道（及颜色）
 * 正好是下一行上半部分从行顶出发的泳道（及颜色）。虚拟滚动只渲染可见行，靠的就是这一点。
 */
function checkContinuity(rows: GraphRow[]): void {
    for (let i = 0; i + 1 < rows.length; i++) {
        const below = new Map<number, number>();
        for (const s of rows[i].bottom) {
            const prev = below.get(s.to);
            assert.ok(prev === undefined || prev === s.color, `第 ${i} 行：画到同一泳道 ${s.to} 的线颜色不一致`);
            below.set(s.to, s.color);
        }
        const above = new Map<number, number>();
        for (const s of rows[i + 1].top) {
            above.set(s.from, s.color);
        }
        assert.deepEqual(
            [...above.entries()].sort((p, q) => p[0] - q[0]),
            [...below.entries()].sort((p, q) => p[0] - q[0]),
            `第 ${i} 行与第 ${i + 1} 行在行边界处没有对齐`
        );
    }
    for (const [i, r] of rows.entries()) {
        for (const s of [...r.top, ...r.bottom]) {
            assert.ok(s.from < r.width && s.to < r.width, `第 ${i} 行：连线超出了本行宽度`);
        }
        assert.ok(r.col < r.width, `第 ${i} 行：节点超出了本行宽度`);
    }
}

test("线性历史全部在第 0 条泳道", () => {
    const rows = layout([["c3", "c2"], ["c2", "c1"], ["c1"]]);
    assert.deepEqual(rows.map((r) => r.col), [0, 0, 0]);
    assert.deepEqual(rows.map((r) => r.width), [1, 1, 1]);
    assert.ok(rows.every((r) => !r.merge));
    // 根提交下面没有线
    assert.deepEqual(rows[2].bottom, []);
    checkContinuity(rows);
});

test("分叉再合并：合并提交开出第二条泳道，汇合后释放", () => {
    // M 合并了 A、B；A、B 都从 C 分出
    const rows = layout([["M", "A", "B"], ["A", "C"], ["B", "C"], ["C"]]);
    const [m, a, b, c] = rows;
    assert.equal(m.merge, true);
    assert.equal(m.col, 0);
    assert.deepEqual(m.bottom.map((s) => [s.from, s.to]), [[0, 0], [0, 1]]);
    assert.equal(a.col, 0);
    assert.equal(b.col, 1);
    // B 的父提交 C 已有泳道 0 在等：B 的下半行就并入泳道 0
    assert.deepEqual(b.bottom.map((s) => [s.from, s.to]), [[1, 0], [0, 0]]);
    // C 这一行只剩一条泳道
    assert.equal(c.col, 0);
    assert.deepEqual(c.top.map((s) => [s.from, s.to]), [[0, 0]]);
    assert.equal(c.width, 1);
    checkContinuity(rows);
});

test("两个分支顶端各占一条泳道，汇合后释放", () => {
    // main 与 feat 两个顶端，都以 base 为父
    const rows = layout([["main", "base"], ["feat", "base"], ["base"]]);
    assert.equal(rows[0].col, 0);
    assert.equal(rows[1].col, 1);
    // feat 的第一个父提交已被泳道 0 等待：在下半行并入泳道 0
    assert.deepEqual(rows[1].bottom.map((s) => [s.from, s.to]), [[1, 0], [0, 0]]);
    assert.equal(rows[2].col, 0);
    assert.equal(rows[2].width, 1);
    checkContinuity(rows);
});

test("不同分支顶端拿到不同颜色", () => {
    const rows = layout([["x", "p"], ["y", "q"], ["p"], ["q"]]);
    assert.notEqual(rows[0].color, rows[1].color);
    checkContinuity(rows);
});

/** 固定种子的伪随机数，保证失败可复现 */
function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("随机提交图：每一行都与下一行在边界处对齐", () => {
    for (let seed = 1; seed <= 300; seed++) {
        const rand = rng(seed);
        const n = 2 + Math.floor(rand() * 40);
        // 子提交总在父提交之前：父提交只从后面的下标里选
        const commits: [string, ...string[]][] = [];
        for (let i = 0; i < n; i++) {
            const parents = new Set<string>();
            const count = i === n - 1 ? 0 : rand() < 0.15 ? 2 + Math.floor(rand() * 2) : rand() < 0.05 ? 0 : 1;
            for (let k = 0; k < count; k++) {
                parents.add(`c${i + 1 + Math.floor(rand() * Math.min(6, n - i - 1))}`);
            }
            commits.push([`c${i}`, ...parents]);
        }
        try {
            checkContinuity(layout(commits));
        } catch (e) {
            throw new Error(`seed=${seed}\n${commits.map((c) => c.join("←")).join("\n")}\n${(e as Error).message}`);
        }
    }
});
