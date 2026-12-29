import { TavernStore } from '../shared/storage.js';
import {
  extractLatestTurnFromTranscript,
  sanitizeHostUserMessage,
  stripLeadingMentionsForCommand,
  stripLegacyStoryWrappers,
} from '../shared/telemetry.js';
import { resolveOrRegisterConversationBranch } from '../shared/branch-engine.js';
import { runPostCommitProcessor } from '../shared/processor.js';
import { mergeAmendProse } from '../shared/amend.js';
import { readPersistedPanelsFromVars } from '../shared/panel-ledger.js';
import { clearRecentTurnCommit } from '../shared/turn-commit-marker.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface StopPayload {
  conversationId?: string;
  transcriptPath?: string;
  terminationReason?: string;
  continuationActive?: boolean;
}

const DEFAULT_STOP_CONTINUATIONS_PER_TURN = 6;
const MAX_STOP_CONTINUATIONS_CAP = 20;

function buildStopContinuationReason(params: {
  campaignId: string;
  branchId: string;
  hasActiveExtensions: boolean;
}): string {
  const { campaignId, branchId, hasActiveExtensions } = params;
  const route = `\`campaignId: "${campaignId}", branchId: "${branchId}"\``;

  if (hasActiveExtensions) {
    return `[系统自动补录] 本轮正文尚未提交 \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（即 \`rp_commit_turn\`）。请**绝对不要重复输出已写过的前文或道歉文字**：① 若当前停在中途需调用扩展工具的节点且还需续写下一段，请立即调用 \`mcp_agy-tavern_agy-tavern_rp_ext_call\` 并顺着结果续写；② 若整楼正文已全部写完，请立即调用 \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（${route}，勿传 \`game\`）提交元数据。`;
  }

  return `[系统自动补录] 正文已输出，请勿重复正文或道歉，立即调用 \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（${route}，勿传 \`game\`）提交元数据。`;
}

/**
 * Stop hook: strictly active ONLY on bound AgyTavern RP conversations (`allowFallback: false`).
 * Captures the full untruncated streamed assistant prose from `transcript_full.jsonl` and
 * backfills it into the turn committed on this branch during this turn (including when
 * `PreInvocation` terminated post-commit with `TERMINAL_CUSTOM_HOOK`).
 */
