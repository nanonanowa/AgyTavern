---
name: rp-start
description: "在全新的空白对话中启动并绑定当前 AgyTavern 剧目，一次性注入角色卡、预设、常驻世界书并展示 #0 开场白（支持 `/rp-start` 或 `/rp-start <首句行动>`）。"
---

# 启动 AgyTavern 剧目（`/rp-start`）

本命令由 AgyTavern `PreInvocation` 钩子本地处理：
- 仅允许在**全新空白对话**（或单轮待命唤醒对话）中执行，绝不污染已有的日常编程对话。
- 裸发送 `/rp-start` 时直接零模型消耗弹出 `#0 开场白`；附带行动文本 `/rp-start <你的第一句行动>` 时绑定后直接开演第一轮。
