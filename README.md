# AgyTavern

[Codex 适配预览与项目配置](docs/codex.md) · 支持独立的游玩和改卡入口。

基于 Google Antigravity 插件体系的 RP 工作台与小说阅读器。

在 Antigravity Desktop 里像 SillyTavern 一样管理角色卡、世界书、预设、HTML 状态栏和多分支剧情；长局可用 `/compact` 压缩上下文，未启动 RP 的普通对话不受影响。

---

## 一、最快安装（3 选 1）

### 方式 1：让 Antigravity 帮你装

在 Antigravity 任意对话中发送：

> 请帮我安装 AgyTavern 插件：从 `https://github.com/nanonanowa/AgyTavern` 下载最新版本（或 `git clone` 到我常用的目录后运行 `npm install && npm run build`），然后执行 `node scripts/setup.mjs install` 把它安全合并注册到 `~/.gemini/config/plugins.json`（保留我原有的其他插件），完成后提醒我重启 Antigravity。

### 方式 2：压缩包安装（推荐）

**前置条件**：电脑已安装 **Node.js 20+**（[官网下载 LTS](https://nodejs.org)）与 **Google Antigravity Desktop**。

1. 前往 **[GitHub Releases](https://github.com/nanonanowa/AgyTavern/releases)** 下载最新的 `AgyTavern-vX.Y.Z.zip` 并解压到固定位置（如 `D:\AgyTavern` 或 `~/AgyTavern`）。角色卡和存档保存在该目录的 `data/` 中，尽量不要移动；
2. 运行安装器（会备份并更新 `~/.gemini/config/plugins.json`，不影响其他插件）：
   - **Windows**：双击 **`install.bat`**
   - **macOS**：双击 **`install.command`**（若提示未验证开发者，右键 → 打开，或在终端执行 `node scripts/setup.mjs install`）
   - **Linux**：在解压目录终端执行 `node scripts/setup.mjs install`
3. **完全重启 Antigravity Desktop**，左侧边栏会出现 **Plugins → AgyTavern**。

### 方式 3：从源码构建

```bash
git clone https://github.com/nanonanowa/AgyTavern.git
cd AgyTavern
npm install
npm run build
npm run setup
```

> **卸载**：运行 `node scripts/setup.mjs uninstall`。`data/` 中的角色卡和存档会保留。

---

## 二、3 分钟快速开玩

1. **导入角色卡**：点击 Antigravity 左侧边栏 **Plugins → AgyTavern**（或在对话右侧 `+ → Plugins → AgyTavern`），直接把 SillyTavern 的 **`.png` 角色卡原图**（或 `.json` 角色卡 / 世界书 / 预设 / `.jsonl` 酒馆聊天记录）拖入引导区。
   - **内置预设**：自带原创叙事预设（含 6 个可开关的风格模块），导入卡即可开玩；也支持社区常见 ST 预设。复杂的 EJS/正则预设可交给 `rp-studio-editor` 用 `/port-preset` 移植。
2. **启动一局 RP**：
   - 在左侧点 **New Conversation** 新建一条**空白对话**；
   - 把输入框左下角 Agent 切换为 **`rp-director`**；
   - 发送 **`/rp`** 打开右侧 AgyTavern 侧边栏，选好角色卡后点 **「▶ 新开并启动」**，或点 **「💬 筹备」** 先做 OOC 讨论。
   - 未启动 RP 的普通对话不受影响。
3. **推荐模型**：主流长上下文模型，思考档位设为 **中档** 或 **中低档**。

---

## 三、核心亮点与常用玩法

### 1. 主对话直出正文 + 侧边阅读器
- 正文在主对话中流式输出，写完后同步到右侧阅读器；每楼下方有一条底栏，提供状态标签、HTML 状态栏、导演备注、标星批注、快捷选项和 `↻ 重写`。
- **跟随宿主主题**：自动采用 Antigravity 当前主题（Tokyo Night / Catppuccin / Nord / Dracula 等）的配色和壁纸。另附宿主主题包 **`agy-tavern-themes`**，包含带书页暗纹的 **`AgyTavern`** 和纯色的 **`AgyTavern Pure`**（各有深浅两版），让对话区与阅读器配色一致。
- 侧边栏另有 **3 套内置主题**（墨夜暗调 / 暖纸书页 / 极简浅白）、**沉浸阅读模式**（隐藏顶栏，`Esc` 退出）和快捷选项键 `Alt+1~4`。

### 2. 长局：`/compact` 压缩上下文
- 上下文快满时，在输入框输入 `/` 并**从菜单点选 `compact`**，可附加要求，如 `/compact 保留密室线索`。
  1. 压缩时会保留你的 ⭐ 标星批注和本局 OOC 共识；
  2. 压缩后的下一轮，会重新载入角色卡、预设、常驻世界书、状态变量和最近几轮原文；
  3. 更早的楼层仍保存在本地，导演可以按需回顾，你也可以在阅读器中按 `Ctrl+F` 搜索全文。

### 3. HTML 状态栏 + 三层自定义 CSS
- 角色卡和预设的 **HTML + `<style>` 状态栏**会在隔离环境中渲染，脚本会被移除，样式不会影响外部界面。
- 在 **设置 → 外观与 CSS** 中可按 **预设 < 角色卡 < 全局个人** 三层设置自定义 CSS，作用于阅读器和每轮底栏。
- **试运行与安全模式**：保存新样式后有 **10 秒试运行**，未确认则自动回滚；也可以随时按 **`Ctrl+Shift+Alt+0`** 或点左下角盾牌进入安全模式。
- **外链图片白名单**：默认允许 `*.r2.dev`、`*.r2.cloudflarestorage.com`、`files.catbox.moe`、`cdn.jsdelivr.net`、`raw.githubusercontent.com`，可在设置页增删域名。

### 4. SillyTavern 全资产互通 + 纯小说导出 + `rp-studio-editor`
- **导入导出**（不经过模型）：
  - 导入：ST V2/V3 PNG 角色卡、JSON 角色卡、世界书（保留次关键词、递归和正则设置）、ST 预设、**SillyTavern `.jsonl` 聊天记录**、整局备份包；
  - 导出：小说正文（**单文件电子书 `.html`** / `.md` / `.txt`，去掉思考内容和状态栏并自动分章）、Markdown 对话归档、**SillyTavern `.jsonl` 聊天记录**、角色卡 PNG/JSON、世界书 JSON、预设 JSON、整局备份包。
- **工坊助手（`rp-studio-editor`）**：移植带 EJS / MVU 变量脚本 / 复杂正则的预设和角色卡，把剧目整理成书，或用自然语言定制阅读器 CSS。切换到 **`rp-studio-editor`** 后发送 **「你好」** 可查看功能菜单，详见 **[工坊助手使用指南](./docs/studio-editor.md)**。

### 5. 常用命令与限制
| 命令 / 操作 | 作用 |
| --- | --- |
| `/rp` | 打开右侧 AgyTavern 侧边栏；在新对话中可直接选卡启动或先做 OOC 筹备 |
| `/continue` | 额度耗尽、切换模型或网络中断后，接着写完上一楼 |
| `/ooc <内容>` | 单轮场外讨论，结束后回到剧情；`/ooc on\|off` 持续开关 |
| `/sessions` | 列出可点击跳转的分支对话 |
| `/compact` | 压缩上下文（需从 `/` 菜单点选） |
| `↻ 重写本楼` / `✂️ 局部改写` | 重写或局部修改最新一楼，保留历史版本 |
| **删楼 / 回退到更早楼层** | 插件无法修改历史气泡，请在左侧对应气泡点 **Fork / Revert**；右侧分支树会自动同步各分支的剧情和状态 |

---

## 四、自动更新与数据安全

- 打开侧边栏时会检查 GitHub Releases 上的新版本，可在 **设置 → 外观与 CSS → 版本与更新** 中关闭或手动检查。
- 支持一键更新：Git 安装会拉取并重新构建，压缩包安装会下载新版 Release。`data/` 目录不受影响。

### 隐私与权限
- **本地存储，无遥测**：角色卡、世界书、对话和档案都保存在本地 `data/` 目录。代码以 MIT 协议开源。
- **最小权限**：游玩用的 `rp-director` 不能读写文件或使用终端，只能调用 RP 专用工具。
- **网络请求**：只有两处：① 可关闭的版本检查（`api.github.com`）；② 加载白名单内的外链图片。
- **使用范围**：AgyTavern 是单用户本地插件，不提供中转、反代或共享账号服务；请遵守 Google Antigravity 服务条款。

---

## 五、进阶部署选项

<details>
<summary>选项 A：仅在单个文件夹内生效（工作区懒加载模式）</summary>

如果你不希望在全局 Antigravity 窗口里看到 AgyTavern，可以改为仅在 `AgyTavern` 文件夹内注册：

```bash
node scripts/setup.mjs install --workspace
```

之后用 Antigravity 的 **Open Folder** 打开 `AgyTavern` 文件夹即可。
> **提示**：工作区插件在新对话发送第一条消息前可能不显示侧边栏。切换到 `rp-director` 并发送 `/rp` 即可打开，然后在右侧选卡启动。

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

若你电脑上已有 SillyTavern，可设置环境变量 `AGY_TAVERN_ST_DATA=/path/to/SillyTavern/data/default-user`（或把 `AgyTavern` 与 `SillyTavern` 放在同一父目录下），即可在「导入与导出」页底部扫描并导入角色卡、世界书、预设和聊天记录（不会修改 SillyTavern 目录）。

</details>

---

## 开发与测试

```bash
npm install
npm test              # 运行全套单元测试
npm run build         # 构建服务端、UI 和 .plugin-dist/
npm run pack:release  # 打包 Release ZIP 到 release-out/
```

License: [MIT](./LICENSE)
