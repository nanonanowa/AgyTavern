# AgyTavern 工坊助手 (`rp-studio-editor`) 使用指南

AgyTavern 内置了两个分工明确的专用 Agent：

| Agent | 职责 | 权限 | 对话钩子 |
| --- | --- | --- | --- |
| **`rp-director`** | 专注沉浸式写剧情、扮演角色 | 零文件读写、零终端（仅 9 个 RP 工具） | 显式 `/rp-start` 后接管该局 |
| **`rp-studio-editor`** | 制卡、改卡、精译复杂预设/卡、迁移老档、润色小说、写 CSS 皮肤、数据排错 | 文件读写 + 终端（遵循用户在 Antigravity 中所选权限档位）+ 全量检索工具 | **100% 静默**，不绑定任何剧目 |

---

## 一、如何打开工坊助手？

1. 在 Antigravity 左侧点击 **New Conversation** 新建一条对话；
2. 把输入框左下角的 Agent 切换为 **`rp-studio-editor`**；
3. **如果你不知道怎么开口，直接发一句「你好」或「你能做什么」**——它会先扫描你当前工作区已有的卡/预设/剧目，并直接弹出一个带编号的功能菜单和示例话术，回个数字或把文件路径丢给它就能开工！

---

## 二、什么时候用侧边栏一键导入，什么时候用 `rp-studio-editor`？

- **普通资产直接拖进侧边栏即可**（零拒答、零 Token 消耗）：标准 SillyTavern PNG/JSON 角色卡、世界书、普通预设、普通 `.jsonl` 聊天记录、一键导出纯小说。
- **遇到以下情况，交给 `rp-studio-editor` 事半功倍**：
  - 社区热门重型预设（带 EJS 条件脚本、大量宏、复杂 `regex_scripts`、动态状态栏或单选互斥组）；
  - 带 `tavern_helper` / MVU 变量机制 / 复杂 HTML 状态栏 / 内嵌正则的角色卡；
  - 几十上百楼的 SillyTavern 老聊天记录，想导入的同时自动补齐 6 维前情提要与状态变量；
  - 想把玩完的剧目真正**润色成一本有章节名、玩家动作自然融入叙事的小说**；
  - 不会写 CSS，但想用自然语言定制一套好看的阅读器与每轮底栏皮肤；
  - 想对照自己打过 ⭐ 标星的楼层，把文风偏好固化下来，或给角色卡/世界书做批量调整。

---

## 三、7 大高频场景 & 直接可复制的话术

### 1. 精译复杂 SillyTavern 预设（`/port-preset`）
> `/port-preset 请帮我精译这个酒馆预设：/path/to/preset.json。保留它的核心文风和可开关模块，把 EJS/正则规则适配成 AgyTavern 原生预设并测试通过。`

它会自动先切片检查结构（不会把 1–2MB 大文件塞爆上下文），把可开关模块、单选互斥组、正则或伴生处理器迁移干净，最后用 `test-preset` 跑一次干跑测试再保存激活。

### 2. 迁移或深度改写复杂角色卡（`/port-card`）
> `/port-card 请帮我深度导入这张卡：/path/to/character.png。保留原立绘，把它的 HTML 状态栏适配到 panels，把 MVU/正则逻辑整理干净，并检查内嵌世界书有没有重复词条。`

日常改卡也可以直接说：
> `请帮我把角色卡「雾钟馆主」的性格微调一下：前期别太快交底，多保留一点防备心；顺便往它的内嵌世界书里加一条关于旧港灯塔的触发词条。`

### 3. 迁移 SillyTavern 长聊天记录并无缝续玩（`/migrate-chat`）
> `/migrate-chat 请帮我导入这份酒馆聊天记录：/path/to/chat.jsonl。记录有 60 多楼，导入后顺便提炼一份 6 维前情摘要和当前状态变量，方便我直接在新对话接着最后一楼玩。`

### 4. 把剧目导出并润色成小说（`/export-novel`）

> **说明**：`rp-studio-editor` 对话本身**不绑定任何剧目**，而是直接读写 `data/` 目录。你可以在话术里直接写出剧目名（或在侧边栏「导入与导出」点 **「✨ Studio 精修成书」** 自动带上剧目 ID）；如果没写剧目名且本地有多局存档，它会先列出所有剧目（标出侧边栏上次选中的那一局）让你挑，不会乱猜。

- **只要快速原汁原味版**：
  > `/export-novel 把剧目「雾钟塔夜谈」导出成单文件 HTML 电子书，每 6 楼一章，不要包含玩家行动指令。`
