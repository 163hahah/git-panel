import * as vscode from "vscode";
import type { GitRepository } from "./gitApi";

/**
 * 用其他扩展的 AI 生成提交信息：Copilot、通义灵码、GitLens。三者都把结果写进 VS Code 源代码管理的提交输入框，
 * 面板再从输入框同步过来；三者都是「暂存区有改动时只看暂存区，否则看全部改动」，调用前由调用方先暂存勾选的文件。
 *
 * 设置 gitPanel.commitMessageAI：auto 时按 Copilot → 通义灵码 → GitLens 依次尝试，优先用上次成功的（跨工作区记住），
 * 前一个没生成出内容就换下一个；指定某一个时只用它。
 */
export type CommitAi = "copilot" | "lingma" | "gitlens";
type CommitAiSetting = "auto" | CommitAi;

const kOrder: CommitAi[] = ["copilot", "lingma", "gitlens"];
/** globalState 里记住的上次成功的 AI */
const kLastKey = "gitPanel.commitMessageAI.last";

interface CommitAiInfo {
    label: string;
    command: string;
    /** 第三方扩展的 id；Copilot 是 VS Code 内置的，按命令是否已注册判断 */
    extension?: string;
    /** 不可用时告诉用户怎么开通 */
    setup: string;
    /** 生成结果写进 repo.inputBox 才算成功；返回是否生成了内容。token 取消（面板点了停止）时尽快结束 */
    run(repo: GitRepository, onChange: () => void, token: vscode.CancellationToken): Promise<boolean>;
}

const kAis: Record<CommitAi, CommitAiInfo> = {
    copilot: {
        label: "Copilot",
        command: "github.copilot.git.generateCommitMessage",
        setup: "登录 GitHub Copilot",
        // 命令会等生成结束；成功时覆盖输入框，失败或取消时不动它。第三个参数是取消令牌
        async run(repo, _onChange, token) {
            const before = repo.inputBox.value;
            await vscode.commands.executeCommand(this.command, repo.rootUri, undefined, token);
            return !!repo.inputBox.value.trim() && repo.inputBox.value !== before;
        },
    },
    lingma: {
        label: "通义灵码",
        command: "tongyi.command.generateCommitMessage",
        extension: "alibaba-cloud.tongyi-lingma",
        setup: "登录通义灵码",
        // 命令只是启动生成；点了停止时让通义灵码中止
        async run(repo, onChange, token) {
            const before = repo.inputBox.value;
            const abort = () => void vscode.commands.executeCommand("tongyi.command.abort.generateCommitMessage").then(undefined, () => undefined);
            const sub = token.onCancellationRequested(abort);
            try {
                return await waitLingma(repo, before, onChange, token, abort);
            } finally {
                sub.dispose();
            }
        },
    },
    gitlens: {
        label: "GitLens",
        command: "gitlens.ai.generateCommitMessage",
        extension: "eamodio.gitlens",
        setup: "在 GitLens 里配置 AI 来源（命令「GitLens: Switch AI Provider/Model...」）",
        // GitLens 会把输入框已有内容当提示、结果接在后面；先清空，和另外两个一样是覆盖。
        // 它不接受外部取消，点了停止只能等它结束，再由调用方恢复原内容
        async run(repo, onChange) {
            repo.inputBox.value = "";
            onChange();
            await vscode.commands.executeCommand(this.command, { repoPath: repo.rootUri });
            return !!repo.inputBox.value.trim();
        },
    },
};

/**
 * 等通义灵码流式写完：命令只是启动生成，结果先清空再流式写进输入框，没有结束通知，内容出现后 3 秒不再变化即视为生成完。
 */
async function waitLingma(
    repo: GitRepository,
    before: string,
    onChange: () => void,
    token: vscode.CancellationToken,
    abort: () => void
): Promise<boolean> {
    await vscode.commands.executeCommand(kAis.lingma.command, { rootUri: repo.rootUri });
    const start = Date.now();
    let last = repo.inputBox.value;
    let lastChange = start;
    let started = false;
    for (;;) {
        await new Promise((r) => setTimeout(r, 200));
        const value = repo.inputBox.value;
        const now = Date.now();
        if (value !== last) {
            last = value;
            lastChange = now;
            onChange();
        }
        if (!started && value.trim() && value !== before) {
            started = true;
        }
        if (token.isCancellationRequested) {
            return false;
        }
        if (!started && now - start > 15000) {
            // 没登录、没有改动等情况通义灵码会自己提示；万一它还在跑，停掉，免得之后覆盖输入框
            abort();
            return false;
        }
        if ((started && now - lastChange > 3000) || now - start > 120000) {
            return started;
        }
    }
}

