export interface TextHighlightSegment {
  text: string;
  hit: boolean;
}

export interface ReaderSearchHitInfo {
  index: number;
  floorKey: string;
  floorLabel: string;
  sectionLabel: string;
  prefix: string;
  matchText: string;
  suffix: string;
}

/**
 * Case-insensitively split plain text into matched and unmatched segments.
 */
export function splitTextByQuery(text: string, rawQuery?: string | null): TextHighlightSegment[] {
  const src = String(text ?? '');
  if (!src) return [];
  const q = String(rawQuery ?? '').trim().toLowerCase();
  if (!q) return [{ text: src, hit: false }];

  const lower = src.toLowerCase();
  const out: TextHighlightSegment[] = [];
  let cursor = 0;

  while (cursor < src.length) {
    const idx = lower.indexOf(q, cursor);
    if (idx === -1) {
      out.push({ text: src.slice(cursor), hit: false });
      break;
    }
    if (idx > cursor) {
      out.push({ text: src.slice(cursor, idx), hit: false });
    }
    out.push({ text: src.slice(idx, idx + q.length), hit: true });
    cursor = idx + q.length;
  }

  return out;
}

/**
 * Highlight matching text nodes inside an isolated ShadowRoot (used by ShadowHtmlPanel).
 * Safe because ShadowHtmlPanel rebuilds its Shadow DOM from sanitized HTML without React reconciliation.
 */
export function highlightShadowRootText(shadow: ShadowRoot, rawQuery?: string | null): void {
  const q = String(rawQuery ?? '').trim();
  if (!q) return;
  const inner = shadow.querySelector('.agy-shadow-root-inner');
  if (!inner) return;
  const doc = inner.ownerDocument;

  const walker = doc.createTreeWalker(inner, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let cur: Node | null;
  while ((cur = walker.nextNode()) !== null) {
    const parentTag = cur.parentElement?.tagName.toLowerCase();
    if (parentTag === 'style' || parentTag === 'script') continue;
    if (cur.nodeValue && cur.nodeValue.toLowerCase().includes(q.toLowerCase())) {
      textNodes.push(cur as Text);
    }
  }

  for (const tn of textNodes) {
    const segments = splitTextByQuery(tn.nodeValue || '', q);
    if (!segments.some((s) => s.hit)) continue;
    const frag = doc.createDocumentFragment();
    for (const seg of segments) {
      if (seg.hit) {
        const mark = doc.createElement('mark');
        mark.className = 'rp-search-hit';
        mark.setAttribute('data-agy-search-hit', '1');
        mark.textContent = seg.text;
        frag.appendChild(mark);
      } else if (seg.text) {
        frag.appendChild(doc.createTextNode(seg.text));
      }
    }
    tn.parentNode?.replaceChild(frag, tn);
  }
}

const LINE_BLOCK_SELECTOR =
  'li, tr, p, pre, blockquote, summary, .rp-h, .user-quote, .star-note-row, .turn-panel-summary, .tag, td, th, div';

/**
 * Extract the single logical line (splitting on `<br>` and `\n`) surrounding a specific `<mark>` element,
 * returning `{ prefix, matchText, suffix }` trimmed to a compact preview window.
 */
export function extractLineSnippetForMark(
  markEl: HTMLElement,
  prefixMaxChars = 24,
  suffixMaxChars = 30,
): { prefix: string; matchText: string; suffix: string } {
  const matchText = (markEl.textContent || '').replace(/\s+/g, ' ');
  const block = (markEl.closest(LINE_BLOCK_SELECTOR) as HTMLElement | null) || markEl.parentElement;
  if (!block) {
    return { prefix: '', matchText, suffix: '' };
  }

  // Walk block subtree to split into logical lines at <br> or '\n', tracking exact character span of markEl
  let buf = '';
  let markStart = -1;
  let markEnd = -1;
  const lines: Array<{ text: string; start: number; end: number }> = [];
  let lineStartOffset = 0;

  const flushLine = () => {
    lines.push({
      text: buf,
      start: lineStartOffset,
      end: lineStartOffset + buf.length,
    });
    lineStartOffset += buf.length + 1;
    buf = '';
  };

  const appendChunk = (chunk: string, insideMark: boolean) => {
    const parts = chunk.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) flushLine();
      const part = parts[i];
      if (insideMark && markStart === -1 && part.length > 0) {
        markStart = lineStartOffset + buf.length;
      }
      buf += part;
      if (insideMark && part.length > 0) {
        markEnd = lineStartOffset + buf.length;
      }
    }
  };

  const walk = (node: Node, insideMark: boolean) => {
    const nowInside = insideMark || node === markEl;
    if (node.nodeType === Node.TEXT_NODE) {
      appendChunk(node.nodeValue || '', nowInside);
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (tag === 'style' || tag === 'script') return;
      if (tag === 'br') {
        flushLine();
        return;
      }
      if ((tag === 'td' || tag === 'th') && buf.length > 0 && !buf.endsWith(' ')) {
        appendChunk(' · ', false);
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child, nowInside);
      }
    }
  };

  walk(block, false);
  flushLine();

  const targetLine =
    lines.find((l) => markStart >= l.start && markStart <= l.end && l.text.trim().length > 0) ||
    lines.find((l) => l.text.includes(markEl.textContent || '')) || {
      text: block.textContent || matchText,
      start: 0,
      end: (block.textContent || matchText).length,
    };

  const rawLine = targetLine.text;
  const localStart =
    markStart >= targetLine.start && markStart <= targetLine.end
      ? markStart - targetLine.start
      : Math.max(0, rawLine.toLowerCase().indexOf(matchText.toLowerCase()));
  const localEnd =
    markEnd >= targetLine.start && markEnd <= targetLine.end && markEnd >= markStart
      ? markEnd - targetLine.start
      : localStart + matchText.length;

  const rawBefore = rawLine.slice(0, localStart).replace(/\s+/g, ' ').trimStart();
  const rawAfter = rawLine.slice(localEnd).replace(/\s+/g, ' ').trimEnd();

  const prefix =
    rawBefore.length > prefixMaxChars ? `…${rawBefore.slice(-prefixMaxChars)}` : rawBefore;
  const suffix =
    rawAfter.length > suffixMaxChars ? `${rawAfter.slice(0, suffixMaxChars)}…` : rawAfter;

  return {
    prefix,
    matchText: rawLine.slice(localStart, localEnd).replace(/\s+/g, ' ') || matchText,
    suffix,
  };
}

