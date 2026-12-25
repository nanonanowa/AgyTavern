---
name: export-novel
description: >-
  将 AgyTavern 剧目/分支导出为干净的可读小说（TXT / Markdown / 单文件 HTML 电子书），并支持由 Agent 进一步润色玩家行动过渡、重新划分卷章与拟定章节标题。触发词：/export-novel、导出小说、润色成小说。
---

# 小说导出与精修 (`/export-novel`)

> **跨工作区路径提示**：以下 `<STUDIO_CLI>` 请使用开局注入的 `[AgyTavern 工坊运行环境]` 中的绝对路径；`--out` 建议传入明确的绝对输出路径（如当前用户工作区或 `<workspaceRoot>/exports/`）。

## 标准流程

1. **先定位并确认目标剧目（多剧目不乱猜）**：
   - 运行 `<STUDIO_CLI> list` 查看所有剧目；若用户未指定剧目名/ID 且库中有多个剧目，先列出清单（标出侧边栏当前选中项）让用户确认目标 `campaignId`；
   - 运行 `<STUDIO_CLI> export novel-md <campaignId> [--out <absOutPath>]`（或 `novel-txt` / `novel-html`，按需加 `--include-user`、`--chapter-size N`），自动剥离思考块、状态栏、OOC 与残余 XML 标签。
2. **按用户偏好决定是否精修**：
   - **快速原汁原味版**：直接把导出命令返回的 `outPath` 绝对路径交付用户。
   - **精修小说版**（用户要求润色衔接或重分章节时）：分段读取底稿，完成以下精修后输出新文件（不覆盖原存档）：
     1. 将零散的玩家行动指令自然融进叙事段落（保持原意、不篡改剧情事实）；
     2. 统一称呼、人称与标点风格，清除偶发残余的 RP 提示语；
     3. 按真实剧情转折点重新划分章节并拟定有氛围感的章名，生成完整目录。
