# Codex 适配说明与配置

AgyTavern 已将核心游玩、阅读与工坊能力适配到 Codex（复用现有剧情引擎、资产格式、世界书、扩展、持久化面板与 React 阅读器，并完全保持 Antigravity 端兼容）。

- **Director（游玩入口）**：线程绑定、延迟注卡、完整启用预设与世界书、同线程 OOC、正文自动归档（兼容直调工具与 Astra code-mode `exec` 多段正文）、整楼/局部修订、持久面板与增量补丁、扩展与跑团骰子、`/continue` 断点续传、6 维压缩后无损重注、原生 Fork / Revert 楼层与变量同步，以及原生 Codex MCP App 侧边栏阅读器（保留本地浏览器回退）。
- **Editor（工坊入口）**：独立改卡项目，自动载入当前启用预设与 Taste，支持 `/rp-preset` 切换，保留 Codex 原生文件/终端/Git 能力，并开放 6 个只读酒馆 MCP 工具（可回查 Codex 历史 OOC 讨论、检索世界书、列分支直跳链接、做数据体检），禁止写入剧情楼。

两个入口可指向同一个包含 `data/` 的工作区目录。首轮验证建议先用隔离测试目录，避免让 Antigravity 与 Codex 同时写入同一个剧目。

## 构建与项目配置

在 Linux 或 macOS 的 AgyTavern 源码目录运行以下命令（将 `<workspace>` 替换为包含 `data/` 的工作区目录）。脚本仅打印 TOML 片段，不会修改你的实时配置、安装插件或授权工具。

```sh
npm ci
npm run build:server
npm run build:ui
node scripts/codex-config.mjs director /path/to/workspace
node scripts/codex-config.mjs editor /path/to/workspace
```

> 说明：普通 `npm run build` 会额外执行 Antigravity 插件安装脚本；Codex 适配请直接使用 `npm run build:server` 与 `npm run build:ui`。

- **游玩项目（如 `RP-Play`）** 的 `.codex/config.toml` 合并 `director` 输出：
  - `compact_prompt`：内置 6 维活态导演压缩提示。
  - `[mcp_servers.tavern]`（`AGY_TAVERN_HOST = "codex"`）：开放 `rp_open_reader`（声明 `ui://agy-tavern/reader.html` 与 `openai/ui` 对话右侧栏/全局侧栏入口）、`rp_commit_turn`、`rp_recall_floors`、`rp_search_lore`、`rp_ext_call`、`rp_list_sessions`、`rp_read_reference`，以及仅对 MCP App 界面可见的 `rp_app_dispatch`（对模型隐藏）。
  - Hooks：`SessionStart`、`PostCompact`、`UserPromptSubmit`、`Stop`、`Interrupt`（附带 `additionalContextLimit = 0`）。如需退回独立本地浏览器阅读器，可在 Hook 环境变量中显式设置 `AGY_TAVERN_READER=browser`。
- **工坊项目（如 `AgyTavern`）** 的 `.codex/config.toml` 合并 `editor` 输出：
  - `[mcp_servers.tavern]`（`AGY_TAVERN_HOST = "codex-editor"`）：仅开放 6 个只读工坊工具（`rp_inspect_campaign_index`、`rp_list_sessions`、`rp_recall_floors`、`rp_search_lore`、`rp_read_reference`、`rp_validate_data`），强制显式传入 `campaignId`（多分支时强制 `branchId`）。
  - Hooks：`SessionStart`、`UserPromptSubmit`（附带 `additionalContextLimit = 0`）。文件工具、终端与 Git 权限沿用项目设置。
  - 可按需将 `plugin/skills/` 下的工坊技能（`port-preset`、`port-card`、`migrate-chat`、`export-novel`、`extract-taste`、`rp-preset`）软链到工坊项目的 `.agents/skills/` 中使用。
- 两个入口必须分别合并到各自项目，避免全局加载、重复注册同名服务或在同一项目叠加两套 Hook。按 Codex 提示确认项目与 Hook 信任；源码或工作区路径变更后请重新生成 TOML。
- **Docker / SSH 远程沙盒**：如果在容器内通过远程 SSH 运行 Codex Desktop，除挂载 `codex` 主二进制外，需一并挂载同目录下的 `codex-code-mode-host` 到 `/usr/local/bin/codex-code-mode-host`（`gpt-6.3-astra` 等 code-mode 模型调用所有 MCP 工具均依赖该宿主进程）。

## 游玩与命令

1. **开局与阅读器**：
   - 在空白 Codex 线程发送 `/rp`：导演会立即调用 `rp_open_reader` 在 Codex 原生 MCP App 界面中打开 AgyTavern 阅读器（支持通过 `openai/ui` 挂入对话右侧边栏，无需本地端口转发）。也可直接在阅读器中选卡点击 **「▶ 新开并启动」**、**「💬 筹备」** 或 **「▶ 续接此档」**（发首句消息前可随时换卡、切开场白或切换剧场/OOC）。
   - 若在纯 CLI 环境下需使用独立浏览器阅读器，给 Director Hook 加上 `AGY_TAVERN_READER=browser` 即可在 `/rp` 时启动并复用本机 `127.0.0.1` / `localhost` 阅读器。
   - 也可直接发送 `/rp <剧目名或ID> [分支ID]` 显式绑定尚未绑定其他会话的剧目。已绑定且已发言的线程不允许改绑其他剧目。
