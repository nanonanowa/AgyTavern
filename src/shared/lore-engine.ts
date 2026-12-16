import type {
  CharacterCardData,
  LorebookEntry,
  StoryTurn,
  WorldbookData,
} from './types.js';

export interface AnnotatedLoreEntry {
  key: string;
  source: string;
  entry: LorebookEntry;
}

export interface TriggeredLoreMatch {
  key: string;
  source: string;
  entry: LorebookEntry;
  matchedKeys: string[];
  recursionDepth: number;
}

export interface LoreKeywordMatchOptions {
  useRegex?: boolean;
  caseSensitive?: boolean;
  matchWholeWords?: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesLiteralKeyword(
  haystack: string,
  kw: string,
  caseSensitive: boolean,
  matchWholeWords: boolean,
): boolean {
  if (!matchWholeWords) {
    if (caseSensitive) {
      return haystack.includes(kw);
    }
    return haystack.toLowerCase().includes(kw.toLowerCase());
  }

  const startsWithAsciiWord = /^[A-Za-z0-9_]/.test(kw);
  const endsWithAsciiWord = /[A-Za-z0-9_]$/.test(kw);
  const pattern =
    (startsWithAsciiWord ? '(?<![A-Za-z0-9_])' : '') +
    escapeRegExp(kw) +
    (endsWithAsciiWord ? '(?![A-Za-z0-9_])' : '');
  const flags = caseSensitive ? '' : 'i';
  return new RegExp(pattern, flags).test(haystack);
}

/**
 * Collect all enabled lore entries from an embedded character card lorebook and
 * external worldbooks, deduplicated by normalized content and sorted by `order`
 * ascending, with provenance `source` attached.
 */
export function collectAllLoreEntriesAnnotated(
  card: CharacterCardData | null,
  worldbooks: WorldbookData[],
): AnnotatedLoreEntry[] {
  const out: AnnotatedLoreEntry[] = [];
  const seenContent = new Set<string>();
  const normalizeContent = (s: string) => s.replace(/\r\n/g, '\n').trim();

  if (card?.embeddedLorebook) {
    for (const entry of card.embeddedLorebook) {
      const norm = normalizeContent(entry.content);
      if (entry.enabled && norm && !seenContent.has(norm)) {
        seenContent.add(norm);
        out.push({
          key: `card:${card.id}:${entry.uid}`,
          source: '角色卡内嵌',
          entry,
        });
      }
    }
  }

  for (const wb of worldbooks) {
    const source = wb.name || wb.id;
    for (const entry of wb.entries) {
      const norm = normalizeContent(entry.content);
      if (entry.enabled && norm && !seenContent.has(norm)) {
        seenContent.add(norm);
        out.push({
          key: `wb:${wb.id}:${entry.uid}`,
          source,
          entry,
        });
      }
    }
  }

  out.sort((a, b) => a.entry.order - b.entry.order);
  return out;
}

/**
 * Match a single lorebook keyword against `haystack`.
 * Supports regex mode (`useRegex` or `/pattern/flags`) with safe fallback to
 * literal matching on invalid regex, plus `caseSensitive` and ASCII-word-aware
 * `matchWholeWords` (so CJK substrings continue to work cleanly).
 */
export function matchesLoreKeyword(
  haystack: string,
  keyword: string,
  opts: LoreKeywordMatchOptions = {},
): boolean {
  const kw = keyword.trim();
  if (!kw || !haystack) return false;

  const caseSensitive = Boolean(opts.caseSensitive);
  const matchWholeWords = Boolean(opts.matchWholeWords);
  const isSlashRegex = kw.startsWith('/') && kw.lastIndexOf('/') > 1;

  if (opts.useRegex || isSlashRegex) {
    try {
      let pattern = kw;
      let flags = caseSensitive ? '' : 'i';
      if (isSlashRegex) {
        const lastSlash = kw.lastIndexOf('/');
        pattern = kw.slice(1, lastSlash);
        const explicitFlags = kw.slice(lastSlash + 1);
        flags = explicitFlags || (caseSensitive ? '' : 'i');
      }
      if (!pattern) return false;
      return new RegExp(pattern, flags).test(haystack);
    } catch {
      return matchesLiteralKeyword(haystack, kw, caseSensitive, matchWholeWords);
    }
  }

  return matchesLiteralKeyword(haystack, kw, caseSensitive, matchWholeWords);
}

/**
 * Evaluate SillyTavern 4-way secondary keyword selective logic:
 * - `and_any` (default): at least one secondary key matches
 * - `and_all`: every secondary key matches
 * - `not_any`: no secondary key matches
 * - `not_all`: not all secondary keys match (at least one does not match)
 */
export function evaluateSelectiveLogic(entry: LorebookEntry, haystack: string): boolean {
  if (!entry.selective) return true;
  const secondaryKeys = entry.secondaryKeys.map((k) => k.trim()).filter(Boolean);
  if (secondaryKeys.length === 0) return true;

  const matchOpts: LoreKeywordMatchOptions = {
    useRegex: entry.useRegex,
    caseSensitive: entry.caseSensitive,
    matchWholeWords: entry.matchWholeWords,
  };
  const testKey = (k: string) => matchesLoreKeyword(haystack, k, matchOpts);

  switch (entry.selectiveLogic ?? 'and_any') {
    case 'and_all':
      return secondaryKeys.every(testKey);
    case 'not_any':
      return !secondaryKeys.some(testKey);
    case 'not_all':
      return !secondaryKeys.every(testKey);
    case 'and_any':
    default:
      return secondaryKeys.some(testKey);
  }
}

function buildScanCorpus(
  lastUserInput: string,
  recentTurns: StoryTurn[],
  depth: number,
): string {
  if (depth <= 0) return lastUserInput;
  return [
    lastUserInput,
    ...recentTurns.slice(-depth).map((t) => `${t.userMessage}\n${t.game}`),
  ].join('\n');
}

function resolveEntryScanDepth(entry: LorebookEntry, defaultScanDepth: number): number {
  if (
    typeof entry.scanDepth === 'number' &&
    Number.isFinite(entry.scanDepth) &&
    entry.scanDepth >= 0
  ) {
    return Math.floor(entry.scanDepth);
  }
  return defaultScanDepth;
}

function findMatchedPrimaryKeys(entry: LorebookEntry, corpus: string): string[] {
  const matchOpts: LoreKeywordMatchOptions = {
    useRegex: entry.useRegex,
    caseSensitive: entry.caseSensitive,
    matchWholeWords: entry.matchWholeWords,
  };
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const rawKey of entry.keys) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    if (matchesLoreKeyword(corpus, key, matchOpts)) {
      seen.add(key);
      matched.push(key);
    }
  }
  return matched;
}

