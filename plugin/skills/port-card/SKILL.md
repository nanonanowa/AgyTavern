---
name: port-card
description: >-
  深度迁移或改写复杂的 SillyTavern 角色卡与世界书（含 tavern_helper/TavernHelper_scripts、MVU 变量、extensions.regex_scripts、depth_prompt、HTML 状态栏与内嵌世界书），自动剥离提取高清立绘并适配 AgyTavern 原生持久化面板、扩展与渲染系统。触发词：/port-card、迁移角色卡、精译角色卡。
---

# 复杂角色卡与世界书精译适配 (`/port-card`)

本技能用于由 `rp-studio-editor` 处理带复杂前端脚本、MVU 状态机、正则美化、多剧本开场或内嵌/外挂世界书的 SillyTavern 角色卡。

> **跨工作区路径提示**：以下 `<STUDIO_CLI>` 与 `<DATA_DIR>` 请一律使用开局注入的 `[AgyTavern 工坊运行环境]` 中的绝对路径（切勿假设当前工作目录是 AgyTavern 根目录）。

## 标准流程

1. **切片体检（避免整读大文件）**：
   - 运行 `<STUDIO_CLI> inspect-st <cardOrWorldbookPath>` 查看类型（支持 PNG 卡、JSON 卡及**独立世界书 JSON**）、`regex_scripts` 数量、`hasTavernHelper`（含 `TavernHelper_scripts`）、`hasDepthPrompt`、`hasHtmlInGreeting`、`hasUpdateVariable`、`hasLegacyAngleMacros` 及世界书词条统计；
   - 按需查看 `--section regex`、`--section extensions`、`--section lore`。

2. **机械脚手架提取**：
   - 运行 `<STUDIO_CLI> scaffold <cardPath> --kind card --out /tmp/card-draft.json`（会自动记录 `sourcePath` 以便 `save card` 时剥离元数据提取 `avatar.png`，并输出 HTML/MVU/正则告警清单）。

3. **语义适配（5 项核心检查）**：
   - **渲染通道对齐（严防正文裸露 HTML 或 Shadow DOM 丢样式）**：
     - **主正文 `game` 与 `#0 开场白` 仅渲染纯 Markdown**：若 `first_message.md` 是 HTML 版权/封面页（如 `<div style=...>`），改写为干净美观的 Markdown 导览；同时检查 `scripts/post_regex.json`，移除会往 `target: "game"` 注入 `<div>`/`<style>`/`<table>`/`<details>` 的前端美化正则（避免把裸 HTML 写进正文）。
     - **状态栏映射为 `rp_commit_turn.panels`**：`panels` 支持干净 Markdown 或 **Shadow DOM 隔离 HTML（若用 HTML 状态栏，`<style>` 必须保留在面板 HTML 内部，切勿拆去外层 `customCss`，因为外层 `customCss` 仅美化阅读器/底栏外壳，无法穿透 Shadow DOM）**。
   - **MVU / `TavernHelper` 变量与状态看板迁移（优先跨预设通用方案）**：
     - **首选方案（零 JS、跨任意预设通用、极省 token）**：将 MVU 状态树/仪表盘（包括 Markdown 看板或 Shadow DOM HTML 状态栏）改写为 AgyTavern 原生**持久化模板面板**：在角色卡 `post_history.md`（或常驻规则词条）中约定首轮通过 `rp_commit_turn.panels` 提交 `{ key: "<面板ID>", title: "...", content: "...", persist: true }`，把每轮高频变动的数值写成 `{{hud.<键名>|默认值}}` 槽位；第 2 轮起无结构变化直接省略 `panels`，高频数值仅传 `rp_commit_turn.hud` 增量字典，低频结构增删（如新增 NPC/道具行）传 `panelPatches: [{ key: "<面板ID>", edits: [{ target: "原片段", replacement: "新片段" }] }]`。面板与 `hud` 状态均随 Fork/Revert 自动回滚并在 `/compact` 后自动重注。
     - **重交互玩法方案**：若确需确定性算术、自定义斜杠命令或复杂钩子，封装为独立剧目扩展 `<DATA_DIR>/extensions/<ext_id>/`（`extension.json` + `prompt.md` + `index.mjs` 读写分支 `vars.json`），而不是绑死在某一个文风预设的 `processor.mjs` 上（以免玩家换预设后失效）。
   - **开场白与旧版宏洗净（必查 `first_message.md` 与全部 `alternate_greetings/*.md`）**：
     - 剥除开场白中残留的 `<UpdateVariable>...</UpdateVariable>`、`<StatusPlaceHolderImpl/>`、`<CardStatus/>` 等 MVU 注入块（可将开局初始数值转化为清爽的 Markdown「📋 初始态势档案」附在开场白末尾，或说明开局初始状态）；
     - 将非闭合 XML 的旧版尖括号宏 `<user>` / `<char>` 统一规范化为 `{{user}}` / `{{char}}`；
     - 清理所有要求输出 `<game>`、`<options>`、`<comment>`、`<summary>` 旧酒馆回合外壳的指令，统一对齐「主框流式输出纯净正文 + 同轮 `rp_commit_turn` 提交元数据」（开场白末尾若有行动建议，改用 Markdown 列表）。
   - **`extensions.depth_prompt` 承接**：若原卡 `depth_prompt.prompt` 非空，`PromptEngine` 不会直接读取 `stMeta.extensions.depth_prompt`——请将其核心角色/格式锚点合并入 `post_history.md`（尾注高权重）或对应 `depth` 的常驻 `lore/*.md`。
   - **内嵌与外挂世界书审计**：检查常驻/关键词/递归配置；若同时导入外挂 DLC 世界书且原文件词条默认全部 `enabled: false`，提醒用户按需开启对应背景词条。

4. **落盘、Diff 审阅与校验**：
   - **新卡导入**：运行 `<STUDIO_CLI> save card /tmp/card-draft.json`（若 `sourcePath` 为 `.png` 或显式传 `--avatar <原卡.png>`，CLI 会自动剥离 PNG 冗余文本块保存瘦身后的 `avatar.png`、写入 `meta.json` 并一并纳入该卡独立 `.git` 仓库提交）；
   - **改已有卡/世界书**：改前先跑 `<STUDIO_CLI> git-status card <id>`；优先直接 `edit_file` `<absDir>` 下对应的 `.md` / `.css` 文件（或 `save card ... --no-commit`），完成后运行 `<STUDIO_CLI> validate` 确认零 error，再跑 `<STUDIO_CLI> git-diff card <id>` 请用户审阅 diff，确认后 `<STUDIO_CLI> git-commit card <id> -m "..."`（或 `git-rollback card <id>` 完整回滚）。
