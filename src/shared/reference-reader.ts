import fs from 'node:fs';
import path from 'node:path';

export interface ChapterOutlineEntry {
  index: number;
  title: string;
  startLine: number;
  startChar: number;
  lengthChars: number;
}

export interface ReferenceFileInfo {
  relPath: string;
  sizeBytes: number;
}

export type ReferenceReadMode = 'outline' | 'chapter' | 'excerpt' | 'search';

export interface ReadReferenceOptions {
  mode?: ReferenceReadMode;
  chapterIndex?: number;
  startChar?: number;
  maxChars?: number;
  query?: string;
}

export interface ReferenceSearchMatch {
  line: number;
  charOffset: number;
  chapterIndex?: number;
  chapterTitle?: string;
  snippet: string;
}

export interface ReferenceReadResult {
  relPath: string;
  mode: ReferenceReadMode;
  encoding: string;
  sizeBytes: number;
  totalChars: number;
  totalLines: number;
  chapters?: ChapterOutlineEntry[];
  chapter?: ChapterOutlineEntry;
  startChar?: number;
  endChar?: number;
  hasMore?: boolean;
  content?: string;
  matches?: ReferenceSearchMatch[];
  previewText: string;
}

const ALLOWED_EXT_REGEX = /\.(txt|md|json)$/i;
const MAX_LIST_DEPTH = 2;

const CHAPTER_PATTERNS: RegExp[] = [
  /^第[零〇一二两三四五六七八九十百千万0-9]+[章节回卷集部].*/,
  /^Chapter\s+\d+.*/i,
  /^#{1,3}\s+.+/,
  /^【.+】$/,
];

/**
 * Decode a raw file Buffer into UTF-16 string with BOM detection and
 * strict UTF-8 -> GB18030 fallback (covers GBK / GB2312 / GB18030 novels).
 */
export function decodeTextBuffer(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(3));
    return { text, encoding: 'utf-8' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const text = new TextDecoder('utf-16le', { fatal: false }).decode(buf.subarray(2));
    return { text, encoding: 'utf-16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const text = new TextDecoder('utf-16be', { fatal: false }).decode(buf.subarray(2));
    return { text, encoding: 'utf-16be' };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf-8' };
  } catch {
    const text = new TextDecoder('gb18030', { fatal: false }).decode(buf);
    return { text, encoding: 'gb18030' };
  }
}

/**
 * Detect common Chinese/English/Markdown chapter headings with 1-based startLine,
 * exact 0-based startChar offset, and chapter character length.
 */
export function parseChapterOutline(text: string): ChapterOutlineEntry[] {
  if (!text) return [];

  const chapters: ChapterOutlineEntry[] = [];
  let charOffset = 0;
  let lineNum = 1;

  while (charOffset <= text.length) {
    const nextLf = text.indexOf('\n', charOffset);
    const lineEnd = nextLf === -1 ? text.length : nextLf;
    const rawLine = text.slice(charOffset, lineEnd);
    const trimmed = rawLine.replace(/\r$/, '').trim();

    if (trimmed.length > 0 && trimmed.length <= 120) {
      const isHeading = CHAPTER_PATTERNS.some((re) => re.test(trimmed));
      if (isHeading) {
        chapters.push({
          index: chapters.length,
          title: trimmed,
          startLine: lineNum,
          startChar: charOffset,
          lengthChars: 0,
        });
      }
    }

    if (nextLf === -1) break;
    charOffset = nextLf + 1;
    lineNum++;
  }

  for (let i = 0; i < chapters.length; i++) {
    const nextStart = i + 1 < chapters.length ? chapters[i + 1].startChar : text.length;
    chapters[i].lengthChars = nextStart - chapters[i].startChar;
  }

  return chapters;
}

function isInsideRealDir(realBase: string, realTarget: string): boolean {
  const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  return realTarget.startsWith(prefix);
}

/**
 * Strictly validate and resolve a relative path inside `referencesDir`,
 * rejecting absolute paths, `..` traversal, null bytes, and symlinks escaping the jail.
 */
