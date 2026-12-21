# AgyTavern

[Codex 适配预览与项目配置](docs/codex.md) · 支持独立的游玩和改卡入口。

基于 **Google Antigravity 原生插件体系**（Custom Agent + Local MCP Server + MCP App 侧边栏阅读器 + Lifecycle Hooks + Skills）打造的沉浸式 RP Studio & 小说阅读器。

> **为什么做 AgyTavern？**
> 让你可以直接在 Antigravity Desktop 里像 SillyTavern 一样管理角色卡、世界书、预设、HTML 状态栏与多分支剧情，同时完整享受原生单会话 **97%+ 前缀缓存命中率**、引导式 **`/compact` 原位无损压缩**，以及**日常编程对话 100% 静默零干扰**。

---

## 一、最快安装（3 选 1）

### 方式 1：一句话让 Antigravity 自己帮你装（最省事）

直接打开 Antigravity 任意普通对话，复制下面这句话发给它：

> 请帮我安装 AgyTavern 插件：从 `https://github.com/nanonanowa/AgyTavern` 下载最新版本（或 `git clone` 到我常用的目录后运行 `npm install && npm run build`），然后执行 `node scripts/setup.mjs install` 把它安全合并注册到 `~/.gemini/config/plugins.json`（保留我原有的其他插件），完成后提醒我重启 Antigravity。

### 方式 2：零代码压缩包安装（推荐，无需跑 `npm install`）

