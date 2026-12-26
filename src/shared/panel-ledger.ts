import type { PanelPatch, PersistedPanelRecord, StoryPanel, StoryTurn } from './types.js';

/** Internal `_`-prefixed branch var key (excluded from raw Campaign Vars JSON dump,
 *  automatically snapshotted per turn & rolled back on Fork/Revert, and cleanly
 *  rehydrated into readable Markdown after `/compact`). */
export const PERSISTED_PANELS_VAR_KEY = '_persistedPanels';

interface MarkdownSection {
  /** Heading level (1-6), or 0 for leading preamble before the first heading */
  level: number;
  /** Raw heading text without leading `#`s (empty for preamble) */
  heading: string;
  /** Lines belonging to this section (excluding the heading line itself) */
  bodyLines: string[];
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const BULLET_ITEM_RE =
  /^([ \t]*)([-*+])\s+(?:\*\*([^*：:\n]+?)([：:])\*\*|\*\*([^*：:\n]+?)\*\*\s*([：:])|`([^`]+?)`\s*([：:])|([^：:\n]+?)\s*([：:]))(.*)$/;

/**
 * Normalize a Markdown heading or bullet label for forgiving matching:
 * strips leading emojis/symbols, parenthetical notes (`（...）` / `(...)`),
 * Markdown formatting, and extra whitespace.
 */
function normalizeMatchKey(raw: string): string {
  return String(raw || '')
    .replace(/^#+\s*/, '')
    .replace(/[*_`~]/g, '')
    // Strip parenthetical annotations such as `（防通胀好感基准：50）` or `(可选)`
    .replace(/[（(][^）)]*[）)]/g, '')
    // Strip leading emojis / punctuation / spaces
    .replace(/^[\p{Extended_Pictographic}\p{Symbol}\p{Punctuation}\s\uFE0F\u200D]+/gu, '')
    // Collapse whitespace and trim trailing punctuation
    .replace(/[\s：:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function parseMarkdownSections(content: string): MarkdownSection[] {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const sections: MarkdownSection[] = [];
  let current: MarkdownSection = { level: 0, heading: '', bodyLines: [] };

  for (const line of lines) {
    const m = line.match(HEADING_RE);
    if (m) {
      if (current.level > 0 || current.bodyLines.some((l) => l.trim().length > 0)) {
        sections.push(current);
      }
      current = {
        level: m[1].length,
        heading: m[2].trim(),
        bodyLines: [],
      };
    } else {
      current.bodyLines.push(line);
    }
  }
  if (current.level > 0 || current.bodyLines.some((l) => l.trim().length > 0)) {
    sections.push(current);
  }
  return sections;
}

function serializeMarkdownSections(sections: MarkdownSection[]): string {
  const blocks: string[] = [];
  for (const sec of sections) {
    const trimmedBody = trimBlankEdges(sec.bodyLines);
    if (sec.level === 0) {
      if (trimmedBody.length > 0) blocks.push(trimmedBody.join('\n'));
    } else {
      const headingLine = `${'#'.repeat(sec.level)} ${sec.heading}`;
      if (trimmedBody.length > 0) {
        blocks.push(`${headingLine}\n${trimmedBody.join('\n')}`);
      } else {
        blocks.push(headingLine);
      }
    }
  }
  return blocks.join('\n\n').trim();
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

function findMatchingSectionIndex(
  sections: MarkdownSection[],
  query: string,
  opts?: { allowSubstring?: boolean },
): number {
  const rawTarget = String(query || '').replace(/^#+\s*/, '').trim();
  if (!rawTarget) return -1;

  // 1. Exact trimmed heading match
  const exact = sections.findIndex((s) => s.level > 0 && s.heading.trim() === rawTarget);
  if (exact !== -1) return exact;

  // 2. Normalized match (ignoring leading emoji and parenthetical notes)
  const normTarget = normalizeMatchKey(rawTarget);
  if (!normTarget) return -1;
  const normMatches: number[] = [];
  sections.forEach((s, idx) => {
    if (s.level > 0 && normalizeMatchKey(s.heading) === normTarget) {
      normMatches.push(idx);
    }
  });
  if (normMatches.length === 1) return normMatches[0];

  // 3. Unambiguous substring match (e.g. "主角档案" -> "主角建卡档案：艾琳娜")
  if (opts?.allowSubstring !== false) {
    const subMatches: number[] = [];
    sections.forEach((s, idx) => {
      if (s.level === 0) return;
      const normSec = normalizeMatchKey(s.heading);
      if (normSec && (normSec.includes(normTarget) || normTarget.includes(normSec))) {
        subMatches.push(idx);
      }
    });
    if (subMatches.length === 1) return subMatches[0];
  }

  return -1;
}

function indentWidth(line: string): number {
  let w = 0;
  for (const ch of line) {
    if (ch === ' ') w += 1;
    else if (ch === '\t') w += 2;
    else break;
  }
  return w;
}

interface ParsedBullet {
  lineIdx: number;
  endIdx: number; // exclusive end including indented child continuation lines
  indent: string;
  marker: string;
  rawLabel: string;
  isBold: boolean;
  colon: string;
}

function scanBullets(bodyLines: string[]): ParsedBullet[] {
  const bullets: ParsedBullet[] = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const m = bodyLines[i].match(BULLET_ITEM_RE);
    if (!m) continue;
    const indent = m[1];
    const baseIndent = indentWidth(bodyLines[i]);
    const rawLabel = (m[3] || m[5] || m[7] || m[9] || '').trim();
    const isBold = Boolean(m[3] || m[5]);
    const colon = m[4] || m[6] || m[8] || m[10] || '：';

    // Collect immediately following deeper-indented child lines (e.g. nested sub-bullets)
    let end = i + 1;
    while (end < bodyLines.length) {
      const next = bodyLines[end];
      if (!next.trim()) {
        // Only swallow a blank line if the line after it is still deeper-indented
        if (end + 1 < bodyLines.length && bodyLines[end + 1].trim() && indentWidth(bodyLines[end + 1]) > baseIndent) {
          end += 1;
          continue;
        }
        break;
      }
      if (indentWidth(next) > baseIndent) {
        end += 1;
      } else {
        break;
      }
    }
    bullets.push({
      lineIdx: i,
      endIdx: end,
      indent,
      marker: m[2],
      rawLabel,
      isBold,
      colon,
    });
  }
  return bullets;
}

function findMatchingBullet(bullets: ParsedBullet[], label: string): ParsedBullet | null {
  const cleanTarget = String(label || '').replace(/[*_`~]/g, '').trim();
  if (!cleanTarget) return null;

  // 1. Exact match
  const exact = bullets.find((b) => b.rawLabel === cleanTarget);
  if (exact) return exact;

  // 2. Normalized match (ignoring emoji & parenthetical annotations)
  const normTarget = normalizeMatchKey(cleanTarget);
  if (!normTarget) return null;
  const normHits = bullets.filter((b) => normalizeMatchKey(b.rawLabel) === normTarget);
  if (normHits.length === 1) return normHits[0];

  // 3. Prefer shallowest (top-level) match if duplicate normalized labels exist
  if (normHits.length > 1) {
    return normHits.sort((a, b) => a.indent.length - b.indent.length)[0];
  }

  return null;
}

function formatBulletReplacement(
  indent: string,
  marker: string,
  label: string,
  isBold: boolean,
  colon: string,
  value: string,
): string[] {
  const valLines = String(value).replace(/\r\n/g, '\n').split('\n');
  const labelPart = isBold ? `**${label}**` : label;
  const firstVal = valLines[0].trim();
  const out: string[] = [
    firstVal
      ? `${indent}${marker} ${labelPart}${colon}${colon === ':' ? ' ' : ''}${firstVal}`
      : `${indent}${marker} ${labelPart}${colon}`,
  ];
  const childPrefix = `${indent}  `;
  for (let i = 1; i < valLines.length; i++) {
    const raw = valLines[i];
    if (!raw.trim()) {
      out.push('');
    } else if (indentWidth(raw) > indentWidth(indent)) {
      out.push(raw);
    } else {
      out.push(`${childPrefix}${raw}`);
    }
  }
  return out;
}

function applyItemUpsertsToLines(
  bodyLines: string[],
  items: Record<string, string | null>,
): string[] {
  let lines = [...bodyLines];
  for (const [rawKey, rawVal] of Object.entries(items)) {
    const label = String(rawKey || '').trim();
    if (!label) continue;
    const bullets = scanBullets(lines);
    const hit = findMatchingBullet(bullets, label);
    const shouldDelete = rawVal === null || (typeof rawVal === 'string' && rawVal.trim() === '');

    if (shouldDelete) {
      if (hit) {
        lines.splice(hit.lineIdx, hit.endIdx - hit.lineIdx);
      }
      continue;
    }

    const valStr = String(rawVal);
    if (hit) {
      const replacement = formatBulletReplacement(
        hit.indent,
        hit.marker,
        hit.rawLabel,
        hit.isBold,
        hit.colon,
        valStr,
      );
      lines.splice(hit.lineIdx, hit.endIdx - hit.lineIdx, ...replacement);
    } else {
      // Infer style from existing top-level bullets in this section, defaulting to `- **Label**：value`
      const topBullet = bullets.find((b) => b.indent.length === 0) || bullets[0];
      const marker = topBullet?.marker || '-';
      const isBold = topBullet ? topBullet.isBold : true;
      const colon = topBullet?.colon || '：';
      const formatted = formatBulletReplacement('', marker, label, isBold, colon, valStr);
      // Trim trailing blank lines before appending cleanly
      while (lines.length > 0 && !lines[lines.length - 1].trim()) {
        lines.pop();
      }
      lines.push(...formatted);
    }
  }
  return lines;
}

/**
 * Apply a single `PanelPatch` to an existing Markdown/text content string.
 */
export function applyPanelPatchToContent(baseContent: string, patch: PanelPatch): string {
  let content = typeof patch.content === 'string' ? patch.content : baseContent;

  const hasStructuralOps =
    (patch.removeSections && patch.removeSections.length > 0) ||
    (patch.upsertSections && Object.keys(patch.upsertSections).length > 0) ||
    (patch.upsertItems && Object.keys(patch.upsertItems).length > 0) ||
    (patch.upsertRootItems && Object.keys(patch.upsertRootItems).length > 0) ||
    (patch.appendToSections && Object.keys(patch.appendToSections).length > 0);

  if (!hasStructuralOps) {
    return content.trim();
  }

  const sections = parseMarkdownSections(content);
  const defaultHeadingLevel =
    sections.find((s) => s.level > 0)?.level ?? 3;

  // 1. Remove entire sections (conservative matching: never use loose substring matching,
  //    and never wipe out the sole section targeted by upsertItems/appendToSections in the same patch)
  if (patch.removeSections && patch.removeSections.length > 0) {
    const incrementalTargetRaws = new Set<string>();
    const incrementalTargetNorms = new Set<string>();
    for (const key of [
      ...Object.keys(patch.upsertItems || {}),
      ...Object.keys(patch.appendToSections || {}),
    ]) {
      const clean = key.replace(/^#+\s*/, '').trim();
      if (!clean) continue;
      incrementalTargetRaws.add(clean);
      const norm = normalizeMatchKey(clean);
      if (norm) incrementalTargetNorms.add(norm);
    }

    for (const secName of patch.removeSections) {
      const rawTarget = String(secName || '').replace(/^#+\s*/, '').trim();
      if (!rawTarget) continue;
      const normTarget = normalizeMatchKey(rawTarget);

      if (normTarget && incrementalTargetNorms.has(normTarget)) {
        // Same normalized section is being incrementally updated in this patch:
        // only remove an exact duplicate heading when another section with the same normalized key remains.
        const sameNormIdxs: number[] = [];
        sections.forEach((s, i) => {
          if (s.level > 0 && normalizeMatchKey(s.heading) === normTarget) {
            sameNormIdxs.push(i);
          }
        });
        if (sameNormIdxs.length > 1) {
          const exactDupIdx = sameNormIdxs.find(
            (i) =>
              sections[i].heading.trim() === rawTarget &&
              !incrementalTargetRaws.has(sections[i].heading.trim()),
          );
          if (exactDupIdx !== undefined) {
            sections.splice(exactDupIdx, 1);
          }
        }
        continue;
      }

      const idx = findMatchingSectionIndex(sections, rawTarget, { allowSubstring: false });
      if (idx !== -1) {
        sections.splice(idx, 1);
      }
    }
  }

  // 2. Upsert entire sections (null or empty string removes the section)
  if (patch.upsertSections) {
    for (const [secName, body] of Object.entries(patch.upsertSections)) {
      const cleanName = secName.replace(/^#+\s*/, '').trim();
      if (!cleanName) continue;
      const idx = findMatchingSectionIndex(sections, cleanName);
      if (body === null || String(body).trim() === '') {
        if (idx !== -1) sections.splice(idx, 1);
        continue;
      }
      const nextBodyLines = String(body).replace(/\r\n/g, '\n').trim().split('\n');
      if (idx !== -1) {
        sections[idx] = { ...sections[idx], bodyLines: nextBodyLines };
      } else {
        sections.push({
          level: defaultHeadingLevel,
          heading: cleanName,
          bodyLines: nextBodyLines,
        });
      }
    }
  }

  // 3. Upsert top-level root items (for flat panels without headings)
  if (patch.upsertRootItems && Object.keys(patch.upsertRootItems).length > 0) {
    let rootIdx = sections.findIndex((s) => s.level === 0);
    if (rootIdx === -1) {
      sections.unshift({ level: 0, heading: '', bodyLines: [] });
      rootIdx = 0;
    }
    sections[rootIdx] = {
      ...sections[rootIdx],
      bodyLines: applyItemUpsertsToLines(sections[rootIdx].bodyLines, patch.upsertRootItems),
    };
  }

  // 4. Fine-grained bullet item upserts inside named sections
  if (patch.upsertItems) {
    for (const [secName, itemMap] of Object.entries(patch.upsertItems)) {
      if (!itemMap || typeof itemMap !== 'object') continue;
      const cleanName = secName.replace(/^#+\s*/, '').trim();
      if (!cleanName) continue;
      let idx = findMatchingSectionIndex(sections, cleanName);
      if (idx === -1) {
        // Only create a new section if at least one non-delete item is present
        const hasAdd = Object.values(itemMap).some(
          (v) => v !== null && String(v).trim().length > 0,
        );
        if (!hasAdd) continue;
        sections.push({
          level: defaultHeadingLevel,
          heading: cleanName,
          bodyLines: [],
        });
        idx = sections.length - 1;
      }
      sections[idx] = {
        ...sections[idx],
        bodyLines: applyItemUpsertsToLines(sections[idx].bodyLines, itemMap),
      };
    }
  }

  // 5. Append lines to named sections
  if (patch.appendToSections) {
    for (const [secName, extra] of Object.entries(patch.appendToSections)) {
      const cleanName = secName.replace(/^#+\s*/, '').trim();
      const extraText = String(extra || '').replace(/\r\n/g, '\n').trim();
      if (!cleanName || !extraText) continue;
      const idx = findMatchingSectionIndex(sections, cleanName);
      if (idx !== -1) {
        const trimmed = trimBlankEdges(sections[idx].bodyLines);
        sections[idx] = {
          ...sections[idx],
          bodyLines: [...trimmed, ...extraText.split('\n')],
        };
      } else {
        sections.push({
          level: defaultHeadingLevel,
          heading: cleanName,
          bodyLines: extraText.split('\n'),
        });
      }
    }
  }

  return serializeMarkdownSections(sections);
}

/**
 * Safely parse persisted panel records stored in branch `vars._persistedPanels`.
 */
export function readPersistedPanelsFromVars(
  vars?: Record<string, unknown> | null,
): PersistedPanelRecord[] {
  if (!vars || typeof vars !== 'object') return [];
  const raw = vars[PERSISTED_PANELS_VAR_KEY];
  if (!Array.isArray(raw)) return [];
  const out: PersistedPanelRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === 'string' ? rec.key.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const content = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!key || !title || !content || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      title,
      content,
      collapsible: rec.collapsible !== false,
      defaultCollapsed: Boolean(rec.defaultCollapsed),
      ...(typeof rec.updatedFloor === 'number' ? { updatedFloor: rec.updatedFloor } : {}),
    });
  }
  return out;
}

/**
 * Parse raw `panelPatches` tool arguments safely.
 */
export function normalizePanelPatchesInput(raw: unknown): PanelPatch[] {
  if (!Array.isArray(raw)) return [];
  const out: PanelPatch[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    if (!key) continue;

    const patch: PanelPatch = { key };
    if (typeof obj.title === 'string' && obj.title.trim()) patch.title = obj.title.trim();
    if (typeof obj.collapsible === 'boolean') patch.collapsible = obj.collapsible;
    if (typeof obj.defaultCollapsed === 'boolean') patch.defaultCollapsed = obj.defaultCollapsed;
    if (obj.remove === true) patch.remove = true;
    if (typeof obj.content === 'string') patch.content = obj.content;

    if (obj.upsertSections && typeof obj.upsertSections === 'object' && !Array.isArray(obj.upsertSections)) {
      const map: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(obj.upsertSections as Record<string, unknown>)) {
        if (!k.trim()) continue;
        map[k.trim()] = v === null ? null : String(v);
      }
      if (Object.keys(map).length > 0) patch.upsertSections = map;
    }

    if (Array.isArray(obj.removeSections)) {
      const list = obj.removeSections.map((s) => String(s || '').trim()).filter(Boolean);
      if (list.length > 0) patch.removeSections = list;
    }

    if (obj.upsertItems && typeof obj.upsertItems === 'object' && !Array.isArray(obj.upsertItems)) {
      const secMap: Record<string, Record<string, string | null>> = {};
      for (const [sec, inner] of Object.entries(obj.upsertItems as Record<string, unknown>)) {
        if (!sec.trim() || !inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
        const itemMap: Record<string, string | null> = {};
        for (const [ik, iv] of Object.entries(inner as Record<string, unknown>)) {
          if (!ik.trim()) continue;
          itemMap[ik.trim()] = iv === null ? null : String(iv);
        }
        if (Object.keys(itemMap).length > 0) secMap[sec.trim()] = itemMap;
      }
      if (Object.keys(secMap).length > 0) patch.upsertItems = secMap;
    }

    if (obj.upsertRootItems && typeof obj.upsertRootItems === 'object' && !Array.isArray(obj.upsertRootItems)) {
      const rootMap: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(obj.upsertRootItems as Record<string, unknown>)) {
        if (!k.trim()) continue;
        rootMap[k.trim()] = v === null ? null : String(v);
      }
      if (Object.keys(rootMap).length > 0) patch.upsertRootItems = rootMap;
    }

    if (obj.appendToSections && typeof obj.appendToSections === 'object' && !Array.isArray(obj.appendToSections)) {
      const appMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.appendToSections as Record<string, unknown>)) {
        if (!k.trim()) continue;
        const val = String(v ?? '').trim();
        if (val) appMap[k.trim()] = val;
      }
      if (Object.keys(appMap).length > 0) patch.appendToSections = appMap;
    }

    out.push(patch);
  }
  return out;
}

/**
 * Fallback lookup: if a model sends `panelPatches` for a `key` that was previously submitted via
 * plain `panels` (without `persist: true`), locate its latest snapshot from branch ancestry turns.
 */
function findLatestAncestorPanelByKey(
  ancestryTurns: StoryTurn[],
  key: string,
): StoryPanel | null {
  for (let i = ancestryTurns.length - 1; i >= 0; i--) {
    const panels = ancestryTurns[i].panels;
    if (!panels || panels.length === 0) continue;
    const hit = panels.find((p) => p.key === key);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve the effective `StoryPanel[]` for a turn commit AND the updated branch
 * `_persistedPanels` state by combining:
 *   1. Previously persisted branch panels (`basePersisted`)
 *   2. Explicit `panels` submitted on this turn (updating existing persisted panels or creating new ones)
 *   3. Incremental `panelPatches` (patching sections/items or removing persisted panels)
 *
 * Unchanged persisted panels are carried forward automatically with zero output tokens.
 */
export function resolveCommitPanelsAndPersistedState(params: {
  basePersisted: PersistedPanelRecord[];
  ancestryTurns: StoryTurn[];
  submittedPanels: StoryPanel[];
  panelPatches: PanelPatch[];
  commitFloor: number;
}): {
  mergedPanels: StoryPanel[];
  nextPersisted: PersistedPanelRecord[];
  persistedChanged: boolean;
} {
  const { basePersisted, ancestryTurns, submittedPanels, panelPatches, commitFloor } = params;

  // Working ordered map of persisted panels
  const persistedMap = new Map<string, PersistedPanelRecord>();
  for (const rec of basePersisted) {
    persistedMap.set(rec.key, { ...rec });
  }

  let persistedChanged = false;
  const ephemeralPanels: StoryPanel[] = [];

  // 1. Process explicit full `panels` submitted this turn
  for (const p of submittedPanels) {
    const key = p.key?.trim();
    const alreadyPersisted = Boolean(key && persistedMap.has(key));
    const shouldPersist = Boolean(key && (p.persist === true || (alreadyPersisted && p.persist !== false)));

    if (shouldPersist && key) {
      persistedMap.set(key, {
        key,
        title: p.title,
        content: p.content,
        collapsible: p.collapsible !== false,
        defaultCollapsed: Boolean(p.defaultCollapsed),
        updatedFloor: commitFloor,
      });
      persistedChanged = true;
    } else if (alreadyPersisted && key && p.persist === false) {
      // Explicitly opted out of persistence for future turns, keep on this turn as ephemeral
      persistedMap.delete(key);
      persistedChanged = true;
      ephemeralPanels.push({ ...p, persist: false });
    } else {
      ephemeralPanels.push(p);
    }
  }

  // 2. Apply incremental `panelPatches` (auto-promoting ancestor panels if not yet persisted)
  for (const patch of panelPatches) {
    const key = patch.key;
    if (patch.remove) {
      if (persistedMap.delete(key)) {
        persistedChanged = true;
      }
      continue;
    }

    let existing = persistedMap.get(key);
    if (!existing) {
      const ancestor = findLatestAncestorPanelByKey(ancestryTurns, key);
      if (ancestor) {
        existing = {
          key,
          title: ancestor.title,
          content: ancestor.content,
          collapsible: ancestor.collapsible !== false,
          defaultCollapsed: Boolean(ancestor.defaultCollapsed),
        };
      }
    }

    const nextContent = applyPanelPatchToContent(existing?.content || '', patch);
    if (!nextContent) {
      // Patch cleared all content -> remove panel
      if (persistedMap.delete(key)) {
        persistedChanged = true;
      }
      continue;
    }

    const nextTitle = patch.title || existing?.title || key;
    persistedMap.set(key, {
      key,
      title: nextTitle,
      content: nextContent,
      collapsible:
        patch.collapsible !== undefined
          ? patch.collapsible
          : existing
            ? existing.collapsible
            : true,
      defaultCollapsed:
        patch.defaultCollapsed !== undefined
          ? patch.defaultCollapsed
          : existing
            ? existing.defaultCollapsed
            : true,
      updatedFloor: commitFloor,
    });
    persistedChanged = true;
  }

  const nextPersisted = [...persistedMap.values()];

  // Build final turn panels: persisted panels first (stable order), then ephemeral panels (deduped by key)
  const mergedPanels: StoryPanel[] = nextPersisted.map((rec) => ({
    key: rec.key,
    title: rec.title,
    content: rec.content,
    collapsible: rec.collapsible,
    defaultCollapsed: rec.defaultCollapsed,
    persist: true,
  }));
  const seenKeys = new Set(nextPersisted.map((r) => r.key));
  for (const ep of ephemeralPanels) {
    if (ep.key && seenKeys.has(ep.key)) continue;
    if (ep.key) seenKeys.add(ep.key);
    mergedPanels.push(ep);
  }

  return { mergedPanels, nextPersisted, persistedChanged };
}

/**
 * Render persisted panels into a clean Markdown block for SessionStart / post-`/compact`
 * rehydration so the model immediately sees the latest merged state without bloated JSON.
 */
export function formatPersistedPanelsForRehydration(
  panels: PersistedPanelRecord[],
  maxTotalChars = 12000,
): string {
  if (!panels || panels.length === 0) return '';
  const blocks: string[] = [];
  let used = 0;
  for (const p of panels) {
    const header = `### ${p.title}（\`key: "${p.key}"\`）`;
    const body = p.content.trim();
    const block = `${header}\n${body}`;
    if (used + block.length > maxTotalChars && blocks.length > 0) {
      const remaining = Math.max(200, maxTotalChars - used - header.length - 40);
      blocks.push(`${header}\n${body.slice(0, remaining)}\n…[其余面板内容已截断]`);
      break;
    }
    blocks.push(block);
    used += block.length;
  }
  return (
    '## 当前持久化状态面板快照（Persisted Panels · 后续楼层自动继承，仅变更项传 `panelPatches`）\n' +
    blocks.join('\n\n')
  );
}
