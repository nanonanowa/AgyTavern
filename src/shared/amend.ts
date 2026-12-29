import type { StoryTurn, StoryTurnRevision } from './types.js';

export interface SpliceAmendResult {
  matched: boolean;
  prefix: string;
  joiner: string;
  mergedProse: string;
  matchedAnchorText?: string;
}

const PUNCT_MAP: Record<string, string> = {
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '「': '"',
  '」': '"',
  '『': '"',
  '』': '"',
  '，': ',',
  '。': '.',
  '！': '!',
  '？': '?',
  '：': ':',
  '；': ';',
  '（': '(',
  '）': ')',
  '—': '-',
  '–': '-',
  '…': '.',
};

function normalizeWithIndexMap(input: string): { text: string; origIndices: number[] } {
  let out = '';
  const origIndices: number[] = [];
  let inSpace = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      if (!inSpace && out.length > 0) {
        out += ' ';
        origIndices.push(i);
        inSpace = true;
      }
      continue;
    }
    inSpace = false;
    const mapped = PUNCT_MAP[ch] ?? ch.toLowerCase();
    out += mapped;
    origIndices.push(i);
  }
  while (out.endsWith(' ')) {
    out = out.slice(0, -1);
    origIndices.pop();
  }
  return { text: out, origIndices };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function locateAnchorBounds(
  originalProse: string,
  anchor: string,
): { start: number; end: number } | null {
  const cleanAnchor = anchor.trim();
  if (!cleanAnchor || !originalProse) return null;

  // 1. Exact match (prefer last occurrence so repeated short phrases anchor closest to cut point)
  const exactIdx = originalProse.lastIndexOf(cleanAnchor);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + cleanAnchor.length };
  }

  // 2. Whitespace-flexible match (handles newline vs space drift inside anchor)
  const wsPattern = cleanAnchor
    .split(/\s+/)
    .filter(Boolean)
    .map(escapeRegExp)
    .join('\\s+');
  if (wsPattern) {
    const re = new RegExp(wsPattern, 'g');
    let lastMatch: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = re.exec(originalProse)) !== null) {
      lastMatch = m;
      if (m[0].length === 0) break;
    }
    if (lastMatch) {
      return { start: lastMatch.index, end: lastMatch.index + lastMatch[0].length };
    }
  }

  // 3. Punctuation / quote / case normalized match mapped back to exact original offsets
  const normProse = normalizeWithIndexMap(originalProse);
  const normAnchor = normalizeWithIndexMap(cleanAnchor);
  if (normAnchor.text.length >= 2) {
    const normIdx = normProse.text.lastIndexOf(normAnchor.text);
    if (normIdx !== -1) {
      const start = normProse.origIndices[normIdx];
      const lastCharPos = normProse.origIndices[normIdx + normAnchor.text.length - 1];
      if (typeof start === 'number' && typeof lastCharPos === 'number') {
        return { start, end: lastCharPos + 1 };
      }
    }
  }

  return null;
}

function stripLeadingDuplicateAnchor(newSuffix: string, anchor?: string): string {
  const trimmed = newSuffix.trimStart();
  const cleanAnchor = (anchor || '').trim();
  if (!trimmed || !cleanAnchor) return trimmed;

  if (trimmed.startsWith(cleanAnchor)) {
    return trimmed.slice(cleanAnchor.length).trimStart();
  }

  // Check normalized prefix match so slight quote/punctuation drift doesn't cause stuttering
  const normAnchor = normalizeWithIndexMap(cleanAnchor).text;
  if (normAnchor.length >= 4) {
    const probe = trimmed.slice(0, Math.min(trimmed.length, cleanAnchor.length + 24));
    const normProbe = normalizeWithIndexMap(probe);
    if (normProbe.text.startsWith(normAnchor)) {
      const endOrig = normProbe.origIndices[normAnchor.length - 1];
      if (typeof endOrig === 'number') {
        return trimmed.slice(endOrig + 1).trimStart();
      }
    }
  }
  return trimmed;
}

/**
 * Stitch a preserved original prefix with newly streamed/amended suffix prose,
 * automatically deduplicating an accidentally repeated anchor phrase.
 */
