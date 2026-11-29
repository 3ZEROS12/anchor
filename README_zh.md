# pi-anchor

面向 Pi 的仓库外跨会话便签与原会话书签扩展，数据集中保存在 `~/.anchor/`，不污染代码仓库。

[![npm version](https://img.shields.io/npm/v/pi-anchor?color=blue)](https://www.npmjs.com/package/pi-anchor)
[![Tests](https://img.shields.io/badge/Tests-12%2F12%20Pass-brightgreen)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

[English](./README.md) | **简体中文**

## 简介

连续多轮编码或切回昨天的分支时，临时记下的待办很容易随着终端关闭丢失。`pi-anchor` 把便签原子存储在 `~/.anchor/state.json`，按工作区路径严格隔离不同项目，并在 Pi 输入框下方显示精简进度停靠栏，同时为每条便签记录原始对话文件路径，支持一键 `/anchor back` 切回。

![pi-anchor preview](assets/hero-zh.svg)

## 核心功能与命令

- **零开销秒记**：输入 `pin: <内容>` / `便签: <内容>` 或 `/anchor pin <内容>` 即可 0ms 贴上便签。
- **进度条与清单**：标题包含 `[1/4]` 或编号步骤（如 `1. 抽接口 2. 写单测`）即可自动生成进度，通过 `/anchor check <k>` 或 `/anchor step <id>` 推进。
- **单屏交互看板与停靠栏**：运行 `/anchor` 打开键盘驱动看板（`↑↓` 选择、`d`/回车结案、`s` 步进、`w` 唤醒/休眠、`b` 切回原会话、`p` 新建、`u` 撤销），RPC 环境自动降级为选择菜单；按 `Alt+A` 随时切换停靠栏为单行。
- **不破坏 Prompt 缓存**：每个会话最多在首轮注入一次 `<sticky-notes>`，后续轮次绝不改写系统提示词；普通文件读写不再触发写盘。超过 7 天未动自动进入休眠（`sleeping`）。
- **独立 `todo` 同步与命令行**：按 `sessionFile` 隔离同步外部 `todo` 工具状态，附带终端命令 `anchor`。

| 命令 / 快捷输入 | 说明 |
| :--- | :--- |
| `/anchor` | 打开交互式便签看板（支持 Tab 补全子命令与 `#ID`） |
| `/anchor pin <内容>` 或 `便签: <内容>` | 0ms 贴上新便签 |
| `/anchor back [id]` | 跳转恢复该便签关联的 Pi 历史会话 |
| `/anchor step <id> [n]` / `check [id] <k>` | 推进比例进度或勾选第 `k` 步 |
| `/anchor done <id>` / `undo` | 撕下并归档到 `archive.jsonl`，或撤销上一次归档 |
| `/anchor search <关键词>` / `history` / `fold` | 搜索历史与当前便签、查看归档或折叠停靠栏 |

## 安装与开发

```bash
pi install npm:pi-anchor
```

本地构建与测试（基于 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-tui` `>= 1.7.0`）：

```bash
npm install
npm run check   # typecheck + build + 12 项测试（含 bin/anchor.js CLI 与 toolflow 握手验证）
```

状态存储于 `~/.anchor/`（可用 `ANCHOR_DIR` 覆盖，测试环境下自动隔离至临时目录），并向外提供与 `pi-tui-status-beautifier` 兼容的 `⌖ <count>` 状态徽章。

MIT © [Jason](https://github.com/3ZEROS12)
