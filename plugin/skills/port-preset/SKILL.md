---
name: port-preset
description: >-
  将任意 SillyTavern OpenAI 预设（包括带 EJS 条件脚本、SPreset/catgodml 宏、正则预处理/后处理、内置状态栏或专属档案馆模板的复杂社区预设）精译移植为干净、高缓存的 AgyTavern 原生预设 JSON 与可选伴生 .processor.mjs 处理器。触发词：/port-preset、移植预设、魔改预设导入。
---

# 预设精译移植 (`/port-preset`)

本技能用于由 `rp-studio-editor` 将复杂的第三方 SillyTavern 预设**编译/翻译**为 AgyTavern 原生预设，剥离所有仅用于绕过 ST 局限的协议 hack，完整保留作者真正的写作规则、思考链、单选档位、结构化输出板块与预处理/后处理逻辑。

## 目标产物位置

- 主配置文件：`<workspace>/data/presets/<safe_id>.json`
- 可选伴生处理器（仅当预设含无法用声明式规则表达的动态脚本/状态机时创建）：`<workspace>/data/presets/<safe_id>.processor.mjs`
- 绝不修改只读挂载的 `/mnt/st-data/`。

## 移植原则（5 条铁律）

1. **剥离 ST 专用 hack，绝不生搬硬套**：
   - 丢弃 `SPreset配置` 的 `ChatSquash`、`<|sep|>`/`<|merge|>`、伪造 `thoughtSignature`/`tool_calls`、前端 HTML 折叠皮肤正则、空排版占位符（`<user>`/`</char>`/`Chat History` 等）。
   - 将原预设中依赖 `<think_nya>` 或外部思考标签的引导语，改写为引导模型在 **原生内部思考块** 中推演，禁止在 `game` 正文里输出思考标签。
2. **保前缀缓存（Prefix Cache First）**：
   - 所有静态写作、人设、文风、防全知、思考步骤模块一律放 `placement: "system"`（`SessionStart` 一次性静态注入）。
   - 若原预设用 EJS（`<% if (...) %>`）按档位裁剪静态提示词，直接把每个档位拆成干净的 `modules[]` 开关或 `radioGroup` 互斥组，或在 `.processor.mjs` 的 `beforeSessionStart` 中一次性算完——**严禁每轮改写前文历史**。
   - 只有真正随每轮变化的轻提醒/状态增量，才通过 `preRules` 或 `beforeTurn` 追加在当轮尾部。
3. **不强绑猫神三件套**：
   - 根据原预设实际结构编写 `outputContractTheater`：
     - 仅 `game` 为必填；
     - 原预设要选项才要求填 `options`，要留言才要求填 `comment` 并设定 `commentLabel`；
     - 原预设自带状态栏、好感面板、场记卡、角色内心话、背景 NPC 动态、双语对照等，统一映射到 `rp_commit_turn` 的 `tags`（顶部键值徽章）与 `panels`（底部卡片/默认折叠块），或配好 `postExtractTags` 自动抽取！
4. **单选档位用 `radioGroup`，快捷控制用 `quickActions`**：
   - 文风多选一、视角切换、尺度档位等互斥项，给同组模块填相同的 `radioGroup` 字符串（UI 自动互斥单选）。
   - 原预设悬浮球/控制台里的触发型动作按钮（如“本轮深度推演”“刷新人物关系卡”），写成 `quickActions[]`。
5. **压缩模板走 `compactionTemplate` 插槽**：
   - 若原预设自带好用的“档案馆/场记压缩格式”，写入 `compactionTemplate`；否则留空（默认使用 AgyTavern 内置 6 维活态导演档案模板）。

## AgyTavern 原生预设 JSON Schema

