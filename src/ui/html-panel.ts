/**
 * Safe Shadow-DOM HTML panel renderer + vanilla DOM Markdown renderer
 * shared by both Sidebar Reader (`main.tsx`) and Inline Turn Bar (`turn-bar.ts`).
 *
 * Allows rich HTML + `<style>` status bars inside RP `panels` while:
 * 1. Isolating card/preset `<style>` rules inside a Shadow DOM boundary so they
 *    never corrupt the surrounding AgyTavern app shell.
 * 2. Stripping `<script>`, `<iframe>`, `<object>`, `<embed>`, `<form>`, inline `on*`
 *    event handlers, and `javascript:` URLs.
 */

import { highlightShadowRootText } from './reader-search';

const RICH_HTML_TAG_RE =
  /<(?:style|div|table|thead|tbody|tr|td|th|section|article|header|footer|nav|aside|span|img|svg|details|summary|figure|figcaption|meter|progress|dl|dt|dd|h[1-6]|p|ul|ol|li|hr|br)\b[^>]*>/i;

export function looksLikeRichHtml(text: string): boolean {
  const s = String(text || '').trim();
  if (!s || !s.includes('<')) return false;
  return RICH_HTML_TAG_RE.test(s);
}

/**
 * Strip executable scripts and dangerous embeds while preserving `<style>`,
 * semantic HTML, inline `style=""`, SVG icons/bars, and `<img>` elements
 * (external image loading is further governed by the MCP App CSP `resourceDomains`).
 */
export function sanitizeRichHtmlForPanel(rawHtml: string): string {
  let html = String(rawHtml || '');
  // Strip dangerous block tags including their inner bodies
  html = html.replace(
    /<(script|iframe|frame|frameset|object|embed|applet|noscript|form|meta|link|base)\b[^>]*>[\s\S]*?<\/\1>/gi,
    '',
  );
  // Strip self-closing or unclosed dangerous tags
  html = html.replace(
    /<\/?(?:script|iframe|frame|frameset|object|embed|applet|form|meta|link|base)\b[^>]*\/?>/gi,
    '',
  );
  // Strip inline event handlers (`onclick="..."`, `onerror='...'`, `onload=...`)
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Neutralize javascript: / vbscript: / data:text/html URLs in href/src/xlink:href/action/formaction
  html = html.replace(
    /(\s(?:href|src|xlink:href|action|formaction)\s*=\s*)(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"']*\2/gi,
    '$1$2#$2',
  );
  html = html.replace(
    /(\s(?:href|src|xlink:href|action|formaction)\s*=\s*)(?:javascript|vbscript):[^\s>]+/gi,
    '$1"#"',
  );
  return html.trim();
}

const SHADOW_PANEL_BASE_CSS = `
  :host {
    display: block;
    color: var(--text-main, #ede6db);
    font-family: var(--font-ui, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif);
    font-size: 13px;
    line-height: 1.55;
    word-break: break-word;
  }
  *, *::before, *::after { box-sizing: border-box; }
  img, svg, video { max-width: 100%; height: auto; }
  img { border-radius: 6px; }
  table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
  th, td {
    border: 1px solid var(--border-main, rgba(217, 168, 108, 0.24));
    padding: 5px 8px;
    text-align: left;
  }
  th { background: var(--accent-soft, rgba(217, 168, 108, 0.14)); color: var(--accent, #d9a86c); }
  a { color: var(--accent, #d9a86c); }
  details {
    border: 1px solid var(--border-main, rgba(217, 168, 108, 0.24));
    border-radius: 6px;
    padding: 4px 8px;
    margin: 4px 0;
  }
  summary { cursor: pointer; font-weight: 600; color: var(--accent, #d9a86c); }
  progress, meter { accent-color: var(--accent, #d9a86c); }
  ::highlight(agy-search-hit) {
    background-color: color-mix(in srgb, var(--accent, #d9a86c) 28%, rgba(255, 213, 79, 0.32));
  }
  ::highlight(agy-search-active) {
    background-color: var(--accent, #d9a86c);
    color: var(--accent-contrast, #1c1610);
  }
  mark.rp-search-hit {
    background: color-mix(in srgb, var(--accent, #d9a86c) 28%, rgba(255, 213, 79, 0.25));
    color: inherit;
    border-radius: 3px;
    padding: 0 2px;
  }
  mark.rp-search-hit.is-active {
    background: var(--accent, #d9a86c);
    color: var(--accent-contrast, #1c1610);
    font-weight: 600;
    box-shadow: 0 0 0 2px var(--accent, #d9a86c);
  }
  .agy-shadow-root-inner > :first-child { margin-top: 0; }
  .agy-shadow-root-inner > :last-child { margin-bottom: 0; }
`;

/**
 * Mount sanitized rich HTML inside a Shadow DOM host element so embedded `<style>` tags
 * style the status bar cleanly without leaking into the parent document.
 */
export function mountShadowHtmlPanel(
  host: HTMLElement,
  rawHtml: string,
  highlightQuery?: string,
): void {
  const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
  const safeHtml = sanitizeRichHtmlForPanel(rawHtml);

  // Use DOMParser to construct sanitized nodes cleanly without touching parent styles
  shadow.replaceChildren();
  const baseStyle = document.createElement('style');
  baseStyle.textContent = SHADOW_PANEL_BASE_CSS;
  shadow.appendChild(baseStyle);

  const inner = document.createElement('div');
  inner.className = 'agy-shadow-root-inner';
  const tpl = document.createElement('template');
  tpl.innerHTML = safeHtml;

  // Defensive second-pass DOM walk to guarantee zero <script> or on* attributes survive parser quirks
  const walk = (node: Node) => {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        const tag = el.tagName.toLowerCase();
        if (
          tag === 'script' ||
          tag === 'iframe' ||
          tag === 'object' ||
          tag === 'embed' ||
          tag === 'form' ||
          tag === 'base' ||
          tag === 'meta' ||
          tag === 'link'
        ) {
          el.remove();
          continue;
        }
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          const val = attr.value.trim();
          if (name.startsWith('on')) {
            el.removeAttribute(attr.name);
          } else if (
            (name === 'href' || name === 'src' || name === 'xlink:href') &&
            /^(?:javascript|vbscript|data\s*:\s*text\/html)/i.test(val)
          ) {
            el.removeAttribute(attr.name);
          }
        }
        if (tag === 'a') {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
        if (tag === 'img') {
          el.setAttribute('loading', 'lazy');
        }
        walk(el);
      }
    }
  };
  walk(tpl.content);
  inner.appendChild(tpl.content);
  shadow.appendChild(inner);
  if (highlightQuery && highlightQuery.trim()) {
    highlightShadowRootText(shadow, highlightQuery);
  }
}

