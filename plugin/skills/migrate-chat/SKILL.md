---
name: migrate-chat
description: >-
  将 SillyTavern 聊天记录（.jsonl）无损迁移进 AgyTavern 剧目，并可选基于长对话提炼 6 维剧情衔接摘要与当前状态变量，实现从酒馆无缝续玩。触发词：/migrate-chat、导入酒馆聊天、迁移酒馆存档。
---

# SillyTavern 聊天记录迁移 (`/migrate-chat`)

## 标准流程

1. **预览原存档**：
   - 运行 `node scripts/studio-cli.mjs inspect-st <chat.jsonl>` 确认角色名、用户名、总楼层数及首尾楼预览。
2. **机械无损解析**：
   - 运行 `node scripts/studio-cli.mjs scaffold <chat.jsonl> --kind chat --out /tmp/st-chat.json` 获取结构化楼层。
   - 若用户已在侧边栏「设定 & 导入 → 导入与导出」直接拖入 `.jsonl` 文件，也可直接针对已创建的剧目继续第 3 步。
3. **可选：为长存档补齐无缝衔接上下文**：
   - 若迁移的旧档超过 20 楼，向用户确认是否需要：
     - 提炼一份 6 维衔接摘要写入 `archive.md` 与最近 N 轮写入 `handoff-tail.json`（使新开对话 `/rp` 并在右侧启动该剧目后无需重演前情即可直接接着最后一楼写）；
     - 同步整理当前状态变量到 `vars.json`。
4. **校验并收尾**：
   - 运行 `node scripts/studio-cli.mjs validate` 确认 JSONL 零损坏行；
   - 告知用户在侧边栏点 `↻` 刷新，新开空白对话切 `rp-director` 发送 `/rp` 并在右侧点「▶ 启动」即可无缝续写。
