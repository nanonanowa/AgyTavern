import type {
  BuiltinThemeId,
  CharacterCardData,
  CustomCssBundle,
  GlobalConfig,
  PresetProfile,
} from './types.js';

export const MAX_CSS_LAYER_CHARS = 65_536;

export const DEFAULT_ALLOWED_IMAGE_DOMAINS: readonly string[] = [
  'https://*.r2.dev',
  'https://*.r2.cloudflarestorage.com',
  'https://files.catbox.moe',
  'https://cdn.jsdelivr.net',
  'https://raw.githubusercontent.com',
];

export interface ResolvedCustomCssPayload {
  themePreset: BuiltinThemeId;
  safeMode: boolean;
  presetCss: string;
  cardCss: string;
  globalCss: string;
  hasAnyCustomCss: boolean;
}

/**
 * Validate and normalize a bare `http(s)` origin pattern (with optional `*.` subdomain and optional port)
 * suitable for Antigravity MCP App `_meta.ui.csp.resourceDomains`.
 */
export function normalizeOriginPattern(raw: string): string | null {
  let s = String(raw || '').trim();
  if (!s) return null;
  // Allow user to paste bare hostname like `img.example.com` or `*.example.com` -> prepend https://
  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`;
  }
  const m = s.match(/^(https?):\/\/([^/\s?#"'<>]+)(?:\/.*)?$/i);
  if (!m) return null;
  const proto = m[1].toLowerCase();
  const hostPort = m[2].toLowerCase();

  // Validate host[:port]
  const hpMatch = hostPort.match(/^(\*\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(:\d{1,5})?$/);
  if (!hpMatch) return null;
  const wildcard = hpMatch[1] || '';
  const host = hpMatch[2];
  const port = hpMatch[3] || '';
  if (port) {
    const portNum = Number(port.slice(1));
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return `${proto}://${wildcard}${host}${port}`;
}

/**
 * Merge built-in safe image CDN origins with user-configured allowlist origins.
 */
export function resolveAllowedImageDomains(userDomains?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...DEFAULT_ALLOWED_IMAGE_DOMAINS, ...(userDomains || [])]) {
    const norm = normalizeOriginPattern(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Lightly sanitize custom CSS before injecting via `<style>.textContent`:
 * - Strips null bytes and `</style` breakout attempts
 * - Strips leading `@charset` rules (invalid inside `@layer { ... }`)
 * - Caps length to `MAX_CSS_LAYER_CHARS`
 */
export function sanitizeCustomCss(raw: string | undefined, maxChars = MAX_CSS_LAYER_CHARS): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .replace(/\u0000/g, '')
    .replace(/<\/style/gi, '/* blocked */')
    .replace(/^\s*@charset\s+[^;]+;\s*/gi, '')
    .trim();
  if (!text) return '';
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
  }
  return text;
}

export function normalizeCustomCssBundleInput(raw: unknown): CustomCssBundle | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const shared = typeof rec.shared === 'string' ? sanitizeCustomCss(rec.shared) : '';
  const sidebar = typeof rec.sidebar === 'string' ? sanitizeCustomCss(rec.sidebar) : '';
  const turnBar = typeof rec.turnBar === 'string' ? sanitizeCustomCss(rec.turnBar) : '';
  if (!shared && !sidebar && !turnBar) return undefined;
  return {
    ...(shared ? { shared } : {}),
    ...(sidebar ? { sidebar } : {}),
    ...(turnBar ? { turnBar } : {}),
  };
}

function combineBundleForTarget(
  bundle: CustomCssBundle | undefined,
  target: 'sidebar' | 'turnBar',
): string {
  if (!bundle) return '';
  const parts = [
    sanitizeCustomCss(bundle.shared),
    sanitizeCustomCss(target === 'sidebar' ? bundle.sidebar : bundle.turnBar),
  ].filter(Boolean);
  return parts.join('\n\n');
}

export function wrapInCssLayer(
  layerName: 'agy-preset' | 'agy-card' | 'agy-user-global',
  rawCss: string,
): string {
  const clean = sanitizeCustomCss(rawCss);
  if (!clean) return '';
  return `@layer ${layerName} {\n${clean}\n}`;
}

export function normalizeThemePreset(raw: unknown): BuiltinThemeId {
  if (raw === 'dark-ink' || raw === 'warm-paper' || raw === 'clean-light' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

/**
 * Resolve the effective 3-layer CSS (`agy-preset` < `agy-card` < `agy-user-global`)
 * for either the Sidebar Reader (`sidebar`) or Inline Turn Bar (`turnBar`).
 * Respects `customCssSafeMode`, `allowPresetCss`, and `allowCardCss`.
 */
export function resolveEffectiveCustomCss(params: {
  config: GlobalConfig;
  preset?: PresetProfile | null;
  card?: CharacterCardData | null;
  target: 'sidebar' | 'turnBar';
}): ResolvedCustomCssPayload {
  const { config, preset, card, target } = params;
  const themePreset = normalizeThemePreset(config.themePreset);
  const safeMode = Boolean(config.customCssSafeMode);

  if (safeMode) {
    return {
      themePreset,
      safeMode: true,
      presetCss: '',
      cardCss: '',
      globalCss: '',
      hasAnyCustomCss: false,
    };
  }

  const presetCss =
    config.allowPresetCss !== false
      ? wrapInCssLayer('agy-preset', combineBundleForTarget(preset?.customCss, target))
      : '';
  const cardCss =
    config.allowCardCss !== false
      ? wrapInCssLayer('agy-card', combineBundleForTarget(card?.customCss, target))
      : '';
  const globalCss = wrapInCssLayer(
    'agy-user-global',
    combineBundleForTarget(config.customCss, target),
  );

  return {
    themePreset,
    safeMode: false,
    presetCss,
    cardCss,
    globalCss,
    hasAnyCustomCss: Boolean(presetCss || cardCss || globalCss),
  };
}
