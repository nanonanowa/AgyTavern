---
name: sessions
description: >-
  列出剧目各压缩段（压缩前后及 Fork 分支）对应的 Antigravity 历史对话并生成可点击直跳链接（conversation://）。触发词：/sessions、/history、找历史对话、切回上一段对话。
---

# 历史对话索引与直跳 (`/sessions`)

当用户想查看某个剧目（或全部剧目）每次压缩前后、以及 Fork 分支分别对应哪条历史对话并点击切过去时使用本技能。

## 执行步骤
1. 直接调用 `rp_list_sessions` 工具：
   - 用户输入 `/sessions all` 或明确要求看所有剧目时，传 `{ "allCampaigns": true }`；
   - 默认查看当前剧目时，传 `{ "allCampaigns": false }`（若当前剧目无记录则再传 `true`）。
2. 将工具返回的 Markdown 清单**原样输出给用户**，务必完整保留 `[第 N 段 ...](conversation://<id>)` 链接格式，切勿把链接改成纯文本或代码块，这样用户在 Antigravity 中点击任意条目即可直接跳转过去。
3. 本轮无需调用 `rp_commit_turn`，也不要推进剧情。
