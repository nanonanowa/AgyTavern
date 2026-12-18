import crypto from 'node:crypto';
import { TavernStore } from '../shared/storage.js';
import {
  buildSessionStartSections,
  splitIntoHookChunks,
  substituteBasicMacros,
} from '../shared/prompt-engine.js';
import { runSessionStartProcessor } from '../shared/processor.js';
import { buildBranchTreeSummaries } from '../shared/branch-engine.js';
import type { CampaignBranch } from '../shared/types.js';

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

  let campaign = store.getCampaign(cfg.activeCampaignId);
  if (!campaign) return {};

  const branches = store.ensureBranches(campaign.id);
  let targetBranch: CampaignBranch | null = null;

  // 1. If a newly compacted child branch is waiting for a new conversation, claim it!
  if (campaign.pendingNextBranchId) {
    const pending = branches.find(
      (b) => b.id === campaign!.pendingNextBranchId && !b.conversationId,
    );
    if (pending) {
      targetBranch = pending;
    }
  }
  // 2. Otherwise check the active branch
  if (!targetBranch) {
    const active = store.getActiveBranch(campaign.id) || branches[branches.length - 1];
    if (active) {
      if (!active.conversationId || active.conversationId === payload.conversationId) {
        targetBranch = active;
      } else if (payload.conversationId) {
        const now = new Date().toISOString();
        if (campaign.arcNumber > active.arcNumber) {
          // Campaign arc was advanced manually without pendingNextBranchId -> attach as compaction child
          const newId = `main_arc${campaign.arcNumber}`;
          targetBranch = store.saveBranch(campaign.id, {
            id: branches.some((b) => b.id === newId)
              ? `br_arc${campaign.arcNumber}_${Date.now().toString(36)}`
              : newId,
            label: `主线 · 第 ${campaign.arcNumber} 段`,
            arcNumber: campaign.arcNumber,
            kind: 'compaction',
            parentBranchId: active.id,
            compactionCount: campaign.compactionCount || active.compactionCount + 1,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          // User started a fresh conversation on the same arc without compacting -> create a clean sibling branch
          const siblingCount = branches.filter((b) => b.kind === 'fork').length + 1;
          const newId = `br_new_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
          targetBranch = store.saveBranch(campaign.id, {
            id: newId,
            label: `🌿 分支 ${siblingCount}（第 ${active.arcNumber} 段新开）`,
            arcNumber: active.arcNumber,
            kind: 'fork',
            parentBranchId: active.parentBranchId,
            ...(active.forkedFromTurnId ? { forkedFromTurnId: active.forkedFromTurnId } : {}),
            ...(active.forkedFromFloor !== undefined ? { forkedFromFloor: active.forkedFromFloor } : {}),
            compactionCount: active.compactionCount,
            createdAt: now,
            updatedAt: now,
          });
          store.seedForkBranchState(campaign.id, active.id, targetBranch.id);
        }
      } else {
        targetBranch = active;
      }
    }
  }

  if (targetBranch && payload.conversationId) {
    targetBranch = store.saveBranch(campaign.id, {
      ...targetBranch,
      conversationId: payload.conversationId,
      ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
    });
    campaign = store.saveCampaign({
      ...campaign,
      activeBranchId: targetBranch.id,
      ...(campaign.pendingNextBranchId === targetBranch.id
        ? { pendingNextBranchId: undefined }
        : {}),
    });
  }

  const branchId = targetBranch?.id;
  const effectiveArc = targetBranch?.arcNumber ?? campaign.arcNumber;

  const card = campaign.cardId ? store.getCard(campaign.cardId) : null;
  const preset = campaign.presetId
    ? store.getPreset(campaign.presetId)
    : cfg.activePresetId
      ? store.getPreset(cfg.activePresetId)
      : null;
  const worldbooks = campaign.activeWorldbookIds
    .map((id) => store.getWorldbook(id))
    .filter((w): w is NonNullable<typeof w> => w !== null);

  const archiveMarkdown = store.getArchive(campaign.id, branchId);
  const handoffTail = store.getHandoffTail(campaign.id, branchId);
  const campaignVars = store.getCampaignVars(campaign.id, branchId);
  const tasteAnchors =
    campaign.injectTasteAnchors === false ? '' : store.getEffectiveTasteAnchors(campaign.id);

  const built = buildSessionStartSections({
    campaign,
    card,
    preset,
    worldbooks,
    archiveMarkdown,
    handoffTail,
    campaignVars,
    tasteAnchors,
    outputMode: cfg.outputMode || 'chat_inline',
    branch: targetBranch,
  });

  const processed = await runSessionStartProcessor({
    store,
    campaign,
    card,
    preset,
    sections: built.sections,
    branchId,
  });

  const chunks = splitIntoHookChunks(processed.sections.join('\n\n---\n\n'));

  if (payload.conversationId) {
    const state = store.getHookState();
    const injectedLoreUids: Record<string, number> = {};
    for (const k of built.constantKeys) injectedLoreUids[k] = 0;
    state.conversations[payload.conversationId] = {
      campaignId: campaign.id,
      arcNumber: effectiveArc,
      injectedLoreUids,
      triggeredLoreLog: built.constantRecords ?? [],
      turnCounter: 0,
      lastInjectedAt: new Date().toISOString(),
      ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
    };
    store.saveHookState(state);
    store.upsertCampaignSession(campaign.id, {
      conversationId: payload.conversationId,
      arcNumber: effectiveArc,
      transcriptPath: payload.transcriptPath,
      isFork: targetBranch?.kind === 'fork',
    });
    if (targetBranch) {
      store.saveActiveTurnContext({
        conversationId: payload.conversationId,
        campaignId: campaign.id,
        branchId: targetBranch.id,
        arcNumber: effectiveArc,
        transcriptPath: payload.transcriptPath,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  if (chunks.length === 0) return {};
  const injectSteps: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }> = chunks.map((chunk) => ({
    systemMessage: { systemMessage: chunk },
  }));

  // Zero-token user-visible opening card (#0 greeting + clickable branch tree conversation:// links)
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
    `剧目：**${campaign.name}**（${targetBranch?.label || `第 ${effectiveArc} 段`}）`,
    preset ? `预设：${preset.name}` : '',
    worldbooks.length > 0 ? `世界书：${worldbooks.length} 本` : '',
    archiveMarkdown.trim()
      ? `已衔接本分支压缩档案 + 最近 ${handoffTail.length} 轮原文`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const tree = buildBranchTreeSummaries({
    store,
    campaign,
    hookState: store.getHookState(),
    activeBranchId: targetBranch?.id,
  });
  const otherBranchLinks = tree
    .filter((b) => b.conversationId && b.conversationId !== payload.conversationId)
    .map((b) => {
      const span =
        b.firstFloor && b.lastFloor
          ? b.firstFloor === b.lastFloor
            ? `#${b.firstFloor}`
            : `#${b.firstFloor}–#${b.lastFloor}`
          : '0 楼';
      return `[${b.label} (${span})](conversation://${b.conversationId})`;
    })
    .join(' · ');

  const compactHint = cfg.enableLegacyManualCompact
    ? '上下文变长时发 `/compact`（或备用 `/rp-compact`）'
    : '上下文变长时从 `/` 菜单发送 `/compact`';
  const cardLines = [
    `✦ **AgyTavern 已就绪** — ${metaBadges}`,
    `> 提示：正文在主对话框流式输出并自动同步至右侧阅读器；临时场外交流发 \`/ooc 你的话\`；查看/跳转全部分支与历史对话发 \`/sessions\`；${compactHint}。`,
  ];
  if (otherBranchLinks) {
    cardLines.push(`> 🌳 **本剧目其他分支/历史对话（点击直跳）**：${otherBranchLinks}`);
  }
  if (greeting && handoffTail.length === 0) {
    cardLines.push('', '---', '', `**#0 开场白 · ${vars.char}**`, '', greeting);
  }
  injectSteps.push({
    systemMessage: {
      systemMessage: '',
      metadata: { user_markdown: cardLines.join('\n') },
    },
  });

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
