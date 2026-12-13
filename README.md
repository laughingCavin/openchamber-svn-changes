# SVN Changes（会话变更）

An OpenChamber extension built for **Subversion (SVN) repositories**: it pairs a read-only SVN working-copy diff view (scoped to what the current session touched, no full-tree scans) with a complete replay of every AI file edit in the session, plus an Everything-powered file viewer.

Replays each AI edit as a split, unified or full-file diff (with block-level red/green Markdown diff preview and change-hunk navigation), groups changes by time, type, file or AI turn, folds descendant subagent sessions into the parent conversation, and keeps per-session view state across switches. Full session history is loaded as lightweight metadata with diff bodies fetched on demand.

安装后需在 OpenChamber 设置中批准扩展权限。界面为中文。

## Screenshots

### Working Copy (SVN vs BASE)
Session-scoped `svn status` with `M / A / D` badges and full-file diff vs `BASE` (`‹ N / M ›` change navigation):

![SVN Working Copy Diff](docs/screenshots/01-svn-working-copy.png)

### AI Edit Replay & Block-Level Markdown Diff Preview
Full-file Markdown preview highlights added/edited blocks in green and reinserts deleted blocks inline in red, with change-hunk navigation and subagent pills (`general`) folded into the parent session:

![Markdown Block Diff Preview](docs/screenshots/02-md-diff-preview.png)

<details>
<summary>More screenshots（按轮次上下布局 / 按文件多轮回放 / 文件查看 / 设置页）</summary>

#### Turn Grouping & Bottom-Detail Layout
![Turn Grouping](docs/screenshots/03-turn-grouping.png)

#### Per-File Multi-Round Replay & Searchable Round Picker
![File Round Replay](docs/screenshots/04-file-round-replay.png)

#### Everything File Viewer
![File Viewer](docs/screenshots/05-file-viewer.png)

#### Settings (Fonts, Zoom & Default Preferences)
![Settings](docs/screenshots/06-settings.png)

</details>

## Install

- In OpenChamber: **Settings → Extensions → Add local extension**, point it at this folder; or install from this repository:

  `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FlaughingCavin%2Fopenchamber-svn-changes`

## Requirements

- OpenChamber >= 2.8.1
- `svn` on PATH (or TortoiseSVN installed at its default location) for the working-copy tab
- [Everything](https://www.voidtools.com/) running, with its `es.exe` CLI, for the file-search tab (everything else works without it)

## Permissions

The service requests `exec` for: `svn` (read-only `status` / `diff`), `reg` (enumerate installed font families for the settings page, registry read only), `rundll32` / `open` / `xdg-open` (open a file with its default app on your click), `es` / `es.exe` (Everything CLI, file-search tab only). An optional OpenCode plugin records the current session's `write` / `edit` tool calls and shell deletions into a local journal (`~/.openchamber-svn-changes/edits/`) — that is what powers the replay tab; it stays on your machine.

No network access. All data is local.

## Features

- **工作副本 (SVN·全项目)**：会话改动定点扫描（不全树扫大型 SVN 仓库）、SVN 字母徽标（`M / A / D / R`）、并排 / 统一 / 全文 diff（支持不换行横向滚动与 `‹ N / M ›` 变更块跳转）、文件级打开（面板内预览 / 系统默认程序）
- **AI 每次改动**：按时间 / 类型 / 文件 / 轮次四维回放本会话全部 AI 改动（子代理会话自动归并并标注胶囊；`rm` / `svn delete` 等删除命令记录为删除条目与清单）；Markdown 差异态与全文态均支持红绿块级 diff 预览
- **文件查看**：Everything 全盘检索 + 完整文件预览（Markdown 渲染 / 语法高亮 / GBK 自动回退），最近查看清单按会话隔离
- **设置页**：界面 / 代码字体覆盖（含本机已安装字体下拉与拼写自检）、界面缩放 80–150%、默认 diff 视图 / 换行 / 预览偏好与左右/上下分栏布局持久化
- **性能**：全量元数据 + 正文按需拉取（不截断长会话历史）、两层 journal 缓存与家族指纹命中零重传，会话切换秒开

## Build

```sh
npx esbuild panel/main.ts --bundle --outfile=panel/main.js --format=iife --platform=browser
npx esbuild service/main.ts --bundle --outfile=service/main.js --format=esm --platform=node --external:node:*
```

Check the package with `bunx openchamber-guest-check`.
