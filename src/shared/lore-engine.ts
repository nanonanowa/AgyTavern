import type {
  CharacterCardData,
  LorebookEntry,
  StoryTurn,
  WorldbookData,
} from './types.js';
import {
  MAX_MCP_TOOL_CHARS,
  MAX_SAFE_MCP_RECALL_CHARS,
  tokenizeForRecall,
} from './recall.js';

const LORE_CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

/**
 * CJK-aware conservative token estimator (~0.72 tokens/CJK char, ~0.30 tokens/ASCII char).
 */
export function estimateLoreTextTokens(text: string): number {
  const s = String(text || '');
  if (!s) return 0;
  const cjkMatches = s.match(LORE_CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, s.length - cjkCount);
  return Math.ceil(cjkCount * 0.72 + otherCount * 0.3);
}

export interface LoreSearchOptions {
  mode?: 'search' | 'toc' | 'entry';
  query?: string;
  entryKey?: string;
  /** Batch entry keys/uids/titles to read in a single call */
  entryKeys?: string[];
  limit?: number;
  offset?: number;
  charOffset?: number;
  summaryOnly?: boolean;
  maxChars?: number;
}

export interface LoreSearchResult {
  totalMatched: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  nextCharOffset?: number;
  /** Entries actually returned in this call */
  matchedEntries?: Array<{ key: string; comment: string; source: string }>;
  formattedText: string;
}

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

