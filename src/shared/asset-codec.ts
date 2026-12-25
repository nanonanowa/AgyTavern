import fs from 'node:fs';
import path from 'node:path';
import type {
  CharacterCardData,
  CustomCssBundle,
  LorebookEntry,
  PostRegexRule,
  PreRule,
  PresetModule,
  PresetProfile,
  WorldbookData,
} from './types.js';

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export const CARD_PROSE_FILES: ReadonlyArray<readonly [keyof CharacterCardData, string]> = [
  ['description', 'description.md'],
  ['personality', 'personality.md'],
  ['scenario', 'scenario.md'],
  ['firstMessage', 'first_message.md'],
  ['messageExample', 'message_example.md'],
  ['systemPrompt', 'system_prompt.md'],
  ['postHistoryInstructions', 'post_history.md'],
  ['creatorNotes', 'creator_notes.md'],
];

export const PRESET_PROSE_FILES: ReadonlyArray<readonly [keyof PresetProfile, string]> = [
  ['personaRolePrompt', 'persona_role.md'],
  ['outputContractTheater', 'output_theater.md'],
  ['outputContractChat', 'output_chat.md'],
];

const CSS_LAYER_FILES: ReadonlyArray<readonly [keyof CustomCssBundle, string]> = [
  ['shared', 'shared.css'],
  ['sidebar', 'sidebar.css'],
  ['turnBar', 'turn-bar.css'],
];

export type WriteTextFn = (filePath: string, content: string) => void;

export function safeFileSlug(text: unknown, fallback = 'item'): string {
  let clean = String(text ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[\._-]+|[\._-]+$/g, '')
    .slice(0, 48);
  if (clean && WINDOWS_RESERVED_RE.test(clean)) {
    clean = `${clean}_${fallback}`;
  }
  return clean || fallback;
}

export function formatFrontmatterMarkdown(
  metaObj: Record<string, unknown>,
  content: string,
): string {
  const cleanMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(metaObj)) {
    if (v !== undefined) cleanMeta[k] = v;
  }
  return `---json\n${JSON.stringify(cleanMeta, null, 2)}\n---\n${String(content ?? '')}`;
}

