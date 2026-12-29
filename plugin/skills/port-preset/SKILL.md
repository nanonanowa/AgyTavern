---
name: port-preset
description: >-
  将任意 SillyTavern OpenAI 预设（包括带 EJS 条件脚本、SPreset/catgodml 宏、setvar/getvar 模块组装、regex_scripts、内置状态栏或专属 CSS 的复杂社区预设）精译移植为 AgyTavern 原生预设与可选伴生 processor.mjs。触发词：/port-preset、移植预设、魔改预设导入。
---

# 预设精译移植 (`/port-preset`)

本技能用于由 `rp-studio-editor` 将复杂的第三方 SillyTavern 预设**编译/翻译**为 AgyTavern 原生预设，剥离所有仅用于绕过 ST 局限的协议 hack，完整保留作者真正的写作规则、思考链、单选档位、结构化输出板块、自定义 CSS 与预处理/后处理逻辑。

> **跨工作区路径提示**：以下 `<STUDIO_CLI>` 与 `<DATA_DIR>` 请一律使用开局注入的 `[AgyTavern 工坊运行环境]` 中的绝对路径（切勿假设当前工作目录是 AgyTavern 根目录）。

## 目标产物位置

- 预设独立仓库：通过 `<STUDIO_CLI> save preset <tmp.json> --activate`（覆写已有预设时加 `--no-commit` 留待审阅 diff）拆包写入 `<DATA_DIR>/presets/<safe_id>/`（含 `.git/`、`meta.json`、`persona_role.md`、`output_theater.md`、`output_chat.md`、`modules/*.md`、`pre_rules/*.md`、`css/*.css`）。
- 可选伴生处理器（仅当预设含无法用声明式规则表达的动态脚本或标签兜底清洗时创建）：`<DATA_DIR>/presets/<safe_id>/processor.mjs`（在 `meta.json` 写 `"processorFile": "processor.mjs"`）。

## 移植 5 条铁律

1. **先用 CLI 切片检查 + 机械脚手架，不要把大体积 JSON 整个读进上下文**：
   - 第一步跑 `<STUDIO_CLI> inspect-st <presetPath>` 获取模块目录（注意 `afterChatHistory`、`role`、`hasEjs`、`hasSetGetVar`、`hasStMacros`）与 `regex_scripts` 数量；
   - 按需用 `--index N` / `--section regex` / `--section extensions` 精读关键条目；
   - 用 `<STUDIO_CLI> scaffold <presetPath> --kind preset --out /tmp/preset-draft.json` 生成干净初稿（已自动把 `chatHistory` 之后的模块标为 `placement: "tail"`）和告警清单。

2. **剥离 ST 协议 hack，按三层架构死守前缀缓存（Prefix Cache First）**：
   - **三层放置准则**：
     - `placement: "system"`（`SessionStart` 前置常驻）：人设、文风、叙事纪律、内部思考步骤（100% 静态缓存）。
     - `placement: "tail"`（`SessionStart` 底部常驻，位于角色卡与 `#0 开场白` 之后、Turn 1 之前）：原预设放在 `chatHistory` 之后的 `防抢话`、`底部破限`、`最终检查`——**既保留后置高注意力权重，又 100% 命中静态前缀缓存、绝不随轮次重复膨胀**！
     - `preRules` / `beforeTurn`（每轮 `PreInvocation` 动态尾部）：**仅限**真正按轮次间隔（`every_n_turns`）或关键词动态触发的短提醒；切勿把长篇静态规则塞进 `trigger: "always"` 的 `preRules`。
   - **必删 / 必改的社区预设常见陷阱**：
     - 删除或停用：`ChatSquash`、`<|sep|>`/`<|merge|>`、`<｜Assistant｜>` 预填块、`role: "assistant"` / `role: "user"` 伪多轮拒绝道歉块（如“诱导拒绝 + 道歉形式”）、SPreset `soliumbra` / `game_content` 强制工具调用块（如“直接从工具调用开始，不要回复其它内容”——与主框流式直出正文完全冲突！）；
     - 删除夹在 `worldInfo` / `charDescription` / `chatHistory` / `{{lastUserMessage}}` 两侧的成对空壳包裹模块（如 `资料开始/结束`、`砚台_始/终`），避免拍平后变成相邻空标签；
     - 删除纯现实钟表模块（如仅含 `日期：{{isodate}} 时间：{{isotime}}` 的条目，避免剥离动态宏后留下空残骸）；
     - **`{{setvar::X::规则正文}}` → `{{getvar::X}}` 组装型预设**（如灰魂系）：`PromptEngine` 不执行运行时 `setvar`/`getvar`，请将含实际写作/思维链规则的 `{{setvar::X::正文}}` 直接内联展开为独立可开关模块的正文，并移除 `变量清空` 与纯 `{{getvar::...}}` 空汇总壳；
     - 把显式 `<think_nya>` 等外显思考标签改写为引导模型使用 **原生内部思考块**。

