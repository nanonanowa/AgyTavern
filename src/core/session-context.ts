import type { TavernStore } from '../shared/storage.js';
import type { CampaignBranch, CampaignMeta, HookRuntimeState } from '../shared/types.js';
import {
  resolveOrRegisterConversationBranch,
  syncDiscoveredBranchesFromBrain,
} from '../shared/branch-engine.js';
import {
  inspectTranscriptForStartEligibility,
  isSessionStartLostAfterRewind,
  readTranscriptTelemetry,
} from '../shared/telemetry.js';

export type UiSessionContext =
  | {
      host: 'agy-sidecar';
      conversationId?: string;
      parentConversationId?: string;
    }
  | {
      host: 'codex';
      threadId?: string;
    }
  | {
      host: 'global';
    };

export interface ResolvedAgyConversation {
  conversationId: string;
  campaign: CampaignMeta | null;
  branch: CampaignBranch | null;
  isNewlyForked: boolean;
  bindable: boolean;
  sessionInjected: boolean;
  transcriptPath?: string;
  /** True when this conversation is bound as a campaign's dedicated Art Studio side thread */
  isArtStudio?: boolean;
}

/**
 * Single authoritative conversation resolver for Antigravity UI Sidecar.
 *
 * Given the exact `conversationId` provided by Antigravity's `window.sidecar.conversationId`,
 * determines with zero heuristics whether this conversation is:
 * 1. Already bound to a campaign/branch (or freshly Forked from a bound RP conversation),
 * 2. A fresh unbound conversation eligible for silent pre-bind (e.g. after `/rp`), or
 * 3. An existing non-RP conversation (coding/chat) that must remain strictly read-only.
 */
export function resolveAgySidecarConversation(
  store: TavernStore,
  conversationId: string | undefined,
  hookState: HookRuntimeState,
  opts?: {
    parentConversationId?: string;
    brainRootOverride?: string;
  },
): ResolvedAgyConversation | null {
  const convId = (conversationId || '').trim();
  if (!convId) return null;

  // Dedicated Art Studio conversations stay strictly isolated from story branches:
  // they bind directly to their owning campaign in Art Studio mode and are never bindable as RP chat.
  const artCampaign = store.findCampaignByArtConversation(convId);
  if (artCampaign) {
    const activeBranch = store.getActiveBranch(artCampaign.id);
    return {
      conversationId: convId,
      campaign: artCampaign,
      branch: activeBranch,
      isNewlyForked: false,
      bindable: false,
      sessionInjected: false,
      isArtStudio: true,
    };
  }

  const convTurnCtx = store.getConversationTurnContext(convId);

  let resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: convId,
    transcriptPath: convTurnCtx?.transcriptPath,
    hookState,
    allowFallback: false,
    brainRootOverride: opts?.brainRootOverride,
  });

  // If Antigravity metadata tells us this conversation was forked from a parent that belongs
  // to a campaign, run a targeted brain sync for that campaign so fresh forks register even
  // before Turn 1 is sent.
  if (!resolved && opts?.parentConversationId) {
    const parentId = opts.parentConversationId.trim();
    if (parentId) {
      const parentBound = resolveOrRegisterConversationBranch({
        store,
        conversationId: parentId,
        hookState,
        allowFallback: false,
        brainRootOverride: opts?.brainRootOverride,
      });
      if (parentBound) {
        syncDiscoveredBranchesFromBrain(
          store,
          parentBound.campaign,
          hookState,
          opts?.brainRootOverride,
        );
        resolved = resolveOrRegisterConversationBranch({
          store,
          conversationId: convId,
          transcriptPath: convTurnCtx?.transcriptPath,
          hookState,
          allowFallback: false,
          brainRootOverride: opts?.brainRootOverride,
        });
      }
    }
  }

  // Also check hook-state directly in case a campaign was pre-bound before branch lookup
  if (!resolved) {
    const cMeta = store.getConversationHookState(convId) || hookState.conversations?.[convId];
    if (cMeta?.campaignId) {
      const camp = store.getCampaign(cMeta.campaignId);
      if (camp) {
        const br =
          store.findBranchByConversation(camp.id, convId) || store.getActiveBranch(camp.id);
        if (br) {
          resolved = { campaign: camp, branch: br, isNewlyForked: false };
        }
      }
    }
  }

  if (resolved) {
    const { campaign, branch, isNewlyForked } = resolved;
    const cMeta = store.getConversationHookState(convId) || hookState.conversations?.[convId];
    const effTranscriptPath = branch.transcriptPath || cMeta?.transcriptPath || convTurnCtx?.transcriptPath;
    let sessionInjected = false;
    if (branch.kind === 'fork') {
      sessionInjected = true;
    } else if (cMeta?.campaignId === campaign.id) {
      if (cMeta.sessionInjected === false) {
        sessionInjected = false;
      } else {
        const tel = readTranscriptTelemetry(effTranscriptPath, convId);
        sessionInjected = !isSessionStartLostAfterRewind(tel, cMeta);
      }
    } else {
      sessionInjected = store.countCampaignTurns(campaign.id) > 0;
    }

    return {
      conversationId: convId,
      campaign,
      branch,
      isNewlyForked,
      bindable: !sessionInjected,
      sessionInjected,
      transcriptPath: effTranscriptPath,
    };
  }

  const eligibility = inspectTranscriptForStartEligibility(convTurnCtx?.transcriptPath, convId);
  const bindable =
    convTurnCtx?.eligibleForBind === false ? false : eligibility.eligible;

  return {
    conversationId: convId,
    campaign: null,
    branch: null,
    isNewlyForked: false,
    bindable,
    sessionInjected: false,
    transcriptPath: convTurnCtx?.transcriptPath,
  };
}
