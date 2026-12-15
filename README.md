# AgyTavern

基于 **Google Antigravity 原生插件体系**（Custom Agent + Local MCP Server + MCP App 侧边栏阅读器 + Lifecycle Hooks + `/rp-compact` Skill）打造的个人 RP Studio，配套独立 **Docker + `sshd` 隔离环境**，让 RP 历史记录、登录态与日常开发窗口完全物理隔离。

## 核心设计原则

1. **单会话满前缀缓存**：不每轮新开子智能体；`SessionStart` 一次性注入静态角色卡 + 常驻世界书 + 6 维活态导演档案 + 上次压缩保留的尾部原文；`PreInvocation` 仅在每轮 `invocationNum === 0` 时追加动态世界书与紧凑格式锚点，不破坏前缀缓存。
2. **自定义上下文压缩（不依赖宿主通用压缩）**：内置 `/rp-compact` 技能，上下文变长时随时触发（支持场景中途无痕断点），严格按 6 维活态导演档案模板在当前热缓存会话中生成草案 → 侧边栏审改 → 确认压缩归档（保留最近 N 轮原文衔接 + 历史原楼层通过 `rp_recall_floors` 原生 MCP 闪回）。
3. **最小权限纯叙事 Agent**：`rp-director` 设置 `excludeDefaultComponents: true`、`commandExecutionPolicy: "off"`，仅授权 `call_mcp_tool`（无终端/全盘文件读写权限）。
4. **Docker + SSH 彻底隔离**：独立 Ubuntu 24.04 容器，独立 `/home/rp/.gemini` 登录态与侧边栏历史；容器内通过 `/home/rp/.gemini/config/plugins.json` 全局注册 `.plugin-dist`，宿主机零污染；只读挂载 SillyTavern 用户目录用于一键导卡/导预设。

## 1. 启动隔离容器

如需配置本机代理、额外监听地址或自定义 SillyTavern 数据路径，可新建被 `.gitignore` 忽略的 `docker/.env` 或 `docker/docker-compose.override.yml`：

```bash
cd docker
docker compose up -d --build
```

## 2. 本地 SSH 配置示例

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

## 3. 构建与测试

```bash
npm install
npm run build
npm test
# 可选：通过命令行导入指定的 SillyTavern OpenAI 预设 JSON
npm run import:preset -- /path/to/preset.json
```
