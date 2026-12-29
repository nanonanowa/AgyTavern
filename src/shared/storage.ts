import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sanitizeHostUserMessage, stripLegacyStoryWrappers } from './telemetry.js';
import { stripPngMetadataChunks } from './st-importer.js';
import { createDefaultNarrativePreset } from './default-preset.js';
import {
  readCardDirectory,
  readPresetDirectory,
  readWorldbookDirectory,
  writeCardDirectory,
  writePresetDirectory,
  writeWorldbookDirectory,
} from './asset-codec.js';
import { commitAssetRepo, ensureAssetGitRepo } from './asset-git.js';
import type {
  ActiveTurnContext,
  ArchiveSnapshotInfo,
  CampaignBranch,
  CampaignMeta,
  CampaignSessionRecord,
  CgSecrets,
  CharacterCardData,
  ConversationHookState,
  GlobalConfig,
  HandoffTailTurn,
  HookRuntimeState,
  PresetProfile,
  StoryTurn,
  UserPersonaProfile,
  WorldbookData,
} from './types.js';

export type AssetKind = 'card' | 'worldbook' | 'preset';

export type TasteAnchorScope = 'global' | 'card' | 'card_preset' | 'campaign';

export interface ResolvedTasteAnchors {
  global: string;
  card: string;
  cardPreset: string;
  campaign: string;
  cardId: string;
  presetId: string;
  merged: string;
}

export interface SaveAssetOptions {
  /** Auto-commit changes to the asset's standalone .git repo (default: true). Pass false to leave dirty for diff review. */
  autoCommit?: boolean;
  /** Optional custom commit message when autoCommit is true */
  commitMessage?: string;
}

const MAX_AVATAR_DATA_URL_BYTES = 2 * 1024 * 1024;

export const DEFAULT_CONFIG: GlobalConfig = {
  activeCampaignId: '',
  activePresetId: '',
  fontSizePx: 15,
  lineHeight: 1.8,
  readerWidthPx: 760,
  showCommentByDefault: true,
  showStatusBadge: true,
  outputMode: 'chat_inline',
  showLoreTriggerNotice: false,
  hideHookNotices: true,
  stopContinuationLimit: 6,
  branchSortOrder: 'recent',
  cardSortOrder: 'recent',
  themePreset: 'auto',
  customCssSafeMode: false,
  allowPresetCss: true,
  allowCardCss: true,
  allowedImageDomains: [],
  autoCheckUpdates: true,
  cgDefaultMode: 'off',
  cgDefaultProvider: 'host-native',
  cgCooldownFloors: 4,
  cgArtModel: 'flash',
};

function findInstalledRepoRoot(): string | null {
  const walkFrom = (startFile: string): string | null => {
    let dir = path.dirname(startFile);
    for (let i = 0; i < 6; i++) {
      const pointerPath = path.join(dir, '.agy-tavern-workspace');
      if (fs.existsSync(pointerPath)) {
        try {
          const pointed = fs.readFileSync(pointerPath, 'utf8').trim();
          if (pointed && fs.existsSync(pointed)) return path.resolve(pointed);
        } catch {
          // ignore malformed workspace pointer
        }
      }
      const pkgPath = path.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
          if (pkg.name === 'agy-tavern') return dir;
        } catch {
          // ignore malformed package.json
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };

  try {
    const rawFile = fileURLToPath(import.meta.url);
    const direct = walkFrom(rawFile);
    if (direct) return direct;
    const realFile = fs.realpathSync(rawFile);
    if (realFile !== rawFile) {
      return walkFrom(realFile);
    }
  } catch {
    // ignore
  }
  return null;
}

export function isPathInside(rootDir: string, targetPath: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normTarget = path.resolve(targetPath);
  const rel =
    process.platform === 'win32'
      ? path.relative(normRoot.toLowerCase(), normTarget.toLowerCase())
      : path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function syncSleepMs(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // brief fallback spin
    }
  }
}

function renameSyncWithRetry(src: string, dst: string): void {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code || '';
      if (!retryCodes.has(code) || attempt === 5) break;
      syncSleepMs(20 * (attempt + 1));
    }
  }
  throw lastErr;
}

export function resolveWorkspaceRoot(): string {
  const candidates = [
    process.env.AGY_TAVERN_WORKSPACE,
    findInstalledRepoRoot(),
    process.env.PLUGIN_DATA,
    '/workspace/AgyTavern',
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) return path.resolve(dir);
    } catch {
      // continue
    }
  }
  const fallback = path.join(os.homedir(), '.agy-tavern');
  try {
    fs.mkdirSync(fallback, { recursive: true });
    return path.resolve(fallback);
  } catch {
    return path.resolve(process.cwd());
  }
}

export function resolveStDataRoot(): string | null {
  const candidates = [
    process.env.AGY_TAVERN_ST_DATA,
    process.env.AGY_ST_DATA_DIR,
    '/mnt/st-data',
    path.resolve(resolveWorkspaceRoot(), '../SillyTavern/data/default-user'),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) return path.resolve(dir);
    } catch {
      // continue
    }
  }
  return null;
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function sanitizeId(raw: string, fallback = 'item'): string {
  let cleaned = String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  if (cleaned && WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `${cleaned}_${fallback}`;
  }
  return cleaned || `${fallback}_${crypto.randomBytes(4).toString('hex')}`;
}

export class TavernStore {
  public readonly rootDir: string;
  public readonly dataDir: string;

  constructor(workspaceRoot?: string) {
    this.rootDir = path.resolve(workspaceRoot || resolveWorkspaceRoot());
    this.dataDir = path.join(this.rootDir, 'data');
    this.ensureDirs();
  }

  private ensureDirs(): void {
    for (const rel of [
      'cards',
      'worldbooks',
      'presets',
      'campaigns',
      'extensions',
      'runtime',
      'references',
    ]) {
      fs.mkdirSync(path.join(this.dataDir, rel), { recursive: true });
    }
  }

  public extensionsRootDir(): string {
    return this.assertInDataDir(path.join(this.dataDir, 'extensions'));
  }

  public extensionDir(id: string): string {
    return this.assertInDataDir(path.join(this.dataDir, 'extensions', sanitizeId(id, 'ext')));
  }

  public cardDir(id: string): string {
    return this.assertInDataDir(path.join(this.dataDir, 'cards', sanitizeId(id, 'card')));
  }

  public worldbookDir(id: string): string {
    return this.assertInDataDir(path.join(this.dataDir, 'worldbooks', sanitizeId(id, 'wb')));
  }

  public presetDir(id: string): string {
    return this.assertInDataDir(path.join(this.dataDir, 'presets', sanitizeId(id, 'preset')));
  }

  public assetDir(kind: AssetKind, id: string): string {
    if (kind === 'card') return this.cardDir(id);
    if (kind === 'worldbook') return this.worldbookDir(id);
    return this.presetDir(id);
  }

  /** Enforce strict path jail inside dataDir (cross-platform, win32 case-safe) */
  public assertInDataDir(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    if (!isPathInside(this.dataDir, resolved)) {
      throw new Error(`Path escapes AgyTavern data jail: ${targetPath}`);
    }
    return resolved;
  }