export async function runStop(
  payload: StopPayload,
  workspaceRoot?: string,
): Promise<{ decision?: 'continue'; reason?: string }> {
  const isCustomHookTerminate = payload.terminationReason === 'TERMINAL_CUSTOM_HOOK';
  if (
    payload.terminationReason &&
    payload.terminationReason !== 'NO_TOOL_CALL' &&
    !isCustomHookTerminate
  ) {
    return {};
  }

  const store = new TavernStore(workspaceRoot);
  if (payload.conversationId && store.findCampaignByArtConversation(payload.conversationId)) {
    return {};
  }
  const cfg = store.getConfig();
  const hookState = store.getHookState();

  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: payload.conversationId,
    transcriptPath: payload.transcriptPath,
    fallbackCampaignId: cfg.activeCampaignId,
    hookState,
    allowFallback: false,
    allowAutoRegister: false,
  });
  if (!resolved) return {};

  const { campaign, branch } = resolved;
  const convState = payload.conversationId
    ? hookState.conversations[payload.conversationId]
    : undefined;

  const captured = extractLatestTurnFromTranscript(
    payload.transcriptPath || branch.transcriptPath || convState?.transcriptPath,
    payload.conversationId,
    convState?.pendingUserStepIndex !== undefined
      ? { fromUserStepIndex: convState.pendingUserStepIndex }
      : undefined,
  );
  if (!captured?.streamedProse) {
    if (payload.conversationId) {
      clearRecentTurnCommit(store.dataDir, payload.conversationId);
    }
    store.markConversationTurnFinished(payload.conversationId);
    return {};
  }

  const expectCommit =
    convState?.lastTurnExpectCommit !== undefined
      ? convState.lastTurnExpectCommit
      : campaign.mode === 'theater';
  const cleanUserInput = sanitizeHostUserMessage(captured.userMessage || '');
  const cmdUserInput = stripLeadingMentionsForCommand(cleanUserInput);
  const isSlashUtility =
    /^\/(ooc|compact|sessions|history|rp|rp-open|rp-start|port-preset|port-card|extract-taste|migrate-chat|export-novel)\b/i.test(
      cmdUserInput,
    );
  const curUserStep = captured.latestUserStepIndex;
  const transcriptRetries = captured.autoCommitRetryCount ?? (captured.hasAutoCommitRetry ? 1 : 0);
  const toolStepsInTurn = captured.toolStepsAfterLatestUser ?? 0;
  const isSameTurnAsSavedRetry = Boolean(
    curUserStep !== undefined &&
      convState?.lastAutoCommitRetryStepIndex !== undefined &&
      convState.lastAutoCommitRetryStepIndex === curUserStep,
  );
  const savedRetriesForTurn = isSameTurnAsSavedRetry
    ? Math.max(1, convState?.lastAutoCommitRetryCount ?? 1)
    : 0;
  const savedToolCountForTurn = isSameTurnAsSavedRetry
    ? convState?.lastAutoCommitRetryToolCount
    : undefined;
  const retriesThisTurn = Math.max(transcriptRetries, savedRetriesForTurn);

  const continuationIsStaleFromEarlierTurn = Boolean(
    payload.continuationActive &&
      retriesThisTurn === 0 &&
      curUserStep !== undefined &&
      ((convState?.lastAutoCommitRetryStepIndex !== undefined &&
        convState.lastAutoCommitRetryStepIndex < curUserStep) ||
        captured.hasEarlierAutoCommitRetry === true),
  );
  const madeToolProgressSinceLastRetry =
    retriesThisTurn > 0 &&
    (transcriptRetries > 0
      ? captured.hadToolCallSinceLastAutoRetry === true &&
        (savedToolCountForTurn === undefined || toolStepsInTurn > savedToolCountForTurn)
      : savedToolCountForTurn !== undefined && toolStepsInTurn > savedToolCountForTurn);

  const maxStopContinuations =
    typeof cfg.stopContinuationLimit === 'number' && Number.isFinite(cfg.stopContinuationLimit)
      ? Math.max(0, Math.min(MAX_STOP_CONTINUATIONS_CAP, Math.round(cfg.stopContinuationLimit)))
      : DEFAULT_STOP_CONTINUATIONS_PER_TURN;
  const allowAutoCommitRetry =
    maxStopContinuations > 0 &&
    retriesThisTurn < maxStopContinuations &&
    (retriesThisTurn === 0
      ? !payload.continuationActive || continuationIsStaleFromEarlierTurn
      : madeToolProgressSinceLastRetry);

  if (
    !captured.latestCommittedTurnId &&
    !isCustomHookTerminate &&
    allowAutoCommitRetry &&
    expectCommit &&
    !isSlashUtility &&
    captured.streamedProse.trim().length >= 80
  ) {
    if (payload.conversationId && convState && curUserStep !== undefined) {
      convState.lastAutoCommitRetryStepIndex = curUserStep;
      convState.lastAutoCommitRetryCount = retriesThisTurn + 1;
      convState.lastAutoCommitRetryToolCount = toolStepsInTurn;
      store.saveConversationHookState(payload.conversationId, convState);
    }
    return {
      decision: 'continue',
      reason: buildStopContinuationReason({
        campaignId: campaign.id,
        branchId: branch.id,
        hasActiveExtensions: (campaign.activeExtensionIds || []).length > 0,
      }),
    };
  }

  if (!captured.latestCommittedTurnId) {
    if (payload.conversationId) {
      clearRecentTurnCommit(store.dataDir, payload.conversationId);
    }
    store.markConversationTurnFinished(payload.conversationId);
    return {};
  }

  const arcTurns = store.readArcTurns(campaign.id, branch.arcNumber);
  const target = arcTurns.find((t) => t.id === captured.latestCommittedTurnId);
  if (!target) {
    if (payload.conversationId) {
      clearRecentTurnCommit(store.dataDir, payload.conversationId);
    }
    return {};
  }

  const cleanCapturedUser = sanitizeHostUserMessage(captured.userMessage);
  const cleanCapturedProse = stripLegacyStoryWrappers(captured.streamedProse);
  const existingGame = stripLegacyStoryWrappers(target.game || '');
  const existingUserClean = sanitizeHostUserMessage(target.userMessage || '');

  const isSpliceAmend = Boolean(target.amendMode === 'splice' && target.amendPrefix);
  const candidateGame = isSpliceAmend
    ? mergeAmendProse(
        target.amendPrefix!,
        target.amendJoiner ?? '\n\n',
        cleanCapturedProse,
        target.amendAnchor,
      )
    : cleanCapturedProse;
  const isSplicePrefixOnly = Boolean(
    isSpliceAmend &&
      existingGame === target.amendPrefix!.trim() &&
      cleanCapturedProse.length > 0,
  );

  const needsProseBackfill =
    !existingGame ||
    isSplicePrefixOnly ||
    existingGame !== (target.game || '').trim() ||
    candidateGame.length > existingGame.length + 20;

  const isAmendedTurn = Boolean(target.amendsTurnId);
  const needsUserBackfill = isAmendedTurn
    ? !existingUserClean && Boolean(cleanCapturedUser)
    : (!existingUserClean && Boolean(cleanCapturedUser)) ||
      existingUserClean !== (target.userMessage || '').trim();
  const needsAmendInstrBackfill = Boolean(
    isAmendedTurn &&
      !target.amendInstruction &&
      cleanCapturedUser &&
      cleanCapturedUser !== existingUserClean,
  );

  if (!needsProseBackfill && !needsUserBackfill && !needsAmendInstrBackfill) {
    if (payload.conversationId && convState?.pendingUserStepIndex !== undefined) {
      delete convState.pendingUserStepIndex;
      store.saveConversationHookState(payload.conversationId, convState);
    }
    if (payload.conversationId) {
      clearRecentTurnCommit(store.dataDir, payload.conversationId);
    }
    store.markConversationTurnFinished(payload.conversationId);
    return {};
  }

  const card = campaign.cardId ? store.getCard(campaign.cardId) : null;
  const preset = campaign.presetId
    ? store.getPreset(campaign.presetId)
    : cfg.activePresetId
      ? store.getPreset(cfg.activePresetId)
      : null;

  let nextGame = needsProseBackfill ? candidateGame || existingGame : target.game;
  const nextUser = existingUserClean || cleanCapturedUser;
  let nextComment = target.comment;
  let nextTags = target.tags || {};
  let nextHud = target.hud ? { ...target.hud } : undefined;
  let nextPanels = target.panels || [];
  let nextVarsSnapshot = target.varsSnapshot;

  if ((!existingGame || isSplicePrefixOnly) && needsProseBackfill) {
    // Re-seed persisted panel templates from varsSnapshot so if `afterCommitTurn` updates `hud`,
    // `{{hud.*}}` placeholders re-interpolate against the updated HUD values.
    const rawTemplatesByKey = new Map(
      readPersistedPanelsFromVars(target.varsSnapshot).map((r) => [r.key, r]),
    );
    const panelsForProc = nextPanels.map((p) => {
      const tpl = p.key ? rawTemplatesByKey.get(p.key) : undefined;
      return tpl ? { ...p, title: tpl.title, content: tpl.content } : p;
    });
    const processed = await runPostCommitProcessor({
      store,
      campaign,
      card,
      preset,
      branchId: branch.id,
      draft: {
        mode: target.mode,
        userMessage: nextUser,
        game: nextGame,
        options: target.options || [],
        comment: target.comment || '',
        tags: { ...nextTags },
        ...(nextHud ? { hud: { ...nextHud } } : {}),
        panels: panelsForProc,
      },
    });
    nextGame = stripLegacyStoryWrappers(processed.draft.game);
    nextComment = processed.draft.comment;
    nextTags = processed.draft.tags;
    nextHud =
      processed.draft.hud && Object.keys(processed.draft.hud).length > 0
        ? processed.draft.hud
        : undefined;
    nextPanels = processed.draft.panels;
    nextVarsSnapshot = processed.vars;
  }

  store.updateTurnContent(campaign.id, target.id, {
    ...(needsUserBackfill ? { userMessage: nextUser } : {}),
    ...(needsAmendInstrBackfill ? { amendInstruction: cleanCapturedUser } : {}),
    game: nextGame,
    comment: nextComment,
    ...(Object.keys(nextTags).length > 0 ? { tags: nextTags } : {}),
    ...(nextHud && Object.keys(nextHud).length > 0 ? { hud: nextHud } : {}),
    ...(nextPanels.length > 0 ? { panels: nextPanels } : {}),
    varsSnapshot: nextVarsSnapshot ? { ...nextVarsSnapshot } : {},
  });

  if (payload.conversationId && convState?.pendingUserStepIndex !== undefined) {
    delete convState.pendingUserStepIndex;
    store.saveConversationHookState(payload.conversationId, convState);
  }
  if (payload.conversationId) {
    clearRecentTurnCommit(store.dataDir, payload.conversationId);
  }
  store.markConversationTurnFinished(payload.conversationId);

  return {};
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as StopPayload) : {};
      const out = await runStop(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('Stop', err);
      process.stdout.write('{}');
    });
}
