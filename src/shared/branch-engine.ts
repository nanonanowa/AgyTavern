import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CampaignBranch,
  CampaignMeta,
  HookRuntimeState,
  StoryTurn,
} from './types.js';
import type { TavernStore } from './storage.js';
import { foldAmendedTurns } from './amend.js';
import {
  parseTranscriptHeaderMeta,
  projectArcTurnsForTimeline,
  readTranscriptTelemetry,
  resolveTranscriptPath,
  sanitizeHostUserMessage,
  type LiveTranscriptTelemetry,
  type TranscriptHeaderMeta,
} from './telemetry.js';

export { parseTranscriptHeaderMeta, type TranscriptHeaderMeta };

export interface BranchTreeSummary {
  id: string;
  label: string;
  arcNumber: number;
  kind: CampaignBranch['kind'];
  parentBranchId?: string;
  forkedFromTurnId?: string;
  forkedFromFloor?: number;
  conversationId?: string;
  depth: number;
  turnCount: number;
  firstFloor: number | null;
  lastFloor: number | null;
  totalUserTurns: number;
  hasArchive: boolean;
  hasDraft: boolean;
  isActive: boolean;
  isPendingNext: boolean;
  lastActiveAt: string;
  lastSummary?: string;
}

function extractFirstUserPreview(transcriptFile: string): string {
  try {
    const fd = fs.openSync(transcriptFile, 'r');
    const buf = Buffer.alloc(16384);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    for (const line of head.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
          const clean = sanitizeHostUserMessage(obj.content).replace(/\s+/g, ' ').trim();
          if (clean) return clean.slice(0, 60);
        }
      } catch {
        // partial last line
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function pickBestParentBranchForFork(
  store: TavernStore,
  campaign: CampaignMeta,
  branches: CampaignBranch[],
  headerArcNumber: number,
  headerBranchId: string | undefined,
  survivingTurnIds: Set<string>,
  survivingLastTurn: StoryTurn | undefined,
): CampaignBranch {
  // 1. If the last surviving turn itself carries a branchId matching an existing branch, that's the exact fork parent!
  if (survivingLastTurn?.branchId) {
    const byTurnBranch = branches.find((b) => b.id === survivingLastTurn.branchId);
    if (byTurnBranch) return byTurnBranch;
  }
  // 2. If header specifies a branchId that exists, check if any child fork in the same arc shares more surviving turns
  const sameArcBranches = branches.filter((b) => b.arcNumber === headerArcNumber);
  if (survivingTurnIds.size > 0 && sameArcBranches.length > 1) {
    let best: CampaignBranch | null = null;
    let bestScore = -1;
    for (const candidate of sameArcBranches) {
      if (!candidate.conversationId) continue;
      const candTel = readTranscriptTelemetry(candidate.transcriptPath, candidate.conversationId);
      if (!candTel) continue;
      const candStored = store.readArcTurns(campaign.id, headerArcNumber);
      const candProjected = projectArcTurnsForTimeline(candStored, candTel.committedRefs);
      let overlap = 0;
      for (const t of candProjected) {
        if (survivingTurnIds.has(t.id)) overlap += 1;
      }
      if (overlap > bestScore) {
        bestScore = overlap;
        best = candidate;
      }
    }
    if (best && bestScore > 0) return best;
  }
  if (headerBranchId) {
    const exact = branches.find((b) => b.id === headerBranchId);
    if (exact) return exact;
  }
  return sameArcBranches[0] || branches[branches.length - 1];
}

function computeForkSeedVars(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  parentBranch: CampaignBranch;
  storedArcTurns: StoryTurn[];
  forkHead: StoryTurn | undefined;
}): Record<string, unknown> {
  const { store, campaign, parentBranch, storedArcTurns, forkHead } = params;
  if (forkHead) {
    return { ...(forkHead.varsSnapshot ?? {}) };
  }

  // 0 surviving floors in the forked transcript:
  // - If parent already has committed floors, the user rewound/forked BEFORE Floor #1 -> restore Floor-0 `initialVars`.
  // - If parent itself has 0 committed floors (e.g. OOC Session 0 character creation / `/rp vars` / `/r` prep),
  //   inherit parent's live `vars.json` so prep work is NOT wiped by `initialVars: {}`!
  const parentHasCommittedTurns = storedArcTurns.some((t) =>
    t.branchId ? t.branchId === parentBranch.id : parentBranch.id.startsWith('main_'),
  );
  if (parentHasCommittedTurns && parentBranch.initialVars !== undefined) {
    return { ...parentBranch.initialVars };
  }
  return { ...store.getCampaignVars(campaign.id, parentBranch.id) };
}

function inheritParentConvHookStateForFork(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  parentBranch: CampaignBranch;
  childConversationId: string;
  childTranscriptPath?: string;
  tel: LiveTranscriptTelemetry | null;
}): void {
  const {
    store,
    campaign,
    parentBranch,
    childConversationId,
    childTranscriptPath,
    tel,
  } = params;
  if (!childConversationId) return;
  if (store.getConversationHookState(childConversationId)) return;

  const parentConvId = parentBranch.conversationId;
  const parentState = parentConvId ? store.getConversationHookState(parentConvId) : null;
  if (!parentState || parentState.campaignId !== campaign.id) return;

  const priorCompletedUserTurns = tel
    ? tel.lastRecordType === 'USER_INPUT'
      ? Math.max(0, tel.totalUserTurns - 1)
      : tel.totalUserTurns
    : parentState.turnCounter || 0;
  const cutoff = Math.max(0, Math.floor(priorCompletedUserTurns));

  const injectedLoreUids: Record<string, number> = {};
  for (const [k, turnNum] of Object.entries(parentState.injectedLoreUids || {})) {
    if (turnNum === 0 || (cutoff > 0 && turnNum <= cutoff)) {
      injectedLoreUids[k] = turnNum;
    }
  }
  const triggeredLoreLog = (parentState.triggeredLoreLog || []).filter(
    (rec) => rec.constant || rec.turnNum === 0 || (cutoff > 0 && rec.turnNum <= cutoff),
  );
  const queriedLoreLog = (parentState.queriedLoreLog || []).filter(
    (rec) => cutoff > 0 && typeof rec.turnNum === 'number' && rec.turnNum <= cutoff,
  );
  const queriedReferencesLog = (parentState.queriedReferencesLog || []).filter(
    (rec) => cutoff > 0 && typeof rec.turnNum === 'number' && rec.turnNum <= cutoff,
  );
  const inheritedTurnCounter = Math.min(parentState.turnCounter || 0, cutoff);

  store.saveConversationHookState(childConversationId, {
    campaignId: campaign.id,
    arcNumber: parentBranch.arcNumber,
    injectedLoreUids,
    triggeredLoreLog,
    ...(queriedLoreLog.length > 0 ? { queriedLoreLog } : {}),
    ...(queriedReferencesLog.length > 0 ? { queriedReferencesLog } : {}),
    turnCounter: inheritedTurnCounter,
    lastInjectedAt: new Date().toISOString(),
    ...(childTranscriptPath ? { transcriptPath: childTranscriptPath } : {}),
    sessionInjected: parentState.sessionInjected ?? true,
    ...(parentState.sessionAnchored ? { sessionAnchored: true } : {}),
  });
}

