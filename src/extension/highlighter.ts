import { promises as fs } from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { loadWASM, OnigScanner, OnigString } from "vscode-oniguruma";
import { INITIAL, parseRawGrammar, Registry, type IGrammar, type IRawTheme, type StateStack } from "vscode-textmate";
import type { FileDiff } from "../shared/protocol";

/**
 * 内嵌对比的语法高亮：用 VS Code 编辑器同款引擎（vscode-textmate + oniguruma），
 * 语法规则取已安装扩展（含内置扩展）贡献的 TextMate 语法，配色取当前颜色主题，
 * 所以颜色与编辑器一致（语言服务提供的语义高亮除外）。
 */

/** 文件超过这么多行或字符时不高亮，避免卡顿 */
const kMaxLines = 5000;
const kMaxChars = 1024 * 1024;
/** 单行超过这么长不着色（同 VS Code 的 editor.maxTokenizationLineLength 思路） */
const kMaxLineLength = 5000;
/** 一次着色（新旧两个版本合计）的时间预算，超时后剩余行不着色 */
const kTimeBudgetMs = 1500;

/** token 元数据里的字体样式与前景色（见 vscode-textmate 的 EncodedTokenAttributes） */
const kFontStyleOffset = 11;
const kForegroundOffset = 15;
const kFontItalic = 1;
const kFontBold = 2;
const kFontUnderline = 4;
const kFontStrikethrough = 8;

/** editor.tokenColorCustomizations 里简写键对应的 scope（与 VS Code 一致） */
const kCustomizationScopes: Record<string, string[]> = {
    comments: ["comment", "punctuation.definition.comment"],
    strings: ["string", "meta.embedded.assembly"],
    keywords: ["keyword - keyword.operator", "keyword.control", "storage", "storage.type"],
    numbers: ["constant.numeric"],
    types: ["entity.name.type", "entity.name.class", "support.type", "support.class"],
    functions: ["entity.name.function", "support.function"],
    variables: ["variable", "entity.name.variable"],
};

type ThemeSetting = IRawTheme["settings"][number];

interface GrammarInfo {
    scopeName: string;
    file: string;
    language?: string;
    injectTo?: string[];
}

interface LanguageIndex {
    grammars: Map<string, GrammarInfo>;
    /** languageId → 语法的 scopeName */
    languageScopes: Map<string, string>;
    /** 扩展名（小写，含点，如 .ts、.d.ts） → languageId */
    extensions: Map<string, string>;
    /** 文件名（小写） → languageId */
    filenames: Map<string, string>;
    /** scopeName → 注入到它的语法 */
    injections: Map<string, string[]>;
}

/** 去掉 JSONC 的注释和尾逗号（主题文件常带注释） */
function parseJsonc(text: string): any {
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            out += c;
            if (c === "\\") {
                out += text[++i] ?? "";
            } else if (c === '"') {
                inString = false;
            }
        } else if (c === '"') {
            inString = true;
            out += c;
        } else if (c === "/" && text[i + 1] === "/") {
            while (i < text.length && text[i] !== "\n") {
                i++;
            }
            out += "\n";
        } else if (c === "/" && text[i + 1] === "*") {
            i = text.indexOf("*/", i + 2);
            if (i < 0) {
                break;
            }
            i++;
        } else {
            out += c;
        }
    }
    return JSON.parse(out.replace(/^﻿/, "").replace(/,(\s*[}\]])/g, "$1"));
}

