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
  .agy-shadow-root-inner > :first-child { margin-top: 0; }
  .agy-shadow-root-inner > :last-child { margin-bottom: 0; }
`;

/**
 * Mount sanitized rich HTML inside a Shadow DOM host element so embedded `<style>` tags
 * style the status bar cleanly without leaking into the parent document.
 */
export function mountShadowHtmlPanel(host: HTMLElement, rawHtml: string): void {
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
