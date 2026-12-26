import React, { useEffect, useRef } from 'react';
import { looksLikeRichHtml, mountShadowHtmlPanel } from './html-panel';
import { splitTextByQuery } from './reader-search';

function renderHighlightedString(
  text: string,
  query: string | undefined,
  keyPrefix: string,
): React.ReactNode {
  if (!text) return text;
  const q = query?.trim();
  if (!q) return text;
  const segs = splitTextByQuery(text, q);
  if (segs.length === 1 && !segs[0].hit) return text;
  return segs.map((seg, idx) =>
    seg.hit ? (
      <mark key={`${keyPrefix}-h${idx}`} className="rp-search-hit" data-agy-search-hit="1">
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={`${keyPrefix}-t${idx}`}>{seg.text}</React.Fragment>
    ),
  );
}

export const HighlightText: React.FC<{
  text: string;
  query?: string;
}> = React.memo(({ text, query }) => <>{renderHighlightedString(text, query, 'ht')}</>);

function renderInline(
  text: string,
  keyPrefix: string,
  depth = 0,
  highlightQuery?: string,
): React.ReactNode[] {
  // Tokenize: images, links, inline code, bold+italic, bold, italic, strikethrough, Chinese dialogue quotes
  const re =
    /(!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|`[^`\n]+`|\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\n]+?\*|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)/g;
  const out: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      out.push(
        renderHighlightedString(text.slice(lastIdx, match.index), highlightQuery, `${keyPrefix}-p${partIdx++}`),
      );
    }
    const token = match[0];
    const k = `${keyPrefix}-${partIdx++}`;

    if (token.startsWith('![')) {
      const m = token.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      if (m && /^(?:https?:\/\/|data:image\/)/i.test(m[2])) {
        out.push(
          <img
            key={k}
            className="rp-img"
            src={m[2]}
            alt={m[1]}
            loading="lazy"
          />,
        );
      } else {
        out.push(renderHighlightedString(token, highlightQuery, k));
      }
    } else if (token.startsWith('[')) {
      const m = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (m && /^https?:\/\//i.test(m[2])) {
        out.push(
          <a
            key={k}
            className="rp-link"
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderHighlightedString(m[1], highlightQuery, k)}
          </a>,
        );
      } else {
        out.push(renderHighlightedString(token, highlightQuery, k));
      }
    } else if (token.startsWith('`') && token.endsWith('`')) {
      out.push(
        <code key={k} className="rp-code">
          {renderHighlightedString(token.slice(1, -1), highlightQuery, k)}
        </code>,
      );
    } else if (token.startsWith('***') && token.endsWith('***')) {
      out.push(
        <strong key={k} className="rp-bold">
          <em className="rp-em">{renderHighlightedString(token.slice(3, -3), highlightQuery, k)}</em>
        </strong>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(
        <strong key={k} className="rp-bold">
          {depth < 3
            ? renderInline(token.slice(2, -2), k, depth + 1, highlightQuery)
            : renderHighlightedString(token.slice(2, -2), highlightQuery, k)}
        </strong>,
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push(
        <del key={k} className="rp-del">
          {renderHighlightedString(token.slice(2, -2), highlightQuery, k)}
        </del>,
      );
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      out.push(
        <em key={k} className="rp-em">
          {depth < 3
            ? renderInline(token.slice(1, -1), k, depth + 1, highlightQuery)
            : renderHighlightedString(token.slice(1, -1), highlightQuery, k)}
        </em>,
      );
    } else if (
      (token.startsWith('“') && token.endsWith('”')) ||
      (token.startsWith('「') && token.endsWith('」')) ||
      (token.startsWith('『') && token.endsWith('』'))
    ) {
      const openQ = token.slice(0, 1);
      const inner = token.slice(1, -1);
      const closeQ = token.slice(-1);
      out.push(
        <span key={k} className="rp-dialogue">
          {openQ}
          {depth < 3
            ? renderInline(inner, k, depth + 1, highlightQuery)
            : renderHighlightedString(inner, highlightQuery, k)}
          {closeQ}
        </span>,
      );
    } else {
      out.push(renderHighlightedString(token, highlightQuery, k));
    }
    lastIdx = re.lastIndex;
  }

  if (lastIdx < text.length) {
    out.push(renderHighlightedString(text.slice(lastIdx), highlightQuery, `${keyPrefix}-end`));
  }
  return out;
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

const ORDERED_ITEM_RE = /^(\d+)\.\s+(.*)$/;

/**
 * Zero-dependency, CSP-safe React Markdown renderer tuned for Chinese/English RP prose
 * (supports GFM tables, links, images, quotes with nested emphasis, code blocks, lists).
 */
export const RpMarkdown: React.FC<{
  text: string;
  className?: string;
  style?: React.CSSProperties;
  highlightQuery?: string;
}> = React.memo(({ text, className, style, highlightQuery }) => {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const lines = normalized.split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let bIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block ```
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const cbKey = `b${bIdx++}`;
      blocks.push(
        <pre key={cbKey} className="rp-codeblock">
          {renderHighlightedString(codeLines.join('\n'), highlightQuery, cbKey)}
        </pre>,
      );
      continue;
    }

    // GFM Markdown Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim().length > 0) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const tblKey = `tbl${bIdx++}`;
      blocks.push(
        <div key={tblKey} className="rp-table-wrap">
          <table className="rp-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi}>{renderInline(h, `${tblKey}-h${hi}`, 0, highlightQuery)}</th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri}>
                    {headers.map((_, ci) => (
                      <td key={ci}>{renderInline(row[ci] || '', `${tblKey}-r${ri}-c${ci}`, 0, highlightQuery)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    // Horizontal divider --- / *** / ___
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push(
        <div key={`b${bIdx++}`} className="rp-hr" aria-hidden="true">
          <span>✦</span>
        </div>,
      );
      i += 1;
      continue;
    }

    // Heading # / ## / ### / ####
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      blocks.push(
        <div key={`b${bIdx++}`} className={`rp-h rp-h${level}`}>
          {renderInline(hMatch[2], `h${bIdx}`, 0, highlightQuery)}
        </div>,
      );
      i += 1;
      continue;
    }

    // Blockquote > ...
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`b${bIdx++}`} className="rp-quote">
          {quoteLines.map((ql, qi) => (
            <React.Fragment key={qi}>
              {qi > 0 && <br />}
              {renderInline(ql, `q${bIdx}-${qi}`, 0, highlightQuery)}
            </React.Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list - / * / •
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`b${bIdx++}`} className="rp-list">
          {items.map((it, ii) => (
            <li key={ii}>{renderInline(it, `ul${bIdx}-${ii}`, 0, highlightQuery)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list (CommonMark §5.2: preserve original `start` & item `value`)
    if (ORDERED_ITEM_RE.test(trimmed)) {
      const items: Array<{ num: number; text: string }> = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(ORDERED_ITEM_RE);
        if (!m) break;
        items.push({ num: Number(m[1]), text: m[2] });
        i += 1;
      }
      const startNum = items[0]?.num ?? 1;
      blocks.push(
        <ol key={`b${bIdx++}`} className="rp-list" start={startNum !== 1 ? startNum : undefined}>
          {items.map((it, ii) => (
            <li key={ii} value={it.num}>
              {renderInline(it.text, `ol${bIdx}-${ii}`, 0, highlightQuery)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (CommonMark §5.2: only an ordered list starting at `1.` may interrupt a paragraph)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const ct = cur.trim();
      if (
        !ct ||
        ct.startsWith('```') ||
        ct.startsWith('>') ||
        /^(?:[-*_]\s*){3,}$/.test(ct) ||
        /^#{1,4}\s+/.test(ct) ||
        /^[-*•]\s+/.test(ct) ||
        /^1\.\s+/.test(ct) ||
        (ct.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    blocks.push(
      <p key={`b${bIdx++}`} className="rp-p">
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `p${bIdx}-${pi}`, 0, highlightQuery)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return (
    <div className={className} style={style}>
      {blocks}
    </div>
  );
});

/**
 * Isolated Shadow DOM container for rich HTML + `<style>` status bars inside RP panels.
 */
export const ShadowHtmlPanel: React.FC<{
  html: string;
  className?: string;
  highlightQuery?: string;
}> = React.memo(({ html, className, highlightQuery }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (hostRef.current) {
      mountShadowHtmlPanel(hostRef.current, html, highlightQuery);
    }
  }, [html, highlightQuery]);
  return <div ref={hostRef} className={`shadow-panel-host ${className || ''}`.trim()} />;
});

/**
 * Smart panel content renderer: renders rich HTML/CSS status bars inside Shadow DOM
 * when HTML tags are present, otherwise renders with `<RpMarkdown>`.
 */
export const RichPanelContent: React.FC<{
  text: string;
  className?: string;
  style?: React.CSSProperties;
  highlightQuery?: string;
}> = React.memo(({ text, className, style, highlightQuery }) => {
  if (looksLikeRichHtml(text)) {
    return (
      <div className={className} style={style}>
        <ShadowHtmlPanel html={text} highlightQuery={highlightQuery} />
      </div>
    );
  }
  return <RpMarkdown text={text} className={className} style={style} highlightQuery={highlightQuery} />;
});