/**
 * Lightweight safe inline Markdown -> DOM nodes helper for non-React surfaces (`turn-bar.ts`).
 */
function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const re =
    /(!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|`[^`\n]+`|\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\n]+?\*|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith('![')) {
      const m = tok.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      if (m && /^(?:https?:\/\/|data:image\/)/i.test(m[2])) {
        const img = document.createElement('img');
        img.src = m[2];
        img.alt = m[1];
        img.loading = 'lazy';
        img.className = 'tb-md-img';
        parent.appendChild(img);
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    } else if (tok.startsWith('[')) {
      const m = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (m && /^https?:\/\//i.test(m[2])) {
        const a = document.createElement('a');
        a.href = m[2];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.className = 'tb-md-link';
        a.textContent = m[1];
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'tb-md-code';
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith('***') && tok.endsWith('***')) {
      const strong = document.createElement('strong');
      const em = document.createElement('em');
      em.textContent = tok.slice(3, -3);
      strong.appendChild(em);
      parent.appendChild(strong);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      appendInlineMarkdown(strong, tok.slice(2, -2));
      parent.appendChild(strong);
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      const del = document.createElement('del');
      del.textContent = tok.slice(2, -2);
      parent.appendChild(del);
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      const em = document.createElement('em');
      em.textContent = tok.slice(1, -1);
      parent.appendChild(em);
    } else if (
      (tok.startsWith('“') && tok.endsWith('”')) ||
      (tok.startsWith('「') && tok.endsWith('」')) ||
      (tok.startsWith('『') && tok.endsWith('』'))
    ) {
      const span = document.createElement('span');
      span.className = 'tb-md-dialogue';
      span.appendChild(document.createTextNode(tok.slice(0, 1)));
      appendInlineMarkdown(span, tok.slice(1, -1));
      span.appendChild(document.createTextNode(tok.slice(-1)));
      parent.appendChild(span);
    } else {
      parent.appendChild(document.createTextNode(tok));
    }
    lastIdx = re.lastIndex;
  }

  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(t);
}

/**
 * Render rich text (Shadow DOM HTML when HTML tags are detected, or clean Markdown DOM)
 * directly into a container element (`turn-bar.ts`).
 */
export function renderRichContentInto(container: HTMLElement, rawText: string): void {
  container.replaceChildren();
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return;

  if (looksLikeRichHtml(normalized)) {
    const shadowHost = document.createElement('div');
    shadowHost.className = 'shadow-panel-host';
    container.appendChild(shadowHost);
    mountShadowHtmlPanel(shadowHost, normalized);
    return;
  }

  const lines = normalized.split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim().length > 0) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const wrap = document.createElement('div');
      wrap.className = 'tb-md-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'tb-md-table';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const h of headers) {
        const th = document.createElement('th');
        appendInlineMarkdown(th, h);
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      tbl.appendChild(thead);
      if (rows.length > 0) {
        const tbody = document.createElement('tbody');
        for (const r of rows) {
          const tr = document.createElement('tr');
          for (let ci = 0; ci < headers.length; ci++) {
            const td = document.createElement('td');
            appendInlineMarkdown(td, r[ci] || '');
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        tbl.appendChild(tbody);
      }
      wrap.appendChild(tbl);
      container.appendChild(wrap);
      continue;
    }

    // Bullet list
    if (/^[-*•]\s+/.test(trimmed)) {
      const ul = document.createElement('ul');
      ul.className = 'tb-md-list';
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].trim().replace(/^[-*•]\s+/, ''));
        ul.appendChild(li);
        i += 1;
      }
      container.appendChild(ul);
      continue;
    }

    // Heading
    const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      const h = document.createElement('div');
      h.className = 'tb-md-heading';
      appendInlineMarkdown(h, hm[2]);
      container.appendChild(h);
      i += 1;
      continue;
    }

    // Plain paragraph
    const p = document.createElement('p');
    p.className = 'tb-md-p';
    let first = true;
    while (i < lines.length) {
      const ct = lines[i].trim();
      if (
        !ct ||
        /^[-*•]\s+/.test(ct) ||
        /^#{1,4}\s+/.test(ct) ||
        (ct.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      if (!first) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, lines[i]);
      first = false;
      i += 1;
    }
    container.appendChild(p);
  }
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseAngleDeg(raw: string): number {
  const s = raw.trim().toLowerCase();
  const num = Number.parseFloat(s);
  if (!Number.isFinite(num)) return 0;
  if (s.endsWith('rad')) return (num * 180) / Math.PI;
  if (s.endsWith('turn')) return num * 360;
  if (s.endsWith('grad')) return num * 0.9;
  return num;
}

function parseAlphaValue(raw?: string): number {
  if (!raw) return 1;
  const s = raw.trim();
  if (!s) return 1;
  const n = Number.parseFloat(s);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, s.endsWith('%') ? n / 100 : n));
}

function linearToSrgbByte(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return clampByte(gamma * 255);
}

/**
 * Parse common CSS color formats (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `hsl()`, `oklch()`)
 * emitted by Antigravity Desktop themes into sRGB + alpha.
 */
export function parseCssColorToRgb(input?: string | null): RgbColor | null {
  if (!input) return null;
  const s = input.trim();
  if (!s) return null;

  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if ([r, g, b, a].some((v) => Number.isNaN(v))) return null;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].some((v) => Number.isNaN(v))) return null;
      return { r, g, b, a };
    }
    return null;
  }

  const fnMatch = s.match(/^([a-z]+)\((.+)\)$/i);
  if (!fnMatch) return null;
  const fn = fnMatch[1].toLowerCase();
  const body = fnMatch[2].trim();

  if (fn === 'rgb' || fn === 'rgba') {
    const [colorPart, slashAlpha] = body.split('/').map((p) => p.trim());
    const parts = colorPart.split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const toChan = (tok: string) => {
      const v = Number.parseFloat(tok);
      if (!Number.isFinite(v)) return NaN;
      return clampByte(tok.endsWith('%') ? (v / 100) * 255 : v);
    };
    const r = toChan(parts[0]);
    const g = toChan(parts[1]);
    const b = toChan(parts[2]);
    const a = parseAlphaValue(slashAlpha ?? parts[3]);
    if ([r, g, b].some((v) => Number.isNaN(v))) return null;
    return { r, g, b, a };
  }

  if (fn === 'hsl' || fn === 'hsla') {
    const [colorPart, slashAlpha] = body.split('/').map((p) => p.trim());
    const parts = colorPart.split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const h = ((parseAngleDeg(parts[0]) % 360) + 360) % 360;
    const sat = Math.max(0, Math.min(1, Number.parseFloat(parts[1]) / 100));
    const lig = Math.max(0, Math.min(1, Number.parseFloat(parts[2]) / 100));
    if (!Number.isFinite(sat) || !Number.isFinite(lig)) return null;
    const c = (1 - Math.abs(2 * lig - 1)) * sat;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = lig - c / 2;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (h < 60) [r1, g1, b1] = [c, x, 0];
    else if (h < 120) [r1, g1, b1] = [x, c, 0];
    else if (h < 180) [r1, g1, b1] = [0, c, x];
    else if (h < 240) [r1, g1, b1] = [0, x, c];
    else if (h < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    return {
      r: clampByte((r1 + m) * 255),
      g: clampByte((g1 + m) * 255),
      b: clampByte((b1 + m) * 255),
      a: parseAlphaValue(slashAlpha ?? parts[3]),
    };
  }

  if (fn === 'oklch') {
    const [colorPart, slashAlpha] = body.split('/').map((p) => p.trim());
    const parts = colorPart.split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const rawL = Number.parseFloat(parts[0]);
    const C = Number.parseFloat(parts[1]);
    if (!Number.isFinite(rawL) || !Number.isFinite(C)) return null;
    const L = Math.max(0, Math.min(1, parts[0].endsWith('%') ? rawL / 100 : rawL));
    const hRad = (parseAngleDeg(parts[2]) * Math.PI) / 180;
    const aOk = C * Math.cos(hRad);
    const bOk = C * Math.sin(hRad);
    const l_ = L + 0.3963377774 * aOk + 0.2158037573 * bOk;
    const m_ = L - 0.1055613458 * aOk - 0.0638541728 * bOk;
    const s_ = L - 0.0894841775 * aOk - 1.291485548 * bOk;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s3 = s_ * s_ * s_;
    const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s3;
    const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s3;
    const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s3;
    return {
      r: linearToSrgbByte(rLin),
      g: linearToSrgbByte(gLin),
      b: linearToSrgbByte(bLin),
      a: parseAlphaValue(slashAlpha ?? parts[3]),
    };
  }

  return null;
}

export function computeRelativeLuminance(rgb: Pick<RgbColor, 'r' | 'g' | 'b'>): number {
  const chan = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(rgb.r) + 0.7152 * chan(rgb.g) + 0.0722 * chan(rgb.b);
}

export function computeContrastRatio(
  a: Pick<RgbColor, 'r' | 'g' | 'b'>,
  b: Pick<RgbColor, 'r' | 'g' | 'b'>,
): number {
  const l1 = computeRelativeLuminance(a);
  const l2 = computeRelativeLuminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function rgbToHex(rgb: Pick<RgbColor, 'r' | 'g' | 'b'>): string {
  const to2 = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${to2(rgb.r)}${to2(rgb.g)}${to2(rgb.b)}`;
}

