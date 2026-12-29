import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight same-turn commit registry coordinating `rp_commit_turn` (MCP server)
 * with Antigravity's `PreInvocation` (`invocationNum > 0`) and `Stop` hooks:
 *
 * - `PreInvocation` clears the conversation's marker at the start of each new user turn.
 * - `rp_commit_turn` records the committed turn marker right after appending the floor.
 * - On the immediately following `PreInvocation` (`invocationNum > 0`), seeing an active
 *   same-turn commit lets the hook return `{ terminationBehavior: 'terminate' }`, saving a
 *   full-context LLM round-trip that would otherwise only emit a single `✦`.
 * - `Stop` accepts `TERMINAL_CUSTOM_HOOK`, backfills the streamed prose, and clears the marker.
 */

const RECENT_COMMITS_DIR_NAME = '.recent-turn-commits';
const DEFAULT_RECENT_COMMIT_TTL_MS = 10 * 60 * 1000;

export interface RecentTurnCommitRecord {
  conversationId: string;
  campaignId: string;
  branchId: string;
  turnId: string;
  floor: number;
  arcNumber: number;
  committedAtMs: number;
}

function safeFileKey(raw: string): string {
  return (
    String(raw || '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 120) || 'default'
  );
}

function recentCommitsDir(dataDir: string): string {
  return path.join(dataDir, 'runtime', RECENT_COMMITS_DIR_NAME);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function recordRecentTurnCommit(
  dataDir: string,
  entry: Omit<RecentTurnCommitRecord, 'committedAtMs'> & { committedAtMs?: number },
): void {
  const convId = (entry.conversationId || '').trim();
  if (!convId) return;
  const record: RecentTurnCommitRecord = {
    ...entry,
    conversationId: convId,
    committedAtMs: entry.committedAtMs ?? Date.now(),
  };
  const fp = path.join(recentCommitsDir(dataDir), `${safeFileKey(convId)}.json`);
  try {
    writeJsonAtomic(fp, record);
  } catch {
    // non-fatal marker write
  }
}

export function readRecentTurnCommit(
  dataDir: string,
  conversationId?: string,
  ttlMs = DEFAULT_RECENT_COMMIT_TTL_MS,
): RecentTurnCommitRecord | null {
  const convId = (conversationId || '').trim();
  if (!convId) return null;
  const fp = path.join(recentCommitsDir(dataDir), `${safeFileKey(convId)}.json`);
  try {
    if (!fs.existsSync(fp)) return null;
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as RecentTurnCommitRecord;
    if (!parsed || typeof parsed.committedAtMs !== 'number' || !parsed.turnId) {
      return null;
    }
    if (Date.now() - parsed.committedAtMs > ttlMs) {
      try {
        fs.unlinkSync(fp);
      } catch {
        // ignore race
      }
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearRecentTurnCommit(dataDir: string, conversationId?: string): void {
  const convId = (conversationId || '').trim();
  if (!convId) return;
  const fp = path.join(recentCommitsDir(dataDir), `${safeFileKey(convId)}.json`);
  try {
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch {
    // ignore race
  }
}
