---
name: port-preset
description: >-
  将任意 SillyTavern OpenAI 预设（包括带 EJS 条件脚本、SPreset/catgodml 宏、regex_scripts、内置状态栏或专属 CSS 的复杂社区预设）精译移植为干净、高缓存的 AgyTavern 原生预设 JSON 与可选伴生 .processor.mjs 处理器。触发词：/port-preset、移植预设、魔改预设导入。
---

# 预设精译移植 (`/port-preset`)

本技能用于由 `rp-studio-editor` 将复杂的第三方 SillyTavern 预设**编译/翻译**为 AgyTavern 原生预设，剥离所有仅用于绕过 ST 局限的协议 hack，完整保留作者真正的写作规则、思考链、单选档位、结构化输出板块、HTML 状态栏、自定义 CSS 与预处理/后处理逻辑。

## 目标产物位置

- 预设独立仓库：通过 `node scripts/studio-cli.mjs save preset <tmp.json> --activate`（修改已有预设时加 `--no-commit` 留待审阅 diff）原子拆包写入 `data/presets/<safe_id>/`（含 `.git/`、`meta.json`、`persona_role.md`、`output_theater.md`、`output_chat.md`、`modules/*.md`、`pre_rules/*.md`、`css/*.css`）。
- 可选伴生处理器（仅当预设含无法用声明式规则表达的动态脚本/状态机时创建）：`data/presets/<safe_id>/processor.mjs`（与预设同仓追踪版本，在 `meta.json` 写 `"processorFile": "processor.mjs"`）。
- 绝不修改只读挂载的 `/mnt/st-data/`。

## 移植 5 条铁律

1. **先用 CLI 切片检查 + 机械脚手架，绝不把 1.8MB JSON 原样硬塞上下文**：
   - 第一步跑 `node scripts/studio-cli.mjs inspect-st <presetPath>` 获取模块目录、EJS/宏标记和 `regex_scripts` 数量；
   - 按需用 `--index N` / `--section regex` 精读关键模块；
   - 用 `node scripts/studio-cli.mjs scaffold <presetPath> --kind preset --out /tmp/preset-draft.json` 生成干净骨架和“待人工精译清单”。
2. **剥离 ST 专用 hack，保前缀缓存（Prefix Cache First）**：
   - 丢弃 `ChatSquash`、`<|sep|>`/`<|merge|>`、伪造 `thoughtSignature`/`tool_calls`、动态 `{{time}}` 钟表宏、空排版占位符；
   - 把显式 `<think_nya>` 等外显思考标签改写为引导模型使用 **原生内部思考块**；
   - 静态文风/人设/思考步骤放 `placement: "system"`；动态每轮提醒放 `preRules` 或 `beforeTurn`。
3. **对齐流式 + 同轮提交输出契约（必须同步洗净顶层契约与全部 `modules/*.md` 子模块）**：
   - `outputContractTheater`（`output_theater.md`）必须指示主对话框**逐字流式输出纯净正文**（严禁套 `<game>`/`<options>`/`<comment>` 外壳），正文写完后**必须在同一次响应内立即附带调用 `rp_commit_turn`** 仅提交元数据（`options`、`comment`、`tags`、`panels`、`status` 按原预设需求按需填写，绝不再写“把正文放进 `game` 参数”）；`outputContractChat`（`output_chat.md`）指示自然回复且不调用 `rp_commit_turn`。
   - **逐个清查 `scaffold` 拆出的 `modules/*.md` 与 `pre_rules/*.md`**：机械脚手架不会自动改写子模块正文里的旧 XML 标签模板；凡是子模块中要求输出 `<game>`、`<options><option>...</option></options>`、`<comment>`、`<summary>` 等旧酒馆回合外壳标签的指令或格式示例，**必须逐一改写为填入同一次响应 `rp_commit_turn` 对应的 `options` / `comment` / `panels` / `summary` 参数**（纯 `<game>` 包裹模块保持 `enabled: false` 或移除），彻底消除子模块与尾部流式锚点的指令打架。
   - 原预设自带 HTML/Markdown 状态栏、折叠内心话、背景动态时，优先映射到 `rp_commit_turn.panels`（或确需内联穿插时配置 `postExtractTags`，支持在侧边栏与底栏隔离渲染 HTML + 局部 `<style>`），必要时写入 `customCss: { shared, sidebar, turnBar }`。
4. **单选档位用 `radioGroup`，快捷控制用 `quickActions`**。
5. **落盘后必须冒烟测试 + 完整性校验 + Diff 审阅**：
   - 新预设：`node scripts/studio-cli.mjs save preset <file> --activate`；改已有预设：直接 `edit_file` 对应 `modules/*.md` / `output_theater.md` / `css/*.css` / `processor.mjs`（或 `save preset <file> --no-commit`）；
   - `node scripts/studio-cli.mjs test-preset <presetId>`（验证 `preRules`、`postRegex`、`postExtractTags` 及 `processor.mjs` 零报错）
   - `node scripts/studio-cli.mjs validate`（确认零 error）
   - 若修改了已有预设，运行 `git -C data/presets/<presetId> -c core.quotePath=false diff` 请用户审阅，确认后 `git commit` 或按需回滚。

## 汇报与收尾

完成后向用户简明汇报：拆出了哪些核心巧思、剥掉了哪些 ST hack、默认开启哪些模块与状态栏/CSS，并提醒用户在 AgyTavern 侧边栏点 `↻` 刷新后，新开空白对话切 `rp-director` 发送 `/rp` 并在右侧选卡启动生效。