export function mergeAmendProse(
  prefix: string,
  joiner: string,
  newSuffix: string,
  anchor?: string,
): string {
  const cleanPrefix = String(prefix || '').trimEnd();
  const cleanSuffix = stripLeadingDuplicateAnchor(String(newSuffix || ''), anchor).trimEnd();
  if (!cleanSuffix) return cleanPrefix;
  if (!cleanPrefix) return cleanSuffix;
  return `${cleanPrefix}${joiner}${cleanSuffix}`;
}

/**
 * Locate `anchor` inside `originalProse`, preserve everything up to and including `anchor`,
 * and splice `newSuffix` immediately after it using the original paragraph/line break style.
 */
export function spliceAmendedProse(
  originalProse: string,
  anchor: string,
  newSuffix: string,
): SpliceAmendResult {
  const bounds = locateAnchorBounds(originalProse, anchor);
  if (!bounds) {
    return {
      matched: false,
      prefix: '',
      joiner: '\n\n',
      mergedProse: newSuffix.trim(),
    };
  }

  const prefix = originalProse.slice(0, bounds.end).trimEnd();
  const matchedAnchorText = originalProse.slice(bounds.start, bounds.end);
  const trailing = originalProse.slice(bounds.end);

  let joiner = '\n\n';
  if (/^\r?\n\s*\r?\n/.test(trailing) || trailing.trim().length === 0) {
    joiner = '\n\n';
  } else if (/^\r?\n/.test(trailing)) {
    joiner = '\n';
  } else {
    // Anchor ended mid-paragraph; preserve mid-paragraph flow unless suffix starts with a newline
    joiner = /^\s*\n/.test(newSuffix) ? '\n\n' : '';
  }

  const mergedProse = mergeAmendProse(prefix, joiner, newSuffix, matchedAnchorText);
  return {
    matched: true,
    prefix,
    joiner,
    mergedProse,
    matchedAnchorText,
  };
}

/**
 * Fold non-destructive amend records (`amendsTurnId`) in place onto an ordered timeline.
 * - Replaces the superseded turn at its exact slot while attaching prior revisions (`previousRevisions`).
 * - Supports chained amends (`v1 -> v2 -> v3`) seamlessly.
 * - Never mutates stored records, keeping sibling Fork branches and Revert rollbacks 100% isolated.
 */
export function foldAmendedTurns(turns: StoryTurn[]): StoryTurn[] {
  const result: StoryTurn[] = [];
  const slotById = new Map<string, number>();

  for (const turn of turns) {
    if (turn.amendsTurnId && slotById.has(turn.amendsTurnId)) {
      const slot = slotById.get(turn.amendsTurnId)!;
      const prev = result[slot];
      const priorRevisions: StoryTurnRevision[] = [
        ...(prev.previousRevisions || []),
        {
          id: prev.id,
          timestamp: prev.timestamp,
          game: prev.game,
          comment: prev.comment,
          options: prev.options || [],
          ...(prev.status ? { status: prev.status } : {}),
          ...(prev.tags ? { tags: prev.tags } : {}),
          ...(prev.hud ? { hud: prev.hud } : {}),
          ...(prev.panels ? { panels: prev.panels } : {}),
          ...(prev.amendMode ? { amendMode: prev.amendMode } : {}),
          ...(prev.amendAnchor ? { amendAnchor: prev.amendAnchor } : {}),
          ...(prev.amendInstruction ? { amendInstruction: prev.amendInstruction } : {}),
          revisionNumber: prev.revisionNumber || (prev.previousRevisions?.length || 0) + 1,
        },
      ];
      const folded: StoryTurn = {
        ...turn,
        floor: prev.floor,
        userMessage: turn.userMessage || prev.userMessage,
        revisionNumber: priorRevisions.length + 1,
        previousRevisions: priorRevisions,
        ...(turn.cgCue ? { cgCue: turn.cgCue } : prev.cgCue ? { cgCue: prev.cgCue } : {}),
        ...(turn.cgAssets?.length
          ? { cgAssets: turn.cgAssets }
          : prev.cgAssets?.length
            ? { cgAssets: prev.cgAssets }
            : {}),
      };
      result[slot] = folded;
      slotById.set(turn.id, slot);
    } else {
      const slot = result.length;
      result.push(turn);
      slotById.set(turn.id, slot);
    }
  }
  return result;
}
