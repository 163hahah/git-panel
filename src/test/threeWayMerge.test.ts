import { test } from "node:test";
import assert from "node:assert/strict";
import { diffLines, mergeChunks, type Hunk } from "../extension/threeWayMerge";
import type { MergeChunk } from "../shared/mergeProtocol";

/** 把 diffLines 的结果应用到 a 上，应当得到 b */
function applyHunks(a: string[], b: string[], hunks: Hunk[]): string[] {
    const out: string[] = [];
    let pos = 0;
    for (const h of hunks) {
        assert.ok(h.aStart >= pos, "差异块必须按顺序且不重叠");
        assert.ok(h.aStart <= h.aEnd && h.bStart <= h.bEnd, "差异块范围不能倒置");
        out.push(...a.slice(pos, h.aStart), ...b.slice(h.bStart, h.bEnd));
        pos = h.aEnd;
    }
    out.push(...a.slice(pos));
    return out;
}

/**
 * 校验改动块：改动块之外三个版本逐行相同、各块在三个版本里的位置首尾相接，
 * 并且用某一边的块内容 + 块外的 base 内容能还原出那一边的完整文件。
 */
function checkChunks(base: string[], mine: string[], theirs: string[], chunks: MergeChunk[]): void {
    const sides = { mine, theirs } as const;
    for (const name of ["mine", "theirs"] as const) {
        const side = sides[name];
        let basePos = 0;
        let sidePos = 0;
        for (const c of chunks) {
            const gap = c.base[0] - basePos;
            assert.ok(gap >= 0, "改动块必须按 base 位置排序且不重叠");
            assert.deepEqual(side.slice(sidePos, sidePos + gap), base.slice(basePos, c.base[0]), `${name} 在改动块之外必须与 base 相同`);
            assert.equal(c[name][0], sidePos + gap, `${name} 的改动块起点必须紧接未改动区域`);
            assert.ok(c[name][0] <= c[name][1], `${name} 的改动块范围不能倒置`);
            basePos = c.base[1];
            sidePos = c[name][1];
        }
        assert.deepEqual(side.slice(sidePos), base.slice(basePos), `${name} 最后一个改动块之后必须与 base 相同`);
    }
    for (const c of chunks) {
        const b = base.slice(c.base[0], c.base[1]);
        const m = mine.slice(c.mine[0], c.mine[1]);
        const t = theirs.slice(c.theirs[0], c.theirs[1]);
        if (c.kind === "mine") {
            assert.deepEqual(t, b, "mine 块：右边应与 base 相同");
        } else if (c.kind === "theirs") {
            assert.deepEqual(m, b, "theirs 块：左边应与 base 相同");
        } else if (c.kind === "both") {
            assert.deepEqual(m, t, "both 块：两边内容应相同");
        } else {
            assert.notDeepEqual(m, t, "conflict 块：两边内容应不同");
        }
    }
}

const lines = (s: string) => (s ? s.split(" ") : []);

// ------------------------------------------------------------------ diffLines

test("diffLines：相同内容没有差异", () => {
    assert.deepEqual(diffLines(lines("a b c"), lines("a b c")), []);
    assert.deepEqual(diffLines([], []), []);
});

test("diffLines：空文件与非空文件", () => {
    assert.deepEqual(diffLines([], lines("a b")), [{ aStart: 0, aEnd: 0, bStart: 0, bEnd: 2 }]);
    assert.deepEqual(diffLines(lines("a b"), []), [{ aStart: 0, aEnd: 2, bStart: 0, bEnd: 0 }]);
});

test("diffLines：中间改一行", () => {
    assert.deepEqual(diffLines(lines("a b c"), lines("a X c")), [{ aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 }]);
});

test("diffLines：两处分开的改动得到两个差异块", () => {
    const a = lines("a b c d e");
    const b = lines("a X c d Y");
    const hunks = diffLines(a, b);
    assert.equal(hunks.length, 2);
    assert.deepEqual(applyHunks(a, b, hunks), b);
});

// ------------------------------------------------------------------ mergeChunks

test("mergeChunks：三边相同没有改动块", () => {
    const v = lines("a b c");
    assert.deepEqual(mergeChunks(v, v, v), []);
});

test("mergeChunks：只有左边改", () => {
    const base = lines("a b c");
    const mine = lines("a X c");
    const chunks = mergeChunks(base, mine, base);
    assert.deepEqual(chunks, [{ kind: "mine", base: [1, 2], mine: [1, 2], theirs: [1, 2] }]);
    checkChunks(base, mine, base, chunks);
});

test("mergeChunks：只有右边改", () => {
    const base = lines("a b c");
    const theirs = lines("a b c d");
    const chunks = mergeChunks(base, base, theirs);
    assert.deepEqual(chunks, [{ kind: "theirs", base: [3, 3], mine: [3, 3], theirs: [3, 4] }]);
    checkChunks(base, base, theirs, chunks);
});

