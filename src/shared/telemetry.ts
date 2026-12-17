import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CampaignMeta, HookRuntimeState, StoryTurn } from './types.js';

export interface CommittedTurnRef {
  turnId?: string;
  floor?: number;
  stepIndex: number;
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
const LEGACY_FLOOR_RE = /✦\s*第\s*#(\d+)\s*楼已(?:落笔至侧边栏|归档)/;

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
    let totalUserTurns = 0;
    let lastRecordType = '';
    let lastInputTokens = 0;
    let lastCacheReadTokens = 0;
    let lastOutputTokens = 0;
    let model = '';
    let hasResponse = false;
    const committedRefs: CommittedTurnRef[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : 0;
        if (typeof obj.type === 'string') {
          lastRecordType = obj.type;
        }
        if (obj.type === 'USER_INPUT') {
          totalUserTurns += 1;
        } else if (obj.type === 'PLANNER_RESPONSE') {
          const inp = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0;
          const cache = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0;
          const out = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
          if (inp > 0 || cache > 0 || out > 0) {
            hasResponse = true;
            lastInputTokens = inp;
            lastCacheReadTokens = cache;
            lastOutputTokens = out;
            if (typeof obj.model === 'string' && obj.model) {
              model = obj.model;
            }
          }
        } else if (obj.type === 'GENERIC' && typeof obj.content === 'string') {
          const ref = parseCommittedRefFromText(obj.content, stepIdx);
          if (ref) committedRefs.push(ref);
        }
      } catch {
        // skip malformed or partially flushed line
      }
    }

    if (!hasResponse && totalUserTurns === 0 && committedRefs.length === 0) return null;
    const promptTokens = lastInputTokens + lastCacheReadTokens;
    const realContextTokens = promptTokens + lastOutputTokens;
    const cacheHitRatePct =
      promptTokens > 0 ? Math.round((lastCacheReadTokens / promptTokens) * 100) : null;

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
      lastInputTokens,
      lastCacheReadTokens,
      lastOutputTokens,
      cacheHitRatePct,
      totalUserTurns,
      lastRecordType,
      model,
      committedRefs,
    };
  } catch {
    return null;
  }
}

function transcriptMatchesCampaignArc(transcriptFile: string, campaign: CampaignMeta): boolean {
  try {
    // Only inspect the first 12KB of transcript.jsonl to find the SessionStart banner
    const fd = fs.openSync(transcriptFile, 'r');
    const buf = Buffer.alloc(12288);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    // Match both current "第 N 段" and legacy "第 N 幕" headers
    const prefix = `[AgyTavern · 当前剧目：${campaign.name} | 第 ${campaign.arcNumber} `;
    return head.includes(prefix);
  } catch {
    return false;
  }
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

  return projected;
}

export interface LatestTurnTranscriptCapture {
  userMessage: string;
  streamedProse: string;
  latestCommittedTurnId?: string;
}

function stripUserRequestTag(raw: string): string {
  const trimmed = String(raw || '').trim();
  const match = trimmed.match(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/i);
  return match ? match[1].trim() : trimmed;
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
      streamedProse: proseParts.join('\n\n').trim(),
      ...(latestCommittedTurnId ? { latestCommittedTurnId } : {}),
    };
  } catch {
    return null;
  }
}
