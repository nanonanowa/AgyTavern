import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOWED_IMAGE_DOMAINS,
  MAX_CSS_LAYER_CHARS,
  normalizeOriginPattern,
  resolveAllowedImageDomains,
  resolveEffectiveCustomCss,
  sanitizeCustomCss,
} from '../src/shared/css-engine.js';
import {
  buildHostThemePluginFiles,
  getHostThemePluginStatus,
  installOrSyncHostThemePlugin,
  uninstallHostThemePlugin,
} from '../src/shared/host-theme-plugin.js';
import {
  computeContrastRatio,
  looksLikeRichHtml,
  parseCssColorToRgb,
  resolveHostAccentTokens,
  sanitizeRichHtmlForPanel,
  syncHostThemeContext,
} from '../src/ui/html-panel.js';
import { splitTextByQuery } from '../src/ui/reader-search.js';
import { syncSidecarHostTheme } from '../src/ui/host-transport.js';
import { DEFAULT_CONFIG } from '../src/shared/storage.js';
import type { CharacterCardData, PresetProfile } from '../src/shared/types.js';

describe('Phase 2: CSS Engine, Image CDN Allowlist & HTML Panel Sanitizer', () => {
  it('validates and merges default + user image CDN origin patterns', () => {
    expect(normalizeOriginPattern('img.example.com/foo/bar.png')).toBe('https://img.example.com');
    expect(normalizeOriginPattern('https://*.my-cdn.net:8443/assets')).toBe('https://*.my-cdn.net:8443');
    expect(normalizeOriginPattern('http://localhost:8080')).toBeNull(); // no dot
    expect(normalizeOriginPattern('javascript:alert(1)')).toBeNull();
    expect(normalizeOriginPattern('https://*')).toBeNull();

    const merged = resolveAllowedImageDomains([
      'https://i.imgur.com/abc',
      'https://files.catbox.moe', // duplicate of built-in
      'bad input',
    ]);
    for (const def of DEFAULT_ALLOWED_IMAGE_DOMAINS) {
      expect(merged).toContain(def);
    }
    expect(merged).toContain('https://i.imgur.com');
    expect(merged.filter((d) => d === 'https://files.catbox.moe')).toHaveLength(1);
  });

  it('sanitizes custom CSS breakout attempts and caps oversized payloads', () => {
    const dirty = '@charset "UTF-8";\n.prose { color: red; }</STYLE><script>alert(1)</script>';
    const clean = sanitizeCustomCss(dirty);
    expect(clean).not.toMatch(/<\/style/i);
    expect(clean).not.toMatch(/@charset/i);
    expect(clean).toContain('.prose { color: red; }');

    const huge = 'a'.repeat(MAX_CSS_LAYER_CHARS + 5000);
    expect(sanitizeCustomCss(huge).length).toBe(MAX_CSS_LAYER_CHARS);
  });

  it('resolves 3-layer CSS with target routing, toggles, and Safe Mode kill-switch', () => {
    const preset: PresetProfile = {
      id: 'p1',
      name: 'Preset',
      importedAt: '2026-01-01T00:00:00.000Z',
      personaRolePrompt: '',
      modules: [],
      outputContractTheater: '',
      outputContractChat: '',
      customCss: {
        shared: ':root { --accent: #aaa; }',
        sidebar: '.floor-card { border-radius: 16px; }',
        turnBar: '.tb-wrap { border-radius: 14px; }',
      },
    };
    const card: CharacterCardData = {
      id: 'c1',
      name: 'Card',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-01-01T00:00:00.000Z',
      customCss: {
        sidebar: '.prose { letter-spacing: 0.03em; }',
      },
    };

    const sidebarRes = resolveEffectiveCustomCss({
      config: {
        ...DEFAULT_CONFIG,
        themePreset: 'warm-paper',
        customCss: { shared: ':root { --accent: #111; }' },
      },
      preset,
      card,
      target: 'sidebar',
    });
    expect(sidebarRes.themePreset).toBe('warm-paper');
    expect(sidebarRes.hasAnyCustomCss).toBe(true);
    expect(sidebarRes.presetCss).toContain('@layer agy-preset');
    expect(sidebarRes.presetCss).toContain('.floor-card');
    expect(sidebarRes.presetCss).not.toContain('.tb-wrap');
    expect(sidebarRes.cardCss).toContain('@layer agy-card');
    expect(sidebarRes.globalCss).toContain('@layer agy-user-global');

    // Turn bar gets turnBar CSS, not sidebar CSS
    const tbRes = resolveEffectiveCustomCss({
      config: { ...DEFAULT_CONFIG, allowCardCss: false },
      preset,
      card,
      target: 'turnBar',
    });
    expect(tbRes.presetCss).toContain('.tb-wrap');
    expect(tbRes.presetCss).not.toContain('.floor-card');
    expect(tbRes.cardCss).toBe('');

    // Safe mode wipes all 3 layers immediately
    const safeRes = resolveEffectiveCustomCss({
      config: {
        ...DEFAULT_CONFIG,
        customCssSafeMode: true,
        customCss: { shared: 'body { display: none; }' },
      },
      preset,
      card,
      target: 'sidebar',
    });
    expect(safeRes.safeMode).toBe(true);
    expect(safeRes.hasAnyCustomCss).toBe(false);
    expect(safeRes.globalCss).toBe('');
    expect(safeRes.presetCss).toBe('');
    expect(safeRes.cardCss).toBe('');
  });

  it('detects rich HTML panels and strips scripts/event handlers while preserving style & layout', () => {
    expect(looksLikeRichHtml('纯文本 **Markdown** 内容')).toBe(false);
    expect(looksLikeRichHtml('<style>.hud{color:gold}</style><div class="hud">HP 90/100</div>')).toBe(true);

    const raw = [
      '<style>.hud { border: 1px solid gold; }</style>',
      '<div class="hud" onclick="alert(1)" onmouseover=\'evil()\'>',
      '  <img src="https://files.catbox.moe/a.png" onerror="steal()" />',
      '  <a href="javascript:alert(2)">bad link</a>',
      '  <script>window.pwn = true;</script>',
      '  <iframe src="https://evil.example"></iframe>',
      '  <span>好感度：85</span>',
      '</div>',
    ].join('\n');

    const safe = sanitizeRichHtmlForPanel(raw);
    expect(safe).toContain('<style>.hud { border: 1px solid gold; }</style>');
    expect(safe).toContain('https://files.catbox.moe/a.png');
    expect(safe).toContain('好感度：85');
    expect(safe).not.toMatch(/<script/i);
    expect(safe).not.toMatch(/<iframe/i);
    expect(safe).not.toMatch(/onclick|onmouseover|onerror/i);
    expect(safe).not.toMatch(/javascript:/i);
  });

  it('parses host CSS colors (#hex, rgb, hsl, oklch) and derives WCAG-readable accent tokens', () => {
    expect(parseCssColorToRgb('#abc')).toEqual({ r: 170, g: 187, b: 204, a: 1 });
    expect(parseCssColorToRgb('#7aa2f780')?.r).toBe(122);
    expect(parseCssColorToRgb('#7aa2f780')?.a).toBeCloseTo(128 / 255, 2);
    expect(parseCssColorToRgb('rgb(52, 102, 204)')).toEqual({ r: 52, g: 102, b: 204, a: 1 });
    expect(parseCssColorToRgb('hsl(220 60% 50% / 80%)')?.a).toBeCloseTo(0.8, 2);
    const oklchBlue = parseCssColorToRgb('oklch(0.68 0.14 255)');
    expect(oklchBlue).not.toBeNull();
    expect(oklchBlue!.b).toBeGreaterThan(oklchBlue!.r);

    // Cold dark theme (Tokyo Night style): bright pastel blue gets dark contrast text
    const tokyo = resolveHostAccentTokens(
      {
        '--color-background-primary': '#1a1b26',
        '--color-background-secondary': '#24283b',
        '--color-ring-primary': 'rgba(122, 162, 247, 0.5)',
      },
      'dark',
    );
    expect(tokyo).toEqual({ accent: '#7aa2f7', accentContrast: '#111113' });

    // Light theme with deep saturated blue primary: gets crisp white contrast text
    const royal = resolveHostAccentTokens(
      {
        '--color-background-primary': '#f5f7fa',
        '--color-background-secondary': '#ffffff',
        '--color-ring-primary': '#2c5cc5',
      },
      'light',
    );
    expect(royal).toEqual({ accent: '#2c5cc5', accentContrast: '#ffffff' });

    // Low-contrast / ultra-faint ring is skipped in favor of --color-text-info
    const fallbackToInfo = resolveHostAccentTokens(
      {
        '--color-background-primary': '#171513',
        '--color-ring-primary': 'rgba(255, 255, 255, 0.08)',
        '--color-text-info': '#88c0d0',
      },
      'dark',
    );
    expect(fallbackToInfo).toEqual({ accent: '#88c0d0', accentContrast: '#111113' });
  });

  it('syncs host theme variables cleanly and scrubs stale keys across live theme switches', () => {
    const attrs = new Map<string, string>();
    const props = new Map<string, string>();
    const appendedHeadEls: Array<{ id: string; textContent: string }> = [];
    const mockDoc = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        style: {
          colorScheme: 'dark',
          setProperty: (k: string, v: string) => props.set(k, v),
          removeProperty: (k: string) => props.delete(k),
        },
      },
      getElementById: (id: string) => appendedHeadEls.find((e) => e.id === id) ?? null,
      createElement: () => ({ id: '', textContent: '' }),
      head: {
        appendChild: (el: { id: string; textContent: string }) => appendedHeadEls.push(el),
      },
    } as unknown as Document;

    syncHostThemeContext(mockDoc, {
      theme: 'dark',
      styles: {
        variables: {
          '--color-background-primary': '#1e1e2e',
          '--color-ring-primary': '#cba6f7',
          '--color-text-warning': '#f9e2af',
        },
        css: { fonts: '@font-face { font-family: "Test"; }' },
      },
    });
    expect(attrs.get('data-theme')).toBe('dark');
    expect(props.get('--agy-host-accent')).toBe('#cba6f7');
    expect(props.get('--color-text-warning')).toBe('#f9e2af');
    expect(appendedHeadEls).toHaveLength(1);

    // Switch to a light theme that omits --color-text-warning while user pinned warm-paper
    attrs.set('data-agy-theme', 'warm-paper');
    syncHostThemeContext(mockDoc, {
      theme: 'light',
      styles: {
        variables: {
          '--color-background-primary': '#ffffff',
          '--color-ring-primary': '#2c5cc5',
        },
      },
    });
    expect(attrs.get('data-theme')).toBe('light');
    expect(props.has('--color-text-warning')).toBe(false);
    expect(props.get('--agy-host-accent')).toBe('#2c5cc5');
    expect(props.get('--agy-host-accent-contrast')).toBe('#ffffff');
    expect(mockDoc.documentElement.style.colorScheme).toBe('light');
  });

  it('builds WCAG-AA compliant companion Antigravity theme plugin files and installs/uninstalls cleanly', () => {
    const files = buildHostThemePluginFiles('0.3.0');
    const reservedLabels = new Set([
      'Default',
      'Catppuccin',
      'Everforest',
      'Gruvbox Material',
      'Default Light',
      'Legacy Light',
      'One Light',
      'Solarized Light',
      'Default Dark',
      'Legacy Dark',
      'Dracula',
      'Monokai',
      'Nord',
      'One Dark Pro',
      'Solarized Dark',
      'Tokyo Night',
      'Vesper',
    ]);

    const themeEntries = Object.entries(files).filter(([k]) => k.startsWith('themes/') && k.endsWith('.json'));
    expect(themeEntries.length).toBe(5);

    for (const [relPath, rawJson] of themeEntries) {
      const theme = JSON.parse(rawJson) as {
        id: string;
        label: string;
        mode: 'dark' | 'light';
        seeds: Record<string, string>;
        syntax: Record<string, string>;
        wallpapers?: Record<string, { src: string; opacity?: number }>;
      };
      expect(reservedLabels.has(theme.label)).toBe(false);

      // Core seeds must be strictly opaque #rrggbb
      for (const coreKey of ['background', 'foreground', 'primary', 'primaryForeground', 'codeForeground']) {
        expect(theme.seeds[coreKey], `${relPath}:${coreKey}`).toMatch(/^#[0-9a-fA-F]{6}$/);
      }

      const bg = parseCssColorToRgb(theme.seeds.background)!;
      const card = parseCssColorToRgb(theme.seeds.card)!;
      const fg = parseCssColorToRgb(theme.seeds.foreground)!;
      const pri = parseCssColorToRgb(theme.seeds.primary)!;
      const priFg = parseCssColorToRgb(theme.seeds.primaryForeground)!;

      // WCAG AA >= 4.5:1 for body & primary control text
      expect(computeContrastRatio(fg, bg), `${relPath}:fg/bg`).toBeGreaterThanOrEqual(4.5);
      expect(computeContrastRatio(fg, card), `${relPath}:fg/card`).toBeGreaterThanOrEqual(4.5);
      expect(computeContrastRatio(priFg, pri), `${relPath}:priFg/pri`).toBeGreaterThanOrEqual(4.5);

      // WCAG AA >= 3.0:1 for inline code, links, status badges & comments over background and card
      for (const [tokName, hex] of [
        ['codeForeground', theme.seeds.codeForeground],
        ['link', theme.seeds.link],
        ['success', theme.seeds.success],
        ['warning', theme.seeds.warning],
        ['error', theme.seeds.error],
        ['syntax.comment', theme.syntax.comment],
      ] as const) {
        const c = parseCssColorToRgb(hex)!;
        expect(computeContrastRatio(c, bg), `${relPath}:${tokName}/bg`).toBeGreaterThanOrEqual(3.0);
        expect(computeContrastRatio(c, card), `${relPath}:${tokName}/card`).toBeGreaterThanOrEqual(3.0);
      }

      if (theme.wallpapers) {
        for (const [surface, wp] of Object.entries(theme.wallpapers)) {
          const svg = files[wp.src];
          expect(svg, `${relPath}:${surface}:${wp.src}`).toBeDefined();
          expect(Buffer.byteLength(svg, 'utf8')).toBeLessThanOrEqual(512 * 1024);
          expect(svg.trimStart().startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
          expect(svg).not.toMatch(/<!DOCTYPE|<script/i);
        }
      }
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-theme-test-'));
    try {
      expect(getHostThemePluginStatus({ pluginsRootDir: tmpRoot }).installed).toBe(false);
      const installed = installOrSyncHostThemePlugin({ pluginsRootDir: tmpRoot, bundleVersion: '0.3.0' });
      expect(installed.installed).toBe(true);
      expect(installed.upToDate).toBe(true);
      expect(fs.existsSync(path.join(installed.targetDir, 'plugin.json'))).toBe(true);
      expect(uninstallHostThemePlugin({ pluginsRootDir: tmpRoot })).toBe(true);
      expect(getHostThemePluginStatus({ pluginsRootDir: tmpRoot }).installed).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('splits text case-insensitively into exact highlight segments for line-level search', () => {
    expect(splitTextByQuery('声乐唱功 1d100 → 4 【大失败】破音，全场大失败！', '大失败')).toEqual([
      { text: '声乐唱功 1d100 → 4 【', hit: false },
      { text: '大失败', hit: true },
      { text: '】破音，全场', hit: false },
      { text: '大失败', hit: true },
      { text: '！', hit: false },
    ]);

    expect(splitTextByQuery('Critical Fail on d100: FAIL!', 'fail')).toEqual([
      { text: 'Critical ', hit: false },
      { text: 'Fail', hit: true },
      { text: ' on d100: ', hit: false },
      { text: 'FAIL', hit: true },
      { text: '!', hit: false },
    ]);

    expect(splitTextByQuery('没有任何匹配文本', '')).toEqual([{ text: '没有任何匹配文本', hit: false }]);
  });

  it('prevents styles.css :root --accent from colliding with shadcn --accent in syncSidecarHostTheme', () => {
    const inlineProps = new Map<string, string>([
      ['--background', '#16161e'],
      ['--foreground', '#c0caf5'],
      ['--card', '#1a1b26'],
      ['--muted', '#24283b'],
      ['--primary', '#7aa2f7'],
      ['--primary-foreground', '#15161e'],
    ]);
    // Simulate styles.css defining `:root { --accent: #d9a86c }` while host theme omitted `--secondary` & `--accent`
    const computedProps = new Map<string, string>([
      ...inlineProps.entries(),
      ['--accent', '#d9a86c'],
    ]);
    const attrs = new Map<string, string>();

    const origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      getComputedStyle: (el: { __isProbe?: boolean }) => {
        if (el && el.__isProbe) return { color: 'rgb(22, 22, 30)' };
        return {
          getPropertyValue: (k: string) => computedProps.get(k) || '',
        };
      },
    };

    try {
      const mockDoc = {
        body: {
          style: { removeProperty: () => {} },
        },
        documentElement: {
          appendChild: () => {},
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          style: {
            colorScheme: 'dark',
            getPropertyValue: (k: string) => inlineProps.get(k) || '',
            setProperty: (k: string, v: string) => inlineProps.set(k, v),
            removeProperty: (k: string) => inlineProps.delete(k),
          },
        },
        getElementById: () => null,
        createElement: () => ({
          __isProbe: true,
          style: { cssText: '' },
          remove: () => {},
        }),
        head: { appendChild: () => {} },
      } as unknown as Document;

      syncSidecarHostTheme(mockDoc);

      // Must use `--muted` (#24283b), NEVER AgyTavern's bright gold `--accent` (#d9a86c)!
      expect(inlineProps.get('--color-background-tertiary')).toBe('#24283b');
      expect(inlineProps.get('--color-background-primary')).toBe('#16161e');
      expect(inlineProps.get('--color-ring-primary')).toBe('#7aa2f7');
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
    }
  });
});