function resolveJailedReferencePath(referencesDir: string, relPath: string): {
  realBase: string;
  realTarget: string;
  normalizedRel: string;
} {
  if (!referencesDir || !referencesDir.trim()) {
    throw new Error('References directory is not configured');
  }
  if (!relPath || !relPath.trim()) {
    throw new Error('Reference file path is required');
  }
  if (relPath.includes('\0')) {
    throw new Error('Invalid null byte in reference path');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Reference path must be relative: ${relPath}`);
  }

  // Reject explicit traversal segments before hitting the filesystem
  const segments = relPath.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Path escapes references jail: ${relPath}`);
  }

  if (!fs.existsSync(referencesDir)) {
    throw new Error(`References directory does not exist: ${referencesDir}`);
  }

  const realBase = fs.realpathSync(referencesDir);
  const candidate = path.resolve(realBase, relPath);
  if (!isInsideRealDir(realBase, candidate)) {
    throw new Error(`Path escapes references jail: ${relPath}`);
  }

  if (!fs.existsSync(candidate)) {
    throw new Error(`Reference file not found: ${relPath}`);
  }

  const realTarget = fs.realpathSync(candidate);
  if (!isInsideRealDir(realBase, realTarget)) {
    throw new Error(`Symlink escapes references jail: ${relPath}`);
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`Reference target is not a file: ${relPath}`);
  }

  const normalizedRel = path.relative(realBase, candidate).split(path.sep).join('/');
  return { realBase, realTarget, normalizedRel };
}

/**
 * Recursively list readable reference files (.txt / .md / .json) up to depth 2
 * inside `referencesDir`, skipping any symlinks escaping the jail.
 */
export function listReferenceFiles(referencesDir: string): ReferenceFileInfo[] {
  if (!referencesDir || !fs.existsSync(referencesDir)) return [];

  let realBase: string;
  try {
    realBase = fs.realpathSync(referencesDir);
  } catch {
    return [];
  }

  const results: ReferenceFileInfo[] = [];
  const visitedDirs = new Set<string>([realBase]);

  const walk = (currentDir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let realEntry: string;
      let stat: fs.Stats;
      try {
        realEntry = fs.realpathSync(fullPath);
        if (!isInsideRealDir(realBase, realEntry)) continue;
        stat = fs.statSync(realEntry);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (depth < MAX_LIST_DEPTH && !visitedDirs.has(realEntry)) {
          visitedDirs.add(realEntry);
          walk(fullPath, depth + 1);
        }
      } else if (stat.isFile() && ALLOWED_EXT_REGEX.test(entry.name)) {
        const relPath = path.relative(realBase, fullPath).split(path.sep).join('/');
        results.push({ relPath, sizeBytes: stat.size });
      }
    }
  };

  walk(realBase, 0);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function findEnclosingChapter(
  chapters: ChapterOutlineEntry[],
  charOffset: number,
): ChapterOutlineEntry | undefined {
  let found: ChapterOutlineEntry | undefined;
  for (const ch of chapters) {
    if (ch.startChar <= charOffset) {
      found = ch;
    } else {
      break;
    }
  }
  return found;
}

function countLineAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Read a jailed reference text file in one of 4 modes:
 * - `outline`: chapter heading list + file stats
 * - `chapter`: read a specific chapter by `chapterIndex`
 * - `excerpt`: read a character range starting at `startChar`
 * - `search`: case-insensitive substring search with surrounding snippets
 */