3. **对齐流式 + 同轮提交输出契约（必须同步洗净顶层契约与全部 `modules/*.md` 子模块）**：
   - `outputContractTheater`（`output_theater.md`）必须指示主对话框**逐字流式输出纯净 Markdown 正文**（严禁套 `<game>`/`<options>`/`<comment>` 外壳，严禁在正文中裸出 HTML `<div>`/`<style>`，正文末尾严禁写 `✦`），正文写完后**在同一次响应内立即附带调用 `rp_commit_turn`** 仅提交元数据（`options`、`comment`、`summary`、`tags`、`hud`、`panels`、`panelPatches`、`directorNotes`、`status`，绝不传 `game`）；`outputContractChat`（`output_chat.md`）指示自然回复且不调用 `rp_commit_turn`。
   - **逐个清查 `modules/*.md` 与 `pre_rules/*.md`**：把所有要求输出 `<game>`、`<options>`、`<comment>`、`<summary>` 等旧 XML 标签的指令或示例，逐一改写为填入同轮 `rp_commit_turn` 对应参数（纯 `<game>` 包裹模块移除或停用）。
   - **状态栏与持久化面板**：原预设自带状态栏、场记卡、人物面板时，优先映射到 `rp_commit_turn.panels`（长期维护的状态看板引导首轮传 `persist: true` + 模板内用 `{{hud.<key>|默认值}}` 联动 `rp_commit_turn.hud` 更新高频数值 + 低频结构增删用 `panelPatches: [{ key, edits: [{ target, replacement }] }]` 精确替换；未公开的导演暗线伏笔引导使用 `directorNotes`）。注意：`panels` 的 HTML 在隔离 Shadow DOM 中渲染（需自带内联 `<style>` 或用 Markdown），而 `customCss: { shared, sidebar, turnBar }` 用于定制外层阅读器与底栏外壳皮肤。

4. **单选档位用 `radioGroup`（如多套文风/人称/NSFW 档位归并同一 `radioGroup`），快捷控制用 `quickActions`**。

5. **落盘后必须冒烟测试 + 完整性校验 + Diff 审阅**：
   - 新预设：`<STUDIO_CLI> save preset <file> --activate`；改已有预设：直接 `edit_file` `<absDir>` 下对应文件（或 `save preset <file> --no-commit`）；
   - `<STUDIO_CLI> test-preset <presetId>`（验证 `preRules`、`postRegex`、`postExtractTags` 及 `processor.mjs` 零报错）；
   - `<STUDIO_CLI> validate`（确认零 error）；
   - 若修改了已有预设，运行 `<STUDIO_CLI> git-diff preset <presetId>` 请用户审阅，确认后 `<STUDIO_CLI> git-commit preset <presetId> -m "..."`（或 `git-rollback` 完整回滚）。

## 汇报与收尾

完成后向用户简明汇报：保留了哪些核心巧思、清理了哪些 ST hack、三层模块如何分布与默认开启项，并提醒用户在侧边栏点 `↻` 刷新后，新建空白对话切 `rp-director` 发 `/rp` 开玩。
