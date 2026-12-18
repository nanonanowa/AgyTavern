import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CampaignMeta,
  CampaignSessionRecord,
  HookRuntimeState,
  StoryTurn,
} from './types.js';
import type { TavernStore } from './storage.js';
import { foldAmendedTurns } from './amend.js';

export interface CommittedTurnRef {
  turnId?: string;
  floor?: number;
  stepIndex: number;
}

export const CHECKPOINT_REHYDRATION_MARKER = '[AgyTavern · 原生压缩后自动重注]';
export const STANDBY_WAKEUP_MARKER = '✦ AgyTavern 待命中';

export interface TranscriptOocExcerpt {
  index: number;
  userMessage: string;
  assistantReply: string;
}

export interface StartEligibilityResult {
  eligible: boolean;
  reason: 'empty' | 'standby_wakeup' | 'has_history';
  assistantTurns: number;
  userTurns: number;
  toolCalls: number;
  byteSize: number;
}

export interface LiveTranscriptTelemetry {
  conversationId: string;
  transcriptPath: string;
  mtimeMs: number;
  realContextTokens: number;
  promptTokens: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastOutputTokens: number;
  cacheHitRatePct: number | null;
  totalUserTurns: number;
  lastRecordType: string;
  model: string;
  /** Ordered rp_commit_turn records surviving in this conversation's transcript (Fork/Revert aware!) */
  committedRefs: CommittedTurnRef[];
  /** Total completed native CHECKPOINT steps on the active trajectory */
  checkpointCount: number;
  /** Highest step_index of a completed CHECKPOINT on the active trajectory (-1 if none) */
  latestCheckpointStepIndex: number;
  /** True when a completed CHECKPOINT exists with no subsequent AgyTavern rehydration step */
  needsCheckpointRehydration: boolean;
}

export interface CampaignTimelineSummary {
  conversationId: string;
  transcriptPath: string;
  mtimeMs: number;
  committedCount: number;
  totalUserTurns: number;
  lastFloor: number | null;
  isActive: boolean;
}

