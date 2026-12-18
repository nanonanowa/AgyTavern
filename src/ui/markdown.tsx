import React, { useEffect, useRef } from 'react';
import { looksLikeRichHtml, mountShadowHtmlPanel } from './html-panel';

function renderInline(text: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  // Tokenize: images, links, inline code, bold+italic, bold, italic, strikethrough, Chinese dialogue quotes
  const re =
    /(!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|`[^`\n]+`|\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\n]+?\*|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)/g;
  const out: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      out.push(text.slice(lastIdx, match.index));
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
        out.push(token);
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
            {m[1]}
          </a>,
        );
      } else {
        out.push(token);
      }
    } else if (token.startsWith('`') && token.endsWith('`')) {
      out.push(
        <code key={k} className="rp-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('***') && token.endsWith('***')) {
      out.push(
        <strong key={k} className="rp-bold">
          <em className="rp-em">{token.slice(3, -3)}</em>
        </strong>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(
        <strong key={k} className="rp-bold">
          {depth < 3 ? renderInline(token.slice(2, -2), k, depth + 1) : token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push(
        <del key={k} className="rp-del">
          {token.slice(2, -2)}
        </del>,
      );
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      out.push(
        <em key={k} className="rp-em">
          {depth < 3 ? renderInline(token.slice(1, -1), k, depth + 1) : token.slice(1, -1)}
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
          {depth < 3 ? renderInline(inner, k, depth + 1) : inner}
          {closeQ}
        </span>,
      );
    } else {
      out.push(token);
    }
    lastIdx = re.lastIndex;
  }

  if (lastIdx < text.length) {
    out.push(text.slice(lastIdx));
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

/**
 * Zero-dependency, CSP-safe React Markdown renderer tuned for Chinese/English RP prose
 * (supports GFM tables, links, images, quotes with nested emphasis, code blocks, lists).
 */
export const RpMarkdown: React.FC<{
  text: string;
  className?: string;
  style?: React.CSSProperties;
}> = React.memo(({ text, className, style }) => {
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
      blocks.push(
        <pre key={`b${bIdx++}`} className="rp-codeblock">
          {codeLines.join('\n')}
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
                  <th key={hi}>{renderInline(h, `${tblKey}-h${hi}`)}</th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri}>
                    {headers.map((_, ci) => (
                      <td key={ci}>{renderInline(row[ci] || '', `${tblKey}-r${ri}-c${ci}`)}</td>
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
          {renderInline(hMatch[2], `h${bIdx}`)}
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
              {renderInline(ql, `q${bIdx}-${qi}`)}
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
            <li key={ii}>{renderInline(it, `ul${bIdx}-${ii}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list 1. / 2.
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={`b${bIdx++}`} className="rp-list">
          {items.map((it, ii) => (
            <li key={ii}>{renderInline(it, `ol${bIdx}-${ii}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (group consecutive plain lines)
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
        /^\d+\.\s+/.test(ct) ||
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
            {renderInline(pl, `p${bIdx}-${pi}`)}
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
export const ShadowHtmlPanel: React.FC<{ html: string; className?: string }> = React.memo(
  ({ html, className }) => {
    const hostRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
      if (hostRef.current) {
        mountShadowHtmlPanel(hostRef.current, html);
      }
    }, [html]);
    return <div ref={hostRef} className={`shadow-panel-host ${className || ''}`.trim()} />;
  },
);

/**
 * Smart panel content renderer: renders rich HTML/CSS status bars inside Shadow DOM
 * when HTML tags are present, otherwise renders with `<RpMarkdown>`.
 */
export const RichPanelContent: React.FC<{
  text: string;
  className?: string;
  style?: React.CSSProperties;
}> = React.memo(({ text, className, style }) => {
  if (looksLikeRichHtml(text)) {
    return (
      <div className={className} style={style}>
        <ShadowHtmlPanel html={text} />
      </div>
    );
  }
  return <RpMarkdown text={text} className={className} style={style} />;
});