function setting(): CommitAiSetting {
    const value = vscode.workspace.getConfiguration("gitPanel").get<string>("commitMessageAI", "auto");
    return value === "auto" || value in kAis ? (value as CommitAiSetting) : "auto";
}

/** 已安装并启用的 AI，按默认顺序 */
async function installedAis(): Promise<CommitAi[]> {
    const commands = new Set(await vscode.commands.getCommands(true));
    return kOrder.filter((id) => {
        const ai = kAis[id];
        if (!ai.extension) {
            return commands.has(ai.command);
        }
        if (!vscode.extensions.getExtension(ai.extension)) {
            return false;
        }
        return id !== "gitlens" || vscode.workspace.getConfiguration("gitlens").get<boolean>("ai.enabled", true) !== false;
    });
}

/** 这次要依次尝试的 AI */
async function tryOrder(state: vscode.Memento): Promise<CommitAi[]> {
    const want = setting();
    const installed = await installedAis();
    if (want !== "auto") {
        return installed.includes(want) ? [want] : [];
    }
    const last = state.get<CommitAi>(kLastKey);
    return last && installed.includes(last) ? [last, ...installed.filter((id) => id !== last)] : installed;
}

/** 正在进行的生成，面板点停止时取消 */
let running: vscode.CancellationTokenSource | undefined;

/** 面板点了停止：取消正在进行的生成（GitLens 不支持外部取消，只能等它结束后丢掉结果） */
export function cancelCommitAi(): void {
    running?.cancel();
}
/** ✨ 按钮提示里显示的「将用哪个生成」；空字符串表示没有可用的 */
export async function commitAiLabel(state: vscode.Memento): Promise<string> {
    const [first] = await tryOrder(state);
    return first ? kAis[first].label : "";
}

/**
 * 依次尝试生成提交信息，返回成功的那个；都失败时恢复输入框原来的内容并提示。
 * onChange：输入框内容可能变了（流式生成中、清空、恢复），调用方据此同步给面板。
 */
export async function generateCommitMessageWithAi(repo: GitRepository, state: vscode.Memento, onChange: () => void): Promise<CommitAi | undefined> {
    const want = setting();
    const order = await tryOrder(state);
    if (!order.length) {
        void vscode.window.showWarningMessage(
            want === "auto"
                ? "没有找到可用的 AI 来生成提交信息：可以登录 GitHub Copilot，或安装通义灵码 / GitLens。"
                : `设置里指定用 ${kAis[want].label} 生成提交信息，但它没有安装或已停用。可在面板 ✨ 按钮上右键改成「自动」。`
        );
        return undefined;
    }
    const draft = repo.inputBox.value;
    const cts = new vscode.CancellationTokenSource();
    running?.cancel();
    running = cts;
    try {
        for (const id of order) {
            let ok = false;
            try {
                ok = await kAis[id].run(repo, onChange, cts.token);
            } catch (e) {
                console.error(`用 ${kAis[id].label} 生成提交信息失败`, e);
            }
            if (ok && !cts.token.isCancellationRequested) {
                await state.update(kLastKey, id);
                return id;
            }
            if (repo.inputBox.value !== draft) {
                repo.inputBox.value = draft;
                onChange();
            }
            if (cts.token.isCancellationRequested) {
                // 用户点了停止：恢复原内容，不再换下一个，也不提示
                return undefined;
            }
        }
    } finally {
        if (running === cts) {
            running = undefined;
        }
        cts.dispose();
    }
    const tried = order.map((id) => kAis[id]);
    void vscode.window.showWarningMessage(
        `AI 没有生成提交信息（已尝试：${tried.map((ai) => ai.label).join("、")}）。可以：${tried.map((ai) => ai.setup).join("；")}。`
    );
    return undefined;
}

/** ✨ 右键：选择用哪个 AI，写入用户设置 */
export async function pickCommitAi(): Promise<void> {
    const current = setting();
    const installed = await installedAis();
    type Item = vscode.QuickPickItem & { id: CommitAiSetting };
    const options: Item[] = [
        { id: "auto", label: "自动", description: `按 ${kOrder.map((id) => kAis[id].label).join(" → ")} 依次尝试，优先用上次成功的` },
        ...kOrder.map((id): Item => ({ id, label: kAis[id].label, description: installed.includes(id) ? "" : "未安装或已停用" })),
    ];
    const items = options.map((item): Item => ({ ...item, label: `${item.id === current ? "$(check)" : "$(blank)"} ${item.label}` }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: "用哪个 AI 生成提交信息" });
    if (pick && pick.id !== current) {
        await vscode.workspace.getConfiguration("gitPanel").update("commitMessageAI", pick.id, vscode.ConfigurationTarget.Global);
    }
}
