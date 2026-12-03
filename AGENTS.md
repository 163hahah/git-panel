# AGENTS.md

本文件是本项目给 AI 编程助手的通用说明，适用于所有 AI 工具。

## 项目

VS Code 扩展「Git 工作台」（`ai-liangliang.git-workbench-ws`），TypeScript 编写：

- `src/extension/`：扩展端（Node，调用 git）
- `src/webview/`：面板界面（webview）
- `src/shared/`：两端共用的类型与消息协议
- `media/`：样式与图标

## 改完代码必须打包并安装插件

改动只有装进 VS Code 才能看到效果。每次修改了 `src/`、`media/`、`package.json` 等会影响扩展运行的文件后，在回复用户之前必须按顺序完成以下三步，无需再询问用户：

1. 类型检查：

   ```bash
   npx tsc -p tsconfig.web.json --noEmit && npx tsc -p tsconfig.ext.json --noEmit
   ```

2. 打包：

   ```bash
   npm run package
   ```

   产物为项目根目录的 `git-panel.vsix`（已被 `.gitignore` 忽略）。

3. 安装（覆盖当前已装版本）：

   ```bash
   code --install-extension git-panel.vsix --force
   ```

完成后提醒用户执行 `Ctrl+Shift+P` →「Developer: Reload Window」使新版本生效。

说明：

- 任一步失败时停止，向用户报告具体报错，不要跳过。
- 只改文档（如 `README.md`）、不影响扩展运行时，不需要打包安装。
- 打包会把工作区里所有未提交的改动一起打进去；若工作区里有不是本次任务的改动，在回复里说明。
- 新增的开发工具配置目录或文件（如各 AI 工具的配置、缓存）要加进 `.vscodeignore`，不能打进扩展包。
- 本规则不包含版本号升级、`git commit` / `push`、发布到插件市场，这些仍需用户明确要求。
