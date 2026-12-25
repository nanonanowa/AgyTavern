import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGY_TAVERN_VERSION } from './types.js';

export const HOST_THEME_PLUGIN_DIR_NAME = 'agy-tavern-themes';
export const HOST_THEME_PLUGIN_MANIFEST_NAME = 'agy-tavern-themes';

export interface HostThemePresetSummary {
  label: string;
  modes: Array<'dark' | 'light'>;
  hasWallpaper: boolean;
  desc: string;
}

export interface HostThemePluginStatus {
  installed: boolean;
  installedVersion: string | null;
  bundleVersion: string;
  upToDate: boolean;
  pluginDirName: string;
  targetDir: string;
  presets: HostThemePresetSummary[];
}

export const HOST_THEME_PRESET_SUMMARIES: HostThemePresetSummary[] = [
  {
    label: 'AgyTavern',
    modes: ['dark', 'light'],
    hasWallpaper: true,
    desc: '墨夜酒馆 (Dark) / 暖纸书卷 (Light) 双模式护眼配色 + 低干扰书页边栏暗纹壁纸',
  },
  {
    label: 'AgyTavern Pure',
    modes: ['dark', 'light'],
    hasWallpaper: false,
    desc: '墨夜酒馆 (Dark) / 暖纸书卷 (Light) 纯净无壁纸版',
  },
  {
    label: 'AgyTavern Clean Light',
    modes: ['light'],
    hasWallpaper: false,
    desc: '极简浅白护眼阅读配色（与侧边栏「极简浅白」一致）',
  },
];

/**
 * Resolve Antigravity's global plugins directory (`~/.gemini/config/plugins` by default,
 * honoring `ANTIGRAVITY_GEMINI_DIR` / `ANTIGRAVITY_CONFIG_REL_DIR` when present).
 */
export function getDefaultGlobalPluginsRoot(homeDir?: string): string {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_GEMINI_DIR.trim())
    : path.join(homeDir || os.homedir(), '.gemini');
  const configRel = process.env.ANTIGRAVITY_CONFIG_REL_DIR?.trim() || 'config';
  return path.join(geminiDir, configRel, 'plugins');
}

const THEME_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <rect x="14" y="14" width="100" height="100" rx="22" fill="#211E1B" stroke="#D9A86C" stroke-width="4"/>
  <path d="M36 44h56c4 0 7 3 7 7v34c0 4-3 7-7 7H36c-4 0-7-3-7-7V51c0-4 3-7 7-7z" fill="#F4EDE1"/>
  <path d="M64 44h28c4 0 7 3 7 7v34c0 4-3 7-7 7H64V44z" fill="#2B2622"/>
  <line x1="64" y1="44" x2="64" y2="92" stroke="#D9A86C" stroke-width="3"/>
  <path d="M39 56h17M39 66h15M39 76h17" stroke="#8C5618" stroke-width="3" stroke-linecap="round"/>
  <path d="M72 56h17M72 66h15M72 76h13" stroke="#D9A86C" stroke-width="3" stroke-linecap="round"/>
  <circle cx="96" cy="33" r="11" fill="#D9A86C"/>
  <path d="M96 26.5l2 4.5 4.5 2-4.5 2-2 4.5-2-4.5-4.5-2 4.5-2z" fill="#171513"/>