export function resolveTranscriptPath(
  transcriptPath?: string,
  conversationId?: string,
): string | null {
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    return transcriptPath;
  }
  if (conversationId && /^[a-zA-Z0-9_-]{8,80}$/.test(conversationId)) {
    const candidate = path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const TURN_ID_RE = /\[id:(turn_[a-zA-Z0-9_-]+)\]/;
const LEGACY_FLOOR_RE = /✦\s*第\s*#(\d+)\s*楼已(?:落笔至侧边栏|归档|局部修订|修订)/;

export function parseCommittedRefFromText(
  text: string,
  stepIndex: number,
): CommittedTurnRef | null {
  const idMatch = text.match(TURN_ID_RE);
  const floorMatch = text.match(LEGACY_FLOOR_RE);
  if (!idMatch && !floorMatch) return null;
  return {
    ...(idMatch ? { turnId: idMatch[1] } : {}),
    ...(floorMatch ? { floor: Number(floorMatch[1]) } : {}),
    stepIndex,
  };
}

/**
 * Read real server-reported token usage, prefix-cache hit stats, and surviving
 * committed turn references from an Antigravity conversation's transcript.jsonl.
 * Automatically reflects Antigravity Revert (truncated transcript) and Fork (cloned prefix).
 */
export function readTranscriptTelemetry(
  transcriptPath?: string,
  conversationId?: string,
): LiveTranscriptTelemetry | null {
  const fp = resolveTranscriptPath(transcriptPath, conversationId);
  if (!fp) return null;

  try {
    const stat = fs.statSync(fp);
    const raw = fs.readFileSync(fp, 'utf8');
    const lines = raw.split('\n');

    // Reconstruct the active trajectory by rewinding overwritten step_index entries
    // (Antigravity's transcript.jsonl is append-only even when a user retries/rolls back an earlier step).
    const activeSteps: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof obj.step_index === 'number') {
          while (
            activeSteps.length > 0 &&
            typeof activeSteps[activeSteps.length - 1].step_index === 'number' &&
            (activeSteps[activeSteps.length - 1].step_index as number) >= obj.step_index
          ) {
            activeSteps.pop();
          }
        }
        activeSteps.push(obj);
      } catch {
        // skip malformed or partially flushed line
      }
    }

    let totalUserTurns = 0;
    let lastRecordType = '';
    let lastInputTokens = 0;
    let lastCacheReadTokens = 0;
    let lastOutputTokens = 0;
    let lastPlannerStepIndex = -1;
    let model = '';
    let hasResponse = false;
    let checkpointCount = 0;
    let latestCheckpointStepIndex = -1;
    let lastCheckpointOutputTokens = 0;
    let lastRehydrationStepIndex = -1;
    const committedRefs: CommittedTurnRef[] = [];

    for (let i = 0; i < activeSteps.length; i++) {
      const obj = activeSteps[i];
      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : i;
      if (typeof obj.type === 'string') {
        lastRecordType = obj.type;
      }
      if (obj.type === 'USER_INPUT') {
        totalUserTurns += 1;
      } else if (obj.type === 'CHECKPOINT') {
        const status = typeof obj.status === 'string' ? obj.status : 'DONE';
        if (status === 'DONE') {
          checkpointCount += 1;
          latestCheckpointStepIndex = stepIdx;
          const out = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
          if (out > 0) lastCheckpointOutputTokens = out;
        }
      } else if (
        obj.type === 'SYSTEM_MESSAGE' &&
        typeof obj.content === 'string' &&
        obj.content.includes(CHECKPOINT_REHYDRATION_MARKER)
      ) {
        lastRehydrationStepIndex = stepIdx;
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const inp = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0;
        const cache = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0;
        const out = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
        if (inp > 0 || cache > 0 || out > 0) {
          hasResponse = true;
          lastInputTokens = inp;
          lastCacheReadTokens = cache;
          lastOutputTokens = out;
          lastPlannerStepIndex = stepIdx;
          if (typeof obj.model === 'string' && obj.model) {
            model = obj.model;
          }
        }
      } else if (obj.type === 'GENERIC' && typeof obj.content === 'string') {
        const ref = parseCommittedRefFromText(obj.content, stepIdx);
        if (ref) committedRefs.push(ref);
      }
    }

    if (
      !hasResponse &&
      totalUserTurns === 0 &&
      committedRefs.length === 0 &&
      checkpointCount === 0
    ) {
      return null;
    }

    // If a native CHECKPOINT occurred after the latest PLANNER_RESPONSE, pre-checkpoint token counts
    // are stale; fall back to the compact summary size until the next PLANNER_RESPONSE reports fresh stats.
    const compactedSinceLastReply =
      latestCheckpointStepIndex >= 0 && latestCheckpointStepIndex > lastPlannerStepIndex;
    const effectiveInput = compactedSinceLastReply ? 0 : lastInputTokens;
    const effectiveCache = compactedSinceLastReply ? 0 : lastCacheReadTokens;
    const effectiveOutput = compactedSinceLastReply ? lastCheckpointOutputTokens : lastOutputTokens;

    const promptTokens = effectiveInput + effectiveCache;
    const realContextTokens = promptTokens + effectiveOutput;
    const cacheHitRatePct =
      promptTokens > 0 ? Math.round((effectiveCache / promptTokens) * 100) : null;
    const needsCheckpointRehydration =
      latestCheckpointStepIndex >= 0 && lastRehydrationStepIndex <= latestCheckpointStepIndex;

    const inferredConvId =
      conversationId ||
      path.basename(path.resolve(path.dirname(fp), '../..')) ||
      'unknown';

    return {
      conversationId: inferredConvId,
      transcriptPath: fp,
      mtimeMs: stat.mtimeMs,
      realContextTokens,
      promptTokens,
      lastInputTokens: effectiveInput,
      lastCacheReadTokens: effectiveCache,
      lastOutputTokens: effectiveOutput,
      cacheHitRatePct,
      totalUserTurns,
      lastRecordType,
      model,
      committedRefs,
      checkpointCount,
      latestCheckpointStepIndex,
      needsCheckpointRehydration,
    };
  } catch {
    return null;
  }
}

