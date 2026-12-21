import { z } from 'zod';
import { isCliEntrypoint, readBoundedStdin } from '../shared/hook-utils.js';
import { codexStore, readSession } from '../shared/codex-session.js';
import type { TavernStore } from '../shared/storage.js';
import { runEditorSessionStart } from './editor-session-start.js';
import { runEditorPreInvocation } from './editor-pre-invocation.js';

const editorEvent = z.object({
  hook_event_name: z.enum(['SessionStart', 'UserPromptSubmit']),
  session_id: z.string().min(1),
  source: z.string().optional(),
  prompt: z.string().optional(),
});

// Install in the editor project only. Do not claim a campaign or create
// active director turns, including when a campaign supplies the writing style.
export async function runCodexEditor(store: TavernStore, rawEvent: unknown) {
  const event = editorEvent.parse(rawEvent);
  if (readSession(store, event.session_id)) throw new Error('请在独立的工坊线程中改卡。');
  const starting = event.hook_event_name === 'SessionStart';
  if (starting && event.source !== 'startup' && event.source !== 'clear') return {};

  const result = starting
    ? await runEditorSessionStart({ host: 'codex' }, store.rootDir)
    : await runEditorPreInvocation({ host: 'codex', lastUserInput: event.prompt }, store.rootDir);
  const context: string[] = [];
  if (starting) {
    context.push(
      [
        '你在 AgyTavern 资产工坊（Codex Editor）中协助维护角色卡、世界书、原生预设与 `.processor.mjs`、SillyTavern 聊天迁移、小说精修导出、自定义 CSS、扩展与 Taste 锚点。',
        '- 可以使用当前项目的文件工具、终端与 Git；严禁推进剧情或调用 `rp_commit_turn`。',
        '- 多剧目防误选：当前会话未绑定剧目，切勿猜测目标剧目或分支。操作特定剧目前先用 `node scripts/studio-cli.mjs list` 或 `rp_list_sessions` 列出剧目与分支，多剧目时先请用户确认；调用 `rp_inspect_campaign_index`、`rp_recall_floors`、`rp_search_lore` 时务必显式传 `campaignId`（多分支时传 `branchId`）。',
        '- 可用只读酒馆工具：`rp_inspect_campaign_index`、`rp_list_sessions`、`rp_recall_floors`（含历史 OOC 讨论）、`rp_search_lore`、`rp_read_reference`、`rp_validate_data`。',
        '- 每资产独立 Git 仓库（`data/cards/<id>/`、`data/worldbooks/<id>/`、`data/presets/<id>/`）：修改前先查 `git -C <dir> status --short`，改动后跑 `node scripts/studio-cli.mjs validate` 或 `rp_validate_data`，留出 diff 请用户审阅后再提交。',
        '- 用户可随时发送 `/rp-preset` 查看、切换、重载、`--campaign <剧目>` 或 `/rp-preset off` 调整工坊写作预设。',
      ].join('\n'),
    );
  }
  for (const { systemMessage } of result.injectSteps || []) {
    const display = systemMessage.metadata?.user_markdown;
    // AGY renders local command results itself. Codex must convey them to the user.
    if (display && !starting) {
      context.push('向用户转达以下工坊命令结果。\n' + display);
      if (systemMessage.systemMessage.startsWith('[本地')) continue;
    }
    if (systemMessage.systemMessage) context.push(systemMessage.systemMessage);
  }
  if (!context.length) return {};
  return {
    hookSpecificOutput: {
      hookEventName: event.hook_event_name,
      additionalContext: context.join('\n\n'),
    },
  };
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const result = await runCodexEditor(codexStore(), JSON.parse(await readBoundedStdin()));
    process.stdout.write(JSON.stringify(result));
  } catch (err) {
    process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n');
    process.exitCode = 2;
  }
}
