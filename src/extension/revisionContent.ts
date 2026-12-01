import * as vscode from "vscode";
import type { Git } from "./git";

/**
 * 只读的「某版本文件内容」，供 vscode.diff 左右两侧使用。
 * URI 形如 gitpanel-rev:/src/a.ts?{"root":"d:\\www\\x","ref":"abc123"}
 * path 部分保留文件名和扩展名，让编辑器按语言高亮、标签页显示文件名。
 */
export const kRevisionScheme = "gitpanel-rev";

interface RevisionQuery {
    root: string;
    ref: string;
}

export function revisionUri(root: string, ref: string, file: string): vscode.Uri {
    const query: RevisionQuery = { root, ref };
    return vscode.Uri.from({
        scheme: kRevisionScheme,
        path: "/" + file.replace(/\\/g, "/"),
        query: JSON.stringify(query),
    });
}

/** 版本 URI 对应的工作区文件（文件可能已被改名或删除） */
export function workingUriOf(uri: vscode.Uri): vscode.Uri {
    const { root } = JSON.parse(uri.query) as RevisionQuery;
    return vscode.Uri.joinPath(vscode.Uri.file(root), uri.path);
}

/** Git Panel 上一次打开的 diff 标签（左右两侧 URI） */
let lastDiff: { original: string; modified: string } | undefined;

function findDiffTab(original: string, modified: string): vscode.Tab | undefined {
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (
                tab.input instanceof vscode.TabInputTextDiff &&
                tab.input.original.toString() === original &&
                tab.input.modified.toString() === modified
            ) {
                return tab;
            }
        }
    }
    return undefined;
}

/**
 * 打开 Git Panel 的 diff，并关掉它上一次打开的 diff 标签，编辑器里始终只占一个标签。
 * 不依赖预览标签：关闭了 workbench.editor.enablePreview 时预览不生效，每次都会多出一个标签。
 * 上一个标签被固定（Pin）或右侧工作区文件有未保存的修改时保留不关。
 */
export async function openPanelDiff(
    left: vscode.Uri,
    right: vscode.Uri,
    title: string,
    options: vscode.TextDocumentShowOptions = {}
): Promise<void> {
    const previous = lastDiff;
    const current = { original: left.toString(), modified: right.toString() };
    await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true, ...options });
    lastDiff = current;
    if (!previous || (previous.original === current.original && previous.modified === current.modified)) {
        return;
    }
    const tab = findDiffTab(previous.original, previous.modified);
    if (tab && !tab.isPinned && !tab.isDirty) {
        await vscode.window.tabGroups.close(tab, true);
    }
}

export class RevisionContentProvider implements vscode.TextDocumentContentProvider {
    constructor(private readonly git: Git) {}

    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const { root, ref } = JSON.parse(uri.query) as RevisionQuery;
        const buffer = await this.git.showFile(root, ref, uri.path.replace(/^\//, ""));
        return buffer.toString("utf8");
    }
}
