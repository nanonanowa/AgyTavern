import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CampaignMeta,
  CampaignSessionRecord,
  ConversationHookState,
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

export const SESSION_START_MARKER_PREFIX = '[AgyTavern · 当前剧目：';
export const CHECKPOINT_REHYDRATION_MARKER = '[AgyTavern · 原生压缩后自动重注]';
export const STANDBY_WAKEUP_MARKER = '✦ AgyTavern 待命中';

export interface TranscriptHeaderMeta {
  campaignName: string;
  arcNumber: number;
  campaignId?: string;
  branchId?: string;
}

const TRANSCRIPT_HEADER_SCAN_MAX_BYTES = 256 * 1024;

/**
 * Strip Antigravity's outer `<SYSTEM_MESSAGE>` envelope and hook-attribution prefix from a
 * transcript `SYSTEM_MESSAGE.content` string so callers inspect only the genuine hook payload
 * rather than matching quoted banners inside tool outputs, user messages, or subagent notices.
 */
export function unwrapHookSystemMessageContent(raw: string): string {
  let text = String(raw || '').trimStart();
  const envelopeMatch = text.match(
    /^(?:The following is a <SYSTEM_MESSAGE>[\s\S]{0,400}?\r?\n\s*)?<SYSTEM_MESSAGE>\s*\r?\n([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>\s*$|$)/i,
  );
  if (envelopeMatch) {
    text = envelopeMatch[1].trimStart();
  }
  text = text.replace(
    /^The following system message was injected by [^\n]{1,120}hook[^:\n]*:\s*\r?\n?/i,
    '',
  );
  return text.trimStart();
}

export function isSessionStartSystemMessageContent(raw: string): boolean {
  return unwrapHookSystemMessageContent(raw).startsWith(SESSION_START_MARKER_PREFIX);
}

export function parseSessionStartBannerFromSystemMessage(
  rawContent: string,
): TranscriptHeaderMeta | null {
  const payload = unwrapHookSystemMessageContent(rawContent);
  if (!payload.startsWith(SESSION_START_MARKER_PREFIX)) return null;
  const endIdx = payload.indexOf(']');
  const banner = payload.slice(0, endIdx === -1 ? 300 : endIdx + 1);

  const mainMatch = banner.match(
    /^\[AgyTavern\s*·\s*当前剧目：([^|\]]+?)\s*\|\s*第\s*(\d+)\s*[段幕]/,
  );
  if (!mainMatch) return null;
  const campaignName = mainMatch[1].trim();
  const arcNumber = Number(mainMatch[2]);
  const idMatch = banner.match(/\|\s*id:([\p{L}\p{N}_-]+)/u);
  const brMatch = banner.match(/\|\s*分支:([a-zA-Z0-9_-]+)/);

  return {
    campaignName,
    arcNumber,
    ...(idMatch ? { campaignId: idMatch[1] } : {}),
    ...(brMatch ? { branchId: brMatch[1] } : {}),
  };
}

/**
 * Parse the SessionStart / PreInvocation banner strictly from active `SYSTEM_MESSAGE` JSONL
 * records in an Antigravity transcript (`transcript.jsonl` / `transcript_full.jsonl`).
 *
 * Security invariant: NEVER matches raw substring occurrences inside `GENERIC` tool outputs,
 * `USER_INPUT`, `PLANNER_RESPONSE`, or rewound steps — preventing normal coding conversations
 * that inspect RP logs/source files from being mistaken for forks.
 */
export function parseTranscriptHeaderMeta(transcriptFile: string): TranscriptHeaderMeta | null {
  try {
    const stat = fs.statSync(transcriptFile);
    if (!stat.isFile() || stat.size === 0) return null;
    const readLen = Math.min(stat.size, TRANSCRIPT_HEADER_SCAN_MAX_BYTES);
    const fd = fs.openSync(transcriptFile, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    try {
      while (bytesRead < readLen) {
        const n = fs.readSync(fd, buf, bytesRead, readLen - bytesRead, bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
    } finally {
      fs.closeSync(fd);
    }

    let head = buf.subarray(0, bytesRead).toString('utf8');
    if (bytesRead < stat.size) {
      const lastNl = head.lastIndexOf('\n');
      if (lastNl === -1) return null;
      head = head.slice(0, lastNl);
    }

    // Reconstruct active trajectory over the prefix so rewound Turn 0/1 injections are ignored
    const activeSteps: Array<Record<string, unknown>> = [];
    for (const line of head.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        obj = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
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
    }

    for (const step of activeSteps) {
      if (step.type !== 'SYSTEM_MESSAGE' || typeof step.content !== 'string') continue;
      const meta = parseSessionStartBannerFromSystemMessage(step.content);
      if (meta) return meta;
    }
    return null;
  } catch {
    return null;
  }
}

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
  /** Highest step_index on the active trajectory (-1 if empty) */
  highestStepIndex: number;
  /** True when at least one step_index rewind/overwrite occurred in the append-only transcript */
  hadStepRewind: boolean;
  /** True if the raw transcript ever contained a SessionStart static bundle SYSTEM_MESSAGE */
  everHadSessionStart: boolean;
  /** True if the active trajectory currently retains a SessionStart static bundle SYSTEM_MESSAGE */
  hasActiveSessionStart: boolean;
}

/**
 * Detect whether a previously injected SessionStart static bundle was wiped out of the
 * active conversation branch because the user cancelled, edited, or rewound Turn 1.
 */
export function isSessionStartLostAfterRewind(
  tel: LiveTranscriptTelemetry | null,
  convState?: Pick<ConversationHookState, 'sessionInjected' | 'sessionInjectedAtStepIndex'>,
): boolean {
  if (!tel || !convState || convState.sessionInjected === false) return false;
  // Post-checkpoint trajectories recover via needsCheckpointRehydration instead
  if (tel.latestCheckpointStepIndex >= 0) return false;
  if (tel.hasActiveSessionStart) return false;
  if (tel.everHadSessionStart) return true;
  if (
    tel.hadStepRewind &&
    typeof convState.sessionInjectedAtStepIndex === 'number' &&
    tel.highestStepIndex <= convState.sessionInjectedAtStepIndex
  ) {
    return true;
  }
  return false;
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
    const home = os.homedir();
    for (const productDir of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
      const candidate = path.join(
        home,
        '.gemini',
        productDir,
        'brain',
        conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const TURN_ID_RE = /\[id:(turn_[a-zA-Z0-9_-]+)\]/;
const LEGACY_FLOOR_RE = /^✦\s*第\s*#(\d+)\s*楼已(?:落笔至侧边栏|归档|局部修订|修订)/;

function stripHostToolTimestampHeader(text: string): string {
  return String(text || '')
    .replace(/^(?:(?:Created At|Completed At):\s*[^\r\n]+\r?\n)+/i, '')
    .trim();
}

export function parseCommittedRefFromText(
  text: string,
  stepIndex: number,
): CommittedTurnRef | null {
  const body = stripHostToolTimestampHeader(text);
  if (!body) return null;
  const firstLine = body.split(/\r?\n/, 1)[0].trim();
  const floorMatch = firstLine.match(LEGACY_FLOOR_RE);
  if (!floorMatch) return null;
  // Receipt is a short tool return (never a multi-KB `read_file` dump quoting `[id:turn_...]`)
  if (body.length > firstLine.length + 600) return null;
  const idMatch = firstLine.match(TURN_ID_RE);
  return {
    ...(idMatch ? { turnId: idMatch[1] } : {}),
    floor: Number(floorMatch[1]),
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
    let hadStepRewind = false;
    let everHadSessionStart = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (
          obj.type === 'SYSTEM_MESSAGE' &&
          typeof obj.content === 'string' &&
          isSessionStartSystemMessageContent(obj.content)
        ) {
          everHadSessionStart = true;
        }
        if (typeof obj.step_index === 'number') {
          while (
            activeSteps.length > 0 &&
            typeof activeSteps[activeSteps.length - 1].step_index === 'number' &&
            (activeSteps[activeSteps.length - 1].step_index as number) >= obj.step_index
          ) {
            activeSteps.pop();
            hadStepRewind = true;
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
    let highestStepIndex = -1;
    let hasActiveSessionStart = false;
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
      if (stepIdx > highestStepIndex) highestStepIndex = stepIdx;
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
      } else if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
        if (isSessionStartSystemMessageContent(obj.content)) {
          hasActiveSessionStart = true;
        }
        if (obj.content.includes(CHECKPOINT_REHYDRATION_MARKER)) {
          lastRehydrationStepIndex = stepIdx;
        }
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

    if (activeSteps.length === 0) {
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
      highestStepIndex,
      hadStepRewind,
      everHadSessionStart,
      hasActiveSessionStart,
    };
  } catch {
    return null;
  }
}

function matchTranscriptCampaignArc(
  transcriptFile: string,
  campaign: CampaignMeta,
): number | null {
  const meta = parseTranscriptHeaderMeta(transcriptFile);
  if (!meta) return null;
  if (meta.campaignId) {
    return meta.campaignId === campaign.id ? meta.arcNumber : null;
  }
  return meta.campaignName === campaign.name ? meta.arcNumber : null;
}

function transcriptMatchesCampaignArc(transcriptFile: string, campaign: CampaignMeta): boolean {
  return matchTranscriptCampaignArc(transcriptFile, campaign) === campaign.arcNumber;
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
        const matchedArc = matchTranscriptCampaignArc(fp, campaign);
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
  hadTransitionNote?: boolean;
  /** Exact step_index of the latest USER_INPUT in the active transcript */
  latestUserStepIndex?: number;
  /** True if a Stop-hook `[系统自动补录]` system message already ran AFTER the latest USER_INPUT */
  hasAutoCommitRetry?: boolean;
  /** Number of Stop-hook `[系统自动补录]` messages emitted AFTER the latest USER_INPUT */
  autoCommitRetryCount?: number;
  /** Count of tool invocations observed AFTER the latest USER_INPUT */
  toolStepsAfterLatestUser?: number;
  /** True if at least one tool invocation happened AFTER the most recent `[系统自动补录]` in this turn */
  hadToolCallSinceLastAutoRetry?: boolean;
  /** True if an earlier turn (BEFORE the latest USER_INPUT) triggered `[系统自动补录]` */
  hasEarlierAutoCommitRetry?: boolean;
}

/**
 * Inspect the active (Revert-aware) transcript tail to find the latest USER_INPUT's
 * `step_index` and whether any assistant/system step has already run after it.
 */
export function readLatestUserStepInfo(
  transcriptPath?: string,
  conversationId?: string,
): { stepIndex: number; hasStepsAfter: boolean } | null {
  const active = readActiveTranscriptRecords(transcriptPath, conversationId, false);
  if (!active || active.activeSteps.length === 0) return null;
  const records = active.activeSteps;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'USER_INPUT') {
      const stepIndex =
        typeof records[i].step_index === 'number' ? (records[i].step_index as number) : i;
      const hasStepsAfter = records
        .slice(i + 1)
        .some((r) => r.type === 'PLANNER_RESPONSE' || r.type === 'SYSTEM_MESSAGE' || r.type === 'GENERIC');
      return { stepIndex, hasStepsAfter };
    }
  }
  return null;
}

export interface UncommittedTurnInspection {
  /** step_index of the originating uncommitted story USER_INPUT (#A) */
  anchorUserStepIndex: number;
  /** Original sanitized player message from #A */
  originalUserMessage: string;
  /** Accumulated cleaned prose streamed across #A (and any prior partial /continue retries) */
  accumulatedProse: string;
  /** True if #A ended with a transition note like "*(本轮正文已完成，以下提交元数据)*" */
  hadTransitionNote: boolean;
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

const EXPLICIT_THINKING_TAG_RE =
  /<(?:thought|thinking|scratchpad|antThinking)\b[^>]*>[\s\S]*?<\/(?:thought|thinking|scratchpad|antThinking)>/gi;

const LEAKED_COT_MARKERS_RE =
  /(?:\b(?:rp_ext_call|rp_recall_floors|rp_search_lore|rp_commit_turn|rp_cg_studio|dice\.roll|CSPRNG|Taste Anchor)\b|4-step pre-writing check|不用写进正文|Rule\s+\d+\s*[:：]|Let['’]s\s+(?:roll|call|check|design|make sure|also|do\b|immediately|see what|write|go)|^\s*(?:>\s*)*(?:WHOA+|OH MY GOD|OH!!|HOLD EVERYTHING|STOP EVERYTHING|BWAHA+|HOLY COW|WHAT\?!|Wait\s*[:—-]|WAIT A SECOND|DOUBLE CRITICAL))/im;

const COT_CONTINUATION_PARA_RE =
  /^\s*(?:>\s*\[!(?:note|tip|important|warning|caution)\]|(?:>\s*)*(?:Let['’]s\b|Let me\b|Wait\b|WAIT\b|Hold\b|HOLD\b|WHOA|OH\b|WHAT\b|STOP\b|BWAHA|HAHA|HOLY\b|DOUBLE CRITICAL|Rule\s+\d|Look at\b|Combined with\b|Because\b|Initial baseline|Okay,|Alright,|Now\s+let|-\s+Roll\s+\d|\d+(?:-\d+)?[\.\)]\s))/i;

function isLeakedCotParagraph(para: string, alreadyInsideLeak: boolean): boolean {
  const t = para.trim();
  if (!t) return true;
  if (/^>\s*\[!(?:note|tip|important|warning|caution)\]/i.test(t)) {
    return alreadyInsideLeak || LEAKED_COT_MARKERS_RE.test(t);
  }
  if (LEAKED_COT_MARKERS_RE.test(t)) {
    const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (t.match(/[A-Za-z]/g) || []).length;
    if (alreadyInsideLeak || latin >= 20 || /^>\s*\[!/i.test(t) || t.includes('不用写进正文')) {
      return true;
    }
    if (cjk < 400 && /\b(?:rp_ext_call|dice\.roll|CSPRNG|4-step pre-writing check)\b/i.test(t)) {
      return true;
    }
  }
  if (alreadyInsideLeak && COT_CONTINUATION_PARA_RE.test(t)) {
    const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (t.match(/[A-Za-z]/g) || []).length;
    if (latin >= 12 || /^\s*(?:>\s*\[!|\d+(?:-\d+)?[\.\)]\s)/.test(t) || cjk < 260) {
      return true;
    }
  }
  return false;
}

const TRAILING_INLINE_META_LEAK_RE =
  /[ \t]*(?:\[\+\s*commit\b[^\]]*\][^\n]*|(?:Let['’]s|Now\s+let['’]s|I['’]ll|I\s+will|Time\s+to|Calling|Proceeding\s+to)\s+[^\n]*\b(?:rp_commit_turn|rp_ext_call|rp_search_lore|rp_read_reference|rp_recall_floors)\b[^\n]*)$/i;

const TRAILING_PARA_TOOL_LEAK_RE =
  /(?:\[\+\s*commit\b|\b(?:rp_commit_turn|rp_ext_call|rp_search_lore|rp_read_reference|rp_recall_floors)\b)/i;

/**
 * Strip explicit `<thought>`/`<thinking>`/`<scratchpad>` XML tags, leading leaked
 * chain-of-thought callout blocks, and trailing leaked commit/tool meta-directives
 * (e.g. `[+commit now] Let's call rp_commit_turn right now!`) while leaving all
 * genuine narrative prose and story dice blockquotes (`> **🎲 ...`) untouched.
 */
export function stripLeakedCotBlocks(raw: string): string {
  const withoutXml = String(raw || '').replace(EXPLICIT_THINKING_TAG_RE, '').trim();
  if (!withoutXml) return '';
  const parts = withoutXml.split(/\r?\n\s*\r?\n/);

  // Strip inline trailing commit/tool meta-directives BEFORE paragraph-level CoT filtering
  // so a genuine final story paragraph that accidentally ends with `[+commit now] Let's call
  // rp_commit_turn...` keeps its narrative prose intact instead of being dropped wholesale.
  while (parts.length > 0) {
    const cleanedLast = parts[parts.length - 1]
      .replace(TRAILING_INLINE_META_LEAK_RE, '')
      .trimEnd();
    if (cleanedLast) {
      parts[parts.length - 1] = cleanedLast;
      break;
    }
    parts.pop();
  }
  if (parts.length === 0) return '';

  let start = 0;
  while (start < parts.length && isLeakedCotParagraph(parts[start], start > 0)) {
    start += 1;
  }
  let end = parts.length;
  while (
    end > start &&
    TRAILING_PARA_TOOL_LEAK_RE.test(parts[end - 1]) &&
    isLeakedCotParagraph(parts[end - 1], false)
  ) {
    end -= 1;
  }
  if (start >= end) return '';
  return parts.slice(start, end).join('\n\n').trim();
}

/**
 * Returns true when a `PLANNER_RESPONSE` step failed or was blocked by the host
 * (e.g. content safety filter mid-stream block, `status: "ERROR"` / `"INVALID"` / `"FAILED"`,
 * or a non-empty `error` field) and was discarded before the host auto-retried.
 * Deliberately does NOT treat error-free user cancellation (`CANCELED`) as errored
 * so `/continue` can still resume manually interrupted partial prose.
 */
export function isErroredPlannerResponseStep(rec: Record<string, unknown>): boolean {
  const status = typeof rec.status === 'string' ? rec.status.trim().toUpperCase() : '';
  if (status === 'ERROR' || status === 'INVALID' || status === 'FAILED') return true;
  if (typeof rec.error === 'string' && rec.error.trim().length > 0) return true;
  return false;
}

/**
 * Returns true when a `PLANNER_RESPONSE` step called only pre-prose utility tools
 * (e.g. `rp_ext_call(dice.roll)`, `rp_recall_floors`, `rp_search_lore`) without
 * `rp_commit_turn` AND its visible text is purely a meta-planning scratchpad.
 * Legitimate split-prose segments written before a mid-turn roll are preserved.
 */
export function isPreToolScratchpadStep(
  rec: Record<string, unknown>,
  text: string,
): boolean {
  const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
  if (toolCalls.length === 0) return false;
  const toolNames = toolCalls
    .map((tc) => (tc && typeof tc === 'object' ? String((tc as Record<string, unknown>).name || '') : ''))
    .filter(Boolean);
  if (toolNames.length === 0) return false;
  const callsCommit = toolNames.some((n) => /(?:^|_)rp_commit_turn$/i.test(n));
  if (callsCommit) return false;

  const trimmed = text.trim();
  if (!trimmed) return true;
  if (stripLeakedCotBlocks(trimmed) === '') return true;
  if (/^>\s*\[!(?:note|tip|important|warning|caution)\]/i.test(trimmed)) return true;
  if (LEAKED_COT_MARKERS_RE.test(trimmed)) {
    const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (trimmed.match(/[A-Za-z]/g) || []).length;
    if (latin >= 16 || cjk < 400) return true;
  }
  return false;
}

export function stripLegacyStoryWrappers(raw: string): string {
  const unwrapped = String(raw || '')
    .replace(/^\s*<game\b[^>]*>\s*/i, '')
    .replace(/\s*<\/game>\s*$/i, '')
    .replace(/<\/?game\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return stripTrailingToolSwitchAnchor(stripLeakedCotBlocks(unwrapped))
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

const TRAILING_TOOL_SWITCH_ANCHOR_RE =
  /(?:(?:\r?\n)[ \t]*|[ \t]*)✦(?:[ \t]*(?:Relevant tool call follows\.?|[^\n]{0,180}\b(?:rp_commit_turn|rp_ext_call|rp_recall_floors|rp_search_lore|tool\s+call)\b[^\n]*))?[ \t]*$/u;

/**
 * Strip AgyTavern's universal trailing tool-switch anchor (`✦`, emitted right before
 * mid-turn tool calls or final `rp_commit_turn`) so archived reader prose & handoff
 * tails stay clean without coupling core telemetry to any specific extension.
 */
export function stripTrailingToolSwitchAnchor(raw: string): string {
  let out = String(raw || '').trimEnd();
  if (!out) return '';
  while (TRAILING_TOOL_SWITCH_ANCHOR_RE.test(out)) {
    out = out.replace(TRAILING_TOOL_SWITCH_ANCHOR_RE, '').trimEnd();
  }
  return out.trim();
}

const TRAILING_COMMIT_TRANSITION_RE =
  /(?:\r?\n)*[ \t]*[*_~`]*[（(【\[]\s*(?:本轮|以上|当前)?(?:剧情)?正文已?(?:完成|结束|输出完毕|写完|落笔)[，,、：:\s]*(?:以下|接下来|正在|准备|开始|即将)?(?:调用工具)?提交(?:本轮)?元数据[^）)】\]\n]*[）)】\]][*_~`]*\s*$/u;

/**
 * Strip trailing meta-announcements like `*(本轮正文已完成，以下提交元数据)*` that models
 * sometimes emit right before stopping without calling `rp_commit_turn`.
 */
export function stripTrailingCommitTransitionNote(raw: string): {
  cleaned: string;
  hadTransitionNote: boolean;
} {
  const s = String(raw || '');
  if (!TRAILING_COMMIT_TRANSITION_RE.test(s)) {
    return { cleaned: s.trim(), hadTransitionNote: false };
  }
  return {
    cleaned: s.replace(TRAILING_COMMIT_TRANSITION_RE, '').trim(),
    hadTransitionNote: true,
  };
}

function isContinueSlashInput(rawContent: string, cleanCmdInput: string): boolean {
  return (
    /^\/(continue|rp-continue)(?:\s+[\s\S]*)?$/i.test(cleanCmdInput) ||
    /\/(continue|rp-continue)\s+is a \[Slash Command\]:/i.test(rawContent)
  );
}

function isNonStorySlashUtilityInput(rawContent: string, cleanCmdInput: string): boolean {
  if (/^\/(ooc|compact|sessions|history|rp|rp-open|theater)\b/i.test(cleanCmdInput)) {
    return true;
  }
  if (/\/(ooc|compact|sessions)\s+is a \[Slash Command\]:/i.test(rawContent)) {
    return true;
  }
  // Bare `/rp-start` (0-token greeting binding without an attached first story action)
  if (/^\/rp-start$/i.test(cleanCmdInput)) {
    return true;
  }
  return false;
}

/**
 * Extract the latest turn's user input, full untruncated streamed assistant prose,
 * and committed turn ID from Antigravity's transcript_full.jsonl (fallback transcript.jsonl).
 * Supports `opts.fromUserStepIndex` so `/continue` can seamlessly stitch an interrupted
 * turn's original `userMessage` and partial/complete `streamedProse` across multiple turns.
 */
export function extractLatestTurnFromTranscript(
  transcriptPath?: string,
  conversationId?: string,
  opts?: { fromUserStepIndex?: number },
): LatestTurnTranscriptCapture | null {
  const active = readActiveTranscriptRecords(transcriptPath, conversationId, true);
  if (!active || active.activeSteps.length === 0) return null;
  const records = active.activeSteps;

  let anchorUserIdx = -1;
  if (typeof opts?.fromUserStepIndex === 'number' && Number.isFinite(opts.fromUserStepIndex)) {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.type !== 'USER_INPUT') continue;
      const stepIdx = typeof rec.step_index === 'number' ? rec.step_index : i;
      if (stepIdx === opts.fromUserStepIndex) {
        anchorUserIdx = i;
        break;
      }
      if (stepIdx > opts.fromUserStepIndex && anchorUserIdx === -1) {
        const raw = typeof rec.content === 'string' ? rec.content : '';
        const clean = stripUserRequestTag(raw);
        if (!isContinueSlashInput(raw, stripLeadingMentionsForCommand(clean))) {
          anchorUserIdx = i;
          break;
        }
      }
    }
  }

  if (anchorUserIdx === -1) {
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].type === 'USER_INPUT') {
        anchorUserIdx = i;
        break;
      }
    }
  }
  if (anchorUserIdx === -1) return null;

  let latestUserIdx = anchorUserIdx;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'USER_INPUT') {
      latestUserIdx = i;
      break;
    }
  }
  const latestUserStepIndex =
    typeof records[latestUserIdx].step_index === 'number'
      ? (records[latestUserIdx].step_index as number)
      : latestUserIdx;

  let hasEarlierAutoCommitRetry = false;
  for (let i = 0; i < latestUserIdx; i++) {
    const rec = records[i];
    if (
      rec.type === 'SYSTEM_MESSAGE' &&
      typeof rec.content === 'string' &&
      rec.content.includes('[系统自动补录]')
    ) {
      hasEarlierAutoCommitRetry = true;
      break;
    }
  }

  const userMessage =
    typeof records[anchorUserIdx].content === 'string'
      ? stripUserRequestTag(records[anchorUserIdx].content as string)
      : '';

  const proseParts: string[] = [];
  let latestCommittedTurnId: string | undefined;
  let hadTransitionNote = false;
  let hasAutoCommitRetry = false;
  let autoCommitRetryCount = 0;
  let toolStepsAfterLatestUser = 0;
  let hadToolCallSinceLastAutoRetry = false;
  let prevStepWasToolCall = false;

  for (let i = anchorUserIdx + 1; i < records.length; i++) {
    const rec = records[i];
    const stepIdx = typeof rec.step_index === 'number' ? rec.step_index : i;
    const isAfterLatestUser = i > latestUserIdx;

    if (
      isAfterLatestUser &&
      rec.type === 'SYSTEM_MESSAGE' &&
      typeof rec.content === 'string' &&
      rec.content.includes('[系统自动补录]')
    ) {
      hasAutoCommitRetry = true;
      autoCommitRetryCount += 1;
      hadToolCallSinceLastAutoRetry = false;
      prevStepWasToolCall = false;
    } else if (rec.type === 'PLANNER_RESPONSE' && !isErroredPlannerResponseStep(rec)) {
      const toolCalls = Array.isArray(rec.tool_calls)
        ? rec.tool_calls
        : Array.isArray(rec.toolCalls)
          ? rec.toolCalls
          : [];
      if (isAfterLatestUser && toolCalls.length > 0) {
        toolStepsAfterLatestUser += 1;
        if (autoCommitRetryCount > 0) {
          hadToolCallSinceLastAutoRetry = true;
        }
        prevStepWasToolCall = true;
      } else {
        prevStepWasToolCall = false;
      }

      if (typeof rec.content === 'string') {
        const stripped = stripTrailingCommitTransitionNote(rec.content);
        if (stripped.hadTransitionNote) hadTransitionNote = true;
        const cleaned = stripTrailingToolSwitchAnchor(stripped.cleaned);
        if (
          cleaned &&
          !isBareTurnStub(cleaned) &&
          !isPreToolScratchpadStep(rec, cleaned)
        ) {
          proseParts.push(cleaned);
        }
      }
    } else if (rec.type === 'GENERIC' && typeof rec.content === 'string') {
      if (isAfterLatestUser) {
        if (!prevStepWasToolCall) {
          toolStepsAfterLatestUser += 1;
        }
        if (autoCommitRetryCount > 0) {
          hadToolCallSinceLastAutoRetry = true;
        }
      }
      prevStepWasToolCall = false;
      const ref = parseCommittedRefFromText(rec.content, stepIdx);
      if (ref?.turnId) {
        latestCommittedTurnId = ref.turnId;
      }
    } else {
      prevStepWasToolCall = false;
    }
  }

  return {
    userMessage,
    streamedProse: stripLegacyStoryWrappers(proseParts.join('\n\n').trim()),
    latestUserStepIndex,
    ...(latestCommittedTurnId ? { latestCommittedTurnId } : {}),
    ...(hadTransitionNote ? { hadTransitionNote: true } : {}),
    ...(hasAutoCommitRetry ? { hasAutoCommitRetry: true } : {}),
    autoCommitRetryCount,
    toolStepsAfterLatestUser,
    ...(hadToolCallSinceLastAutoRetry ? { hadToolCallSinceLastAutoRetry: true } : {}),
    ...(hasEarlierAutoCommitRetry ? { hasEarlierAutoCommitRetry: true } : {}),
  };
}

/**
 * Inspect `transcript_full.jsonl` (Revert-rewound) to check whether the conversation currently
 * has an interrupted, uncommitted theater turn that `/continue` should resume or backfill.
 */
export function inspectUncommittedTurnForContinue(params: {
  transcriptPath?: string;
  conversationId?: string;
  pendingUserStepIndex?: number;
  lastTurnExpectCommit?: boolean;
  lastTurnWasOoc?: boolean;
}): UncommittedTurnInspection | null {
  const active = readActiveTranscriptRecords(params.transcriptPath, params.conversationId, true);
  if (!active || active.activeSteps.length === 0) return null;
  const records = active.activeSteps;

  interface TurnSeg {
    stepIndex: number;
    rawContent: string;
    userMessage: string;
    cmdInput: string;
    isContinueCmd: boolean;
    isNonStoryUtilityCmd: boolean;
    proseParts: string[];
    hadTransitionNote: boolean;
    committedTurnId?: string;
    hasCheckpoint: boolean;
  }

  const segments: TurnSeg[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const stepIdx = typeof rec.step_index === 'number' ? rec.step_index : i;
    if (rec.type === 'USER_INPUT') {
      const rawContent = typeof rec.content === 'string' ? rec.content : '';
      const userMessage = stripUserRequestTag(rawContent);
      const cmdInput = stripLeadingMentionsForCommand(userMessage);
      segments.push({
        stepIndex: stepIdx,
        rawContent,
        userMessage,
        cmdInput,
        isContinueCmd: isContinueSlashInput(rawContent, cmdInput),
        isNonStoryUtilityCmd: isNonStorySlashUtilityInput(rawContent, cmdInput),
        proseParts: [],
        hadTransitionNote: false,
        hasCheckpoint: false,
      });
      continue;
    }
    const cur = segments[segments.length - 1];
    if (!cur) continue;
    if (rec.type === 'CHECKPOINT') {
      cur.hasCheckpoint = true;
    } else if (
      rec.type === 'PLANNER_RESPONSE' &&
      typeof rec.content === 'string' &&
      !isErroredPlannerResponseStep(rec)
    ) {
      const stripped = stripTrailingCommitTransitionNote(rec.content);
      if (stripped.hadTransitionNote) cur.hadTransitionNote = true;
      const cleaned = stripTrailingToolSwitchAnchor(stripped.cleaned);
      if (
        cleaned &&
        !isBareTurnStub(cleaned) &&
        !isPreToolScratchpadStep(rec, cleaned)
      ) {
        cur.proseParts.push(cleaned);
      }
    } else if (rec.type === 'GENERIC' && typeof rec.content === 'string') {
      const ref = parseCommittedRefFromText(rec.content, stepIdx);
      if (ref?.turnId) {
        cur.committedTurnId = ref.turnId;
      }
    }
  }

  if (segments.length === 0) return null;

  // Walk backward across 0 or more uncommitted `/continue` retry segments to reach the origin turn
  let idx = segments.length - 1;
  while (idx >= 0 && segments[idx].isContinueCmd) {
    if (segments[idx].committedTurnId || segments[idx].hasCheckpoint) {
      return null;
    }
    idx -= 1;
  }
  if (idx < 0) return null;

  const originSeg = segments[idx];
  if (originSeg.committedTurnId || originSeg.hasCheckpoint || originSeg.isNonStoryUtilityCmd) {
    return null;
  }

  // Exclude persistent OOC / single-turn OOC turns unless an explicit pendingUserStepIndex matches
  const hasMatchingAnchor =
    typeof params.pendingUserStepIndex === 'number' &&
    params.pendingUserStepIndex === originSeg.stepIndex;
  if (!hasMatchingAnchor && (params.lastTurnWasOoc === true || params.lastTurnExpectCommit === false)) {
    return null;
  }

  const chain = segments.slice(idx);
  const accumulatedProse = stripLegacyStoryWrappers(
    chain.flatMap((s) => s.proseParts).join('\n\n').trim(),
  );
  if (!originSeg.userMessage.trim() && !accumulatedProse) {
    return null;
  }

  return {
    anchorUserStepIndex: originSeg.stepIndex,
    originalUserMessage: originSeg.userMessage,
    accumulatedProse,
    hadTransitionNote: chain.some((s) => s.hadTransitionNote),
  };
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
        // Ignore single-glyph `✦` acknowledgements produced by `/rp` anchor/reader launch
        if (text === '✦' && wakeupSlashTurns > 0 && assistantTurns === 0) {
          continue;
        }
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
      // Ignore AgyTavern's own `/rp` reader-open & session-anchor tool steps so a fresh `/rp` chat stays bindable
      const rawStep = JSON.stringify(step);
      if (/rp_open_reader|rp_session_anchor|已打开 AgyTavern|AgyTavern 会话锚点/.test(rawStep)) {
        continue;
      }
      // Any other executed tool call / generic tool result indicates a real active session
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
      (firstAssistantText.length <= 360 && /\/rp(?:-start)?\b/i.test(firstAssistantText)));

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
 * conversation transcript for on-demand `rp_recall_floors(mode="chat")` queries,
 * even when `/ooc` turns don't call `rp_commit_turn`.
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
      if (
        next.type === 'PLANNER_RESPONSE' &&
        typeof next.content === 'string' &&
        !isErroredPlannerResponseStep(next)
      ) {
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
