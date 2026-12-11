# SVN Changes（会话变更）

An OpenChamber extension that replays every file change the AI made in the current session, side by side with a read-only SVN view of the working copy, plus an Everything-powered file viewer.

Replays each AI edit as a unified/split diff (Markdown preview included), groups them by time, type, file or AI turn, folds subagent sessions into the parent conversation, and keeps per-session view state across switches. The SVN tab lists what the working copy changed (session-scoped scan, SVN letter badges, full-file diff view with change navigation). A file viewer tab searches the whole disk via Everything and previews Markdown with rendered formatting and syntax-highlighted source.

安装后需在 OpenChamber 设置中批准扩展权限。界面为中文。

## Install

- In OpenChamber: **Settings → Extensions → Add local extension**, point it at this folder; or install from this repository:

  `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FlaughingCavin%2Fopenchamber-svn-changes`

## Requirements

- OpenChamber >= 2.8.1
- `svn` on PATH (or TortoiseSVN installed at its default location) for the working-copy tab
- [Everything](https://www.voidtools.com/) running, with its `es.exe` CLI, for the file-search tab (everything else works without it)

## Permissions

The service requests `exec` for: `svn` (read-only `status` / `diff`), `reg` (enumerate installed font families for the settings page, registry read only), `rundll32` / `open` / `xdg-open` (open a file with its default app on your click), `es` / `es.exe` (Everything CLI, file-search tab only). An optional OpenCode plugin records the current session's `write` / `edit` tool calls into a local journal (`~/.openchamber-svn-changes/edits/`) — that is what powers the replay tab; it stays on your machine.

No network access. All data is local.

## Features

- **AI 每次改动**：按时间/类型/文件/轮次分组回放本会话所有 AI 改动（子代理会话自动归并到主会话；bash 删除命令记录为删除条目），Markdown 变更可切换渲染预览；全文模式展开整文件并在变更块间导航（‹ N/M ›）
- **设置页**：界面/代码字体覆盖（含本机已安装字体下拉与拼写自检）、界面缩放 80–150%、默认 diff 视图/换行/预览偏好持久化
- **工作副本 (SVN·全项目)**：会话改动定点扫描（不全树扫描）、SVN 字母徽标（A/M/D/R）、全文 diff 视图、文件级打开（面板内预览 / 系统默认程序）
- **文件查看**：Everything 全盘检索 + 完整文件预览（Markdown 渲染 / 语法高亮 / GBK 自动回退），最近查看清单按会话隔离
- 布局可切换：详情在右 / 在下，分栏宽度、高度独立记忆；三页签视图状态跨会话快照
- 性能：会话切换秒开——journal 指纹缓存，无变化时零传输零重绘；全文/文件内容分级缓存

## Build

```sh
npx esbuild panel/main.ts --bundle --outfile=panel/main.js --format=iife --platform=browser
npx esbuild service/main.ts --bundle --outfile=service/main.js --format=esm --platform=node --external:node:*
```

Check the package with `bunx openchamber-guest-check`.
