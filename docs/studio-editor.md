# AgyTavern 工坊助手 (`rp-studio-editor`) 使用指南

AgyTavern 内置了两个分工明确的专用 Agent：

| Agent | 职责 | 权限 | 对话钩子 |
| --- | --- | --- | --- |
| **`rp-director`** | 写剧情、扮演角色 | 不能读写文件或使用终端，只能调用 RP 工具 | 发送 `/rp` 并在右侧栏选卡后接管该局 |
| **`rp-studio-editor`** | 制卡、改卡、移植复杂预设/卡、迁移老档、润色小说、写 CSS 皮肤、数据排错 | 文件读写 + 终端（遵循 Antigravity 权限设置）+ 检索工具 | 不绑定剧目，不影响游玩对话 |

---

## 一、如何打开工坊助手？

1. 在 Antigravity 左侧点击 **New Conversation** 新建一条对话；
2. 把输入框左下角的 Agent 切换为 **`rp-studio-editor`**；
3. **不知道怎么开口时，发一句「你好」或「你能做什么」**。它会先查看工作区里已有的卡、预设和剧目，再给出带编号的功能菜单和示例，回复数字或发文件路径即可开始。

---

## 二、什么时候用侧边栏一键导入，什么时候用 `rp-studio-editor`？

- **普通资产直接拖进侧边栏**（不经过模型）：标准 SillyTavern PNG/JSON 角色卡、世界书、普通预设、普通 `.jsonl` 聊天记录、一键导出纯小说。
- **以下情况适合交给 `rp-studio-editor`**：
  - 社区热门重型预设（带 EJS 条件脚本、大量宏、复杂 `regex_scripts`、动态状态栏或单选互斥组）；
  - 带 `tavern_helper` / MVU 变量机制 / 复杂 HTML 状态栏 / 内嵌正则的角色卡；
  - 几十上百楼的 SillyTavern 老聊天记录，想导入的同时自动补齐 6 维前情提要与状态变量；
  - 想把玩完的剧目真正**润色成一本有章节名、玩家动作自然融入叙事的小说**；
  - 不会写 CSS，但想用自然语言定制一套好看的阅读器与每轮底栏皮肤；
  - 想对照自己打过 ⭐ 标星的楼层，把文风偏好固化下来，或给角色卡/世界书做批量调整。

---

## 三、常见场景与示例话术

### 1. 移植复杂 SillyTavern 预设（`/port-preset`）
> `/port-preset 请帮我精译这个酒馆预设：/path/to/preset.json。保留它的核心文风和可开关模块，把 EJS/正则规则适配成 AgyTavern 原生预设并测试通过。`

它会先分段检查结构，再迁移可开关模块、单选互斥组、正则或伴生处理器，最后用 `test-preset` 测试通过后保存并启用。

### 2. 迁移或深度改写复杂角色卡（`/port-card`）
> `/port-card 请帮我深度导入这张卡：/path/to/character.png。保留原立绘，把它的 HTML 状态栏适配到 panels，把 MVU/正则逻辑整理干净，并检查内嵌世界书有没有重复词条。`

日常改卡也可以直接说：
> `请帮我把角色卡「雾钟馆主」的性格微调一下：前期别太快交底，多保留一点防备心；顺便往它的内嵌世界书里加一条关于旧港灯塔的触发词条。`

### 3. 迁移 SillyTavern 长聊天记录并续玩（`/migrate-chat`）
> `/migrate-chat 请帮我导入这份酒馆聊天记录：/path/to/chat.jsonl。记录有 60 多楼，导入后顺便提炼一份 6 维前情摘要和当前状态变量，方便我直接在新对话接着最后一楼玩。`

### 4. 把剧目导出并润色成小说（`/export-novel`）

> **说明**：`rp-studio-editor` 不绑定剧目，可在话术里写明剧目名，或在侧边栏「设置 → 导入与导出」点 **「✨ Studio 精修成书」** 自动带上剧目。没写剧目名且有多局存档时，它会先列出剧目让你选。

- **只要直接导出**：
  > `/export-novel 把剧目「雾钟塔夜谈」导出成单文件 HTML 电子书，每 6 楼一章，不要包含玩家行动指令。`
- **要真正精修成书**：
  > `/export-novel 请先导出剧目「雾钟塔夜谈」的底稿，然后帮我分段润色：把我的行动指令自然融进正文里，统一标点与称呼，按剧情转折重新分章并起好听的章名，最后保存成新的 Markdown 文件。`