/**
 * Derive an opaque, high-contrast `--agy-host-accent` and WCAG-readable `--agy-host-accent-contrast`
 * from the host MCP App `styles.variables` token bag.
 */
export function resolveHostAccentTokens(
  variables?: Record<string, string | undefined> | null,
  theme: 'light' | 'dark' = 'dark',
): { accent: string; accentContrast: string } | null {
  if (!variables) return null;
  const bgFallback = theme === 'light' ? { r: 246, g: 242, b: 234 } : { r: 23, g: 21, b: 19 };
  const bg =
    parseCssColorToRgb(variables['--color-background-secondary']) ||
    parseCssColorToRgb(variables['--color-background-primary']) ||
    bgFallback;

  const candidates: Array<{ raw?: string; minContrast: number }> = [
    { raw: variables['--color-ring-primary'], minContrast: 2.3 },
    { raw: variables['--color-text-info'], minContrast: 2.3 },
    { raw: variables['--color-border-info'], minContrast: 2.3 },
    { raw: variables['--color-background-inverse'], minContrast: 3.0 },
  ];

  for (const cand of candidates) {
    const parsed = parseCssColorToRgb(cand.raw);
    if (!parsed || parsed.a < 0.35) continue;
    if (computeContrastRatio(parsed, bg) < cand.minContrast) continue;
    const darkText = { r: 17, g: 17, b: 19 };
    const lightText = { r: 255, g: 255, b: 255 };
    const contrastDark = computeContrastRatio(parsed, darkText);
    const contrastLight = computeContrastRatio(parsed, lightText);
    return {
      accent: rgbToHex(parsed),
      accentContrast: contrastDark >= contrastLight ? '#111113' : '#ffffff',
    };
  }
  return null;
}

