import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOWED_IMAGE_DOMAINS,
  MAX_CSS_LAYER_CHARS,
  normalizeOriginPattern,
  resolveAllowedImageDomains,
  resolveEffectiveCustomCss,
  sanitizeCustomCss,
} from '../src/shared/css-engine.js';
import { looksLikeRichHtml, sanitizeRichHtmlForPanel } from '../src/ui/html-panel.js';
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
});