function getHostAwareClosest(el: HTMLElement, selector: string): HTMLElement | null {
  const direct = el.closest(selector) as HTMLElement | null;
  if (direct) return direct;
  const root = el.getRootNode();
  if (root && 'host' in root && (root as ShadowRoot).host instanceof HTMLElement) {
    return (root as ShadowRoot).host.closest(selector) as HTMLElement | null;
  }
  return null;
}

export function getFloorKeyForHitElement(el: HTMLElement | null | undefined): string {
  if (!el) return '';
  const floorEl = getHostAwareClosest(el, '[data-search-floor-key]');
  return floorEl?.getAttribute('data-search-floor-key') || '';
}

/**
 * Collect all rendered `<mark data-agy-search-hit="1">` elements inside `container`
 * (including open Shadow DOM status panels) in visual top-to-bottom order.
 */
export function collectRenderedSearchHits(
  container: HTMLElement,
  opts?: { maxItems?: number },
): {
  elements: HTMLElement[];
  items: ReaderSearchHitInfo[];
  matchedFloorCount: number;
  truncatedCount: number;
} {
  const elements: HTMLElement[] = [];

  // Native querySelectorAll runs in C++ in exact document pre-order, far faster than JS recursion over every DOM node
  const collectInRoot = (root: ParentNode) => {
    const nodes = root.querySelectorAll('mark[data-agy-search-hit="1"], .shadow-panel-host');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i] as HTMLElement;
      if (el.tagName === 'MARK') {
        elements.push(el);
      } else if (el.shadowRoot) {
        collectInRoot(el.shadowRoot);
      }
    }
  };

  collectInRoot(container);

  const floorKeys = new Set<string>();
  const maxItems = opts?.maxItems ?? 150;
  const items: ReaderSearchHitInfo[] = [];

  for (let index = 0; index < elements.length; index++) {
    const el = elements[index];
    const floorEl = getHostAwareClosest(el, '[data-search-floor-key]');
    const floorKey = floorEl?.getAttribute('data-search-floor-key') || '';
    if (floorKey) floorKeys.add(floorKey);

    if (index < maxItems) {
      const sectionEl = getHostAwareClosest(el, '[data-search-section]');
      const floorLabel = floorEl?.getAttribute('data-search-floor-label') || '#?';
      const sectionLabel = sectionEl?.getAttribute('data-search-section') || '正文';
      const snippet = extractLineSnippetForMark(el);
      items.push({
        index,
        floorKey,
        floorLabel,
        sectionLabel,
        ...snippet,
      });
    }
  }

  return {
    elements,
    items,
    matchedFloorCount: floorKeys.size,
    truncatedCount: Math.max(0, elements.length - items.length),
  };
}