export function parseFrontmatterMarkdown(
  rawText: string,
  filePath = '',
): { meta: Record<string, unknown>; content: string } {
  const match = /^---json\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(rawText);
  if (!match) {
    throw new Error(`Missing ---json frontmatter block: ${filePath}`);
  }
  const parsed = JSON.parse(match[1]) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Frontmatter ---json must be a JSON object: ${filePath}`);
  }
  return {
    meta: parsed as Record<string, unknown>,
    content: match[2] ?? '',
  };
}

function writeTextIfChanged(filePath: string, content: string, writeText: WriteTextFn): void {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
      return;
    }
  } catch {
    // rewrite on read failure
  }
  writeText(filePath, content);
}

function removeFileIfExists(filePath: string): void {
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
}

function removeDirIfEmpty(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  try {
    const entries = fs.readdirSync(dirPath);
    if (entries.length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
    // ignore
  }
}

function syncMarkdownDir(
  dirPath: string,
  files: Map<string, string>,
  writeText: WriteTextFn,
  removeWhenEmpty: boolean,
): void {
  if (files.size === 0) {
    if (fs.existsSync(dirPath)) {
      for (const f of fs.readdirSync(dirPath)) {
        if (f.endsWith('.md')) {
          removeFileIfExists(path.join(dirPath, f));
        }
      }
      if (removeWhenEmpty) removeDirIfEmpty(dirPath);
    }
    return;
  }

  fs.mkdirSync(dirPath, { recursive: true });
  for (const [name, content] of files.entries()) {
    writeTextIfChanged(path.join(dirPath, name), content, writeText);
  }
  for (const existing of fs.readdirSync(dirPath)) {
    if (existing.endsWith('.md') && !files.has(existing)) {
      removeFileIfExists(path.join(dirPath, existing));
    }
  }
}

function readTextSafe(filePath: string): string {
  if (!fs.existsSync(filePath)) return '';
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function readJsonObjectSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

// ---- Custom CSS (css/shared.css, css/sidebar.css, css/turn-bar.css) ----

export function writeCustomCssDir(
  assetDir: string,
  bundle: CustomCssBundle | undefined,
  writeText: WriteTextFn,
): void {
  const cssDir = path.join(assetDir, 'css');
  const expected = new Map<string, string>();
  if (bundle) {
    for (const [key, filename] of CSS_LAYER_FILES) {
      const val = typeof bundle[key] === 'string' ? bundle[key] : '';
      if (val && val.trim().length > 0) {
        expected.set(filename, val);
      }
    }
  }

  if (expected.size === 0) {
    if (fs.existsSync(cssDir)) {
      for (const [, filename] of CSS_LAYER_FILES) {
        removeFileIfExists(path.join(cssDir, filename));
      }
      removeDirIfEmpty(cssDir);
    }
    return;
  }

  fs.mkdirSync(cssDir, { recursive: true });
  for (const [filename, content] of expected.entries()) {
    writeTextIfChanged(path.join(cssDir, filename), content, writeText);
  }
  for (const [, filename] of CSS_LAYER_FILES) {
    if (!expected.has(filename)) {
      removeFileIfExists(path.join(cssDir, filename));
    }
  }
}

export function readCustomCssDir(assetDir: string): CustomCssBundle | undefined {
  const cssDir = path.join(assetDir, 'css');
  if (!fs.existsSync(cssDir)) return undefined;
  const out: CustomCssBundle = {};
  let hasAny = false;
  for (const [key, filename] of CSS_LAYER_FILES) {
    const fp = path.join(cssDir, filename);
    if (!fs.existsSync(fp)) continue;
    const content = readTextSafe(fp);
    if (content.trim().length > 0) {
      out[key] = content;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

// ---- Lorebook Entries (entries/*.md or lore/*.md) ----

export function writeLoreEntriesDir(
  dirPath: string,
  entries: LorebookEntry[] | undefined,
  writeText: WriteTextFn,
  removeWhenEmpty: boolean,
): void {
  const list = Array.isArray(entries) ? entries : [];
  const files = new Map<string, string>();
  const usedNames = new Set<string>();

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') continue;
    const { content, ...meta } = entry;
    const seq = String(i + 1).padStart(3, '0');
    const slug = safeFileSlug(
      entry.comment || (Array.isArray(entry.keys) ? entry.keys[0] : '') || entry.uid,
      `entry_${seq}`,
    );
    let filename = `${seq}_${slug}.md`;
    let dup = 2;
    while (usedNames.has(filename)) {
      filename = `${seq}_${slug}_${dup++}.md`;
    }
    usedNames.add(filename);
    files.set(filename, formatFrontmatterMarkdown(meta as Record<string, unknown>, content ?? ''));
  }

  syncMarkdownDir(dirPath, files, writeText, removeWhenEmpty);
}

export function readLoreEntriesDir(dirPath: string): LorebookEntry[] {
  if (!fs.existsSync(dirPath)) return [];
  let names: string[];
  try {
    names = fs
      .readdirSync(dirPath)
      .filter((f) => f.endsWith('.md'))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }

  const out: LorebookEntry[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const fp = path.join(dirPath, name);
    try {
      const { meta, content } = parseFrontmatterMarkdown(fs.readFileSync(fp, 'utf8'), fp);
      const fallbackUid = name.replace(/\.md$/i, '');
      const entry: LorebookEntry = {
        ...(meta as Partial<LorebookEntry>),
        uid: typeof meta.uid === 'string' && meta.uid.trim() ? meta.uid : fallbackUid,
        comment: typeof meta.comment === 'string' ? meta.comment : '',
        keys: Array.isArray(meta.keys) ? meta.keys.map((k) => String(k)) : [],
        secondaryKeys: Array.isArray(meta.secondaryKeys)
          ? meta.secondaryKeys.map((k) => String(k))
          : [],
        selective: Boolean(meta.selective),
        constant: Boolean(meta.constant),
        enabled: meta.enabled === undefined ? true : Boolean(meta.enabled),
        order: typeof meta.order === 'number' && Number.isFinite(meta.order) ? meta.order : 100,
        position:
          meta.position === 'before_char' ||
          meta.position === 'after_char' ||
          meta.position === 'in_chat'
            ? meta.position
            : 'after_char',
        depth: typeof meta.depth === 'number' && Number.isFinite(meta.depth) ? meta.depth : 4,
        useRegex: Boolean(meta.useRegex),
        content,
      };
      out.push(entry);
    } catch {
      // Skip malformed entries during runtime read; validateDataDirectory surfaces exact file errors
    }
  }
  return out;
}

// ---- Character Card Multi-file Codec ----

export function writeCardDirectory(
  cardDir: string,
  card: CharacterCardData,
  writeText: WriteTextFn,
): void {
  fs.mkdirSync(cardDir, { recursive: true });

  const meta: Record<string, unknown> = {
    id: card.id,
    name: card.name,
    tags: Array.isArray(card.tags) ? card.tags : [],
    importedAt: card.importedAt || new Date().toISOString(),
  };
  if (card.avatarFile) meta.avatarFile = card.avatarFile;
  if (card.sourcePath) meta.sourcePath = card.sourcePath;
  if (card.stMeta && Object.keys(card.stMeta).length > 0) meta.stMeta = card.stMeta;

  writeTextIfChanged(
    path.join(cardDir, 'meta.json'),
    JSON.stringify(meta, null, 2) + '\n',
    writeText,
  );

  // 8 fixed prose markdown files (matching RP Studio layout)
  for (const [field, filename] of CARD_PROSE_FILES) {
    const val = typeof card[field] === 'string' ? (card[field] as string) : '';
    writeTextIfChanged(path.join(cardDir, filename), val, writeText);
  }

  // Alternate greetings (alternate_greetings/01.md, 02.md, ...)
  const altDir = path.join(cardDir, 'alternate_greetings');
  const altFiles = new Map<string, string>();
  const alts = Array.isArray(card.alternateGreetings) ? card.alternateGreetings : [];
  for (let i = 0; i < alts.length; i++) {
    altFiles.set(`${String(i + 1).padStart(2, '0')}.md`, String(alts[i] ?? ''));
  }
  syncMarkdownDir(altDir, altFiles, writeText, true);

  // Embedded lorebook (lore/001_<slug>.md)
  writeLoreEntriesDir(path.join(cardDir, 'lore'), card.embeddedLorebook, writeText, true);

  // Card-scoped postRegex (scripts/post_regex.json)
  const scriptsDir = path.join(cardDir, 'scripts');
  const postRegexPath = path.join(scriptsDir, 'post_regex.json');
  if (Array.isArray(card.postRegex) && card.postRegex.length > 0) {
    fs.mkdirSync(scriptsDir, { recursive: true });
    writeTextIfChanged(
      postRegexPath,
      JSON.stringify(card.postRegex, null, 2) + '\n',
      writeText,
    );
  } else {
    removeFileIfExists(postRegexPath);
    removeDirIfEmpty(scriptsDir);
  }

  // Card-scoped customCss (css/*.css)
  writeCustomCssDir(cardDir, card.customCss, writeText);
}

export function readCardDirectory(cardDir: string): CharacterCardData | null {
  const metaPath = path.join(cardDir, 'meta.json');
  const meta = readJsonObjectSafe<Record<string, unknown>>(metaPath);
  if (!meta) return null;

  const id = typeof meta.id === 'string' && meta.id.trim() ? meta.id.trim() : path.basename(cardDir);
  const name = typeof meta.name === 'string' ? meta.name : id;

  const altDir = path.join(cardDir, 'alternate_greetings');
  const alternateGreetings: string[] = [];
  if (fs.existsSync(altDir)) {
    const files = fs
      .readdirSync(altDir)
      .filter((f) => f.endsWith('.md'))
      .sort((a, b) => a.localeCompare(b));
    for (const f of files) {
      alternateGreetings.push(readTextSafe(path.join(altDir, f)));
    }
  }

  const loreDir = path.join(cardDir, 'lore');
  const embeddedLorebook = fs.existsSync(loreDir) ? readLoreEntriesDir(loreDir) : undefined;

  let postRegex: PostRegexRule[] | undefined;
  const postRegexPath = path.join(cardDir, 'scripts', 'post_regex.json');
  if (fs.existsSync(postRegexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(postRegexPath, 'utf8')) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        postRegex = parsed as PostRegexRule[];
      }
    } catch {
      // ignore malformed post_regex.json during runtime read
    }
  }

  const customCss = readCustomCssDir(cardDir);

  const card: CharacterCardData = {
    id,
    name,
    description: readTextSafe(path.join(cardDir, 'description.md')),
    personality: readTextSafe(path.join(cardDir, 'personality.md')),
    scenario: readTextSafe(path.join(cardDir, 'scenario.md')),
    firstMessage: readTextSafe(path.join(cardDir, 'first_message.md')),
    alternateGreetings,
    messageExample: readTextSafe(path.join(cardDir, 'message_example.md')),
    systemPrompt: readTextSafe(path.join(cardDir, 'system_prompt.md')),
    postHistoryInstructions: readTextSafe(path.join(cardDir, 'post_history.md')),
    creatorNotes: readTextSafe(path.join(cardDir, 'creator_notes.md')),
    tags: Array.isArray(meta.tags) ? meta.tags.map((t) => String(t)) : [],
    importedAt: typeof meta.importedAt === 'string' ? meta.importedAt : '',
  };

  if (embeddedLorebook && embeddedLorebook.length > 0) {
    card.embeddedLorebook = embeddedLorebook;
  }
  if (postRegex && postRegex.length > 0) {
    card.postRegex = postRegex;
  }
  if (customCss) {
    card.customCss = customCss;
  }
  if (meta.stMeta && typeof meta.stMeta === 'object' && !Array.isArray(meta.stMeta)) {
    card.stMeta = meta.stMeta as Record<string, unknown>;
  }
  if (typeof meta.avatarFile === 'string' && meta.avatarFile.trim()) {
    card.avatarFile = meta.avatarFile.trim();
  }
  if (typeof meta.sourcePath === 'string' && meta.sourcePath.trim()) {
    card.sourcePath = meta.sourcePath.trim();
  }

  return card;
}

// ---- Worldbook Multi-file Codec ----

export function writeWorldbookDirectory(
  wbDir: string,
  wb: WorldbookData,
  writeText: WriteTextFn,
): void {
  fs.mkdirSync(wbDir, { recursive: true });
  const meta: Record<string, unknown> = {
    id: wb.id,
    name: wb.name,
    importedAt: wb.importedAt || new Date().toISOString(),
  };
  if (typeof wb.description === 'string' && wb.description.trim()) {
    meta.description = wb.description.trim();
  }
  if (wb.sourcePath) meta.sourcePath = wb.sourcePath;
  if (wb.stMeta && Object.keys(wb.stMeta).length > 0) meta.stMeta = wb.stMeta;

  writeTextIfChanged(
    path.join(wbDir, 'meta.json'),
    JSON.stringify(meta, null, 2) + '\n',
    writeText,
  );

  const entriesDir = path.join(wbDir, 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  writeLoreEntriesDir(entriesDir, wb.entries, writeText, false);
}

export function readWorldbookDirectory(wbDir: string): WorldbookData | null {
  const metaPath = path.join(wbDir, 'meta.json');
  const meta = readJsonObjectSafe<Record<string, unknown>>(metaPath);
  if (!meta) return null;

  const id = typeof meta.id === 'string' && meta.id.trim() ? meta.id.trim() : path.basename(wbDir);
  const name = typeof meta.name === 'string' ? meta.name : id;
  const entries = readLoreEntriesDir(path.join(wbDir, 'entries'));

  const wb: WorldbookData = {
    id,
    name,
    entries,
    importedAt: typeof meta.importedAt === 'string' ? meta.importedAt : '',
  };
  if (typeof meta.description === 'string' && meta.description.trim()) {
    wb.description = meta.description.trim();
  }
  if (typeof meta.sourcePath === 'string' && meta.sourcePath.trim()) {
    wb.sourcePath = meta.sourcePath.trim();
  }
  if (meta.stMeta && typeof meta.stMeta === 'object' && !Array.isArray(meta.stMeta)) {
    wb.stMeta = meta.stMeta as Record<string, unknown>;
  }
  return wb;
}

// ---- Preset Multi-file Codec ----

export function writePresetDirectory(
  presetDir: string,
  preset: PresetProfile,
  writeText: WriteTextFn,
): void {
  fs.mkdirSync(presetDir, { recursive: true });

  const meta: Record<string, unknown> = {
    id: preset.id,
    name: preset.name,
    importedAt: preset.importedAt || new Date().toISOString(),
  };
  if (preset.sourcePath) meta.sourcePath = preset.sourcePath;
  if (preset.commentLabel) meta.commentLabel = preset.commentLabel;
  if (preset.processorFile) meta.processorFile = preset.processorFile;
  if (Array.isArray(preset.quickActions) && preset.quickActions.length > 0) {
    meta.quickActions = preset.quickActions;
  }
  if (Array.isArray(preset.postExtractTags) && preset.postExtractTags.length > 0) {
    meta.postExtractTags = preset.postExtractTags;
  }
  if (Array.isArray(preset.postRegex) && preset.postRegex.length > 0) {
    meta.postRegex = preset.postRegex;
  }
  if (preset.stMeta && Object.keys(preset.stMeta).length > 0) {
    meta.stMeta = preset.stMeta;
  }

  writeTextIfChanged(
    path.join(presetDir, 'meta.json'),
    JSON.stringify(meta, null, 2) + '\n',
    writeText,
  );

  // 3 fixed prose markdown files
  for (const [field, filename] of PRESET_PROSE_FILES) {
    const val = typeof preset[field] === 'string' ? (preset[field] as string) : '';
    writeTextIfChanged(path.join(presetDir, filename), val, writeText);
  }

  // Optional compaction_template.md
  const compactPath = path.join(presetDir, 'compaction_template.md');
  if (typeof preset.compactionTemplate === 'string' && preset.compactionTemplate.length > 0) {
    writeTextIfChanged(compactPath, preset.compactionTemplate, writeText);
  } else {
    removeFileIfExists(compactPath);
  }

  // Modules (modules/001_<slug>.md)
  const modulesDir = path.join(presetDir, 'modules');
  fs.mkdirSync(modulesDir, { recursive: true });
  const modFiles = new Map<string, string>();
  const usedModNames = new Set<string>();
  const modules = Array.isArray(preset.modules) ? preset.modules : [];
  for (let i = 0; i < modules.length; i++) {
    const mod = modules[i];
    if (!mod || typeof mod !== 'object') continue;
    const { content, ...modMeta } = mod;
    const seq = String(i + 1).padStart(3, '0');
    const slug = safeFileSlug(mod.name || mod.id, `module_${seq}`);
    let filename = `${seq}_${slug}.md`;
    let dup = 2;
    while (usedModNames.has(filename)) {
      filename = `${seq}_${slug}_${dup++}.md`;
    }
    usedModNames.add(filename);
    modFiles.set(
      filename,
      formatFrontmatterMarkdown(modMeta as Record<string, unknown>, content ?? ''),
    );
  }
  syncMarkdownDir(modulesDir, modFiles, writeText, false);

  // Optional PreRules (pre_rules/001_<slug>.md)
  const preRulesDir = path.join(presetDir, 'pre_rules');
  const ruleFiles = new Map<string, string>();
  const usedRuleNames = new Set<string>();
  const preRules = Array.isArray(preset.preRules) ? preset.preRules : [];
  for (let i = 0; i < preRules.length; i++) {
    const rule = preRules[i];
    if (!rule || typeof rule !== 'object') continue;
    const { content, ...ruleMeta } = rule;
    const seq = String(i + 1).padStart(3, '0');
    const slug = safeFileSlug(rule.name || rule.id, `rule_${seq}`);
    let filename = `${seq}_${slug}.md`;
    let dup = 2;
    while (usedRuleNames.has(filename)) {
      filename = `${seq}_${slug}_${dup++}.md`;
    }
    usedRuleNames.add(filename);
    ruleFiles.set(
      filename,
      formatFrontmatterMarkdown(ruleMeta as Record<string, unknown>, content ?? ''),
    );
  }
  syncMarkdownDir(preRulesDir, ruleFiles, writeText, true);

  // Preset-scoped customCss (css/*.css)
  writeCustomCssDir(presetDir, preset.customCss, writeText);
}

export function readPresetDirectory(presetDir: string): PresetProfile | null {
  const metaPath = path.join(presetDir, 'meta.json');
  const meta = readJsonObjectSafe<Record<string, unknown>>(metaPath);
  if (!meta) return null;

  const id = typeof meta.id === 'string' && meta.id.trim() ? meta.id.trim() : path.basename(presetDir);
  const name = typeof meta.name === 'string' ? meta.name : id;

  // Read modules/*.md
  const modules: PresetModule[] = [];
  const modulesDir = path.join(presetDir, 'modules');
  if (fs.existsSync(modulesDir)) {
    const names = fs
      .readdirSync(modulesDir)
      .filter((f) => f.endsWith('.md'))
      .sort((a, b) => a.localeCompare(b));
    for (const file of names) {
      const fp = path.join(modulesDir, file);
      try {
        const { meta: modMeta, content } = parseFrontmatterMarkdown(fs.readFileSync(fp, 'utf8'), fp);
        const fallbackId = file.replace(/\.md$/i, '');
        const mod: PresetModule = {
          id: typeof modMeta.id === 'string' && modMeta.id.trim() ? modMeta.id : fallbackId,
          name: typeof modMeta.name === 'string' && modMeta.name.trim() ? modMeta.name : fallbackId,
          category: typeof modMeta.category === 'string' ? modMeta.category : 'general',
          enabled: modMeta.enabled === undefined ? true : Boolean(modMeta.enabled),
          placement: modMeta.placement === 'tail' ? 'tail' : 'system',
          content,
        };
        if (typeof modMeta.radioGroup === 'string' && modMeta.radioGroup.trim()) {
          mod.radioGroup = modMeta.radioGroup.trim();
        }
        modules.push(mod);
      } catch {
        // Skip malformed module during runtime read; validateDataDirectory surfaces exact error
      }
    }
  }

  // Read pre_rules/*.md
  const preRules: PreRule[] = [];
  const preRulesDir = path.join(presetDir, 'pre_rules');
  if (fs.existsSync(preRulesDir)) {
    const names = fs
      .readdirSync(preRulesDir)
      .filter((f) => f.endsWith('.md'))
      .sort((a, b) => a.localeCompare(b));
    for (const file of names) {
      const fp = path.join(preRulesDir, file);
      try {
        const { meta: ruleMeta, content } = parseFrontmatterMarkdown(fs.readFileSync(fp, 'utf8'), fp);
        const fallbackId = file.replace(/\.md$/i, '');
        const rule: PreRule = {
          id: typeof ruleMeta.id === 'string' && ruleMeta.id.trim() ? ruleMeta.id : fallbackId,
          name: typeof ruleMeta.name === 'string' && ruleMeta.name.trim() ? ruleMeta.name : fallbackId,
          enabled: ruleMeta.enabled === undefined ? true : Boolean(ruleMeta.enabled),
          trigger:
            ruleMeta.trigger === 'every_n_turns' || ruleMeta.trigger === 'keyword'
              ? ruleMeta.trigger
              : 'always',
          content,
        };
        if (typeof ruleMeta.intervalTurns === 'number' && Number.isFinite(ruleMeta.intervalTurns)) {
          rule.intervalTurns = ruleMeta.intervalTurns;
        }
        if (Array.isArray(ruleMeta.keywords)) {
          rule.keywords = ruleMeta.keywords.map((k) => String(k));
        }
        if (ruleMeta.mode === 'theater' || ruleMeta.mode === 'chat' || ruleMeta.mode === 'all') {
          rule.mode = ruleMeta.mode;
        }
        preRules.push(rule);
      } catch {
        // Skip malformed preRule during runtime read
      }
    }
  }

  const compactPath = path.join(presetDir, 'compaction_template.md');
  const compactionTemplate = fs.existsSync(compactPath) ? readTextSafe(compactPath) : undefined;
  const customCss = readCustomCssDir(presetDir);

  const preset: PresetProfile = {
    id,
    name,
    importedAt: typeof meta.importedAt === 'string' ? meta.importedAt : '',
    personaRolePrompt: readTextSafe(path.join(presetDir, 'persona_role.md')),
    modules,
    outputContractTheater: readTextSafe(path.join(presetDir, 'output_theater.md')),
    outputContractChat: readTextSafe(path.join(presetDir, 'output_chat.md')),
  };

  if (typeof meta.sourcePath === 'string' && meta.sourcePath.trim()) {
    preset.sourcePath = meta.sourcePath.trim();
  }
  if (typeof meta.commentLabel === 'string' && meta.commentLabel.trim()) {
    preset.commentLabel = meta.commentLabel;
  }
  if (typeof meta.processorFile === 'string' && meta.processorFile.trim()) {
    preset.processorFile = meta.processorFile.trim();
  }
  if (compactionTemplate && compactionTemplate.length > 0) {
    preset.compactionTemplate = compactionTemplate;
  }
  if (Array.isArray(meta.quickActions) && meta.quickActions.length > 0) {
    preset.quickActions = meta.quickActions as PresetProfile['quickActions'];
  }
  if (preRules.length > 0) {
    preset.preRules = preRules;
  }
  if (Array.isArray(meta.postExtractTags) && meta.postExtractTags.length > 0) {
    preset.postExtractTags = meta.postExtractTags as PresetProfile['postExtractTags'];
  }
  if (Array.isArray(meta.postRegex) && meta.postRegex.length > 0) {
    preset.postRegex = meta.postRegex as PostRegexRule[];
  }
  if (customCss) {
    preset.customCss = customCss;
  }
  if (meta.stMeta && typeof meta.stMeta === 'object' && !Array.isArray(meta.stMeta)) {
    preset.stMeta = meta.stMeta as Record<string, unknown>;
  }

  return preset;
}