const appliedHostVarKeysByDoc = new WeakMap<Document, Set<string>>();

/**
 * Apply Antigravity host theme (`light`/`dark`), CSS variables, derived accent tokens,
 * and optional host font stylesheet while scrubbing stale keys from prior theme presets.
 */
export function syncHostThemeContext(
  doc: Document,
  ctx?: {
    theme?: 'light' | 'dark';
    styles?: {
      variables?: Record<string, string | undefined>;
      css?: { fonts?: string };
    };
  } | null,
): void {
  const root = doc.documentElement;
  if (ctx?.theme === 'light' || ctx?.theme === 'dark') {
    root.setAttribute('data-theme', ctx.theme);
  }

  if (ctx?.styles?.variables) {
    let tracked = appliedHostVarKeysByDoc.get(doc);
    if (!tracked) {
      tracked = new Set<string>();
      appliedHostVarKeysByDoc.set(doc, tracked);
    }
    const incoming = ctx.styles.variables;
    const nextKeys = new Set<string>();
    for (const [k, v] of Object.entries(incoming)) {
      if (typeof v === 'string' && v.trim()) {
        root.style.setProperty(k, v);
        nextKeys.add(k);
      }
    }
    const effectiveTheme = root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const derived = resolveHostAccentTokens(incoming, effectiveTheme);
    if (derived) {
      root.style.setProperty('--agy-host-accent', derived.accent);
      root.style.setProperty('--agy-host-accent-contrast', derived.accentContrast);
      nextKeys.add('--agy-host-accent');
      nextKeys.add('--agy-host-accent-contrast');
    }
    for (const oldKey of tracked) {
      if (!nextKeys.has(oldKey)) {
        root.style.removeProperty(oldKey);
      }
    }
    appliedHostVarKeysByDoc.set(doc, nextKeys);
  }

  const fontCss = ctx?.styles?.css?.fonts;
  if (typeof fontCss === 'string' && fontCss.trim() && !doc.getElementById('__mcp-host-fonts')) {
    const styleEl = doc.createElement('style');
    styleEl.id = '__mcp-host-fonts';
    styleEl.textContent = fontCss;
    doc.head.appendChild(styleEl);
  }

  syncDocumentColorScheme(doc);
}