  private writeFileAtomic(filePath: string, data: string | Buffer): void {
    const safePath = this.assertInDataDir(filePath);
    fs.mkdirSync(path.dirname(safePath), { recursive: true });
    const tmpPath = `${safePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    let moved = false;
    try {
      if (Buffer.isBuffer(data)) {
        fs.writeFileSync(tmpPath, data);
      } else {
        fs.writeFileSync(tmpPath, data, 'utf8');
      }
      renameSyncWithRetry(tmpPath, safePath);
      moved = true;
    } finally {
      if (!moved && fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  private writeJsonAtomic(filePath: string, data: unknown): void {
    this.writeFileAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
  }

  private readJsonSafe<T>(filePath: string, fallback: T): T {
    try {
      const safePath = this.assertInDataDir(filePath);
      if (!fs.existsSync(safePath)) return fallback;
      return JSON.parse(fs.readFileSync(safePath, 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  // ---- Global Config ----
  getConfig(): GlobalConfig {
    const raw = this.readJsonSafe<Partial<GlobalConfig>>(path.join(this.dataDir, 'config.json'), {});
    return { ...DEFAULT_CONFIG, ...raw };
  }

  saveConfig(partial: Partial<GlobalConfig>): GlobalConfig {
    const next = { ...this.getConfig(), ...partial };
    this.writeJsonAtomic(path.join(this.dataDir, 'config.json'), next);
    return next;
  }

  // ---- Presets ----
  ensureDefaultPreset(): PresetProfile | null {
    const existing = this.listPresets();
    if (existing.length > 0) return existing[0];
    return this.savePreset(createDefaultNarrativePreset(), {
      commitMessage: 'init: create default narrative preset',
    });
  }

  listPresets(): PresetProfile[] {
    const dir = path.join(this.dataDir, 'presets');
    if (!fs.existsSync(dir)) return [];
    const out: PresetProfile[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const parsed = readPresetDirectory(path.join(dir, entry.name));
      if (parsed) out.push(parsed);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getPreset(id: string): PresetProfile | null {
    if (!id) return null;
    return readPresetDirectory(this.presetDir(id));
  }

  savePreset(
    preset: PresetProfile,
    options?: SaveAssetOptions & { processorCode?: string },
  ): PresetProfile {
    const safeId = sanitizeId(preset.id || preset.name, 'preset');
    const normalized: PresetProfile = { ...preset, id: safeId };
    const dir = this.presetDir(safeId);
    const isNew = !fs.existsSync(path.join(dir, 'meta.json'));
    if (!isNew && options?.autoCommit === false) {
      ensureAssetGitRepo(dir, `init: preset "${normalized.name}"`);
    }
    if (
      normalized.processorFile &&
      typeof options?.processorCode === 'string' &&
      options.processorCode.trim().length > 0
    ) {
      const procPath = this.resolvePresetProcessorPath(normalized.processorFile, safeId);
      if (procPath) {
        this.writeFileAtomic(procPath, options.processorCode);
      }
    }
    writePresetDirectory(dir, normalized, (p, c) => this.writeFileAtomic(p, c));
    if (options?.autoCommit !== false) {
      const msg =
        options?.commitMessage ||
        (isNew ? `init: preset "${normalized.name}"` : `update: preset "${normalized.name}"`);
      commitAssetRepo(dir, msg);
    } else {
      ensureAssetGitRepo(dir, `init: preset "${normalized.name}"`);
    }
    const cfg = this.getConfig();
    if (!cfg.activePresetId) {
      this.saveConfig({ activePresetId: safeId });
    }
    return normalized;
  }

  readPresetProcessorCode(preset: PresetProfile | null | undefined): string | null {
    if (!preset?.processorFile || !preset.id) return null;
    const procPath = this.resolvePresetProcessorPath(preset.processorFile, preset.id);
    if (!procPath) return null;
    try {
      if (!fs.existsSync(procPath) || !fs.statSync(procPath).isFile()) return null;
      return fs.readFileSync(procPath, 'utf8');
    } catch {
      return null;
    }
  }

  deletePreset(id: string): boolean {
    const safeId = sanitizeId(id, 'preset');
    const dir = this.presetDir(safeId);
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    const remaining = this.listPresets();
    const fallbackId = remaining[0]?.id || '';
    const cfg = this.getConfig();
    const cfgPatch: Partial<GlobalConfig> = {};
    if (cfg.activePresetId === safeId) {
      cfgPatch.activePresetId = fallbackId;
    }
    if (cfg.codexActivePresetId === safeId) {
      cfgPatch.codexActivePresetId = fallbackId || undefined;
    }
    if (Object.keys(cfgPatch).length > 0) {
      this.saveConfig(cfgPatch);
    }
    for (const camp of this.listCampaigns()) {
      if (camp.presetId === safeId) {
        this.saveCampaign({ ...camp, presetId: fallbackId });
      }
    }
    return removed;
  }

  resolvePresetProcessorPath(processorFile?: string, presetId?: string): string | null {
    if (!processorFile || !processorFile.trim() || !presetId || !presetId.trim()) return null;
    const baseName = path.basename(processorFile.trim());
    if (!/\.(mjs|js)$/i.test(baseName)) return null;
    const pDir = this.presetDir(presetId);
    const candidate = path.resolve(pDir, baseName);
    if (!isPathInside(pDir, candidate) || candidate === pDir) return null;
    return candidate;
  }

  // ---- Character Cards ----
  listCards(): CharacterCardData[] {
    const dir = path.join(this.dataDir, 'cards');
    if (!fs.existsSync(dir)) return [];
    const out: CharacterCardData[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const parsed = readCardDirectory(path.join(dir, entry.name));
      if (parsed) out.push(parsed);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getCard(id: string): CharacterCardData | null {
    if (!id) return null;
    return readCardDirectory(this.cardDir(id));
  }

  saveCard(card: CharacterCardData, options?: SaveAssetOptions): CharacterCardData {
    const safeId = sanitizeId(card.id || card.name, 'card');
    const normalized: CharacterCardData = { ...card, id: safeId };
    const dir = this.cardDir(safeId);
    const isNew = !fs.existsSync(path.join(dir, 'meta.json'));
    if (!isNew && options?.autoCommit === false) {
      ensureAssetGitRepo(dir, `init: card "${normalized.name}"`);
    }
    writeCardDirectory(dir, normalized, (p, c) => this.writeFileAtomic(p, c));
    if (options?.autoCommit !== false) {
      const msg =
        options?.commitMessage ||
        (isNew ? `init: card "${normalized.name}"` : `update: card "${normalized.name}"`);
      commitAssetRepo(dir, msg);
    } else {
      ensureAssetGitRepo(dir, `init: card "${normalized.name}"`);
    }
    return normalized;
  }

  public resolveCardAvatarFilePath(card: CharacterCardData): string | null {
    if (!card) return null;
    const safeId = sanitizeId(card.id || card.name, 'card');
    const cDir = this.cardDir(safeId);
    const names = [
      card.avatarFile ? path.basename(card.avatarFile.trim()) : '',
      'avatar.png',
    ].filter((n, idx, arr) => Boolean(n && n !== '.' && n !== '..') && arr.indexOf(n) === idx);
    for (const baseName of names) {
      const candidate = this.assertInDataDir(path.join(cDir, baseName));
      if (!isPathInside(cDir, candidate) || candidate === cDir) continue;
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // continue
      }
    }
    return null;
  }

  ensureUniqueCardId(baseIdOrName: string): string {
    const base = sanitizeId(baseIdOrName, 'card');
    if (!this.getCard(base)) return base;
    let suffix = 2;
    while (this.getCard(`${base}_${suffix}`)) {
      suffix += 1;
    }
    return `${base}_${suffix}`;
  }

  saveCardAvatar(cardId: string, pngBuffer: Buffer, options?: SaveAssetOptions): string {
    const safeId = sanitizeId(cardId, 'card');
    const filename = 'avatar.png';
    const dir = this.cardDir(safeId);
    fs.mkdirSync(dir, { recursive: true });
    const targetPath = this.assertInDataDir(path.join(dir, filename));
    // Strip multi-MB chara/ccv3 JSON text chunks so portrait thumbnails stay compact and render reliably
    const cleanPng = stripPngMetadataChunks(pngBuffer);
    this.writeFileAtomic(targetPath, cleanPng);
    const existing = this.getCard(safeId);
    if (existing) {
      if (existing.avatarFile !== filename) {
        this.saveCard({ ...existing, avatarFile: filename }, {
          autoCommit: options?.autoCommit,
          commitMessage: options?.commitMessage || `asset: update avatar for "${existing.name}"`,
        });
      } else if (options?.autoCommit !== false) {
        commitAssetRepo(dir, options?.commitMessage || `asset: update avatar for "${existing.name}"`);
      }
    }
    return filename;
  }

  getCardAvatarBuffer(card: CharacterCardData): Buffer | null {
    if (!card) return null;
    const safeId = sanitizeId(card.id || card.name, 'card');
    const resolved = this.resolveCardAvatarFilePath(card);
    if (resolved) {
      try {
        return fs.readFileSync(resolved);
      } catch {
        // fall through
      }
    }

    // Read-only fallback from original PNG sourcePath if present on disk
    const srcPath = typeof card.sourcePath === 'string' ? card.sourcePath.trim() : '';
    if (srcPath && srcPath.toLowerCase().endsWith('.png')) {
      try {
        if (fs.existsSync(srcPath) && fs.statSync(srcPath).isFile()) {
          const buf = fs.readFileSync(srcPath);
          if (buf.length > 0) {
            this.saveCardAvatar(safeId, buf);
            return buf;
          }
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  getCardAvatarDataUrl(card: CharacterCardData): string | null {
    const buf = this.getCardAvatarBuffer(card);
    if (!buf || buf.length === 0 || buf.length > MAX_AVATAR_DATA_URL_BYTES) {
      return null;
    }
    return `data:image/png;base64,${buf.toString('base64')}`;
  }

  countCampaignTurns(campaignId: string): number {
    const turnsDir = path.join(this.campaignDir(campaignId), 'turns');
    if (!fs.existsSync(turnsDir)) return 0;
    let total = 0;
    for (const f of fs.readdirSync(turnsDir)) {
      if (!/^arc-\d+\.jsonl$/.test(f)) continue;
      try {
        const raw = fs.readFileSync(path.join(turnsDir, f), 'utf8');
        if (!raw) continue;
        const lines = raw.split(/\r?\n/);
        for (const line of lines) {
          if (line.trim()) total += 1;
        }
      } catch {
        // ignore unreadable turn file
      }
    }
    return total;
  }

  deleteCardWithCleanup(
    cardId: string,
    options?: { cascadeCampaigns?: 'empty' | 'all' | 'none' },
  ): { removed: boolean; deletedCampaignIds: string[]; detachedCampaignIds: string[] } {
    if (!cardId || !cardId.trim()) {
      return { removed: false, deletedCampaignIds: [], detachedCampaignIds: [] };
    }
    const safeId = sanitizeId(cardId, 'card');
    const dir = this.cardDir(safeId);
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }

    const mode = options?.cascadeCampaigns ?? 'empty';
    const deletedCampaignIds: string[] = [];
    const detachedCampaignIds: string[] = [];

    if (removed && mode !== 'none') {
      for (const camp of this.listCampaigns()) {
        const matches =
          camp.cardId === cardId ||
          camp.cardId === safeId ||
          (Boolean(camp.cardId) && sanitizeId(camp.cardId, 'card') === safeId);
        if (!matches) continue;

        if (mode === 'all') {
          if (this.deleteCampaign(camp.id)) {
            deletedCampaignIds.push(camp.id);
          }
        } else {
          // Default 'empty': wipe unplayed 0-turn runs cleanly; preserve played archives without dangling cardId
          const turns = this.countCampaignTurns(camp.id);
          if (turns === 0) {
            if (this.deleteCampaign(camp.id)) {
              deletedCampaignIds.push(camp.id);
            }
          } else {
            this.saveCampaign({ ...camp, cardId: '' });
            detachedCampaignIds.push(camp.id);
          }
        }
      }
    }

    return { removed, deletedCampaignIds, detachedCampaignIds };
  }

  deleteCard(cardId: string, options?: { cascadeCampaigns?: 'empty' | 'all' | 'none' }): boolean {
    return this.deleteCardWithCleanup(cardId, options).removed;
  }

  // ---- User Personas ----
  private personasFilePath(): string {
    return this.assertInDataDir(path.join(this.dataDir, 'personas.json'));
  }

  listPersonas(): UserPersonaProfile[] {
    const raw = this.readJsonSafe<unknown>(this.personasFilePath(), []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (item): item is UserPersonaProfile =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as UserPersonaProfile).id === 'string' &&
          typeof (item as UserPersonaProfile).name === 'string',
      )
      .map((item) => ({
        id: item.id,
        name: item.name,
        description: typeof item.description === 'string' ? item.description : '',
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getPersona(id: string): UserPersonaProfile | null {
    if (!id || !id.trim()) return null;
    const safeId = sanitizeId(id, 'persona');
    const list = this.listPersonas();
    return list.find((p) => p.id === id) || list.find((p) => p.id === safeId) || null;
  }

  savePersona(input: { id?: string; name: string; description: string }): UserPersonaProfile {
    const list = this.listPersonas();
    const trimmedName = String(input.name || '').trim() || 'User';
    const description = String(input.description ?? '');
    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    const id = rawId
      ? sanitizeId(rawId, 'persona')
      : sanitizeId(`${trimmedName}_${crypto.randomBytes(3).toString('hex')}`, 'persona');
    const profile: UserPersonaProfile = {
      id,
      name: trimmedName,
      description,
      updatedAt: new Date().toISOString(),
    };
    const idx = list.findIndex((p) => p.id === id);
    if (idx !== -1) {
      list[idx] = profile;
    } else {
      list.push(profile);
    }
    this.writeJsonAtomic(this.personasFilePath(), list);
    return profile;
  }

  deletePersona(id: string): boolean {
    if (!id || !id.trim()) return false;
    const safeId = sanitizeId(id, 'persona');
    const list = this.listPersonas();
    const next = list.filter((p) => p.id !== id && p.id !== safeId);
    if (next.length === list.length) return false;
    this.writeJsonAtomic(this.personasFilePath(), next);
    for (const camp of this.listCampaigns()) {
      if (camp.personaId && (camp.personaId === id || camp.personaId === safeId)) {
        this.saveCampaign({ ...camp, personaId: undefined });
      }
    }
    return true;
  }

  // ---- Worldbooks ----
  listWorldbooks(): WorldbookData[] {
    const dir = path.join(this.dataDir, 'worldbooks');
    if (!fs.existsSync(dir)) return [];
    const out: WorldbookData[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const parsed = readWorldbookDirectory(path.join(dir, entry.name));
      if (parsed) out.push(parsed);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getWorldbook(id: string): WorldbookData | null {
    if (!id) return null;
    return readWorldbookDirectory(this.worldbookDir(id));
  }

  saveWorldbook(wb: WorldbookData, options?: SaveAssetOptions): WorldbookData {
    const safeId = sanitizeId(wb.id || wb.name, 'wb');
    const normalized: WorldbookData = { ...wb, id: safeId };
    const dir = this.worldbookDir(safeId);
    const isNew = !fs.existsSync(path.join(dir, 'meta.json'));
    if (!isNew && options?.autoCommit === false) {
      ensureAssetGitRepo(dir, `init: worldbook "${normalized.name}"`);
    }
    writeWorldbookDirectory(dir, normalized, (p, c) => this.writeFileAtomic(p, c));
    if (options?.autoCommit !== false) {
      const msg =
        options?.commitMessage ||
        (isNew ? `init: worldbook "${normalized.name}"` : `update: worldbook "${normalized.name}"`);
      commitAssetRepo(dir, msg);
    } else {
      ensureAssetGitRepo(dir, `init: worldbook "${normalized.name}"`);
    }
    return normalized;
  }

  deleteWorldbook(id: string): boolean {
    const safeId = sanitizeId(id, 'wb');
    const dir = this.worldbookDir(safeId);
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    for (const camp of this.listCampaigns()) {
      if (camp.activeWorldbookIds.includes(safeId)) {
        this.saveCampaign({
          ...camp,
          activeWorldbookIds: camp.activeWorldbookIds.filter((wid) => wid !== safeId),
        });
      }
    }
    return removed;
  }

  // ---- Campaigns ----
  private campaignDir(campaignId: string): string {
    return this.assertInDataDir(path.join(this.dataDir, 'campaigns', sanitizeId(campaignId, 'camp')));
  }

  listCampaigns(): CampaignMeta[] {
    const base = path.join(this.dataDir, 'campaigns');
    const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
    return dirs
      .map((d) => this.readJsonSafe<CampaignMeta | null>(path.join(base, d.name, 'meta.json'), null))
      .filter((x): x is CampaignMeta => x !== null)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  getCampaign(campaignId: string): CampaignMeta | null {
    if (!campaignId) return null;
    return this.readJsonSafe<CampaignMeta | null>(
      path.join(this.campaignDir(campaignId), 'meta.json'),
      null,
    );
  }

  saveCampaign(meta: CampaignMeta): CampaignMeta {
    const safeId = sanitizeId(meta.id || meta.name, 'camp');
    const dir = this.campaignDir(safeId);
    fs.mkdirSync(path.join(dir, 'turns'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'archive-snapshots'), { recursive: true });
    const normalized: CampaignMeta = {
      ...meta,
      id: safeId,
      updatedAt: new Date().toISOString(),
    };
    this.writeJsonAtomic(path.join(dir, 'meta.json'), normalized);
    return normalized;
  }

  getDefaultPresetId(host: 'agy' | 'codex' = 'agy'): string {
    const cfg = this.getConfig();
    if (host === 'codex') {
      return (cfg.codexActivePresetId || cfg.activePresetId || '').trim();
    }
    return (cfg.activePresetId || '').trim();
  }

  setDefaultPresetId(presetId: string, host: 'agy' | 'codex' = 'agy'): void {
    const clean = String(presetId || '').trim();
    if (!clean) return;
    if (host === 'codex') {
      this.saveConfig({ codexActivePresetId: clean });
    } else {
      this.saveConfig({ activePresetId: clean });
    }
  }

  createCampaign(input: {
    name: string;
    cardId: string;
    presetId?: string;
    host?: 'agy' | 'codex';
    userName?: string;
    userPersona?: string;
    activeWorldbookIds?: string[];
    activeExtensionIds?: string[];
    skipActivate?: boolean;
  }): CampaignMeta {
    const now = new Date().toISOString();
    const cfg = this.getConfig();
    const prevCamp = cfg.activeCampaignId ? this.getCampaign(cfg.activeCampaignId) : null;
    const resolvedExtensionIds = Array.isArray(input.activeExtensionIds)
      ? Array.from(new Set(input.activeExtensionIds.map((x) => String(x).trim()).filter(Boolean)))
      : Array.isArray(cfg.defaultExtensionIds)
        ? [...cfg.defaultExtensionIds]
        : Array.isArray(prevCamp?.activeExtensionIds)
          ? [...prevCamp.activeExtensionIds]
          : [];
    const id = sanitizeId(`${input.name}_${Date.now().toString(36).slice(-4)}`, 'camp');
    const meta: CampaignMeta = {
      id,
      name: input.name,
      cardId: input.cardId,
      presetId: input.presetId || this.getDefaultPresetId(input.host) || '',
      activeWorldbookIds: input.activeWorldbookIds || [],
      ...(resolvedExtensionIds.length > 0 ? { activeExtensionIds: resolvedExtensionIds } : {}),
      greetingIndex: 0,
      userName: input.userName || 'User',
      userPersona: input.userPersona || '',
      mode: 'theater',
      arcNumber: 1,
      keepTailTurns: 5,
      warnTokenK: 300,
      createdAt: now,
      updatedAt: now,
      compactionCount: 0,
      authorsNote: '',
    };
    this.saveCampaign(meta);
    if (!input.skipActivate) {
      this.saveConfig({ activeCampaignId: meta.id });
    }
    return meta;
  }

  deleteCampaign(campaignId: string): boolean {
    const safeCampId = sanitizeId(campaignId, 'camp');
    const dir = this.campaignDir(safeCampId);
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    const cfg = this.getConfig();
    if (cfg.activeCampaignId === safeCampId || cfg.activeCampaignId === campaignId) {
      const remaining = this.listCampaigns();
      this.saveConfig({ activeCampaignId: remaining[0]?.id || '' });
    }
    // Remove stale runtime conversation bindings & active turn contexts for the deleted campaign
    const hookState = this.getHookState();
    for (const [convId, meta] of Object.entries(hookState.conversations || {})) {
      if (meta?.campaignId === safeCampId || meta?.campaignId === campaignId) {
        this.deleteConversationHookState(convId);
        this.clearActiveTurnContext(convId);
      }
    }
    for (const turnCtx of this.listActiveTurnContexts(365 * 24 * 60 * 60 * 1000)) {
      if (turnCtx.campaignId === safeCampId || turnCtx.campaignId === campaignId) {
        this.clearActiveTurnContext(turnCtx.conversationId);
      }
    }
    const activeTurn = this.getActiveTurnContext();
    if (activeTurn && (activeTurn.campaignId === safeCampId || activeTurn.campaignId === campaignId)) {
      this.clearActiveTurnContext();
    }
    return removed;
  }

  // ---- Turns (JSONL per Arc) ----
  private arcFilePath(campaignId: string, arc: number): string {
    return this.assertInDataDir(path.join(this.campaignDir(campaignId), 'turns', `arc-${arc}.jsonl`));
  }

  listArcNumbers(campaignId: string): number[] {
    const turnsDir = path.join(this.campaignDir(campaignId), 'turns');
    if (!fs.existsSync(turnsDir)) return [];
    return fs
      .readdirSync(turnsDir)
      .map((f) => /^arc-(\d+)\.jsonl$/.exec(f))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  }

  readArcTurns(campaignId: string, arc: number): StoryTurn[] {
    const fp = this.arcFilePath(campaignId, arc);
    if (!fs.existsSync(fp)) return [];
    const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const out: StoryTurn[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as StoryTurn;
        if (typeof parsed.userMessage === 'string' && /<(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b/i.test(parsed.userMessage)) {
          parsed.userMessage = sanitizeHostUserMessage(parsed.userMessage);
        }
        if (
          typeof parsed.game === 'string' &&
          /(?:<\/?(?:game|thought|thinking|scratchpad|antThinking)\b|^\s*>\s*\[!(?:note|tip|important|warning|caution)\])/i.test(
            parsed.game,
          )
        ) {
          parsed.game = stripLegacyStoryWrappers(parsed.game);
        }
        out.push(parsed);
      } catch {
        // skip corrupted line
      }
    }
    return out;
  }

  readAllTurns(campaignId: string): StoryTurn[] {
    const arcs = this.listArcNumbers(campaignId);
    const all: StoryTurn[] = [];
    for (const arc of arcs) {
      all.push(...this.readArcTurns(campaignId, arc));
    }
    return all;
  }

  private writeArcTurnsAtomic(campaignId: string, arc: number, turns: StoryTurn[]): void {
    const fp = this.arcFilePath(campaignId, arc);
    const body = turns.map((t) => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : '');
    this.writeFileAtomic(fp, body);
  }

  /** Replace all stored turns for an arc atomically (used by lossless bundle restore). */
  replaceArcTurns(campaignId: string, arc: number, turns: StoryTurn[]): void {
    const meta = this.getCampaign(campaignId);
    if (!meta) throw new Error(`Campaign not found: ${campaignId}`);
    const safeArc = Math.max(1, Math.floor(Number(arc) || 1));
    this.writeArcTurnsAtomic(campaignId, safeArc, turns);
  }

  appendTurn(
    campaignId: string,
    turnInput: Omit<StoryTurn, 'id' | 'floor' | 'arc' | 'timestamp'>,
    explicitFloor?: number,
    explicitArc?: number,
  ): StoryTurn {
    const meta = this.getCampaign(campaignId);
    if (!meta) throw new Error(`Campaign not found: ${campaignId}`);
    const targetArc =
      typeof explicitArc === 'number' && explicitArc >= 1 ? explicitArc : meta.arcNumber;
    const all = this.readAllTurns(campaignId);
    const fallbackFloor = all.length > 0 ? Math.max(...all.map((t) => t.floor)) + 1 : 1;
    const nextFloor =
      typeof explicitFloor === 'number' && explicitFloor >= 1 ? explicitFloor : fallbackFloor;
    const turn: StoryTurn = {
      id: `turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      floor: nextFloor,
      arc: targetArc,
      timestamp: new Date().toISOString(),
      ...turnInput,
    };
    const fp = this.arcFilePath(campaignId, targetArc);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.appendFileSync(fp, JSON.stringify(turn) + '\n', 'utf8');
    this.saveCampaign(meta);
    return turn;
  }

  updateTurnMeta(
    campaignId: string,
    floor: number,
    patch: { starred?: boolean; starNote?: string; folded?: boolean },
    turnId?: string,
  ): StoryTurn | null {
    for (const arc of this.listArcNumbers(campaignId)) {
      const turns = this.readArcTurns(campaignId, arc);
      const idx = turnId
        ? turns.findIndex((t) => t.id === turnId)
        : turns.findIndex((t) => t.floor === floor);
      if (idx !== -1) {
        turns[idx] = { ...turns[idx], ...patch };
        if (patch.starred === false) delete turns[idx].starNote;
        this.writeArcTurnsAtomic(campaignId, arc, turns);
        return turns[idx];
      }
    }
    return null;
  }

  /** Backfill/update turn content fields (e.g. streamed prose captured by Stop hook in chat_inline mode) */
  updateTurnContent(
    campaignId: string,
    turnId: string,
    patch: Partial<
      Pick<
        StoryTurn,
        | 'userMessage'
        | 'game'
        | 'comment'
        | 'tags'
        | 'hud'
        | 'panels'
        | 'varsSnapshot'
        | 'amendInstruction'
        | 'cgCue'
        | 'cgAssets'
      >
    >,
  ): StoryTurn | null {
    if (!turnId) return null;
    for (const arc of this.listArcNumbers(campaignId)) {
      const turns = this.readArcTurns(campaignId, arc);
      const idx = turns.findIndex((t) => t.id === turnId);
      if (idx !== -1) {
        turns[idx] = { ...turns[idx], ...patch };
        this.writeArcTurnsAtomic(campaignId, arc, turns);
        return turns[idx];
      }
    }
    return null;
  }

  // ---- Branch Tree (Git-style DAG per campaign) ----
  private branchesFilePath(campaignId: string): string {
    return this.assertInDataDir(path.join(this.campaignDir(campaignId), 'branches.json'));
  }

  public branchDir(campaignId: string, branchId: string): string {
    const safeBranch = sanitizeId(branchId, 'br');
    return this.assertInDataDir(path.join(this.campaignDir(campaignId), 'branches', safeBranch));
  }

  public campaignCgDir(campaignId: string): string {
    return this.assertInDataDir(path.join(this.campaignDir(campaignId), 'cg'));
  }

  public campaignVisualNotesPath(campaignId: string): string {
    return this.assertInDataDir(path.join(this.campaignDir(campaignId), 'visual-notes.md'));
  }

  getCampaignVisualNotes(campaignId: string): string {
    if (!campaignId) return '';
    const fp = this.campaignVisualNotesPath(campaignId);
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveCampaignVisualNotes(campaignId: string, markdown: string): void {
    if (!campaignId) throw new Error('campaignId is required');
    const fp = this.campaignVisualNotesPath(campaignId);
    const clean = String(markdown || '').trim();
    if (clean) {
      this.writeFileAtomic(fp, `${clean}\n`);
    } else if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
  }

  public cgSecretsPath(): string {
    return this.assertInDataDir(path.join(this.dataDir, 'runtime', 'cg-secrets.json'));
  }

  getCgSecrets(): CgSecrets {
    return this.readJsonSafe<CgSecrets>(this.cgSecretsPath(), {});
  }

  saveCgSecrets(patch: Partial<CgSecrets>): CgSecrets {
    const cur = this.getCgSecrets();
    const next: CgSecrets = { ...cur };
    if (patch.openaiApiKey !== undefined) {
      const v = String(patch.openaiApiKey || '').trim();
      if (v) next.openaiApiKey = v;
      else delete next.openaiApiKey;
    }
    if (patch.geminiApiKey !== undefined) {
      const v = String(patch.geminiApiKey || '').trim();
      if (v) next.geminiApiKey = v;
      else delete next.geminiApiKey;
    }
    const fp = this.cgSecretsPath();
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSyncWithRetry(tmp, fp);
    return next;
  }

  findCampaignByArtConversation(conversationId: string): CampaignMeta | null {
    const convId = String(conversationId || '').trim();
    if (!convId) return null;
    for (const camp of this.listCampaigns()) {
      if (camp.artConversationId && camp.artConversationId.trim() === convId) {
        return camp;
      }
    }
    return null;
  }

  cardAvatarFilePath(cardId: string): string | null {
    if (!cardId) return null;
    const card = this.getCard(cardId);
    if (!card?.avatarFile) return null;
    const safeName = path.basename(card.avatarFile);
    const dir = this.cardDir(card.id);
    const fp = this.assertInDataDir(path.join(dir, safeName));
    if (!isPathInside(dir, fp) || !fs.existsSync(fp)) return null;
    return fp;
  }

  /**
   * Ensure `branches.json` exists for a campaign, lazily migrating legacy linear
   * campaigns (1..meta.arcNumber + top-level archive/handoff/vars/snapshots) into
   * a lossless branch chain without modifying or deleting any legacy files.
   */
  ensureBranches(campaignId: string): CampaignBranch[] {
    if (!campaignId) return [];
    const meta = this.getCampaign(campaignId);
    if (!meta) return [];
    const fp = this.branchesFilePath(campaignId);
    if (fs.existsSync(fp)) {
      const existing = this.readJsonSafe<CampaignBranch[]>(fp, []);
      if (Array.isArray(existing) && existing.length > 0) return existing;
    }

    const now = meta.createdAt || new Date().toISOString();
    const maxArc = Math.max(1, meta.arcNumber || 1, ...this.listArcNumbers(campaignId));
    const sessions = this.getCampaignSessions(campaignId);
    const hookState = this.getHookState();

    const branches: CampaignBranch[] = [];
    let prevBranchId: string | undefined;

    for (let arc = 1; arc <= maxArc; arc++) {
      const id = `main_arc${arc}`;
      const prevTurns = arc > 1 ? this.readArcTurns(campaignId, arc - 1) : [];
      const prevLast = prevTurns[prevTurns.length - 1];

      // Find any known conversation for this arc (prefer sessions.json, fallback hook-state.json)
      const sess = sessions.find((s) => s.arcNumber === arc && !s.isFork);
      let convId = sess?.conversationId;
      let transcriptPath = sess?.transcriptPath;
      if (!convId) {
        const hookMatch = Object.entries(hookState.conversations || {}).find(
          ([, h]) => h.campaignId === campaignId && h.arcNumber === arc,
        );
        if (hookMatch) {
          convId = hookMatch[0];
          transcriptPath = hookMatch[1].transcriptPath;
        }
      }

      branches.push({
        id,
        label: arc === 1 ? '主线' : `主线 · 第 ${arc} 段`,
        arcNumber: arc,
        kind: arc === 1 ? 'root' : 'compaction',
        ...(prevBranchId ? { parentBranchId: prevBranchId } : {}),
        ...(prevLast ? { forkedFromTurnId: prevLast.id, forkedFromFloor: prevLast.floor } : {}),
        ...(convId ? { conversationId: convId } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
        compactionCount: Math.max(0, arc - 1),
        createdAt: now,
        updatedAt: meta.updatedAt || now,
        ...(arc === maxArc && meta.lastSyncedHeadTurnId
          ? { lastSyncedHeadTurnId: meta.lastSyncedHeadTurnId }
          : {}),
      });
      prevBranchId = id;
    }

    const headBranch = branches[branches.length - 1];
    const headDir = this.branchDir(campaignId, headBranch.id);
    fs.mkdirSync(path.join(headDir, 'archive-snapshots'), { recursive: true });

    // Migrate legacy top-level archive/draft/handoff/vars/snapshots into latest main branch dir (non-destructive copy)
    const campDir = this.campaignDir(campaignId);
    for (const fname of ['archive.md', 'archive-draft.md', 'handoff-tail.json', 'vars.json']) {
      const src = path.join(campDir, fname);
      const dst = path.join(headDir, fname);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        try {
          fs.copyFileSync(src, dst);
        } catch {
          // ignore
        }
      }
    }
    const legacySnapsDir = path.join(campDir, 'archive-snapshots');
    if (fs.existsSync(legacySnapsDir)) {
      for (const f of fs.readdirSync(legacySnapsDir)) {
        if (!f.endsWith('.md')) continue;
        const src = path.join(legacySnapsDir, f);
        const dst = path.join(headDir, 'archive-snapshots', f);
        if (!fs.existsSync(dst)) {
          try {
            fs.copyFileSync(src, dst);
          } catch {
            // ignore
          }
        }
      }
    }

    this.writeJsonAtomic(fp, branches);
    if (!meta.activeBranchId) {
      this.saveCampaign({ ...meta, activeBranchId: headBranch.id });
    }
    return branches;
  }

  listBranches(campaignId: string): CampaignBranch[] {
    return this.ensureBranches(campaignId);
  }

  getBranch(campaignId: string, branchId?: string): CampaignBranch | null {
    if (!campaignId) return null;
    const branches = this.ensureBranches(campaignId);
    if (branches.length === 0) return null;
    if (branchId) {
      const found = branches.find((b) => b.id === branchId);
      if (found) return found;
    }
    const meta = this.getCampaign(campaignId);
    if (meta?.activeBranchId) {
      const active = branches.find((b) => b.id === meta.activeBranchId);
      if (active) return active;
    }
    return branches[branches.length - 1] || null;
  }

  getActiveBranch(campaignId: string): CampaignBranch | null {
    return this.getBranch(campaignId);
  }

  findBranchByConversation(campaignId: string, conversationId: string): CampaignBranch | null {
    if (!campaignId || !conversationId) return null;
    const branches = this.ensureBranches(campaignId);
    return branches.find((b) => b.conversationId === conversationId) || null;
  }

  saveBranch(campaignId: string, branch: CampaignBranch): CampaignBranch {
    const branches = this.ensureBranches(campaignId);
    const normalized: CampaignBranch = {
      ...branch,
      id: sanitizeId(branch.id, 'br'),
      updatedAt: new Date().toISOString(),
    };
    const idx = branches.findIndex((b) => b.id === normalized.id);
    if (idx !== -1) branches[idx] = normalized;
    else branches.push(normalized);
    this.writeJsonAtomic(this.branchesFilePath(campaignId), branches);
    fs.mkdirSync(path.join(this.branchDir(campaignId, normalized.id), 'archive-snapshots'), {
      recursive: true,
    });
    return normalized;
  }

  /** Replace branches.json atomically (used by lossless bundle import without fabricating phantom branches). */
  replaceBranches(campaignId: string, branches: CampaignBranch[]): CampaignBranch[] {
    const seen = new Set<string>();
    const normalized: CampaignBranch[] = [];
    const now = new Date().toISOString();
    for (const b of branches) {
      if (!b || typeof b !== 'object') continue;
      const safeId = sanitizeId(b.id, 'br');
      if (seen.has(safeId)) continue;
      seen.add(safeId);
      const item: CampaignBranch = {
        ...b,
        id: safeId,
        label: typeof b.label === 'string' && b.label.trim() ? b.label.trim() : safeId,
        arcNumber: Math.max(1, Math.floor(Number(b.arcNumber) || 1)),
        kind: b.kind === 'compaction' || b.kind === 'fork' ? b.kind : 'root',
        compactionCount: Math.max(0, Math.floor(Number(b.compactionCount) || 0)),
        createdAt: typeof b.createdAt === 'string' && b.createdAt ? b.createdAt : now,
        updatedAt: typeof b.updatedAt === 'string' && b.updatedAt ? b.updatedAt : now,
      };
      normalized.push(item);
      fs.mkdirSync(path.join(this.branchDir(campaignId, safeId), 'archive-snapshots'), {
        recursive: true,
      });
    }
    if (normalized.length > 0) {
      this.writeJsonAtomic(this.branchesFilePath(campaignId), normalized);
    }
    return normalized;
  }

  /** Copy starting archive & handoffTail (and optional initial vars) from parent branch into a newly created fork branch */
  seedForkBranchState(
    campaignId: string,
    parentBranchId: string,
    childBranchId: string,
    initialVars?: Record<string, unknown>,
  ): void {
    const parentDir = this.branchDir(campaignId, parentBranchId);
    const childDir = this.branchDir(campaignId, childBranchId);
    fs.mkdirSync(path.join(childDir, 'archive-snapshots'), { recursive: true });
    for (const fname of ['archive.md', 'handoff-tail.json']) {
      const src = path.join(parentDir, fname);
      const dst = path.join(childDir, fname);
      if (fs.existsSync(src)) {
        try {
          fs.copyFileSync(src, dst);
        } catch {
          // ignore
        }
      }
    }
    if (initialVars && Object.keys(initialVars).length > 0) {
      this.saveCampaignVars(campaignId, initialVars, childBranchId);
    }
  }

  private resolveStateDir(campaignId: string, branchId?: string): string {
    const branch = this.getBranch(campaignId, branchId);
    if (branch) {
      const dir = this.branchDir(campaignId, branch.id);
      fs.mkdirSync(path.join(dir, 'archive-snapshots'), { recursive: true });
      return dir;
    }
    return this.campaignDir(campaignId);
  }

  // ---- 6-Dim Director Archive & Handoff Tail (Per-Branch Isolated!) ----
  getArchive(campaignId: string, branchId?: string): string {
    if (!campaignId) return '';
    const fp = this.assertInDataDir(path.join(this.resolveStateDir(campaignId, branchId), 'archive.md'));
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveArchive(campaignId: string, markdown: string, branchId?: string): void {
    if (!campaignId) throw new Error('campaignId is required');
    const fp = this.assertInDataDir(path.join(this.resolveStateDir(campaignId, branchId), 'archive.md'));
    const clean = String(markdown || '').trim();
    if (clean) {
      this.writeFileAtomic(fp, `${clean}\n`);
    } else if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
  }

  getArchiveDraft(campaignId: string, branchId?: string): string {
    if (!campaignId) return '';
    const fp = this.assertInDataDir(
      path.join(this.resolveStateDir(campaignId, branchId), 'archive-draft.md'),
    );
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveArchiveDraft(campaignId: string, draftMarkdown: string, branchId?: string): void {
    const fp = this.assertInDataDir(
      path.join(this.resolveStateDir(campaignId, branchId), 'archive-draft.md'),
    );
    this.writeFileAtomic(fp, draftMarkdown.trim() + '\n');
  }

  clearArchiveDraft(campaignId: string, branchId?: string): void {
    const fp = this.assertInDataDir(
      path.join(this.resolveStateDir(campaignId, branchId), 'archive-draft.md'),
    );
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  }

  getHandoffTail(campaignId: string, branchId?: string): HandoffTailTurn[] {
    if (!campaignId) return [];
    return this.readJsonSafe<HandoffTailTurn[]>(
      path.join(this.resolveStateDir(campaignId, branchId), 'handoff-tail.json'),
      [],
    );
  }

  saveHandoffTail(
    campaignId: string,
    turns: HandoffTailTurn[],
    branchId?: string,
  ): HandoffTailTurn[] {
    const clean = Array.isArray(turns) ? turns : [];
    this.writeJsonAtomic(
      path.join(this.resolveStateDir(campaignId, branchId), 'handoff-tail.json'),
      clean,
    );
    return clean;
  }

  getCampaignVars(campaignId: string, branchId?: string): Record<string, unknown> {
    if (!campaignId) return {};
    return this.readJsonSafe<Record<string, unknown>>(
      path.join(this.resolveStateDir(campaignId, branchId), 'vars.json'),
      {},
    );
  }

  saveCampaignVars(
    campaignId: string,
    vars: Record<string, unknown>,
    branchId?: string,
  ): Record<string, unknown> {
    const clean = vars && typeof vars === 'object' && !Array.isArray(vars) ? vars : {};
    this.writeJsonAtomic(path.join(this.resolveStateDir(campaignId, branchId), 'vars.json'), clean);
    return clean;
  }

  mergeCampaignVars(
    campaignId: string,
    patch: Record<string, unknown>,
    branchId?: string,
  ): Record<string, unknown> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return this.getCampaignVars(campaignId, branchId);
    }
    const current = this.getCampaignVars(campaignId, branchId);
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return this.saveCampaignVars(campaignId, next, branchId);
  }

  /**
   * Commit approved 6-dim archive for a specific branch:
   * - `advanceArc: false`: updates archive in-place on `sourceBranch` (backing up prior version).
   * - `advanceArc: true`: creates a NEW child compaction branch under `sourceBranch` with its own
   *   isolated `archive.md`, `handoff-tail.json`, and `vars.json`, sets `pendingNextBranchId`
   *   for the next new conversation, and NEVER overwrites sibling branches!
   */
  commitArchiveAndAdvanceArc(
    campaignId: string,
    approvedArchiveMarkdown: string,
    options?: {
      advanceArc?: boolean;
      keepTailTurns?: number;
      turnsOverride?: StoryTurn[];
      branchId?: string;
    },
  ): { meta: CampaignMeta; branch: CampaignBranch; tailCount: number; snapshotPath: string } {
    const meta = this.getCampaign(campaignId);
    if (!meta) throw new Error(`Campaign not found: ${campaignId}`);
    const sourceBranch = this.getBranch(campaignId, options?.branchId);
    if (!sourceBranch) throw new Error(`No branch found for campaign: ${campaignId}`);

    const sourceDir = this.branchDir(campaignId, sourceBranch.id);
    const prev = this.getArchive(campaignId, sourceBranch.id);
    const snapName = `arc-${sourceBranch.arcNumber}_${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
    const snapshotPath = this.assertInDataDir(path.join(sourceDir, 'archive-snapshots', snapName));
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    if (prev) {
      this.writeFileAtomic(snapshotPath, prev);
    }

    const keepN = Math.max(0, Math.min(100, options?.keepTailTurns ?? meta.keepTailTurns));
    const sourceTurns = options?.turnsOverride ?? this.readAllTurns(campaignId);
    const lastSourceTurn = sourceTurns[sourceTurns.length - 1];
    const tail: HandoffTailTurn[] =
      keepN > 0
        ? sourceTurns.slice(-keepN).map((t) => ({
            floor: t.floor,
            arc: t.arc,
            mode: t.mode,
            userMessage: t.userMessage,
            game: t.game,
            comment: t.comment || undefined,
            ...(t.status ? { status: t.status } : {}),
            ...(t.tags && Object.keys(t.tags).length > 0 ? { tags: t.tags } : {}),
            ...(t.hud && Object.keys(t.hud).length > 0 ? { hud: t.hud } : {}),
          }))
        : [];

    const shouldAdvance = options?.advanceArc !== false;
    this.clearArchiveDraft(campaignId, sourceBranch.id);

    if (!shouldAdvance) {
      const archivePath = this.assertInDataDir(path.join(sourceDir, 'archive.md'));
      this.writeFileAtomic(archivePath, approvedArchiveMarkdown.trim() + '\n');
      const updated = this.saveCampaign({
        ...meta,
        keepTailTurns: keepN,
        lastCompactedAt: new Date().toISOString(),
        activeBranchId: sourceBranch.id,
      });
      return { meta: updated, branch: sourceBranch, tailCount: tail.length, snapshotPath };
    }

    // Create a brand-new child compaction branch under sourceBranch
    const nextArc = sourceBranch.arcNumber + 1;
    const isMainLine = sourceBranch.id.startsWith('main_');
    const existingBranches = this.listBranches(campaignId);
    let childId = isMainLine
      ? `main_arc${nextArc}`
      : `br_arc${nextArc}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    if (existingBranches.some((b) => b.id === childId)) {
      childId = `br_arc${nextArc}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    }

    const baseLineLabel = sourceBranch.label.replace(/\s*·\s*第\s*\d+\s*段.*$/, '').trim() || '分支';
    const childBranch = this.saveBranch(campaignId, {
      id: childId,
      label: `${baseLineLabel} · 第 ${nextArc} 段`,
      arcNumber: nextArc,
      kind: 'compaction',
      parentBranchId: sourceBranch.id,
      ...(lastSourceTurn
        ? { forkedFromTurnId: lastSourceTurn.id, forkedFromFloor: lastSourceTurn.floor }
        : {}),
      compactionCount: (sourceBranch.compactionCount || 0) + 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const childDir = this.branchDir(campaignId, childBranch.id);
    this.writeFileAtomic(path.join(childDir, 'archive.md'), approvedArchiveMarkdown.trim() + '\n');
    this.writeJsonAtomic(path.join(childDir, 'handoff-tail.json'), tail);
    const currentVars = this.getCampaignVars(campaignId, sourceBranch.id);
    if (Object.keys(currentVars).length > 0) {
      this.saveCampaignVars(campaignId, currentVars, childBranch.id);
    }
    // Also copy pre-compaction snapshot into child branch's snapshot list for convenient rollback
    if (prev) {
      this.writeFileAtomic(path.join(childDir, 'archive-snapshots', snapName), prev);
    }

    const updated = this.saveCampaign({
      ...meta,
      arcNumber: Math.max(meta.arcNumber || 1, nextArc),
      keepTailTurns: keepN,
      lastCompactedAt: new Date().toISOString(),
      compactionCount: (meta.compactionCount || 0) + 1,
      activeBranchId: childBranch.id,
      pendingNextBranchId: childBranch.id,
      pinnedTimelineId: undefined,
      lastSyncedHeadTurnId: undefined,
    });

    return { meta: updated, branch: childBranch, tailCount: tail.length, snapshotPath };
  }

  // ---- Archive Snapshots (Per-Branch) ----
  private resolveArchiveSnapshotPath(
    campaignId: string,
    filename: string,
    branchId?: string,
  ): { safeName: string; fullPath: string } {
    const raw = String(filename || '').trim();
    const safeName = path.basename(raw);
    if (
      !safeName ||
      safeName === '.' ||
      safeName === '..' ||
      safeName === '.md' ||
      !safeName.endsWith('.md') ||
      safeName.includes('/') ||
      safeName.includes('\\')
    ) {
      throw new Error(`Invalid archive snapshot filename: ${filename}`);
    }
    const snapDir = this.assertInDataDir(
      path.join(this.resolveStateDir(campaignId, branchId), 'archive-snapshots'),
    );
    const fullPath = this.assertInDataDir(path.join(snapDir, safeName));
    if (!isPathInside(snapDir, fullPath) || fullPath === snapDir) {
      throw new Error(`Archive snapshot escapes snapshot directory: ${filename}`);
    }
    return { safeName, fullPath };
  }

  listArchiveSnapshots(campaignId: string, branchId?: string): ArchiveSnapshotInfo[] {
    if (!campaignId) return [];
    const snapDir = this.assertInDataDir(
      path.join(this.resolveStateDir(campaignId, branchId), 'archive-snapshots'),
    );
    if (!fs.existsSync(snapDir)) return [];
    const entries: Array<ArchiveSnapshotInfo & { mtimeNs: bigint }> = [];
    for (const file of fs.readdirSync(snapDir)) {
      if (!file.endsWith('.md')) continue;
      const safeName = path.basename(file);
      const fp = this.assertInDataDir(path.join(snapDir, safeName));
      try {
        const stat = fs.statSync(fp, { bigint: true });
        if (!stat.isFile()) continue;
        const content = fs.readFileSync(fp, 'utf8');
        entries.push({
          filename: safeName,
          createdAt: new Date(Number(stat.mtimeMs)).toISOString(),
          sizeBytes: Number(stat.size),
          preview: content.trim().slice(0, 160),
          mtimeNs: stat.mtimeNs,
        });
      } catch {
        // skip unreadable snapshot
      }
    }
    entries.sort((a, b) => {
      if (b.mtimeNs !== a.mtimeNs) return b.mtimeNs > a.mtimeNs ? 1 : -1;
      return b.filename.localeCompare(a.filename);
    });
    return entries.map(({ mtimeNs: _mtimeNs, ...info }) => info);
  }

  readArchiveSnapshot(campaignId: string, filename: string, branchId?: string): string {
    const { safeName, fullPath } = this.resolveArchiveSnapshotPath(campaignId, filename, branchId);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new Error(`Archive snapshot not found: ${safeName}`);
    }
    return fs.readFileSync(fullPath, 'utf8');
  }

  restoreArchiveSnapshot(
    campaignId: string,
    filename: string,
    branchId?: string,
  ): { archive: string; backupSnapshot: string } {
    const meta = this.getCampaign(campaignId);
    if (!meta) throw new Error(`Campaign not found: ${campaignId}`);
    const branch = this.getBranch(campaignId, branchId);
    const targetContent = this.readArchiveSnapshot(campaignId, filename, branch?.id);
    const dir = this.resolveStateDir(campaignId, branch?.id);
    const snapDir = this.assertInDataDir(path.join(dir, 'archive-snapshots'));
    fs.mkdirSync(snapDir, { recursive: true });

    let backupSnapshot = '';
    const currentArchive = this.getArchive(campaignId, branch?.id);
    if (currentArchive.trim()) {
      const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}_${crypto.randomBytes(2).toString('hex')}`;
      backupSnapshot = `pre-restore_arc-${branch?.arcNumber ?? meta.arcNumber}_${stamp}.md`;
      const backupPath = this.assertInDataDir(path.join(snapDir, backupSnapshot));
      this.writeFileAtomic(backupPath, currentArchive);
    }

    const archivePath = this.assertInDataDir(path.join(dir, 'archive.md'));
    this.writeFileAtomic(archivePath, targetContent);

    return { archive: targetContent, backupSnapshot };
  }

  // ---- Active Turn Routing Context (per-conversation isolated + latest pointer) ----
  private convTurnPath(conversationId: string): string {
    return this.assertInDataDir(
      path.join(this.dataDir, 'runtime', 'conv-turns', `${sanitizeId(conversationId, 'conv')}.json`),
    );
  }

  getActiveTurnContext(): ActiveTurnContext | null {
    return this.readJsonSafe<ActiveTurnContext | null>(
      path.join(this.dataDir, 'runtime', 'active-turn.json'),
      null,
    );
  }

  getConversationTurnContext(conversationId: string): ActiveTurnContext | null {
    const convId = (conversationId || '').trim();
    if (!convId) return null;
    const perConv = this.readJsonSafe<ActiveTurnContext | null>(this.convTurnPath(convId), null);
    if (perConv && perConv.conversationId === convId) return perConv;
    const legacy = this.getActiveTurnContext();
    if (legacy && legacy.conversationId === convId) return legacy;
    return null;
  }

  listActiveTurnContexts(maxAgeMs = 10 * 60 * 1000): ActiveTurnContext[] {
    const dir = path.join(this.dataDir, 'runtime', 'conv-turns');
    const out: ActiveTurnContext[] = [];
    const seen = new Set<string>();
    const nowMs = Date.now();
    if (fs.existsSync(dir)) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.tmp.'));
      } catch {
        files = [];
      }
      for (const f of files) {
        const fp = path.join(dir, f);
        const rec = this.readJsonSafe<ActiveTurnContext | null>(fp, null);
        if (!rec || !rec.conversationId) continue;
        const ts = Date.parse(rec.updatedAt || '');
        if (Number.isFinite(ts) && nowMs - ts > 24 * 60 * 60 * 1000) {
          try {
            fs.unlinkSync(fp);
          } catch {
            // ignore
          }
          continue;
        }
        if (Number.isFinite(ts) && nowMs - ts >= -60_000 && nowMs - ts <= maxAgeMs) {
          out.push(rec);
          seen.add(rec.conversationId);
        }
      }
    }
    const legacy = this.getActiveTurnContext();
    if (legacy && legacy.conversationId && !seen.has(legacy.conversationId)) {
      const ts = Date.parse(legacy.updatedAt || '');
      if (Number.isFinite(ts) && nowMs - ts >= -60_000 && nowMs - ts <= maxAgeMs) {
        out.push(legacy);
      }
    }
    out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return out;
  }

  saveActiveTurnContext(ctx: ActiveTurnContext): void {
    if (ctx.conversationId && ctx.conversationId.trim()) {
      this.writeJsonAtomic(this.convTurnPath(ctx.conversationId.trim()), ctx);
    }
    this.writeJsonAtomic(path.join(this.dataDir, 'runtime', 'active-turn.json'), ctx);
  }

  markConversationTurnFinished(conversationId?: string): void {
    const convId = (conversationId || '').trim();
    if (!convId) return;
    const existing = this.getConversationTurnContext(convId);
    if (!existing) return;
    const next: ActiveTurnContext = {
      ...existing,
      inFlight: false,
      captureFromStepIndex: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.writeJsonAtomic(this.convTurnPath(convId), next);
    const legacy = this.getActiveTurnContext();
    if (legacy && legacy.conversationId === convId) {
      this.writeJsonAtomic(path.join(this.dataDir, 'runtime', 'active-turn.json'), next);
    }
  }

  clearActiveTurnContext(conversationId?: string): void {
    if (conversationId && conversationId.trim()) {
      const convFp = this.convTurnPath(conversationId.trim());
      if (fs.existsSync(convFp)) {
        try {
          fs.unlinkSync(convFp);
        } catch {
          // ignore
        }
      }
    }
    const fp = this.assertInDataDir(path.join(this.dataDir, 'runtime', 'active-turn.json'));
    if (!fs.existsSync(fp)) return;
    if (conversationId) {
      const cur = this.getActiveTurnContext();
      if (cur && cur.conversationId !== conversationId) return;
    }
    try {
      fs.unlinkSync(fp);
    } catch {
      // ignore
    }
  }

  // ---- Taste Anchors (4 layers: global -> card -> card×preset -> campaign) ----
  private normalizeTasteAssetId(rawId: string | undefined, fallback: 'card' | 'preset'): string | null {
    const trimmed = String(rawId || '').trim();
    if (!trimmed || /[\\/]|\.\./.test(trimmed)) return null;
    return sanitizeId(trimmed, fallback);
  }

  public cardTasteAnchorsPath(cardId: string): string {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    if (!safeCardId) throw new Error('Invalid cardId for taste anchors');
    const dir = this.cardDir(safeCardId);
    const fp = this.assertInDataDir(path.join(dir, 'taste-anchors.md'));
    if (!isPathInside(dir, fp)) throw new Error('Card taste anchors path escapes card directory');
    return fp;
  }

  public cardPresetTasteAnchorsPath(cardId: string, presetId: string): string {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    const safePresetId = this.normalizeTasteAssetId(presetId, 'preset');
    if (!safeCardId) throw new Error('Invalid cardId for card×preset taste anchors');
    if (!safePresetId) throw new Error('Invalid presetId for card×preset taste anchors');
    const dir = this.cardDir(safeCardId);
    const fp = this.assertInDataDir(path.join(dir, 'taste-by-preset', `${safePresetId}.md`));
    if (!isPathInside(dir, fp)) throw new Error('Card×preset taste path escapes card directory');
    return fp;
  }

  getGlobalTasteAnchors(): string {
    const fp = this.assertInDataDir(path.join(this.dataDir, 'taste-anchors.md'));
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveGlobalTasteAnchors(markdown: string): void {
    const fp = this.assertInDataDir(path.join(this.dataDir, 'taste-anchors.md'));
    const clean = String(markdown || '').trim();
    this.writeFileAtomic(fp, clean ? `${clean}\n` : '');
  }

  getCardTasteAnchors(cardId: string): string {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    if (!safeCardId) return '';
    const fp = this.cardTasteAnchorsPath(safeCardId);
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveCardTasteAnchors(cardId: string, markdown: string, options?: SaveAssetOptions): void {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    if (!safeCardId) {
      throw new Error('cardId is required');
    }
    const dir = this.cardDir(safeCardId);
    if (!fs.existsSync(path.join(dir, 'meta.json'))) {
      throw new Error(`未找到角色卡：${cardId}`);
    }
    const fp = this.cardTasteAnchorsPath(safeCardId);
    const clean = String(markdown || '').trim();
    if (clean) {
      this.writeFileAtomic(fp, `${clean}\n`);
    } else if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
    if (options?.autoCommit !== false) {
      commitAssetRepo(
        dir,
        options?.commitMessage ||
          (clean ? 'taste: update card taste anchors' : 'taste: clear card taste anchors'),
      );
    }
  }

  getCardPresetTasteAnchors(cardId: string, presetId: string): string {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    const safePresetId = this.normalizeTasteAssetId(presetId, 'preset');
    if (!safeCardId || !safePresetId) return '';
    const fp = this.cardPresetTasteAnchorsPath(safeCardId, safePresetId);
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveCardPresetTasteAnchors(
    cardId: string,
    presetId: string,
    markdown: string,
    options?: SaveAssetOptions,
  ): void {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    const safePresetId = this.normalizeTasteAssetId(presetId, 'preset');
    if (!safeCardId) {
      throw new Error('cardId is required');
    }
    if (!safePresetId) {
      throw new Error('presetId is required');
    }
    const dir = this.cardDir(safeCardId);
    if (!fs.existsSync(path.join(dir, 'meta.json'))) {
      throw new Error(`未找到角色卡：${cardId}`);
    }
    const fp = this.cardPresetTasteAnchorsPath(safeCardId, safePresetId);
    const subDir = path.dirname(fp);
    const clean = String(markdown || '').trim();
    if (clean) {
      this.writeFileAtomic(fp, `${clean}\n`);
    } else {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
      if (fs.existsSync(subDir)) {
        try {
          if (fs.readdirSync(subDir).length === 0) fs.rmdirSync(subDir);
        } catch {
          // ignore
        }
      }
    }
    if (options?.autoCommit !== false) {
      commitAssetRepo(
        dir,
        options?.commitMessage ||
          (clean
            ? `taste: update card×preset taste anchors (${safePresetId})`
            : `taste: clear card×preset taste anchors (${safePresetId})`),
      );
    }
  }

  listCardPresetTasteAnchors(cardId: string): Array<{ presetId: string; content: string }> {
    const safeCardId = this.normalizeTasteAssetId(cardId, 'card');
    if (!safeCardId) return [];
    const subDir = this.assertInDataDir(path.join(this.cardDir(safeCardId), 'taste-by-preset'));
    if (!fs.existsSync(subDir)) return [];
    const out: Array<{ presetId: string; content: string }> = [];
    try {
      const files = fs
        .readdirSync(subDir)
        .filter((f) => f.endsWith('.md'))
        .sort((a, b) => a.localeCompare(b));
      for (const f of files) {
        const fp = this.assertInDataDir(path.join(subDir, f));
        if (!isPathInside(subDir, fp)) continue;
        const content = fs.readFileSync(fp, 'utf8').trim();
        if (content) {
          out.push({ presetId: f.slice(0, -3), content });
        }
      }
    } catch {
      // ignore transient read errors
    }
    return out;
  }

  getCampaignTasteAnchors(campaignId: string): string {
    if (!campaignId) return '';
    const fp = this.assertInDataDir(path.join(this.campaignDir(campaignId), 'taste-anchors.md'));
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveCampaignTasteAnchors(campaignId: string, markdown: string): void {
    if (!campaignId || !campaignId.trim()) {
      throw new Error('campaignId is required');
    }
    const fp = this.assertInDataDir(path.join(this.campaignDir(campaignId), 'taste-anchors.md'));
    const clean = String(markdown || '').trim();
    this.writeFileAtomic(fp, clean ? `${clean}\n` : '');
  }

  resolveEffectiveTasteAnchors(params: {
    campaignId?: string;
    cardId?: string;
    presetId?: string;
  } = {}): ResolvedTasteAnchors {
    const camp = params.campaignId ? this.getCampaign(params.campaignId) : null;
    const cardId = String(params.cardId !== undefined ? params.cardId : camp?.cardId || '').trim();
    const presetId = String(
      params.presetId !== undefined
        ? params.presetId
        : camp?.presetId || this.getConfig().activePresetId || '',
    ).trim();

    const globalText = this.getGlobalTasteAnchors().trim();
    const cardText = cardId ? this.getCardTasteAnchors(cardId).trim() : '';
    const cardPresetText =
      cardId && presetId ? this.getCardPresetTasteAnchors(cardId, presetId).trim() : '';
    const campaignText = params.campaignId
      ? this.getCampaignTasteAnchors(params.campaignId).trim()
      : '';

    const layers: Array<{ raw: string; labeled: string }> = [];
    if (globalText) {
      layers.push({ raw: globalText, labeled: `### 全局写作 Taste 锚点\n${globalText}` });
    }
    if (cardText) {
      layers.push({ raw: cardText, labeled: `### 角色卡专属 Taste 锚点\n${cardText}` });
    }
    if (cardPresetText) {
      layers.push({
        raw: cardPresetText,
        labeled: `### 角色卡 × 预设特调 Taste 锚点\n${cardPresetText}`,
      });
    }
    if (campaignText) {
      layers.push({ raw: campaignText, labeled: `### 本局专属 Taste 锚点\n${campaignText}` });
    }

    const merged =
      layers.length === 0
        ? ''
        : layers.length === 1
          ? layers[0].raw
          : '> 以下多层锚点按「全局 → 角色卡 → 角色卡 × 预设 → 本局专属」由泛到专排列；若上下层规则存在冲突，一律以后者（更具体层级）为准。\n\n' +
            layers.map((l) => l.labeled).join('\n\n');

    return {
      global: globalText,
      card: cardText,
      cardPreset: cardPresetText,
      campaign: campaignText,
      cardId,
      presetId,
      merged,
    };
  }

  getEffectiveTasteAnchors(
    campaignId: string,
    opts?: { cardId?: string; presetId?: string },
  ): string {
    return this.resolveEffectiveTasteAnchors({
      campaignId,
      cardId: opts?.cardId,
      presetId: opts?.presetId,
    }).merged;
  }

  // ---- Campaign Session Timeline Registry ----
  getCampaignSessions(campaignId: string): CampaignSessionRecord[] {
    if (!campaignId) return [];
    const list = this.readJsonSafe<CampaignSessionRecord[]>(
      path.join(this.campaignDir(campaignId), 'sessions.json'),
      [],
    );
    return Array.isArray(list) ? list : [];
  }

  saveCampaignSessions(
    campaignId: string,
    sessions: CampaignSessionRecord[],
  ): CampaignSessionRecord[] {
    const clean = Array.isArray(sessions) ? sessions : [];
    this.writeJsonAtomic(path.join(this.campaignDir(campaignId), 'sessions.json'), clean);
    return clean;
  }

  upsertCampaignSession(
    campaignId: string,
    patch: Partial<CampaignSessionRecord> & { conversationId: string; arcNumber: number },
  ): CampaignSessionRecord {
    const now = new Date().toISOString();
    const sessions = this.getCampaignSessions(campaignId);
    const idx = sessions.findIndex((s) => s.conversationId === patch.conversationId);
    const existing = idx !== -1 ? sessions[idx] : null;
    const merged: CampaignSessionRecord = {
      conversationId: patch.conversationId,
      arcNumber: patch.arcNumber ?? existing?.arcNumber ?? 1,
      transcriptPath: patch.transcriptPath || existing?.transcriptPath,
      createdAt: existing?.createdAt || patch.createdAt || now,
      lastActiveAt: patch.lastActiveAt || now,
      firstFloor: patch.firstFloor !== undefined ? patch.firstFloor : existing?.firstFloor,
      lastFloor: patch.lastFloor !== undefined ? patch.lastFloor : existing?.lastFloor,
      committedCount:
        patch.committedCount !== undefined ? patch.committedCount : existing?.committedCount,
      totalUserTurns:
        patch.totalUserTurns !== undefined ? patch.totalUserTurns : existing?.totalUserTurns,
      firstUserMessage: patch.firstUserMessage || existing?.firstUserMessage,
      lastSummary: patch.lastSummary || existing?.lastSummary,
      isFork: patch.isFork !== undefined ? patch.isFork : existing?.isFork,
    };
    if (idx !== -1) {
      sessions[idx] = merged;
    } else {
      sessions.push(merged);
    }
    this.saveCampaignSessions(campaignId, sessions);
    return merged;
  }

  // ---- Hook Runtime State (per-conversation atomic files + legacy merge) ----
  private convHookStatePath(conversationId: string): string {
    return this.assertInDataDir(
      path.join(
        this.dataDir,
        'runtime',
        'conversations',
        `${sanitizeId(conversationId, 'conv')}.json`,
      ),
    );
  }

  getConversationHookState(conversationId: string): ConversationHookState | undefined {
    const convId = (conversationId || '').trim();
    if (!convId) return undefined;
    const perConv = this.readJsonSafe<{
      conversationId?: string;
      state?: ConversationHookState;
    } | null>(this.convHookStatePath(convId), null);
    if (perConv?.state) return perConv.state;
    const legacy = this.readJsonSafe<HookRuntimeState>(
      path.join(this.dataDir, 'runtime', 'hook-state.json'),
      { conversations: {} },
    );
    return legacy.conversations?.[convId];
  }

  saveConversationHookState(conversationId: string, convState: ConversationHookState): void {
    const convId = (conversationId || '').trim();
    if (!convId) return;
    this.writeJsonAtomic(this.convHookStatePath(convId), {
      conversationId: convId,
      state: convState,
    });
  }

  deleteConversationHookState(conversationId: string): void {
    const convId = (conversationId || '').trim();
    if (!convId) return;
    const fp = this.convHookStatePath(convId);
    if (fs.existsSync(fp)) {
      try {
        fs.unlinkSync(fp);
      } catch {
        // ignore
      }
    }
    const legacyFp = path.join(this.dataDir, 'runtime', 'hook-state.json');
    if (fs.existsSync(legacyFp)) {
      const legacy = this.readJsonSafe<HookRuntimeState>(legacyFp, { conversations: {} });
      if (legacy.conversations && convId in legacy.conversations) {
        delete legacy.conversations[convId];
        this.writeJsonAtomic(legacyFp, legacy);
      }
    }
  }

  getHookState(): HookRuntimeState {
    const legacy = this.readJsonSafe<HookRuntimeState>(
      path.join(this.dataDir, 'runtime', 'hook-state.json'),
      { conversations: {} },
    );
    const merged: Record<string, ConversationHookState> = { ...(legacy.conversations || {}) };
    const dir = path.join(this.dataDir, 'runtime', 'conversations');
    if (fs.existsSync(dir)) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.tmp.'));
      } catch {
        files = [];
      }
      for (const f of files) {
        const rec = this.readJsonSafe<{
          conversationId?: string;
          state?: ConversationHookState;
        } | null>(path.join(dir, f), null);
        if (rec?.conversationId && rec.state) {
          merged[rec.conversationId] = rec.state;
        }
      }
    }
    return { conversations: merged };
  }

  saveHookState(state: HookRuntimeState): void {
    const convs = state?.conversations || {};
    for (const [convId, convState] of Object.entries(convs)) {
      if (convId && convState) {
        this.saveConversationHookState(convId, convState);
      }
    }
    this.writeJsonAtomic(path.join(this.dataDir, 'runtime', 'hook-state.json'), state);
  }
}