function parseCampaignArcFromTranscriptHead(
  transcriptFile: string,
  campaignName: string,
): number | null {
  try {
    const fd = fs.openSync(transcriptFile, 'r');
    const buf = Buffer.alloc(32768);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    const marker = `[AgyTavern · 当前剧目：${campaignName} | 第 `;
    const pos = head.indexOf(marker);
    if (pos === -1) return null;
    const tail = head.slice(pos + marker.length, pos + marker.length + 24);
    const m = tail.match(/^(\d+)\s*[段幕]/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function transcriptMatchesCampaignArc(transcriptFile: string, campaign: CampaignMeta): boolean {
  return parseCampaignArcFromTranscriptHead(transcriptFile, campaign.name) === campaign.arcNumber;
}

function extractFirstUserSnippet(transcriptFile: string): string {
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
          const clean = stripUserRequestTag(obj.content).replace(/\s+/g, ' ').trim();
          if (clean) return clean.slice(0, 60);
        }
      } catch {
        // partial last line in 16KB slice
      }
    }
  } catch {
    // ignore
  }
  return '';
}

/**
 * Discover ALL Antigravity conversations belonging to a campaign across EVERY arc
 * (before & after every compaction, plus all Fork branches), merging persisted
 * `sessions.json`, `hook-state.json`, and ~/.gemini/antigravity/brain/* transcripts.
 */
export function discoverAllCampaignSessions(
  campaign: CampaignMeta,
  store: TavernStore,
  hookState: HookRuntimeState,
  brainRootOverride?: string,
): CampaignSessionRecord[] {
  const persisted = store.getCampaignSessions(campaign.id);
  const byConv = new Map<
    string,
    { arcNumber: number; transcriptPath?: string; persisted?: CampaignSessionRecord }
  >();

  // 1. Seed from persisted sessions.json
  for (const rec of persisted) {
    if (!rec.conversationId) continue;
    byConv.set(rec.conversationId, {
      arcNumber: rec.arcNumber || 1,
      transcriptPath: resolveTranscriptPath(rec.transcriptPath, rec.conversationId) || rec.transcriptPath,
      persisted: rec,
    });
  }

  // 2. Merge hook-state.json entries across ALL arcs of this campaign
  for (const [convId, meta] of Object.entries(hookState.conversations || {})) {
    if (meta.campaignId !== campaign.id) continue;
    const fp = resolveTranscriptPath(meta.transcriptPath, convId) || undefined;
    const existing = byConv.get(convId);
    byConv.set(convId, {
      arcNumber: meta.arcNumber || existing?.arcNumber || 1,
      transcriptPath: fp || existing?.transcriptPath,
      persisted: existing?.persisted,
    });
  }

  // 3. Scan brainRoot for any legacy or freshly Forked conversations matching this campaign
  const brainDir =
    brainRootOverride ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(brainDir)) {
    try {
      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        const fp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(fp)) continue;
        const matchedArc = parseCampaignArcFromTranscriptHead(fp, campaign.name);
        if (matchedArc === null) continue;
        const existing = byConv.get(convId);
        byConv.set(convId, {
          arcNumber: existing?.arcNumber || matchedArc,
          transcriptPath: fp,
          persisted: existing?.persisted,
        });
      }
    } catch {
      // ignore unreadable brain dir
    }
  }

  // Group stored turns by arc for floor range & summary enrichment
  const turnsByArc = new Map<number, StoryTurn[]>();
  for (const arc of store.listArcNumbers(campaign.id)) {
    turnsByArc.set(arc, store.readArcTurns(campaign.id, arc));
  }

  const results: CampaignSessionRecord[] = [];
  for (const [convId, info] of byConv.entries()) {
    const tel = info.transcriptPath ? readTranscriptTelemetry(info.transcriptPath, convId) : null;
    const arcTurns = turnsByArc.get(info.arcNumber) || [];
    const projected = tel
      ? projectArcTurnsForTimeline(arcTurns, tel.committedRefs)
      : arcTurns.filter((t) => t.conversationId === convId);
    const firstTurn = projected[0];
    const lastTurn = projected[projected.length - 1];

    let createdAt = info.persisted?.createdAt || '';
    let lastActiveAt = info.persisted?.lastActiveAt || '';
    if (info.transcriptPath && fs.existsSync(info.transcriptPath)) {
      try {
        const st = fs.statSync(info.transcriptPath);
        if (!createdAt) createdAt = new Date(st.birthtimeMs || st.ctimeMs || st.mtimeMs).toISOString();
        lastActiveAt = new Date(st.mtimeMs).toISOString();
      } catch {
        // ignore stat errors
      }
    }
    const nowIso = new Date().toISOString();
    const firstUserMessage =
      info.persisted?.firstUserMessage ||
      (info.transcriptPath ? extractFirstUserSnippet(info.transcriptPath) : '') ||
      firstTurn?.userMessage?.replace(/\s+/g, ' ').slice(0, 60) ||
      '';
    const lastSummary =
      lastTurn?.status?.summary ||
      lastTurn?.status?.location ||
      info.persisted?.lastSummary ||
      '';

    results.push({
      conversationId: convId,
      arcNumber: info.arcNumber,
      ...(info.transcriptPath ? { transcriptPath: info.transcriptPath } : {}),
      createdAt: createdAt || nowIso,
      lastActiveAt: lastActiveAt || createdAt || nowIso,
      firstFloor: firstTurn ? firstTurn.floor : info.persisted?.firstFloor ?? null,
      lastFloor: lastTurn ? lastTurn.floor : info.persisted?.lastFloor ?? null,
      committedCount: projected.length || info.persisted?.committedCount || 0,
      totalUserTurns: tel?.totalUserTurns ?? info.persisted?.totalUserTurns ?? 0,
      ...(firstUserMessage ? { firstUserMessage } : {}),
      ...(lastSummary ? { lastSummary } : {}),
    });
  }

  // Sort by arcNumber ascending, then earliest createdAt ascending; mark subsequent sessions in same arc as Fork branches
  results.sort(
    (a, b) => a.arcNumber - b.arcNumber || a.createdAt.localeCompare(b.createdAt),
  );
  const seenArcCount = new Map<number, number>();
  for (const r of results) {
    const prev = seenArcCount.get(r.arcNumber) || 0;
    if (prev > 0) r.isFork = true;
    seenArcCount.set(r.arcNumber, prev + 1);
  }
  return results;
}

