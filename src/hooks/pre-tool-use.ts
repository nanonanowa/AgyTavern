import { TavernStore } from '../shared/storage.js';
import { resolveOrRegisterConversationBranch } from '../shared/branch-engine.js';
import {
  extractAgyTavernToolCall,
  hashCanonicalToolArgs,
  writeToolRoutingTicket,
} from '../shared/tool-routing.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface PreToolUsePayload {
  conversationId?: string;
  transcriptPath?: string;
  stepIdx?: number;
  toolCall?: {
    id?: string;
    name?: string;
    args?: unknown;
  };
}

export interface PreToolUseOutput {
  decision: 'allow' | 'deny' | 'ask';
  reason?: string;
}

/**
 * PreToolUse hook: records an exact host-authenticated routing ticket keyed by
 * `(toolName, canonicalArgsHash)` RIGHT BEFORE any AgyTavern MCP tool executes.
 *
 * This completely eliminates cross-conversation races when chatting in 2+
 * Antigravity conversations (or sibling Fork branches) simultaneously: even if
 * Conversation B runs `PreInvocation` while Conversation A is mid-stream,
 * Conversation A's `rp_commit_turn` / `rp_ext_call` / `rp_recall_floors` /
 * `rp_search_lore` / `rp_session_anchor` is routed 100% atomically to
 * Conversation A's exact `(conversationId, campaignId, branchId)`.
 */
export async function runPreToolUse(
  payload: PreToolUsePayload,
  workspaceRoot?: string,
): Promise<PreToolUseOutput> {
  const extracted = extractAgyTavernToolCall(payload.toolCall);
  if (!extracted) {
    return { decision: 'allow' };
  }

  const convId = (payload.conversationId || '').trim();
  if (!convId) {
    return { decision: 'allow' };
  }

  const store = new TavernStore(workspaceRoot);
  const hookState = store.getHookState();
  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: convId,
    transcriptPath: payload.transcriptPath,
    hookState,
    allowFallback: false,
  });

  const convTurnCtx = store.getConversationTurnContext(convId);
  const argsHash = hashCanonicalToolArgs(extracted.toolArgs);

  writeToolRoutingTicket(store.dataDir, {
    ...(payload.toolCall?.id ? { toolCallId: payload.toolCall.id } : {}),
    toolName: extracted.toolName,
    argsHash,
    conversationId: convId,
    transcriptPath:
      payload.transcriptPath ||
      resolved?.branch.transcriptPath ||
      convTurnCtx?.transcriptPath,
    campaignId: resolved?.campaign.id || '',
    branchId: resolved?.branch.id || '',
    arcNumber: resolved?.branch.arcNumber ?? resolved?.campaign.arcNumber ?? convTurnCtx?.arcNumber,
    eligibleForBind: convTurnCtx?.eligibleForBind,
    captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
    createdAtMs: Date.now(),
  });

  return { decision: 'allow' };
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as PreToolUsePayload) : {};
      const out = await runPreToolUse(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('PreToolUse', err);
      process.stdout.write('{"decision":"allow"}');
    });
}