export function readReferenceFile(
  referencesDir: string,
  relPath: string,
  opts: ReadReferenceOptions = {},
): ReferenceReadResult {
  const { realTarget, normalizedRel } = resolveJailedReferencePath(referencesDir, relPath);
  const rawBuf = fs.readFileSync(realTarget);
  const { text, encoding } = decodeTextBuffer(rawBuf);
  const totalChars = text.length;
  const totalLines = text.length === 0 ? 0 : text.split('\n').length;
  const maxChars = Math.max(1, opts.maxChars ?? 6000);

  const mode: ReferenceReadMode =
    opts.mode ??
    (opts.query?.trim()
      ? 'search'
      : opts.chapterIndex !== undefined
        ? 'chapter'
        : opts.startChar !== undefined
          ? 'excerpt'
          : 'outline');

  if (mode === 'outline') {
    const chapters = parseChapterOutline(text);
    const lines: string[] = [
      `# Reference Outline: ${normalizedRel}`,
      `- Encoding: \`${encoding}\` | Size: ${rawBuf.length} bytes | ${totalChars} chars (${totalLines} lines) | ${chapters.length} chapters`,
      '',
    ];
    if (chapters.length === 0) {
      lines.push('_No chapter headings detected. Opening excerpt:_', '');
      lines.push(text.slice(0, Math.min(maxChars, 1200)));
    } else {
      let charCount = lines.join('\n').length;
      for (const ch of chapters) {
        const row = `- [${ch.index}] ${ch.title} (line ${ch.startLine}, ${ch.lengthChars} chars)`;
        if (charCount + row.length + 1 > maxChars) {
          lines.push(`… (${chapters.length - ch.index} more chapters omitted by maxChars)`);
          break;
        }
        lines.push(row);
        charCount += row.length + 1;
      }
    }

    return {
      relPath: normalizedRel,
      mode,
      encoding,
      sizeBytes: rawBuf.length,
      totalChars,
      totalLines,
      chapters,
      previewText: lines.join('\n'),
    };
  }

  if (mode === 'chapter') {
    const chapters = parseChapterOutline(text);
    if (chapters.length === 0) {
      throw new Error(`No chapters detected in reference file: ${normalizedRel}`);
    }
    const idx = opts.chapterIndex ?? 0;
    if (!Number.isInteger(idx) || idx < 0 || idx >= chapters.length) {
      throw new Error(
        `Chapter index ${idx} out of range (0..${chapters.length - 1}) in ${normalizedRel}`,
      );
    }
    const chapter = chapters[idx];
    const chapterBody = text.slice(chapter.startChar, chapter.startChar + chapter.lengthChars);
    const content = chapterBody.slice(0, maxChars);
    const hasMore = chapterBody.length > maxChars;
    const startChar = chapter.startChar;
    const endChar = startChar + content.length;

    const previewLines = [
      `# ${normalizedRel} — [${chapter.index}] ${chapter.title}`,
      `- Line ${chapter.startLine} | Chars ${startChar}..${endChar} of ${chapter.startChar + chapter.lengthChars}${hasMore ? ' (truncated)' : ''}`,
      '',
      content,
    ];

    return {
      relPath: normalizedRel,
      mode,
      encoding,
      sizeBytes: rawBuf.length,
      totalChars,
      totalLines,
      chapter,
      startChar,
      endChar,
      hasMore,
      content,
      previewText: previewLines.join('\n'),
    };
  }

  if (mode === 'excerpt') {
    const startChar = Math.max(0, Math.min(totalChars, Math.floor(opts.startChar ?? 0)));
    const endChar = Math.min(totalChars, startChar + maxChars);
    const content = text.slice(startChar, endChar);
    const hasMore = endChar < totalChars;

    const previewLines = [
      `# ${normalizedRel} — Excerpt [${startChar}..${endChar} / ${totalChars}]`,
      '',
      content,
    ];

    return {
      relPath: normalizedRel,
      mode,
      encoding,
      sizeBytes: rawBuf.length,
      totalChars,
      totalLines,
      startChar,
      endChar,
      hasMore,
      content,
      previewText: previewLines.join('\n'),
    };
  }

  // mode === 'search'
  const query = (opts.query ?? '').trim();
  if (!query) {
    throw new Error('Search query is required when mode is "search"');
  }

  const chapters = parseChapterOutline(text);
  const lowerText = text.toLowerCase();
  const terms = [query.toLowerCase()];
  const matches: ReferenceSearchMatch[] = [];
  const SNIPPET_RADIUS = 100;
  const MAX_MATCHES = 20;
  let usedSnippetChars = 0;

  const collectMatchesForTerm = (needle: string): void => {
    if (!needle) return;
    let searchPos = 0;
    while (matches.length < MAX_MATCHES && usedSnippetChars < maxChars) {
      const idx = lowerText.indexOf(needle, searchPos);
      if (idx === -1) break;
      const snipStart = Math.max(0, idx - SNIPPET_RADIUS);
      const snipEnd = Math.min(text.length, idx + needle.length + SNIPPET_RADIUS);
      const snippet = text.slice(snipStart, snipEnd).replace(/\r?\n/g, ' ').trim();
      const ch = findEnclosingChapter(chapters, idx);
      matches.push({
        line: countLineAtOffset(text, idx),
        charOffset: idx,
        chapterIndex: ch?.index,
        chapterTitle: ch?.title,
        snippet,
      });
      usedSnippetChars += snippet.length;
      searchPos = idx + Math.max(1, needle.length);
    }
  };

  collectMatchesForTerm(terms[0]);
  if (matches.length === 0) {
    const splitTerms = query
      .toLowerCase()
      .split(/[\s,，、;；]+/)
      .filter((t) => t.length >= 2);
    for (const term of splitTerms) {
      if (term !== terms[0]) {
        collectMatchesForTerm(term);
      }
    }
  }

  const previewLines = [
    `# Search "${query}" in ${normalizedRel} (${matches.length} match${matches.length === 1 ? '' : 'es'})`,
    '',
  ];
  if (matches.length === 0) {
    previewLines.push('_No matches found._');
  } else {
    for (const m of matches) {
      const chTag =
        m.chapterIndex !== undefined ? ` [Ch.${m.chapterIndex}: ${m.chapterTitle}]` : '';
      previewLines.push(`- **Line ${m.line}** (char ${m.charOffset})${chTag}: …${m.snippet}…`);
    }
  }

  return {
    relPath: normalizedRel,
    mode,
    encoding,
    sizeBytes: rawBuf.length,
    totalChars,
    totalLines,
    matches,
    previewText: previewLines.join('\n'),
  };
}
