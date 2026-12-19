import crypto from 'node:crypto';
import type { TavernStore } from './storage.js';
import {
  buildSessionStartSections,
  splitIntoHookChunks,
  substituteBasicMacros,
} from './prompt-engine.js';
import { runSessionStartProcessor } from './processor.js';
import { listAvailableExtensions } from './extensions.js';
import { buildBranchTreeSummaries } from './branch-engine.js';
import type { CampaignBranch, CampaignMeta } from './types.js';

export interface HookInjectStep {
  systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
}

export interface BindSessionResult {
  campaign: CampaignMeta;
  branch: CampaignBranch;
  injectSteps: HookInjectStep[];
  constantKeys: string[];
}

/**
 * Bind a brand-new (or lazy-load standby) Antigravity conversation to a campaign branch
 * and build the one-shot static startup bundle + `#0` opening card.
 *
 * Used explicitly by `/rp-start` (triggered from the sidebar button or slash command)
 * so ordinary coding / editor conversations remain 100% untouched.
 */
export async function bindConversationAndBuildSessionStart(params: {
  store: TavernStore;
  conversationId?: string;
  transcriptPath?: string;
  campaignId?: string;
  branchId?: string;
}): Promise<BindSessionResult | null> {
  const { store, conversationId, transcriptPath, campaignId, branchId: explicitBranchId } = params;
  const cfg = store.getConfig();
  const targetCampId = (campaignId || cfg.activeCampaignId || '').trim();
  if (!targetCampId) return null;

  let campaign = store.getCampaign(targetCampId);
  if (!campaign) return null;

  const branches = store.ensureBranches(campaign.id);
  let targetBranch: CampaignBranch | null = null;

  if (explicitBranchId) {
    const found = branches.find((b) => b.id === explicitBranchId);
    if (found && (!found.conversationId || found.conversationId === conversationId)) {
      targetBranch = found;
    }
  }

  // 1. Claim an unbound pending next branch if present
  if (!targetBranch && campaign.pendingNextBranchId) {
    const pending = branches.find(
      (b) => b.id === campaign!.pendingNextBranchId && !b.conversationId,
    );
    if (pending) targetBranch = pending;
  }

  // 2. Otherwise check the active branch or create a clean sibling branch
  if (!targetBranch) {
    const active = store.getActiveBranch(campaign.id) || branches[branches.length - 1];
    if (active) {
      if (!active.conversationId || active.conversationId === conversationId) {
        targetBranch = active;
      } else if (conversationId) {
        const now = new Date().toISOString();
        if (campaign.arcNumber > active.arcNumber) {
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

  if (!targetBranch) return null;

  if (conversationId) {
    targetBranch = store.saveBranch(campaign.id, {
      ...targetBranch,
      conversationId,
      ...(transcriptPath ? { transcriptPath } : {}),
    });
    campaign = store.saveCampaign({
      ...campaign,
      activeBranchId: targetBranch.id,
      ...(campaign.pendingNextBranchId === targetBranch.id
        ? { pendingNextBranchId: undefined }
        : {}),
    });
    if (cfg.activeCampaignId !== campaign.id) {
      store.saveConfig({ activeCampaignId: campaign.id });
    }
  }

  const branchId = targetBranch.id;
  const effectiveArc = targetBranch.arcNumber ?? campaign.arcNumber;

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
    outputMode: 'chat_inline',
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

  if (targetBranch.initialVars === undefined) {
    targetBranch = store.saveBranch(campaign.id, {
      ...targetBranch,
      initialVars: { ...processed.vars },
    });
  }

  const chunks = splitIntoHookChunks(processed.sections.join('\n\n---\n\n'));

  if (conversationId) {
    const state = store.getHookState();
    const injectedLoreUids: Record<string, number> = {};
    for (const k of built.constantKeys) injectedLoreUids[k] = 0;
    state.conversations[conversationId] = {
      campaignId: campaign.id,
      arcNumber: effectiveArc,
      injectedLoreUids,
      triggeredLoreLog: built.constantRecords ?? [],
      turnCounter: 0,
      lastInjectedAt: new Date().toISOString(),
      ...(transcriptPath ? { transcriptPath } : {}),
    };
    store.saveHookState(state);
    store.upsertCampaignSession(campaign.id, {
      conversationId,
      arcNumber: effectiveArc,
      transcriptPath,
      isFork: targetBranch.kind === 'fork',
    });
    store.saveActiveTurnContext({
      conversationId,
      campaignId: campaign.id,
      branchId: targetBranch.id,
      arcNumber: effectiveArc,
      transcriptPath,
      updatedAt: new Date().toISOString(),
    });
  }

  if (chunks.length === 0) {
    return { campaign, branch: targetBranch, injectSteps: [], constantKeys: built.constantKeys };
  }

  const injectSteps: HookInjectStep[] = chunks.map((chunk) => ({
    systemMessage: { systemMessage: chunk },
  }));

  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const rawGreeting =
    card && campaign.greetingIndex > 0 && card.alternateGreetings[campaign.greetingIndex - 1]
      ? card.alternateGreetings[campaign.greetingIndex - 1]
      : card?.firstMessage || '';
  const greeting = rawGreeting.trim() ? substituteBasicMacros(rawGreeting.trim(), vars) : '';
  const activeExtIds = Array.isArray(campaign.activeExtensionIds) ? campaign.activeExtensionIds : [];
  const allExtsById = new Map(listAvailableExtensions(store).map((e) => [e.id, e]));
  const activeExtLabels = activeExtIds
    .map((id) => {
      const m = allExtsById.get(id);
      return m ? `${m.icon || '🧩'}${m.name}` : id;
    })
    .filter(Boolean);
  const metaBadges = [
    `剧目：**${campaign.name}**（${targetBranch.label || `第 ${effectiveArc} 段`}）`,
    preset ? `预设：${preset.name}` : '',
    worldbooks.length > 0 ? `世界书：${worldbooks.length} 本` : '',
    activeExtLabels.length > 0 ? `扩展：${activeExtLabels.join(' / ')}` : '',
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
    activeBranchId: targetBranch.id,
  });
  const otherBranchLinks = tree
    .filter((b) => b.conversationId && b.conversationId !== conversationId)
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

  const cardLines = [
    `✦ **AgyTavern 已就绪** — ${metaBadges}`,
    '> 提示：正文在主对话框逐字流式输出并同步至右侧阅读器；场外讨论发 `/ooc 你的话`；查看分支发 `/sessions`；上下文变长时从 `/` 菜单发送 `/compact` 原位压缩。',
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

  return { campaign, branch: targetBranch, injectSteps, constantKeys: built.constantKeys };
}
