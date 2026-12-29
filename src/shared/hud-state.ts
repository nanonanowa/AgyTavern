import type { StoryPanel } from './types.js';

/** Internal `_`-prefixed branch var key storing the live incremental hot state (HUD).
 *  Excluded from raw visible Campaign Vars JSON dump, automatically snapshotted per turn
 *  in `turn.varsSnapshot`, rolled back on Revert/Fork, and rehydrated cleanly after `/compact`. */
export const LIVE_HUD_VAR_KEY = '_liveHud';

export const MAX_LIVE_HUD_KEYS = 24;
export const MAX_LIVE_HUD_KEY_CHARS = 48;
export const MAX_LIVE_HUD_VALUE_CHARS = 160;

export type HudPatchValue = string | null;

export interface ParsedHudPatchInput {
  /** True when the caller explicitly passed `hud` (even if `{}` or only deletions) */
  hasInput: boolean;
  /** Normalized key -> string (upsert) or null (delete) */
  patch: Record<string, HudPatchValue>;
}

export interface ApplyHudPatchResult {
  nextHud: Record<string, string>;
  changed: boolean;
  updatedKeys: string[];
  deletedKeys: string[];
}

function cleanHudKey(raw: string): string {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, MAX_LIVE_HUD_KEY_CHARS);
}

function cleanHudValue(raw: string): string {
  return String(raw || '')
    .replace(/\r\n/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_LIVE_HUD_VALUE_CHARS);
}

/**
 * Safely extract the persisted live HUD record from branch `vars.json`.
 */
export function readLiveHudFromVars(
  vars?: Record<string, unknown> | null,
): Record<string, string> {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return {};
  const raw = vars[LIVE_HUD_VAR_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_LIVE_HUD_KEYS) break;
    const key = cleanHudKey(k);
    if (!key) continue;
    if (v === null || v === undefined) continue;
    const val = cleanHudValue(String(v));
    if (!val) continue;
    out[key] = val;
    count += 1;
  }
  return out;
}

/**
 * Parse raw `args.hud` passed to `rp_commit_turn`:
 * - Accepts `{ "HP": "22/34", "浊度": "41%", "战场态势": null }` (numbers/booleans coerced to string;
 *   `null` or empty/whitespace string explicitly deletes that key).
 * - Defensively tolerates an array of `"Key: Value"` / `"Key：Value"` strings if an LLM misformats.
 */
export function normalizeHudPatchInput(raw: unknown): ParsedHudPatchInput {
  if (raw === undefined || raw === null) {
    return { hasInput: false, patch: {} };
  }
  const patch: Record<string, HudPatchValue> = {};

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const m = /^([^：:]+?)\s*[：:]\s*(.*)$/.exec(item.trim());
      if (!m) continue;
      const key = cleanHudKey(m[1]);
      if (!key) continue;
      const val = cleanHudValue(m[2]);
      patch[key] = val ? val : null;
    }
    return { hasInput: Object.keys(patch).length > 0, patch };
  }

  if (typeof raw !== 'object') {
    return { hasInput: false, patch: {} };
  }

  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = cleanHudKey(k);
    if (!key) continue;
    if (v === null || v === undefined) {
      patch[key] = null;
      continue;
    }
    const strVal = cleanHudValue(typeof v === 'string' ? v : String(v));
    patch[key] = strVal ? strVal : null;
  }

  return { hasInput: true, patch };
}

export function hudRecordsEqual(
  a?: Record<string, string> | null,
  b?: Record<string, string> | null,
): boolean {
  const entriesA = Object.entries(a || {});
  const entriesB = Object.entries(b || {});
  if (entriesA.length !== entriesB.length) return false;
  for (let i = 0; i < entriesA.length; i += 1) {
    if (entriesA[i][0] !== entriesB[i][0] || entriesA[i][1] !== entriesB[i][1]) {
      return false;
    }
  }
  return true;
}

/**
 * Apply an incremental HUD delta onto `baseHud`:
 * - Omitted keys stay intact in their original insertion order.
 * - Existing keys update in place.
 * - New keys append to the end.
 * - Keys mapped to `null` or `""` are deleted.
 * - Enforces `MAX_LIVE_HUD_KEYS` (if adding new keys exceeds the cap, trims the oldest
 *   untouched keys first so freshly updated gauges are never silently dropped).
 */