2. **延迟注卡与世界书**：
   - 绑定后第一条实际输入（剧场或 OOC）才一次性注入角色卡、预设、常驻世界书、Taste 锚点与 `#0` 开场白，并执行 `SessionStart` 处理器。
   - 动态世界书在剧场与 OOC 之间共享去重记录；开启「世界书触发回显」后通过 Hook `systemMessage` 提示本轮新触发词条；阅读器顶栏同步展示上下文 token 用量、缓存命中率与已触发世界书清单。
3. **同线程 OOC 与模式切换**：
   - `/ooc <内容>`：单轮临时场外讨论（支持带引用前缀），不落剧情楼，下一轮自动恢复剧场。
   - `/ooc on`（或 `开启`/`锁定`）：切入持久 OOC；`/ooc off`（或 `关闭`/`退出`）或 `/theater`：切回剧场；`/theater <行动>`：一步切回剧场并执行该行动；单独发 `/ooc` 查看当前模式与帮助。
   - OOC 回复的字节范围记录在运行态索引中，供工坊 `rp_recall_floors(mode: "chat")` / `/extract-taste` 回溯。
4. **流式正文、修订与持久面板**：
   - 剧场正文直接输出到主聊天，随后模型同轮调用 `rp_commit_turn` 仅提交元数据（选项、摘要、标签、面板与 `panelPatches`）。服务端从本轮 rollout 捕获正文（同时兼容直调 `function_call` 与 Astra code-mode `exec` 跨骰点多段正文），忽略模型传入的 `game` / `userMessage`，成功后只返回简短楼号回执，不回灌整份楼层数据。
   - 支持整楼重写（`amend: true`）与局部续改（`amend: true, amendAfterAnchor: "..."`），保留原楼号、原行动与历史版本；锚点未命中时同轮重试无需重输正文。
5. **扩展、掷骰与断点续传**：
   - 启用 `dice` 扩展后支持 `/r`、`/roll` 本地掷骰或带行动掷骰，以及模型调用 `rp_ext_call`。
   - 生成中断（`Interrupt`）或漏调 `rp_commit_turn` 时，Reader 暂存的流式增量与 rollout 正文会被保留；发送 `/continue`（或 `/rp-continue`）即可沿用原玩家行动无缝续写或仅补交元数据。
6. **上下文压缩与原生 Fork / Revert**：
   - 原生压缩后，通过 `SessionStart(compact)`（或 `PostCompact` 兜底）自动一次性重注完整设定、持久化面板、状态变量与最近 N 轮原文，不重放开局处理器。
   - 原生 Fork 在新线程打开 AgyTavern 侧栏时即通过 `thread/read` 自动发现 `forkedFromId` 并建分支绑定（无需先发首句）；同线程编辑/撤回（Revert）投影楼层与变量的同时保留当前手动切换的剧场/OOC 模式，且绝不删改旧楼层记录。
   - 发送 `/sessions`（或 `/sessions all` / `/sessions 全部`）可输出 `codex://threads/<threadId>` 直跳链接。

## 工坊使用

- 新开工坊线程自动载入当前激活预设的全部启用模块与全局 Taste 锚点。
- `/rp-preset`（或 `/rp-preset list`）列出可用预设，`/rp-preset <预设名或ID>` 切换，`/rp-preset reload` 重载，`/rp-preset --campaign <剧目>` 带入剧目预设与专属 Taste，`/rp-preset off` 停用写作预设。
- 改卡、世界书与预设仍遵循每资产独立 Git 仓库工作流，配合 `node scripts/studio-cli.mjs` 完成切片检查、导入导出与校验。

## 存储、隔离与验证

- Codex 分支以 `codex:<threadId>` 标识，运行态保存在 `data/runtime/codex-<threadId>.json`（含绑定、已注入世界书键、token 用量、OOC 坐标与活跃回合，请勿当作一次性缓存清空）；本地阅读器复用状态保存在 `codex-<threadId>.reader.json`，关闭后自动清理。
- MCP 通过宿主 `_meta` 核对 `threadId`、`turn_id` 与 `callId`，按线程目录锁串行写入，回合内重试自动去重，拒绝过期回合、错绑或正文缺失/歧义提交。异常退出若残留 `codex-*.lock` 空目录，确认对应 Hook 与服务已停止后再手动清理。
- 阅读器按线程独立隔离：不改写全局 `activeCampaignId` / `activeBranchId`，选项直发前核对目标线程、分支、最新楼层 ID 与空闲状态，`/reader` 动态应用外链图床 CSP 白名单，且禁用 Antigravity 专属宿主主题包与插件自动更新。
- 自动化验证：运行 `npm test`（包含交错提交、重试去重、修订/局部改写重试、OOC 回溯、工坊只读 MCP、断点续传、压缩重注、Fork/Revert 投影、本地 Reader HTTP 与 CSP 隔离等测试）。

## 当前边界

- **暂未实现 Swipe 干净重抽**：按当前目标先完成现有功能对齐；利用原生 `thread/fork` 隐藏候选线程的酒馆式 Swipe 留待后续设计。
- **Reader 与主题载体**：默认走 Codex 原生 MCP App（`ui://agy-tavern/reader.html` + `openai/ui` 侧栏入口），支持「跟随宿主」自动贴合 Codex Desktop 明暗配色，同时保留 `AGY_TAVERN_READER=browser` 作为独立浏览器兜底；Antigravity 专属宿主主题包与左侧行内 `turn-bar` 卡片在 Codex 模式下默认关闭。