function buildLanguageIndex(): LanguageIndex {
    const index: LanguageIndex = {
        grammars: new Map(),
        languageScopes: new Map(),
        extensions: new Map(),
        filenames: new Map(),
        injections: new Map(),
    };
    for (const ext of vscode.extensions.all) {
        const contributes = ext.packageJSON?.contributes;
        for (const lang of contributes?.languages ?? []) {
            for (const e of lang.extensions ?? []) {
                if (typeof e === "string" && !index.extensions.has(e.toLowerCase())) {
                    index.extensions.set(e.toLowerCase(), lang.id);
                }
            }
            for (const f of lang.filenames ?? []) {
                if (typeof f === "string" && !index.filenames.has(f.toLowerCase())) {
                    index.filenames.set(f.toLowerCase(), lang.id);
                }
            }
        }
        for (const g of contributes?.grammars ?? []) {
            if (!g.scopeName || !g.path) {
                continue;
            }
            const info: GrammarInfo = {
                scopeName: g.scopeName,
                file: path.join(ext.extensionPath, g.path),
                language: g.language,
                injectTo: g.injectTo,
            };
            index.grammars.set(g.scopeName, info);
            if (g.language && !index.languageScopes.has(g.language)) {
                index.languageScopes.set(g.language, g.scopeName);
            }
            for (const target of g.injectTo ?? []) {
                index.injections.set(target, [...(index.injections.get(target) ?? []), g.scopeName]);
            }
        }
    }
    return index;
}

/** 按文件名判断语言：files.associations 的简单写法优先，其次扩展贡献的文件名 / 最长扩展名 */
function languageOf(index: LanguageIndex, filePath: string): string | undefined {
    const base = path.basename(filePath).toLowerCase();
    const associations = vscode.workspace.getConfiguration("files").get<Record<string, string>>("associations") ?? {};
    for (const [pattern, lang] of Object.entries(associations)) {
        const p = pattern.toLowerCase();
        if (p === base || (p.startsWith("*.") && !p.includes("/") && base.endsWith(p.slice(1)))) {
            return lang;
        }
    }
    const byName = index.filenames.get(base);
    if (byName) {
        return byName;
    }
    let best: string | undefined;
    let bestLength = 0;
    for (const [ext, lang] of index.extensions) {
        if (ext.length > bestLength && base.endsWith(ext)) {
            best = lang;
            bestLength = ext.length;
        }
    }
    return best;
}

/** 当前生效的颜色主题名（开启「跟随系统明暗」时取对应的首选主题） */
function activeThemeName(): string {
    const config = vscode.workspace.getConfiguration("workbench");
    if (vscode.workspace.getConfiguration("window").get<boolean>("autoDetectColorScheme")) {
        const kind = vscode.window.activeColorTheme.kind;
        const dark = kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast;
        const preferred = config.get<string>(dark ? "preferredDarkColorTheme" : "preferredLightColorTheme");
        if (preferred) {
            return preferred;
        }
    }
    return config.get<string>("colorTheme") ?? "Default Dark Modern";
}

/** 设置里的旧版内置主题名 → 现在的主题 id（与 VS Code 自己的迁移一致） */
const kLegacyThemeNames: Record<string, string> = {
    "Default Dark Modern": "Dark Modern",
    "Default Light Modern": "Light Modern",
    "Default Dark+": "Dark+",
    "Default Light+": "Light+",
};

function findThemeFile(name: string): string | undefined {
    const names = [name, kLegacyThemeNames[name]].filter(Boolean);
    for (const ext of vscode.extensions.all) {
        for (const t of ext.packageJSON?.contributes?.themes ?? []) {
            if (t.path && (names.includes(t.id) || names.includes(t.label))) {
                return path.join(ext.extensionPath, t.path);
            }
        }
    }
    return undefined;
}

/** 读取主题文件（含 include 链），返回 tokenColors 与 colors；tokenColors 可以是 .tmTheme 文件 */
async function readThemeFile(file: string, depth = 0): Promise<{ settings: ThemeSetting[]; colors: Record<string, string> }> {
    const text = await fs.readFile(file, "utf8");
    if (!file.toLowerCase().endsWith(".json")) {
        // .tmTheme（plist）：与语法文件同一种格式，借用语法解析器读出 settings
        return { settings: ((parseRawGrammar(text, file) as any).settings ?? []) as ThemeSetting[], colors: {} };
    }
    const json = parseJsonc(text);
    let settings: ThemeSetting[] = [];
    let colors: Record<string, string> = {};
    if (typeof json.include === "string" && depth < 10) {
        const base = await readThemeFile(path.join(path.dirname(file), json.include), depth + 1);
        settings = base.settings;
        colors = base.colors;
    }
    if (Array.isArray(json.tokenColors)) {
        settings = [...settings, ...json.tokenColors];
    } else if (typeof json.tokenColors === "string") {
        const tm = await readThemeFile(path.join(path.dirname(file), json.tokenColors), depth + 1);
        settings = [...settings, ...tm.settings];
    }
    return { settings, colors: { ...colors, ...(json.colors ?? {}) } };
}

