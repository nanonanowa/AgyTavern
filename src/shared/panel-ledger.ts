import type {
  PanelEditOp,
  PanelPatch,
  PersistedPanelRecord,
  StoryPanel,
  StoryTurn,
} from './types.js';

/** Internal `_`-prefixed branch var key storing persisted panel templates
 *  (excluded from raw Campaign Vars JSON dump, automatically snapshotted per turn &
 *  rolled back on Fork/Revert, and cleanly rehydrated into readable Markdown after `/compact`). */
export const PERSISTED_PANELS_VAR_KEY = '_persistedPanels';

/** Internal `_`-prefixed branch var key for the director's private backstage notes
 *  (never rendered in Reader/TurnBar UI, snapshotted per turn & rolled back on Fork/Revert,
 *  and rehydrated after `/compact`). */
export const DIRECTOR_NOTES_VAR_KEY = '_directorNotes';
export const MAX_DIRECTOR_NOTES_CHARS = 8000;

function normalizeNewlines(raw: string): string {
  return String(raw ?? '').replace(/\r\n/g, '\n');
}

/**
 * Unambiguous single-match line-block fallback when exact substring matching misses only
 * due to trailing horizontal spaces on lines. Never performs fuzzy heading/section deletion.
 */
function tryUniqueTrimmedLineBlockReplace(
  source: string,
  target: string,
  replacement: string,
): { matched: boolean; text: string } {
  const targetLines = target.split('\n').map((l) => l.replace(/[ \t]+$/g, ''));
  if (targetLines.length === 0 || targetLines.every((l) => !l.trim())) {
    return { matched: false, text: source };
  }
  const srcLines = source.split('\n');
  if (targetLines.length > srcLines.length) {
    return { matched: false, text: source };
  }

  const hits: number[] = [];
  const win = targetLines.length;
  for (let i = 0; i <= srcLines.length - win; i += 1) {
    let ok = true;
    for (let j = 0; j < win; j += 1) {
      if (srcLines[i + j].replace(/[ \t]+$/g, '') !== targetLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      hits.push(i);
      if (hits.length > 1) {
        return { matched: false, text: source };
      }
    }
  }

  if (hits.length !== 1) {
    return { matched: false, text: source };
  }

  const idx = hits[0];
  const repLines = replacement ? replacement.split('\n') : [];
  const nextLines = [
    ...srcLines.slice(0, idx),
    ...repLines,
    ...srcLines.slice(idx + win),
  ];
  return { matched: true, text: nextLines.join('\n') };
}

/**
 * Apply sequential `{ target, replacement }` exact edits onto `baseContent`
 * (same mental model as native `edit_file`, works on both Markdown and HTML/CSS panels,
 * and never performs fuzzy section deletion).
 *
 * - Empty `target` (`""`) with non-empty `replacement` appends `replacement` on a new line.
 * - Exact `target` matches replace every exact occurrence (identical to `edit_file`).
 * - Unmatched `target` leaves `content` untouched and records `target` in `unmatchedTargets`.
 */
export function applyTextEdits(
  baseContent: string,
  edits?: PanelEditOp[],
): { content: string; unmatchedTargets: string[] } {
  let working = normalizeNewlines(baseContent);
  const unmatchedTargets: string[] = [];

  if (!Array.isArray(edits) || edits.length === 0) {
    return { content: working.trim(), unmatchedTargets };
  }

  for (const op of edits) {
    if (!op || typeof op !== 'object') continue;
    const target = normalizeNewlines(typeof op.target === 'string' ? op.target : '');
    const replacement = normalizeNewlines(
      typeof op.replacement === 'string' ? op.replacement : '',
    );

    if (!target) {
      const cleanAppend = replacement.trim();
      if (cleanAppend) {
        working = working.trim() ? `${working.trimEnd()}\n${cleanAppend}` : cleanAppend;
      }
      continue;
    }

    if (working.includes(target)) {
      working = working.split(target).join(replacement);
      continue;
    }

    const lineFallback = tryUniqueTrimmedLineBlockReplace(working, target, replacement);
    if (lineFallback.matched) {
      working = lineFallback.text;
      continue;
    }

    unmatchedTargets.push(target);
  }

  // Collapse 3+ consecutive blank lines left behind when deleting lines via `replacement: ""`
  working = working.replace(/\n{3,}/g, '\n\n').trim();
  return { content: working, unmatchedTargets };
}

/**
 * Apply a single `PanelPatch` (`content` replacement and/or `edits: [{ target, replacement }]`)
 * to an existing panel template string.
 */
export function applyPanelPatchToContent(
  baseContent: string,
  patch: PanelPatch,
): string {
  return applyPanelPatchWithDiagnostics(baseContent, patch).content;
}

export function applyPanelPatchWithDiagnostics(
  baseContent: string,
  patch: PanelPatch,
): { content: string; unmatchedTargets: string[] } {
  const seed = typeof patch.content === 'string' ? patch.content : baseContent;
  return applyTextEdits(seed, patch.edits);
}

export function normalizePanelEditOpsInput(raw: unknown): PanelEditOp[] {
  if (!Array.isArray(raw)) return [];
  const out: PanelEditOp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const target =
      typeof obj.target === 'string'
        ? obj.target
        : typeof obj.Target === 'string'
          ? obj.Target
          : typeof obj.old_string === 'string'
            ? obj.old_string
            : undefined;
    const replacement =
      typeof obj.replacement === 'string'
        ? obj.replacement
        : typeof obj.Replacement === 'string'
          ? obj.Replacement
          : typeof obj.new_string === 'string'
            ? obj.new_string
            : obj.replacement === null || obj.Replacement === null || obj.new_string === null
              ? ''
              : undefined;
    if (target === undefined || replacement === undefined) continue;
    if (!target && !replacement.trim()) continue;
    out.push({ target, replacement });
  }
  return out;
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
    const edits = normalizePanelEditOpsInput(obj.edits);
    if (edits.length > 0) patch.edits = edits;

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
 * Resolve the effective raw `StoryPanel[]` (preserving `{{hud.*}}` placeholders in persisted templates)
 * for a turn commit AND the updated branch `_persistedPanels` state by combining:
 *   1. Previously persisted branch panels (`basePersisted`)
 *   2. Explicit `panels` submitted on this turn (updating existing persisted panels or creating new ones)
 *   3. Incremental `panelPatches` (`edits: [{ target, replacement }]`, `content`, or `remove`)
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
  unmatchedEdits: Array<{ key: string; target: string }>;
} {
  const { basePersisted, ancestryTurns, submittedPanels, panelPatches, commitFloor } = params;

  const persistedMap = new Map<string, PersistedPanelRecord>();
  for (const rec of basePersisted) {
    persistedMap.set(rec.key, { ...rec });
  }

  let persistedChanged = false;
  const ephemeralPanels: StoryPanel[] = [];
  const unmatchedEdits: Array<{ key: string; target: string }> = [];

  // 1. Process explicit full `panels` submitted this turn
  for (const p of submittedPanels) {
    const key = p.key?.trim();
    const alreadyPersisted = Boolean(key && persistedMap.has(key));
    const shouldPersist = Boolean(
      key && (p.persist === true || (alreadyPersisted && p.persist !== false)),
    );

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

    const applied = applyPanelPatchWithDiagnostics(existing?.content || '', patch);
    for (const t of applied.unmatchedTargets) {
      unmatchedEdits.push({ key, target: t });
    }

    if (!applied.content) {
      if (typeof patch.content === 'string' && !patch.content.trim()) {
        if (persistedMap.delete(key)) {
          persistedChanged = true;
        }
      }
      continue;
    }

    const nextTitle = patch.title || existing?.title || key;
    const nextCollapsible =
      patch.collapsible !== undefined
        ? patch.collapsible
        : existing
          ? existing.collapsible
          : true;
    const nextDefaultCollapsed =
      patch.defaultCollapsed !== undefined
        ? patch.defaultCollapsed
        : existing
          ? existing.defaultCollapsed
          : true;

    const didMutate =
      !existing ||
      existing.title !== nextTitle ||
      existing.content !== applied.content ||
      existing.collapsible !== nextCollapsible ||
      existing.defaultCollapsed !== nextDefaultCollapsed;

    if (didMutate) {
      persistedMap.set(key, {
        key,
        title: nextTitle,
        content: applied.content,
        collapsible: nextCollapsible,
        defaultCollapsed: nextDefaultCollapsed,
        updatedFloor: commitFloor,
      });
      persistedChanged = true;
    }
  }

  const nextPersisted = [...persistedMap.values()];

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

  return { mergedPanels, nextPersisted, persistedChanged, unmatchedEdits };
}