/**
 * Advanced SillyTavern-compatible worldbook scanner supporting per-entry
 * `scanDepth`, 4-way `selectiveLogic`, `caseSensitive`, `matchWholeWords`,
 * and bounded multi-pass recursion (`preventRecursion` / `excludeRecursion`).
 *
 * During recursion passes (`1..maxRecursion`), both primary keys and secondary
 * `selectiveLogic` are evaluated directly against the `recursionCorpus` built
 * from the content of non-`preventRecursion` entries triggered in the previous pass.
 */
export function scanTriggeredLoreAdvanced(params: {
  allEntries: AnnotatedLoreEntry[];
  lastUserInput: string;
  recentTurns: StoryTurn[];
  alreadyInjectedKeys: Set<string>;
  defaultScanDepth?: number;
  maxRecursion?: number;
}): TriggeredLoreMatch[] {
  const { allEntries, lastUserInput, recentTurns, alreadyInjectedKeys } = params;
  const defaultScanDepth = Math.max(0, Math.floor(params.defaultScanDepth ?? 3));
  const maxRecursion = Math.max(0, Math.floor(params.maxRecursion ?? 2));

  const corpusCache = new Map<number, string>();
  const getCorpus = (depth: number): string => {
    let cached = corpusCache.get(depth);
    if (cached === undefined) {
      cached = buildScanCorpus(lastUserInput, recentTurns, depth);
      corpusCache.set(depth, cached);
    }
    return cached;
  };

  const triggeredKeySet = new Set<string>();
  const allMatches: TriggeredLoreMatch[] = [];

  // Pass 0: scan against user input + per-entry / default turn history depth
  const pass0Matches: TriggeredLoreMatch[] = [];
  for (const item of allEntries) {
    const { entry } = item;
    if (!entry.enabled || entry.constant) continue;
    if (alreadyInjectedKeys.has(item.key)) continue;
    if (entry.keys.length === 0) continue;

    const depth = resolveEntryScanDepth(entry, defaultScanDepth);
    const corpus = getCorpus(depth);
    if (!corpus.trim()) continue;

    const matchedKeys = findMatchedPrimaryKeys(entry, corpus);
    if (matchedKeys.length === 0) continue;
    if (!evaluateSelectiveLogic(entry, corpus)) continue;

    const match: TriggeredLoreMatch = {
      key: item.key,
      source: item.source,
      entry,
      matchedKeys,
      recursionDepth: 0,
    };
    triggeredKeySet.add(item.key);
    pass0Matches.push(match);
    allMatches.push(match);
  }

  // Recursion passes 1..maxRecursion: scan against previous pass's entry contents
  let prevPassMatches = pass0Matches;
  for (let recDepth = 1; recDepth <= maxRecursion; recDepth += 1) {
    const recursionCorpus = prevPassMatches
      .filter((m) => !m.entry.preventRecursion)
      .map((m) => m.entry.content)
      .filter((c) => c.trim().length > 0)
      .join('\n\n');

    if (!recursionCorpus.trim()) break;

    const currentPassMatches: TriggeredLoreMatch[] = [];
    for (const item of allEntries) {
      const { entry } = item;
      if (!entry.enabled || entry.constant) continue;
      if (entry.excludeRecursion) continue;
      if (alreadyInjectedKeys.has(item.key) || triggeredKeySet.has(item.key)) continue;
      if (entry.keys.length === 0) continue;

      const matchedKeys = findMatchedPrimaryKeys(entry, recursionCorpus);
      if (matchedKeys.length === 0) continue;
      if (!evaluateSelectiveLogic(entry, recursionCorpus)) continue;

      const match: TriggeredLoreMatch = {
        key: item.key,
        source: item.source,
        entry,
        matchedKeys,
        recursionDepth: recDepth,
      };
      triggeredKeySet.add(item.key);
      currentPassMatches.push(match);
      allMatches.push(match);
    }

    if (currentPassMatches.length === 0) break;
    prevPassMatches = currentPassMatches;
  }

  // Sort by entry.order ascending, preserving pass order (and original entry order) on ties
  allMatches.sort(
    (a, b) => a.entry.order - b.entry.order || a.recursionDepth - b.recursionDepth,
  );
  return allMatches;
}