/**
 * Keep `document.documentElement.style.colorScheme` aligned with the effective theme
 * (`data-agy-theme` overrides host `data-theme`) so native `<select>` popups and scrollbars
 * never fall back to light-mode white-on-white in dark mode on Linux/Windows Chromium.
 */
export function syncDocumentColorScheme(doc: Document): void {
  const root = doc.documentElement;
  const agyTheme = root.getAttribute('data-agy-theme');
  if (agyTheme === 'dark-ink') {
    root.style.colorScheme = 'dark';
  } else if (agyTheme === 'warm-paper' || agyTheme === 'clean-light') {
    root.style.colorScheme = 'light';
  } else {
    root.style.colorScheme = root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }
}

/**
 * Inject or update the 3 layered `<style data-agy-layer="preset|card|global">` tags
 * and `data-agy-theme` attribute on a target Document (works identically in Sidebar & TurnBar).
 */
export function applyLayeredCustomCssToDocument(
  doc: Document,
  resolved?: {
    themePreset?: string;
    safeMode?: boolean;
    presetCss?: string;
    cardCss?: string;
    globalCss?: string;
  } | null,
): void {
  const theme = resolved?.themePreset || 'auto';
  if (theme === 'auto') {
    doc.documentElement.removeAttribute('data-agy-theme');
  } else {
    doc.documentElement.setAttribute('data-agy-theme', theme);
  }
  syncDocumentColorScheme(doc);

  const layers: Array<[string, string]> = [
    ['preset', resolved?.safeMode ? '' : resolved?.presetCss || ''],
    ['card', resolved?.safeMode ? '' : resolved?.cardCss || ''],
    ['global', resolved?.safeMode ? '' : resolved?.globalCss || ''],
  ];

  for (const [key, cssText] of layers) {
    let styleEl = doc.head.querySelector(`style[data-agy-layer="${key}"]`) as HTMLStyleElement | null;
    if (!cssText) {
      if (styleEl) styleEl.remove();
      continue;
    }
    if (!styleEl) {
      styleEl = doc.createElement('style');
      styleEl.setAttribute('data-agy-layer', key);
      doc.head.appendChild(styleEl);
    }
    if (styleEl.textContent !== cssText) {
      styleEl.textContent = cssText;
    }
  }
}
