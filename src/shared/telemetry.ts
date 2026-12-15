import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LiveTranscriptTelemetry {
  realContextTokens: number;
  promptTokens: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastOutputTokens: number;
  cacheHitRatePct: number | null;
  totalUserTurns: number;
  model: string;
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

/**
 * Read real server-reported token usage & prefix-cache hit stats from the
 * active Antigravity conversation's transcript.jsonl (covers theater turns,
 * OOC discussions, dynamic worldbooks, tool calls, and system messages).
 */
export function readTranscriptTelemetry(
  transcriptPath?: string,
  conversationId?: string,
): LiveTranscriptTelemetry | null {
  const fp = resolveTranscriptPath(transcriptPath, conversationId);
  if (!fp) return null;

  try {
    const raw = fs.readFileSync(fp, 'utf8');
    const lines = raw.split('\n');
    let totalUserTurns = 0;
    let lastInputTokens = 0;
    let lastCacheReadTokens = 0;
    let lastOutputTokens = 0;
    let model = '';
    let hasResponse = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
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
        }
      } catch {
        // skip malformed or partially flushed line
      }
    }

    if (!hasResponse && totalUserTurns === 0) return null;
    const promptTokens = lastInputTokens + lastCacheReadTokens;
    const realContextTokens = promptTokens + lastOutputTokens;
    const cacheHitRatePct =
      promptTokens > 0 ? Math.round((lastCacheReadTokens / promptTokens) * 100) : null;

    return {
      realContextTokens,
      promptTokens,
      lastInputTokens,
      lastCacheReadTokens,
      lastOutputTokens,
      cacheHitRatePct,
      totalUserTurns,
      model,
    };
  } catch {
    return null;
  }
}
