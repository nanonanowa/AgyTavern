# AgyTavern

基于 **Google Antigravity 原生插件体系**（Custom Agent + Local MCP Server + MCP App 侧边栏阅读器 + Lifecycle Hooks + Skills）打造的个人 RP Studio。支持**直接本机安装**，也提供可选的 **Docker + `sshd` 物理隔离环境**（适合希望把 RP 历史记录、登录态与日常开发窗口彻底分开的用户）。

## 核心特性

1. **单会话满前缀缓存**：不每轮新开子智能体；`SessionStart` 一次性注入静态角色卡 + 常驻世界书 + 当前分支的 6 维活态导演档案 + 上次压缩保留的尾部原文；`PreInvocation` 仅在每轮 `invocationNum === 0` 时追加动态世界书（支持选择性逻辑、扫描深度、递归触发与去重）和紧凑格式锚点，不破坏前缀缓存。
2. **双轨上下文压缩（手动 `/rp-compact` + 原位自动无损重注）**：
   - **手动可控档（`/rp-compact`）**：上下文变长时随时触发（支持场景中途无痕断点），在当前热缓存会话中按 6 维活态导演档案模板（或预设专属模板）生成草案 → 侧边栏审改与 Diff 对照 → 确认压缩归档（保留最近 N 轮原文衔接 + 历史原楼层通过 `rp_recall_floors` 混合检索闪回）。
   - **单对话原位压缩兜底（自动重注 + 可选 `/compact`）**：无论触发了原生自动压缩还是手动 `/compact`，`PreInvocation` 都会在检测到新 `CHECKPOINT` 后的下一轮**自动一次性原样重注**完整角色卡、预设规则、常驻世界书、持久化变量与最近 N 轮原文，避免静态设定与文风退化，且继续保持前缀缓存。
3. **Git 式多分支 DAG 与分支独立压缩**：在任意历史压缩段、任意楼层点原生 **Fork** 均可无限分叉（支持 Fork 里再 Fork），每条分支拥有独立的压缩档案、快照、衔接尾段与状态变量，互不串线剧透；侧边栏按对话隔离视图，并结合内联 `turn-bar` 信标在切换对话或重启桌面端后自动对齐分支。
4. **主对话流式输出 + 本地零模型斜杠命令**：正文直接在主对话框逐字流式输出并自动同步到右侧阅读器；`/ooc <内容>` 支持单轮场外讨论，`/ooc on|off`、`/theater`、`/sessions`（点击 `conversation://` 直跳历史分段/分支）均在 `PreInvocation` 本地直接渲染，零模型调用。
5. **最小权限纯叙事 Agent & SillyTavern 资产兼容**：`rp-director` 禁用终端与全盘文件读写，仅授权 RP 相关 MCP 工具；支持直接拖入/上传或扫描导入 SillyTavern V2/V3 角色卡（PNG/JSON）、世界书与预设，以及导出 Markdown 剧情与 ST PNG 角色卡。

---

## 安装方式总览

| 方式 | 适合人群 | 特点 |
| --- | --- | --- |
| **方式一：本机直接安装** | 不想折腾 Docker、不在意共用账号与侧边栏历史的用户 | 只需 Node.js 20+，3 分钟跑起来，升级只需 `git pull && npm run build` |
| **方式二：Docker + SSH 隔离部署** | 想把 RP 历史记录、登录态与日常开发窗口完全物理隔离的用户 | 独立 Ubuntu 容器与独立 `~/.gemini`，宿主机零污染 |

---

## 方式一：本机直接安装（无需 Docker）

### 前置条件
- 已安装 **Node.js 20+** 与 **Google Antigravity Desktop App**。

### 1. 克隆并构建插件包

```bash
git clone https://github.com/nanonanowa/AgyTavern.git
cd AgyTavern
npm install
npm run build
```

构建完成后，会在仓库内生成自包含插件目录 `.plugin-dist/agy-tavern`（数据统一自动存放在本仓库的 `data/` 目录下，无需额外配置环境变量）。

### 2. 注册插件到 Antigravity（二选一）

> 请将下方路径中的 `/path/to/AgyTavern` 替换为你本机实际克隆的绝对路径（Windows 建议使用正斜杠，例如 `C:/Users/<你的用户名>/AgyTavern/.plugin-dist`）。

#### 选项 A：全局注册（推荐，所有窗口均可用，左侧边栏 `Plugins` 直接出现）

打开或新建 Antigravity 全局插件配置文件：
- **macOS / Linux**：`~/.gemini/config/plugins.json`
- **Windows**：`%USERPROFILE%\.gemini\config\plugins.json`

写入（如果文件里已有其他 `entries`，只需往数组里追加这一项，不要覆盖原内容）：

```json
{
  "entries": [
    {
      "path": "/path/to/AgyTavern/.plugin-dist"
    }
  ]
}
```

#### 选项 B：仅在当前文件夹生效（不想在其他写代码的项目里看到插件）

在 `AgyTavern` 仓库内新建 `.agents/plugins.json`（该文件已被 `.gitignore` 忽略），写入：

```json
{
  "entries": [
    {
      "path": ".plugin-dist"
    }
  ]
}
```

然后用 Antigravity Desktop 的 **Open Folder** 直接打开 `AgyTavern` 目录即可——只有打开这个项目时才会加载 AgyTavern。

