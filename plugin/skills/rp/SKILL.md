---
name: rp
description: "唤起 AgyTavern 右侧侧边栏并同步当前对话（支持 `/rp` 或 `/rp <剧目名>`）。"
---

# 唤起 AgyTavern（`/rp`）

本命令由 AgyTavern `PreInvocation` 钩子在本地直接执行（不调用模型）：

- **全新对话发 `/rp`**：Antigravity 为当前对话分配 `conversationId`，右侧 AgyTavern 侧边栏自动同步当前对话，并在聊天中返回一键打开按钮 `[AgyTavern](sidecar://agy-tavern/reader/)`。随后直接在右侧选卡点 **「▶ 新开并启动」**、**「💬 筹备」** 或 **「▶ 续接此档」** 即可绑定（开局前可随时换卡、改人设、切 OOC，发首句消息时自动注入完整角色卡与世界书）。
- **已有 RP 对话（含 0 楼 OOC 讨论）发 `/rp`**：输出当前剧目与分支状态以及一键打开侧栏按钮。
- **直接带剧目名发 `/rp <剧目名或ID>`**：在新对话中一步绑定该剧目并打开侧栏（若附带首句行动则直接开演 #1）。
