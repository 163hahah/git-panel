import { spawn } from "child_process";
import { promises as fs } from "fs";
import * as path from "path";
import type {
    ChangedFile,
    Commit,
    CommitDetails,
    ConflictKind,
    FileDiff,
    FileStatus,
    LocalBranch,
    LogFilter,
    Operation,
    RemoteBranch,
    Stash,
    Tag,
} from "../shared/protocol";
import { kEmptyTree } from "../shared/protocol";

/**
 * git 命令封装。只依赖 Node，不依赖 vscode，便于单独测试。
 */

export class GitError extends Error {
    constructor(
        message: string,
        readonly args: string[],
        readonly stderr: string,
        readonly exitCode: number | null
    ) {
        super(message);
    }
}

const kFieldSep = "\x1f";
const kRecordSep = "\x1e";

/** 内嵌对比取全文上下文：上下文行数大于任何实际文件的行数 */
const kFullContext = 1_000_000;
/** 内嵌对比的数据上限，超过时提示在编辑器里打开 */
const kMaxDiffBytes = 4 * 1024 * 1024;

/** 解析 git diff 的输出，返回差异块里的行（' ' / '-' / '+' 开头）；没有差异块时返回 undefined */
function parseUnifiedDiff(text: string): string[] | undefined {
    const lines = text.split("\n");
    const start = lines.findIndex((l) => l.startsWith("@@"));
    if (start < 0) {
        return undefined;
    }
    const result: string[] = [];
    for (let i = start + 1; i < lines.length; i++) {
        const c = lines[i][0];
        // 「\ No newline at end of file」、全文上下文下不会出现的后续 @@ 头都跳过
        if (c === " " || c === "-" || c === "+") {
            result.push(lines[i].replace(/\r$/, ""));
        } else if (lines[i] === "" && i < lines.length - 1) {
            // diff.suppressBlankEmpty 开启时，空的未改动行不带前导空格
            result.push(" ");
        }
    }
    return result;
}

/** 整个文件都是同一种行（新增 / 删除 / 未改动） */
function wholeFileDiff(buf: Buffer, op: " " | "-" | "+"): FileDiff {
    if (buf.length > kMaxDiffBytes) {
        return { lines: [], tooLarge: true };
    }
    if (buf.subarray(0, 8000).includes(0)) {
        return { lines: [], binary: true };
    }
    const lines = buf.toString("utf8").split("\n");
    if (lines[lines.length - 1] === "") {
        lines.pop();
    }
    return { lines: lines.map((l) => op + l.replace(/\r$/, "")) };
}

export interface ExecOptions {
    allowExitCodes?: number[];
    /** 追加的环境变量 */
    env?: Record<string, string>;
    /** 写入 git 标准输入的内容（如 --pathspec-from-file=- 的路径列表） */
    input?: string;
}

export class Git {
    constructor(private readonly gitPath: string = "git") {}

    /** 执行 git 命令，返回 stdout。非 0 退出码时抛 GitError（stderr 作为消息）。 */
    exec(
        cwd: string,
        args: string[],
        options: ExecOptions = {}
    ): Promise<string> {
        return this.execBuffer(cwd, args, options).then((b) =>
            b.toString("utf8")
        );
    }

    execBuffer(
        cwd: string,
        args: string[],
        options: ExecOptions = {}
    ): Promise<Buffer> {
        const fullArgs = [
            "-c",
            "core.quotepath=false",
            "-c",
            "color.ui=false",
            "-c",
            "log.showSignature=false",
            ...args,
        ];
        return new Promise((resolve, reject) => {
            const child = spawn(this.gitPath, fullArgs, {
                cwd,
                env: {
                    ...process.env,
                    // 不在后台进程里等待终端输入（凭据交给 credential helper 的 GUI）
                    GIT_TERMINAL_PROMPT: "0",
                    GIT_OPTIONAL_LOCKS: "0",
                    ...options.env,
                },
                windowsHide: true,
            });
            const out: Buffer[] = [];
            const err: Buffer[] = [];
            child.stdout.on("data", (d: Buffer) => out.push(d));
            child.stderr.on("data", (d: Buffer) => err.push(d));
            if (options.input !== undefined) {
                child.stdin.end(options.input);
            }
            child.on("error", (e) =>
                reject(new GitError(e.message, args, "", null))
            );
            child.on("close", (code) => {
                const stderr = Buffer.concat(err).toString("utf8").trim();
                if (code === 0 || options.allowExitCodes?.includes(code ?? -1)) {
                    resolve(Buffer.concat(out));
                } else {
                    reject(
                        new GitError(
                            stderr || `git ${args[0]} 退出码 ${code}`,
                            args,
                            stderr,
                            code
                        )
                    );
                }
            });
        });
    }