```json
{
  "id": "my_preset_id",
  "name": "人类可读预设名",
  "sourcePath": "/mnt/st-data/OpenAI Settings/xxx.json",
  "importedAt": "2026-12-16T00:00:00.000Z",
  "personaRolePrompt": "叙事导演/写手总纲（不含编程身份）",
  "commentLabel": "可选：留言框自定义标题，不用留言可省略",
  "compactionTemplate": "可选：覆盖默认 6 维档案的专属压缩模板，留空则用默认",
  "outputContractTheater": "告诉 rp-director 正文模式调用 rp_commit_turn 时应填哪些字段（game 必填，按需填 options/comment/tags/panels）",
  "outputContractChat": "告诉 rp-director OOC 自由讨论模式的行为",
  "modules": [
    {
      "id": "mod_style_a",
      "name": "模块显示名",
      "category": "分组名",
      "radioGroup": "可选：同组互斥单选名",
      "content": "干净无宏脏代码的纯指令文本",
      "enabled": true,
      "placement": "system"
    }
  ],
  "quickActions": [
    {
      "id": "deep_think",
      "label": "深度推演本轮",
      "prompt": "本轮请在内部思考块做完整逐帧导演推演后再落笔。",
      "mode": "theater"
    }
  ],
  "preRules": [
    {
      "id": "check_every_5",
      "name": "每5轮节奏自查",
      "enabled": true,
      "trigger": "every_n_turns",
      "intervalTurns": 5,
      "mode": "theater",
      "content": "请复核当前所有在场角色的位置、衣着与信息差边界。"
    }
  ],
  "postExtractTags": [
    {
      "tag": "status",
      "title": "状态栏",
      "collapsible": true,
      "defaultCollapsed": false,
      "stripFromGame": true
    },
    {
      "tag": "details",
      "title": "折叠详情",
      "collapsible": true,
      "defaultCollapsed": true,
      "stripFromGame": true
    }
  ],
  "postRegex": [
    {
      "name": "strip_stray_think",
      "pattern": "</?think[^>]*>",
      "flags": "gi",
      "replacement": "",
      "target": "game"
    }
  ],
  "processorFile": "可选：my_preset_id.processor.mjs（位于 data/presets/ 同目录）"
}
```

## 伴生处理器 `.processor.mjs` 接口（可选）

仅当声明式 `preRules` / `postExtractTags` / `postRegex` 不足（例如需要按开关动态拼装文本、维护好感度/物品等持久化 `vars` 状态机）时创建：

```js
// data/presets/<safe_id>.processor.mjs
export default {
  // 1. 开局静态预处理（仅 SessionStart 跑一次，100% 保前缀缓存）
  async beforeSessionStart({ campaign, card, preset, vars, sections }) {
    return {
      extraSections: [], // 可追加计算后的静态段落
      varsPatch: {},     // 可初始化剧目 vars.json
    };
  },

  // 2. 每轮发送前预处理（追加在当轮尾部，不改前文）
  async beforeTurn({ campaign, card, preset, vars, lastUserInput, turnCount, mode }) {
    return {
      extraTail: '',     // 可按状态/回合/关键词动态追加尾注
      varsPatch: {},     // 可更新 vars.json
    };
  },

  // 3. 落盘前/后处理（在 rp_commit_turn 保存前执行）
  async afterCommitTurn(turn, { campaign, card, preset, vars }) {
    return {
      // 按需返回修改后的 game / options / comment / tags / panels
      varsPatch: {},     // 解析数值变动写回 vars.json
    };
  },
};
```

## 标准执行流程

1. 用 `read_file` 读取目标原预设 JSON（大文件分段读，重点识别：启用/关闭模块、互斥风格组、EJS/脚本逻辑、正则后处理、输出格式与状态栏要求、压缩/档案馆模板）。
2. 如果原预设体量较大或包含多套互斥子系统（例如好感系统、双语对白、多档文风），先用简洁清单向用户汇报“拆出了哪些核心巧思、哪些 ST hack 会被剥掉、默认开哪些模块”，确认或直接按原预设默认开关落盘。
3. 写入 `<workspace>/data/presets/<safe_id>.json`（及可选 `.processor.mjs`），核对 JSON 格式合法且无未清理的 ST 脏宏。
4. 告知用户在 AgyTavern 面板 **「设定 & 导入」** 顶部的预设下拉框里点一下 `↻` 即可切换到新移植的预设（开新对话后 `SessionStart` 生效）。