// ---------------------------------------------------------------------------
// Zero-DOM-mutation CSS Custom Highlight API search engine
// ---------------------------------------------------------------------------

export interface IndexedTextRun {
  node: Text;
  start: number;
  end: number;
}

export interface IndexedSearchSegment {
  floorKey: string;
  floorLabel: string;
  sectionLabel: string;
  text: string;
  lower: string;
  runs: IndexedTextRun[];
}

export interface ReaderSearchIndex {
  segments: IndexedSearchSegment[];
}

export interface IndexedSearchMatch {
  segment: IndexedSearchSegment;
  start: number;
  end: number;
}

const HL_PASSIVE_NAME = 'agy-search-hit';
const HL_ACTIVE_NAME = 'agy-search-active';

const SKIP_INDEX_TAGS = new Set(['STYLE', 'SCRIPT', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'OPTION']);
const BLOCK_BREAK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'TR',
  'TD',
  'TH',
  'PRE',
  'BLOCKQUOTE',
  'SUMMARY',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'DT',
  'DD',
  'FIGCAPTION',
]);

function shouldSkipElementForSearch(el: Element): boolean {
  if (SKIP_INDEX_TAGS.has(el.tagName)) return true;
  const cl = el.classList;
  if (
    cl.contains('floor-actions') ||
    cl.contains('amend-bar') ||
    cl.contains('options-wrap') ||
    cl.contains('rev-history-banner') ||
    cl.contains('floor-cg-strip') ||
    cl.contains('sticky-reader-dock') ||
    cl.contains('floor-rail')
  ) {
    return true;
  }
  return el.getAttribute('data-search-ignore') === '1';
}

/**
 * Build a cached, block-segmented text index over all floor cards (including open Shadow DOM
 * status panels) inside `container`. Runs once (~4 ms for 350k chars) and stays valid as long
 * as floor DOM content hasn't changed — zero DOM mutations during search.
 */
export function buildReaderSearchIndex(container: HTMLElement): ReaderSearchIndex {
  const segments: IndexedSearchSegment[] = [];
  const floorEls = container.querySelectorAll<HTMLElement>('[data-search-floor-key]');

  for (let fi = 0; fi < floorEls.length; fi++) {
    const floorEl = floorEls[fi];
    const floorKey = floorEl.getAttribute('data-search-floor-key') || '';
    const floorLabel = floorEl.getAttribute('data-search-floor-label') || '#?';

    let curText = '';
    let curRuns: IndexedTextRun[] = [];
    let curSection = '正文';

    const flush = () => {
      if (curRuns.length > 0 && curText.trim().length > 0) {
        segments.push({
          floorKey,
          floorLabel,
          sectionLabel: curSection,
          text: curText,
          lower: curText.toLowerCase(),
          runs: curRuns,
        });
      }
      curText = '';
      curRuns = [];
    };

    const walk = (node: Node, section: string) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.nodeValue || '';
        if (!raw) return;
        if (section !== curSection) {
          flush();
          curSection = section;
        }
        const start = curText.length;
        curText += raw;
        curRuns.push({ node: node as Text, start, end: curText.length });
        return;
      }

      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        if (shouldSkipElementForSearch(el)) return;
        if (el.tagName === 'BR') {
          flush();
          return;
        }
        const nextSection = el.getAttribute('data-search-section') || section;
        const isBreak =
          BLOCK_BREAK_TAGS.has(el.tagName) ||
          el.classList.contains('tag') ||
          nextSection !== section;

        if (isBreak) flush();

        if (el.classList.contains('shadow-panel-host') && (el as HTMLElement).shadowRoot) {
          walk((el as HTMLElement).shadowRoot!, nextSection);
        } else {
          for (let c = el.firstChild; c; c = c.nextSibling) {
            walk(c, nextSection);
          }
        }

        if (isBreak) flush();
        return;
      }

      // ShadowRoot / DocumentFragment
      for (let c = node.firstChild; c; c = c.nextSibling) {
        walk(c, section);
      }
    };

    walk(floorEl, '正文');
    flush();
  }

  return { segments };
}

/**
 * Search a cached `ReaderSearchIndex` in pure JS (~1 ms for 350k chars) and slice compact
 * preview snippets for the first `maxSnippetItems` hits with zero DOM traversal.
 */