    async toplevel(dir: string): Promise<string | undefined> {
        try {
            return (await this.exec(dir, ["rev-parse", "--show-toplevel"])).trim();
        } catch {
            return undefined;
        }
    }

    async gitDirs(root: string): Promise<string[]> {
        const out = await this.exec(root, [
            "rev-parse",
            "--absolute-git-dir",
            "--git-common-dir",
        ]);
        const [gitDir, common] = out.trim().split(/\r?\n/);
        const dirs = [gitDir];
        if (common && common !== ".git" && common !== gitDir) {
            // --git-common-dir 可能是相对路径（相对仓库根目录）
            const abs = path.resolve(root, common);
            if (abs !== gitDir) {
                dirs.push(abs);
            }
        }
        return dirs;
    }

    async getHead(
        root: string
    ): Promise<{ head?: string; headBranch?: string }> {
        const head = (
            await this.exec(root, ["rev-parse", "--verify", "-q", "HEAD"], {
                allowExitCodes: [1],
            })
        ).trim();
        const branch = (
            await this.exec(root, ["symbolic-ref", "-q", "--short", "HEAD"], {
                allowExitCodes: [1],
            })
        ).trim();
        return { head: head || undefined, headBranch: branch || undefined };
    }

    async getRefs(root: string): Promise<{
        head?: string;
        headBranch?: string;
        local: LocalBranch[];
        remote: RemoteBranch[];
        tags: Tag[];
        stashes: Stash[];
        uncommitted: number;
        operation?: Operation;
    }> {
        const [headInfo, out, stashes, uncommitted, operation] = await Promise.all([
            this.getHead(root),
            this.exec(root, [
                "for-each-ref",
                "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track,nobracket)",
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ]),
            this.getStashes(root),
            this.countUncommitted(root),
            this.getOperation(root),
        ]);

        const local: LocalBranch[] = [];
        const remote: RemoteBranch[] = [];
        const tags: Tag[] = [];
        for (const line of out.split(/\r?\n/)) {
            if (!line) {
                continue;
            }
            const [ref, hash, peeled, upstream, track] = line.split(kFieldSep);
            if (ref.startsWith("refs/heads/")) {
                const branch: LocalBranch = {
                    name: ref.slice("refs/heads/".length),
                    hash,
                };
                if (upstream) {
                    branch.upstream = upstream;
                    if (track === "gone") {
                        branch.gone = true;
                    } else {
                        const ahead = /ahead (\d+)/.exec(track);
                        const behind = /behind (\d+)/.exec(track);
                        branch.ahead = ahead ? Number(ahead[1]) : 0;
                        branch.behind = behind ? Number(behind[1]) : 0;
                    }
                }
                local.push(branch);
            } else if (ref.startsWith("refs/remotes/")) {
                const name = ref.slice("refs/remotes/".length);
                if (name.endsWith("/HEAD")) {
                    continue;
                }
                remote.push({
                    name,
                    remote: name.slice(0, name.indexOf("/")),
                    hash,
                });
            } else if (ref.startsWith("refs/tags/")) {
                tags.push({
                    name: ref.slice("refs/tags/".length),
                    hash: peeled || hash,
                });
            }
        }
        return { ...headInfo, local, remote, tags, stashes, uncommitted, operation };
    }