</svg>
`;

const INK_HOME_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="amberGlow" cx="50%" cy="28%" r="58%">
      <stop offset="0%" stop-color="#d9a86c" stop-opacity="0.18"/>
      <stop offset="48%" stop-color="#8c5e2a" stop-opacity="0.07"/>
      <stop offset="100%" stop-color="#171513" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="sideLamp" cx="84%" cy="18%" r="42%">
      <stop offset="0%" stop-color="#f0cfa0" stop-opacity="0.11"/>
      <stop offset="100%" stop-color="#171513" stop-opacity="0"/>
    </radialGradient>
    <style>
      .mote { animation: breathe 9s ease-in-out infinite; }
      .mote-slow { animation: breathe 13s ease-in-out infinite 2.5s; }
      @keyframes breathe {
        0%, 100% { opacity: 0.22; }
        50% { opacity: 0.58; }
      }
      @media (prefers-reduced-motion: reduce) {
        .mote, .mote-slow { animation: none !important; opacity: 0.35; }
      }
    </style>
  </defs>
  <rect width="1600" height="1000" fill="#171513"/>
  <rect width="1600" height="1000" fill="url(#amberGlow)"/>
  <rect width="1600" height="1000" fill="url(#sideLamp)"/>
  <g fill="none" stroke="#d9a86c" stroke-opacity="0.11">
    <circle cx="800" cy="280" r="240" stroke-width="1"/>
    <circle cx="800" cy="280" r="360" stroke-width="0.8" stroke-dasharray="4 10"/>
    <circle cx="800" cy="280" r="490" stroke-width="0.7" stroke-opacity="0.07"/>
    <line x1="260" y1="280" x2="1340" y2="280" stroke-width="0.7" stroke-opacity="0.08"/>
  </g>
  <g fill="#f0cfa0">
    <circle class="mote" cx="390" cy="190" r="1.8"/>
    <circle class="mote-slow" cx="530" cy="120" r="1.4"/>
    <circle class="mote" cx="1080" cy="165" r="2"/>
    <circle class="mote-slow" cx="1230" cy="240" r="1.5"/>
    <circle class="mote" cx="690" cy="95" r="1.3"/>
    <circle class="mote-slow" cx="935" cy="110" r="1.6"/>
  </g>
</svg>
`;

const INK_CHAT_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1200" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="topLeftCandle" cx="6%" cy="8%" r="46%">
      <stop offset="0%" stop-color="#d9a86c" stop-opacity="0.10"/>
      <stop offset="60%" stop-color="#7c5324" stop-opacity="0.03"/>
      <stop offset="100%" stop-color="#171513" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="bottomRightCandle" cx="94%" cy="92%" r="48%">
      <stop offset="0%" stop-color="#d9a86c" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#171513" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1600" height="1200" fill="#171513"/>
  <rect width="1600" height="1200" fill="url(#topLeftCandle)"/>
  <rect width="1600" height="1200" fill="url(#bottomRightCandle)"/>
</svg>
`;

const INK_COLUMN_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1200" preserveAspectRatio="none">
  <line x1="12" y1="36" x2="12" y2="1164" stroke="#d9a86c" stroke-opacity="0.13" stroke-width="1" vector-effect="non-scaling-stroke"/>
  <line x1="17" y1="64" x2="17" y2="1136" stroke="#d9a86c" stroke-opacity="0.06" stroke-width="1" vector-effect="non-scaling-stroke"/>
  <line x1="988" y1="36" x2="988" y2="1164" stroke="#d9a86c" stroke-opacity="0.13" stroke-width="1" vector-effect="non-scaling-stroke"/>
  <line x1="983" y1="64" x2="983" y2="1136" stroke="#d9a86c" stroke-opacity="0.06" stroke-width="1" vector-effect="non-scaling-stroke"/>
</svg>
`;

const PAPER_HOME_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="sunWarmth" cx="50%" cy="24%" r="60%">
      <stop offset="0%" stop-color="#fffdf8" stop-opacity="0.88"/>
      <stop offset="52%" stop-color="#efe3cf" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="#f4ede1" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="amberRim" cx="18%" cy="14%" r="44%">
      <stop offset="0%" stop-color="#c98b42" stop-opacity="0.11"/>
      <stop offset="100%" stop-color="#f4ede1" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1600" height="1000" fill="#f4ede1"/>
  <rect width="1600" height="1000" fill="url(#sunWarmth)"/>
  <rect width="1600" height="1000" fill="url(#amberRim)"/>
  <g fill="none" stroke="#8c5618" stroke-opacity="0.11">
    <circle cx="800" cy="270" r="235" stroke-width="1"/>
    <circle cx="800" cy="270" r="355" stroke-width="0.8" stroke-dasharray="3 9"/>
    <line x1="290" y1="270" x2="1310" y2="270" stroke-width="0.7" stroke-opacity="0.08"/>
  </g>