export function findIndexedMatches(
  index: ReaderSearchIndex,
  rawQuery: string,
  maxSnippetItems = 150,
): {
  matches: IndexedSearchMatch[];
  items: ReaderSearchHitInfo[];
  matchedFloorCount: number;
  truncatedCount: number;
} {
  const q = rawQuery.trim();
  if (!q) {
    return { matches: [], items: [], matchedFloorCount: 0, truncatedCount: 0 };
  }
  const ql = q.toLowerCase();
  const qLen = ql.length;
  const matches: IndexedSearchMatch[] = [];
  const items: ReaderSearchHitInfo[] = [];
  const floorKeys = new Set<string>();

  for (let si = 0; si < index.segments.length; si++) {
    const seg = index.segments[si];
    let pos = seg.lower.indexOf(ql);
    if (pos === -1) continue;

    if (seg.floorKey) floorKeys.add(seg.floorKey);

    while (pos !== -1) {
      const end = pos + qLen;
      const hitIndex = matches.length;
      matches.push({ segment: seg, start: pos, end });

      if (hitIndex < maxSnippetItems) {
        // Bound snippet to the single logical line if segment contains '\n' (e.g. <pre>)
        const lineBreakBefore = seg.text.lastIndexOf('\n', pos - 1);
        const lineStart = lineBreakBefore === -1 ? 0 : lineBreakBefore + 1;
        const lineBreakAfter = seg.text.indexOf('\n', end);
        const lineEnd = lineBreakAfter === -1 ? seg.text.length : lineBreakAfter;

        const rawBefore = seg.text.slice(lineStart, pos).replace(/\s+/g, ' ').trimStart();
        const rawAfter = seg.text.slice(end, lineEnd).replace(/\s+/g, ' ').trimEnd();
        const prefix = rawBefore.length > 24 ? `…${rawBefore.slice(-24)}` : rawBefore;
        const suffix = rawAfter.length > 30 ? `${rawAfter.slice(0, 30)}…` : rawAfter;

        items.push({
          index: hitIndex,
          floorKey: seg.floorKey,
          floorLabel: seg.floorLabel,
          sectionLabel: seg.sectionLabel,
          prefix,
          matchText: seg.text.slice(pos, end).replace(/\s+/g, ' '),
          suffix,
        });
      }

      pos = seg.lower.indexOf(ql, end);
    }
  }

  return {
    matches,
    items,
    matchedFloorCount: floorKeys.size,
    truncatedCount: Math.max(0, matches.length - items.length),
  };
}

/**
 * Resolve an indexed match back to a live DOM `Range` (supporting matches that span across
 * inline `<span>` / `<strong>` / `<em>` tags and open `ShadowRoot` text nodes).
 */
export function createRangeForIndexedMatch(match: IndexedSearchMatch): Range | null {
  const { runs } = match.segment;
  if (runs.length === 0) return null;

  let startRun: IndexedTextRun | null = null;
  let endRun: IndexedTextRun | null = null;

  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (!startRun && match.start < r.end) {
      startRun = r;
    }
    if (match.end <= r.end) {
      endRun = r;
      break;
    }
  }

  if (!startRun || !endRun) return null;
  if (!startRun.node.isConnected || !endRun.node.isConnected) return null;

  const startOffset = Math.max(0, Math.min(startRun.node.length, match.start - startRun.start));
  const endOffset = Math.max(0, Math.min(endRun.node.length, match.end - endRun.start));

  try {
    const range = document.createRange();
    range.setStart(startRun.node, startOffset);
    range.setEnd(endRun.node, endOffset);
    return range;
  } catch {
    return null;
  }
}

export function supportsCssHighlights(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof (globalThis as { Highlight?: unknown }).Highlight === 'function'
  );
}

export function clearCssSearchHighlights(): void {
  if (!supportsCssHighlights()) return;
  const reg = (CSS as unknown as { highlights: Map<string, unknown> }).highlights;
  reg.delete(HL_PASSIVE_NAME);
  reg.delete(HL_ACTIVE_NAME);
}

export interface CssHighlightWindow {
  start: number;
  end: number;
}

/**
 * Paint all matched ranges via CSS Custom Highlight API (paint-only, zero DOM mutation & zero
 * layout reflow). For very broad queries (> `maxPassiveRanges`), paints a window centered on
 * `activeIdx` and always paints the exact `activeIdx` range in `agy-search-active`.
 */
