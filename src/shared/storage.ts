import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  CampaignMeta,
  CharacterCardData,
  GlobalConfig,
  HandoffTailTurn,
  HookRuntimeState,
  PresetProfile,
  StoryTurn,
  WorldbookData,
} from './types.js';

export const DEFAULT_CONFIG: GlobalConfig = {
  activeCampaignId: '',
  activePresetId: '',
  fontSizePx: 15,
  lineHeight: 1.8,
  readerWidthPx: 760,
  showCommentByDefault: true,
  showStatusBadge: true,
};

export function resolveWorkspaceRoot(): string {
  const candidates = [
    process.env.AGY_TAVERN_WORKSPACE,
    '/workspace/AgyTavern',
    process.cwd(),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) return path.resolve(dir);
    } catch {
      // continue
    }
  }
  return path.resolve(process.cwd());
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

export function sanitizeId(raw: string, fallback = 'item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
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
    for (const rel of ['cards', 'worldbooks', 'presets', 'campaigns', 'runtime']) {
      fs.mkdirSync(path.join(this.dataDir, rel), { recursive: true });
    }
  }

  /** Enforce strict path jail inside dataDir */
  public assertInDataDir(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    const prefix = this.dataDir.endsWith(path.sep) ? this.dataDir : `${this.dataDir}${path.sep}`;
    if (resolved !== this.dataDir && !resolved.startsWith(prefix)) {
      throw new Error(`Path escapes AgyTavern data jail: ${targetPath}`);
    }
    return resolved;
  }

  private writeJsonAtomic(filePath: string, data: unknown): void {
    const safePath = this.assertInDataDir(filePath);
    fs.mkdirSync(path.dirname(safePath), { recursive: true });
    const tmpPath = `${safePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, safePath);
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
  listPresets(): PresetProfile[] {
    const dir = path.join(this.dataDir, 'presets');
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.readJsonSafe<PresetProfile | null>(path.join(dir, f), null))
      .filter((x): x is PresetProfile => x !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getPreset(id: string): PresetProfile | null {
    if (!id) return null;
    return this.readJsonSafe<PresetProfile | null>(
      path.join(this.dataDir, 'presets', `${sanitizeId(id)}.json`),
      null,
    );
  }

  savePreset(preset: PresetProfile): PresetProfile {
    const safeId = sanitizeId(preset.id || preset.name, 'preset');
    const normalized: PresetProfile = { ...preset, id: safeId };
    this.writeJsonAtomic(path.join(this.dataDir, 'presets', `${safeId}.json`), normalized);
    const cfg = this.getConfig();
    if (!cfg.activePresetId) {
      this.saveConfig({ activePresetId: safeId });
    }
    return normalized;
  }

  deletePreset(id: string): boolean {
    const safeId = sanitizeId(id, 'preset');
    const fp = this.assertInDataDir(path.join(this.dataDir, 'presets', `${safeId}.json`));
    const existing = this.getPreset(safeId);
    let removed = false;
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
      removed = true;
    }
    if (existing?.processorFile) {
      const procPath = this.resolvePresetProcessorPath(existing.processorFile);
      if (procPath && fs.existsSync(procPath)) {
        try {
          fs.unlinkSync(procPath);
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

  resolvePresetProcessorPath(processorFile?: string): string | null {
    if (!processorFile || !processorFile.trim()) return null;
    const baseName = path.basename(processorFile.trim());
    if (!/\.(mjs|js)$/i.test(baseName)) return null;
    const presetsDir = path.resolve(this.dataDir, 'presets');
    const candidate = path.resolve(presetsDir, baseName);
    if (!candidate.startsWith(presetsDir + path.sep)) return null;
    return candidate;
  }

  // ---- Character Cards ----
  listCards(): CharacterCardData[] {
    const dir = path.join(this.dataDir, 'cards');
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.readJsonSafe<CharacterCardData | null>(path.join(dir, f), null))
      .filter((x): x is CharacterCardData => x !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getCard(id: string): CharacterCardData | null {
    if (!id) return null;
    return this.readJsonSafe<CharacterCardData | null>(
      path.join(this.dataDir, 'cards', `${sanitizeId(id)}.json`),
      null,
    );
  }

  saveCard(card: CharacterCardData): CharacterCardData {
    const safeId = sanitizeId(card.id || card.name, 'card');
    const normalized: CharacterCardData = { ...card, id: safeId };
    this.writeJsonAtomic(path.join(this.dataDir, 'cards', `${safeId}.json`), normalized);
    return normalized;
  }

  // ---- Worldbooks ----
  listWorldbooks(): WorldbookData[] {
    const dir = path.join(this.dataDir, 'worldbooks');
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.readJsonSafe<WorldbookData | null>(path.join(dir, f), null))
      .filter((x): x is WorldbookData => x !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getWorldbook(id: string): WorldbookData | null {
    if (!id) return null;
    return this.readJsonSafe<WorldbookData | null>(
      path.join(this.dataDir, 'worldbooks', `${sanitizeId(id)}.json`),
      null,
    );
  }

  saveWorldbook(wb: WorldbookData): WorldbookData {
    const safeId = sanitizeId(wb.id || wb.name, 'wb');
    const normalized: WorldbookData = { ...wb, id: safeId };
    this.writeJsonAtomic(path.join(this.dataDir, 'worldbooks', `${safeId}.json`), normalized);
    return normalized;
  }

  deleteWorldbook(id: string): boolean {
    const safeId = sanitizeId(id, 'wb');
    const fp = this.assertInDataDir(path.join(this.dataDir, 'worldbooks', `${safeId}.json`));
    let removed = false;
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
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
    const dir = this.campaignDir(campaignId);
    let removed = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
    const cfg = this.getConfig();
    if (cfg.activeCampaignId === sanitizeId(campaignId, 'camp')) {
      const remaining = this.listCampaigns();
      this.saveConfig({ activeCampaignId: remaining[0]?.id || '' });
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
        out.push(JSON.parse(line) as StoryTurn);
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
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
    const body = turns.map((t) => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : '');
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, fp);
  }

  appendTurn(
    campaignId: string,
    turnInput: Omit<StoryTurn, 'id' | 'floor' | 'arc' | 'timestamp'>,
    explicitFloor?: number,
  ): StoryTurn {
    const meta = this.getCampaign(campaignId);
    if (!meta) throw new Error(`Campaign not found: ${campaignId}`);
    const all = this.readAllTurns(campaignId);
    const fallbackFloor = all.length > 0 ? Math.max(...all.map((t) => t.floor)) + 1 : 1;
    const nextFloor =
      typeof explicitFloor === 'number' && explicitFloor >= 1 ? explicitFloor : fallbackFloor;
    const turn: StoryTurn = {
      id: `turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      floor: nextFloor,
      arc: meta.arcNumber,
      timestamp: new Date().toISOString(),
      ...turnInput,
    };
    const fp = this.arcFilePath(campaignId, meta.arcNumber);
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

  // ---- 6-Dim Director Archive & Handoff Tail ----
  getArchive(campaignId: string): string {
    const fp = this.assertInDataDir(path.join(this.campaignDir(campaignId), 'archive.md'));
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  getArchiveDraft(campaignId: string): string {
    const fp = this.assertInDataDir(path.join(this.campaignDir(campaignId), 'archive-draft.md'));
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  saveArchiveDraft(campaignId: string, draftMarkdown: string): void {
    const fp = this.assertInDataDir(path.join(this.campaignDir(campaignId), 'archive-draft.md'));
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, draftMarkdown.trim() + '\n', 'utf8');
  }

  clearArchiveDraft(campaignId: string): void {
    const fp = this.assertInDataDir(path.join(this.campaignDir(campaignId), 'archive-draft.md'));
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  }

  getHandoffTail(campaignId: string): HandoffTailTurn[] {
    return this.readJsonSafe<HandoffTailTurn[]>(
      path.join(this.campaignDir(campaignId), 'handoff-tail.json'),
      [],
    );
  }

  getCampaignVars(campaignId: string): Record<string, unknown> {
    if (!campaignId) return {};
    return this.readJsonSafe<Record<string, unknown>>(
      path.join(this.campaignDir(campaignId), 'vars.json'),
      {},
    );
  }

  saveCampaignVars(
    campaignId: string,
    vars: Record<string, unknown>,
  ): Record<string, unknown> {
    const clean = vars && typeof vars === 'object' && !Array.isArray(vars) ? vars : {};
    this.writeJsonAtomic(path.join(this.campaignDir(campaignId), 'vars.json'), clean);
    return clean;
  }

  mergeCampaignVars(
    campaignId: string,
    patch: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return this.getCampaignVars(campaignId);
    }
    const current = this.getCampaignVars(campaignId);
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return this.saveCampaignVars(campaignId, next);
  }

  /**
   * Commit approved 6-dim archive, snapshot previous archive, capture keepTailTurns
   * for seamless next-arc handoff, and advance arcNumber.
   */
  commitArchiveAndAdvanceArc(
    campaignId: string,
    approvedArchiveMarkdown: string,
    options?: { advanceArc?: boolean; keepTailTurns?: number; turnsOverride?: StoryTurn[] },
  ): { meta: CampaignMeta; tailCount: number; snapshotPath: string } {
    const meta = this.getCampaign(campaignId);
    if (!meta) throw new Error(`Campaign not found: ${campaignId}`);
    const dir = this.campaignDir(campaignId);
    const archivePath = this.assertInDataDir(path.join(dir, 'archive.md'));
    const prev = this.getArchive(campaignId);
    const snapName = `arc-${meta.arcNumber}_${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
    const snapshotPath = this.assertInDataDir(path.join(dir, 'archive-snapshots', snapName));
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    if (prev) {
      fs.writeFileSync(snapshotPath, prev, 'utf8');
    }

    const tmp = `${archivePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, approvedArchiveMarkdown.trim() + '\n', 'utf8');
    fs.renameSync(tmp, archivePath);
    this.clearArchiveDraft(campaignId);

    const keepN = Math.max(0, Math.min(100, options?.keepTailTurns ?? meta.keepTailTurns));
    const sourceTurns = options?.turnsOverride ?? this.readAllTurns(campaignId);
    const tail: HandoffTailTurn[] = keepN > 0
      ? sourceTurns.slice(-keepN).map((t) => ({
          floor: t.floor,
          arc: t.arc,
          mode: t.mode,
          userMessage: t.userMessage,
          game: t.game,
          comment: t.comment || undefined,
        }))
      : [];
    this.writeJsonAtomic(path.join(dir, 'handoff-tail.json'), tail);

    const shouldAdvance = options?.advanceArc !== false;
    const updated = this.saveCampaign({
      ...meta,
      arcNumber: shouldAdvance ? meta.arcNumber + 1 : meta.arcNumber,
      keepTailTurns: keepN,
      lastCompactedAt: new Date().toISOString(),
      compactionCount: shouldAdvance ? (meta.compactionCount || 0) + 1 : meta.compactionCount,
      ...(shouldAdvance ? { pinnedTimelineId: undefined, lastSyncedHeadTurnId: undefined } : {}),
    });

    return { meta: updated, tailCount: tail.length, snapshotPath };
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