</svg>
`;

const PAPER_CHAT_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1200" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="pageCenter" cx="50%" cy="45%" r="62%">
      <stop offset="0%" stop-color="#fbf7ef" stop-opacity="0.55"/>
      <stop offset="72%" stop-color="#f4ede1" stop-opacity="0.15"/>
      <stop offset="100%" stop-color="#e8dcc8" stop-opacity="0.32"/>
    </radialGradient>
  </defs>
  <rect width="1600" height="1200" fill="#f4ede1"/>
  <rect width="1600" height="1200" fill="url(#pageCenter)"/>
</svg>
`;

const PAPER_COLUMN_WALLPAPER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1200" preserveAspectRatio="none">
  <line x1="12" y1="36" x2="12" y2="1164" stroke="#8c5618" stroke-opacity="0.14" stroke-width="1" vector-effect="non-scaling-stroke"/>
  <line x1="17" y1="64" x2="17" y2="1136" stroke="#8c5618" stroke-opacity="0.07" stroke-width="1" vector-effect="non-scaling-stroke"/>
  <line x1="988" y1="36" x2="988" y2="1164" stroke="#8c5618" stroke-opacity="0.14" stroke-width="1" vector-effect="non-scaling-stroke"/>
  <line x1="983" y1="64" x2="983" y2="1136" stroke="#8c5618" stroke-opacity="0.07" stroke-width="1" vector-effect="non-scaling-stroke"/>
