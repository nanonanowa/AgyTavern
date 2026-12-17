import { TavernStore } from '../shared/storage.js';
import {
  buildSessionStartSections,
  splitIntoHookChunks,
  substituteBasicMacros,
} from '../shared/prompt-engine.js';
import { runSessionStartProcessor } from '../shared/processor.js';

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

export async function runSessionStart(
  payload: SessionStartPayload,
  workspaceRoot?: string,
): Promise<{
  injectSteps?: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }>;
}> {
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
  const campaignVars = store.getCampaignVars(campaign.id);
  const tasteAnchors =
    campaign.injectTasteAnchors === false ? '' : store.getEffectiveTasteAnchors(campaign.id);

  const outputMode = cfg.outputMode || 'chat_inline';
  const built = buildSessionStartSections({
    campaign,
    card,
    preset,
    worldbooks,
    archiveMarkdown,
    handoffTail,
    campaignVars,
    tasteAnchors,
    outputMode,
  });

  const processed = await runSessionStartProcessor({
    store,
    campaign,
    card,
    preset,
    sections: built.sections,
  });

  const chunks = splitIntoHookChunks(processed.sections.join('\n\n---\n\n'));

  if (payload.conversationId) {
    const state = store.getHookState();
    const injectedLoreUids: Record<string, number> = {};
    for (const k of built.constantKeys) injectedLoreUids[k] = 0;
    state.conversations[payload.conversationId] = {
      campaignId: campaign.id,
      arcNumber: campaign.arcNumber,
      injectedLoreUids,
      triggeredLoreLog: built.constantRecords ?? [],
      turnCounter: 0,
      lastInjectedAt: new Date().toISOString(),
      ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
    };
    store.saveHookState(state);
  }

  if (chunks.length === 0) return {};
  const injectSteps: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }> = chunks.map((chunk) => ({
    systemMessage: { systemMessage: chunk },
  }));

  // In chat-first streaming mode, show a zero-token user-visible opening card (#0 greeting + campaign status)
  if (outputMode === 'chat_inline') {
    const vars = {
      user: campaign.userName || 'User',
      char: card?.name || campaign.name || 'Character',
    };
    const rawGreeting =
      card && campaign.greetingIndex > 0 && card.alternateGreetings[campaign.greetingIndex - 1]
        ? card.alternateGreetings[campaign.greetingIndex - 1]
        : card?.firstMessage || '';
    const greeting = rawGreeting.trim() ? substituteBasicMacros(rawGreeting.trim(), vars) : '';
    const metaBadges = [
      `剧目：**${campaign.name}**（第 ${campaign.arcNumber} 段）`,
      preset ? `预设：${preset.name}` : '',
      worldbooks.length > 0 ? `世界书：${worldbooks.length} 本` : '',
      archiveMarkdown.trim()
        ? `已衔接压缩档案 + 最近 ${handoffTail.length} 轮原文`
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const cardLines = [
      `✦ **AgyTavern 已就绪** — ${metaBadges}`,
      `> 提示：默认剧场流式输出；临时场外聊天直接发 \`/ooc 你的话\`（单轮自动切回），\`/ooc on\` / \`/ooc off\` 持久切换；上下文变长时发 \`/rp-compact\`。`,
    ];
    if (greeting && handoffTail.length === 0) {
      cardLines.push('', '---', '', `**#0 开场白 · ${vars.char}**`, '', greeting);
    }
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: { user_markdown: cardLines.join('\n') },
      },
    });
  }

  return { injectSteps };
}

// CLI entrypoint when invoked by Antigravity hooks.json
if (import.meta.url === `file://${process.argv[1]}`) {
  readStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as SessionStartPayload) : {};
      const out = await runSessionStart(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {
      process.stdout.write('{}');
    });
}
