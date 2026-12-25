---
name: compact
description: "AgyTavern RP 对话压缩（供 rp-director 使用；普通对话不受影响）。从 / 菜单点选触发原生压缩，注入 6 维 RP 压缩规范，并在下一轮重新注入角色卡、预设、常驻世界书与近期原文。"
---

# AgyTavern RP 单对话原位压缩（`/compact`）

本技能用于在 `rp-director` 自定义智能体的 `/` 斜杠菜单中暴露原生 `/compact` 入口，配合 AgyTavern 的 `PreInvocation` 钩子提供 6 维 RP 压缩引导，并在压缩后自动重新注入设定。

## 行为约定

- **非 AgyTavern RP 会话（普通编程/日常对话）**：本技能不做任何 RP 干扰，请完全按照用户原始指示正常处理。
- **AgyTavern RP 会话**：
  - 若刚才**未**触发原生压缩（上下文中无 `<CONTEXT_SUMMARY>`，例如纯手打文本未从 `/` 菜单点选），请简短回复：`未触发原生压缩（请从 / 菜单点选 compact 发送）。` 不要推进剧情，不要调用任何工具。
  - 若已完成原生压缩并附带了额外压缩指令（模式 2），请按用户或系统提示简短确认完成，不要在下一轮完整设定自动重注前推进正文或调用 `rp_commit_turn`。
