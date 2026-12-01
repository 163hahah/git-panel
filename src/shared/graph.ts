/**
 * 提交图泳道布局（增量计算）。
 *
 * 提交按 `git log --date-order` 的顺序依次喂进来（子提交总在父提交之前）。
 * `lanes[j]` 记录第 j 条泳道正在「等待」的提交哈希：
 *   - 某个提交出现时，落在等待它的泳道上；没有泳道等它，就是一个分支顶端，占一条空泳道。
 *   - 落位后，该泳道改为等待它的第一个父提交；其余父提交（合并）各占一条泳道。
 *   - 多条泳道等待同一个提交时（分支在此汇合），这些泳道在该行收拢到节点上并释放。
 * 泳道一经分配就不移动位置，所以每一行只需要记录上半行、下半行各自的连线，
 * 相邻两行在行边界处的 x 坐标天然对齐，虚拟滚动时可以只渲染可见行。
 */

export interface GraphSegment {
    /** 起点泳道（上半行：行顶；下半行：节点所在的行中线） */
    from: number;
    /** 终点泳道（上半行：行中线；下半行：行底） */
    to: number;
    color: number;
}

export interface GraphRow {
    /** 节点所在泳道 */
    col: number;
    color: number;
    /** 本行需要绘制的泳道数 */
    width: number;
    top: GraphSegment[];
    bottom: GraphSegment[];
    /** 合并提交 */
    merge: boolean;
}

export const kGraphPaletteSize = 8;

export class GraphLayout {
    private lanes: (string | null)[] = [];
    private colors: number[] = [];
    private nextColor = 0;

    reset(): void {
        this.lanes = [];
        this.colors = [];
        this.nextColor = 0;
    }

    private allocColor(): number {
        const c = this.nextColor % kGraphPaletteSize;
        this.nextColor++;
        return c;
    }

    private freeLane(): number {
        const i = this.lanes.indexOf(null);
        if (i >= 0) {
            return i;
        }
        this.lanes.push(null);
        return this.lanes.length - 1;
    }

    add(hash: string, parents: string[]): GraphRow {
        const before = this.lanes.slice();
        const beforeColors = this.colors.slice();

        let col = before.indexOf(hash);
        let color: number;
        if (col >= 0) {
            color = this.colors[col];
        } else {
            col = this.freeLane();
            color = this.allocColor();
            this.colors[col] = color;
        }

        const top: GraphSegment[] = [];
        for (let j = 0; j < before.length; j++) {
            const waiting = before[j];
            if (waiting === null) {
                continue;
            }
            if (waiting === hash) {
                top.push({ from: j, to: col, color: beforeColors[j] });
                if (j !== col) {
                    this.lanes[j] = null;
                }
            } else {
                top.push({ from: j, to: j, color: beforeColors[j] });
            }
        }

        const bottom: GraphSegment[] = [];
        if (parents.length === 0) {
            this.lanes[col] = null;
        } else {
            const [first, ...rest] = parents;
            const existing = this.lanes.indexOf(first);
            if (existing >= 0 && existing !== col) {
                // 第一个父提交已被别的泳道等待：本泳道在这里并入那条泳道
                this.lanes[col] = null;
                bottom.push({
                    from: col,
                    to: existing,
                    color: this.colors[existing],
                });
            } else {
                this.lanes[col] = first;
                this.colors[col] = color;
                bottom.push({ from: col, to: col, color });
            }

            for (const parent of rest) {
                let k = this.lanes.indexOf(parent);
                if (k < 0) {
                    k = this.freeLane();
                    this.lanes[k] = parent;
                    this.colors[k] = this.allocColor();
                }
                bottom.push({ from: col, to: k, color: this.colors[k] });
            }
        }

        // 穿过本行、未受影响的泳道
        for (let j = 0; j < this.lanes.length; j++) {
            const waiting = this.lanes[j];
            if (
                waiting !== null &&
                j !== col &&
                before[j] !== undefined &&
                before[j] === waiting
            ) {
                bottom.push({ from: j, to: j, color: this.colors[j] });
            }
        }

        while (
            this.lanes.length > 0 &&
            this.lanes[this.lanes.length - 1] === null
        ) {
            this.lanes.pop();
            this.colors.length = this.lanes.length;
        }

        let width = Math.max(before.length, this.lanes.length, col + 1);
        for (const s of bottom) {
            width = Math.max(width, s.to + 1);
        }

        return {
            col,
            color,
            width,
            top,
            bottom,
            merge: parents.length > 1,
        };
    }
}
