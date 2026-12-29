import { TavernStore } from '../shared/storage.js';
import {
  parseTranscriptHeaderMeta,
  resolveOrRegisterConversationBranch,
} from '../shared/branch-engine.js';
import {
  DIRECTOR_BLOCKED_MCP_TOOLS,
  evaluateDirectorFileAccess,
  extractNativeFileToolCall,
  recordDirectorNativeFileReadTelemetry,
} from '../shared/director-sandbox.js';
import { resolveTranscriptPath } from '../shared/telemetry.js';
import {
  extractAgyTavernToolCall,
  hashCanonicalToolArgs,
  writeToolRoutingTicket,
} from '../shared/tool-routing.js';
import type { CampaignBranch, CampaignMeta, HookRuntimeState } from '../shared/types.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface PreToolUsePayload {
  conversationId?: string;
  transcriptPath?: string;
  cwd?: string;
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
 * Resolve campaign & branch for `PreToolUse` WITHOUT auto-registering new fork branches:
 * - Already-registered branches resolve directly.
 * - Freshly forked chats whose `PreInvocation` hasn't registered a branch yet resolve
 *   against the parent's `SYSTEM_MESSAGE` banner read-only so sandbox enforcement holds
 *   without mutating `branches.json` as a tool-hook side effect.
 */
function resolveConversationForPreToolUse(params: {
  store: TavernStore;
  conversationId: string;
  transcriptPath?: string;
  hookState: HookRuntimeState;
}): { campaign: CampaignMeta; branch: CampaignBranch; isUnregisteredFork: boolean } | null {
  const { store, conversationId, transcriptPath, hookState } = params;
  const registered = resolveOrRegisterConversationBranch({
    store,
    conversationId,
    transcriptPath,
    hookState,
    allowFallback: false,
    allowAutoRegister: false,
  });
  if (registered) {
    return {
      campaign: registered.campaign,
      branch: registered.branch,
      isUnregisteredFork: false,
    };
  }

  const resolvedFp = resolveTranscriptPath(transcriptPath, conversationId);
  if (!resolvedFp) return null;
  const header = parseTranscriptHeaderMeta(resolvedFp);
  if (!header) return null;
  const allCampaigns = store.listCampaigns();
  const matchedCamp =
    (header.campaignId ? allCampaigns.find((c) => c.id === header.campaignId) : undefined) ||
    allCampaigns.find((c) => c.name === header.campaignName);
  if (!matchedCamp) return null;

  const branches = store.listBranches(matchedCamp.id);
  const fallbackBranch =
    (header.branchId ? branches.find((b) => b.id === header.branchId) : undefined) ||
    store.getActiveBranch(matchedCamp.id) ||
    branches[branches.length - 1];
  if (!fallbackBranch) return null;

  return {
    campaign: matchedCamp,
    branch: fallbackBranch,
    isUnregisteredFork: true,
  };
}

/**
 * PreToolUse hook (scoped to `rp-director` via `plugin/director/hooks.json`):
 * 1. For AgyTavern MCP tools: writes an exact host-authenticated routing ticket keyed by
 *    `(toolName, canonicalArgsHash)` right before execution and blocks workshop-only tools
 *    inside bound story conversations.
 * 2. For native file/search tools (`read_file`, etc.): enforces the read-only per-campaign
 *    director sandbox and records transparent worldbook/reference read telemetry.
 */
export async function runPreToolUse(
  payload: PreToolUsePayload,
  workspaceRoot?: string,
): Promise<PreToolUseOutput> {
  const convId = (payload.conversationId || '').trim();
  const extractedMcp = extractAgyTavernToolCall(payload.toolCall);

  if (extractedMcp) {
    if (!convId) {
      return { decision: 'allow' };
    }

    const store = new TavernStore(workspaceRoot);
    if (store.findCampaignByArtConversation(convId)) {
      return { decision: 'allow' };
    }

    const hookState = store.getHookState();
    const resolved = resolveConversationForPreToolUse({
      store,
      conversationId: convId,
      transcriptPath: payload.transcriptPath,
      hookState,
    });

    if (resolved && DIRECTOR_BLOCKED_MCP_TOOLS.has(extractedMcp.toolName)) {
      return {
        decision: 'deny',
        reason: `\`${extractedMcp.toolName}\` 属于工坊 / 美术室专用工具，已绑定剧目的叙事导演对话不可直接调用。`,
      };
    }

    const convTurnCtx = store.getConversationTurnContext(convId);
    const argsHash = hashCanonicalToolArgs(extractedMcp.toolArgs);
    const registeredMatch = resolved && !resolved.isUnregisteredFork ? resolved : null;

    writeToolRoutingTicket(store.dataDir, {
      ...(payload.toolCall?.id ? { toolCallId: payload.toolCall.id } : {}),
      toolName: extractedMcp.toolName,
      argsHash,
      conversationId: convId,
      transcriptPath:
        payload.transcriptPath ||
        registeredMatch?.branch.transcriptPath ||
        convTurnCtx?.transcriptPath,
      campaignId: registeredMatch?.campaign.id || '',
      branchId: registeredMatch?.branch.id || '',
      arcNumber:
        registeredMatch?.branch.arcNumber ??
        registeredMatch?.campaign.arcNumber ??
        convTurnCtx?.arcNumber,
      eligibleForBind: convTurnCtx?.eligibleForBind,
      captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
      createdAtMs: Date.now(),
    });

    return { decision: 'allow' };
  }

  const nativeCall = extractNativeFileToolCall(payload.toolCall);
  if (!nativeCall || !convId) {
    return { decision: 'allow' };
  }

  const store = new TavernStore(workspaceRoot);
  if (store.findCampaignByArtConversation(convId)) {
    return { decision: 'allow' };
  }

  const hookState = store.getHookState();
  const resolved = resolveConversationForPreToolUse({
    store,
    conversationId: convId,
    transcriptPath: payload.transcriptPath,
    hookState,
  });

  if (!resolved) {
    return { decision: 'allow' };
  }

  const verdict = evaluateDirectorFileAccess({
    store,
    campaign: resolved.campaign,
    branch: resolved.branch,
    call: nativeCall,
    cwd: payload.cwd,
    conversationId: convId,
    transcriptPath: payload.transcriptPath || resolved.branch.transcriptPath,
  });

  if (verdict.decision !== 'allow') {
    return { decision: verdict.decision, reason: verdict.reason };
  }

  if (!resolved.isUnregisteredFork && nativeCall.kind === 'read' && verdict.resolvedPath) {
    try {
      recordDirectorNativeFileReadTelemetry({
        store,
        conversationId: convId,
        campaign: resolved.campaign,
        resolvedPath: verdict.resolvedPath,
      });
    } catch {
      // Non-fatal telemetry failure must never block an authorized read
    }
  }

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