### 3. 开始游玩

1. 打开（或刷新）Antigravity Desktop；
2. 点击左侧边栏 **Plugins → AgyTavern**（或在对话右侧 `+ → Plugins → AgyTavern`）打开工作台，在 **「设定 & 导入 → 导入与导出」** 中直接上传/拖入 PNG 或 JSON 角色卡、世界书与预设并创建剧目；
   - *可选*：如果你本机装了 SillyTavern，想直接一键扫描本地目录导入，可在系统环境变量中设置 `AGY_TAVERN_ST_DATA=/path/to/SillyTavern/data/default-user`（或把 `AgyTavern` 与 `SillyTavern` 放在同一父目录下会自动识别）。
3. 新建一条对话，在输入框左下角把 Agent 切换为 **`rp-director`**，直接发第一句行动即可开始；
4. 常用命令：`/ooc 你的话`（单轮场外讨论）、`/ooc on` / `/ooc off`（持久切换 OOC/剧场）、`/sessions`（列出分支树并点击直跳历史对话）、`/rp-compact`（触发上下文压缩）。

### 日常更新（直接安装）

```bash
cd AgyTavern
git pull
npm install
npm run build
```

构建完后，在 Antigravity Desktop 的 **Plugins → Installed → MCP Servers** 中对 `agy-tavern` 点一次 **Restart** 即可生效（`data/` 里的存档、角色卡与分支记录不会受影响）。

> **提示**：直接安装会与日常 Antigravity 共享同一账号和左侧对话列表。若后续想彻底隔离，直接改用下面的方式二即可，原 `data/` 目录可无缝保留。

---

## 方式二：Docker + SSH 物理隔离部署（可选）

### 1. 启动隔离容器

容器会自动以全局插件方式注册 `/workspace/AgyTavern/.plugin-dist`，并把 `/home/rp/.gemini` 持久化在容器独立目录中，对宿主机零污染。如需配置本机代理、额外监听地址或只读挂载 SillyTavern 数据路径，可新建被 `.gitignore` 忽略的 `docker/.env` 或 `docker/docker-compose.override.yml`：

```bash
cd docker
docker compose up -d --build
```

### 2. 本地 SSH 配置示例

在运行 Antigravity Desktop App 的本地电脑上添加一段 SSH Host（按你的实际连接方式二选一）：

```sshconfig
# 方式 A：直接连本机或目标主机端口
Host agy-rp
  HostName <your-docker-host>
  Port 2222
  User rp
  IdentityFile "~/.ssh/<your-key>"
  ForwardAgent no

# 方式 B：复用已有 SSH 跳板主机（可选）
# Host agy-rp
#   HostName 127.0.0.1
#   Port 2222
#   User rp
#   ProxyJump <your-jump-host>
#   IdentityFile "~/.ssh/<your-key>"
#   HostKeyAlias agy-rp-docker
#   CheckHostIP no
#   ForwardAgent no
```

然后在 Antigravity Desktop App 中：
1. 点击左侧 **Create New Project → SSH Host…**（或 `Ctrl/Cmd + Shift + P` → **Connect to SSH Host…**），选择 **`agy-rp`**；
2. 弹出独立远程窗口后完成登录（与日常开发窗口完全隔离）；
3. 左侧边栏 **Plugins → AgyTavern** 可直接打开全屏工作台导入角色卡、世界书与预设并选好开场白；
4. 新建对话，切换自定义 Agent **`rp-director`**，展开右侧 `+ → Plugins → AgyTavern` 即可开始游玩。

---

## 单对话原位压缩（实验性 `/compact`，可选）

如果你不想每次压缩后手动审阅档案并新开对话，可以在**独立的 RP 工作区或 Docker 容器**中启用工作区局部的 `/compact` 入口：

```bash
npm run compact:enable    # 仅在当前仓库 .agents/skills/compact/ 生成局部技能（已加入 .gitignore）
# 如需关闭：
npm run compact:disable
```

- **推荐用法（裸 `/compact`）**：输入 `/` 后**从菜单点选 `compact`** 直接发送（纯手打文本不会触发）。`PreInvocation` 会在原生压缩启动前自动注入当前预设的 6 维 RP 压缩规范、⭐ 收藏楼层与 OOC 共识表；压缩完成后直接停住，你在下一轮正常继续游玩时，插件会自动一次性无损重注完整角色卡、预设规则、常驻世界书、持久化变量与最近 N 轮原文。
- **附带临时叮嘱（模式 2）**：从 `/` 菜单点选 `compact` 后可追加专项保留/丢弃指令（如 `/compact 保留某关键线索，丢弃刚才那段试错`），压缩完会自动简短确认，下一轮同样无损重注完整设定。
- **注意**：该入口依赖宿主运行时行为（已实测可用，但仍属实验特性），且**严禁手动复制到全局 `~/.gemini` 技能目录**，以免与其他编程 Agent 的内置 `/compact` 冲突。需要可审阅、可编辑、可 Diff 对照的独立压缩档案时，随时可继续使用 `/rp-compact`。

---

## 构建与测试

```bash
npm install
npm run build
npm test
# 可选：通过命令行导入指定的 SillyTavern OpenAI 预设 JSON
npm run import:preset -- /path/to/preset.json
```
