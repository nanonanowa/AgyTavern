---
name: roll
description: >-
  安科与跑团掷骰（需在当前剧目挂载内置 `dice` 扩展）。支持 `/r 1d100`、`/r 1d100<=65 撬锁`、`/r 2d20kh1+4>=15 敏捷豁免`、`/r anko 选项A | 选项B | 选项C`。触发词：/roll、/r。
---

# 掷骰 (`/roll` / `/r`)

当当前剧目在右侧 **AgyTavern → 设置 → 扩展与变量** 中勾选启用了 **🎲 安科与跑团骰子（`dice`）** 扩展后，本命令由 `PreInvocation` 钩子直接结算：

- **纯掷骰（不调用模型）**：`/r 1d100`、`/r 3d6+5`、`/r 1d100<=65`、`/r anko 选项A | 选项B | 选项C`
- **掷骰 + 行动推进**：`/r 1d100<=65 我试着撬开这扇铁门`、`/r 2d20kh1+4>=15 翻过矮墙`（钩子先掷骰并判定成功等级，再交给导演顺着结果续写）

> 若当前剧目尚未挂载 `dice` 扩展，请提示用户先在右侧 AgyTavern → **设置 → 扩展与变量** 勾选开启 **🎲 安科与跑团骰子**；需要 AI 主动掷骰或不放回抽签时，请直接调用 `rp_ext_call({ extension: "dice", action: "roll", args: { ... } })` 或 `rp_ext_call({ extension: "dice", action: "draw", args: { pool: [...], count: 1, deck?: "..." } })`（幕后静默不展示给玩家可传 `silent: true`），严禁自行编造点数。
