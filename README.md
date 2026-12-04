# Git 工作台（仿 WebStorm 操作界面风格）

把 WebStorm 的 Git Log 窗口搬进 VS Code 底部面板：左侧分支树、中间提交图、右侧提交详情。按 `Alt+9` 打开。

![文件历史与内嵌对比](https://raw.githubusercontent.com/163hahah/git-workbench/main/media/screenshots/history-diff.png)

![提交右键菜单](https://raw.githubusercontent.com/163hahah/git-workbench/main/media/screenshots/commit-menu.png)

## 打开方式

| 入口 | 显示 |
| --- | --- |
| `Alt+9` / 底部面板「Git」标签 | 整个仓库 |
| `Alt+H`、状态栏 🕘、编辑器右上角 🕘 | 当前文件的历史（`Alt+H` / 状态栏 🕘 再按一次收起） |
| 资源管理器右键 →「显示 Git 历史」 | 该文件 / 文件夹的历史 |

## 主要功能

| 区域 | 能做什么 |
| --- | --- |
| **分支树** | 单击只看该分支，Ctrl 多选；★ 收藏；↑↓ 显示待推送 / 待拉取，点数字查看；悬停 Pull / Push / Checkout；右键合并、变基、重命名、删除；「与其他分支比较…」任选两个分支，右侧列出所有不同的文件，可切换全部 / 只看 A 改 / 只看 B 改，两边都改过的文件标「都改」 |
| **提交图** | 按信息、作者、日期、路径过滤；右键新建分支 / 标签、Cherry-pick、Revert、撤销提交、压缩提交、重置；Ctrl 选两个提交对比 |
| **未提交的改动** | 提交图第一行，最新改动已加入暂存区的文件标「已暂存」。文件悬停：打开 / 回滚 / 暂存（或取消暂存）；右键文件或目录：暂存、提交、Stash、回滚、加入 .gitignore；Ctrl / Shift 多选 |
| **文件历史** | 右侧直接显示内嵌对比（并排 / 合并、语法高亮），↑↓ 切换提交 |
| **冲突解决** | 三栏合并窗口（你的改动 / 结果 / 传入的改动），一键用某一边；顶部黄条提示继续 / 跳过 / 中止 |
| **Stash / 标签** | 左侧分组，右键恢复、应用、删除、推送 |
| **状态栏** | 点项目名（`Git: 项目`）切换 Git 项目；点分支名弹出分支菜单：Fetch / Pull / Push / 新建 / 切换 |

## 常用快捷键

| 按键 | 作用 |
| --- | --- |
| `Alt+9` | 打开 Git 面板 |
| `Alt+H` | 打开 / 收起当前文件的 Git 历史（与 GitLens 冲突时可在快捷键设置里搜 `gitPanel.toggleHistory` 改键） |
| `↑` `↓` / `Enter` | 切换提交 / 在编辑器中打开对比 |
| `Ctrl+C` | 复制提交哈希 |
| `Esc` | 关闭面板打开的对比标签页 |
| `F4` | 从历史版本跳到工作区文件 |
| `F7` / `Shift+F7` | 合并窗口中跳到下 / 上一处冲突 |

## 小提示

- 面板里的分隔条都可以拖动调整宽度和高度，双击提交信息上方的分隔条恢复默认高度。
- 点工具栏 📌 锁定当前仓库，不再跟随编辑器切换。
- 所有会改动仓库的操作都会先确认；回滚的新文件进回收站。插件不提供强制推送、删除远程分支或标签。

## 设置

| 设置项 | 默认 | 说明 |
| --- | --- | --- |
| `gitPanel.followActiveEditor` | 开 | 切换编辑器时跟随到所在仓库 |
| `gitPanel.followScmSelection` | 开 | 源代码管理里选中仓库时跟随 |
| `gitPanel.pageSize` | 300 | 提交列表每页加载条数 |
| `gitPanel.showStatusBarBranch` | 开 | 状态栏显示当前分支 |

## 声明

本插件为个人开源项目，与 JetBrains 无关。WebStorm、IntelliJ IDEA 是 JetBrains s.r.o. 的商标，此处仅用于说明界面风格。