### 5. 根据 ⭐ 标星楼层提炼个人口味锚点（`/extract-taste`）
> `/extract-taste 请结合剧目「雾钟塔夜谈」里我打过星标的楼层、批注和历史 OOC 讨论，帮我提炼一份「我喜欢的写法 vs 避雷点」草案，我看过没问题再写入口味锚点。`

（口味锚点支持 **全局 → 角色卡 → 卡×预设 → 本剧目** 四层叠加，提炼后可按需写入任意一层。）

### 6. 用自然语言写一套阅读器与底栏 CSS 皮肤
> `请帮我给 AgyTavern 写一套复古羊皮纸 + 暗红点缀的全局自定义 CSS，侧边栏和每轮底栏都要协调，正文用衬线体、对话高亮柔和一点，写完直接帮我保存进全局配置。`

（如果只针对某张角色卡或某个预设定制皮肤，直接告诉它「写到角色卡 XXX 的卡级 customCss 里」即可。）

### 7. 从零制卡、读参考书建世界书、或排查数据问题
- **照着参考小说/设定集制卡**（把原著 `.txt` / `.md` 放到 `data/references/` 下）：
  > `我往 data/references/ 放了一本设定集，请你先读一下目录和主要人物设定，帮我新建一张主角角色卡和一本配套世界书。`
- **调试世界书为什么没触发 / 数据体检**：
  > `帮我测试一下刚才那句话「推开钟楼铁门」在当前剧目里会触发哪些世界书词条，顺便把整个 data/ 目录校验一遍看有没有格式或正则报错。`

---

## 四、文件权限与安全边界

- **工作区外文件怎么给它看？**
  - `rp-studio-editor` 的文件工具和终端（`studio-cli.mjs`）**遵循你在 Antigravity 设置里选择的权限档位**：
  - **日常用法（不开 Turbo）**：先把角色卡/预设拖进右侧侧边栏（会存入工作区 `data/`），或放进当前打开的文件夹，即可直接处理，无需确认。
  - **直接给出任意路径**：在默认 `Request Review` / `Auto` 下会弹窗确认一次；开启 **Turbo**（或在 Settings 中允许访问工作区外文件）后，可以直接读取桌面、下载目录或本机 SillyTavern 目录中的文件。
- **不修改原文件**：SillyTavern 目录和 `data/references/` 下的参考书只读不写。
- **每个资产一个 Git 仓库（可逐行审阅、随时回滚）**：
  - 每张角色卡（`data/cards/<id>/`）、每本世界书（`data/worldbooks/<id>/`）、每个预设（`data/presets/<id>/`）都有自己的 Git 仓库（含立绘），长文本（人设、开场白、世界书条目 `lore/*.md` / `entries/*.md`、预设模块 `modules/*.md`、三层 CSS `css/*.css`、伴生脚本 `processor.mjs`）各自保存为单独文件。
  - 修改已有资产时，`rp-studio-editor` 会先保留未提交的改动，校验后用 `git -C data/<kind>s/<id> diff` 展示变更；你审阅后可让它提交或回滚。
- **非标准格式**：遇到非标准的社区导出包时，`rp-studio-editor` 可以在终端里写临时脚本转换。

---

## 附：内置 CLI 速查

`rp-studio-editor` 使用仓库自带的命令行工具 `scripts/studio-cli.mjs`（Release 压缩包中同样可用）：

```bash
node scripts/studio-cli.mjs list                                          # 列出本地卡/世界书/预设与 ST 目录
node scripts/studio-cli.mjs inspect-st <file> [--section regex]           # 分段检查大体积 ST 预设/卡/聊天记录
node scripts/studio-cli.mjs scaffold <file> [--out draft.json]            # 解析并列出未处理的 EJS/宏
node scripts/studio-cli.mjs save <card|worldbook|preset> <file> [--no-commit] # 保存并拆分到资产仓库
node scripts/studio-cli.mjs test-preset <presetId>                        # 试运行预设规则与处理器
node scripts/studio-cli.mjs test-lore <campaignId> --text "..."           # 测试世界书关键词与递归触发
node scripts/studio-cli.mjs export <kind> <id> [--out path]               # 导出小说/酒馆聊天/卡/预设/备份包
node scripts/studio-cli.mjs validate                                      # 校验 data/ 数据
# 版本审阅与回滚直接使用原生 git（每个资产目录都是独立仓库）：
git -C data/cards/<id> -c core.quotePath=false diff                       # 查看未提交改动
git -C data/cards/<id> log --oneline                                      # 查看历史版本
```
