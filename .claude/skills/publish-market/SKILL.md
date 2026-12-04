---
name: publish-market
description: 把 Git 工作台插件（ai-liangliang.git-workbench-ws）发布到 VS Code 插件市场：检查版本号（不高于市场版本时自动升补丁号）、类型检查、打包、本机安装，再通过 chrome-devtools MCP 复用用户 Chrome 里的登录态，打开 marketplace.visualstudio.com/manage/publishers/ai-liangliang，用「More Actions… → Update」上传 git-panel.vsix 并确认发布结果。用法：/publish-market [版本号|patch|minor|major]，不带参数时按需升补丁号。用户说「发布到市场」「更新插件市场」「发版」时使用。
---

# publish-market：发布 Git 工作台到插件市场

用户调用本 skill，就表示已经授权：按需升级版本号、打包，并上传到插件市场。**不授权** `git commit` / `push`，版本号改动只留在工作区。

## 固定信息

| 项 | 值 |
|---|---|
| 扩展 ID | `ai-liangliang.git-workbench-ws`（市场里显示名「Git 工作台」） |
| 管理页 | https://marketplace.visualstudio.com/manage/publishers/ai-liangliang |
| 公开页 | https://marketplace.visualstudio.com/items?itemName=ai-liangliang.git-workbench-ws |
| 打包产物 | 项目根目录 `git-panel.vsix`（绝对路径 `D:\other\git-panel\git-panel.vsix`） |

## 参数

`/publish-market [版本]`

- 不带参数：本地版本 **高于** 市场版本时直接用本地版本；否则自动升补丁号（`0.5.11` → `0.5.12`）。
- `patch` / `minor` / `major`：按这个级别从**市场版本**往上升。
- 具体版本号（如 `0.6.0`）：必须高于市场版本，否则停止并说明。

## 步骤

### 1. 检查工作区

```bash
git status --short
```

打包会把工作区里所有未提交的改动一起打进去。有 `package.json` / `package-lock.json` 以外的未提交改动时，在最终回复里列出来（不阻止发布）。

### 2. 确定版本号

```bash
node -p "require('./package.json').version"                       # 本地版本
npx vsce show ai-liangliang.git-workbench-ws | grep -m1 'Version:'  # 市场最新版本（含仍在 Verifying 的版本）
```

按「参数」一节决定目标版本。需要改版本时用：

```bash
npm version <目标版本> --no-git-tag-version
```

它会同时改 `package.json` 和 `package-lock.json`，不会提交、不会打 tag。

`vsce show` 失败（网络问题）时，改为在第 5 步打开管理页后从表格里读版本号，再回来决定是否升级。

### 3. 类型检查、打包、本机安装

按 AGENTS.md 的顺序执行，任一步失败就停止并报告原始报错：

```bash
npx tsc -p tsconfig.web.json --noEmit && npx tsc -p tsconfig.ext.json --noEmit
npm run package
code --install-extension git-panel.vsix --force
```

### 4. 核对 vsix 里的版本

```bash
unzip -p git-panel.vsix extension.vsixmanifest | grep -o '<Identity[^>]*>'
```

`Version` 必须等于目标版本，`Publisher` 必须是 `ai-liangliang`，否则停止。

### 4.1 核对 README 图片能公开访问

主仓库 `163hahah/git-panel` 不公开，README 的截图放在公开仓库 **`163hahah/git-workbench`**（`media/screenshots/`），README 里写绝对地址 `https://raw.githubusercontent.com/163hahah/git-workbench/main/media/screenshots/<文件>`；`package.json` 的 `repository` 也指向这个公开仓库，市场页的 Repository / Issues 链接才能打开。

```bash
unzip -p git-panel.vsix extension/readme.md | grep -o '!\[[^]]*\]([^)]*)'
# 对每个图片地址：
curl -s -o /dev/null -w "%{http_code} %{content_type}\n" <图片地址>
```

- 每个地址都必须以 `https://raw.githubusercontent.com/163hahah/git-workbench/` 开头，且返回 `200 image/...`。
- 出现相对路径、指向 `git-panel` 的地址或非 200 时停止发布：图片要先推到公开仓库。改截图的流程：clone `https://github.com/163hahah/git-workbench.git`，替换 `media/screenshots/` 下的文件并推送；新增截图时同时改主仓库 README 和公开仓库 README（公开仓库的 README 是主仓库 README 的副本）。
- 公开仓库的提交和推送同样需要用户在当前对话里明确要求。

