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
  CharacterCardData,
  GlobalConfig,
  HandoffTailTurn,
  HookRuntimeState,
  PresetProfile,
  StoryTurn,
  UserPersonaProfile,
  WorldbookData,
} from './types.js';

export type AssetKind = 'card' | 'worldbook' | 'preset';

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
  branchSortOrder: 'recent',
  cardSortOrder: 'recent',
  themePreset: 'auto',
  customCssSafeMode: false,
  allowPresetCss: true,
  allowCardCss: true,
  allowedImageDomains: [],
  autoCheckUpdates: true,
};

function findInstalledRepoRoot(): string | null {
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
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
    this.migrateFlatAssetsToDirs();
  }

  private ensureDirs(): void {
    for (const rel of ['cards', 'worldbooks', 'presets', 'campaigns', 'runtime', 'references']) {
      fs.mkdirSync(path.join(this.dataDir, rel), { recursive: true });
    }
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

  /**
   * Idempotently migrate legacy flat JSON assets (cards/<id>.json, worldbooks/<id>.json, presets/<id>.json)
   * into per-asset multi-file Git directories without losing avatars, processors, or corrupt files.
   */
  private migrateFlatAssetsToDirs(): void {
    // 1. Legacy flat cards/*.json (+ companion *.png)
    const cardsRoot = path.join(this.dataDir, 'cards');
    if (fs.existsSync(cardsRoot)) {
      for (const name of fs.readdirSync(cardsRoot)) {
        if (!name.endsWith('.json')) continue;
        const fp = path.join(cardsRoot, name);
        try {
          if (!fs.statSync(fp).isFile()) continue;
          const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as unknown;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const card = raw as CharacterCardData;
          if (typeof card.id !== 'string' || !card.id.trim() || typeof card.name !== 'string' || !card.name.trim()) {
            continue;
          }
          const safeId = sanitizeId(card.id, 'card');
          const targetDir = this.cardDir(safeId);
          if (fs.existsSync(path.join(targetDir, 'meta.json'))) {
            continue;
          }

          // Locate legacy flat avatar PNG if present
          const legacyAvatarCandidates = [
            card.avatarFile ? path.join(cardsRoot, path.basename(card.avatarFile)) : '',
            path.join(cardsRoot, `${safeId}.png`),
            path.join(cardsRoot, `${name.slice(0, -5)}.png`),
          ].filter(Boolean);
          let movedAvatarSource: string | null = null;
          let normalizedCard: CharacterCardData = { ...card, id: safeId };
          fs.mkdirSync(targetDir, { recursive: true });
          for (const candidate of legacyAvatarCandidates) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              const dstAvatar = this.assertInDataDir(path.join(targetDir, 'avatar.png'));
              this.writeFileAtomic(dstAvatar, fs.readFileSync(candidate));
              normalizedCard = { ...normalizedCard, avatarFile: 'avatar.png' };
              movedAvatarSource = candidate;
              break;
            }
          }

          writeCardDirectory(targetDir, normalizedCard, (p, c) => this.writeFileAtomic(p, c));
          ensureAssetGitRepo(targetDir, `migrate: unpack card "${normalizedCard.name}" to per-asset git repo`);
          fs.unlinkSync(fp);
          if (movedAvatarSource && fs.existsSync(movedAvatarSource)) {
            try {
              fs.unlinkSync(movedAvatarSource);
            } catch {
              // ignore legacy avatar cleanup error
            }
          }
        } catch {
          // Leave malformed legacy JSON untouched so validateDataDirectory surfaces it cleanly
        }
      }
    }

    // 2. Legacy flat worldbooks/*.json
    const wbRoot = path.join(this.dataDir, 'worldbooks');
    if (fs.existsSync(wbRoot)) {
      for (const name of fs.readdirSync(wbRoot)) {
        if (!name.endsWith('.json')) continue;
        const fp = path.join(wbRoot, name);
        try {
          if (!fs.statSync(fp).isFile()) continue;
          const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as unknown;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const wb = raw as WorldbookData;
          if (
            typeof wb.id !== 'string' ||
            !wb.id.trim() ||
            typeof wb.name !== 'string' ||
            !wb.name.trim() ||
            !Array.isArray(wb.entries)
          ) {
            continue;
          }
          const safeId = sanitizeId(wb.id, 'wb');
          const targetDir = this.worldbookDir(safeId);
          if (fs.existsSync(path.join(targetDir, 'meta.json'))) {
            continue;
          }
          const normalizedWb: WorldbookData = { ...wb, id: safeId };
          writeWorldbookDirectory(targetDir, normalizedWb, (p, c) => this.writeFileAtomic(p, c));
          ensureAssetGitRepo(targetDir, `migrate: unpack worldbook "${normalizedWb.name}" to per-asset git repo`);
          fs.unlinkSync(fp);
        } catch {
          // Leave malformed legacy JSON untouched
        }
      }
    }

    // 3. Legacy flat presets/*.json (+ companion processorFile)
    const presetsRoot = path.join(this.dataDir, 'presets');
    if (fs.existsSync(presetsRoot)) {
      for (const name of fs.readdirSync(presetsRoot)) {
        if (!name.endsWith('.json')) continue;
        const fp = path.join(presetsRoot, name);
        try {
          if (!fs.statSync(fp).isFile()) continue;
          const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as unknown;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const preset = raw as PresetProfile;
          if (
            typeof preset.id !== 'string' ||
            !preset.id.trim() ||
            typeof preset.name !== 'string' ||
            !preset.name.trim() ||
            !Array.isArray(preset.modules)
          ) {
            continue;
          }
          const safeId = sanitizeId(preset.id, 'preset');
          const targetDir = this.presetDir(safeId);
          if (fs.existsSync(path.join(targetDir, 'meta.json'))) {
            continue;
          }
          fs.mkdirSync(targetDir, { recursive: true });

          let movedProcSource: string | null = null;
          let normalizedPreset: PresetProfile = { ...preset, id: safeId };
          if (typeof preset.processorFile === 'string' && preset.processorFile.trim()) {
            const baseProc = path.basename(preset.processorFile.trim());
            const legacyProcPath = path.join(presetsRoot, baseProc);
            if (fs.existsSync(legacyProcPath) && fs.statSync(legacyProcPath).isFile()) {
              const dstProcName = baseProc.endsWith('.js') && !baseProc.endsWith('.mjs') ? 'processor.js' : 'processor.mjs';
              const dstProcPath = this.assertInDataDir(path.join(targetDir, dstProcName));
              this.writeFileAtomic(dstProcPath, fs.readFileSync(legacyProcPath));
              normalizedPreset = { ...normalizedPreset, processorFile: dstProcName };
              movedProcSource = legacyProcPath;
            }
          }

          writePresetDirectory(targetDir, normalizedPreset, (p, c) => this.writeFileAtomic(p, c));
          ensureAssetGitRepo(targetDir, `migrate: unpack preset "${normalizedPreset.name}" to per-asset git repo`);
          fs.unlinkSync(fp);
          if (movedProcSource && fs.existsSync(movedProcSource)) {
            try {
              fs.unlinkSync(movedProcSource);
            } catch {
              // ignore legacy processor cleanup error
            }
          }
        } catch {
          // Leave malformed legacy JSON untouched
        }
      }
    }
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
    const byId = new Map<string, PresetProfile>();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const parsed = readPresetDirectory(path.join(dir, entry.name));
        if (parsed) byId.set(parsed.id, parsed);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const parsed = this.readJsonSafe<PresetProfile | null>(path.join(dir, entry.name), null);
        if (parsed && parsed.id && !byId.has(parsed.id)) {
          byId.set(parsed.id, parsed);
        }
      }
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  getPreset(id: string): PresetProfile | null {
    if (!id) return null;
    const safeId = sanitizeId(id, 'preset');
    const fromDir = readPresetDirectory(this.presetDir(safeId));
    if (fromDir) return fromDir;
    return this.readJsonSafe<PresetProfile | null>(
      path.join(this.dataDir, 'presets', `${safeId}.json`),
      null,
    );
  }

  savePreset(preset: PresetProfile, options?: SaveAssetOptions): PresetProfile {
    const safeId = sanitizeId(preset.id || preset.name, 'preset');
    const normalized: PresetProfile = { ...preset, id: safeId };
    const dir = this.presetDir(safeId);
    const isNew = !fs.existsSync(path.join(dir, 'meta.json'));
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

  deletePreset(id: string): boolean {
    const safeId = sanitizeId(id, 'preset');
    const dir = this.presetDir(safeId);
    const legacyFp = this.assertInDataDir(path.join(this.dataDir, 'presets', `${safeId}.json`));
    const existing = this.getPreset(safeId);
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    if (fs.existsSync(legacyFp)) {
      fs.unlinkSync(legacyFp);
      removed = true;
    }
    if (existing?.processorFile) {
      const legacyProc = path.join(this.dataDir, 'presets', path.basename(existing.processorFile));
      if (fs.existsSync(legacyProc)) {
        try {
          fs.unlinkSync(legacyProc);
        } catch {
          // ignore companion unlink failure
        }
      }
    }
    const remaining = this.listPresets();
    const fallbackId = remaining[0]?.id || '';
    const cfg = this.getConfig();
    if (cfg.activePresetId === safeId) {
      this.saveConfig({ activePresetId: fallbackId });
    }
    for (const camp of this.listCampaigns()) {
      if (camp.presetId === safeId) {
        this.saveCampaign({ ...camp, presetId: fallbackId });
      }
    }
    return removed;
  }

  resolvePresetProcessorPath(processorFile?: string, presetId?: string): string | null {
    if (!processorFile || !processorFile.trim()) return null;
    const raw = processorFile.trim();
    const baseName = path.basename(raw);
    if (!/\.(mjs|js)$/i.test(baseName)) return null;
    const presetsRoot = path.resolve(this.dataDir, 'presets');

    if (presetId && presetId.trim()) {
      const pDir = this.presetDir(presetId);
      const inPresetDir = path.resolve(pDir, baseName);
      if (isPathInside(pDir, inPresetDir) && inPresetDir !== pDir) {
        if (fs.existsSync(inPresetDir)) return inPresetDir;
      }
      const legacyFlat = path.resolve(presetsRoot, baseName);
      if (isPathInside(presetsRoot, legacyFlat) && fs.existsSync(legacyFlat)) {
        return legacyFlat;
      }
      return isPathInside(pDir, inPresetDir) && inPresetDir !== pDir ? inPresetDir : null;
    }

    // Legacy 1-arg lookup: allow relative `<presetId>/<file>` or flat `<file>`, or scan subdirs
    const directCandidate = path.resolve(presetsRoot, raw);
    if (
      isPathInside(presetsRoot, directCandidate) &&
      directCandidate !== presetsRoot &&
      fs.existsSync(directCandidate)
    ) {
      return directCandidate;
    }
    const flatCandidate = path.resolve(presetsRoot, baseName);
    if (
      isPathInside(presetsRoot, flatCandidate) &&
      flatCandidate !== presetsRoot &&
      fs.existsSync(flatCandidate)
    ) {
      return flatCandidate;
    }
    if (fs.existsSync(presetsRoot)) {
      for (const entry of fs.readdirSync(presetsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const subCandidate = path.resolve(presetsRoot, entry.name, baseName);
        if (isPathInside(presetsRoot, subCandidate) && fs.existsSync(subCandidate)) {
          return subCandidate;
        }
      }
    }
    return isPathInside(presetsRoot, flatCandidate) && flatCandidate !== presetsRoot
      ? flatCandidate
      : null;
  }

  // ---- Character Cards ----
  listCards(): CharacterCardData[] {
    const dir = path.join(this.dataDir, 'cards');
    if (!fs.existsSync(dir)) return [];
    const byId = new Map<string, CharacterCardData>();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const parsed = readCardDirectory(path.join(dir, entry.name));
        if (parsed) byId.set(parsed.id, parsed);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const parsed = this.readJsonSafe<CharacterCardData | null>(path.join(dir, entry.name), null);
        if (parsed && parsed.id && !byId.has(parsed.id)) {
          byId.set(parsed.id, parsed);
        }
      }
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  getCard(id: string): CharacterCardData | null {
    if (!id) return null;
    const safeId = sanitizeId(id, 'card');
    const fromDir = readCardDirectory(this.cardDir(safeId));
    if (fromDir) return fromDir;
    return this.readJsonSafe<CharacterCardData | null>(
      path.join(this.dataDir, 'cards', `${safeId}.json`),
      null,
    );
  }

  saveCard(card: CharacterCardData, options?: SaveAssetOptions): CharacterCardData {
    const safeId = sanitizeId(card.id || card.name, 'card');
    const normalized: CharacterCardData = { ...card, id: safeId };
    const dir = this.cardDir(safeId);
    const isNew = !fs.existsSync(path.join(dir, 'meta.json'));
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

  private resolveCardAvatarPath(filename?: string, cardId?: string): string | null {
    if (!filename || !filename.trim()) return null;
    const baseName = path.basename(filename.trim());
    if (
      !baseName ||
      baseName === '.' ||
      baseName === '..' ||
      baseName.includes('/') ||
      baseName.includes('\\')
    ) {
      return null;
    }
    if (cardId && cardId.trim()) {
      const cDir = this.cardDir(cardId);
      const candidate = this.assertInDataDir(path.join(cDir, baseName));
      if (isPathInside(cDir, candidate) && candidate !== cDir) {
        return candidate;
      }
      return null;
    }
    const cardsDir = path.resolve(this.dataDir, 'cards');
    const candidate = this.assertInDataDir(path.join(cardsDir, baseName));
    if (!isPathInside(cardsDir, candidate) || candidate === cardsDir) return null;
    return candidate;
  }

  public resolveCardAvatarFilePath(card: CharacterCardData): string | null {
    if (!card) return null;
    const safeId = sanitizeId(card.id || card.name, 'card');
    const candidates: string[] = [];
    if (card.avatarFile) {
      const inDir = this.resolveCardAvatarPath(card.avatarFile, safeId);
      if (inDir) candidates.push(inDir);
    }
    const standardInDir = this.resolveCardAvatarPath('avatar.png', safeId);
    if (standardInDir && !candidates.includes(standardInDir)) {
      candidates.push(standardInDir);
    }
    const legacyFlat = this.resolveCardAvatarPath(`${safeId}.png`);
    if (legacyFlat && !candidates.includes(legacyFlat)) {
      candidates.push(legacyFlat);
    }
    for (const fp of candidates) {
      try {
        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          return fp;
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
    const existing = this.getCard(safeId);
    const dir = this.cardDir(safeId);
    const legacyJsonPath = this.assertInDataDir(path.join(this.dataDir, 'cards', `${safeId}.json`));
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    if (fs.existsSync(legacyJsonPath)) {
      fs.unlinkSync(legacyJsonPath);
      removed = true;
    }
    const legacyAvatars = new Set<string>();
    const flatDefault = this.resolveCardAvatarPath(`${safeId}.png`);
    if (flatDefault) legacyAvatars.add(flatDefault);
    if (existing?.avatarFile) {
      const flatField = this.resolveCardAvatarPath(existing.avatarFile);
      if (flatField) legacyAvatars.add(flatField);
    }
    for (const avatarPath of legacyAvatars) {
      if (fs.existsSync(avatarPath)) {
        try {
          fs.unlinkSync(avatarPath);
        } catch {
          // ignore companion avatar unlink failure
        }
      }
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
    const byId = new Map<string, WorldbookData>();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const parsed = readWorldbookDirectory(path.join(dir, entry.name));
        if (parsed) byId.set(parsed.id, parsed);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const parsed = this.readJsonSafe<WorldbookData | null>(path.join(dir, entry.name), null);
        if (parsed && parsed.id && !byId.has(parsed.id)) {
          byId.set(parsed.id, parsed);
        }
      }
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  getWorldbook(id: string): WorldbookData | null {
    if (!id) return null;
    const safeId = sanitizeId(id, 'wb');
    const fromDir = readWorldbookDirectory(this.worldbookDir(safeId));
    if (fromDir) return fromDir;
    return this.readJsonSafe<WorldbookData | null>(
      path.join(this.dataDir, 'worldbooks', `${safeId}.json`),
      null,
    );
  }

  saveWorldbook(wb: WorldbookData, options?: SaveAssetOptions): WorldbookData {
    const safeId = sanitizeId(wb.id || wb.name, 'wb');
    const normalized: WorldbookData = { ...wb, id: safeId };
    const dir = this.worldbookDir(safeId);
    const isNew = !fs.existsSync(path.join(dir, 'meta.json'));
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
    const legacyFp = this.assertInDataDir(path.join(this.dataDir, 'worldbooks', `${safeId}.json`));
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    if (fs.existsSync(legacyFp)) {
      fs.unlinkSync(legacyFp);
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

  createCampaign(input: {
    name: string;
    cardId: string;
    presetId?: string;
    userName?: string;
    userPersona?: string;
    activeWorldbookIds?: string[];
  }): CampaignMeta {
    const now = new Date().toISOString();
    const cfg = this.getConfig();
    const id = sanitizeId(`${input.name}_${Date.now().toString(36).slice(-4)}`, 'camp');
    const meta: CampaignMeta = {
      id,
      name: input.name,
      cardId: input.cardId,
      presetId: input.presetId || cfg.activePresetId || '',
      activeWorldbookIds: input.activeWorldbookIds || [],
      greetingIndex: 0,
      userName: input.userName || 'User',
      userPersona: input.userPersona || '',
      mode: 'theater',
      arcNumber: 1,
      keepTailTurns: 15,
      warnTokenK: 110,
      createdAt: now,
      updatedAt: now,
      compactionCount: 0,
      authorsNote: '',
    };
    this.saveCampaign(meta);
    this.saveConfig({ activeCampaignId: meta.id });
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
    // Remove stale runtime conversation bindings & active turn context for the deleted campaign
    const hookState = this.getHookState();
    let hookChanged = false;
    for (const [convId, meta] of Object.entries(hookState.conversations || {})) {
      if (meta?.campaignId === safeCampId || meta?.campaignId === campaignId) {
        delete hookState.conversations[convId];
        hookChanged = true;
      }
    }
    if (hookChanged) {
      this.saveHookState(hookState);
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
        if (typeof parsed.game === 'string' && /<\/?game\b/i.test(parsed.game)) {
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
        'userMessage' | 'game' | 'comment' | 'tags' | 'panels' | 'varsSnapshot' | 'amendInstruction'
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
        label: `主线 · 第 ${arc} 段`,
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

  // ---- Active Turn Routing Context (set by PreInvocation, read by MCP model tools) ----
  getActiveTurnContext(): ActiveTurnContext | null {
    return this.readJsonSafe<ActiveTurnContext | null>(
      path.join(this.dataDir, 'runtime', 'active-turn.json'),
      null,
    );
  }

  saveActiveTurnContext(ctx: ActiveTurnContext): void {
    this.writeJsonAtomic(path.join(this.dataDir, 'runtime', 'active-turn.json'), ctx);
  }

  clearActiveTurnContext(conversationId?: string): void {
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

  // ---- Taste Anchors ----
  getGlobalTasteAnchors(): string {
    const fp = this.assertInDataDir(path.join(this.dataDir, 'taste-anchors.md'));
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveGlobalTasteAnchors(markdown: string): void {
    const fp = this.assertInDataDir(path.join(this.dataDir, 'taste-anchors.md'));
    const clean = String(markdown || '').trim();
    this.writeFileAtomic(fp, clean ? `${clean}\n` : '');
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

  getEffectiveTasteAnchors(campaignId: string): string {
    const globalText = this.getGlobalTasteAnchors().trim();
    const campaignText = campaignId ? this.getCampaignTasteAnchors(campaignId).trim() : '';
    if (globalText && campaignText) {
      return `### 全局写作 Taste 锚点\n${globalText}\n\n### 本局专属 Taste 锚点\n${campaignText}`;
    }
    return globalText || campaignText;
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

  // ---- Hook Runtime State ----
  getHookState(): HookRuntimeState {
    return this.readJsonSafe<HookRuntimeState>(
      path.join(this.dataDir, 'runtime', 'hook-state.json'),
      { conversations: {} },
    );
  }

  saveHookState(state: HookRuntimeState): void {
    this.writeJsonAtomic(path.join(this.dataDir, 'runtime', 'hook-state.json'), state);
  }
}
