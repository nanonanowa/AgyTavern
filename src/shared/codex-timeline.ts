import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { CodexApp, trySetCodexThreadTitle } from './codex-app.js';
import { formatCampaignConversationTitle } from './conversation-title.js';
import { acquireCodexLock, boundBranch, readSession, saveSession, type CodexSession } from './codex-session.js';
import type { TavernStore } from './storage.js';
import { getBranchAncestryTurns } from './branch-engine.js';

export async function rolloutHeader(file: string, threadId: string) {
  const input = fs.createReadStream(file);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const header = JSON.parse(line);
      if (header.type !== 'session_meta' || header.payload?.id !== threadId) break;
      const parent = header.payload.forked_from_id;
      return { parent: typeof parent === 'string' ? parent : undefined, offset: fs.statSync(file).size };
    }
  } finally {
    lines.close();
    input.destroy();
  }
  throw new Error('Codex 会话记录与当前线程不一致。');
}

// A native fork stores the inherited prefix in the host. Revert can replace
// the rollout file entirely. Project the exact host turn IDs onto the raw
// ledger before folding amendments; never truncate or rewrite older floors.
export function projectHistory(store: TavernStore, previous: CodexSession, threadId: string,
  file: string, retained: Set<string>) {
  const {campaign, branch} = boundBranch(store, previous);
  const fork = threadId !== previous.threadId;
  const raw = store.readArcTurns(campaign.id, branch.arcNumber);
  const previousIds = new Set(branch.codexTimeline);
  const base = raw.filter(t => !t.codex && (previousIds.has(t.id) ||
    (!branch.codexTimeline && (t.branchId === branch.id || (!t.branchId && branch.id.startsWith('main_'))))));
  const inherited = raw.filter(t => t.codex && retained.has(t.codex.turnId));
  const timeline = [...base, ...inherited];
  const head = timeline.at(-1);
  const vars = head?.varsSnapshot ?? branch.initialVars ?? {};
  const now = new Date().toISOString();
  const target = store.saveBranch(campaign.id, {
    ...branch,
    ...(fork ? {
      id: 'br_' + randomUUID(),
      kind: 'fork' as const,
      parentBranchId: branch.id,
      label: '分支 ' + (store.listBranches(campaign.id).filter(b => b.kind === 'fork').length + 1),
      createdAt: now,
      conversationId: 'codex:' + threadId,
      forkedFromTurnId: head?.id,
      forkedFromFloor: head?.floor ?? 0,
    } : {}),
    codexTimeline: timeline.map(t => t.id),
    lastSyncedHeadTurnId: head?.id || '__root__',
  });
  if (fork) store.seedForkBranchState(campaign.id, branch.id, target.id);
  store.saveCampaignVars(campaign.id, vars, target.id);
  const history = (previous.history || []).filter(mark => retained.has(mark.turnId));
  const last = history.at(-1);
  const latestReset = history.map(m => !!m.reset).lastIndexOf(true);
  const session: CodexSession = {
    threadId, campaignId:campaign.id, branchId:target.id, history, rollout:file,
    rolloutSize: fs.existsSync(file) ? fs.statSync(file).size : undefined,
    turnCount: history.filter(m=>m.input).length,
    injectedKeys: [...new Set(history.slice(Math.max(0, latestReset)).flatMap(m=>m.keys))],
    lastWasOoc: !!history.filter(m=>m.input).at(-1)?.chat,
    ooc: fork ? (last?.ooc ?? previous.ooc) : previous.ooc,
    rehydrate: true,
  };
  saveSession(store, session);
  return session;
}

export async function syncHistory(store: TavernStore, threadId: string, file: string,
  parent?: string, app?: CodexApp) {
  const source = readSession(store, parent || threadId);
  if (!source) return null;
  const client = app || await CodexApp.connect();
  try {
    const retained = await client.history(threadId);
    let session: CodexSession;
    const release = acquireCodexLock(store, '_binding');
    try {
      session = projectHistory(store, source, threadId, file, retained);
    } finally {release();}
    if (threadId !== source.threadId) {
      try {
        const { campaign, branch } = boundBranch(store, session);
        await trySetCodexThreadTitle(
          threadId,
          formatCampaignConversationTitle(campaign, branch),
          { app: client },
        );
      } catch {
        // non-fatal best-effort title sync on fork
      }
    }
    return session;
  } finally {if (!app) client.close();}
}

export async function syncForkIfNeeded(
  store: TavernStore,
  threadId: string,
  opts: { app?: CodexApp; maxDepth?: number } = {},
): Promise<{ session: CodexSession | null; verifiedNonFork: boolean }> {
  const existing = readSession(store, threadId);
  if (existing) return { session: existing, verifiedNonFork: false };
  const maxDepth = opts.maxDepth ?? 4;
  let client = opts.app;
  let ownsClient = false;
  try {
    if (!client) {
      client = await CodexApp.connect();
      ownsClient = true;
    }
    const meta = await client.threadMeta(threadId);
    let parent = meta.forkedFromId;
    if (!parent && meta.path && fs.existsSync(meta.path)) {
      try {
        parent = (await rolloutHeader(meta.path, threadId)).parent;
      } catch {
        // Fresh thread whose rollout header isn't flushed yet.
      }
    }
    if (!parent || parent === threadId) {
      return { session: null, verifiedNonFork: true };
    }
    let parentSession = readSession(store, parent);
    if (!parentSession && maxDepth > 0) {
      const parentSync = await syncForkIfNeeded(store, parent, { app: client, maxDepth: maxDepth - 1 });
      parentSession = parentSync.session;
    }
    if (!parentSession) {
      return { session: null, verifiedNonFork: true };
    }
    if (!meta.path) {
      return { session: null, verifiedNonFork: false };
    }
    const release = acquireCodexLock(store, threadId);
    try {
      const rechecked = readSession(store, threadId);
      if (rechecked) return { session: rechecked, verifiedNonFork: false };
      const synced = await syncHistory(store, threadId, meta.path, parent, client);
      return { session: synced, verifiedNonFork: false };
    } finally {
      release();
    }
  } catch {
    return { session: null, verifiedNonFork: false };
  } finally {
    if (ownsClient) client?.close();
  }
}

export function listCodexSessions(store: TavernStore, threadId: string, all: boolean) {
  const current = readSession(store, threadId);
  const lines: string[] = [];
  for (const c of store.listCampaigns()) {
    if (!all && current && c.id !== current.campaignId) continue;
    for (const branch of store.listBranches(c.id)) {
      const owner = branch.conversationId;
      if (!owner?.startsWith('codex:')) continue;
      const id = owner.slice(6);
      const head = getBranchAncestryTurns({store,campaign:c,branch}).allAncestryTurns.at(-1);
      const currentMark = id === threadId ? ' · 当前' : '';
      lines.push(`- [${c.name} · ${branch.label} · #${head?.floor || 0}](codex://threads/${id})${currentMark}`);
    }
  }
  return lines.join('\n') || '尚无已绑定的 Codex 剧目。';
}