test("mergeChunks：两边改得一样不算冲突", () => {
    const base = lines("a b c");
    const both = lines("a X c");
    const chunks = mergeChunks(base, both, both);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].kind, "both");
    checkChunks(base, both, both, chunks);
});

test("mergeChunks：两边改同一行且不同是冲突", () => {
    const base = lines("a b c");
    const mine = lines("a X c");
    const theirs = lines("a Y c");
    const chunks = mergeChunks(base, mine, theirs);
    assert.deepEqual(chunks, [{ kind: "conflict", base: [1, 2], mine: [1, 2], theirs: [1, 2] }]);
    checkChunks(base, mine, theirs, chunks);
});

test("mergeChunks：一边删除一边修改是冲突", () => {
    const base = lines("a b c");
    const mine = lines("a c");
    const theirs = lines("a Y c");
    const chunks = mergeChunks(base, mine, theirs);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].kind, "conflict");
    checkChunks(base, mine, theirs, chunks);
});

test("mergeChunks：同一位置两边插入不同内容是冲突", () => {
    const base = lines("a b");
    const mine = lines("a X b");
    const theirs = lines("a Y b");
    const chunks = mergeChunks(base, mine, theirs);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].kind, "conflict");
    checkChunks(base, mine, theirs, chunks);
});

test("mergeChunks：两边改相邻的行算冲突（与 git 一致）", () => {
    const base = lines("a b c d");
    const mine = lines("a X c d");
    const theirs = lines("a b Y d");
    const chunks = mergeChunks(base, mine, theirs);
    assert.deepEqual(chunks, [{ kind: "conflict", base: [1, 3], mine: [1, 3], theirs: [1, 3] }]);
    checkChunks(base, mine, theirs, chunks);
});

test("mergeChunks：隔开的改动各自成块，后面块的行号按前面的增删偏移", () => {
    const base = lines("a b c d e");
    const mine = lines("N1 N2 a b c d e"); // 左边在开头插入两行
    const theirs = lines("a b c d E"); // 右边改最后一行
    const chunks = mergeChunks(base, mine, theirs);
    assert.deepEqual(chunks, [
        { kind: "mine", base: [0, 0], mine: [0, 2], theirs: [0, 0] },
        { kind: "theirs", base: [4, 5], mine: [6, 7], theirs: [4, 5] },
    ]);
    checkChunks(base, mine, theirs, chunks);
});

test("mergeChunks：base 为空、两边各自新增（add/add）", () => {
    const mine = lines("a b");
    const theirs = lines("a c");
    const chunks = mergeChunks([], mine, theirs);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].kind, "conflict");
    checkChunks([], mine, theirs, chunks);
});

// ------------------------------------------------------------------ 随机校验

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

/** 在 base 上随机删、改、插若干行；行内容取自很小的字母表，故意制造大量重复行 */
function mutate(base: string[], rand: () => number, tag: string): string[] {
    const out: string[] = [];
    const alphabet = ["a", "b", "c", "d", tag];
    const pick = () => alphabet[Math.floor(rand() * alphabet.length)];
    for (const line of base) {
        const r = rand();
        if (r < 0.1) {
            continue; // 删除
        } else if (r < 0.2) {
            out.push(pick()); // 修改
        } else if (r < 0.3) {
            out.push(pick(), line); // 前面插入
        } else {
            out.push(line);
        }
    }
    if (rand() < 0.3) {
        out.push(pick());
    }
    return out;
}

test("diffLines 随机校验：应用差异块能还原出目标文件", () => {
    for (let seed = 1; seed <= 500; seed++) {
        const rand = rng(seed);
        const a = Array.from({ length: Math.floor(rand() * 30) }, () => "abcd"[Math.floor(rand() * 4)]);
        const b = mutate(a, rand, "x");
        assert.deepEqual(applyHunks(a, b, diffLines(a, b)), b, `seed=${seed}`);
    }
});

test("mergeChunks 随机校验：块外三边相同、块类型正确、能还原两边文件", () => {
    for (let seed = 1; seed <= 500; seed++) {
        const rand = rng(seed);
        const base = Array.from({ length: Math.floor(rand() * 30) }, () => "abcd"[Math.floor(rand() * 4)]);
        const mine = mutate(base, rand, "m");
        const theirs = rand() < 0.2 ? mine.slice() : mutate(base, rand, "t");
        try {
            checkChunks(base, mine, theirs, mergeChunks(base, mine, theirs));
        } catch (e) {
            throw new Error(`seed=${seed}\nbase=${base.join("")}\nmine=${mine.join("")}\ntheirs=${theirs.join("")}\n${(e as Error).message}`);
        }
    }
});

test("diffLines：差异超过上限时整段算一个块，结果仍然正确", () => {
    // 两个完全不同的长文件，编辑距离远超 kMaxEditDistance（4000）
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`);
    const hunks = diffLines(a, b);
    assert.deepEqual(hunks, [{ aStart: 0, aEnd: 3000, bStart: 0, bEnd: 3000 }]);
});
