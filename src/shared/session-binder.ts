import crypto from 'node:crypto';
import type { TavernStore } from './storage.js';
import {
  buildSessionStartSections,
  splitIntoHookChunks,
  substituteBasicMacros,
} from './prompt-engine.js';
import { runSessionStartProcessor } from './processor.js';
import { listAvailableExtensions } from './extensions.js';
import { buildBranchTreeSummaries, formatBranchLabel } from './branch-engine.js';
import { isSessionStartLostAfterRewind, readTranscriptTelemetry } from './telemetry.js';
import {
  enqueueConversationTitleUpdate,
  formatCampaignConversationTitle,
  requestConversationTitleSync,
} from './conversation-title.js';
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

export interface PreBindSessionResult {
  ok: true;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  reboundFromCampaignId?: string;
}

export interface PreBindSessionError {
  ok: false;
  reason:
    | 'missing_conversation'
    | 'campaign_not_found'
    | 'no_branch'
    | 'already_injected'
    | 'campaign_already_bound';
  existingCampaignId?: string;
  boundConversationId?: string;
  boundBranchLabel?: string;
}

export type CampaignBindEligibility =
  | { allowed: true }
  | { allowed: false; boundConversationId: string; boundBranchLabel: string };

/**
 * Enforce 1-to-1 conversation <-> campaign tree binding:
 * an existing campaign that is already bound to another conversation CANNOT be
 * "started" again in a brand-new unrelated chat (to continue it, return to its
 * bound conversation; to diverge from an earlier floor, use native Fork).
 *
 * Allowed cases:
 * 1. Re-binding / idempotently touching the SAME conversationId.
 * 2. A campaign with ZERO bound conversations across all branches (brand-new run,
 *    imported SillyTavern `.jsonl` chat, or restored campaign backup bundle).
 * 3. Legacy `/rp-compact` multi-arc handoff (`pendingNextBranchId` unbound or
 *    `campaign.arcNumber > active.arcNumber`) for backward compatibility.
 */
export function checkCampaignBindEligibility(
  store: TavernStore,
  campaign: CampaignMeta,
  conversationId?: string,
): CampaignBindEligibility {
  const convId = (conversationId || '').trim();
  if (!convId) return { allowed: true };

  const branches = store.ensureBranches(campaign.id);
  if (branches.some((b) => b.conversationId === convId)) {
    return { allowed: true };
  }

  // Legacy multi-arc handoff compatibility
  if (campaign.pendingNextBranchId) {
    const pending = branches.find((b) => b.id === campaign.pendingNextBranchId);
    if (pending && !pending.conversationId) {
      return { allowed: true };
    }
  }
  const active = store.getActiveBranch(campaign.id) || branches[branches.length - 1];
  if (active && campaign.arcNumber > active.arcNumber) {
    return { allowed: true };
  }

  const boundBranch =
    (active?.conversationId && active.conversationId !== convId ? active : null) ||
    [...branches].reverse().find((b) => Boolean(b.conversationId && b.conversationId !== convId)) ||
    null;

  if (boundBranch?.conversationId) {
    return {
      allowed: false,
      boundConversationId: boundBranch.conversationId,
      boundBranchLabel: formatBranchLabel(
        boundBranch.label,
        boundBranch.arcNumber,
        campaign.arcNumber > 1 || boundBranch.arcNumber > 1,
      ),
    };
  }

  return { allowed: true };
}

function claimOrCreateBranchForConversation(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  conversationId?: string;
  explicitBranchId?: string;
}): CampaignBranch | null {
  const { store, campaign, conversationId, explicitBranchId } = params;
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
      (b) => b.id === campaign.pendingNextBranchId && !b.conversationId,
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
            label:
              active.arcNumber > 1
                ? `🌿 分支 ${siblingCount}（第 ${active.arcNumber} 段新开）`
                : `🌿 分支 ${siblingCount}`,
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

  return targetBranch;
}

/**
 * Silently bind a foreground `/rp`-anchored conversation to a campaign from the right sidebar
 * WITHOUT spamming any slash command into chat. Static character card / preset / worldbook
 * injection runs lazily on the user's first message (`sessionInjected: false -> true`), so the
 * player can still switch cards, greetings, persona, worldbooks, or OOC mode freely before Turn 1.
 */