</svg>
`;

const DARK_INK_SEEDS = {
  background: '#171513',
  foreground: '#ede6db',
  primary: '#d9a86c',
  primaryForeground: '#1c1610',
  codeForeground: '#f0cfa0',
  sidebar: '#13110f',
  sidebarStrong: '#0f0d0c',
  card: '#211e1b',
  cardStrong: '#282420',
  homeGlow: '#d9a86c24',
  border: '#d9a86c2e',
  borderStrong: '#d9a86c4d',
  cardBorder: '#d9a86c38',
  cardBorderStrong: '#d9a86c57',
  link: '#e4b980',
  success: '#81c784',
  warning: '#ffb74d',
  error: '#ef8a8a',
};

const DARK_INK_SYNTAX = {
  comment: '#9c9184',
  punctuation: '#b8aea0',
  property: '#e5c08d',
  deleted: '#ef8a8a',
  inserted: '#97d39a',
  tag: '#e09f7d',
  constant: '#e8b574',
  number: '#e8b574',
  string: '#b6cfa4',
  attrName: '#dfc196',
  builtin: '#d7b48a',
  operator: '#c9bfb2',
  variable: '#ede6db',
  attrValue: '#b6cfa4',
  keyword: '#e3a57e',
  function: '#efd09e',
  className: '#ecc792',
  regex: '#d9b26f',
};

const WARM_PAPER_SEEDS = {
  background: '#f4ede1',
  foreground: '#2c241b',
  primary: '#8c5618',
  primaryForeground: '#fffdf8',
  codeForeground: '#6e3f0d',
  sidebar: '#ece3d3',
  sidebarStrong: '#e4d9c5',
  card: '#fbf7ef',
  cardStrong: '#ffffff',
  homeGlow: '#9a62201f',
  border: '#8c561829',
  borderStrong: '#8c561847',
  cardBorder: '#8c561833',
  cardBorderStrong: '#8c561852',
  link: '#844e12',
  success: '#236b29',
  warning: '#8f5000',
  error: '#b3261e',
};

const WARM_PAPER_SYNTAX = {
  comment: '#756655',
  punctuation: '#665848',
  property: '#7c4710',
  deleted: '#b3261e',
  inserted: '#236b29',
  tag: '#8f3d24',
  constant: '#844e12',
  number: '#844e12',
  string: '#2f6331',
  attrName: '#7c4710',
  builtin: '#6e3f0d',
  operator: '#5e5040',
  variable: '#2c241b',
  attrValue: '#2f6331',
  keyword: '#8b3a2b',
  function: '#704214',
  className: '#7a4912',
  regex: '#7c520a',
};

const CLEAN_LIGHT_SEEDS = {
  background: '#f5f7fa',
  foreground: '#1f242c',
  primary: '#2c5cc5',
  primaryForeground: '#ffffff',
  codeForeground: '#1d4499',
  sidebar: '#eef1f6',
  sidebarStrong: '#e5eaf2',
  card: '#ffffff',
  cardStrong: '#ffffff',
  homeGlow: '#3466cc1a',
  border: '#1f242c1f',
  borderStrong: '#1f242c38',
  cardBorder: '#1f242c24',
  cardBorderStrong: '#1f242c3d',
  link: '#2554ba',
  success: '#1e6f30',
  warning: '#8c5100',
  error: '#b9251e',
};

const CLEAN_LIGHT_SYNTAX = {
  comment: '#5d6675',
  punctuation: '#4f5969',
  property: '#1e50a2',
  deleted: '#b9251e',
  inserted: '#1e6f30',
  tag: '#9a3412',
  constant: '#7c3aed',
  number: '#1d4ed8',
  string: '#1e6f30',
  attrName: '#1e50a2',
  builtin: '#0f5e78',
  operator: '#475569',
  variable: '#1f242c',
  attrValue: '#1e6f30',
  keyword: '#7e22ce',
  function: '#1d4ed8',
  className: '#0f5e78',
  regex: '#8c5100',
};

/**
 * Deterministically build all files for the zero-code `agy-tavern-themes` Antigravity Theme Plugin.
 * Contains zero hooks, zero skills, zero rules, and zero MCP servers so it adds zero prompt tokens.
 */
export function buildHostThemePluginFiles(version = AGY_TAVERN_VERSION): Record<string, string> {
  const manifest = {
    name: HOST_THEME_PLUGIN_MANIFEST_NAME,
    displayName: 'AgyTavern Themes',
    version,
    description:
      'Companion Dark Ink and Warm Paper reading themes and ambient book-margin wallpapers for AgyTavern in Antigravity Desktop.',
    logo: 'assets/logo.svg',
  };

  const darkWithWallpaper = {
    id: '01-agytavern-dark',
    label: 'AgyTavern',
    mode: 'dark',
    seeds: DARK_INK_SEEDS,
    syntax: DARK_INK_SYNTAX,
    wallpapers: {
      home: {
        src: 'assets/ink-home.svg',
        rendering: 'auto',
        opacity: 1,
      },
      chat: {
        src: 'assets/ink-chat.svg',
        rendering: 'auto',
        opacity: 0.9,
      },
      chatColumn: {
        src: 'assets/ink-column.svg',
        rendering: 'auto',
        opacity: 0.85,
      },
    },
  };

  const lightWithWallpaper = {
    id: '02-agytavern-light',
    label: 'AgyTavern',
    mode: 'light',
    seeds: WARM_PAPER_SEEDS,
    syntax: WARM_PAPER_SYNTAX,
    wallpapers: {
      home: {
        src: 'assets/paper-home.svg',
        rendering: 'auto',
        opacity: 1,
      },
      chat: {
        src: 'assets/paper-chat.svg',
        rendering: 'auto',
        opacity: 0.85,
      },
      chatColumn: {
        src: 'assets/paper-column.svg',
        rendering: 'auto',
        opacity: 0.85,
      },
    },
  };

  const darkPure = {
    id: '03-agytavern-pure-dark',
    label: 'AgyTavern Pure',
    mode: 'dark',
    seeds: DARK_INK_SEEDS,
    syntax: DARK_INK_SYNTAX,
  };

  const lightPure = {
    id: '04-agytavern-pure-light',
    label: 'AgyTavern Pure',
    mode: 'light',
    seeds: WARM_PAPER_SEEDS,
    syntax: WARM_PAPER_SYNTAX,
  };

  const cleanLight = {
    id: '05-agytavern-clean-light',
    label: 'AgyTavern Clean Light',
    mode: 'light',
    seeds: CLEAN_LIGHT_SEEDS,
    syntax: CLEAN_LIGHT_SYNTAX,
  };

  const readme = [
    '# AgyTavern Themes',
    '',
    'AgyTavern 配套 Antigravity Desktop 宿主沉浸阅读主题包（零 Hook、零 Skill、零 Token 开销）。',
    '',
    '## 包含主题预设（`Settings > Appearance > Preset`）',
    '',
    '- **`AgyTavern`**（同时支持 Dark 墨夜酒馆 + Light 暖纸书卷）：护眼长文阅读色板 + 低干扰书页边栏暗纹壁纸',
    '- **`AgyTavern Pure`**（同时支持 Dark + Light）：纯净无壁纸版墨夜酒馆 / 暖纸书卷',
    '- **`AgyTavern Clean Light`**（Light）：清爽白底 + 蔚蓝强调色',
    '',
    '将 AgyTavern 右侧阅读器外观设为 **「跟随宿主」** 后，左侧主对话区与右侧阅读器即可完全统一配色。',
    '',
  ].join('\n');

  const toJson = (obj: unknown) => JSON.stringify(obj, null, 2) + '\n';

  return {
    'plugin.json': toJson(manifest),
    'README.md': readme,
    'assets/logo.svg': THEME_LOGO_SVG,
    'assets/ink-home.svg': INK_HOME_WALLPAPER_SVG,
    'assets/ink-chat.svg': INK_CHAT_WALLPAPER_SVG,
    'assets/ink-column.svg': INK_COLUMN_WALLPAPER_SVG,
    'assets/paper-home.svg': PAPER_HOME_WALLPAPER_SVG,
    'assets/paper-chat.svg': PAPER_CHAT_WALLPAPER_SVG,
    'assets/paper-column.svg': PAPER_COLUMN_WALLPAPER_SVG,
    'themes/01-agytavern-dark.json': toJson(darkWithWallpaper),
    'themes/02-agytavern-light.json': toJson(lightWithWallpaper),
    'themes/03-agytavern-pure-dark.json': toJson(darkPure),
    'themes/04-agytavern-pure-light.json': toJson(lightPure),
    'themes/05-agytavern-clean-light.json': toJson(cleanLight),
  };
}

/**
 * Write the complete `agy-tavern-themes` bundle cleanly to a target plugin directory.
 */
export function writeHostThemePluginDir(targetDir: string, version = AGY_TAVERN_VERSION): void {
  const files = buildHostThemePluginFiles(version);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(targetDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

export function getHostThemePluginStatus(opts?: {
  pluginsRootDir?: string;
  bundleVersion?: string;
}): HostThemePluginStatus {
  const bundleVersion = opts?.bundleVersion || AGY_TAVERN_VERSION;
  const pluginsRoot = opts?.pluginsRootDir || getDefaultGlobalPluginsRoot();
  const targetDir = path.join(pluginsRoot, HOST_THEME_PLUGIN_DIR_NAME);
  const manifestPath = path.join(targetDir, 'plugin.json');

  let installed = false;
  let installedVersion: string | null = null;
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      const themesDir = path.join(targetDir, 'themes');
      if (
        parsed &&
        typeof parsed === 'object' &&
        fs.existsSync(themesDir) &&
        fs.readdirSync(themesDir).some((f) => f.endsWith('.json'))
      ) {
        installed = true;
        installedVersion = typeof parsed.version === 'string' ? parsed.version : null;
      }
    } catch {
      installed = false;
    }
  }

  return {
    installed,
    installedVersion,
    bundleVersion,
    upToDate: Boolean(installed && installedVersion === bundleVersion),
    pluginDirName: HOST_THEME_PLUGIN_DIR_NAME,
    targetDir,
    presets: HOST_THEME_PRESET_SUMMARIES,
  };
}

export function installOrSyncHostThemePlugin(opts?: {
  pluginsRootDir?: string;
  bundleVersion?: string;
}): HostThemePluginStatus {
  const bundleVersion = opts?.bundleVersion || AGY_TAVERN_VERSION;
  const pluginsRoot = opts?.pluginsRootDir || getDefaultGlobalPluginsRoot();
  const targetDir = path.join(pluginsRoot, HOST_THEME_PLUGIN_DIR_NAME);
  writeHostThemePluginDir(targetDir, bundleVersion);
  return getHostThemePluginStatus({ pluginsRootDir: pluginsRoot, bundleVersion });
}

export function uninstallHostThemePlugin(opts?: { pluginsRootDir?: string }): boolean {
  const pluginsRoot = opts?.pluginsRootDir || getDefaultGlobalPluginsRoot();
  const targetDir = path.join(pluginsRoot, HOST_THEME_PLUGIN_DIR_NAME);
  if (!fs.existsSync(targetDir)) return false;
  fs.rmSync(targetDir, { recursive: true, force: true });
  return true;
}
