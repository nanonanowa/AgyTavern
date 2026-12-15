import { TavernStore } from '../shared/storage.js';
import { buildSessionStartBundle } from '../shared/prompt-engine.js';

interface SessionStartPayload {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  cwd?: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function runSessionStart(payload: SessionStartPayload, workspaceRoot?: string): {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
} {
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

  const archiveMarkdown = store.getArchive(campaign.id);
  const handoffTail = store.getHandoffTail(campaign.id);

  const bundle = buildSessionStartBundle({
    campaign,
    card,
    preset,
    worldbooks,
    archiveMarkdown,
    handoffTail,
  });

  if (payload.conversationId) {
    const state = store.getHookState();
    const injectedLoreUids: Record<string, number> = {};
    for (const k of bundle.constantKeys) injectedLoreUids[k] = 0;
    state.conversations[payload.conversationId] = {
      campaignId: campaign.id,
      arcNumber: campaign.arcNumber,
      injectedLoreUids,
      turnCounter: 0,
      lastInjectedAt: new Date().toISOString(),
      ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
    };
    store.saveHookState(state);
  }

  if (bundle.chunks.length === 0) return {};
  return {
    injectSteps: bundle.chunks.map((chunk) => ({
      systemMessage: { systemMessage: chunk },
    })),
  };
}

// CLI entrypoint when invoked by Antigravity hooks.json
if (import.meta.url === `file://${process.argv[1]}`) {
  readStdin()
    .then((raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as SessionStartPayload) : {};
      const out = runSessionStart(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {
      process.stdout.write('{}');
    });
}