export function preBindConversationToCampaign(params: {
  store: TavernStore;
  conversationId: string;
  transcriptPath?: string;
  campaignId: string;
  branchId?: string;
  /**
   * When switching cards BEFORE Turn 1 (`sessionInjected === false`), automatically delete
   * the previous 0-floor ephemeral campaign shell if it has no turns, no archive, and no
   * other bound conversations.
   */
  cleanupEphemeralPrev?: boolean;
}): PreBindSessionResult | PreBindSessionError {
  const {
    store,
    conversationId,
    transcriptPath,
    campaignId,
    branchId: explicitBranchId,
    cleanupEphemeralPrev,
  } = params;
  const convId = conversationId.trim();
  if (!convId) return { ok: false, reason: 'missing_conversation' };

  let campaign = store.getCampaign(campaignId);
  if (!campaign) return { ok: false, reason: 'campaign_not_found' };

  const cfg = store.getConfig();
  const state = store.getHookState();
  const existing = state.conversations[convId];

  // Refuse binding an already-bound campaign into a different conversation
  const bindElig = checkCampaignBindEligibility(store, campaign, convId);
  if (!bindElig.allowed) {
    return {
      ok: false,
      reason: 'campaign_already_bound',
      boundConversationId: bindElig.boundConversationId,
      boundBranchLabel: bindElig.boundBranchLabel,
    };
  }

  let reboundFromCampaignId: string | undefined;

  if (existing?.campaignId && existing.campaignId !== campaign.id) {
    // Never mix two character cards into an already-injected LLM conversation
    // (unless Turn 1 was cancelled/rewound so no SessionStart static bundle survives in active history)!
    const existingTel = readTranscriptTelemetry(
      transcriptPath || existing.transcriptPath,
      convId,
    );
    const lostOnRewind = isSessionStartLostAfterRewind(existingTel, existing);
    if (existing.sessionInjected !== false && !lostOnRewind) {
      return {
        ok: false,
        reason: 'already_injected',
        existingCampaignId: existing.campaignId,
      };
    }
    // Pre-Turn-1 re-bind: cleanly detach this unused conversationId from the previous campaign's branch
    const prevCamp = store.getCampaign(existing.campaignId);
    if (prevCamp) {
      const prevBr = store.findBranchByConversation(prevCamp.id, convId);
      if (prevBr) {
        store.saveBranch(prevCamp.id, {
          ...prevBr,
          conversationId: undefined,
        });
      }
      if (cleanupEphemeralPrev) {
        const remainingBound = store
          .listBranches(prevCamp.id)
          .some((b) => Boolean(b.conversationId));
        const hasAnyTurns = store.countCampaignTurns(prevCamp.id) > 0;
        const hasArchive =
          Boolean(store.getArchive(prevCamp.id, prevBr?.id).trim()) ||
          Boolean(store.getArchiveDraft(prevCamp.id, prevBr?.id).trim());
        if (!remainingBound && !hasAnyTurns && !hasArchive) {
          store.deleteCampaign(prevCamp.id);
        }
      }
    }
    reboundFromCampaignId = existing.campaignId;
  }

  let targetBranch = claimOrCreateBranchForConversation({
    store,
    campaign,
    conversationId: convId,
    explicitBranchId,
  });
  if (!targetBranch) return { ok: false, reason: 'no_branch' };

  const effTranscriptPath = transcriptPath || existing?.transcriptPath || targetBranch.transcriptPath;
  targetBranch = store.saveBranch(campaign.id, {
    ...targetBranch,
    conversationId: convId,
    ...(effTranscriptPath ? { transcriptPath: effTranscriptPath } : {}),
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

  const effectiveArc = targetBranch.arcNumber ?? campaign.arcNumber;
  const now = new Date().toISOString();
  const nextConvState = {
    campaignId: campaign.id,
    arcNumber: effectiveArc,
    injectedLoreUids: existing?.campaignId === campaign.id ? existing.injectedLoreUids || {} : {},
    triggeredLoreLog: existing?.campaignId === campaign.id ? existing.triggeredLoreLog || [] : [],
    turnCounter: existing?.campaignId === campaign.id ? existing.turnCounter || 0 : 0,
    lastInjectedAt: now,
    ...(effTranscriptPath ? { transcriptPath: effTranscriptPath } : {}),
    sessionInjected: existing?.campaignId === campaign.id ? existing.sessionInjected ?? false : false,
    sessionAnchored: true,
  };
  store.saveConversationHookState(convId, nextConvState);
  store.upsertCampaignSession(campaign.id, {
    conversationId: convId,
    arcNumber: effectiveArc,
    transcriptPath: effTranscriptPath,
    isFork: targetBranch.kind === 'fork',
  });
  store.saveActiveTurnContext({
    conversationId: convId,
    campaignId: campaign.id,
    branchId: targetBranch.id,
    arcNumber: effectiveArc,
    transcriptPath: effTranscriptPath,
    updatedAt: now,
  });
  enqueueConversationTitleUpdate(
    store,
    convId,
    formatCampaignConversationTitle(campaign, targetBranch),
  );

  return { ok: true, campaign, branch: targetBranch, reboundFromCampaignId };
}

/**
 * Bind a brand-new (or lazy-load standby / silently pre-bound) Antigravity conversation to a
 * campaign branch and build the one-shot static startup bundle + `#0` opening card.
 */
export async function bindConversationAndBuildSessionStart(params: {
  store: TavernStore;
  conversationId?: string;
  transcriptPath?: string;
  campaignId?: string;
  branchId?: string;
  /** When true (lazy Turn 1 injection inside PreInvocation), do not overwrite global config.activeCampaignId */
  preserveActiveConfig?: boolean;
}): Promise<BindSessionResult | null> {
  const {
    store,
    conversationId,
    transcriptPath,
    campaignId,
    branchId: explicitBranchId,
    preserveActiveConfig,
  } = params;
  const cfg = store.getConfig();
  const targetCampId = (campaignId || cfg.activeCampaignId || '').trim();
  if (!targetCampId) return null;

  let campaign = store.getCampaign(targetCampId);
  if (!campaign) return null;

  const bindElig = checkCampaignBindEligibility(store, campaign, conversationId);
  if (!bindElig.allowed) return null;

  let targetBranch = claimOrCreateBranchForConversation({
    store,
    campaign,
    conversationId,
    explicitBranchId,
  });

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
    if (!preserveActiveConfig && cfg.activeCampaignId !== campaign.id) {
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
    campaign.injectTasteAnchors === false
      ? ''
      : store.getEffectiveTasteAnchors(campaign.id, {
          cardId: card?.id || campaign.cardId,
          presetId: preset?.id || campaign.presetId || cfg.activePresetId,
        });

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
    const prevConv = store.getConversationHookState(conversationId);
    const telAtBind = readTranscriptTelemetry(
      transcriptPath || prevConv?.transcriptPath || targetBranch.transcriptPath,
      conversationId,
    );
    const injectedLoreUids: Record<string, number> = {};
    for (const k of built.constantKeys) injectedLoreUids[k] = 0;
    store.saveConversationHookState(conversationId, {
      campaignId: campaign.id,
      arcNumber: effectiveArc,
      injectedLoreUids,
      triggeredLoreLog: built.constantRecords ?? [],
      turnCounter: 0,
      lastInjectedAt: new Date().toISOString(),
      ...(transcriptPath ? { transcriptPath } : {}),
      sessionInjected: true,
      ...(telAtBind ? { sessionInjectedAtStepIndex: telAtBind.highestStepIndex } : {}),
      ...(prevConv?.sessionAnchored ? { sessionAnchored: true } : {}),
    });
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
      ...(preserveActiveConfig ? { inFlight: true } : {}),
    });
    await requestConversationTitleSync(
      store,
      conversationId,
      formatCampaignConversationTitle(campaign, targetBranch),
    );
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
  const branchDisplay = formatBranchLabel(
    targetBranch.label,
    effectiveArc,
    effectiveArc > 1 || (campaign.arcNumber || 1) > 1,
  );
  const metaBadges = [
    `剧目：**${campaign.name}**（${branchDisplay}）`,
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
