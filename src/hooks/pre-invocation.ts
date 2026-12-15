import { TavernStore } from '../shared/storage.js';
import {
  buildPreInvocationTail,
  estimateArcContextTokens,
} from '../shared/prompt-engine.js';
import { readTranscriptTelemetry } from '../shared/telemetry.js';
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
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
  terminationBehavior?: string;
}> {
  // Strictly gate on invocationNum === 0 so follow-up calls after tool results are never duplicated
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return {};
  }

  const input = String(payload.lastUserInput || '').trim();
  // Do not inject story tail rules when the user is explicitly running /rp-compact (or legacy /arc-compact)
  if (/^\/(rp-compact|arc-compact)\b/i.test(input)) {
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
    turnCounter: 0,
    lastInjectedAt: new Date().toISOString(),
  };

  const arcTurns = store.readArcTurns(campaign.id, campaign.arcNumber);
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
  const estimatedTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : estimateArcContextTokens(staticChars, arcTurns, handoffTail);

  const preProc = await runPreTurnProcessor({
    store,
    campaign,
    card,
    preset,
    lastUserInput: input,
    turnCount: convState.turnCounter + 1,
  });

  const alreadyInjected = new Set<string>(Object.keys(convState.injectedLoreUids));
  const tail = buildPreInvocationTail({
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput: input,
    recentTurns: arcTurns,
    alreadyInjectedKeys: alreadyInjected,
    estimatedArcTokens: estimatedTokens,
    extraPreBlocks: preProc.extraBlocks,
  });

  convState.turnCounter += 1;
  convState.lastInjectedAt = new Date().toISOString();
  if (payload.transcriptPath) {
    convState.transcriptPath = payload.transcriptPath;
  }
  for (const k of tail.newlyTriggeredKeys) {
    convState.injectedLoreUids[k] = convState.turnCounter;
  }
  state.conversations[convId] = convState;
  store.saveHookState(state);

  if (!tail.text.trim()) return {};
  return {
    injectSteps: [{ systemMessage: { systemMessage: tail.text } }],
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
