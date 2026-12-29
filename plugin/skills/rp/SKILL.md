---
name: rp
description: "唤起 AgyTavern 侧边栏，或在网页端/CLI 直接通过 `/rp <子命令>` 开新局、切预设、挂世界书/扩展、改注释与变量、检索或导出。"
---

# AgyTavern 快捷入口（`/rp`）

> **重要隔离说明**：AgyTavern 叙事导演生命周期钩子仅挂载在 **`rp-director`** 专属 Agent 上，不会作用于普通对话或 `rp-studio-editor`。若当前对话不是 `rp-director`，请勿直接在普通对话中开演或调用 `rp_commit_turn`，简短提示用户新建空白对话并将 Agent 切换为 **`rp-director`** 后再发送 `/rp` 开局（或点击侧边栏打开 AgyTavern）。

在 **`rp-director`** 对话中，所有 `/rp` 命令均由 `PreInvocation` 钩子在本地直接执行（不调用模型），桌面端、网页端（`antigravity.google.com`）与 CLI 均可用：

- **`/rp`**：桌面端返回侧栏按钮 `[AgyTavern](sidecar://agy-tavern/reader/)`；空白对话下同步当前会话并附带网页端开局命令提示。
- **`/rp cards`** / **`/rp new <编号或卡名> [ooc] [开场白序号]`**：查看角色卡并在空白对话直接选卡开新局（带 `ooc` 先进入筹备模式）。
- **`/rp greeting [序号]`**：查看或切换开场白。
- **`/rp status`**：查看当前剧目、分支、楼层、Token、预设、世界书、扩展与变量。
- **`/rp title <新标题>`**（或 `/rp rename <新标题>`）：修改当前对话标题（并同步剧目/分支名）。
- **`/rp preset`** / **`/rp preset use <编号或名称>`** / **`/rp preset toggle <模块编号或名称>`**：切预设、开关预设模块。
- **`/rp wb`** / **`/rp wb on|off <编号或名称>`**：查看与挂卸世界书。
- **`/rp ext`** / **`/rp ext on|off <ID或编号>`**：查看与挂卸扩展（如 `dice`）。
- **`/rp note <内容|clear>`** / **`/rp persona [use|set ...]`** / **`/rp vars [set|del ...]`**：修改导演注释、玩家人设与分支变量。
- **`/rp star [楼层] [批注]`** / **`/rp find <关键词|楼层范围|starred>`** / **`/rp export [格式]`**：标星、检索与导出。
- **`/rp help`**：查看完整子命令速查。
