---
name: cg
description: "AgyTavern 独立美术室（场景 CG 绘制、角色视觉备忘与多引擎归档）。支持 Antigravity 内置 Nano Banana、Codex 内置 GPT Image 2 与外部主流绘图接口。"
---

# AgyTavern 美术室技能 (`/cg`)

当用户希望为某局剧目的指定楼层或选定片段绘制场景 CG、反复讨论角色外貌/服装/画风并重画时，遵循以下工作流（**严禁在美术室中推进剧情或调用 `rp_commit_turn`**）：

1. **查证剧情与视觉备忘**：
   - 调用 `rp_cg_studio({ action: "get_visual_notes", campaignId })` 读取本局已约定的视觉备忘（角色外貌、衣着习惯、画风偏好）。
   - 如需核对角色最初登场或近期楼层定下的外貌与当前服饰，调用 `rp_recall_floors` 或 `rp_search_lore`。
2. **自由创作画面 Prompt 并生图**：
   - 结合场景情绪、光影、镜头景别与人物外貌自由编写生图描述（不强制绑定角色卡立绘，除非用户明确勾选参考图）。
   - **Antigravity 环境**：调用内置 `image-generator` 子代理（Nano Banana）生成图片并获取本地路径。
   - **Codex 环境**：调用原生 `image_generation` 工具（GPT Image 2）生成图片并获取 `savedPath`。
   - **敏感场景或外部接口**：若宿主引擎拒画或用户指定外部接口，直接调用 `rp_cg_studio({ action: "generate", campaignId, branchId, floor, prompt, caption, aspectRatio, provider })`。
3. **挂载 CG 与沉淀人设共识**：
   - 拿到宿主生成的本地图片路径后，务必调用 `rp_cg_studio({ action: "attach", campaignId, branchId, floor, imagePath, caption, prompt, aspectRatio, provider: "host-native" })` 归档并同步到右侧阅读器。
   - 每次和用户敲定新的人物外貌、服装或画风偏好，调用 `rp_cg_studio({ action: "save_visual_notes", campaignId, content })` 更新本局视觉备忘。
