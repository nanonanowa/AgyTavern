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
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface StopPayload {
  conversationId?: string;
  transcriptPath?: string;
  terminationReason?: string;
  continuationActive?: boolean;
}

/**
 * Stop hook: strictly active ONLY on bound AgyTavern RP conversations (`allowFallback: false`).
 * Captures the full untruncated streamed assistant prose from `transcript_full.jsonl` and
 * backfills it into the turn committed on this branch during this turn.
 */
export async function runStop(
  payload: StopPayload,
  workspaceRoot?: string,
): Promise<{ decision?: 'continue'; reason?: string }> {
  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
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
  const alreadyRetriedThisTurn =
    captured.hasAutoCommitRetry === true ||
    (curUserStep !== undefined &&
      convState?.lastAutoCommitRetryStepIndex !== undefined &&
      convState.lastAutoCommitRetryStepIndex === curUserStep);
  const continuationIsStaleFromEarlierTurn = Boolean(
    payload.continuationActive &&
      !alreadyRetriedThisTurn &&
      curUserStep !== undefined &&
      ((convState?.lastAutoCommitRetryStepIndex !== undefined &&
        convState.lastAutoCommitRetryStepIndex < curUserStep) ||
        captured.hasEarlierAutoCommitRetry === true),
  );
  const allowAutoCommitRetry =
    !alreadyRetriedThisTurn &&
    (!payload.continuationActive || continuationIsStaleFromEarlierTurn);

  if (
    !captured.latestCommittedTurnId &&
    allowAutoCommitRetry &&
    expectCommit &&
    !isSlashUtility &&
    captured.streamedProse.trim().length >= 80
  ) {
    if (payload.conversationId && convState && curUserStep !== undefined) {
      convState.lastAutoCommitRetryStepIndex = curUserStep;
      store.saveConversationHookState(payload.conversationId, convState);
    }
    return {
      decision: 'continue',
      reason: `[系统自动补录] 你刚才已在主对话框输出完本轮剧情正文，但漏掉了最后一步调用 \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（即 \`rp_commit_turn\`）。请**绝对不要重复输出任何正文或道歉文字**，现在立刻调用一次 \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（务必带上 \`campaignId: "${campaign.id}", branchId: "${branch.id}"\`）提交本轮元数据（按当前预设契约填写 \`options\`、\`comment\`、\`location\`/\`timeOfDay\`/\`mood\`/\`outfit\`/\`summary\`、\`tags\` 及 \`panels\`/\`panelPatches\`——已有持久化面板无变化直接省略、局部变动仅传 \`panelPatches\`，无需传 \`game\`），工具返回后仅输出单个 \`✦\` 结束本轮。`,
    };
  }

  if (!captured.latestCommittedTurnId) {
    store.markConversationTurnFinished(payload.conversationId);
    return {};
  }

  const arcTurns = store.readArcTurns(campaign.id, branch.arcNumber);
  const target = arcTurns.find((t) => t.id === captured.latestCommittedTurnId);
  if (!target) return {};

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
  let nextPanels = target.panels || [];
  let nextVarsSnapshot = target.varsSnapshot;

  if ((!existingGame || isSplicePrefixOnly) && needsProseBackfill) {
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
        panels: [...nextPanels],
      },
    });
    nextGame = stripLegacyStoryWrappers(processed.draft.game);
    nextComment = processed.draft.comment;
    nextTags = processed.draft.tags;
    nextPanels = processed.draft.panels;
    nextVarsSnapshot = processed.vars;
  }

  store.updateTurnContent(campaign.id, target.id, {
    ...(needsUserBackfill ? { userMessage: nextUser } : {}),
    ...(needsAmendInstrBackfill ? { amendInstruction: cleanCapturedUser } : {}),
    game: nextGame,
    comment: nextComment,
    ...(Object.keys(nextTags).length > 0 ? { tags: nextTags } : {}),
    ...(nextPanels.length > 0 ? { panels: nextPanels } : {}),
    varsSnapshot: nextVarsSnapshot ? { ...nextVarsSnapshot } : {},
  });

  if (payload.conversationId && convState?.pendingUserStepIndex !== undefined) {
    delete convState.pendingUserStepIndex;
    store.saveConversationHookState(payload.conversationId, convState);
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