/** 用户的 editor.tokenColorCustomizations（全局与「[主题名]」两层） */
function customizationRules(themeName: string): ThemeSetting[] {
    const all = vscode.workspace.getConfiguration("editor").get<Record<string, any>>("tokenColorCustomizations") ?? {};
    const rules: ThemeSetting[] = [];
    const add = (obj: Record<string, any> | undefined) => {
        if (!obj || typeof obj !== "object") {
            return;
        }
        for (const [key, scopes] of Object.entries(kCustomizationScopes)) {
            const v = obj[key];
            if (typeof v === "string") {
                rules.push({ scope: scopes, settings: { foreground: v } });
            } else if (v && typeof v === "object") {
                rules.push({ scope: scopes, settings: { foreground: v.foreground, fontStyle: v.fontStyle } });
            }
        }
        if (Array.isArray(obj.textMateRules)) {
            rules.push(...obj.textMateRules);
        }
    };
    add(all);
    add(all[`[${themeName}]`]);
    return rules;
}

let onigLoaded: Promise<void> | undefined;

/** oniguruma 的 WASM 在整个扩展进程里只能加载一次 */
function loadOniguruma(): Promise<void> {
    onigLoaded ??= fs
        .readFile(require.resolve("vscode-oniguruma/release/onig.wasm"))
        .then((wasm) => loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength)));
    return onigLoaded;
}

export class Highlighter {
    private index?: LanguageIndex;
    private registry?: Registry;
    private themeReady?: Promise<void>;
    /** 样式表：key 为「前景色下标|字体样式」，值为下标；换主题时清空 */
    private styleIds = new Map<string, number>();
    private styles: string[] = [];

    /** 颜色主题或配色自定义变了：重新读主题，样式表从头编号 */
    resetTheme(): void {
        this.themeReady = undefined;
        this.styleIds = new Map();
        this.styles = [];
    }

    /** 安装 / 卸载了扩展：语法与主题都重新收集 */
    resetAll(): void {
        this.index = undefined;
        this.registry = undefined;
        this.resetTheme();
    }

    /**
     * 给内嵌对比加上语法高亮（diff.hl / diff.hlStyles）。识别不出语言、没有语法或文件太大时不加，静默跳过。
     */
    async highlight(filePath: string, diff: FileDiff): Promise<void> {
        if (!diff.lines.length || diff.lines.length > kMaxLines * 2) {
            return;
        }
        let chars = 0;
        const oldLines: string[] = [];
        const newLines: string[] = [];
        for (const l of diff.lines) {
            chars += l.length;
            const text = l.slice(1);
            if (l[0] !== "+") {
                oldLines.push(text);
            }
            if (l[0] !== "-") {
                newLines.push(text);
            }
        }
        if (chars > kMaxChars || Math.max(oldLines.length, newLines.length) > kMaxLines) {
            return;
        }
        const grammar = await this.grammarFor(filePath);
        if (!grammar) {
            return;
        }
        const colorMap = this.registry!.getColorMap();
        const deadline = Date.now() + kTimeBudgetMs;
        diff.hl = {
            old: this.tokenize(grammar, oldLines, colorMap, deadline),
            new: this.tokenize(grammar, newLines, colorMap, deadline),
        };
        diff.hlStyles = [...this.styles];
    }

    /**
     * 合并窗口：几份完整的文本分别着色（各自从文件开头算起）。识别不出语言、没有语法或文件太大时返回 undefined。
     */
    async highlightTexts(filePath: string, docs: string[][]): Promise<{ hl: number[][][]; styles: string[] } | undefined> {
        const chars = docs.reduce((sum, d) => sum + d.reduce((n, l) => n + l.length, 0), 0);
        if (docs.some((d) => d.length > kMaxLines) || chars > kMaxChars * 2) {
            return undefined;
        }
        const grammar = await this.grammarFor(filePath);
        if (!grammar) {
            return undefined;
        }
        const colorMap = this.registry!.getColorMap();
        const deadline = Date.now() + kTimeBudgetMs * 2;
        const hl = docs.map((d) => this.tokenize(grammar, d, colorMap, deadline));
        return { hl, styles: [...this.styles] };
    }