export function applyCssSearchHighlights(
  matches: IndexedSearchMatch[],
  activeIdx: number,
  maxPassiveRanges = 2500,
): { activeRange: Range | null; window: CssHighlightWindow } {
  if (matches.length === 0) {
    clearCssSearchHighlights();
    return { activeRange: null, window: { start: 0, end: 0 } };
  }

  const clampedIdx = Math.max(0, Math.min(matches.length - 1, activeIdx));
  const half = Math.floor(maxPassiveRanges / 2);
  let start = 0;
  let end = matches.length;
  if (matches.length > maxPassiveRanges) {
    start = Math.max(0, Math.min(matches.length - maxPassiveRanges, clampedIdx - half));
    end = Math.min(matches.length, start + maxPassiveRanges);
  }

  const activeRange = createRangeForIndexedMatch(matches[clampedIdx]);

  if (supportsCssHighlights()) {
    const HighlightCtor = (
      globalThis as unknown as {
        Highlight: new (...ranges: AbstractRange[]) => { priority: number };
      }
    ).Highlight;
    const reg = (CSS as unknown as { highlights: Map<string, unknown> }).highlights;

    const passiveRanges: Range[] = [];
    for (let i = start; i < end; i++) {
      const r = i === clampedIdx ? activeRange : createRangeForIndexedMatch(matches[i]);
      if (r) passiveRanges.push(r);
    }

    if (passiveRanges.length > 0) {
      const passiveHl = new HighlightCtor(...passiveRanges);
      passiveHl.priority = 1;
      reg.set(HL_PASSIVE_NAME, passiveHl);
    } else {
      reg.delete(HL_PASSIVE_NAME);
    }

    if (activeRange) {
      const activeHl = new HighlightCtor(activeRange);
      activeHl.priority = 2;
      reg.set(HL_ACTIVE_NAME, activeHl);
    } else {
      reg.delete(HL_ACTIVE_NAME);
    }
  }

  return { activeRange, window: { start, end } };
}

/**
 * Fast-path active-hit update when stepping `↑ / ↓`: only updates `agy-search-active` (0.05 ms)
 * unless `activeIdx` moved outside the current passive highlight window.
 */
export function updateActiveCssSearchHighlight(
  matches: IndexedSearchMatch[],
  activeIdx: number,
  currentWindow: CssHighlightWindow,
  maxPassiveRanges = 2500,
): { activeRange: Range | null; window: CssHighlightWindow } {
  if (matches.length === 0) {
    clearCssSearchHighlights();
    return { activeRange: null, window: { start: 0, end: 0 } };
  }
  const clampedIdx = Math.max(0, Math.min(matches.length - 1, activeIdx));
  if (
    matches.length > maxPassiveRanges &&
    (clampedIdx < currentWindow.start || clampedIdx >= currentWindow.end)
  ) {
    return applyCssSearchHighlights(matches, clampedIdx, maxPassiveRanges);
  }

  const activeRange = createRangeForIndexedMatch(matches[clampedIdx]);
  if (supportsCssHighlights()) {
    const HighlightCtor = (
      globalThis as unknown as {
        Highlight: new (...ranges: AbstractRange[]) => { priority: number };
      }
    ).Highlight;
    const reg = (CSS as unknown as { highlights: Map<string, unknown> }).highlights;
    if (activeRange) {
      const activeHl = new HighlightCtor(activeRange);
      activeHl.priority = 2;
      reg.set(HL_ACTIVE_NAME, activeHl);
    } else {
      reg.delete(HL_ACTIVE_NAME);
    }
  }
  return { activeRange, window: currentWindow };
}

/**
 * Open any closed ancestor `<details>` (crossing open ShadowRoot host boundaries) and smoothly
 * scroll `container` so `range` sits comfortably below `stickyDockEl`.
 */
export function scrollRangeIntoReaderView(
  range: Range,
  container: HTMLElement,
  stickyDockEl: HTMLElement | null,
): void {
  let cur: Node | null = range.startContainer;
  while (cur && cur !== container) {
    if (cur instanceof HTMLDetailsElement && !cur.open) {
      cur.open = true;
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if ('host' in cur && (cur as ShadowRoot).host) {
      cur = (cur as ShadowRoot).host;
    } else {
      break;
    }
  }

  if (!supportsCssHighlights()) {
    try {
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {
      // ignore selection failures inside shadow roots
    }
  }

  window.requestAnimationFrame(() => {
    const cRect = container.getBoundingClientRect();
    const dockBottom = stickyDockEl
      ? Math.max(cRect.top, stickyDockEl.getBoundingClientRect().bottom)
      : cRect.top + 88;
    const visibleTop = Math.min(cRect.height * 0.55, Math.max(0, dockBottom - cRect.top));
    const visibleHeight = Math.max(120, cRect.height - visibleTop);
    const mRect = range.getBoundingClientRect();
    if (mRect.width === 0 && mRect.height === 0 && mRect.top === 0) return;
    const desiredTop =
      container.scrollTop + (mRect.top - cRect.top) - visibleTop - visibleHeight * 0.32;
    container.scrollTo({
      top: Math.max(0, Math.round(desiredTop)),
      behavior: 'smooth',
    });
  });
}
