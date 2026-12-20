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

/**
 * Collect all rendered `<mark data-agy-search-hit="1">` elements inside `container`
 * (including open Shadow DOM status panels) in visual top-to-bottom order.
 */
export function collectRenderedSearchHits(container: HTMLElement): {
  elements: HTMLElement[];
  items: ReaderSearchHitInfo[];
} {
  const elements: HTMLElement[] = [];

  const collectInSubtree = (root: ParentNode) => {
    for (const child of Array.from(root.children)) {
      const el = child as HTMLElement;
      if (el.matches?.('mark[data-agy-search-hit="1"]')) {
        elements.push(el);
        continue;
      }
      if (el.classList?.contains('shadow-panel-host') && el.shadowRoot) {
        collectInSubtree(el.shadowRoot);
      }
      if (el.children && el.children.length > 0) {
        collectInSubtree(el);
      }
    }
  };

  collectInSubtree(container);

  const items: ReaderSearchHitInfo[] = elements.map((el, index) => {
    const floorEl = getHostAwareClosest(el, '[data-search-floor-key]');
    const sectionEl = getHostAwareClosest(el, '[data-search-section]');
    const floorKey = floorEl?.getAttribute('data-search-floor-key') || '';
    const floorLabel = floorEl?.getAttribute('data-search-floor-label') || '#?';
    const sectionLabel = sectionEl?.getAttribute('data-search-section') || '正文';
    const snippet = extractLineSnippetForMark(el);
    return {
      index,
      floorKey,
      floorLabel,
      sectionLabel,
      ...snippet,
    };
  });

  return { elements, items };
}
