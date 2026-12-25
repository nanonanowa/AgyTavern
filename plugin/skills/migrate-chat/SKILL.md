---
name: migrate-chat
description: >-
  将 SillyTavern 聊天记录（.jsonl）迁移进 AgyTavern 剧目，并可选基于长对话提炼 6 维剧情衔接摘要与当前状态变量，从酒馆接着玩。触发词：/migrate-chat、导入酒馆聊天、迁移酒馆存档。
---

# SillyTavern 聊天记录迁移 (`/migrate-chat`)

> **跨工作区路径提示**：以下 `<STUDIO_CLI>` 与 `<DATA_DIR>` 请使用开局注入的 `[AgyTavern 工坊运行环境]` 中的绝对路径。

## 标准流程

1. **预览原存档**：
   - 运行 `<STUDIO_CLI> inspect-st <chat.jsonl>` 确认角色名、用户名、总楼层数及首尾楼预览。
2. **机械解析与落盘**：
   - 运行 `<STUDIO_CLI> scaffold <chat.jsonl> --kind chat --out /tmp/st-chat.json` 获取结构化楼层，并用 `<STUDIO_CLI> save chat /tmp/st-chat.json [--card <cardId>] [--name "<剧目名>"]` 导入为剧目（若用户已在侧边栏「设置 → 导入与导出」直接拖入 `.jsonl` 文件，也可直接针对已创建的剧目继续第 3 步）。
3. **可选：为长存档补齐衔接上下文**：
   - 若迁移的旧档超过 20 楼，向用户确认是否需要：
     - 提炼一份 6 维衔接摘要写入 `<DATA_DIR>/campaigns/<campaignId>/branches/<branchId>/archive.md` 与最近 N 轮写入 `handoff-tail.json`（新开对话启动该剧目后可直接接着最后一楼写，无需重演前情）；
     - 同步整理当前状态变量到对应分支的 `vars.json`。
4. **校验并收尾**：
   - 运行 `<STUDIO_CLI> validate` 确认 JSONL 零损坏行；
   - 告知用户在侧边栏点 `↻` 刷新，新开空白对话切 `rp-director` 发送 `/rp` 并在右侧点「▶ 启动」即可接着续写。