function summarizeLoreContent(content: string, maxLen = 46): string {
  const oneLine = String(content || '')
    .replace(/#+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return '';
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function sliceAroundBestQueryWindow(
  content: string,
  queryPhrases: string[],
  queryTokens: string[],
  budgetChars: number,
): { text: string; startOffset: number; endOffset: number; truncated: boolean } {
  if (content.length <= budgetChars) {
    return { text: content, startOffset: 0, endOffset: content.length, truncated: false };
  }
  const lower = content.toLowerCase();
  let bestPos = -1;
  for (const ph of queryPhrases) {
    const idx = lower.indexOf(ph);
    if (idx !== -1) {
      bestPos = idx;
      break;
    }
  }
  if (bestPos === -1) {
    for (const tok of queryTokens) {
      const idx = lower.indexOf(tok);
      if (idx !== -1) {
        bestPos = idx;
        break;
      }
    }
  }
  if (bestPos === -1 || bestPos < Math.floor(budgetChars * 0.6)) {
    const end = Math.max(1, budgetChars - 24);
    return {
      text: content.slice(0, end) + '\n…[后续截断]',
      startOffset: 0,
      endOffset: end,
      truncated: true,
    };
  }
  const usable = Math.max(80, budgetChars - 48);
  const start = Math.max(0, bestPos - Math.floor(usable * 0.35));
  const end = Math.min(content.length, start + usable);
  const prefix = start > 0 ? '…[前文省略]\n' : '';
  const suffix = end < content.length ? '\n…[后续截断]' : '';
  return {
    text: `${prefix}${content.slice(start, end)}${suffix}`,
    startOffset: start,
    endOffset: end,
    truncated: true,
  };
}

function resolveEntryByKeyOrTitle(
  allEntries: AnnotatedLoreEntry[],
  rawTarget: string,
): AnnotatedLoreEntry | undefined {
  const target = String(rawTarget || '').trim();
  if (!target) return undefined;
  const qLower = target.toLowerCase();
  return (
    allEntries.find((item) => item.key === target) ||
    allEntries.find((item) => item.entry.uid === target) ||
    allEntries.find((item) => item.entry.comment.trim().toLowerCase() === qLower) ||
    allEntries.find((item) => item.entry.comment.toLowerCase().includes(qLower))
  );
}

/**
 * CJK-aware BM25 hybrid search + TOC browser + batch/intra-entry `charOffset` reader for
 * worldbook & embedded character lore entries (strictly bounded by `maxChars`).
 */
export function searchLoreEntriesHybrid(
  allEntries: AnnotatedLoreEntry[],
  opts: LoreSearchOptions = {},
): LoreSearchResult {
  const query = String(opts.query || '').trim();
  const entryKey = String(opts.entryKey || '').trim();
  const requestedKeys = Array.from(
    new Set(
      [
        ...(Array.isArray(opts.entryKeys) ? opts.entryKeys : []),
        ...(entryKey ? [entryKey] : []),
      ]
        .map((k) => String(k || '').trim())
        .filter(Boolean),
    ),
  );
  const mode = opts.mode || (requestedKeys.length > 0 ? 'entry' : 'search');
  const limit = Math.max(1, Math.min(30, Math.floor(opts.limit ?? (mode === 'toc' ? 20 : 8))));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const charOffset = Math.max(0, Math.floor(opts.charOffset ?? 0));
  const summaryOnly = Boolean(opts.summaryOnly);
  const maxChars = Math.max(
    240,
    Math.min(MAX_MCP_TOOL_CHARS, Math.floor(opts.maxChars ?? MAX_SAFE_MCP_RECALL_CHARS)),
  );

  // Mode 1: Direct single- or batch-entry reader with intra-entry charOffset continuation
  if (mode === 'entry') {
    const targetsList = requestedKeys.length > 0 ? requestedKeys : query ? [query] : [];
    if (targetsList.length <= 1) {
      const lookup = targetsList[0] || '';
      const target = resolveEntryByKeyOrTitle(allEntries, lookup);

      if (!target) {
        return {
          totalMatched: 0,
          offset: 0,
          hasMore: false,
          formattedText: `未找到指定世界书词条「${lookup}」。可先调 \`rp_search_lore({ mode: "toc" })\` 或用单个关键词调 \`rp_search_lore({ query: "..." })\` 查阅。`,
        };
      }

      const header = `### ${target.entry.comment || target.entry.uid} [\`${target.key}\` | 来源：${target.source} | keys: ${target.entry.keys.join(', ') || '常驻'}]\n`;
      const body = target.entry.content || '';
      const totalLen = body.length;
      const clampedOffset = Math.min(charOffset, totalLen);
      const footerReserve = 120;
      const sliceBudget = Math.max(120, maxChars - header.length - footerReserve);
      const sliceEnd = Math.min(totalLen, clampedOffset + sliceBudget);
      const sliceText = body.slice(clampedOffset, sliceEnd);
      const hasMoreChars = sliceEnd < totalLen;

      let out = `${header}${clampedOffset > 0 ? `…[自第 ${clampedOffset} 字续读]\n` : ''}${sliceText}`;
      if (hasMoreChars) {
        const footer = `\n\n[分段续读] 已展示 ${clampedOffset}–${sliceEnd}/${totalLen} 字；传 \`mode: "entry", entryKey: "${target.key}", charOffset: ${sliceEnd}\` 续读后半段。`;
        if (out.length + footer.length <= maxChars) {
          out += footer;
        }
      }

      return {
        totalMatched: 1,
        offset: 0,
        hasMore: hasMoreChars,
        ...(hasMoreChars ? { nextCharOffset: sliceEnd } : {}),
        matchedEntries: [
          {
            key: target.key,
            comment: target.entry.comment || target.entry.uid,
            source: target.source,
          },
        ],
        formattedText: out,
      };
    }

    // Batch entryKeys reader (deduplicated)
    const resolved: AnnotatedLoreEntry[] = [];
    const seenResolved = new Set<string>();
    const missing: string[] = [];
    for (const reqKey of targetsList) {
      const hit = resolveEntryByKeyOrTitle(allEntries, reqKey);
      if (!hit) {
        missing.push(reqKey);
        continue;
      }
      if (!seenResolved.has(hit.key)) {
        seenResolved.add(hit.key);
        resolved.push(hit);
      }
    }

    if (resolved.length === 0) {
      return {
        totalMatched: 0,
        offset: 0,
        hasMore: false,
        formattedText: `未找到指定的世界书词条：${missing.join('、')}。可调 \`rp_search_lore({ mode: "toc" })\` 浏览完整目录。`,
      };
    }

    const footerReserve = 150;
    const effectiveBudget = Math.max(240, maxChars - footerReserve);
    const sep = '\n\n---\n\n';
    const blocks: string[] = [];
    const shownEntries: Array<{ key: string; comment: string; source: string }> = [];
    const truncatedHints: string[] = [];
    const overflowKeys: string[] = [];
    let used = 0;

    const softPerEntry = Math.max(
      360,
      Math.floor((effectiveBudget - sep.length * (resolved.length - 1)) / resolved.length),
    );

    for (let i = 0; i < resolved.length; i++) {
      const item = resolved[i];
      const header = `### ${item.entry.comment || item.entry.uid} [\`${item.key}\` | 来源：${item.source} | keys: ${item.entry.keys.join(', ') || '常驻'}]\n`;
      const body = item.entry.content || '';
      const sepCost = blocks.length > 0 ? sep.length : 0;
      const remainTotal = effectiveBudget - used - sepCost;
      if (remainTotal < header.length + 120 && blocks.length > 0) {
        overflowKeys.push(item.key);
        continue;
      }

      const fullBlock = `${header}${body}`;
      const remainingEntries = resolved.length - i;
      const fairLimit =
        remainingEntries === 1
          ? remainTotal
          : Math.min(remainTotal, Math.max(softPerEntry, Math.floor(remainTotal / remainingEntries)));

      if (fullBlock.length <= fairLimit) {
        blocks.push(fullBlock);
        used += sepCost + fullBlock.length;
        shownEntries.push({
          key: item.key,
          comment: item.entry.comment || item.entry.uid,
          source: item.source,
        });
      } else {
        const bodyBudget = Math.max(80, fairLimit - header.length - 20);
        const end = Math.min(body.length, bodyBudget);
        const snippet = `${header}${body.slice(0, end)}\n…[本条已截断至 ${end}/${body.length} 字]`;
        blocks.push(snippet);
        used += sepCost + snippet.length;
        shownEntries.push({
          key: item.key,
          comment: item.entry.comment || item.entry.uid,
          source: item.source,
        });
        truncatedHints.push(`\`${item.key}\` 从 charOffset=${end} 续读`);
      }
    }

    let out = blocks.join(sep);
    const notes: string[] = [];
    if (missing.length > 0) {
      notes.push(`未找到：${missing.join('、')}`);
    }
    if (truncatedHints.length > 0) {
      notes.push(`续读全文：${truncatedHints.slice(0, 3).join('；')}`);
    }
    if (overflowKeys.length > 0) {
      notes.push(`预算已满，其余词条请单独查：${overflowKeys.map((k) => `\`${k}\``).join('、')}`);
    }
    if (notes.length > 0) {
      const footer = `\n\n[批量读取提示] ${notes.join(' | ')}`;
      if (out.length + footer.length <= maxChars) {
        out += footer;
      }
    }

    return {
      totalMatched: resolved.length,
      offset: 0,
      hasMore: truncatedHints.length > 0 || overflowKeys.length > 0,
      matchedEntries: shownEntries,
      formattedText: out,
    };
  }

  // Mode 2: TOC browser (optional query filter)
  if (mode === 'toc') {
    const qLower = query.toLowerCase();
    const pool = qLower
      ? allEntries.filter((item) =>
          `${item.key}\n${item.source}\n${item.entry.comment}\n${item.entry.keys.join(' ')}\n${item.entry.content}`
            .toLowerCase()
            .includes(qLower),
        )
      : allEntries;

    if (pool.length === 0) {
      return {
        totalMatched: 0,
        offset,
        hasMore: false,
        formattedText: query ? `世界书目录中未找到包含「${query}」的词条。` : '当前剧目暂无启用中的世界书词条。',
      };
    }

    const slice = pool.slice(offset, offset + limit);
    if (slice.length === 0) {
      return {
        totalMatched: pool.length,
        offset,
        hasMore: false,
        formattedText: `世界书目录共 ${pool.length} 条，当前偏移量 offset=${offset} 已超出范围（可传 \`mode: "toc", offset: 0\` 从头浏览）。`,
      };
    }

    const headerPlaceholder = `### 📚 世界书目录（共 ${pool.length} 条，当前第 ${offset + 1}–${offset + slice.length} 条）`;
    const entryLines: string[] = [];
    let used = headerPlaceholder.length;
    let shown = 0;
    const footerReserve = 110;

    for (const item of slice) {
      const kind = item.entry.constant ? '常驻' : '触发';
      const estK = (estimateLoreTextTokens(item.entry.content) / 1000).toFixed(1);
      const keysStr = item.entry.keys.slice(0, 3).join('/');
      const brief = summarizeLoreContent(item.entry.content, 48);
      const line = `- \`${item.key}\` **${item.entry.comment || item.entry.uid}** [${kind} · ${estK}k tok${keysStr ? ` · ${keysStr}` : ''}] — ${brief}`;
      if (used + 1 + line.length + footerReserve > maxChars && shown > 0) break;
      entryLines.push(line);
      used += 1 + line.length;
      shown += 1;
    }

    const lines: string[] = [
      `### 📚 世界书目录（共 ${pool.length} 条，当前第 ${offset + 1}–${offset + shown} 条）`,
      ...entryLines,
    ];

    const hasMore = offset + shown < pool.length;
    const nextOffset = hasMore ? offset + shown : undefined;
    if (hasMore) {
      lines.push(
        `\n[分页提示] 还有 ${pool.length - (offset + shown)} 条；传 \`mode: "toc", offset: ${nextOffset}\` 翻页，或传 \`mode: "entry", entryKey: "<key>"\` 读全文。`,
      );
    }

    return {
      totalMatched: pool.length,
      offset,
      hasMore,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      formattedText: lines.join('\n'),
    };
  }

  // Mode 3: CJK-aware BM25 + Title/Key/Exact-Phrase Hybrid Search
  if (!query) {
    return searchLoreEntriesHybrid(allEntries, { ...opts, mode: 'toc' });
  }

  const queryLower = query.toLowerCase();
  const queryTokens = Array.from(new Set(tokenizeForRecall(query)));
  const queryPhrases = Array.from(
    new Set(
      [queryLower, ...queryLower.split(/[\s,，、;；|/]+/).filter(Boolean)].filter(
        (p) => p.length >= 2 || /[\u4e00-\u9fff]/.test(p),
      ),
    ),
  );

  const N = allEntries.length;
  if (N === 0) {
    return {
      totalMatched: 0,
      offset: 0,
      hasMore: false,
      formattedText: `未找到包含「${query}」的世界书词条。`,
    };
  }

  const docTfMaps: Array<Map<string, number>> = new Array(N);
  const docLengths: number[] = new Array(N);
  const df = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < N; i++) {
    const e = allEntries[i].entry;
    const text = `${e.comment}\n${e.keys.join(' ')}\n${e.secondaryKeys.join(' ')}\n${e.content}`;
    const toks = tokenizeForRecall(text);
    docLengths[i] = toks.length;
    totalLen += toks.length;
    const tf = new Map<string, number>();
    for (const tok of toks) tf.set(tok, (tf.get(tok) ?? 0) + 1);
    docTfMaps[i] = tf;
    for (const tok of tf.keys()) df.set(tok, (df.get(tok) ?? 0) + 1);
  }

  const avgdl = Math.max(1, totalLen / N);
  const scored: Array<{ item: AnnotatedLoreEntry; score: number }> = [];

  for (let i = 0; i < N; i++) {
    const item = allEntries[i];
    const e = item.entry;
    const tf = docTfMaps[i];
    const norm = 1 - 0.75 + 0.75 * (docLengths[i] / avgdl);
    let score = 0;

    for (const qt of queryTokens) {
      const f = tf.get(qt) ?? 0;
      if (f <= 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((f * 2.5) / (f + 1.5 * norm));
    }

    const titleLower = (e.comment || '').toLowerCase();
    const keysLower = e.keys.join(' ').toLowerCase();
    const contentLower = (e.content || '').toLowerCase();

    for (const ph of queryPhrases) {
      if (titleLower.includes(ph)) score += 6.0;
      if (keysLower.includes(ph)) score += 5.0;
      if (contentLower.includes(ph)) score += 3.5;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.entry.order - b.item.entry.order);
  if (scored.length === 0) {
    const qChars = Array.from(new Set(queryLower.replace(/\s+/g, '').split('').filter((ch) => ch.trim())));
    const fuzzy = allEntries
      .map((item) => {
        const hay = `${item.entry.comment} ${item.entry.keys.join(' ')}`.toLowerCase();
        let hits = 0;
        for (const ch of qChars) {
          if (hay.includes(ch)) hits += 1;
        }
        return { item, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.item.entry.order - b.item.entry.order)
      .slice(0, 6)
      .map((x) => x.item);
    const suggestions = fuzzy.length > 0 ? fuzzy : allEntries.slice(0, 6);
    const suggLines = suggestions.map((item) => {
      const ks = item.entry.keys.slice(0, 3).join('/');
      return `- \`${item.key}\` **${item.entry.comment || item.entry.uid}**${ks ? `（${ks}）` : ''}`;
    });
    return {
      totalMatched: 0,
      offset,
      hasMore: false,
      formattedText: [
        `未精确命中包含「${query}」的世界书词条（当前世界书共 ${allEntries.length} 条）。`,
        suggLines.length > 0 ? `可能相近或可供浏览的目录项：\n${suggLines.join('\n')}` : '',
        `建议：可拆成单个核心专名再搜，或调用 \`rp_search_lore({ mode: "toc" })\` 浏览完整目录，或直接传 \`entryKeys\` 精读。`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  const page = scored.slice(offset, offset + limit);
  const blocks: string[] = [];
  const shownEntries: Array<{ key: string; comment: string; source: string }> = [];
  let used = 0;
  const sep = summaryOnly ? '\n' : '\n\n---\n\n';
  const footerReserve = 120;
  const effectiveBudget = Math.max(120, maxChars - footerReserve);
  let nextCharOffset: number | undefined;
  let singleTruncatedKey: string | undefined;

  for (const { item, score } of page) {
    const e = item.entry;
    let formatted: string;
    if (summaryOnly) {
      const estK = (estimateLoreTextTokens(e.content) / 1000).toFixed(1);
      formatted = `- \`${item.key}\` **${e.comment || e.uid}** (score=${score.toFixed(1)}, ${estK}k tok, keys: ${e.keys.slice(0, 4).join('/') || '常驻'}): ${summarizeLoreContent(e.content, 100)}`;
    } else {
      const header = `### ${e.comment || e.uid} [\`${item.key}\` | keys: ${e.keys.join(', ') || '常驻'}]\n`;
      if (blocks.length === 0 && charOffset > 0) {
        const clamped = Math.min(charOffset, e.content.length);
        const remainBudget = Math.max(80, effectiveBudget - header.length - 30);
        const end = Math.min(e.content.length, clamped + remainBudget);
        formatted = `${header}…[自第 ${clamped} 字续读]\n${e.content.slice(clamped, end)}${end < e.content.length ? '\n…[后续截断]' : ''}`;
        if (end < e.content.length) {
          nextCharOffset = end;
          singleTruncatedKey = item.key;
        }
      } else {
        formatted = `${header}${e.content}`;
      }
    }

    const sepCost = blocks.length > 0 ? sep.length : 0;
    if (used + sepCost + formatted.length <= effectiveBudget) {
      blocks.push(formatted);
      used += sepCost + formatted.length;
      shownEntries.push({
        key: item.key,
        comment: e.comment || e.uid,
        source: item.source,
      });
    } else if (blocks.length === 0) {
      const header = `### ${e.comment || e.uid} [\`${item.key}\` | keys: ${e.keys.join(', ') || '常驻'}]\n`;
      const bodyBudget = Math.max(80, effectiveBudget - header.length);
      const windowed = sliceAroundBestQueryWindow(e.content, queryPhrases, queryTokens, bodyBudget);
      blocks.push(`${header}${windowed.text}`);
      used = blocks[0].length;
      shownEntries.push({
        key: item.key,
        comment: e.comment || e.uid,
        source: item.source,
      });
      if (windowed.truncated && windowed.endOffset < e.content.length) {
        nextCharOffset = windowed.endOffset;
        singleTruncatedKey = item.key;
      }
      break;
    } else {
      break;
    }
  }

  const shownCount = blocks.length;
  const hasMoreEntries = offset + shownCount < scored.length;
  const nextOffset = hasMoreEntries ? offset + shownCount : undefined;
  let text = blocks.join(sep);

  const hints: string[] = [];
  if (singleTruncatedKey && nextCharOffset !== undefined) {
    hints.push(`传 \`mode: "entry", entryKey: "${singleTruncatedKey}", charOffset: ${nextCharOffset}\` 续读本条完整内容`);
  }
  if (hasMoreEntries) {
    hints.push(`共 ${scored.length} 条命中，传 \`offset: ${nextOffset}\` 查看下一页或 \`summaryOnly: true\` 看概览`);
  }
  if (hints.length > 0) {
    const footer = `\n\n[检索提示] ${hints.join('；')}。`;
    if (text.length + footer.length <= maxChars) {
      text += footer;
    }
  }

  return {
    totalMatched: scored.length,
    offset,
    hasMore: hasMoreEntries || nextCharOffset !== undefined,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
    matchedEntries: shownEntries,
    formattedText: text,
  };
}
