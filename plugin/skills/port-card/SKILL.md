---
name: port-card
description: >-
  深度迁移或改写复杂的 SillyTavern 角色卡（含 tavern_helper、MVU 变量、extensions.regex_scripts、depth_prompt、HTML 状态栏与内嵌世界书），保留高清立绘与 V2/V3 元数据并适配 AgyTavern 原生渲染与变量系统。触发词：/port-card、迁移角色卡、精译角色卡。
---

# 复杂角色卡精译与适配 (`/port-card`)

本技能用于由 `rp-studio-editor` 处理带复杂前端脚本、MVU 状态机、正则美化或内嵌世界书的 SillyTavern 角色卡。

## 标准流程

1. **切片体检（零爆上下文）**：
   - 运行 `node scripts/studio-cli.mjs inspect-st <cardPath>` 查看基础信息、`regex_scripts` 数量、是否含 `tavern_helper` / `depth_prompt` / HTML 开场白及内嵌世界书条数；
   - 按需查看 `--section regex`、`--section extensions`、`--section lore`。
2. **机械脚手架提取**：
   - 运行 `node scripts/studio-cli.mjs scaffold <cardPath> --kind card --out /tmp/card-draft.json`（自动保留 `stMeta`、提取安全展示正则与内嵌世界书）。
3. **语义适配**：
   - **HTML + CSS 状态栏**：将纯样式美化提取到角色卡的 `customCss: { shared, sidebar, turnBar }`，将状态栏指令映射为输出到 `rp_commit_turn.panels`（支持独立 Shadow DOM HTML 渲染）。
   - **MVU / `tavern_helper` 变量逻辑**：若原卡依赖 JS 更新变量，可把变量表说明干净写入 `systemPrompt` / `postHistoryInstructions` 或配套预设的 `.processor.mjs` 中读写分支级 `vars.json`，避免孤立的酒馆前端 `<script>` 标签失效。
   - **内嵌世界书审计**：检查常驻/关键词/递归配置，清理与外挂世界书重复或冲突的词条。
4. **原子落盘、Diff 审阅与校验**：
   - 新卡导入：若源文件是 PNG，保留立绘（写入 `data/cards/<id>/avatar.png` 并纳入该卡 `.git` 追踪），用 `node scripts/studio-cli.mjs save card /tmp/card-draft.json` 拆包落盘为多文件独立 Git 仓库（`meta.json`、`description.md`、`first_message.md`、`alternate_greetings/*.md`、`lore/*.md`、`scripts/post_regex.json`、`css/*.css`）；
   - 改已有卡：优先直接 `edit_file` 对应的 `.md` / `.css` 文件（或 `save card ... --no-commit`），运行 `node scripts/studio-cli.mjs validate` 确认零 error，再通过 `git -C data/cards/<id> -c core.quotePath=false diff` 展示改动请用户审阅，确认后直接 `git commit` 或按需 `git checkout` 回滚。