### 5. 打开管理页（chrome-devtools MCP）

1. `list_pages`。已有 URL 以 `marketplace.visualstudio.com/manage/publishers/ai-liangliang` 开头的标签页就 `select_page` 复用，并 `navigate_page` reload 一次，拿到最新状态。
2. 没有就 `new_page` 打开管理页。`new_page` 经常报 `Navigation timeout of 10000 ms exceeded`，但页面其实已经打开：报这个错时直接再 `list_pages` 找到它。
3. `take_snapshot` 判断登录状态：
   - 已登录：有 `heading "liangliang (ai-liangliang)"` 和 `link "Sign out"`。
   - 跳到了 Microsoft 登录页，或出现 `You do not have sufficient permission`：请用户在这个标签页里手动登录，**不要代填账号密码**；用户确认后再继续。
   - 注意别用错 publisher：`liangliang-ai` 不是我们的（没有权限），只用 `ai-liangliang`。

### 6. 上传新版本

页面结构（2026-12-03 实测）：

- 扩展表格里有一行 `row "Git 工作台 More Actions... <当前版本> [Verifying <新版本>] ..."`。
- 行里的 `button "More Actions..."` 弹出菜单：`Reports` / `View Extension` / `Update` / `Unpublish` / `Remove`。
- 点 `Update` 后弹出 `dialog "Upload Visual Studio Code extension"`：
  - `button "Click here to upload a package"`：文件选择入口。
  - `button "Upload"`：选文件前是禁用的。
  - 对话框里有隐形 reCAPTCHA（`IframePresentational "reCAPTCHA"`），一般不需要操作。

操作：

1. 点击 `Git 工作台` 这一行的 `More Actions...`。
2. 点击菜单里的 `Update`。**绝对不要点 `Unpublish` 或 `Remove`**。
3. 对 `Click here to upload a package` 调 `upload_file`，`filePaths` 用绝对路径 `D:\\other\\git-panel\\git-panel.vsix`。成功后对话框里出现文件名 `git-panel.vsix`，`Upload` 变为可用。
4. 点击 `Upload`。对话框显示 `Uploading file ...`。
5. `wait_for` 等结果（timeout 90000），候选文本：`live!`、`already exists`、`failed`、`Failed`。
   - 用 `live!`，不要写完整的 `It's live!`：页面上的撇号不是 ASCII `'`，完整文本匹配不到（2026-12-03 实测因此超时，实际已发布成功）。
   - **不要**把 `验证` 放进候选：reCAPTCHA 的中文文案会误匹配。
   - 控制台里大量 `recaptcha ... violates the following Content Security Policy` 报错是页面自身的问题，不影响上传。
   - 超时后先 `take_snapshot` 看页面：出现 `heading "It's live!"` 或这一行已变成 `Verifying <新版本>` 就是成功了，**不要重复上传**。
6. 如果弹出了 reCAPTCHA 图片验证，请用户在浏览器里手动完成，完成后再等待结果。

### 7. 确认结果

成功时：

- 页面出现 `heading "It's live!"`。
- 扩展这一行变成 `<旧版本> Verifying <新版本>`，「Last updated」为 `just now`。市场会先做几分钟的安全扫描（Verifying），通过后公开页才显示新版本，这是正常现象，不需要等它结束。

失败时如实报告页面上的错误原文。常见原因：

| 报错 | 处理 |
|---|---|
| 版本已存在（`already exists`） | 回到第 2 步升版本号后重新打包上传 |
| 清单校验失败 | 报告原文，检查 `package.json` 的 `publisher` / `engines` 等字段 |

## 完成后回复

- 发布的版本号、vsix 路径、市场公开页链接。
- 版本号是否改过；`package.json` / `package-lock.json` 的改动**未提交**，提醒用户自行提交，或明确要求后再提交。
- 第 1 步发现的、本次一起打进包里的其他未提交改动。
- 提醒用户本机已安装新版本，执行 `Ctrl+Shift+P` →「Developer: Reload Window」生效。

## 禁止

- 不点 `Unpublish`、`Remove`，不改 publisher 的 Details、Members、Trusted Publishing。
- 不执行 `git commit`、`git push`、`git tag`，除非用户在当前对话里明确要求。
- 不代填 Microsoft 账号密码，不处理二次验证。