- **要真正精修成书**：
  > `/export-novel 请先导出剧目「雾钟塔夜谈」的底稿，然后帮我分段润色：把我的行动指令自然融进正文里，统一标点与称呼，按剧情转折重新分章并起好听的章名，最后保存成新的 Markdown 文件。`

### 5. 根据 ⭐ 标星楼层提炼个人口味锚点（`/extract-taste`）
> `/extract-taste 请结合剧目「雾钟塔夜谈」里我打过星标的楼层、批注和历史 OOC 讨论，帮我提炼一份「我喜欢的写法 vs 避雷点」草案，我看过没问题再写入口味锚点。`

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
  - `rp-studio-editor` 的文件工具和终端（`studio-cli.mjs`）**完全遵循你在 Antigravity 设置里选择的权限档位**（不再被插件硬锁沙盒）：
  - **推荐不开 Turbo 的日常用法**：先把角色卡/预设拖进右侧 AgyTavern 侧边栏（自动存进工作区 `data/`），或放进当前打开的文件夹，默认安全模式下即可零弹窗处理。
  - **直接丢电脑任意路径给它**：在默认 `Request Review` / `Auto` 下会弹窗向你确认一次；如果你开启了 **Turbo** 档位（或在 Settings 放行了非工作区文件访问），它可以直接读取你贴给它的桌面、下载目录或本机 SillyTavern 目录下的任意文件。
- **绝不篡改原酒馆文件**：只读扫描的 SillyTavern 目录与 `data/references/` 下的参考书绝不会被修改。
- **每资产独立多文件 Git 仓库（可逐行审阅 Diff & 随时回滚）**：
  - 每张角色卡（`data/cards/<id>/`）、每本世界书（`data/worldbooks/<id>/`）、每个预设（`data/presets/<id>/`）都是独立目录 + 独立 `.git/`（与主仓库严格隔离，含 `avatar.png` 立绘追踪），所有长文本（人设、开场白、世界书条目 `lore/*.md` / `entries/*.md`、预设模块 `modules/*.md`、三层 CSS `css/*.css`、伴生脚本 `processor.mjs`）全部拆为原生 `.md`/`.css`/`.mjs` 文件。
  - 修改已有资产时，`rp-studio-editor` 会先把改动留在工作区未提交，并做完校验后展示 `diff`，你可以在 Antigravity 里逐行审阅后再让它 **提交（`commit`）** 或一句话 **回滚（`rollback`）**。
- **冷门格式也能兜底**：如果遇到非标准社区导出包，`rp-studio-editor` 可以在终端里现写临时转换脚本帮你处理好。

---

## 附：内置 CLI 速查（进阶用户可手动运行）

`rp-studio-editor` 底层使用的是仓库自带的零依赖命令行工具 `scripts/studio-cli.mjs`（同样支持零构建 Release 压缩包环境）：

```bash
node scripts/studio-cli.mjs list                                          # 总览本地卡/世界书/预设（含目录与 gitDirty）与 ST 目录
node scripts/studio-cli.mjs inspect-st <file> [--section regex]           # 切片体检大体积 ST 预设/卡/聊天记录
node scripts/studio-cli.mjs scaffold <file> [--out draft.json]            # 机械解析并列出未译 EJS/宏告警
node scripts/studio-cli.mjs save <card|worldbook|preset> <file> [--no-commit] # 原子拆包落盘到多文件资产仓库
node scripts/studio-cli.mjs git-status [card|worldbook|preset] [id]       # 查看单个或全部资产独立 Git 状态
node scripts/studio-cli.mjs diff <card|worldbook|preset> <id> [--rev REV] # 查看逐行 Markdown/CSS/JS diff
node scripts/studio-cli.mjs commit <card|worldbook|preset> <id> -m "..."  # 审阅认可后提交版本
node scripts/studio-cli.mjs history <card|worldbook|preset> <id>          # 查看单资产历史版本
node scripts/studio-cli.mjs rollback <card|worldbook|preset> <id> [--rev] # 放弃未提交改动或恢复到指定历史版本
node scripts/studio-cli.mjs test-preset <presetId>                        # 干跑冒烟测试预设规则与处理器
node scripts/studio-cli.mjs test-lore <campaignId> --text "..."           # 干跑测试世界书关键词与递归触发
node scripts/studio-cli.mjs export <kind> <id> [--out path]               # 导出小说/酒馆聊天/卡/预设/备份包
node scripts/studio-cli.mjs validate                                      # 校验全盘 data/ 数据完整性
```