**前置条件**：电脑已安装 **Node.js 20+**（[官网下载 LTS](https://nodejs.org)）与 **Google Antigravity Desktop**。

1. 前往 **[GitHub Releases](https://github.com/nanonanowa/AgyTavern/releases)** 下载最新的 `AgyTavern-vX.Y.Z.zip` 并解压到固定位置（例如 `D:\AgyTavern` 或 `~/AgyTavern`，路径尽量不要频繁移动，因为你的角色卡与存档会保存在同目录的 `data/` 文件夹内）；
2. 运行一键安装器（自动将插件安全合并进 `~/.gemini/config/plugins.json`，自动备份原文件，不影响其他插件）：
   - **Windows**：双击 **`install.bat`**
   - **macOS**：双击 **`install.command`**（若提示未验证开发者，右键 → 打开，或在终端执行 `node scripts/setup.mjs install`）
   - **Linux**：在解压目录终端执行 `node scripts/setup.mjs install`
3. **完全重启 Antigravity Desktop**，左侧边栏就会出现 **Plugins → AgyTavern**！

### 方式 3：从源码构建（适合开发者）

```bash
git clone https://github.com/nanonanowa/AgyTavern.git
cd AgyTavern
npm install
npm run build
npm run setup
```

> **卸载方法**：运行 `node scripts/setup.mjs uninstall` 即可安全移除注册项，**不会删除 `data/` 里的任何角色卡与存档**。

---

## 二、3 分钟快速开玩

1. **导入角色卡**：点击 Antigravity 左侧边栏 **Plugins → AgyTavern**（或在对话右侧 `+ → Plugins → AgyTavern`），直接把 SillyTavern 的 **`.png` 角色卡原图**（或 `.json` 角色卡 / 世界书 / 预设 / `.jsonl` 酒馆聊天记录）拖入引导区。
   - **内置开箱预设**：AgyTavern 自带原创 MIT 叙事预设（含 6 个可开关风格模块），导入卡即可直接玩；同时也支持直接拖入社区常见 ST 预设（如小猫之神等，复杂 EJS/正则预设可交给内置 `rp-studio-editor` 助手运行 `/port-preset` 精译）。
2. **启动一局 RP（绝不污染你的日常编程对话！）**：
   - 在左侧点 **New Conversation** 新建一条**空白对话**；
   - 把输入框左下角 Agent 切换为 **`rp-director`**；
   - 在输入框发送 **`/rp`**（自动拉起右侧 AgyTavern 侧边栏并在新对话挂载 `#0` 锚点卡），然后在右侧栏选好角色卡点击 **「▶ 新开并启动」** 或 **「💬 筹备」**（先 OOC 讨论再开演），即可静音绑定开始！
   - 所有**未主动启动**的普通对话均 100% 静默，完全不影响日常写代码或使用其他 Agent。
3. **推荐模型与思考档位**：
   - 推荐搭配主流长上下文旗舰模型，思考档位建议设在 **中档（Medium）** 或 **中低档**，在文笔沉浸感、人物一致性与指令遵循之间最均衡。

---

## 三、核心亮点与常用玩法

### 1. 主对话流式直出 + 侧边沉浸阅读器 + 宿主全主题联动
- 正文直接在主对话框逐字流式输出，写完自动同步到右侧 AgyTavern 阅读器，并在楼下挂出轻量交互底栏（状态标签、HTML 状态栏面板、导演备注、标星批注、快捷行动选项、`↻ 重写`）。
- **深度适配 Antigravity Desktop 主题与壁纸**：「跟随宿主」模式支持动态解析宿主任意主题（Tokyo Night / Catppuccin / Nord / Dracula / 自定义主题插件等）的主色板与 WCAG 对比度前景字色，内联底栏采用微透卡片与宿主聊天壁纸自然融合；同时提供配套零 Token 全局主题包 **`agy-tavern-themes`**（含带低干扰书页暗纹壁纸的 **`AgyTavern`** 与纯色版 **`AgyTavern Pure`**，均成对支持墨夜暗调 Dark + 暖纸书卷 Light），让左侧主对话区与右侧阅读器彻底同色沉浸阅读。
- 侧边栏亦保留 **3 套独立护眼主题**（墨夜暗调 / 暖纸书页 / 极简浅白）、**沉浸无干扰阅读模式**（隐藏顶栏，`Esc` 退出）、以及快捷选项按键（`Alt+1~4`，防止误触）。

### 2. 长局稳跑：引导式原生 `/compact` + 无损自动重注
- 当上下文条接近提醒阈值时，在输入框输入 `/` 并**从菜单点选 `compact`**（可裸发 `/compact`，也可追加临时要求如 `/compact 保留密室线索`）：
  1. 压缩前，`PreInvocation` 会自动注入 6 维活态导演档案规范、你的 ⭐ 收藏楼层批注与本局 OOC 共识，彻底告别编程模板跑偏与人设遗忘；
  2. 压缩完成后，下一轮发言时插件会**一次性自动无损重注**完整角色卡、预设规则、常驻世界书、状态变量与最近 N 轮原文，并保持后续轮次 **97%+ 前缀缓存命中率**；
  3. 更早的历史原楼层随时保留在本地，导演可按需用 `rp_recall_floors` 闪回原句，你也可以直接在右侧阅读器按 `Ctrl+F` 全文检索并定位到具体行。

### 3. HTML 状态栏 + 三层自定义 CSS（带防误锁安全机制）
- 角色卡与预设输出在 `panels` 中的 **HTML + `<style>` 状态栏**会通过 **Shadow DOM** 沙盒原汁原味渲染（自动剥离 `<script>` 与内联事件，样式不会污染外框）。
- 在 **设定 & 导入 → 外观与 CSS** 中支持 **预设 < 角色卡 < 全局个人** 三层自定义 CSS，同时作用于右侧阅读器与每轮下方控制栏。
- **防误锁保障**：保存新样式自动进入 **10 秒安全试运行倒计时**（超时未确认自动回滚），且随时可按 **`Ctrl+Shift+Alt+0`** 或点击左下角独立安全盾牌一键进入安全模式。
- **外链图床白名单**：默认放行 `*.r2.dev`、`*.r2.cloudflarestorage.com`、`files.catbox.moe`、`cdn.jsdelivr.net`、`raw.githubusercontent.com`，支持在设置页自由增删自定义图片域名。

### 4. SillyTavern 全资产互通 + 纯小说导出 + `rp-studio-editor`
- **机械无损导入导出（零拒答、零 Token 消耗）**：
  - 导入：ST V2/V3 PNG 角色卡（支持 `tEXt`/`zTXt`/`iTXt` 块，自动剥离头像大元数据防止立绘丢失）、JSON 角色卡、世界书（完整保留 4 路次关键词逻辑/递归/正则）、ST 预设、**SillyTavern `.jsonl` 聊天记录**、整局全量备份包；
  - 导出：纯净小说（**单文件昼夜电子书 `.html`** / `.md` / `.txt`，自动清理思考标签与状态栏并智能分章）、完整 Markdown 对话归档、**SillyTavern `.jsonl` 聊天记录**、角色卡 PNG/JSON、世界书 JSON、预设原生/ST JSON、整局全量备份包。
- **AI 精译与精修助手（`rp-studio-editor`）**：遇到带复杂 EJS / MVU 变量脚本 / 复杂正则的酒馆预设与角色卡，或想把剧目润色成书、用自然语言定制阅读器 CSS，切到内置 Agent **`rp-studio-editor`** 即可（新对话发一句 **「你好」** 就能看到互动功能菜单与示例；详细用法见 **[工坊助手使用指南 (`docs/studio-editor.md`)](./docs/studio-editor.md)**）。

### 5. 常用斜杠命令与操作边界（坦诚说明）
| 命令 / 操作 | 作用 |
| --- | --- |
| `/rp` | 打开/对齐右侧 AgyTavern 侧边栏；在全新对话中自动注入 `#0` 会话锚点卡，便于直接在右侧选卡静音启动或 0 楼 OOC 筹备 |
| `/continue` | 额度耗尽/切模型或网络中断后断点续传（自动续写半截正文或仅补交 `rp_commit_turn` 元数据，无损合入右侧阅读器） |
| `/ooc <内容>` | 单轮场外讨论（零切模式，讨论完自动回到剧场）；`/ooc on\|off` 持久切换 |
| `/sessions` | 零模型调用，直接在聊天框输出可点击的 `conversation://` 分支直跳清单 |
| `/compact` | 触发引导式原生上下文压缩（需从 `/` 菜单点选） |
| `↻ 重写本楼` / `✂️ 局部改写` | 原地重写或局部微调最新一楼正文，自动保留 `v1/v2` 版本对比 |
| **彻底删楼 / 回退到更早楼层** | 受 Antigravity 宿主限制，插件无法直接修改历史气泡；请直接在左侧对应气泡点击原生 **Fork / Revert**，右侧分支树会自动发现并同步每条分支的独立剧情与状态变量 |

---

## 四、自动更新与数据安全

- 侧边栏打开时会在后台异步检查一次 GitHub Releases（超时 **3.5 秒**即静默跳过，绝不阻塞离线或弱网启动；可在 **设定 → 外观与 CSS → 版本与更新** 中随时关闭或手动检查）。
- 支持**一键安全更新**（Git 源码安装自动 `git pull && npm run build`，压缩包安装自动拉取官方 Release 覆盖运行文件），**严格不触碰 `data/` 目录**。

### 隐私与权限声明
- **零遥测、零广告、纯本地存储**：所有角色卡、世界书、对话与档案均明文保存在本地 `data/` 目录，代码 MIT 开源无混淆。
- **最小权限隔离**：游玩用 Agent `rp-director` 禁用全部文件读写与终端工具（`tools: []`），仅能调用 10 个 RP 专用 MCP 工具。
- **外部网络说明**：仅在以下两处按需发起只读请求：① 可关闭的 GitHub Releases 版本检查（`api.github.com`）；② 渲染角色卡/状态栏内作者外链图片时的白名单图床域名。
- **合规提示**：AgyTavern 仅为单用户本地 Antigravity 插件，不提供中转、反代或共享账号服务；请遵守 Google Antigravity 服务条款并仅在个人正当用途下使用。

---

## 五、进阶部署选项

<details>
<summary>选项 A：仅在单个文件夹内生效（工作区懒加载模式）</summary>

如果你不希望在全局 Antigravity 窗口里看到 AgyTavern，可以改为仅在 `AgyTavern` 文件夹内注册：

```bash
node scripts/setup.mjs install --workspace
```

之后用 Antigravity 的 **Open Folder** 打开 `AgyTavern` 文件夹即可。
> **提示**：Antigravity 对工作区级插件采用懒加载机制，新对话发送第一句前侧边栏可能暂不可见；只需在新对话切到 `rp-director` 并发送 `/rp`，即可拉起侧边栏并挂载 `#0` 会话锚点卡，随后直接在右侧选卡启动。

</details>

<details>
<summary>选项 B：用 Docker + SSH 分开管理 RP 与日常开发环境</summary>

容器把 Antigravity 的登录状态和会话保存在 `docker/rp-home/`，与宿主机的 `~/.gemini` 分开。项目目录仍以可写方式挂载，容器和宿主机共享项目文件及 `data/`。

**启动与连接**

先确认 Docker 宿主机的 `~/.ssh/authorized_keys` 已包含客户端公钥。若使用单独的公钥列表，可在 `docker/.env` 中用 `HOST_SSH_AUTHORIZED_KEYS` 指定该文件的绝对路径。私钥留在客户端。

```bash
cd docker
docker compose up -d --build
```

首次启动时，容器会尝试构建缺失的插件包，并在容器内注册全局插件。默认 SSH 端口仅绑定宿主机回环地址。若客户端与 Docker 在同一台机器上，可在客户端 SSH 配置中添加以下条目。

```sshconfig
Host agy-rp
  HostName 127.0.0.1
  Port 2222
  User rp
  IdentityFile ~/.ssh/<your-key>
  ForwardAgent no
```

若 Docker 在另一台机器上，可在该条目中加一行 `ProxyJump <docker-host-alias>`，通过已配置的宿主机 SSH 别名访问其回环端口。然后在 Antigravity Desktop 中选择 **Connect to SSH Host… → agy-rp**。

**侧栏或楼层底栏长时间空白**

如果浏览器里加载正常，SSH 窗口却反复空白约 15 秒，可先检查远端能否访问 MCP App 沙盒。桌面端可能通过 SSH 动态转发加载 `*.scf.usercontent.goog`，此时由容器内的 `sshd` 建立外网连接。本机代理和容器内的 `RP_PROXY_URL` 都不一定覆盖这条路径。

在 `docker/` 下运行以下命令，只统计最近的连接失败次数，避免打印完整日志。

```bash
docker compose logs --since 10m agy-rp | awk '/connect_to .*\.scf\.usercontent\.goog port 443: failed/ {n++} END {print n+0}'
```

若打开侧栏后失败次数增加，检查容器的出站路由。能直接访问沙盒的环境无需额外配置。需要代理时，可在本地 Compose 覆盖文件中添加透明代理服务，用 `network_mode: "service:agy-rp"` 共享网络，并按所选代理的要求配置路由。保留回环、内网、SSH 回程、DNS 和代理上游的可达性，避免代理循环。修改后重新打开侧栏和底栏验证。

**本机配置与隐私**

- 在 `docker/.env` 中设置 `RP_PROXY_URL` 等变量。自定义端口绑定、SillyTavern 只读挂载和额外服务放在 `docker/docker-compose.override.yml` 中。代理配置文件可放在仓库外或已忽略的 `docker/local/` 下。
- 提交前检查 `git diff --cached`，确保没有登录数据、密钥、真实网络地址或本机路径。反馈问题时只提供脱敏后的错误摘要，避免上传原始日志、HAR 或完整的 Compose 展开结果。

</details>

<details>
<summary>选项 C：连接本机 SillyTavern 目录只读扫描</summary>

若你电脑上已有 SillyTavern，可设置环境变量 `AGY_TAVERN_ST_DATA=/path/to/SillyTavern/data/default-user`（或把 `AgyTavern` 与 `SillyTavern` 放在同一父目录下），即可在「导入与导出」页底部一键只读扫描导入角色卡、世界书、预设与历史聊天记录。

</details>

---

## 开发与测试

```bash
npm install
npm test              # 运行全套单元测试
npm run build         # 编译服务端、前端单文件 UI 并生成零依赖 .plugin-dist/
npm run pack:release  # 打包零构建 Release ZIP 到 release-out/
```

License: [MIT](./LICENSE)