    /** stash 列表，stash@{0} 在前 */
    async getStashes(root: string): Promise<Stash[]> {
        const exists = (
            await this.exec(root, ["rev-parse", "--verify", "-q", "refs/stash"], {
                allowExitCodes: [1],
            })
        ).trim();
        if (!exists) {
            return [];
        }
        // 不用 git stash list：它带 --first-parent，%P 只剩第一个父提交，拿不到未跟踪文件的提交
        const out = await this.exec(root, [
            "log",
            "--walk-reflogs",
            "--format=%H%x1f%P%x1f%gd%x1f%ct%x1f%gs%x1e",
            "refs/stash",
        ]);
        const stashes: Stash[] = [];
        for (let record of out.split(kRecordSep)) {
            record = record.replace(/^\s+/, "");
            if (!record) {
                continue;
            }
            const [hash, parents, ref, date, message] = record.split(kFieldSep);
            const [base, , untracked] = (parents ?? "").trim().split(" ");
            stashes.push({
                ref: ref.replace(/^refs\//, ""),
                hash,
                base,
                untracked: untracked || undefined,
                date: Number(date),
                message: message ?? "",
            });
        }
        return stashes;
    }

    /** 工作区和暂存区中有改动的文件数（含未跟踪；未跟踪目录按一项计） */
    async countUncommitted(root: string): Promise<number> {
        // 未跟踪的目录要展开到文件（all），与「未提交的改动」文件列表（ls-files --others）的计数一致；normal 会把整个目录算成 1 个
        const out = await this.exec(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
        const parts = out.split("\0");
        let count = 0;
        for (let i = 0; i < parts.length; i++) {
            const entry = parts[i];
            if (entry.length < 4) {
                continue;
            }
            count++;
            // 重命名/复制在 -z 下多跟一个原路径字段
            if (entry[0] === "R" || entry[0] === "C") {
                i++;
            }
        }
        return count;
    }

    /** 相对 HEAD 的全部未提交改动（暂存 + 未暂存 + 未跟踪），冲突文件状态为 U 并带冲突类型 */
    async getWorkingChanges(root: string): Promise<ChangedFile[]> {
        const [tracked, untracked, conflicts, status] = await Promise.all([
            this.exec(root, ["diff", "-M", "--name-status", "-z", "HEAD"]),
            this.exec(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
            this.getConflicts(root),
            this.exec(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]),
        ]);
        const staged = parseStagedStatus(status);
        // 与 HEAD 比较时冲突文件显示为 M 等状态，统一改标为 U
        const result = parseNameStatusZ(tracked).map((f): ChangedFile => {
            const kind = conflicts.get(f.path);
            if (kind) {
                return { status: "U", path: f.path, conflict: { kind } };
            }
            const s = staged.get(f.path);
            return s ? { ...f, staged: s } : f;
        });
        // diff HEAD 不一定列出全部冲突文件（如 HEAD 里没有的「对方新增」），补上漏掉的
        const listed = new Set(result.map((f) => f.path));
        for (const [p, kind] of conflicts) {
            if (!listed.has(p)) {
                result.push({ status: "U", path: p, conflict: { kind } });
            }
        }
        for (const p of untracked.split("\0")) {
            if (p) {
                result.push({ status: "A", path: p, untracked: true });
            }
        }
        return result;
    }

    /**
     * 未解决的冲突文件及冲突类型，按暂存区里存在的阶段判断：
     * 1 = 共同祖先，2 = ours，3 = theirs。
     */
    async getConflicts(root: string): Promise<Map<string, ConflictKind>> {
        // 每条为「<mode> <hash> <stage>\t<path>」
        const out = await this.exec(root, ["ls-files", "--unmerged", "-z"]);
        const stages = new Map<string, Set<string>>();
        for (const entry of out.split("\0")) {
            const tab = entry.indexOf("\t");
            if (tab < 0) {
                continue;
            }
            const stage = entry.slice(0, tab).split(" ")[2];
            const p = entry.slice(tab + 1);
            let set = stages.get(p);
            if (!set) {
                set = new Set();
                stages.set(p, set);
            }
            set.add(stage);
        }
        const result = new Map<string, ConflictKind>();
        for (const [p, s] of stages) {
            const base = s.has("1");
            const ours = s.has("2");
            const theirs = s.has("3");
            result.set(
                p,
                ours && theirs
                    ? base
                        ? "bothModified"
                        : "bothAdded"
                    : ours
                      ? base
                          ? "deletedByThem"
                          : "addedByUs"
                      : theirs
                        ? base
                            ? "deletedByUs"
                            : "addedByThem"
                        : "bothDeleted"
            );
        }
        return result;
    }

    /** 检测进行中的合并 / 变基 / Cherry-pick / Revert */
    async getOperation(root: string): Promise<Operation | undefined> {
        const gitDir = (await this.exec(root, ["rev-parse", "--absolute-git-dir"])).trim();
        const read = (name: string) =>
            fs.readFile(path.join(gitDir, name), "utf8").then(
                (s) => s.trim(),
                () => undefined
            );
        const exists = (name: string) =>
            fs.access(path.join(gitDir, name)).then(
                () => true,
                () => false
            );

        let operation: Operation | undefined;
        const rebaseDir = (await exists("rebase-merge"))
            ? "rebase-merge"
            : (await exists("rebase-apply")) && !(await exists("rebase-apply/applying"))
              ? "rebase-apply"
              : undefined;
        if (rebaseDir) {
            const [headName, onto, step, total] = await Promise.all([
                read(`${rebaseDir}/head-name`),
                read(`${rebaseDir}/onto`),
                read(rebaseDir === "rebase-merge" ? "rebase-merge/msgnum" : "rebase-apply/next"),
                read(rebaseDir === "rebase-merge" ? "rebase-merge/end" : "rebase-apply/last"),
            ]);
            const branch = headName?.replace(/^refs\/heads\//, "");
            operation = {
                kind: "rebase",
                conflicts: 0,
                progress: step && total ? `${step}/${total}` : undefined,
                detail: branch && onto ? `${branch} → ${onto.slice(0, 8)}` : undefined,
            };
        } else if (await exists("MERGE_HEAD")) {
            const message = await read("MERGE_MSG");
            operation = { kind: "merge", conflicts: 0, detail: message?.split(/\r?\n/)[0] };
        } else if (await exists("CHERRY_PICK_HEAD")) {
            const hash = await read("CHERRY_PICK_HEAD");
            operation = { kind: "cherryPick", conflicts: 0, detail: hash?.slice(0, 8) };
        } else if (await exists("REVERT_HEAD")) {
            const hash = await read("REVERT_HEAD");
            operation = { kind: "revert", conflicts: 0, detail: hash?.slice(0, 8) };
        }
        if (!operation) {
            return undefined;
        }
        // 与文件列表用同一个来源，两处的冲突数才对得上
        operation.conflicts = (await this.getConflicts(root)).size;
        return operation;
    }

    /**
     * 分页读取提交列表。多读一条用来判断是否还有下一页。
     * 文本过滤是完整/前缀哈希时，只返回该提交。
     */
    async getLog(
        root: string,
        filter: LogFilter,
        skip: number,
        max: number,
        hasHead: boolean
    ): Promise<{ commits: Commit[]; hasMore: boolean }> {
        const text = filter.text.trim();
        if (/^[0-9a-f]{4,40}$/i.test(text)) {
            const hash = (
                await this.exec(
                    root,
                    ["rev-parse", "--verify", "-q", `${text}^{commit}`],
                    { allowExitCodes: [1, 128] }
                )
            ).trim();
            if (hash) {
                if (skip > 0) {
                    return { commits: [], hasMore: false };
                }
                const commits = parseLog(
                    await this.exec(root, [
                        "log",
                        "-n",
                        "1",
                        `--format=${kLogFormat}`,
                        hash,
                    ])
                );
                return { commits, hasMore: false };
            }
        }

        const pathFilter = filter.path.trim();
        // --follow 与 --skip 同用时结果不可靠，改为取到「已加载数 + 一页」再截取
        const follow = filter.follow && !!pathFilter;
        const args = [
            "log",
            "--date-order",
            // 单个文件的历史同时取每个提交里该文件的路径（跟踪改名后，旧提交里是旧路径）
            ...(follow ? [`--format=${kLogFormatWithFiles}`, "--name-status", "-z"] : [`--format=${kLogFormat}`]),
            ...(follow ? [] : [`--skip=${skip}`]),
            "-n",
            String(follow ? skip + max + 1 : max + 1),
        ];
        if (text) {
            args.push("--fixed-strings", "-i", `--grep=${text}`);
        }
        if (filter.author.trim()) {
            args.push("-i", `--author=${filter.author.trim()}`);
        }
        if (filter.since) {
            args.push(`--since=${filter.since} 00:00:00`);
        }
        if (filter.until) {
            args.push(`--until=${filter.until} 23:59:59`);
        }
        if (follow) {
            args.push("--follow");
        } else if (pathFilter) {
            // 开启父提交改写，让按路径过滤时的图仍然连贯
            args.push("--parents");
        }

        const revs = filter.branches.filter((b) => b && !b.startsWith("-"));
        if (revs.length > 0) {
            args.push(...revs);
        } else {
            args.push("--branches", "--remotes", "--tags");
            if (hasHead) {
                args.push("HEAD");
            }
        }
        args.push("--");
        if (pathFilter) {
            args.push(pathFilter);
        }

        const out = await this.exec(root, args);
        let commits = follow ? parseLogWithFiles(out) : parseLog(out);
        if (follow) {
            commits = commits.slice(skip);
        }
        const hasMore = commits.length > max;
        if (hasMore) {
            commits.length = max;
        }
        return { commits, hasMore };
    }

    async getCommitDetails(root: string, hash: string): Promise<CommitDetails> {
        const out = await this.exec(root, [
            "show",
            "-s",
            "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B",
            hash,
        ]);
        const [h, parents, an, ae, at, cn, ce, ct, ...body] =
            out.split(kFieldSep);
        return {
            hash: h,
            parents: parents ? parents.split(" ") : [],
            author: an,
            email: ae,
            authorDate: Number(at),
            committer: cn,
            committerEmail: ce,
            commitDate: Number(ct),
            body: body.join(kFieldSep).trim(),
        };
    }

    /** from 为空树时列出 to 的全部文件（根提交）。 */
    async getChangedFiles(
        root: string,
        from: string,
        to: string
    ): Promise<ChangedFile[]> {
        const out = await this.exec(root, [
            "diff-tree",
            "-r",
            "-z",
            "-M",
            "--name-status",
            "--no-commit-id",
            from || kEmptyTree,
            to,
        ]);
        return parseNameStatusZ(out);
    }

    /** 包含该提交的本地/远程分支 */
    async getContainedIn(root: string, hash: string): Promise<string[]> {
        const out = await this.exec(root, [
            "for-each-ref",
            `--contains=${hash}`,
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ]);
        return out
            .split(/\r?\n/)
            .filter((r) => r && !r.endsWith("/HEAD"))
            .map((r) =>
                r.startsWith("refs/heads/")
                    ? r.slice("refs/heads/".length)
                    : r.slice("refs/remotes/".length)
            );
    }

    /** 读取某个版本的文件内容；版本为空或文件不存在时返回空内容。 */
    async showFile(root: string, ref: string, file: string): Promise<Buffer> {
        if (!ref) {
            return Buffer.alloc(0);
        }
        try {
            return await this.execBuffer(root, ["show", `${ref}:${file}`]);
        } catch {
            return Buffer.alloc(0);
        }
    }

    /**
     * 文件在两个版本之间的逐行差异，带全文上下文（供面板内嵌对比，折叠由 webview 处理）。
     * ref 为空表示该侧不存在（新增 / 删除的文件），此时整个文件都是新增 / 删除行。
     */
    async getFileDiff(root: string, leftRef: string, leftPath: string, rightRef: string, rightPath: string): Promise<FileDiff> {
        if (!leftRef || !rightRef) {
            const buf = await this.showFile(root, leftRef || rightRef, leftRef ? leftPath : rightPath);
            return wholeFileDiff(buf, leftRef ? "-" : "+");
        }
        const out = await this.execBuffer(root, [
            "diff",
            "--no-color",
            "--no-ext-diff",
            `--unified=${kFullContext}`,
            `${leftRef}:${leftPath}`,
            `${rightRef}:${rightPath}`,
        ]);
        if (out.length > kMaxDiffBytes) {
            return { lines: [], tooLarge: true };
        }
        const text = out.toString("utf8");
        const lines = parseUnifiedDiff(text);
        if (lines) {
            return { lines };
        }
        if (/^Binary files /m.test(text)) {
            return { lines: [], binary: true };
        }
        // 内容相同（如只改了文件权限）：没有差异块，整个文件都是未改动行
        return wholeFileDiff(await this.showFile(root, rightRef, rightPath), " ");
    }

    async countCommits(root: string, range: string): Promise<number> {
        const out = await this.exec(root, ["rev-list", "--count", range]);
        return Number(out.trim());
    }

    async isValidTagName(root: string, name: string): Promise<boolean> {
        try {
            await this.exec(root, ["check-ref-format", `refs/tags/${name}`]);
            return !name.startsWith("-");
        } catch {
            return false;
        }
    }

    async remotes(root: string): Promise<string[]> {
        return (await this.exec(root, ["remote"])).split(/\r?\n/).filter(Boolean);
    }

    async isValidBranchName(root: string, name: string): Promise<boolean> {
        try {
            await this.exec(root, ["check-ref-format", "--branch", name]);
            return !name.startsWith("-");
        } catch {
            return false;
        }
    }
}

const kLogFormat = "%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e";

export function parseLog(out: string): Commit[] {
    const commits: Commit[] = [];
    for (let record of out.split(kRecordSep)) {
        record = record.replace(/^\s+/, "");
        if (!record) {
            continue;
        }
        const [hash, parents, author, email, date, subject] =
            record.split(kFieldSep);
        if (!hash) {
            continue;
        }
        commits.push({
            hash,
            parents: parents ? parents.trim().split(" ").filter(Boolean) : [],
            author,
            email,
            date: Number(date),
            subject: subject ?? "",
        });
    }
    return commits;
}

/** 与 kLogFormat 字段相同，记录分隔符放在开头，后面跟 --name-status -z 的输出 */
const kLogFormatWithFiles = "%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s";

/**
 * 解析 `git log --follow --name-status -z --format=kLogFormatWithFiles`。
 * 每条记录：头部字段 NUL 换行 状态 NUL 路径 [NUL 新路径] NUL；合并提交可能没有改动记录。
 */
export function parseLogWithFiles(out: string): Commit[] {
    const commits: Commit[] = [];
    for (const record of out.split(kRecordSep)) {
        const end = record.indexOf("\0");
        const header = end < 0 ? record : record.slice(0, end);
        const [commit] = parseLog(header);
        if (!commit) {
            continue;
        }
        if (end >= 0) {
            const [file] = parseNameStatusZ(record.slice(end + 1).replace(/^\s+/, ""));
            if (file) {
                commit.path = file.path;
            }
        }
        commits.push(commit);
    }
    return commits;
}

/**
 * 从 git status --porcelain=v1 -z 的输出里取每个文件的暂存状态（key 为当前路径）。
 * 每条为「XY 路径」，X 是暂存区相对 HEAD、Y 是工作区相对暂存区；重命名 / 复制多跟一个原路径字段。
 * X 有改动且 Y 没有 → 全部已暂存；X、Y 都有改动 → 部分暂存。冲突（含 U 或 AA / DD）不计。
 */
export function parseStagedStatus(out: string): Map<string, "full" | "partial"> {
    const result = new Map<string, "full" | "partial">();
    const parts = out.split("\0");
    for (let i = 0; i < parts.length; i++) {
        const entry = parts[i];
        if (entry.length < 4) {
            continue;
        }
        const x = entry[0];
        const y = entry[1];
        if (x === "R" || x === "C") {
            i++;
        }
        if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
            continue;
        }
        if (x !== " " && x !== "?" && x !== "!") {
            result.set(entry.slice(3), y === " " ? "full" : "partial");
        }
    }
    return result;
}

export function parseNameStatusZ(out: string): ChangedFile[] {
    const parts = out.split("\0");
    const files: ChangedFile[] = [];
    let i = 0;
    while (i < parts.length) {
        const status = parts[i];
        if (!status) {
            i++;
            continue;
        }
        const code = status[0] as FileStatus;
        if (code === "R" || code === "C") {
            files.push({ status: code, oldPath: parts[i + 1], path: parts[i + 2] });
            i += 3;
        } else {
            files.push({ status: code, path: parts[i + 1] });
            i += 2;
        }
    }
    return files;
}
