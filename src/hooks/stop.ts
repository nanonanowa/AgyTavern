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

interface StopPayload {
  conversationId?: string;
  transcriptPath?: string;
  terminationReason?: string;
  continuationActive?: boolean;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Stop hook: in unified streaming mode, captures the full untruncated streamed
 * assistant prose from `transcript_full.jsonl` and backfills it into the turn
 * committed on this branch during this turn, preserving lossless per-branch
 * archiving for `rp_recall_floors`, compaction `handoffTail`, and exports.
 */
export async function runStop(
  payload: StopPayload,
  workspaceRoot?: string,
): Promise<{ decision?: 'continue'; reason?: string }> {
  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
    return {};
  }

  const store = new TavernStore(workspaceRoot);
  const cfg = store.getConfig();
  const hookState = store.getHookState();

  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: payload.conversationId,
    transcriptPath: payload.transcriptPath,
    fallbackCampaignId: cfg.activeCampaignId,
    hookState,
  });
  if (!resolved) return {};

  const { campaign, branch } = resolved;
  const convState = payload.conversationId
    ? hookState.conversations[payload.conversationId]
    : undefined;

  const captured = extractLatestTurnFromTranscript(
    payload.transcriptPath || branch.transcriptPath || convState?.transcriptPath,
    payload.conversationId,
  );
  if (!captured?.streamedProse) {
    return {};
  }

  // Hard safety net: if the model streamed a Theater story turn but forgot to invoke rp_commit_turn,
  // block stopping ONCE (host sets continuationActive=true on the follow-up to guarantee zero infinite loops)
  // and instruct it to call rp_commit_turn immediately WITHOUT repeating prose.
  const expectCommit =
    convState?.lastTurnExpectCommit !== undefined
      ? convState.lastTurnExpectCommit
      : campaign.mode === 'theater';
  const cleanUserInput = sanitizeHostUserMessage(captured.userMessage || '');
  const cmdUserInput = stripLeadingMentionsForCommand(cleanUserInput);
  const isSlashUtility =
    /^\/(ooc|compact|rp-compact|arc-compact|sessions|history)\b/i.test(cmdUserInput);
  if (
    !captured.latestCommittedTurnId &&
    !payload.continuationActive &&
    expectCommit &&
    !isSlashUtility &&
    captured.streamedProse.trim().length >= 80
  ) {
    return {
      decision: 'continue',
      reason:
        '[系统自动补录] 你刚才已在主对话框输出完本轮剧情正文，但漏掉了最后一步调用 `mcp_agy-tavern_agy-tavern_rp_commit_turn`（即 `rp_commit_turn`）。请**绝对不要重复输出任何正文或道歉文字**，现在立刻调用一次 `mcp_agy-tavern_agy-tavern_rp_commit_turn` 提交本轮元数据（`options`、`comment`、`location`/`timeOfDay`/`mood`/`outfit`/`summary`/`tags` 等，无需传 `game`），工具返回后直接结束本轮。',
    };
  }

  if (!captured.latestCommittedTurnId) {
    return {};
  }

  const arcTurns = store.readArcTurns(campaign.id, branch.arcNumber);
  const target = arcTurns.find((t) => t.id === captured.latestCommittedTurnId);
  if (!target) return {};

  const cleanCapturedUser = sanitizeHostUserMessage(captured.userMessage);
  const cleanCapturedProse = stripLegacyStoryWrappers(captured.streamedProse);
  const existingGame = stripLegacyStoryWrappers(target.game || '');
  const existingUserClean = sanitizeHostUserMessage(target.userMessage || '');

  // For partial splice amends (`amendMode === 'splice'`), stitch captured suffix onto the preserved prefix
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

  // When backfilling prose for the first time (empty or splice prefix-only stub), run post-commit rules/processors once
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
    ...(nextVarsSnapshot ? { varsSnapshot: nextVarsSnapshot } : {}),
  });

  return {};
}

if (import.meta.url === `file://${process.argv[1]}`) {
  readStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as StopPayload) : {};
      const out = await runStop(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {
      process.stdout.write('{}');
    });
}