/**
 * Render persisted panels into a clean Markdown block for SessionStart / post-`/compact`
 * rehydration so the model immediately sees the latest merged template without bloated JSON.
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
    '## 当前持久化状态面板快照（Persisted Panels · 自动继承；高频数值用 `{{hud.<key>}}` + `rp_commit_turn.hud`，结构增删用 `panelPatches: [{ key, edits: [{ target, replacement }] }]`）\n' +
    blocks.join('\n\n')
  );
}

// ============================================================================
// Private Director Backstage Notes (`vars._directorNotes`)
// ============================================================================

export function readDirectorNotesFromVars(
  vars?: Record<string, unknown> | null,
): string {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return '';
  const raw = vars[DIRECTOR_NOTES_VAR_KEY];
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

export function resolveDirectorNotesUpdate(params: {
  baseNotes: string;
  rawDirectorNotes: unknown;
  rawDirectorNoteEdits: unknown;
}): {
  hasInput: boolean;
  nextNotes: string;
  changed: boolean;
  unmatchedTargets: string[];
} {
  const { baseNotes, rawDirectorNotes, rawDirectorNoteEdits } = params;
  const cleanBase = normalizeNewlines(baseNotes).trim();
  const hasExplicitNotes =
    rawDirectorNotes === null || typeof rawDirectorNotes === 'string';
  const edits = normalizePanelEditOpsInput(rawDirectorNoteEdits);
  const hasEdits = edits.length > 0;

  if (!hasExplicitNotes && !hasEdits) {
    return {
      hasInput: false,
      nextNotes: cleanBase,
      changed: false,
      unmatchedTargets: [],
    };
  }

  let seed = cleanBase;
  if (rawDirectorNotes === null) {
    seed = '';
  } else if (typeof rawDirectorNotes === 'string') {
    seed = normalizeNewlines(rawDirectorNotes).trim();
  }

  const applied = hasEdits
    ? applyTextEdits(seed, edits)
    : { content: seed, unmatchedTargets: [] };
  const bounded =
    applied.content.length > MAX_DIRECTOR_NOTES_CHARS
      ? applied.content.slice(0, MAX_DIRECTOR_NOTES_CHARS).trim()
      : applied.content;

  return {
    hasInput: true,
    nextNotes: bounded,
    changed: bounded !== cleanBase,
    unmatchedTargets: applied.unmatchedTargets,
  };
}

export function formatDirectorNotesForRehydration(notes: string): string {
  const clean = String(notes || '').trim();
  if (!clean) return '';
  const bounded =
    clean.length > MAX_DIRECTOR_NOTES_CHARS
      ? `${clean.slice(0, MAX_DIRECTOR_NOTES_CHARS)}\n…[手记超长部分已截断]`
      : clean;
  return (
    '## 导演幕后手记（仅导演可见，前端不向玩家公开 · 无变化省略自动继承，有新伏笔/暗线打算时传 `rp_commit_turn.directorNotes` 或 `directorNoteEdits`）\n' +
    bounded
  );
}
