import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const skillDir = path.join(repoRoot, '.agents', 'skills', 'compact');
const skillFile = path.join(skillDir, 'SKILL.md');

const SKILL_CONTENT = `---
name: compact
description: "单对话原位压缩（实验）：从 / 菜单点选触发 Antigravity 内置会话压缩；AgyTavern 自动在压缩前注入 RP 6 维规范并在下一轮无损重注角色卡、预设、常驻世界书与最近 N 轮原文。"
---

# 单对话原位压缩（\`/compact\`）

本技能仅安装在当前工作区局部（\`.agents/skills/compact/\`），用于在 \`rp-director\` 中暴露 \`/compact\` 斜杠菜单入口，配合 AgyTavern 的 \`PreInvocation\` 钩子实现单对话无缝压缩与自动无损重注。

## 回退与模式 2 行为

- 如果刚才**没有**发生原生压缩（上下文中无 \`<CONTEXT_SUMMARY>\`，例如纯手打文本未从 \`/\` 菜单点选，或宿主版本不再响应同名技能命令），请仅简短回复：\`未触发原生压缩（请从 / 菜单点选 compact 发送，或改用 /rp-compact）。\` 不要推进剧情，不要调用任何工具。
- 如果已经完成原生压缩并进入模式 2（用户在 \`/compact\` 后附带了额外压缩指令），请严格按用户或系统消息要求简短确认回复，不要在下一轮角色卡/预设重注前推进正文或调用 \`rp_commit_turn\`。
`;

const action = (process.argv[2] || '').toLowerCase();

if (action === 'enable') {
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(skillFile, SKILL_CONTENT, 'utf8');
  console.log(`Enabled workspace-local native /compact skill -> ${skillFile}`);
  console.log(
    'Note: Keep this strictly workspace-local (never install globally) so it does not shadow built-in /compact for other agents.',
  );
} else if (action === 'disable') {
  fs.rmSync(skillDir, { recursive: true, force: true });
  console.log(`Disabled workspace-local native /compact skill (removed ${skillDir})`);
} else {
  console.error('Usage: node scripts/toggle-native-compact.mjs <enable|disable>');
  process.exit(1);
}