    private async grammarFor(filePath: string): Promise<IGrammar | undefined> {
        await loadOniguruma();
        const index = (this.index ??= buildLanguageIndex());
        const language = languageOf(index, filePath);
        const scopeName = language && index.languageScopes.get(language);
        if (!scopeName) {
            return undefined;
        }
        this.registry ??= new Registry({
            onigLib: Promise.resolve({
                createOnigScanner: (sources: string[]) => new OnigScanner(sources),
                createOnigString: (s: string) => new OnigString(s),
            }),
            loadGrammar: async (scope) => {
                const info = index.grammars.get(scope);
                if (!info) {
                    return null;
                }
                return parseRawGrammar(await fs.readFile(info.file, "utf8"), info.file);
            },
            getInjections: (scope) => index.injections.get(scope),
        });
        this.themeReady ??= this.loadTheme();
        await this.themeReady;
        return (await this.registry.loadGrammar(scopeName)) ?? undefined;
    }

    private async loadTheme(): Promise<void> {
        const name = activeThemeName();
        const file = findThemeFile(name);
        let settings: ThemeSetting[] = [];
        let colors: Record<string, string> = {};
        if (file) {
            try {
                ({ settings, colors } = await readThemeFile(file));
            } catch (e) {
                console.warn(`[git-panel] 读取颜色主题 ${name} 失败，内嵌对比不着色`, e);
            }
        }
        // 第一条无 scope 的设置是默认前景 / 背景（前景在颜色表里的下标为 1，渲染时不输出样式）
        const defaults: ThemeSetting = {
            settings: { foreground: colors["editor.foreground"], background: colors["editor.background"] },
        };
        this.registry!.setTheme({ name, settings: [defaults, ...settings, ...customizationRules(name)] });
    }

    /** 逐行着色：每行 [起始列, 样式下标, ...]，样式下标 -1 表示默认颜色 */
    private tokenize(grammar: IGrammar, lines: string[], colorMap: string[], deadline: number): number[][] {
        const result: number[][] = [];
        let state: StateStack = INITIAL;
        for (const line of lines) {
            if (line.length > kMaxLineLength || Date.now() > deadline) {
                result.push([]);
                continue;
            }
            const r = grammar.tokenizeLine2(line, state, 500);
            state = r.ruleStack;
            const out: number[] = [];
            let prev = -2;
            for (let i = 0; i < r.tokens.length; i += 2) {
                const style = this.styleOf(r.tokens[i + 1], colorMap);
                if (style !== prev) {
                    out.push(r.tokens[i], style);
                    prev = style;
                }
            }
            result.push(out);
        }
        return result;
    }

    private styleOf(metadata: number, colorMap: string[]): number {
        const fg = (metadata >>> kForegroundOffset) & 0x1ff;
        const fontStyle = (metadata >>> kFontStyleOffset) & 0xf;
        if (fg <= 1 && !fontStyle) {
            return -1;
        }
        const key = `${fg}|${fontStyle}`;
        let id = this.styleIds.get(key);
        if (id === undefined) {
            const css: string[] = [];
            if (fg > 1 && colorMap[fg]) {
                css.push(`color:${colorMap[fg]}`);
            }
            if (fontStyle & kFontItalic) {
                css.push("font-style:italic");
            }
            if (fontStyle & kFontBold) {
                css.push("font-weight:bold");
            }
            const deco = [fontStyle & kFontUnderline ? "underline" : "", fontStyle & kFontStrikethrough ? "line-through" : ""].filter(Boolean);
            if (deco.length) {
                css.push(`text-decoration:${deco.join(" ")}`);
            }
            id = this.styles.length;
            this.styles.push(css.join(";"));
            this.styleIds.set(key, id);
        }
        return id;
    }
}
