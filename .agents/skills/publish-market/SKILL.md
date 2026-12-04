---
name: publish-market
description: 把 Git 工作台插件（ai-liangliang.git-workbench-ws）发布到 VS Code 插件市场：检查版本号（不高于市场版本时自动升补丁号）、类型检查、打包、本机安装，再通过 chrome-devtools MCP 复用用户 Chrome 里的登录态，打开 marketplace.visualstudio.com/manage/publishers/ai-liangliang，用「More Actions… → Update」上传 git-panel.vsix 并确认发布结果。用法：/publish-market [版本号|patch|minor|major]，不带参数时按需升补丁号。用户说「发布到市场」「更新插件市场」「发版」时使用。
---

# publish-market（Gemini / Antigravity 适配壳）

完整流程只维护在 Claude Code 侧，这里不复制，避免两边不一致。执行步骤：

1. 读取适配规则：`C:/Users/18428/.gemini/claude-skill-compat.md`。
2. 完整读取源文件：项目根目录下的 `.claude/skills/publish-market/SKILL.md`（即 `D:/other/git-panel/.claude/skills/publish-market/SKILL.md`），按其中流程执行。
3. 遇到 Claude 专用的工具或写法，按第 1 步的规则替换；源文件里的禁止项和需要用户确认的步骤一律照做。

补充说明：

- 源文件本身已经使用 chrome-devtools MCP（`list_pages`、`new_page`、`take_snapshot`、`upload_file`、`wait_for` 等），直接照用即可。
- 源文件里的 `grep`、`unzip`、`curl` 是 bash 写法；当前 shell 是 PowerShell 时换成等价命令，或用 Git Bash 执行。

用户调用时跟在 skill 名后面的内容，就是源文件里的 `$ARGUMENTS`。
