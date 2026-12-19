---
name: rp-preset
description: >-
  在 rp-studio-editor 资产工坊中查看、切换、重载或停用写作预设（默认开局已自动原样载入当前激活预设的全部启用模块与全局 Taste 锚点）。支持 /rp-preset、/rp-preset <预设名或ID>、/rp-preset reload、/rp-preset --campaign <剧目名>、/rp-preset off。触发词：/rp-preset。
---

# 工坊写作预设控制 (`/rp-preset`)

本命令供 **`rp-studio-editor`** 对话使用，由 `rp-studio-editor` 专属钩子在本地即时处理：

- **`/rp-preset`** 或 **`/rp-preset list`**：列出工作区所有可用预设与启用模块数。
- **`/rp-preset <预设名或ID>`**：在当前工坊对话切换写作预设（后接任务文本可一句话直接按新预设开写）。
- **`/rp-preset reload`**：改完预设模块后原地重载最新默认预设。
- **`/rp-preset --campaign <剧目名或ID>`**：载入指定剧目绑定的预设 + 该剧目专属 Taste 锚点。
- **`/rp-preset off`**：停用本对话的创作预设，切回纯技术助手风格。

> 若当前对话并非 `rp-studio-editor`（例如处于 `rp-director` 或普通对话），请告知用户切到 `rp-studio-editor` 使用 `/rp-preset`（剧场游玩预设请在右侧 AgyTavern 面板的「设定 & 导入」中切换）。
