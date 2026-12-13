# SVN Changes（会话变更）

**English** · [中文说明](#中文说明)

An OpenChamber extension built for **Subversion (SVN) working copies**. It pairs a read-only SVN view of what the working copy changed (scoped to the files the current session touched — no full-tree scans of large repositories) with a complete replay of every file edit the AI made in the session, plus an Everything-powered file viewer.

> **Interface language: Chinese (简体中文).** SVN terms, badges and keyboard shortcuts are language-neutral; the UI text itself is currently Chinese-only.

## What it does

### Working Copy (SVN)
- Session-scoped `svn status`: only the files this session touched inside the project, so even huge multi-module repositories scan instantly.
- SVN letter badges (`M` modified, `A` added, `D` deleted, `R` replaced, `C` conflicted), with three list views: **by status**, **by directory**, and a **compact directory tree** (single-child folders are collapsed, like the IDEA / TortoiseSVN change tree).
- Status filter chips (All / Modified / Added / Deleted) and a one-click copy of the changed-path list.
- Split, unified or full-file diff against `BASE`, with `‹ N / M ›` change-hunk navigation, optional no-wrap horizontal scrolling, and a rendered Markdown preview.
- Files not yet `svn add`-ed (unversioned) are shown as an all-additions diff instead of an empty one.

### AI Edit Replay
- Every `write` / `edit` / shell deletion of the session, grouped by **time, status, file or AI turn**, with collapsible day groups.
- Descendant subagent sessions are folded into the parent conversation and tagged with an agent pill (e.g. `general`).
- Markdown diffs get a **block-level red/green preview**: added or edited blocks are highlighted in green, deleted blocks are re-inserted inline in red — both for the diff view and the full-file view.
- Per-file replay with a searchable round picker; per-session view state (filters, selection, scroll position) is restored when you switch sessions.

### File Viewer
- Whole-disk search through [Everything](https://www.voidtools.com/), with full-file preview: rendered Markdown, syntax-highlighted source, automatic GBK fallback for legacy files.

### Settings
- UI and code font overrides (with installed-font picker and spell check), 80–150% zoom, default diff view / wrap / Markdown preview, and side-by-side or stacked detail layout — all persisted.

Full session history is loaded as lightweight metadata with diff bodies fetched on demand, so long sessions are never truncated.

## Screenshots

### Working Copy (SVN vs BASE)
Session-scoped `svn status` with `M / A / D` badges and full-file diff vs `BASE` (`‹ 1 / 5 ›` change navigation):

![SVN Working Copy Diff](docs/screenshots/01-svn-working-copy.png)

### AI Edit Replay & Block-Level Markdown Diff Preview
Full-file Markdown preview highlights added/edited blocks in green and re-inserts a deleted block in red, with change-hunk navigation and a subagent pill (`general`) folded into the parent session:

![Markdown Block Diff Preview](docs/screenshots/02-md-diff-preview.png)

<details>
<summary>More screenshots (turn grouping, per-file replay, file viewer, settings)</summary>

#### Turn Grouping & Stacked (bottom-detail) Layout
![Turn Grouping](docs/screenshots/03-turn-grouping.png)

#### Per-File Multi-Round Replay & Searchable Round Picker
![File Round Replay](docs/screenshots/04-file-round-replay.png)

#### Everything File Viewer
![File Viewer](docs/screenshots/05-file-viewer.png)

#### Settings (Fonts, Zoom & Default Preferences)
![Settings](docs/screenshots/06-settings.png)

</details>

## Install

In OpenChamber: **Settings → Extensions → Add local extension** and point it at this folder, or install straight from this repository:

`openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FlaughingCavin%2Fopenchamber-svn-changes`

Extension permissions must be approved in OpenChamber Settings after install.

## Requirements

- OpenChamber >= 2.8.1
- `svn` on PATH (or TortoiseSVN at its default location) for the working-copy tab
- [Everything](https://www.voidtools.com/) running with its `es.exe` CLI for the file-search tab (everything else works without it)

## Permissions

The service requests `exec` for: `svn` (read-only `status` / `diff`), `reg` (enumerate installed font families for the settings page, registry read only), `rundll32` / `open` / `xdg-open` (open a file with its default app on your click), `es` / `es.exe` (Everything CLI, file-search tab only). An optional OpenCode plugin records the current session's `write` / `edit` tool calls and shell deletions into a local journal (`~/.openchamber-svn-changes/edits/`) — that is what powers the replay tab; it stays on your machine.

No network access. All data is local.

## Build

```sh
npx esbuild panel/main.ts --bundle --outfile=panel/main.js --format=iife --platform=browser
npx esbuild service/main.ts --bundle --outfile=service/main.js --format=esm --platform=node --external:node:*
```

Check the package with `bunx openchamber-guest-check`.

---

# 中文说明

面向 **SVN 工作副本** 的 OpenChamber 扩展：把「工作副本相对 BASE 改了什么」的只读 SVN 视角，与「本会话 AI 每一次文件改动」的完整回放放在一起，另附基于 Everything 的文件查看器。

## 功能

### 工作副本 (SVN·全项目)
- 会话改动**定点扫描**（不全树扫大型 SVN 仓库），多模块工程也秒出结果
- SVN 字母徽标（`M` 修改 / `A` 新增 / `D` 删除 / `R` 替换 / `C` 冲突）；三种清单视图：**按类型 / 按目录 / 目录树**（单链空目录自动压缩，同 IDEA / TortoiseSVN 变更树）
- 状态筛选 chip（全部 / 修改 / 新增 / 删除），一键复制变更文件相对路径清单
- 并排 / 统一 / 全文 diff（相对 BASE），`‹ N / M ›` 变更块跳转，支持不换行横向滚动与 Markdown 渲染预览
- 未 `svn add` 的新增文件（unversioned）直接按全量新增 diff 展示，不再显示“无文本差异”

### AI 每次改动
- 本会话全部 `write` / `edit` / shell 删除记录，按**时间 / 类型 / 文件 / 轮次**四维回放，按天折叠分组
- 子代理会话自动归并到主会话并标注胶囊（如 `general`）
- Markdown 差异态与全文态均支持**红绿块级 diff 预览**：新增/修改块标绿，删除块原位插红
- 按文件多轮回放 + 可搜索轮次选择器；切会话后筛选、选中与滚动位置自动恢复

### 文件查看
- Everything 全盘检索 + 完整文件预览（Markdown 渲染 / 语法高亮 / GBK 自动回退），最近查看清单按会话隔离

### 设置页
- 界面 / 代码字体覆盖（含本机已安装字体下拉与拼写自检）、界面缩放 80–150%、默认 diff 视图 / 换行 / 预览偏好、详情在右 / 在下分栏布局，全部持久化

长会话历史不截断：全量记录以轻量元数据加载，diff 正文按需拉取。

## 安装

OpenChamber 中 **设置 → 扩展 → 添加本地扩展** 指向本目录，或直接从仓库安装：

`openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FlaughingCavin%2Fopenchamber-svn-changes`

安装后需在 OpenChamber 设置中批准扩展权限。

## 环境要求

- OpenChamber >= 2.8.1
- `svn` 在 PATH 中（或 TortoiseSVN 位于默认安装位置）——工作副本页签需要
- [Everything](https://www.voidtools.com/) 运行中且有 `es.exe` 命令行——文件查看页签需要，其余功能无依赖

## 权限

服务申请 `exec`：`svn`（只读 `status` / `diff`）、`reg`（设置页枚举已安装字体，只读注册表）、`rundll32` / `open` / `xdg-open`（点击时用默认程序打开文件）、`es` / `es.exe`（Everything 命令行，仅文件查看页签）。可选的 OpenCode 插件把本会话的 `write` / `edit` 调用与 shell 删除记录到本地 journal（`~/.openchamber-svn-changes/edits/`），这是回放页签的数据来源，数据只留在本机。

无网络访问，全部数据本地。