function registerForkBranchFromTranscript(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  conversationId: string;
  transcriptPath: string;
  header: TranscriptHeaderMeta;
}): CampaignBranch {
  const { store, campaign, conversationId, transcriptPath, header } = params;
  const branches = store.ensureBranches(campaign.id);
  const existing = branches.find((b) => b.conversationId === conversationId);
  if (existing) return existing;

  const tel = readTranscriptTelemetry(transcriptPath, conversationId);
  const storedArcTurns = store.readArcTurns(campaign.id, header.arcNumber);
  const survivingTurns = tel ? projectArcTurnsForTimeline(storedArcTurns, tel.committedRefs) : [];
  const forkHead = survivingTurns[survivingTurns.length - 1];
  const survivingIds = new Set(survivingTurns.map((t) => t.id));

  // If an existing unattached branch in this arc has no conversationId yet (e.g. freshly compacted child or legacy main), claim it!
  const unattached =
    (header.branchId
      ? branches.find((b) => b.id === header.branchId && !b.conversationId)
      : undefined) ||
    branches.find((b) => b.arcNumber === header.arcNumber && !b.conversationId);
  if (unattached && survivingTurns.length === 0) {
    const claimed = store.saveBranch(campaign.id, {
      ...unattached,
      conversationId,
      transcriptPath,
    });
    store.upsertCampaignSession(campaign.id, {
      conversationId,
      arcNumber: claimed.arcNumber,
      transcriptPath,
    });
    return claimed;
  }

  const parentBranch = pickBestParentBranchForFork(
    store,
    campaign,
    branches,
    header.arcNumber,
    header.branchId,
    survivingIds,
    forkHead,
  );

  // If the parent branch itself had no conversationId recorded yet (legacy campaign whose Arc 1 wasn't bound),
  // AND this transcript matches ALL stored turns of that arc (not a truncated fork), bind it to parentBranch.
  if (
    !parentBranch.conversationId &&
    parentBranch.arcNumber === header.arcNumber &&
    (storedArcTurns.length === 0 || survivingTurns.length >= storedArcTurns.length)
  ) {
    const claimed = store.saveBranch(campaign.id, {
      ...parentBranch,
      conversationId,
      transcriptPath,
    });
    store.upsertCampaignSession(campaign.id, {
      conversationId,
      arcNumber: claimed.arcNumber,
      transcriptPath,
      firstFloor: survivingTurns[0]?.floor ?? null,
      lastFloor: forkHead?.floor ?? null,
      committedCount: survivingTurns.length,
      totalUserTurns: tel?.totalUserTurns ?? 0,
    });
    return claimed;
  }

  const forkCount = branches.filter((b) => b.kind === 'fork').length + 1;
  const splitFloor = forkHead?.floor ?? parentBranch.forkedFromFloor ?? 0;
  const label =
    splitFloor > 0
      ? header.arcNumber > 1
        ? `🌿 分支 ${forkCount}（自 #${splitFloor} 分叉 · 第 ${header.arcNumber} 段）`
        : `🌿 分支 ${forkCount}（自 #${splitFloor} 分叉）`
      : header.arcNumber > 1
        ? `🌿 分支 ${forkCount}（第 ${header.arcNumber} 段）`
        : `🌿 分支 ${forkCount}`;

  const forkBranchId = `br_fork_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const now = new Date().toISOString();
  const forkBranch = store.saveBranch(campaign.id, {
    id: forkBranchId,
    label,
    arcNumber: header.arcNumber,
    kind: 'fork',
    parentBranchId: parentBranch.id,
    ...(forkHead
      ? { forkedFromTurnId: forkHead.id, forkedFromFloor: forkHead.floor }
      : parentBranch.forkedFromTurnId
        ? {
            forkedFromTurnId: parentBranch.forkedFromTurnId,
            forkedFromFloor: parentBranch.forkedFromFloor,
          }
        : {}),
    conversationId,
    transcriptPath,
    compactionCount: parentBranch.compactionCount,
    createdAt: now,
    updatedAt: now,
    ...(forkHead ? { lastSyncedHeadTurnId: forkHead.id } : {}),
  });

  // Seed starting archive/handoffTail from parentBranch (same arc start!) + exact fork-point vars
  const seedVars = computeForkSeedVars({
    store,
    campaign,
    parentBranch,
    storedArcTurns,
    forkHead,
  });
  store.seedForkBranchState(campaign.id, parentBranch.id, forkBranch.id, seedVars);
  if (survivingTurns.length === 0) {
    store.saveBranch(campaign.id, { ...forkBranch, initialVars: seedVars });
  }
  inheritParentConvHookStateForFork({
    store,
    campaign,
    parentBranch,
    childConversationId: conversationId,
    childTranscriptPath: transcriptPath,
    tel,
  });

  store.upsertCampaignSession(campaign.id, {
    conversationId,
    arcNumber: forkBranch.arcNumber,
    transcriptPath,
    firstFloor: survivingTurns[0]?.floor ?? null,
    lastFloor: forkHead?.floor ?? null,
    committedCount: survivingTurns.length,
    totalUserTurns: tel?.totalUserTurns ?? 0,
    isFork: true,
  });

  return forkBranch;
}

/**
 * Scan ~/.gemini/antigravity/brain/* and hook-state.json for any conversations
 * (including freshly Forked ones before their first message!) belonging to `campaign`,
 * ensuring every conversation has its own branch node in `branches.json`.
 */
export function syncDiscoveredBranchesFromBrain(
  store: TavernStore,
  campaign: CampaignMeta,
  hookState: HookRuntimeState,
  brainRootOverride?: string,
): CampaignBranch[] {
  let branches = store.ensureBranches(campaign.id);
  const candidates = new Map<string, { fp: string; header: TranscriptHeaderMeta }>();

  // 1. Check hook-state entries for this campaign
  for (const [convId, meta] of Object.entries(hookState.conversations || {})) {
    if (meta.campaignId !== campaign.id) continue;
    const fp = resolveTranscriptPath(meta.transcriptPath, convId);
    if (!fp) continue;
    const header = parseTranscriptHeaderMeta(fp) || {
      campaignName: campaign.name,
      campaignId: campaign.id,
      arcNumber: meta.arcNumber || 1,
    };
    candidates.set(convId, { fp, header });
  }

  // 2. Scan brainRoot for any legacy or freshly Forked conversations matching this campaign
  const brainDir =
    brainRootOverride ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(brainDir)) {
    try {
      for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        if (candidates.has(convId)) continue;
        const fp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(fp)) continue;
        const header = parseTranscriptHeaderMeta(fp);
        if (!header) continue;
        const matchesCamp =
          (header.campaignId && header.campaignId === campaign.id) ||
          (!header.campaignId && header.campaignName === campaign.name);
        if (!matchesCamp) continue;
        candidates.set(convId, { fp, header });
      }
    } catch {
      // ignore unreadable brain dir
    }
  }

  // Sort candidates by file creation/mtime oldest-first so parent branches are registered before their forks
  const ordered = Array.from(candidates.entries())
    .map(([convId, item]) => {
      let createdMs = Date.now();
      try {
        const st = fs.statSync(item.fp);
        createdMs = st.birthtimeMs || st.ctimeMs || st.mtimeMs;
      } catch {
        // ignore
      }
      return { convId, ...item, createdMs };
    })
    .sort((a, b) => a.header.arcNumber - b.header.arcNumber || a.createdMs - b.createdMs);

  for (const item of ordered) {
    branches = store.listBranches(campaign.id);
    if (branches.some((b) => b.conversationId === item.convId)) continue;
    registerForkBranchFromTranscript({
      store,
      campaign,
      conversationId: item.convId,
      transcriptPath: item.fp,
      header: item.header,
    });
  }

  return store.listBranches(campaign.id);
}

/**
 * Resolve which campaign & branch a live conversation belongs to (used by PreInvocation & Stop hooks).
 * Auto-detects and registers freshly Forked conversations across ANY historical arc!
 */
export function resolveOrRegisterConversationBranch(params: {
  store: TavernStore;
  conversationId?: string;
  transcriptPath?: string;
  fallbackCampaignId?: string;
  hookState: HookRuntimeState;
  brainRootOverride?: string;
  /**
   * When false (default in production hooks), unregistered conversations without
   * an `[AgyTavern · 当前剧目：...]` transcript banner return `null` so normal
   * coding/editor conversations are NEVER hijacked by AgyTavern.
   */
  allowFallback?: boolean;
  /**
   * When false (e.g. inside PreToolUse / Stop), only resolves already-registered branches
   * without mutating `branches.json` as a side effect.
   */
  allowAutoRegister?: boolean;
}): { campaign: CampaignMeta; branch: CampaignBranch; isNewlyForked: boolean } | null {
  const {
    store,
    conversationId,
    transcriptPath,
    fallbackCampaignId,
    hookState,
    allowFallback = false,
    allowAutoRegister = true,
  } = params;
  const allCampaigns = store.listCampaigns();
  if (allCampaigns.length === 0) return null;

  // 1. Direct lookup: is conversationId already registered on any campaign's branch tree?
  if (conversationId) {
    for (const camp of allCampaigns) {
      const existing = store.findBranchByConversation(camp.id, conversationId);
      if (existing) {
        if (transcriptPath && existing.transcriptPath !== transcriptPath) {
          const updated = store.saveBranch(camp.id, { ...existing, transcriptPath });
          return { campaign: camp, branch: updated, isNewlyForked: false };
        }
        return { campaign: camp, branch: existing, isNewlyForked: false };
      }
    }
  }

  // 2. Freshly Forked (or legacy unregistered) conversation: inspect its transcript header!
  const resolvedFp = resolveTranscriptPath(transcriptPath, conversationId);
  if (allowAutoRegister && conversationId && resolvedFp) {
    const header = parseTranscriptHeaderMeta(resolvedFp);
    if (header) {
      const matchedCamp =
        (header.campaignId ? allCampaigns.find((c) => c.id === header.campaignId) : undefined) ||
        allCampaigns.find((c) => c.name === header.campaignName) ||
        (fallbackCampaignId ? allCampaigns.find((c) => c.id === fallbackCampaignId) : undefined);

      if (matchedCamp) {
        // Sync older conversations from brain/ first so legacy root arcs claim main_arc* before newer forks do
        syncDiscoveredBranchesFromBrain(store, matchedCamp, hookState, params.brainRootOverride);
        const discovered = store.findBranchByConversation(matchedCamp.id, conversationId);
        if (discovered) {
          const synced =
            transcriptPath && discovered.transcriptPath !== transcriptPath
              ? store.saveBranch(matchedCamp.id, { ...discovered, transcriptPath })
              : discovered;
          return {
            campaign: matchedCamp,
            branch: synced,
            isNewlyForked: synced.kind === 'fork',
          };
        }

        const beforeCount = store.ensureBranches(matchedCamp.id).length;
        const branch = registerForkBranchFromTranscript({
          store,
          campaign: matchedCamp,
          conversationId,
          transcriptPath: resolvedFp,
          header,
        });
        const afterCount = store.listBranches(matchedCamp.id).length;
        return {
          campaign: matchedCamp,
          branch,
          isNewlyForked: afterCount > beforeCount && branch.kind === 'fork',
        };
      }
    }
  }

  // 3. Optional explicit fallback (disabled by default to protect non-RP chats!)
  if (!allowFallback) return null;
  const fallbackCamp =
    (fallbackCampaignId ? store.getCampaign(fallbackCampaignId) : null) || allCampaigns[0];
  if (!fallbackCamp) return null;
  const activeBranch = store.getActiveBranch(fallbackCamp.id);
  if (!activeBranch) return null;
  return { campaign: fallbackCamp, branch: activeBranch, isNewlyForked: false };
}

function sliceTurnsUpToId(turns: StoryTurn[], cutoffTurnId?: string): StoryTurn[] {
  if (!cutoffTurnId) return turns;
  const idx = turns.findIndex((t) => t.id === cutoffTurnId);
  return idx !== -1 ? turns.slice(0, idx + 1) : turns;
}

function resolveSegmentTurnsForBranch(
  store: TavernStore,
  campaign: CampaignMeta,
  branch: CampaignBranch,
  allBranches: CampaignBranch[],
  cutoffTurnId?: string,
  pendingTurnIds: string[] = [],
): StoryTurn[] {
  const stored = store.readArcTurns(campaign.id, branch.arcNumber);

  if (branch.codexTimeline && branch.conversationId?.startsWith('codex:')) {
    const byId = new Map(stored.map(t => [t.id, t]));
    const live = branch.codexTimeline.map(id => byId.get(id)).filter(t => t !== undefined);
    return foldAmendedTurns(sliceTurnsUpToId(live, cutoffTurnId));
  }
  // Best source of truth: this branch's live transcript.jsonl (handles Revert & Fork prefix natively!)
  if (branch.conversationId) {
    const tel = readTranscriptTelemetry(branch.transcriptPath, branch.conversationId);
    if (tel) {
      const projected = projectArcTurnsForTimeline(stored, tel.committedRefs, pendingTurnIds);
      return sliceTurnsUpToId(projected, cutoffTurnId);
    }
  }

  // Brand-new or migrated compaction child without a live transcript yet
  if (branch.kind === 'compaction' && !branch.conversationId) {
    const own = stored.filter((t) =>
      t.branchId ? t.branchId === branch.id : branch.id.startsWith('main_'),
    );
    return foldAmendedTurns(sliceTurnsUpToId(own, cutoffTurnId));
  }

  // Fallback when no transcript file exists (e.g. synthetic unit tests or rotated logs):
  // Recursively assemble prefix from same-arc parent up to forkedFromTurnId + own branch turns
  let prefix: StoryTurn[] = [];
  if (branch.kind === 'fork' && branch.parentBranchId) {
    const parent = allBranches.find((b) => b.id === branch.parentBranchId);
    if (parent && parent.arcNumber === branch.arcNumber) {
      prefix = resolveSegmentTurnsForBranch(
        store,
        campaign,
        parent,
        allBranches,
        branch.forkedFromTurnId,
      );
    }
  }
  const own = stored.filter((t) => {
    if (t.branchId) return t.branchId === branch.id;
    // Legacy turns without branchId belong to the main_arc* branch
    return branch.id.startsWith('main_');
  });
  const combined: StoryTurn[] = [];
  const seen = new Set<string>();
  for (const t of [...prefix, ...own]) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      combined.push(t);
    }
  }
  return foldAmendedTurns(sliceTurnsUpToId(combined, cutoffTurnId));
}

/**
 * Compute the complete, branch-isolated story timeline (all prior compacted ancestor arcs
 * + current arc turns) for ANY branch in the campaign's DAG.
 * Guarantees zero cross-branch spoiler leakage across infinite Forks & Compactions!
 */
export function getBranchAncestryTurns(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  pendingTurnIds?: string[];
}): {
  priorArcTurns: StoryTurn[];
  currentArcTurns: StoryTurn[];
  allAncestryTurns: StoryTurn[];
  ancestryBranches: CampaignBranch[];
  liveTelemetry: LiveTranscriptTelemetry | null;
} {
  const { store, campaign, branch, pendingTurnIds = [] } = params;
  const allBranches = store.ensureBranches(campaign.id);
  const byId = new Map(allBranches.map((b) => [b.id, b]));

  // Walk up parent pointers to build [root, ..., branch]
  const chain: CampaignBranch[] = [];
  const visited = new Set<string>();
  let cur: CampaignBranch | undefined = branch;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.push(cur);
    cur = cur.parentBranchId ? byId.get(cur.parentBranchId) : undefined;
  }
  chain.reverse();

  // For each compaction boundary in the ancestry chain (`child.arcNumber > parent.arcNumber`),
  // collect the parent's turns up to `child.forkedFromTurnId` as that prior arc's authoritative history!
  const priorArcTurns: StoryTurn[] = [];
  const seenPrior = new Set<string>();
  for (let i = 0; i < chain.length - 1; i++) {
    const anc = chain[i];
    const next = chain[i + 1];
    if (next.arcNumber > anc.arcNumber) {
      const seg = resolveSegmentTurnsForBranch(
        store,
        campaign,
        anc,
        allBranches,
        next.forkedFromTurnId,
      );
      for (const t of seg) {
        if (!seenPrior.has(t.id)) {
          seenPrior.add(t.id);
          priorArcTurns.push(t);
        }
      }
    }
  }

  // Current segment turns belong strictly to the tip `branch`
  const currentArcTurns = resolveSegmentTurnsForBranch(
    store,
    campaign,
    branch,
    allBranches,
    undefined,
    pendingTurnIds,
  );

  const liveTelemetry = branch.conversationId
    ? readTranscriptTelemetry(branch.transcriptPath, branch.conversationId)
    : null;

  return {
    priorArcTurns,
    currentArcTurns,
    allAncestryTurns: [...priorArcTurns, ...currentArcTurns],
    ancestryBranches: chain,
    liveTelemetry,
  };
}

/**
 * Build DFS-ordered Branch Tree summaries for the UI & `/sessions` command.
 */
export function buildBranchTreeSummaries(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  hookState: HookRuntimeState;
  activeBranchId?: string;
  getPendingIds?: (convId: string) => string[];
  brainRootOverride?: string;
}): BranchTreeSummary[] {
  const { store, campaign, hookState, activeBranchId, getPendingIds, brainRootOverride } = params;
  const branches = syncDiscoveredBranchesFromBrain(store, campaign, hookState, brainRootOverride);
  const effectiveActiveId = activeBranchId || store.getActiveBranch(campaign.id)?.id;
  const byId = new Map(branches.map((b) => [b.id, b]));
  const childrenMap = new Map<string, CampaignBranch[]>();
  const roots: CampaignBranch[] = [];

  for (const b of branches) {
    if (b.parentBranchId && byId.has(b.parentBranchId)) {
      const list = childrenMap.get(b.parentBranchId) || [];
      list.push(b);
      childrenMap.set(b.parentBranchId, list);
    } else {
      roots.push(b);
    }
  }

  const sortSiblings = (list: CampaignBranch[]) =>
    list.sort((a, b) => {
      // Compaction continuations appear cleanly first, then forks ordered by split floor & creation time
      if (a.kind !== b.kind) {
        if (a.kind === 'compaction') return -1;
        if (b.kind === 'compaction') return 1;
      }
      return (a.forkedFromFloor ?? 0) - (b.forkedFromFloor ?? 0) || a.createdAt.localeCompare(b.createdAt);
    });

  sortSiblings(roots);
  for (const list of childrenMap.values()) sortSiblings(list);

  const ordered: BranchTreeSummary[] = [];
  const visited = new Set<string>();

  const walk = (b: CampaignBranch, depth: number) => {
    if (visited.has(b.id)) return;
    visited.add(b.id);

    const pending = b.conversationId && getPendingIds ? getPendingIds(b.conversationId) : [];
    const { currentArcTurns, liveTelemetry } = getBranchAncestryTurns({
      store,
      campaign,
      branch: b,
      pendingTurnIds: pending,
    });
    const firstTurn = currentArcTurns[0];
    const lastTurn = currentArcTurns[currentArcTurns.length - 1];
    const lastActiveAt = liveTelemetry
      ? new Date(liveTelemetry.mtimeMs).toISOString()
      : b.updatedAt || b.createdAt;
    const firstUserSnippet =
      !lastTurn && b.transcriptPath && fs.existsSync(b.transcriptPath)
        ? extractFirstUserPreview(b.transcriptPath)
        : '';

    ordered.push({
      id: b.id,
      label: b.label,
      arcNumber: b.arcNumber,
      kind: b.kind,
      ...(b.parentBranchId ? { parentBranchId: b.parentBranchId } : {}),
      ...(b.forkedFromTurnId ? { forkedFromTurnId: b.forkedFromTurnId } : {}),
      ...(b.forkedFromFloor !== undefined ? { forkedFromFloor: b.forkedFromFloor } : {}),
      ...(b.conversationId ? { conversationId: b.conversationId } : {}),
      depth,
      turnCount: currentArcTurns.length,
      firstFloor: firstTurn ? firstTurn.floor : null,
      lastFloor: lastTurn ? lastTurn.floor : null,
      totalUserTurns: liveTelemetry?.totalUserTurns ?? currentArcTurns.length,
      hasArchive: Boolean(store.getArchive(campaign.id, b.id).trim()),
      hasDraft: Boolean(store.getArchiveDraft(campaign.id, b.id).trim()),
      isActive: Boolean(effectiveActiveId && b.id === effectiveActiveId),
      isPendingNext: (store.getCampaign(campaign.id)?.pendingNextBranchId ?? campaign.pendingNextBranchId) === b.id,
      lastActiveAt,
      lastSummary:
        lastTurn?.status?.summary ||
        lastTurn?.status?.location ||
        firstUserSnippet ||
        undefined,
    });

    for (const child of childrenMap.get(b.id) || []) {
      walk(child, depth + 1);
    }
  };

  for (const r of roots) walk(r, 0);
  // Safety net for any disconnected branch
  for (const b of branches) {
    if (!visited.has(b.id)) walk(b, 0);
  }

  return ordered;
}

/**
 * Normalize legacy `/rp-compact`-era branch labels on single-arc campaigns so users
 * don't see confusing `· 第 1 段` suffixes everywhere while preserving legacy multi-arc
 * (`第 2 段+`) labels and custom user-renamed branch names.
 */
export function formatBranchLabel(
  label?: string,
  arcNumber = 1,
  hasMultiArc = false,
): string {
  const raw = (label || '').trim();
  const multi = hasMultiArc || arcNumber > 1;
  if (!raw) return multi ? `主线 · 第 ${arcNumber} 段` : '主线';
  if (multi) return raw;
  const cleaned = raw
    .replace(/\s*·\s*第\s*1\s*段(?=\s*[）)]|$)/g, '')
    .replace(/（\s*第\s*1\s*段(?:新开)?\s*）/g, '')
    .trim();
  return cleaned || '主线';
}

export function formatBranchTreeJumpMarkdown(params: {
  entries: Array<{
    campaign: CampaignMeta;
    cardName: string;
    branches: BranchTreeSummary[];
  }>;
  currentConversationId?: string;
}): string {
  const { entries, currentConversationId } = params;
  const nonEmpty = entries.filter((e) => e.branches.length > 0);
  if (nonEmpty.length === 0) {
    return '暂未记录到任何剧目分支与历史对话。';
  }

  const lines: string[] = ['### 🌳 AgyTavern 剧目分支树与历史对话（点击直跳）', ''];
  for (const { campaign, cardName, branches } of nonEmpty) {
    lines.push(`#### ${campaign.name}（角色卡：${cardName}）`);
    const hasMultiArc =
      (campaign.arcNumber || 1) > 1 || branches.some((br) => (br.arcNumber || 1) > 1);
    for (const b of branches) {
      const indent = '  '.repeat(Math.min(4, b.depth));
      const floorSpan =
        b.firstFloor && b.lastFloor
          ? b.firstFloor === b.lastFloor
            ? `#${b.firstFloor}`
            : `#${b.firstFloor}–#${b.lastFloor}`
          : '0 楼';
      const curTag =
        currentConversationId && b.conversationId === currentConversationId ? ' · **当前对话**' : '';
      const pendingTag = b.isPendingNext && !b.conversationId ? ' · *(待新开对话续接)*' : '';
      const draftTag = b.hasDraft ? ' · 📝有压缩草案' : '';
      const hint = b.lastSummary ? ` — ${b.lastSummary}` : '';
      const displayLabel = formatBranchLabel(b.label, b.arcNumber, hasMultiArc);
      const title = `${displayLabel}（${floorSpan} · ${b.totalUserTurns} 轮）`;

      if (b.conversationId) {
        const href = b.conversationId.startsWith('codex:')
          ? `codex://threads/${b.conversationId.slice(6)}`
          : `conversation://${b.conversationId}`;
        lines.push(
          `${indent}- [${title}](${href})${curTag}${draftTag}${hint}`,
        );
      } else {
        lines.push(`${indent}- ${title}${pendingTag}${draftTag}${hint}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

/**
 * Resolve which campaign & branch a mounted inline turn-bar card belongs to.
 * Supports both new turns carrying explicit `branchId`/`campaignId` and legacy turns
 * matched via `turnId` lookup + `conversationId` / `arcNumber`.
 */
export function resolveBranchFromTurnBeacon(params: {
  store: TavernStore;
  turnId: string;
  floor?: number;
  arc?: number;
  campaignId?: string;
  branchId?: string;
  conversationId?: string;
  brainRootOverride?: string;
}): { campaign: CampaignMeta; branch: CampaignBranch; floor: number } | null {
  const { store, turnId, campaignId, branchId, conversationId, brainRootOverride } = params;
  if (!turnId) return null;

  const hookState = store.getHookState();

  // Dynamic lookup for `#0` inline session anchors (`__anchor__:<conversationId>`):
  // Always resolves live from hookState & branches by `conversationId`, even if the anchor
  // was mounted before a campaign was chosen or re-bound prior to Turn 1!
  if (turnId.startsWith('__anchor__:') && conversationId) {
    const convMeta = hookState.conversations?.[conversationId];
    if (convMeta?.campaignId) {
      const boundCamp = store.getCampaign(convMeta.campaignId);
      if (boundCamp) {
        const boundBranch =
          store.findBranchByConversation(boundCamp.id, conversationId) ||
          store.getActiveBranch(boundCamp.id);
        if (boundBranch) {
          return { campaign: boundCamp, branch: boundBranch, floor: 0 };
        }
      }
    }
    for (const camp of store.listCampaigns()) {
      const byConv = store.findBranchByConversation(camp.id, conversationId);
      if (byConv) {
        return { campaign: camp, branch: byConv, floor: 0 };
      }
    }
    // Anchor conversation is genuinely still unbound (awaiting card selection in the sidebar)
    return null;
  }

  const candidates = campaignId
    ? [store.getCampaign(campaignId)].filter((c): c is CampaignMeta => Boolean(c))
    : store.listCampaigns();

  for (const camp of candidates) {
    if (branchId) {
      const explicit = store.getBranch(camp.id, branchId);
      if (explicit && explicit.id === branchId) {
        return { campaign: camp, branch: explicit, floor: params.floor ?? 0 };
      }
    }

    const allTurns = store.readAllTurns(camp.id);
    const matchedTurn = allTurns.find((t) => t.id === turnId);
    if (!matchedTurn && !conversationId) continue;

    const branches = syncDiscoveredBranchesFromBrain(store, camp, hookState, brainRootOverride);
    if (matchedTurn?.branchId) {
      const byTurnBranch = branches.find((b) => b.id === matchedTurn.branchId);
      if (byTurnBranch) {
        return { campaign: camp, branch: byTurnBranch, floor: matchedTurn.floor };
      }
    }

    const convKey = matchedTurn?.conversationId || conversationId;
    if (convKey) {
      const byConv = branches.find((b) => b.conversationId === convKey);
      if (byConv) {
        return {
          campaign: camp,
          branch: byConv,
          floor: matchedTurn?.floor ?? params.floor ?? 0,
        };
      }
    }

    if (matchedTurn) {
      const byArc =
        branches.find((b) => b.id === `main_arc${matchedTurn.arc}`) ||
        branches.find((b) => b.arcNumber === matchedTurn.arc) ||
        branches[branches.length - 1];
      if (byArc) {
        return { campaign: camp, branch: byArc, floor: matchedTurn.floor };
      }
    }
  }
  return null;
}

/**
 * Reconcile a branch's `vars.json` whenever Antigravity Revert rewinds the conversation
 * trajectory — covering:
 * 1. Reverting from Turn N back to Turn K (including when Turn K had empty `{}` vars!)
 * 2. Reverting all the way back to 0 floors (restoring `branch.initialVars ?? {}`)
 * 3. Reverting an uncommitted turn that wrote to `vars.json` (e.g. local `/r 1d100` or
 *    mid-turn `rp_ext_call` before `rp_commit_turn`).
 *
 * - `mode: 'pre_invocation'`: runs right before a new user turn executes (checks both head rewind & uncommitted rewind).
 * - `mode: 'poll'`: runs in `buildStudioState` so clicking Revert updates `vars.json` + UI within 2.5s before any new message.
 * - `mode: 'commit'`: runs in `rp_commit_turn` (checks head rewind only so mid-turn `rp_ext_call` writes on the active turn are preserved).
 */
export function reconcileBranchVarsOnRevert(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  currentArcTurns: StoryTurn[];
  priorArcTurns: StoryTurn[];
  liveTelemetry: LiveTranscriptTelemetry | null;
  mode: 'poll' | 'pre_invocation' | 'commit';
}): {
  rolledBack: boolean;
  branch: CampaignBranch;
  vars: Record<string, unknown>;
} {
  const { store, campaign, currentArcTurns, priorArcTurns, liveTelemetry, mode } = params;
  let { branch } = params;
  if (!liveTelemetry) {
    return {
      rolledBack: false,
      branch,
      vars: store.getCampaignVars(campaign.id, branch.id),
    };
  }

  const headTurn = currentArcTurns[currentArcTurns.length - 1];
  const priorHead = priorArcTurns[priorArcTurns.length - 1];
  const headId = headTurn?.id || '__root__';
  const syncedHead =
    branch.lastSyncedHeadTurnId ||
    (branch.kind === 'root' ? campaign.lastSyncedHeadTurnId : undefined);

  // If syncedHead is still an ancestor of headTurn, timeline moved forward (not reverted)
  const syncedStillInTimeline = Boolean(
    syncedHead &&
      syncedHead !== '__root__' &&
      currentArcTurns.some((t) => t.id === syncedHead),
  );
  if (syncedHead && syncedHead !== headId && syncedStillInTimeline) {
    branch = store.saveBranch(campaign.id, { ...branch, lastSyncedHeadTurnId: headId });
    return {
      rolledBack: false,
      branch,
      vars: store.getCampaignVars(campaign.id, branch.id),
    };
  }

  const headRewound = Boolean(syncedHead && syncedHead !== headId && !syncedStillInTimeline);

  let uncommittedRewound = false;
  if (
    mode !== 'commit' &&
    typeof branch.lastVarsWriteUserTurns === 'number' &&
    branch.lastVarsWriteUserTurns > 0
  ) {
    if (mode === 'pre_invocation') {
      const currentTurnNum =
        liveTelemetry.lastRecordType === 'USER_INPUT'
          ? liveTelemetry.totalUserTurns
          : liveTelemetry.totalUserTurns + 1;
      uncommittedRewound = currentTurnNum <= branch.lastVarsWriteUserTurns;
    } else {
      const writeMs = branch.lastVarsWriteAt ? Date.parse(branch.lastVarsWriteAt) : 0;
      const pastGrace = !Number.isFinite(writeMs) || Date.now() - writeMs > 4000;
      uncommittedRewound =
        pastGrace && liveTelemetry.totalUserTurns < branch.lastVarsWriteUserTurns;
    }
  }

  if (!headRewound && !uncommittedRewound) {
    return {
      rolledBack: false,
      branch,
      vars: store.getCampaignVars(campaign.id, branch.id),
    };
  }

  const targetVars: Record<string, unknown> = headTurn
    ? { ...(headTurn.varsSnapshot ?? {}) }
    : priorHead?.varsSnapshot
      ? { ...priorHead.varsSnapshot }
      : { ...(branch.initialVars ?? {}) };

  const savedVars = store.saveCampaignVars(campaign.id, targetVars, branch.id);
  branch = store.saveBranch(campaign.id, {
    ...branch,
    lastSyncedHeadTurnId: headId,
    lastVarsWriteUserTurns: undefined,
    lastVarsWriteAt: undefined,
  });

  return {
    rolledBack: true,
    branch,
    vars: savedVars,
  };
}
