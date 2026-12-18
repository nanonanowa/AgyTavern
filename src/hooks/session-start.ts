import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface SessionStartPayload {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  cwd?: string;
}

/**
 * Option B isolation invariant: brand-new conversations stay 100% silent and unbound
 * by default so coding chats, normal chats, and `rp-studio-editor` are never polluted.
 * RP sessions bind explicitly via the sidebar `▶ 在当前对话启动本剧目` button or `/rp-start`.
 */
export async function runSessionStart(
  _payload: SessionStartPayload,
  _workspaceRoot?: string,
): Promise<{
  injectSteps?: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }>;
}> {
  return {};
}

// CLI entrypoint when invoked by Antigravity hooks.json
if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as SessionStartPayload) : {};
      const out = await runSessionStart(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('SessionStart', err);
      process.stdout.write('{}');
    });
}
