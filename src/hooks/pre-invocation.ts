import { TavernStore } from '../shared/storage.js';
import {
  buildPreInvocationTail,
  estimateArcContextTokens,
} from '../shared/prompt-engine.js';
import {
  projectArcTurnsForTimeline,
  readTranscriptTelemetry,
} from '../shared/telemetry.js';
import { runPreTurnProcessor } from '../shared/processor.js';

interface PreInvocationPayload {
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  transcriptPath?: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runPreInvocation(
  payload: PreInvocationPayload,
  workspaceRoot?: string,
): Promise<{
  injectSteps?: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }>;
  terminationBehavior?: string;
}> {
  // Strictly gate on invocationNum === 0 so follow-up calls after tool results are never duplicated
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return {};
  }

  const input = String(payload.lastUserInput || '').trim();
  // Do not inject story tail rules when the user is explicitly running /rp-compact or /sessions
  if (/^\/(rp-compact|arc-compact|sessions|history)\b/i.test(input)) {
    return {};
  }

  const store = new TavernStore(workspaceRoot);
  const cfg = store.getConfig();
  if (!cfg.activeCampaignId) return {};

  const campaign = store.getCampaign(cfg.activeCampaignId);
  if (!campaign) return {};

  const card = campaign.cardId ? store.getCard(campaign.cardId) : null;
  const preset = campaign.presetId
    ? store.getPreset(campaign.presetId)
    : cfg.activePresetId
      ? store.getPreset(cfg.activePresetId)
      : null;
  const worldbooks = campaign.activeWorldbookIds
    .map((id) => store.getWorldbook(id))
    .filter((w): w is NonNullable<typeof w> => w !== null);

  const state = store.getHookState();
  const convId = payload.conversationId || 'default';
  const convState = state.conversations[convId] || {
    campaignId: campaign.id,
    arcNumber: campaign.arcNumber,
    injectedLoreUids: {},
    triggeredLoreLog: [],
    turnCounter: 0,
    lastInjectedAt: new Date().toISOString(),
  };

  const storedArcTurns = store.readArcTurns(campaign.id, campaign.arcNumber);
  const handoffTail = store.getHandoffTail(campaign.id);
  const archive = store.getArchive(campaign.id);
  const staticChars =
    (card?.description.length || 0) +
    (card?.personality.length || 0) +
    (card?.scenario.length || 0) +
    archive.length +
    4000;
  const liveTelemetry = readTranscriptTelemetry(
    payload.transcriptPath || convState.transcriptPath,
    payload.conversationId,
  );
  // Project turns strictly onto this conversation's live transcript (Fork / Revert aware!)
  const arcTurns = liveTelemetry
    ? projectArcTurnsForTimeline(storedArcTurns, liveTelemetry.committedRefs)
    : storedArcTurns;

  // Automatic rollback on Revert / Fork:
  // 1) Restore campaign vars.json to the surviving head turn's varsSnapshot
  if (liveTelemetry) {
    const headTurn = arcTurns[arcTurns.length - 1];
    const headId = headTurn?.id || '__root__';
    if (campaign.lastSyncedHeadTurnId && campaign.lastSyncedHeadTurnId !== headId) {
      if (headTurn?.varsSnapshot) {
        store.saveCampaignVars(campaign.id, headTurn.varsSnapshot);
      } else if (!headTurn) {
        store.saveCampaignVars(campaign.id, {});
      }
      store.saveCampaign({ ...campaign, lastSyncedHeadTurnId: headId });
    }
    // 2) Prune dynamic lore entries that were ONLY triggered in reverted future turns.
    // If transcript already ends with the current USER_INPUT, currentTurnNum === totalUserTurns;
    // otherwise (async flush before current USER_INPUT hits disk), currentTurnNum === totalUserTurns + 1.
    const currentTurnNum =
      liveTelemetry.lastRecordType === 'USER_INPUT'
        ? liveTelemetry.totalUserTurns
        : liveTelemetry.totalUserTurns + 1;
    if (currentTurnNum > 0 && currentTurnNum <= convState.turnCounter) {
      const pruned: Record<string, number> = {};
      for (const [k, turnNum] of Object.entries(convState.injectedLoreUids)) {
        if (turnNum === 0 || turnNum < currentTurnNum) {
          pruned[k] = turnNum;
        }
      }
      convState.injectedLoreUids = pruned;
      if (Array.isArray(convState.triggeredLoreLog)) {
        convState.triggeredLoreLog = convState.triggeredLoreLog.filter(
          (rec) => rec.turnNum === 0 || rec.turnNum < currentTurnNum,
        );
      }
      convState.turnCounter = Math.max(0, currentTurnNum - 1);
    }
  }

  const estimatedTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : estimateArcContextTokens(staticChars, arcTurns, handoffTail);

  const outputMode = cfg.outputMode || 'chat_inline';

  // Parse /ooc and /theater slash commands:
  // - `/ooc <msg>`: single-turn OOC discussion (auto-returns to Theater next turn, skips lore scan)
  // - `/ooc on` | `/ooc lock`: switch campaign persistently to OOC mode
  // - `/ooc off` | `/ooc unlock` | `/theater`: switch campaign persistently back to Theater mode
  let effectiveMode = campaign.mode;
  let isSingleTurnOoc = false;
  let modeSwitchNotice: string | undefined;
  let effectiveUserInput = input;

  const oocMatch = input.match(/^\/ooc(?:\s+([\s\S]*))?$/i);
  const theaterMatch = input.match(/^\/theater(?:\s+([\s\S]*))?$/i);
  if (oocMatch) {
    const rest = (oocMatch[1] || '').trim();
    if (/^(on|lock|开启|锁定)$/i.test(rest)) {
      if (campaign.mode !== 'chat') {
        store.saveCampaign({ ...campaign, mode: 'chat' });
        campaign.mode = 'chat';
      }
      effectiveMode = 'chat';
      modeSwitchNotice = '[模式切换] 已切换为持久 OOC 模式（发送 `/ooc off` 或 `/theater` 恢复剧场），请简短确认即可。';
    } else if (/^(off|unlock|关闭|退出)$/i.test(rest)) {
      if (campaign.mode !== 'theater') {
        store.saveCampaign({ ...campaign, mode: 'theater' });
        campaign.mode = 'theater';
      }
      effectiveMode = 'theater';
      modeSwitchNotice = '[模式切换] 已切回剧场模式，如用户没有附带行动指令请简短确认准备继续。';
    } else {
      effectiveMode = 'chat';
      isSingleTurnOoc = true;
      effectiveUserInput = rest || input;
    }
  } else if (theaterMatch) {
    const rest = (theaterMatch[1] || '').trim();
    if (campaign.mode !== 'theater') {
      store.saveCampaign({ ...campaign, mode: 'theater' });
      campaign.mode = 'theater';
    }
    effectiveMode = 'theater';
    effectiveUserInput = rest;
    if (!rest) {
      modeSwitchNotice = '[模式切换] 已切回剧场模式，请简短确认准备继续剧情。';
    }
  }

  const preProc =
    effectiveMode === 'theater'
      ? await runPreTurnProcessor({
          store,
          campaign,
          card,
          preset,
          lastUserInput: effectiveUserInput,
          turnCount: convState.turnCounter + 1,
        })
      : { extraBlocks: [] as string[] };

  const nextTurnNum = convState.turnCounter + 1;
  const alreadyInjected = new Set<string>(Object.keys(convState.injectedLoreUids));
  const tail = buildPreInvocationTail({
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput: effectiveUserInput,
    recentTurns: arcTurns,
    alreadyInjectedKeys: alreadyInjected,
    estimatedArcTokens: estimatedTokens,
    extraPreBlocks: preProc.extraBlocks,
    turnNum: nextTurnNum,
    outputMode,
    effectiveMode,
    isSingleTurnOoc,
    modeSwitchNotice,
    skipLoreScan: effectiveMode === 'chat',
  });

  convState.turnCounter += 1;
  convState.lastInjectedAt = new Date().toISOString();
  if (payload.transcriptPath) {
    convState.transcriptPath = payload.transcriptPath;
  }
  for (const k of tail.newlyTriggeredKeys) {
    convState.injectedLoreUids[k] = convState.turnCounter;
  }
  const existingLog = Array.isArray(convState.triggeredLoreLog)
    ? [...convState.triggeredLoreLog]
    : [];
  const seenLogKeys = new Set(existingLog.map((rec) => rec.key));
  for (const rec of tail.newlyTriggeredRecords ?? []) {
    if (!seenLogKeys.has(rec.key)) {
      seenLogKeys.add(rec.key);
      existingLog.push({ ...rec, turnNum: convState.turnCounter });
    }
  }
  convState.triggeredLoreLog = existingLog;
  state.conversations[convId] = convState;
  store.saveHookState(state);
  if (payload.conversationId) {
    store.upsertCampaignSession(campaign.id, {
      conversationId: payload.conversationId,
      arcNumber: convState.arcNumber || campaign.arcNumber,
      transcriptPath: payload.transcriptPath || convState.transcriptPath,
      lastActiveAt: new Date().toISOString(),
    });
  }

  if (!tail.text.trim()) return {};
  const injectSteps: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }> = [{ systemMessage: { systemMessage: tail.text } }];

  // Optional user-only lore trigger echo (OFF by default: cfg.showLoreTriggerNotice === false)
  if (cfg.showLoreTriggerNotice === true && tail.newlyTriggeredRecords.length > 0) {
    const names = tail.newlyTriggeredRecords
      .map((r) => {
        const kw = r.matchedKeys.length > 0 ? `（${r.matchedKeys.slice(0, 3).join('/')}）` : '';
        return `${r.comment}${kw}`;
      })
      .join('、');
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: { user_markdown: `> 📚 *本轮触发世界书：${names}*` },
      },
    });
  }

  return {
    injectSteps,
    terminationBehavior: '',
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  readStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as PreInvocationPayload) : {};
      const out = await runPreInvocation(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {
      process.stdout.write('{}');
    });
}