export function applyHudPatch(
  baseHud: Record<string, string>,
  patch: Record<string, HudPatchValue>,
): ApplyHudPatchResult {
  const entries: Array<[string, string]> = [];
  const indexByKey = new Map<string, number>();

  for (const [k, v] of Object.entries(baseHud || {})) {
    const key = cleanHudKey(k);
    const val = cleanHudValue(v);
    if (!key || !val) continue;
    if (!indexByKey.has(key)) {
      indexByKey.set(key, entries.length);
      entries.push([key, val]);
    }
  }

  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  const touchedKeys = new Set<string>();

  for (const [rawK, rawV] of Object.entries(patch || {})) {
    const key = cleanHudKey(rawK);
    if (!key) continue;
    if (rawV === null || rawV === '') {
      const existingIdx = indexByKey.get(key);
      if (existingIdx !== undefined) {
        entries.splice(existingIdx, 1);
        indexByKey.clear();
        entries.forEach(([ek], idx) => indexByKey.set(ek, idx));
        deletedKeys.push(key);
      }
      continue;
    }
    const val = cleanHudValue(rawV);
    if (!val) {
      const existingIdx = indexByKey.get(key);
      if (existingIdx !== undefined) {
        entries.splice(existingIdx, 1);
        indexByKey.clear();
        entries.forEach(([ek], idx) => indexByKey.set(ek, idx));
        deletedKeys.push(key);
      }
      continue;
    }
    touchedKeys.add(key);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      if (entries[existingIdx][1] !== val) {
        entries[existingIdx] = [key, val];
        updatedKeys.push(key);
      }
    } else {
      indexByKey.set(key, entries.length);
      entries.push([key, val]);
      updatedKeys.push(key);
    }
  }

  // Enforce MAX_LIVE_HUD_KEYS, evicting oldest untouched keys first if needed
  while (entries.length > MAX_LIVE_HUD_KEYS) {
    const evictIdx = entries.findIndex(([k]) => !touchedKeys.has(k));
    entries.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }

  const nextHud: Record<string, string> = {};
  for (const [k, v] of entries) {
    nextHud[k] = v;
  }

  return {
    nextHud,
    changed: !hudRecordsEqual(baseHud, nextHud),
    updatedKeys,
    deletedKeys,
  };
}

const HUD_TEMPLATE_TOKEN_RE = /\{\{\s*hud\.([^{}\r\n|]+?)(?:\|([^{}\r\n]*))?\s*\}\}/g;

/**
 * Interpolate `{{hud.<key>}}` and `{{hud.<key>|<fallback>}}` placeholders in panel text
 * using the current live HUD state.
 * - Leaves text untouched (zero-copy fast path) when `{{` is absent.
 * - Falls back to `<fallback>` (if provided) or `-` when a key is missing or deleted,
 *   so raw `{{hud.*}}` placeholders never leak into player-facing TurnBar/Reader cards.
 */
export function interpolateHudTemplate(
  text: string,
  hud?: Record<string, string> | null,
): string {
  const src = String(text ?? '');
  if (!src.includes('{{')) return src;
  const map = hud && typeof hud === 'object' ? hud : {};
  const trimmedLookup = new Map<string, string>();
  for (const [k, v] of Object.entries(map)) {
    const tk = k.trim();
    if (tk && typeof v === 'string' && v.trim()) {
      trimmedLookup.set(tk, v.trim());
    }
  }

  return src.replace(HUD_TEMPLATE_TOKEN_RE, (_full, rawKey: string, rawFallback?: string) => {
    const key = String(rawKey || '').trim();
    if (!key) return rawFallback !== undefined ? rawFallback.trim() || '-' : '-';
    if (Object.prototype.hasOwnProperty.call(map, key) && map[key]?.trim()) {
      return map[key].trim();
    }
    const viaTrim = trimmedLookup.get(key);
    if (viaTrim !== undefined) return viaTrim;
    if (rawFallback !== undefined) {
      const fb = rawFallback.trim();
      return fb || '-';
    }
    return '-';
  });
}

/**
 * Render interpolated copies of `StoryPanel[]` against the current live HUD without
 * mutating the underlying raw persisted templates stored in `vars._persistedPanels`.
 */
export function interpolatePanelsWithHud(
  panels: StoryPanel[],
  hud?: Record<string, string> | null,
): StoryPanel[] {
  if (!Array.isArray(panels) || panels.length === 0) return [];
  return panels.map((panel) => {
    const nextTitle = interpolateHudTemplate(panel.title, hud);
    const nextContent = interpolateHudTemplate(panel.content, hud);
    if (nextTitle === panel.title && nextContent === panel.content) {
      return panel;
    }
    return {
      ...panel,
      title: nextTitle,
      content: nextContent,
    };
  });
}

/**
 * Format the branch's live HUD into a concise Markdown block for SessionStart and
 * post-`/compact` rehydration.
 */
export function formatLiveHudForRehydration(hud?: Record<string, string> | null): string {
  const entries = Object.entries(hud || {}).filter(([k, v]) => k.trim() && String(v || '').trim());
  if (entries.length === 0) return '';
  const lines = [
    '## 当前实时热状态（Live HUD · 持久态，增量传 `rp_commit_turn.hud`，无变化省略，传 `null` 删除）',
    ...entries.map(([k, v]) => `- **${k}**：${v}`),
  ];
  return lines.join('\n');
}