export function formatSessionsJumpMarkdown(params: {
  entries: Array<{
    campaign: CampaignMeta;
    cardName: string;
    sessions: CampaignSessionRecord[];
  }>;
  currentConversationId?: string;
}): string {
  const { entries, currentConversationId } = params;
  const nonEmpty = entries.filter((e) => e.sessions.length > 0);
  if (nonEmpty.length === 0) {
    return '暂未记录到已关联的剧目历史对话（新开一条 `rp-director` 对话后会自动登记）。';
  }

  const lines: string[] = ['### 🗂 AgyTavern 剧目历史对话索引（点击直跳）', ''];
  for (const { campaign, cardName, sessions } of nonEmpty) {
    lines.push(`#### ${campaign.name}（角色卡：${cardName} · 当前第 ${campaign.arcNumber} 段）`);
    for (const s of sessions) {
      const floorSpan =
        s.firstFloor && s.lastFloor
          ? s.firstFloor === s.lastFloor
            ? `#${s.firstFloor}`
            : `#${s.firstFloor}–#${s.lastFloor}`
          : '0 楼';
      const branchLabel = s.isFork ? ' · 🌿 Fork 分支' : '';
      const curLabel =
        currentConversationId && s.conversationId === currentConversationId ? ' · **当前对话**' : '';
      const timeLabel = s.lastActiveAt ? s.lastActiveAt.slice(0, 16).replace('T', ' ') : '';
      const hint = s.lastSummary || s.firstUserMessage || '';
      const linkText = `第 ${s.arcNumber} 段（${floorSpan} · ${s.totalUserTurns || 0} 轮）`;
      lines.push(
        `- [${linkText}](conversation://${s.conversationId})${branchLabel}${curLabel}${
          timeLabel ? ` — ${timeLabel}` : ''
        }${hint ? ` · ${hint}` : ''}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

/**
 * Discover all live Antigravity conversations (including freshly Forked branches)
 * belonging to the given campaign & arc, sorted by most recently active first.
 */
export function discoverCampaignTimelines(
  campaign: CampaignMeta,
  hookState: HookRuntimeState,
  brainRootOverride?: string,
): LiveTranscriptTelemetry[] {
  const candidates = new Map<string, string>(); // convId -> transcriptPath

  // 1. Registered conversations in hook-state.json for this campaign & arc
  for (const [convId, meta] of Object.entries(hookState.conversations || {})) {
    if (meta.campaignId === campaign.id && meta.arcNumber === campaign.arcNumber) {
      const fp = resolveTranscriptPath(meta.transcriptPath, convId);
      if (fp) candidates.set(convId, fp);
    }
  }

  // 2. Auto-discover Forked conversations in ~/.gemini/antigravity/brain/* even before first message
  const brainDir =
    brainRootOverride ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(brainDir)) {
    try {
      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        if (candidates.has(convId)) continue;
        const fp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(fp)) continue;
        if (transcriptMatchesCampaignArc(fp, campaign)) {
          candidates.set(convId, fp);
        }
      }
    } catch {
      // ignore unreadable brain dir
    }
  }

  const results: LiveTranscriptTelemetry[] = [];
  for (const [convId, fp] of candidates.entries()) {
    const tel = readTranscriptTelemetry(fp, convId);
    if (tel) results.push(tel);
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * Project the append-only arc turn store onto the exact surviving timeline of an
 * active conversation's transcript.jsonl.
 * - Preserves all branches safely on disk (zero destructive deletion).
 * - Immediately hides reverted floors and separates forked timelines.
 * - Includes any just-committed `pendingTurnIds` to avoid flush races right after rp_commit_turn.
 */
export function projectArcTurnsForTimeline(
  storedArcTurns: StoryTurn[],
  committedRefs: CommittedTurnRef[],
  pendingTurnIds: string[] = [],
): StoryTurn[] {
  const byId = new Map<string, StoryTurn>();
  const byFloor = new Map<number, StoryTurn[]>();
  for (const t of storedArcTurns) {
    byId.set(t.id, t);
    const list = byFloor.get(t.floor) || [];
    list.push(t);
    byFloor.set(t.floor, list);
  }

  const projected: StoryTurn[] = [];
  const usedIds = new Set<string>();

  for (const ref of committedRefs) {
    let matched: StoryTurn | undefined;
    if (ref.turnId) {
      matched = byId.get(ref.turnId);
    }
    if (!matched && typeof ref.floor === 'number') {
      const candidates = byFloor.get(ref.floor) || [];
      matched = candidates.find((c) => !usedIds.has(c.id)) || candidates[0];
    }
    if (matched && !usedIds.has(matched.id)) {
      usedIds.add(matched.id);
      projected.push(matched);
    }
  }

  for (const pid of pendingTurnIds) {
    const pending = byId.get(pid);
    if (pending && !usedIds.has(pending.id)) {
      usedIds.add(pending.id);
      projected.push(pending);
    }
  }

  return foldAmendedTurns(projected);
}

export interface LatestTurnTranscriptCapture {
  userMessage: string;
  streamedProse: string;
  latestCommittedTurnId?: string;
}

const HOST_META_BLOCK_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE|CONTEXT_SUMMARY|ACTIVE_WORKSPACE|OPEN_FILES)\b[^>]*>[\s\S]*?<\/\1>/gi;

export function sanitizeHostUserMessage(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  // Prefer the exact inner content of <USER_REQUEST>...</USER_REQUEST>, ignoring any trailing host metadata blocks
  const reqMatch = trimmed.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const base = reqMatch ? reqMatch[1] : trimmed;
  return base
    .replace(HOST_META_BLOCK_RE, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const LEADING_HOST_MENTIONS_RE = /^(?:@\[[^\]]+\]\s*)+/;

/**
 * Strip leading Antigravity mention chips (such as `@[Quote]` or `@[Quote] @[Quote]`)
 * when detecting leading slash commands like `@[Quote]/ooc ...` or `@[Quote] /sessions`.
 */
export function stripLeadingMentionsForCommand(cleanInput: string): string {
  return String(cleanInput || '').replace(LEADING_HOST_MENTIONS_RE, '').trim();
}

export function stripLegacyStoryWrappers(raw: string): string {
  return String(raw || '')
    .replace(/^\s*<game\b[^>]*>\s*/i, '')
    .replace(/\s*<\/game>\s*$/i, '')
    .replace(/<\/?game\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stripUserRequestTag(raw: string): string {
  return sanitizeHostUserMessage(raw);
}

function isBareTurnStub(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t === '✦') return true;
  if (t.length < 140 && /^✦\s*第\s*#\d+\s*楼已(?:落笔|归档)/.test(t)) return true;
  return false;
}

/**
 * Extract the latest turn's user input, full untruncated streamed assistant prose,
 * and committed turn ID from Antigravity's transcript_full.jsonl (fallback transcript.jsonl).
 * Enables chat-first streaming mode without requiring the model to repeat prose in tool args.
 */
export function extractLatestTurnFromTranscript(
  transcriptPath?: string,
  conversationId?: string,
): LatestTurnTranscriptCapture | null {
  const baseFp = resolveTranscriptPath(transcriptPath, conversationId);
  if (!baseFp) return null;

  const fullCandidate = path.join(path.dirname(baseFp), 'transcript_full.jsonl');
  const fp = fs.existsSync(fullCandidate) ? fullCandidate : baseFp;

  try {
    const raw = fs.readFileSync(fp, 'utf8');
    const lines = raw.split('\n');
    const records: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // skip partially flushed line
      }
    }
    if (records.length === 0) return null;

    let lastUserIdx = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].type === 'USER_INPUT') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return null;

    const userMessage =
      typeof records[lastUserIdx].content === 'string'
        ? stripUserRequestTag(records[lastUserIdx].content as string)
        : '';

    const proseParts: string[] = [];
    let latestCommittedTurnId: string | undefined;

    for (let i = lastUserIdx + 1; i < records.length; i++) {
      const rec = records[i];
      const stepIdx = typeof rec.step_index === 'number' ? rec.step_index : i;
      if (rec.type === 'PLANNER_RESPONSE' && typeof rec.content === 'string') {
        const text = rec.content.trim();
        if (text && !isBareTurnStub(text)) {
          proseParts.push(text);
        }
      } else if (rec.type === 'GENERIC' && typeof rec.content === 'string') {
        const ref = parseCommittedRefFromText(rec.content, stepIdx);
        if (ref?.turnId) {
          latestCommittedTurnId = ref.turnId;
        }
      }
    }

    return {
      userMessage,
      streamedProse: stripLegacyStoryWrappers(proseParts.join('\n\n').trim()),
      ...(latestCommittedTurnId ? { latestCommittedTurnId } : {}),
    };
  } catch {
    return null;
  }
}

function readActiveTranscriptRecords(
  transcriptPath?: string,
  conversationId?: string,
  preferFull = false,
): { fp: string; byteSize: number; activeSteps: Array<Record<string, unknown>> } | null {
  const baseFp = resolveTranscriptPath(transcriptPath, conversationId);
  if (!baseFp) return null;
  const fullCandidate = path.join(path.dirname(baseFp), 'transcript_full.jsonl');
  const fp = preferFull && fs.existsSync(fullCandidate) ? fullCandidate : baseFp;
  try {
    const stat = fs.statSync(fp);
    const raw = fs.readFileSync(fp, 'utf8');
    const activeSteps: Array<Record<string, unknown>> = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof obj.step_index === 'number') {
          while (
            activeSteps.length > 0 &&
            typeof activeSteps[activeSteps.length - 1].step_index === 'number' &&
            (activeSteps[activeSteps.length - 1].step_index as number) >= obj.step_index
          ) {
            activeSteps.pop();
          }
        }
        activeSteps.push(obj);
      } catch {
        // skip partially flushed line
      }
    }
    return { fp, byteSize: stat.size, activeSteps };
  } catch {
    return null;
  }
}

/**
 * Check whether a conversation is eligible for `/rp-start`:
 * - Strictly allows brand-new empty conversations (0 prior assistant turns), OR
 * - Allows a single tiny workspace lazy-load wakeup turn where `rp-director` only replied
 *   with the unbound standby notice (0 tool calls, <16KB transcript).
 * Blocks all real existing conversations to prevent cross-contamination.
 */
export function inspectTranscriptForStartEligibility(
  transcriptPath?: string,
  conversationId?: string,
): StartEligibilityResult {
  const loaded = readActiveTranscriptRecords(transcriptPath, conversationId, false);
  if (!loaded) {
    return {
      eligible: true,
      reason: 'empty',
      assistantTurns: 0,
      userTurns: 0,
      toolCalls: 0,
      byteSize: 0,
    };
  }

  let userTurns = 0;
  let wakeupSlashTurns = 0;
  let assistantTurns = 0;
  let toolCalls = 0;
  let firstAssistantText = '';

  for (const step of loaded.activeSteps) {
    const t = typeof step.type === 'string' ? step.type : '';
    const content = typeof step.content === 'string' ? step.content : '';
    if (t === 'USER_INPUT') {
      userTurns += 1;
      const clean = stripLeadingMentionsForCommand(sanitizeHostUserMessage(content));
      if (/^\/(rp|rp-open|rp-start)\b/i.test(clean)) {
        wakeupSlashTurns += 1;
      }
    } else if (t === 'PLANNER_RESPONSE') {
      const text = content.trim();
      if (text) {
        assistantTurns += 1;
        if (assistantTurns === 1) firstAssistantText = text;
      }
    } else if (
      t &&
      t !== 'SYSTEM_MESSAGE' &&
      t !== 'EPHEMERAL_MESSAGE' &&
      t !== 'USER_INPUT' &&
      t !== 'PLANNER_RESPONSE' &&
      t !== 'CHECKPOINT'
    ) {
      // Any executed tool call / generic tool result indicates a real active session
      toolCalls += 1;
    }
  }

  const nonWakeupUsers = Math.max(0, userTurns - wakeupSlashTurns);
  if (assistantTurns === 0 && toolCalls === 0 && nonWakeupUsers === 0) {
    return {
      eligible: true,
      reason: 'empty',
      assistantTurns,
      userTurns,
      toolCalls,
      byteSize: loaded.byteSize,
    };
  }

  const isStandbyReply =
    assistantTurns === 1 &&
    toolCalls === 0 &&
    nonWakeupUsers <= 1 &&
    loaded.byteSize < 16384 &&
    (firstAssistantText.includes(STANDBY_WAKEUP_MARKER) ||
      (firstAssistantText.length <= 360 && /\/rp-start\b/i.test(firstAssistantText)));

  if (isStandbyReply) {
    return {
      eligible: true,
      reason: 'standby_wakeup',
      assistantTurns,
      userTurns,
      toolCalls,
      byteSize: loaded.byteSize,
    };
  }

  return {
    eligible: false,
    reason: 'has_history',
    assistantTurns,
    userTurns,
    toolCalls,
    byteSize: loaded.byteSize,
  };
}

/**
 * Extract `/ooc` (and persistent OOC mode) discussions directly from the active
 * conversation transcript so `/compact` pre-guide & `rp_recall_floors(mode="chat")`
 * never lose OOC agreements even when `/ooc` turns don't call `rp_commit_turn`.
 */
export function extractOocExcerptsFromTranscript(
  transcriptPath?: string,
  conversationId?: string,
  maxItems = 25,
): TranscriptOocExcerpt[] {
  const loaded = readActiveTranscriptRecords(transcriptPath, conversationId, true);
  if (!loaded) return [];

  const results: TranscriptOocExcerpt[] = [];
  let inPersistentOoc = false;

  for (let i = 0; i < loaded.activeSteps.length; i++) {
    const step = loaded.activeSteps[i];
    if (step.type !== 'USER_INPUT' || typeof step.content !== 'string') continue;

    const raw = step.content;
    const clean = sanitizeHostUserMessage(raw);
    const cmd = stripLeadingMentionsForCommand(clean);

    const oocMatch = cmd.match(/^\/ooc(?:\s+([\s\S]*))?$/i);
    const theaterMatch = cmd.match(/^\/theater(?:\s+([\s\S]*))?$/i);
    if (oocMatch) {
      const rest = (oocMatch[1] || '').trim();
      if (/^(on|lock|开启|锁定)$/i.test(rest)) {
        inPersistentOoc = true;
        continue;
      }
      if (/^(off|unlock|关闭|退出)$/i.test(rest)) {
        inPersistentOoc = false;
        continue;
      }
      if (!rest) continue;
    } else if (theaterMatch) {
      inPersistentOoc = false;
      continue;
    }

    const isOocTurn =
      Boolean(oocMatch && (oocMatch[1] || '').trim()) ||
      /\/ooc\s+is a \[Slash Command\]:/i.test(raw) ||
      (inPersistentOoc && !/^\/(compact|sessions|history|rp|rp-open|rp-start)\b/i.test(cmd));

    if (!isOocTurn) continue;

    const userText = oocMatch ? (oocMatch[1] || '').trim() : clean;
    if (!userText) continue;

    const replyParts: string[] = [];
    for (let j = i + 1; j < loaded.activeSteps.length; j++) {
      const next = loaded.activeSteps[j];
      if (next.type === 'USER_INPUT') break;
      if (next.type === 'PLANNER_RESPONSE' && typeof next.content === 'string') {
        const txt = next.content.trim();
        if (txt && !isBareTurnStub(txt)) replyParts.push(txt);
      }
    }

    results.push({
      index: results.length + 1,
      userMessage: userText,
      assistantReply: replyParts.join('\n\n').trim(),
    });
  }

  return results.slice(-Math.max(1, maxItems));
}
