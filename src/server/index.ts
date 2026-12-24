import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  type CallToolRequest,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  acquireCodexLock, bindDirector, boundBranch, captureCodexProse, codexDiscussions, codexStore, deleteSession, parseCodexSource, parseCodexThreadId, readSession, resolveCodexCall, saveSession,
} from '../shared/codex-session.js';
import { syncForkIfNeeded } from '../shared/codex-timeline.js';
import { sanitizeId, TavernStore } from '../shared/storage.js';
import {
  parseCharacterCardFile,
  parseStPresetFile,
  parseWorldbookFile,
  resolveSafeStFile,
  scanStCatalog,
} from '../shared/st-importer.js';
import { collectAllLoreEntriesAnnotated } from '../shared/lore-engine.js';
import {
  collectAllLoreEntries,
  estimateArcContextTokens,
  SIX_DIM_ARCHIVE_TEMPLATE,
} from '../shared/prompt-engine.js';
import {
  discoverAllCampaignSessions,
  extractLatestTurnFromTranscript,
  extractOocExcerptsFromTranscript,
  readTranscriptTelemetry,
  resolveTranscriptPath,
  sanitizeHostUserMessage,
  stripLegacyStoryWrappers,
  type CampaignTimelineSummary,
} from '../shared/telemetry.js';
import {
  buildBranchTreeSummaries,
  formatBranchLabel,
  formatBranchTreeJumpMarkdown,
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  resolveBranchFromTurnBeacon,
  resolveOrRegisterConversationBranch,
  syncDiscoveredBranchesFromBrain,
} from '../shared/branch-engine.js';
import {
  claimToolRoutingTicket,
  type ToolRoutingTicket,
} from '../shared/tool-routing.js';
import { preBindConversationToCampaign } from '../shared/session-binder.js';
import { spliceAmendedProse } from '../shared/amend.js';
import { runPostCommitProcessor } from '../shared/processor.js';
import { invokeExtensionAction, listAvailableExtensions } from '../shared/extensions.js';
import {
  MAX_SAFE_MCP_RECALL_CHARS,
  parseFloorCoordString,
  recallFloorsHybrid,
  type FloorCoord,
  type RecallOptions,
} from '../shared/recall.js';
import {
  listReferenceFiles,
  readReferenceFile,
  type ReferenceReadMode,
} from '../shared/reference-reader.js';
import {
  buildCampaignRadarIndex,
  validateDataDirectory,
} from '../shared/data-guard.js';
import {
  normalizePanelPatchesInput,
  PERSISTED_PANELS_VAR_KEY,
  readPersistedPanelsFromVars,
  resolveCommitPanelsAndPersistedState,
} from '../shared/panel-ledger.js';
import {
  embedCardJsonIntoPng,
  exportCampaignBundle,
  exportCampaignToMarkdown,
  exportCampaignToNovel,
  exportCampaignToStChatJsonl,
  exportPresetToNativeJson,
  exportPresetToStJson,
  exportWorldbookToStJson,
  importCampaignBundle,
  importParsedStChatIntoStore,
  parseStChatJsonl,
  parseUploadedBase64Asset,
  toStV2CardPayload,
  type UploadedAssetHintKind,
} from '../shared/export-import.js';
import {
  normalizeCustomCssBundleInput,
  normalizeOriginPattern,
  normalizeThemePreset,
  resolveAllowedImageDomains,
  resolveEffectiveCustomCss,
} from '../shared/css-engine.js';
import {
  getHostThemePluginStatus,
  installOrSyncHostThemePlugin,
  uninstallHostThemePlugin,
} from '../shared/host-theme-plugin.js';
import {
  applySafeUpdate,
  checkForUpdates,
} from '../shared/updater.js';
import {
  COLD_BOOT_LEASE_TTL_MS,
  FOREGROUND_LEASE_TTL_MS,
  ForegroundLeaseTracker,
  type TurnLeaseEntry,
} from '../shared/foreground-lease.js';
import {
  AGY_TAVERN_VERSION,
  type CampaignBranch,
  type CampaignMeta,
  type CharacterCardData,
  type CustomCssBundle,
  type DataIntegrityIssue,
  type HookRuntimeState,
  type LorebookEntry,
  type PostExtractTagRule,
  type PostRegexRule,
  type PreRule,
  type PresetModule,
  type PresetProfile,
  type PresetQuickAction,
  type RpMode,
  type SelectiveLogic,
  type StoryPanel,
  type StoryTurn,
  type TriggeredLoreRecord,
  type WorldbookData,
} from '../shared/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://agy-tavern/reader.html';
const TURN_BAR_URI = 'ui://agy-tavern/turn-bar.html';

const readerThread = process.argv[2] === '--codex-reader' ? process.argv[3] : undefined;
const codexHost = !readerThread && process.env.AGY_TAVERN_HOST === 'codex';
const editorHost = !readerThread && process.env.AGY_TAVERN_HOST === 'codex-editor';
const editorTools = new Set(['rp_recall_floors','rp_search_lore','rp_read_reference','rp_list_sessions','rp_inspect_campaign_index','rp_validate_data']);
const codexTools = new Set([
  'rp_open_reader',
  'rp_commit_turn',
  'rp_recall_floors',
  'rp_search_lore',
  'rp_ext_call',
  'rp_list_sessions',
  'rp_read_reference',
  'rp_app_dispatch',
]);
const store = codexHost || editorHost || readerThread ? codexStore() : new TavernStore();
type CodexUiContext = { threadId?: string };

let cachedHtml: { fp: string; mtimeMs: number; html: string } | null = null;
let cachedTurnBarHtml: { fp: string; mtimeMs: number; html: string } | null = null;
let cachedCatalog: { at: number; value: ReturnType<typeof scanStCatalog> } | null = null;
let cachedDataWarnings: { at: number; value: DataIntegrityIssue[] } | null = null;
const ST_CATALOG_TTL_MS = 15_000;
const DATA_WARNINGS_TTL_MS = 5_000;
const BRAIN_SYNC_TTL_MS = 8_000;
const CAMPAIGN_SESSIONS_TTL_MS = 10_000;
const lastBrainSyncByCamp = new Map<string, number>();
const cachedSessionsByCamp = new Map<string, { at: number; value: ReturnType<typeof discoverAllCampaignSessions> }>();
const cachedAvatarsByCard = new Map<string, { sig: string; dataUrl: string | null }>();
let stateMutationNonce = 1;

function bumpStateMutationNonce(): void {
  stateMutationNonce += 1;
}

function statMtimeMsSafe(fp: string): number {
  try {
    return Math.trunc(fs.statSync(fp).mtimeMs);
  } catch {
    return 0;
  }
}

function getCardAvatarSig(card: CharacterCardData): string {
  const fp = store.resolveCardAvatarFilePath(card);
  if (!fp) return '';
  const mt = statMtimeMsSafe(fp);
  return mt > 0 ? `${path.basename(fp)}:${mt}` : '';
}

function getAssetTreeMtimeSig(rootDir: string, depth = 0): number {
  let maxMtime = statMtimeMsSafe(rootDir);
  if (depth >= 3 || !fs.existsSync(rootDir)) return maxMtime;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(rootDir, entry.name);
      if (entry.isDirectory()) {
        const sub = getAssetTreeMtimeSig(full, depth + 1);
        if (sub > maxMtime) maxMtime = sub;
      } else {
        const mt = statMtimeMsSafe(full);
        if (mt > maxMtime) maxMtime = mt;
      }
    }
  } catch {
    // ignore transient filesystem errors
  }
  return maxMtime;
}

function getCachedCardAvatarDataUrl(card: CharacterCardData): string | null {
  const sig = getCardAvatarSig(card);
  if (!sig) return null;
  const hit = cachedAvatarsByCard.get(card.id);
  if (hit && hit.sig === sig) return hit.dataUrl;
  const dataUrl = store.getCardAvatarDataUrl(card);
  cachedAvatarsByCard.set(card.id, { sig, dataUrl });
  return dataUrl;
}

function toClientTurn(t: StoryTurn): StoryTurn {
  if (!t.varsSnapshot && t.amendPrefix === undefined && t.amendJoiner === undefined) {
    return t;
  }
  const { varsSnapshot: _vs, amendPrefix: _ap, amendJoiner: _aj, ...rest } = t;
  return rest;
}

const BRAIN_ROOT_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

function computeQuickStateVersion(
  reqCampId?: string,
  reqBranchId?: string,
  standby = false,
): string {
  const cfg = store.getConfig();
  const effCampId = standby && !reqCampId ? '' : (reqCampId || cfg.activeCampaignId || '').trim();
  const dataDir = store.dataDir;
  const campDir = effCampId ? path.join(dataDir, 'campaigns', effCampId) : '';
  const camp = campDir ? store.getCampaign(effCampId) : null;
  const br = camp
    ? (reqBranchId ? store.getBranch(camp.id, reqBranchId) : null) ||
      store.getActiveBranch(camp.id)
    : null;
  const resolvedBranchId = br?.id || reqBranchId || '';
  const parts = [
    String(stateMutationNonce),
    standby ? 'standby' : 'active',
    effCampId,
    resolvedBranchId,
    String(statMtimeMsSafe(path.join(dataDir, 'config.json'))),
    String(statMtimeMsSafe(path.join(dataDir, 'hook-state.json'))),
    String(statMtimeMsSafe(path.join(dataDir, 'active-turn.json'))),
    String(statMtimeMsSafe(path.join(dataDir, 'taste-anchors.md'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'cards'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'worldbooks'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'presets'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'extensions'))),
    String(statMtimeMsSafe(path.join(dataDir, 'personas'))),
    String(statMtimeMsSafe(path.join(dataDir, 'campaigns'))),
    campDir ? String(statMtimeMsSafe(campDir)) : '0',
    campDir ? String(statMtimeMsSafe(path.join(campDir, 'meta.json'))) : '0',
    campDir ? String(statMtimeMsSafe(path.join(campDir, 'branches.json'))) : '0',
    campDir ? String(statMtimeMsSafe(path.join(campDir, 'taste-anchors.md'))) : '0',
    campDir ? String(statMtimeMsSafe(path.join(campDir, 'vars.json'))) : '0',
    String(latestFreshForkEvent?.atMs || 0),
    ...(() => {
      const fg = resolveStandbyForegroundCampaign(store.getActiveTurnContext(), Date.now());
      return [
        fg.campaign?.id || '',
        fg.branchId || '',
        fg.source || '',
        fg.leader?.conversationId || '',
        String(fg.leader?.atMs || 0),
        String(foregroundLeaseTracker.getLatestBlur()?.atMs || 0),
      ];
    })(),
    // Fast stat on brain/ detects new Forks immediately without busting cache every 8s when idle
    String(statMtimeMsSafe(BRAIN_ROOT_DIR)),
    String(Math.floor(Date.now() / 60_000)),
  ];
  if (campDir && camp) {
    const effArc = br?.arcNumber || camp.arcNumber || 1;
    const turnsDir = path.join(campDir, 'turns');
    const arcFile = path.join(turnsDir, `arc-${effArc}.jsonl`);
    parts.push(String(statMtimeMsSafe(turnsDir)));
    parts.push(String(statMtimeMsSafe(arcFile)));
    if (br) {
      parts.push(String(statMtimeMsSafe(path.join(campDir, 'branches', br.id, 'vars.json'))));
      if (br.transcriptPath) {
        parts.push(String(statMtimeMsSafe(br.transcriptPath)));
        parts.push(
          String(statMtimeMsSafe(path.join(path.dirname(br.transcriptPath), 'transcript_full.jsonl'))),
        );
      }
    }
  }
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}
// Short-lived in-memory guard so a turn committed milliseconds ago shows before transcript.jsonl flushes
const PENDING_COMMIT_TTL_MS = 8_000;
const pendingCommitsByConv = new Map<string, Array<{ turnId: string; at: number }>>();

interface BranchFocusEvent {
  campaignId: string;
  branchId: string;
  label?: string;
  turnId?: string;
  floor?: number;
  conversationId?: string;
  updatedAt: string;
  atMs: number;
  /** Refreshed every 2.8s by zero-I/O foreground lease heartbeats without bumping stateVersion */
  leaseAtMs?: number;
}

const FRESH_FORK_EVENT_TTL_MS = 120_000;
let latestFreshForkEvent: BranchFocusEvent | null = null;
const foregroundLeaseTracker = new ForegroundLeaseTracker();

function effectiveLeaseTtlMs(): number {
  return process.uptime() < 20 ? COLD_BOOT_LEASE_TTL_MS : FOREGROUND_LEASE_TTL_MS;
}

const DEFAULT_PERSONA_ROLE_PROMPT = [
  '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
  '请严格以本会话提供的角色设定、世界观资料、压缩档案、近期剧情和下方激活的写作规则为准进行创作。',
  '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
].join('\n');

const DEFAULT_THEATER_CONTRACT = [
  '【正文模式输出契约】',
  '- 直接在主对话框逐字流式输出纯净自然排版的主剧情正文，严禁输出 `<game>` / `<options>` / `<comment>` 等旧 XML 外壳标签。',
  '- 正文写完后在同一响应内调用 `rp_commit_turn` 提交元数据（无需重复传入 `game`），按需填写 `options` / `comment` / `tags` / `panels` / `status`。',
  '- 请把构思与推演留在原生内部思考块内，不要在正文中输出显式思考标签。',
].join('\n');

const DEFAULT_CHAT_CONTRACT = [
  '【聊天 / OOC 模式输出契约】',
  '- 当前为 OOC 自由讨论模式（用于商量剧情走向、设定调整、节奏控制或复盘）。请直接自然对话交流，不要推进剧情或调用 `rp_commit_turn`。',
].join('\n');

function invalidateDataWarningsCache(): void {
  cachedDataWarnings = null;
  cachedSessionsByCamp.clear();
  bumpStateMutationNonce();
}

function getDataWarnings(forceRefresh = false): DataIntegrityIssue[] {
  const now = Date.now();
  if (!forceRefresh && cachedDataWarnings && now - cachedDataWarnings.at < DATA_WARNINGS_TTL_MS) {
    return cachedDataWarnings.value;
  }
  const value = validateDataDirectory(store.dataDir);
  cachedDataWarnings = { at: now, value };
  return value;
}

function toFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return undefined;
}

function parseFloorsArg(raw: unknown): FloorCoord[] {
  if (typeof raw === 'string') {
    return parseFloorCoordString(raw);
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return [Math.floor(raw)];
  }
  if (!Array.isArray(raw)) return [];
  const coords: FloorCoord[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      coords.push(Math.floor(item));
    } else if (typeof item === 'string') {
      coords.push(...parseFloorCoordString(item));
    } else if (Array.isArray(item) && item.length >= 2) {
      const a = Number(item[0]);
      const b = Number(item[1]);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        coords.push([Math.floor(a), Math.floor(b)]);
      }
    } else if (Array.isArray(item) && item.length === 1) {
      const a = Number(item[0]);
      if (Number.isFinite(a)) {
        coords.push(Math.floor(a));
      }
    }
  }
  return coords;
}

function parseStringList(raw: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return fallback;
}

function parseSelectiveLogicValue(raw: unknown): SelectiveLogic | undefined {
  if (raw === 'and_any' || raw === 'not_all' || raw === 'not_any' || raw === 'and_all') {
    return raw;
  }
  return undefined;
}

function resolveTriggeredLore(
  hookState: HookRuntimeState,
  activeCampaign: CampaignMeta | null,
  activeTimelineId: string | null,
  activeCard: CharacterCardData | null,
  activeWorldbooks: WorldbookData[],
  activeArcNumber?: number,
): TriggeredLoreRecord[] {
  let targetEntry =
    activeTimelineId ? hookState.conversations[activeTimelineId] : undefined;
  if (!targetEntry && activeCampaign) {
    const targetArc = activeArcNumber ?? activeCampaign.arcNumber;
    const matching = Object.values(hookState.conversations).filter(
      (entry) =>
        entry.campaignId === activeCampaign.id && entry.arcNumber === targetArc,
    );
    matching.sort((a, b) => (b.lastInjectedAt || '').localeCompare(a.lastInjectedAt || ''));
    targetEntry = matching[0];
  }
  if (!targetEntry) return [];
  if (Array.isArray(targetEntry.triggeredLoreLog) && targetEntry.triggeredLoreLog.length > 0) {
    return targetEntry.triggeredLoreLog;
  }
  // Backward-compatible synthesis for conversations started before triggeredLoreLog existed
  const uids = targetEntry.injectedLoreUids || {};
  const keys = Object.keys(uids);
  if (keys.length === 0) return [];
  const annotated = collectAllLoreEntriesAnnotated(activeCard, activeWorldbooks);
  const byKey = new Map(annotated.map((item) => [item.key, item]));
  const records: TriggeredLoreRecord[] = [];
  for (const [key, turnNum] of Object.entries(uids)) {
    const found = byKey.get(key);
    if (!found) continue;
    records.push({
      key,
      comment: found.entry.comment || key,
      source: found.source,
      constant: Boolean(found.entry.constant || turnNum === 0),
      matchedKeys: [],
      turnNum,
      recursionDepth: 0,
    });
  }
  return records;
}

function recordPendingCommit(convId: string, turnId: string): void {
  const now = Date.now();
  const prev = (pendingCommitsByConv.get(convId) || []).filter(
    (x) => now - x.at < PENDING_COMMIT_TTL_MS,
  );
  prev.push({ turnId, at: now });
  pendingCommitsByConv.set(convId, prev);
}

function getPendingCommitIds(convId: string): string[] {
  const now = Date.now();
  const alive = (pendingCommitsByConv.get(convId) || []).filter(
    (x) => now - x.at < PENDING_COMMIT_TTL_MS,
  );
  if (alive.length > 0) pendingCommitsByConv.set(convId, alive);
  else pendingCommitsByConv.delete(convId);
  return alive.map((x) => x.turnId);
}

function getStCatalog(forceRefresh = false): ReturnType<typeof scanStCatalog> {
  const now = Date.now();
  if (!forceRefresh && cachedCatalog && now - cachedCatalog.at < ST_CATALOG_TTL_MS) {
    return cachedCatalog.value;
  }
  const value = scanStCatalog();
  cachedCatalog = { at: now, value };
  return value;
}

function resolveReaderHtmlPath(): string {
  const candidates = [
    process.env.AGY_TAVERN_APP_HTML,
    path.resolve(__dirname, '../ui/index.html'),
    path.resolve(store.rootDir, 'dist/ui/index.html'),
  ].filter((p): p is string => Boolean(p));

  for (const fp of candidates) {
    if (fs.existsSync(fp)) return fp;
  }
  return path.resolve(__dirname, '../ui/index.html');
}

function readReaderHtmlCached(): string {
  const htmlPath = resolveReaderHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    return '<!doctype html><html><body><h3>AgyTavern UI not built yet. Run npm run build.</h3></body></html>';
  }
  const stat = fs.statSync(htmlPath);
  if (cachedHtml && cachedHtml.fp === htmlPath && cachedHtml.mtimeMs === stat.mtimeMs) {
    return cachedHtml.html;
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  cachedHtml = { fp: htmlPath, mtimeMs: stat.mtimeMs, html };
  return html;
}

function resolveTurnBarHtmlPath(): string {
  const candidates = [
    process.env.AGY_TAVERN_TURNBAR_HTML,
    path.resolve(__dirname, '../ui/turn-bar.html'),
    path.resolve(store.rootDir, 'dist/ui/turn-bar.html'),
  ].filter((p): p is string => Boolean(p));

  for (const fp of candidates) {
    if (fs.existsSync(fp)) return fp;
  }
  return path.resolve(__dirname, '../ui/turn-bar.html');
}

function readTurnBarHtmlCached(): string {
  const htmlPath = resolveTurnBarHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    return '<!doctype html><html><body><div>AgyTavern TurnBar UI not built yet. Run npm run build.</div></body></html>';
  }
  const stat = fs.statSync(htmlPath);
  if (
    cachedTurnBarHtml &&
    cachedTurnBarHtml.fp === htmlPath &&
    cachedTurnBarHtml.mtimeMs === stat.mtimeMs
  ) {
    return cachedTurnBarHtml.html;
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  cachedTurnBarHtml = { fp: htmlPath, mtimeMs: stat.mtimeMs, html };
  return html;
}

/**
 * Resolve campaign & branch for a cold-opened sidebar (`standby: true`):
 * 1. Active foreground `turn-bar` lease (`latestTurnBeaconEvent` <= 5.5s, refreshed every 2.8s ONLY while
 *    an RP conversation is visible on screen, and cleared in <20ms on `blur` when clicking `+ New Conversation`!).
 * 2. Actively executing / streaming RP turn (`active-turn.json` <= 12s or `transcript_full.jsonl` streaming <= 10s,
 *    covering `#0` right after `/rp-start` and mid-generation right after `/compact`).
 * 3. Otherwise returns `null` (Standby Lobby) so `+ New Conversation` and non-RP coding chats NEVER inherit old campaigns!
 */
function resolveStandbyForegroundCampaign(
  activeTurnCtx: ReturnType<TavernStore['getActiveTurnContext']>,
  nowMs: number,
): {
  campaign: CampaignMeta | null;
  branchId?: string;
  source?: 'lease' | 'live_turn';
  updatedAt?: string;
  leader?: TurnLeaseEntry;
} {
  const leader = foregroundLeaseTracker.getActiveLeader(nowMs, effectiveLeaseTtlMs());
  if (leader) {
    // An unbound `/rp` `#0` anchor in the foreground explicitly declares Standby Lobby!
    if (!leader.campaignId) {
      return { campaign: null, leader };
    }
    const camp = store.getCampaign(leader.campaignId);
    if (camp) {
      return {
        campaign: camp,
        branchId: leader.branchId,
        source: 'lease',
        updatedAt: leader.updatedAt,
        leader,
      };
    }
  }

  const blurAtMs = foregroundLeaseTracker.getLatestBlur()?.atMs ?? 0;
  if (activeTurnCtx) {
    const parsed = activeTurnCtx.updatedAt ? Date.parse(activeTurnCtx.updatedAt) : NaN;
    // Bare `/rp` just ran on an unbound conversation (< 15s ago) — stay cleanly in Standby!
    if (
      !activeTurnCtx.campaignId &&
      Number.isFinite(parsed) &&
      parsed > blurAtMs &&
      nowMs - parsed >= -5_000 &&
      nowMs - parsed < 15_000
    ) {
      return { campaign: null };
    }
    if (activeTurnCtx.campaignId) {
      if (
        Number.isFinite(parsed) &&
        parsed > blurAtMs &&
        nowMs - parsed >= -5_000 &&
        nowMs - parsed < 15_000
      ) {
        const camp = store.getCampaign(activeTurnCtx.campaignId);
        if (camp) {
          return {
            campaign: camp,
            branchId: activeTurnCtx.branchId,
            source: 'live_turn',
            updatedAt: activeTurnCtx.updatedAt,
          };
        }
      }
      const baseFp = resolveTranscriptPath(activeTurnCtx.transcriptPath, activeTurnCtx.conversationId);
      if (baseFp) {
        const fullFp = path.join(path.dirname(baseFp), 'transcript_full.jsonl');
        const mt = Math.max(statMtimeMsSafe(baseFp), statMtimeMsSafe(fullFp));
        if (mt > 0 && mt > blurAtMs && nowMs - mt < 12_000) {
          const camp = store.getCampaign(activeTurnCtx.campaignId);
          if (camp) {
            return {
              campaign: camp,
              branchId: activeTurnCtx.branchId,
              source: 'live_turn',
              updatedAt: activeTurnCtx.updatedAt || new Date(mt).toISOString(),
            };
          }
        }
      }
    }
  }

  return { campaign: null };
}

function buildAnchorLiveStatus(
  conversationId?: string,
  fallbackCampId?: string,
  fallbackBranchId?: string,
  bindable = true,
) {
  const hookState = store.getHookState();
  let camp: CampaignMeta | null = null;
  let branch: CampaignBranch | null = null;
  if (conversationId) {
    const convMeta = hookState.conversations?.[conversationId];
    if (convMeta?.campaignId) {
      camp = store.getCampaign(convMeta.campaignId);
      if (camp) {
        branch =
          store.findBranchByConversation(camp.id, conversationId) ||
          store.getActiveBranch(camp.id);
      }
    }
    if (!camp) {
      for (const c of store.listCampaigns()) {
        const byConv = store.findBranchByConversation(c.id, conversationId);
        if (byConv) {
          camp = c;
          branch = byConv;
          break;
        }
      }
    }
  }
  if (!camp && fallbackCampId) {
    camp = store.getCampaign(fallbackCampId);
    if (camp) {
      branch =
        (fallbackBranchId ? store.getBranch(camp.id, fallbackBranchId) : null) ||
        store.getActiveBranch(camp.id);
    }
  }
  if (!camp) {
    return { bound: false, bindable };
  }
  const floorCount = store.countCampaignTurns(camp.id);
  const convMeta = conversationId ? hookState.conversations?.[conversationId] : undefined;
  const effArc = branch?.arcNumber || camp.arcNumber || 1;
  const hasMultiArc = (camp.arcNumber || 1) > 1 || effArc > 1;
  return {
    bound: true,
    bindable: convMeta?.sessionInjected === false,
    campaignId: camp.id,
    campaignName: camp.name,
    branchId: branch?.id || '',
    branchLabel: formatBranchLabel(branch?.label, effArc, hasMultiArc),
    arcNumber: effArc,
    mode: camp.mode,
    floorCount,
    warnTokenK: camp.warnTokenK || 110,
  };
}

function getBindableForegroundConversation(
  nowMs = Date.now(),
  codexUi?: CodexUiContext,
): {
  conversationId: string;
  transcriptPath?: string;
} | null {
  if (codexUi) {
    if (!codexUi.threadId) return null;
    const session = readSession(store, codexUi.threadId);
    return session?.turnCount || session?.active ? null : { conversationId: 'codex:' + codexUi.threadId };
  }
  const leader = foregroundLeaseTracker.getActiveLeader(nowMs, effectiveLeaseTtlMs());
  const activeTurnCtx = store.getActiveTurnContext();
  const hookState = store.getHookState();
  let convId = '';
  let transcriptPath: string | undefined;
  let bindable = false;

  if (leader?.conversationId) {
    convId = leader.conversationId;
    bindable = leader.bindable !== false;
    if (activeTurnCtx?.conversationId === convId && activeTurnCtx.transcriptPath) {
      transcriptPath = activeTurnCtx.transcriptPath;
    }
  } else if (
    activeTurnCtx?.conversationId &&
    Number.isFinite(Date.parse(activeTurnCtx.updatedAt || '')) &&
    nowMs - Date.parse(activeTurnCtx.updatedAt) < 20_000
  ) {
    convId = activeTurnCtx.conversationId;
    transcriptPath = activeTurnCtx.transcriptPath;
    bindable = activeTurnCtx.eligibleForBind !== false;
  }

  if (!convId || !bindable) return null;
  const cMeta = hookState.conversations?.[convId];
  if (cMeta?.campaignId && cMeta.sessionInjected !== false) return null;
  return { conversationId: convId, transcriptPath };
}

function trySilentBindForegroundConversation(
  targetCampId: string,
  opts?: { initialMode?: RpMode; cleanupEphemeralPrev?: boolean },
  codexUi?: CodexUiContext,
): {
  silentBound: boolean;
  reason?: string;
  boundConversationId?: string;
  reboundFromCampaignId?: string;
  campaign?: CampaignMeta;
  branch?: CampaignBranch;
} {
  let camp = store.getCampaign(targetCampId);
  if (!camp) return { silentBound: false, reason: 'campaign_not_found' };
  const nowMs = Date.now();
  const fg = getBindableForegroundConversation(nowMs, codexUi);
  if (!fg) {
    const leader = codexUi ? null : foregroundLeaseTracker.getActiveLeader(nowMs, effectiveLeaseTtlMs());
    return { silentBound: false, reason: leader?.conversationId ? 'not_bindable' : 'no_anchor' };
  }

  if (codexUi) {
    const uiThread = codexUi.threadId;
    if (!uiThread) return { silentBound: false, reason: 'no_anchor' };
    const release = acquireCodexLock(store, uiThread);
    try {
      const session = bindDirector(
        store,
        uiThread,
        targetCampId,
        undefined,
        true,
        Boolean(opts?.cleanupEphemeralPrev),
      );
      if (opts?.initialMode) {
        session.ooc = opts.initialMode === 'chat';
        saveSession(store, session);
      }
      return { silentBound: true, ...boundBranch(store, session) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const reason = msg.includes('剧目已有绑定') ? 'campaign_already_bound' : msg;
      return { silentBound: false, reason };
    } finally { release(); }
  }

  const res = preBindConversationToCampaign({
    store,
    conversationId: fg.conversationId,
    transcriptPath: fg.transcriptPath,
    campaignId: camp.id,
    cleanupEphemeralPrev: opts?.cleanupEphemeralPrev,
  });
  if (!res.ok) {
    return {
      silentBound: false,
      reason: res.reason,
      boundConversationId: res.boundConversationId,
    };
  }
  let boundCamp = res.campaign;
  if (opts?.initialMode && boundCamp.mode !== opts.initialMode) {
    boundCamp = store.saveCampaign({ ...boundCamp, mode: opts.initialMode });
  }
  if (res.reboundFromCampaignId && !store.getCampaign(res.reboundFromCampaignId)) {
    foregroundLeaseTracker.clearCampaignLeases(res.reboundFromCampaignId);
  }
  foregroundLeaseTracker.rebindConversationLeases({
    conversationId: fg.conversationId,
    campaignId: boundCamp.id,
    branchId: res.branch.id,
    label: res.branch.label,
    nowMs,
  });
  return {
    silentBound: true,
    campaign: boundCamp,
    branch: res.branch,
    reboundFromCampaignId: res.reboundFromCampaignId,
  };
}

function resolveCampaignAndBranchForApp(args: Record<string, unknown>): {
  campaign: CampaignMeta | null;
  branch: CampaignBranch | null;
} {
  const cfg = store.getConfig();
  const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
  const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';
  const campaign =
    (reqCampId ? store.getCampaign(reqCampId) : null) ||
    (cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null) ||
    store.listCampaigns()[0] ||
    null;
  if (!campaign) return { campaign: null, branch: null };
  const branch =
    (reqBranchId ? store.getBranch(campaign.id, reqBranchId) : null) ||
    store.getActiveBranch(campaign.id);
  return { campaign, branch };
}

function resolveCampaignOrThrowForApp(args: Record<string, unknown>): {
  campaign: CampaignMeta;
  branch: CampaignBranch | null;
} {
  const { campaign, branch } = resolveCampaignAndBranchForApp(args);
  if (!campaign) {
    throw new Error('尚无激活的剧目（Campaign），请先在 AgyTavern 侧边栏导入角色卡并创建剧目。');
  }
  return { campaign, branch };
}

function buildStatePayload(
  opts: {
    forceCatalogRefresh?: boolean;
    extraPendingTurnId?: string;
    campaignId?: string;
    branchId?: string;
    omitCardListAvatars?: boolean;
    /**
     * When true and no explicit `campaignId` is requested, stay unselected (Standby Lobby)
     * unless a very fresh (< 3.5s) inline `turn-bar` beacon just fired from an existing RP chat.
     */
    standby?: boolean;
    codexUi?: CodexUiContext;
  } = {},
) {
  const config = store.getConfig();
  const campaigns = store.listCampaigns();
  const rawReqCamp = opts.campaignId?.trim() || '';
  const explicitNone = rawReqCamp === '__none__';
  const reqCampId = explicitNone ? '' : rawReqCamp;
  const reqBranchId = explicitNone ? '' : opts.branchId?.trim() || '';
  const nowMs = Date.now();

  // Expire stale in-memory focus events
  if (latestFreshForkEvent && nowMs - latestFreshForkEvent.atMs > FRESH_FORK_EVENT_TTL_MS) {
    latestFreshForkEvent = null;
  }

  const isCodexUi = Boolean(opts.codexUi);
  const uiThread = opts.codexUi?.threadId;
  const session = uiThread ? readSession(store, uiThread) : null;
  const activeTurnCtx = isCodexUi ? null : store.getActiveTurnContext();
  const hookState = store.getHookState();
  const foreground = resolveStandbyForegroundCampaign(activeTurnCtx, nowMs);
  if (isCodexUi) {
    foreground.campaign = session ? store.getCampaign(session.campaignId) : null;
    foreground.branchId = session?.branchId;
    config.autoCheckUpdates = false;
  }

  let activeCampaign: CampaignMeta | null = null;
  let autoDetectedBranchId: string | undefined;
  if (explicitNone) {
    activeCampaign = null;
  } else if (reqCampId) {
    activeCampaign = store.getCampaign(reqCampId) || null;
  } else if (opts.standby) {
    activeCampaign = foreground.campaign;
    autoDetectedBranchId = foreground.branchId;
  } else {
    activeCampaign =
      (config.activeCampaignId ? store.getCampaign(config.activeCampaignId) : null) ||
      campaigns[0] ||
      null;
  }

  const cards = store.listCards();
  const worldbooks = store.listWorldbooks();
  let presets = store.listPresets();
  if (presets.length === 0) {
    store.ensureDefaultPreset();
    presets = store.listPresets();
  }
  const activeCard = activeCampaign?.cardId ? store.getCard(activeCampaign.cardId) : null;
  const activePreset =
    (activeCampaign?.presetId ? store.getPreset(activeCampaign.presetId) : null) ||
    (config.activePresetId ? store.getPreset(config.activePresetId) : null) ||
    presets[0] ||
    null;

  const arcNumbers = activeCampaign ? store.listArcNumbers(activeCampaign.id) : [];

  // Ensure branch DAG exists & sync any freshly Forked conversations from brain/ (debounced per campaign)
  if (activeCampaign) {
    const lastSyncAt = lastBrainSyncByCamp.get(activeCampaign.id) || 0;
    const shouldSyncBrain =
      Boolean(opts.forceCatalogRefresh) || nowMs - lastSyncAt >= BRAIN_SYNC_TTL_MS;
    const beforeIds = new Set(store.ensureBranches(activeCampaign.id).map((b) => b.id));
    if (shouldSyncBrain && !isCodexUi) {
      lastBrainSyncByCamp.set(activeCampaign.id, nowMs);
      const afterBranches = syncDiscoveredBranchesFromBrain(store, activeCampaign, hookState);
      const newlyDiscoveredForks = afterBranches.filter(
        (b) => !beforeIds.has(b.id) && b.kind === 'fork',
      );
      activeCampaign = store.getCampaign(activeCampaign.id) || activeCampaign;
      if (newlyDiscoveredForks.length > 0) {
        const newestFork = newlyDiscoveredForks[newlyDiscoveredForks.length - 1];
        const nowIso = new Date().toISOString();
        latestFreshForkEvent = {
          campaignId: activeCampaign.id,
          branchId: newestFork.id,
          label: newestFork.label,
          conversationId: newestFork.conversationId,
          updatedAt: nowIso,
          atMs: Date.now(),
        };
        // Set default activeBranchId for brand-new iframes without disturbing existing mounted iframes
        activeCampaign = store.saveCampaign({
          ...activeCampaign,
          activeBranchId: newestFork.id,
        });
      }
    }
  }

  // Respect per-iframe requested branchId first; for cold-mounted iframes, prefer very fresh beacon/fork
  let activeBranch: CampaignBranch | null = null;
  if (activeCampaign) {
    if (reqBranchId) {
      const requested = store.getBranch(activeCampaign.id, reqBranchId);
      if (requested && requested.id === reqBranchId) {
        activeBranch = requested;
      }
    }
    if (
      !activeBranch &&
      !reqBranchId &&
      latestFreshForkEvent &&
      latestFreshForkEvent.campaignId === activeCampaign.id &&
      nowMs - latestFreshForkEvent.atMs < 30_000
    ) {
      const fresh = store.getBranch(activeCampaign.id, latestFreshForkEvent.branchId);
      if (fresh && fresh.id === latestFreshForkEvent.branchId) {
        activeBranch = fresh;
      }
    }
    if (
      !activeBranch &&
      !reqBranchId &&
      foreground.leader &&
      foreground.leader.campaignId === activeCampaign.id
    ) {
      const fromBeacon = store.getBranch(activeCampaign.id, foreground.leader.branchId);
      if (fromBeacon && fromBeacon.id === foreground.leader.branchId) {
        activeBranch = fromBeacon;
      }
    }
    if (
      !activeBranch &&
      !reqBranchId &&
      activeTurnCtx &&
      activeTurnCtx.campaignId === activeCampaign.id &&
      Number.isFinite(Date.parse(activeTurnCtx.updatedAt)) &&
      nowMs - Date.parse(activeTurnCtx.updatedAt) < 60_000
    ) {
      const fromLiveTurn = store.getBranch(activeCampaign.id, activeTurnCtx.branchId);
      if (fromLiveTurn && fromLiveTurn.id === activeTurnCtx.branchId) {
        activeBranch = fromLiveTurn;
      }
    }
    if (!activeBranch && autoDetectedBranchId) {
      const fromAuto = store.getBranch(activeCampaign.id, autoDetectedBranchId);
      if (fromAuto && fromAuto.id === autoDetectedBranchId) {
        activeBranch = fromAuto;
      }
    }
    if (!activeBranch) {
      activeBranch = store.getActiveBranch(activeCampaign.id);
    }
  }

  if (session && activeCampaign?.id === session.campaignId && activeBranch?.id === session.branchId) {
    activeCampaign = { ...activeCampaign, mode: session.ooc ? 'chat' : 'theater' };
  }
  const branches = activeCampaign
    ? buildBranchTreeSummaries({
        store,
        campaign: activeCampaign,
        hookState,
        activeBranchId: activeBranch?.id,
        getPendingIds: getPendingCommitIds,
      })
    : [];

  const pendingForActive = activeBranch?.conversationId
    ? getPendingCommitIds(activeBranch.conversationId)
    : [];
  if (opts.extraPendingTurnId && !pendingForActive.includes(opts.extraPendingTurnId)) {
    pendingForActive.push(opts.extraPendingTurnId);
  }

  const ancestry =
    activeCampaign && activeBranch
      ? getBranchAncestryTurns({
          store,
          campaign: activeCampaign,
          branch: activeBranch,
          pendingTurnIds: pendingForActive,
        })
      : null;

  const priorArcTurns = ancestry ? ancestry.priorArcTurns : [];
  const currentArcTurns = ancestry ? ancestry.currentArcTurns : [];
  if (activeCampaign && activeBranch && ancestry) {
    const reconciled = reconcileBranchVarsOnRevert({
      store,
      campaign: activeCampaign,
      branch: activeBranch,
      currentArcTurns,
      priorArcTurns,
      liveTelemetry: ancestry.liveTelemetry,
      mode: 'poll',
    });
    activeBranch = reconciled.branch;
  }
  const storedArcTurnCount =
    activeCampaign && activeBranch
      ? store.readArcTurns(activeCampaign.id, activeBranch.arcNumber).length
      : 0;

  const archive = activeCampaign ? store.getArchive(activeCampaign.id, activeBranch?.id) : '';
  const archiveDraft = activeCampaign
    ? store.getArchiveDraft(activeCampaign.id, activeBranch?.id)
    : '';
  const archiveSnapshots = activeCampaign
    ? store.listArchiveSnapshots(activeCampaign.id, activeBranch?.id)
    : [];
  const handoffTail = activeCampaign
    ? store.getHandoffTail(activeCampaign.id, activeBranch?.id)
    : [];
  const personas = store.listPersonas();
  const tasteCardId = activeCard?.id || '';
  const tastePresetId = activePreset?.id || '';
  const cardPresetEntries = tasteCardId ? store.listCardPresetTasteAnchors(tasteCardId) : [];
  const cardPresetMap: Record<string, string> = Object.fromEntries(
    cardPresetEntries.map((item) => [item.presetId, item.content]),
  );
  const tasteAnchors = {
    global: store.getGlobalTasteAnchors(),
    card: tasteCardId ? store.getCardTasteAnchors(tasteCardId) : '',
    cardPreset: tasteCardId && tastePresetId ? cardPresetMap[tastePresetId] || '' : '',
    campaign: activeCampaign ? store.getCampaignTasteAnchors(activeCampaign.id) : '',
    ...(tasteCardId ? { cardId: tasteCardId, cardName: activeCard?.name || tasteCardId } : {}),
    ...(tastePresetId
      ? { presetId: tastePresetId, presetName: activePreset?.name || tastePresetId }
      : {}),
    cardPresetMap,
  };

  const staticChars =
    (activeCard?.description.length || 0) +
    (activeCard?.personality.length || 0) +
    (activeCard?.scenario.length || 0) +
    archive.length +
    4000;
  const viewedSession = isCodexUi && activeBranch?.conversationId?.startsWith('codex:')
    ? readSession(store,activeBranch.conversationId.slice(6)) : null;
  const usage = viewedSession?.usage;
  const liveTelemetry = usage ? {
    realContextTokens:usage.total_tokens, promptTokens:usage.input_tokens,
    lastInputTokens:usage.input_tokens,lastOutputTokens:usage.output_tokens,lastCacheReadTokens:usage.cached_input_tokens,
    cacheHitRatePct:usage.input_tokens ? Math.round(100*usage.cached_input_tokens/usage.input_tokens):null,
    totalUserTurns:viewedSession!.turnCount,model:'Codex',
  } : ancestry?.liveTelemetry || null;
  const activeTimelineId =
    activeBranch?.conversationId || ancestry?.liveTelemetry?.conversationId || null;
  const activeWorldbooks = activeCampaign
    ? activeCampaign.activeWorldbookIds
        .map((id) => worldbooks.find((w) => w.id === id))
        .filter((w): w is WorldbookData => Boolean(w))
    : [];
  const triggeredLore = viewedSession?.lore ?? resolveTriggeredLore(
    hookState,
    activeCampaign,
    activeTimelineId,
    activeCard,
    activeWorldbooks,
    activeBranch?.arcNumber,
  );
  let campaignSessions: ReturnType<typeof discoverAllCampaignSessions> = [];
  if (activeCampaign) {
    const cachedSess = cachedSessionsByCamp.get(activeCampaign.id);
    if (
      !opts.forceCatalogRefresh &&
      cachedSess &&
      nowMs - cachedSess.at < CAMPAIGN_SESSIONS_TTL_MS
    ) {
      campaignSessions = cachedSess.value;
    } else {
      campaignSessions = isCodexUi ? [] : discoverAllCampaignSessions(activeCampaign, store, hookState);
      cachedSessionsByCamp.set(activeCampaign.id, { at: nowMs, value: campaignSessions });
    }
  }
  const timelines: CampaignTimelineSummary[] = activeBranch
    ? branches
        .filter((b) => b.arcNumber === activeBranch.arcNumber && b.conversationId)
        .map((b) => ({
          conversationId: b.conversationId!,
          transcriptPath: '',
          mtimeMs: Date.parse(b.lastActiveAt) || Date.now(),
          committedCount: b.turnCount,
          totalUserTurns: b.totalUserTurns,
          lastFloor: b.lastFloor,
          isActive: b.id === activeBranch.id,
        }))
    : [];

  const fallbackEstimatedTokens = activeCampaign
    ? estimateArcContextTokens(staticChars, currentArcTurns, handoffTail)
    : 0;
  const estimatedArcTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : fallbackEstimatedTokens;

  const activeLeaseLeader = foreground.leader ?? null;
  const latestBlur = foregroundLeaseTracker.getLatestBlur();
  const beaconInCurrentArc = Boolean(
    activeLeaseLeader?.turnId &&
      activeCampaign &&
      activeLeaseLeader.campaignId === activeCampaign.id &&
      currentArcTurns.some((t) => t.id === activeLeaseLeader.turnId),
  );

  // Enrich each campaign with true latest activity timestamp (max of meta.updatedAt, branch updatedAt, hookState lastInjectedAt)
  const latestHookActivityByCamp = new Map<string, string>();
  for (const convMeta of Object.values(hookState.conversations || {})) {
    if (!convMeta?.campaignId || !convMeta.lastInjectedAt) continue;
    const prev = latestHookActivityByCamp.get(convMeta.campaignId) || '';
    if (convMeta.lastInjectedAt > prev) {
      latestHookActivityByCamp.set(convMeta.campaignId, convMeta.lastInjectedAt);
    }
  }
  const enrichedCampaigns = campaigns.map((c) => {
    let latest = c.updatedAt || c.createdAt || '';
    const hookTs = latestHookActivityByCamp.get(c.id);
    if (hookTs && hookTs > latest) latest = hookTs;
    const brList = store.listBranches(c.id);
    let boundConversationId: string | undefined;
    for (const br of brList) {
      const brTs = br.updatedAt || br.createdAt || '';
      if (brTs && brTs > latest) latest = brTs;
      if (br.conversationId && (!boundConversationId || br.id === c.activeBranchId)) {
        boundConversationId = br.conversationId;
      }
    }
    if (activeCampaign && c.id === activeCampaign.id) {
      for (const b of branches) {
        if (b.lastActiveAt && b.lastActiveAt > latest) latest = b.lastActiveAt;
      }
    }
    return {
      ...c,
      turnCount: store.countCampaignTurns(c.id),
      hasBoundConversation: Boolean(boundConversationId),
      ...(boundConversationId ? { boundConversationId } : {}),
      lastActiveAt: latest || c.updatedAt,
    };
  });

  return {
    config,
    ...(isCodexUi ? { codexReader: true } : {}),
    campaigns: enrichedCampaigns,
    activeCampaign,
    activeBranch: activeBranch
      ? {
          id: activeBranch.id,
          label: activeBranch.label,
          arcNumber: activeBranch.arcNumber,
          kind: activeBranch.kind,
          parentBranchId: activeBranch.parentBranchId,
          forkedFromFloor: activeBranch.forkedFromFloor,
          conversationId: activeBranch.conversationId,
          compactionCount: activeBranch.compactionCount,
        }
      : null,
    branches,
    liveTurnEvent: activeTurnCtx
      ? {
          campaignId: activeTurnCtx.campaignId,
          branchId: activeTurnCtx.branchId,
          conversationId: activeTurnCtx.conversationId,
          updatedAt: activeTurnCtx.updatedAt,
        }
      : null,
    freshForkEvent: latestFreshForkEvent
      ? {
          campaignId: latestFreshForkEvent.campaignId,
          branchId: latestFreshForkEvent.branchId,
          label: latestFreshForkEvent.label,
          updatedAt: latestFreshForkEvent.updatedAt,
        }
      : null,
    turnBeaconEvent:
      activeLeaseLeader && activeLeaseLeader.campaignId
        ? {
            campaignId: activeLeaseLeader.campaignId,
            branchId: activeLeaseLeader.branchId,
            turnId: activeLeaseLeader.turnId,
            floor: activeLeaseLeader.floor,
            updatedAt: activeLeaseLeader.updatedAt,
            inCurrentArc: beaconInCurrentArc,
          }
        : null,
    turnBlurEvent: latestBlur
      ? {
          campaignId: latestBlur.campaignId,
          branchId: latestBlur.branchId,
          updatedAt: latestBlur.updatedAt,
        }
      : null,
    foregroundPresence: foreground.campaign
      ? {
          campaignId: foreground.campaign.id,
          branchId: foreground.branchId,
          source: foreground.source || 'lease',
          updatedAt: foreground.updatedAt || new Date(nowMs).toISOString(),
        }
      : null,
    foregroundConversation: (() => {
      if (isCodexUi) {
        if (!uiThread) return null;
        return {
          conversationId: 'codex:' + uiThread,
          campaignId: session?.campaignId || '',
          bindable: !session?.turnCount && !session?.active,
          sessionInjected: Boolean(session?.turnCount),
        };
      }
      const fgLeader = foreground.leader;
      if (fgLeader?.conversationId) {
        const cMeta = hookState.conversations?.[fgLeader.conversationId];
        const effCampId = cMeta?.campaignId || fgLeader.campaignId || '';
        const injected = effCampId ? cMeta?.sessionInjected !== false : false;
        return {
          conversationId: fgLeader.conversationId,
          campaignId: effCampId,
          bindable: fgLeader.bindable !== false && !injected,
          sessionInjected: injected,
        };
      }
      if (
        activeTurnCtx?.conversationId &&
        Number.isFinite(Date.parse(activeTurnCtx.updatedAt || '')) &&
        nowMs - Date.parse(activeTurnCtx.updatedAt) < 15_000
      ) {
        const cMeta = hookState.conversations?.[activeTurnCtx.conversationId];
        const effCampId = cMeta?.campaignId || activeTurnCtx.campaignId || '';
        const injected = effCampId ? cMeta?.sessionInjected !== false : false;
        return {
          conversationId: activeTurnCtx.conversationId,
          campaignId: effCampId,
          bindable: activeTurnCtx.eligibleForBind !== false && !injected,
          sessionInjected: injected,
        };
      }
      return null;
    })(),
    activeCard: activeCard
      ? {
          id: activeCard.id,
          name: activeCard.name,
          firstMessage: activeCard.firstMessage,
          alternateGreetings: activeCard.alternateGreetings,
          avatarKey: getCardAvatarSig(activeCard),
          avatarDataUrl:
            opts.omitCardListAvatars === false ? getCachedCardAvatarDataUrl(activeCard) : undefined,
        }
      : null,
    activePreset,
    cards: cards.map((c) => ({
      id: c.id,
      name: c.name,
      tags: c.tags,
      embeddedLoreCount: c.embeddedLorebook?.length || 0,
      greetingsCount: 1 + (c.alternateGreetings?.length || 0),
      avatarKey: getCardAvatarSig(c),
      avatarDataUrl: opts.omitCardListAvatars === false ? getCachedCardAvatarDataUrl(c) : undefined,
      importedAt: c.importedAt,
    })),
    worldbooks: worldbooks.map((w) => ({
      id: w.id,
      name: w.name,
      entryCount: w.entries.length,
    })),
    extensions: listAvailableExtensions(store),
    presets,
    personas,
    arcNumbers,
    priorArcTurns: priorArcTurns.slice(-150).map(toClientTurn),
    currentArcTurns: currentArcTurns.map(toClientTurn),
    storedArcTurnCount,
    timelines,
    campaignSessions,
    activeTimelineId,
    totalFloorCount: priorArcTurns.length + currentArcTurns.length,
    archivedTotalCount: priorArcTurns.length,
    archivedTurnsPreview: [],
    archive,
    archiveDraft,
    archiveSnapshots,
    handoffTail,
    estimatedArcTokens,
    liveTelemetry,
    triggeredLore,
    tasteAnchors,
    dataWarnings: getDataWarnings(Boolean(opts.forceCatalogRefresh)),
    campaignVars: activeCampaign ? store.getCampaignVars(activeCampaign.id, activeBranch?.id) : {},
    sixDimTemplate: activePreset?.compactionTemplate?.trim() || SIX_DIM_ARCHIVE_TEMPLATE,
    stCatalog: getStCatalog(Boolean(opts.forceCatalogRefresh)),
    serverVersion: AGY_TAVERN_VERSION,
    stateVersion: computeQuickStateVersion(
      activeCampaign?.id,
      activeBranch?.id,
      Boolean((opts.standby || explicitNone) && !activeCampaign),
    ),
    resolvedCss: resolveEffectiveCustomCss({
      config,
      preset: activePreset,
      card: activeCard,
      target: 'sidebar',
    }),
    effectiveAllowedImageDomains: resolveAllowedImageDomains(config.allowedImageDomains),
    hostThemePlugin: getHostThemePluginStatus({ bundleVersion: AGY_TAVERN_VERSION }),
  };
}

function getActiveCampaignOrThrow() {
  const cfg = store.getConfig();
  const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : store.listCampaigns()[0];
  if (!camp) {
    throw new Error('尚无激活的剧目（Campaign），请先在 AgyTavern 侧边栏导入角色卡并创建剧目。');
  }
  return camp;
}

const ACTIVE_TURN_CTX_TTL_MS = 10 * 60 * 1000;

/**
 * Resolve which campaign & branch a model-invoked MCP tool (`rp_commit_turn`,
 * `rp_recall_floors`, `rp_search_lore`, `rp_ext_call`, etc.) should operate on.
 *
 * 3-tier concurrent-safe routing order (eliminates multi-conversation cross-talk):
 * 1. Host-authenticated `PreToolUse` ticket (exact `conversationId` + `campaignId` + `branchId`).
 * 2. Explicit per-call `conversationId` / `campaignId` / `branchId` args (stamped by `PreInvocation`).
 * 3. Per-conversation `conv-turns/` registry (preferring active `inFlight` turns), then legacy fallback.
 */
function resolveBranchForModelTool(
  args: Record<string, unknown> = {},
  ticket?: ToolRoutingTicket | null,
  opts?: { forbidUnboundTicketOverride?: boolean },
): {
  campaign: CampaignMeta;
  branch: CampaignBranch;
  conversationId?: string;
  transcriptPath?: string;
  captureFromStepIndex?: number;
} {
  const reqConvId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
  const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
  const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';

  // Tier 1: Host-authenticated PreToolUse routing ticket (100% immune to concurrent cross-talk)
  if (ticket?.conversationId) {
    const convTurnCtx = store.getConversationTurnContext(ticket.conversationId);
    if (ticket.campaignId && ticket.branchId) {
      const tCamp = store.getCampaign(ticket.campaignId);
      if (tCamp) {
        const tBranch = store.getBranch(tCamp.id, ticket.branchId) || store.getActiveBranch(tCamp.id);
        if (tBranch) {
          return {
            campaign: tCamp,
            branch: tBranch,
            conversationId: ticket.conversationId,
            transcriptPath: ticket.transcriptPath || convTurnCtx?.transcriptPath || tBranch.transcriptPath,
            captureFromStepIndex: ticket.captureFromStepIndex ?? convTurnCtx?.captureFromStepIndex,
          };
        }
      }
    }
    const byConv = resolveOrRegisterConversationBranch({
      store,
      conversationId: ticket.conversationId,
      transcriptPath: ticket.transcriptPath,
      hookState: store.getHookState(),
      allowFallback: false,
    });
    if (byConv) {
      return {
        campaign: byConv.campaign,
        branch: byConv.branch,
        conversationId: ticket.conversationId,
        transcriptPath: ticket.transcriptPath || convTurnCtx?.transcriptPath || byConv.branch.transcriptPath,
        captureFromStepIndex: ticket.captureFromStepIndex ?? convTurnCtx?.captureFromStepIndex,
      };
    }
    // Never let an unbound conversation commit or mutate another concurrent RP conversation!
    if (opts?.forbidUnboundTicketOverride || !reqCampId) {
      throw new Error('当前对话尚未绑定 AgyTavern 剧目，请先发送 /rp 并在右侧选择角色卡启动。');
    }
  }

  // Tier 2: Explicit per-call routing args (`conversationId` / `campaignId` + `branchId`)
  if (reqConvId) {
    const convTurnCtx = store.getConversationTurnContext(reqConvId);
    const byConv = resolveOrRegisterConversationBranch({
      store,
      conversationId: reqConvId,
      transcriptPath: convTurnCtx?.transcriptPath,
      hookState: store.getHookState(),
      allowFallback: false,
    });
    if (byConv) {
      return {
        campaign: byConv.campaign,
        branch: byConv.branch,
        conversationId: reqConvId,
        transcriptPath: convTurnCtx?.transcriptPath || byConv.branch.transcriptPath,
        captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
      };
    }
  }
  if (reqCampId) {
    const explicitCamp = store.getCampaign(reqCampId);
    if (explicitCamp) {
      const explicitBranch =
        (reqBranchId ? store.getBranch(explicitCamp.id, reqBranchId) : null) ||
        store.getActiveBranch(explicitCamp.id);
      if (explicitBranch) {
        const convTurnCtx = explicitBranch.conversationId
          ? store.getConversationTurnContext(explicitBranch.conversationId)
          : null;
        return {
          campaign: explicitCamp,
          branch: explicitBranch,
          conversationId: explicitBranch.conversationId,
          transcriptPath: convTurnCtx?.transcriptPath || explicitBranch.transcriptPath,
          captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
        };
      }
    }
  }

  // Tier 3: Per-conversation active turn contexts (prefer active in-flight turn), then legacy fallback
  const contexts = store
    .listActiveTurnContexts(ACTIVE_TURN_CTX_TTL_MS)
    .filter((c) => Boolean(c.campaignId && c.branchId));
  const preferredCtx = contexts.find((c) => c.inFlight === true) || contexts[0] || null;
  if (preferredCtx) {
    const ctxCamp = store.getCampaign(preferredCtx.campaignId);
    if (ctxCamp && (!reqCampId || ctxCamp.id === reqCampId)) {
      const ctxBranch = store.getBranch(ctxCamp.id, preferredCtx.branchId);
      if (ctxBranch) {
        return {
          campaign: ctxCamp,
          branch: ctxBranch,
          conversationId: preferredCtx.conversationId || ctxBranch.conversationId,
          transcriptPath: preferredCtx.transcriptPath || ctxBranch.transcriptPath,
          captureFromStepIndex: preferredCtx.captureFromStepIndex,
        };
      }
    }
  }

  const camp =
    (reqCampId ? store.getCampaign(reqCampId) : null) || getActiveCampaignOrThrow();
  const branch = store.getActiveBranch(camp.id);
  if (!branch) {
    throw new Error(`剧目「${camp.name}」尚无有效分支节点`);
  }
  return {
    campaign: camp,
    branch,
    conversationId: branch.conversationId,
    transcriptPath: branch.transcriptPath,
  };
}

const server = new Server(
  { name: 'agy-tavern', version: AGY_TAVERN_VERSION },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

// ---- Resources (MCP App single-file HTML) ----
function buildUiResourceCspMeta() {
  const cfg = store.getConfig();
  return {
    csp: {
      resourceDomains: resolveAllowedImageDomains(cfg.allowedImageDomains),
    },
  };
}

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const cspMeta = buildUiResourceCspMeta();
  return {
    resources: [
      {
        uri: APP_URI,
        name: 'AgyTavern Side Panel Reader & Studio',
        description: 'Interactive RP floor reader, 6-dim archive editor, ST importer, and preset module controls.',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            prefersBorder: false,
            ...cspMeta,
          },
          'openai/ui': {
            availableDisplayModes: ['inline', 'fullscreen'],
          },
        },
      },
      {
        uri: TURN_BAR_URI,
        name: 'AgyTavern Inline Turn Control Bar',
        description: 'Lightweight inline floor controls rendered directly beneath streamed story turns in chat.',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            prefersBorder: false,
            ...cspMeta,
          },
          'com.google.antigravity/ui': {
            scrollable: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const cspMeta = buildUiResourceCspMeta();
  if (req.params.uri === APP_URI) {
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: readReaderHtmlCached(),
          _meta: {
            ui: {
              prefersBorder: false,
              ...cspMeta,
            },
            'openai/ui': {
              availableDisplayModes: ['inline', 'fullscreen'],
            },
            'openai/widgetDescription': 'AgyTavern 角色扮演阅读器、选卡开局与资产设置面板',
          },
        },
      ],
    };
  }
  if (req.params.uri === TURN_BAR_URI) {
    return {
      contents: [
        {
          uri: TURN_BAR_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: readTurnBarHtmlCached(),
          _meta: {
            ui: {
              prefersBorder: false,
              ...cspMeta,
            },
            'com.google.antigravity/ui': {
              scrollable: false,
            },
          },
        },
      ],
    };
  }
  throw new Error(`Unknown resource URI: ${req.params.uri}`);
});

// ---- Tools ----
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'rp_open_reader',
      description: 'Open or refresh the AgyTavern side panel reader & RP studio.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['reader', 'setup'],
            description: 'Optional tab to focus in the UI.',
          },
          conversationId: { type: 'string', description: 'Optional calling conversation ID for concurrent isolation.' },
          campaignId: { type: 'string', description: 'Optional target campaign ID.' },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
        },
      },
      _meta: {
        'antigravity/alwaysLoad': true,
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'AgyTavern' },
            { type: 'global', title: 'AgyTavern' },
          ],
        },
        'openai/ui': {
          entrypoints: [
            { type: 'thread' },
            { type: 'global' },
          ],
        },
        'openai/outputTemplate': APP_URI,
        'openai/toolInvocation/invoking': '正在打开 AgyTavern 阅读器…',
        'openai/toolInvocation/invoked': 'AgyTavern 阅读器已就绪',
      },
    },
    {
      name: 'rp_session_anchor',
      description:
        'Mount a lightweight zero-floor `#0` inline session anchor card in a new or 0-floor OOC conversation so the AgyTavern side panel automatically detects and silently binds this conversation. Does not create any story floor.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string', description: 'Optional calling conversation ID for concurrent isolation.' },
          campaignId: { type: 'string', description: 'Optional bound campaign ID.' },
          branchId: { type: 'string', description: 'Optional bound branch ID.' },
        },
      },
      ...(!codexHost
        ? {
            _meta: {
              'antigravity/alwaysLoad': true,
              ui: {
                resourceUri: TURN_BAR_URI,
              },
            },
          }
        : {}),
    },
    {
      name: 'rp_commit_turn',
      description: codexHost
        ? 'Archive the story just streamed in this turn. Send metadata only, omit game and userMessage. Never call for OOC.'
        : 'Commit a completed RP story turn and render inline floor controls (action options, status tags, comment, star bookmark, context meter). In chat-first streaming mode (default), omit `game` (prose is streamed directly in chat and auto-archived from transcript); in side-panel mode, pass full prose in `game`.',
      inputSchema: {
        type: 'object',
        properties: {
          userMessage: { type: 'string', description: 'Optional user prompt/action for this turn.' },
          game: {
            type: 'string',
            description:
              'Main narrative prose. Omit in chat-first streaming mode (already streamed in chat); required in side-panel mode.',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional player action options (rendered as direct-send buttons).',
          },
          comment: { type: 'string', description: 'Optional director/OOC remark (omit or leave empty if unused).' },
          commentLabel: { type: 'string', description: 'Optional custom heading for the comment box.' },
          mode: { type: 'string', enum: ['theater', 'chat'], description: 'Turn mode (defaults to campaign mode).' },
          tags: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional open key-value header badges (e.g. location, mood, affection, time).',
          },
          panels: {
            type: 'array',
            description:
              'Optional structured/collapsible blocks rendered below prose (status panel, summary card, inner thoughts, etc.). For long-lived character/relationship ledgers, submit the full panel ONCE with a stable `key` and `persist: true`; on subsequent turns omit unchanged persisted panels (auto-carried forward) or update only changed entries via `panelPatches`.',
            items: {
              type: 'object',
              required: ['title', 'content'],
              properties: {
                key: { type: 'string' },
                title: { type: 'string' },
                content: { type: 'string' },
                collapsible: { type: 'boolean' },
                defaultCollapsed: { type: 'boolean' },
                persist: {
                  type: 'boolean',
                  description:
                    'Set true (with a stable `key`) to persist this panel across subsequent turns on this branch and enable incremental `panelPatches`.',
                },
              },
            },
          },
          panelPatches: {
            type: 'array',
            description:
              'Incremental delta updates for persisted panels (avoids rewriting unchanged character stats / NPCs every turn). Unmentioned sections and items stay intact and auto-carry forward.',
            items: {
              type: 'object',
              required: ['key'],
              properties: {
                key: { type: 'string', description: 'Target persisted panel key (e.g. "character_ledger").' },
                title: { type: 'string', description: 'Optional updated panel title (or initial title if creating new).' },
                collapsible: { type: 'boolean' },
                defaultCollapsed: { type: 'boolean' },
                remove: { type: 'boolean', description: 'Set true to remove and stop persisting this panel.' },
                content: { type: 'string', description: 'Optional full-content replacement shorthand.' },
                upsertSections: {
                  type: 'object',
                  additionalProperties: { type: ['string', 'null'] },
                  description: 'Replace or add entire `### <Heading>` sections (null deletes the section).',
                },
                removeSections: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Delete entire `### <Heading>` sections by heading name.',
                },
                upsertItems: {
                  type: 'object',
                  additionalProperties: {
                    type: 'object',
                    additionalProperties: { type: ['string', 'null'] },
                  },
                  description:
                    'Update or append `- **Label**：value` items inside named `### <Heading>` sections: { "人物关系网": { "角色名": "新数值与近况" } } (null deletes the item).',
                },
                upsertRootItems: {
                  type: 'object',
                  additionalProperties: { type: ['string', 'null'] },
                  description: 'Update or append top-level `- **Label**：value` items for flat panels without `###` headings.',
                },
                appendToSections: {
                  type: 'object',
                  additionalProperties: { type: 'string' },
                  description: 'Append extra lines to named `### <Heading>` sections without overwriting existing lines.',
                },
              },
            },
          },
          location: { type: 'string' },
          timeOfDay: { type: 'string' },
          mood: { type: 'string' },
          outfit: { type: 'string' },
          summary: { type: 'string', description: 'Optional 1-line summary of what happened this floor.' },
          amend: {
            type: 'boolean',
            description:
              'Set true ONLY when rewriting/amending the previous story floor (e.g. after /ooc feedback) instead of advancing to a new floor. Non-destructively replaces that floor on this branch and preserves revision history.',
          },
          amendFloor: {
            type: 'number',
            description:
              'Optional explicit floor number to amend when amend=true (defaults to the latest story floor on this branch).',
          },
          amendAfterAnchor: {
            type: 'string',
            description:
              'Optional exact 10-30 char phrase from the original target floor when rewriting ONLY from the middle onward. Everything up to and including this anchor is kept verbatim, and the newly streamed prose replaces everything after it.',
          },
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (recommended for concurrent multi-conversation safety).',
          },
          branchId: {
            type: 'string',
            description: 'Optional target branch ID (recommended for concurrent multi-branch safety).',
          },
          conversationId: {
            type: 'string',
            description: 'Optional calling conversation ID.',
          },
        },
      },
      ...(!codexHost
        ? {
            _meta: {
              'antigravity/alwaysLoad': true,
              ui: {
                resourceUri: TURN_BAR_URI,
              },
            },
          }
        : {}),
    },
    {
      name: 'rp_recall_floors',
      description:
        'On-demand flashback tool: recall exact floors by multi-range coordinates (e.g. [[17, 19], 42]) or CJK-aware BM25 hybrid keyword search across archived & active-branch floors without bloating context.',
      inputSchema: {
        type: 'object',
        properties: {
          floors: {
            type: 'array',
            description:
              'Optional explicit floor coordinates: array of floor numbers or [start, end] 2-number tuples (e.g. [[17, 19], 42]). A string coordinate expression like "17-19, 42" is also accepted.',
            items: {
              anyOf: [
                { type: 'number' },
                { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              ],
            },
          },
          fromFloor: { type: 'number', description: 'Optional starting floor number (inclusive).' },
          toFloor: { type: 'number', description: 'Optional ending floor number (inclusive).' },
          arc: { type: 'number', description: 'Optional specific arc number.' },
          query: { type: 'string', description: 'Optional keyword/phrase for CJK-aware BM25 search.' },
          starredOnly: { type: 'boolean', description: 'If true, only include starred bookmark floors.' },
          mode: {
            type: 'string',
            enum: ['theater', 'chat'],
            description: 'Optional mode filter ("theater" story prose or "chat" OOC).',
          },
          contextWindow: {
            type: 'number',
            description: 'Number of neighboring floors (±N) to include around matches (default 1 for query, 0 for explicit coordinates).',
          },
          limit: { type: 'number', description: 'Max primary matches to return (default 12).' },
          offset: {
            type: 'number',
            description: 'Zero-based pagination offset for reading subsequent pages when results exceed single-call budget (default 0).',
          },
          summaryOnly: {
            type: 'boolean',
            description: 'When true, returns compact 1-line summaries + short excerpts so many floors fit in one call.',
          },
          maxChars: {
            type: 'number',
            description: `Strict output character budget (default & hard cap ${MAX_SAFE_MCP_RECALL_CHARS} to avoid host truncation).`,
          },
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (useful for rp-studio-editor or concurrent sessions).',
          },
          branchId: {
            type: 'string',
            description: 'Optional target branch ID (required for workshop recall on multi-branch campaigns).',
          },
          conversationId: {
            type: 'string',
            description: 'Optional calling conversation ID.',
          },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_search_lore',
      description: 'Search the active character card and attached worldbooks for specific lore entries.',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Keyword to match against lorebook titles, keys, or content.' },
          limit: { type: 'number', description: 'Max entries to return (default 8).' },
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (required for rp-studio-editor inspecting a specific campaign).',
          },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
          conversationId: { type: 'string', description: 'Optional calling conversation ID.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_ext_call',
      description:
        'Invoke an action exposed by a mounted AgyTavern campaign extension (e.g. built-in `dice` extension for true CSPRNG Anko/COC/D&D rolls, or hot-loaded custom extensions under data/extensions/<id>/). Omit `extension` or pass `extension: "list"` to inspect mounted extensions.',
      inputSchema: {
        type: 'object',
        properties: {
          extension: {
            type: 'string',
            description: 'Mounted extension ID (e.g. "dice", or "list" to inspect active extensions).',
          },
          action: {
            type: 'string',
            description: 'Action name defined by the extension (e.g. "roll", "history", "clear_history").',
          },
          args: {
            type: 'object',
            description: 'Action parameters object (e.g. { expr: "1d10", reason: "...", options: [...] }).',
          },
          campaignId: { type: 'string', description: 'Optional target campaign ID.' },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
          conversationId: { type: 'string', description: 'Optional calling conversation ID.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_list_sessions',
      description:
        'List all Antigravity conversations linked to the active campaign (or all campaigns) grouped by compaction arc and Fork branches, returning clickable conversation:// jump links.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string', description: 'Optional specific campaign ID (defaults to active campaign).' },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
          conversationId: { type: 'string', description: 'Optional calling conversation ID.' },
          allCampaigns: { type: 'boolean', description: 'If true, list sessions across every saved campaign.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_inspect_campaign_index',
      description:
        'Build a compact structural radar index of a campaign (active card/worldbook/preset metadata, per-arc floor breakdowns, starred floors, OOC counts, archive headings, taste anchors, vars keys, and data integrity warnings).',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (defaults to active campaign).',
          },
        },
      },
    },
    {
      name: 'rp_read_reference',
      description:
        'Browse or read jailed reference books/novels/lore docs inside data/references/ (auto-decodes UTF-8/GB18030/UTF-16; supports list, outline, chapter, excerpt, and search modes).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'read'],
            description: 'List readable files in data/references/ or read a specific file.',
          },
          relPath: {
            type: 'string',
            description: 'Relative path inside data/references/ when action is "read".',
          },
          mode: {
            type: 'string',
            enum: ['outline', 'chapter', 'excerpt', 'search'],
            description: 'Reading mode: chapter outline, specific chapter, char excerpt, or substring search.',
          },
          chapterIndex: { type: 'number', description: '0-based chapter index when mode is "chapter".' },
          startChar: { type: 'number', description: '0-based starting character offset when mode is "excerpt".' },
          maxChars: { type: 'number', description: 'Maximum characters to return (default 3400).' },
          query: { type: 'string', description: 'Substring query when mode is "search".' },
        },
      },
    },
    {
      name: 'rp_validate_data',
      description:
        'Validate all JSON and JSONL files under AgyTavern data/ and report syntax errors, corrupted lines, or missing required fields.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string', description: 'Optional calling conversation ID for concurrent isolation.' },
          campaignId: { type: 'string', description: 'Optional bound campaign ID.' },
          branchId: { type: 'string', description: 'Optional bound branch ID.' },
        },
      },
    },
    // ---- Multiplexed App-only dispatcher (keeps total MCP tools strictly <= 9, well under AGY's 20-tool cap) ----
    {
      name: 'rp_app_dispatch',
      description: 'Unified AgyTavern MCP App UI dispatcher (invisible to the model).',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'get_state',
              'get_avatars',
              'focus_from_turn',
              'update_campaign',
              'import_st',
              'toggle_floor_meta',
              'inspect_asset',
              'save_taste',
              'search_floors',
              'manage_asset',
              'upload_asset',
              'export_asset',
              'check_update',
              'apply_update',
            ],
          },
          payload: {
            type: 'object',
            additionalProperties: true,
            description: 'Action-specific parameters for the UI dispatcher.',
          },
        },
      },
      _meta: {
        ui: { visibility: ['app'] },
        'openai/visibility': 'private',
        'openai/widgetAccessible': true,
      },
    },
  ].filter(tool => editorHost ? editorTools.has(tool.name) : !codexHost || codexTools.has(tool.name)),
}));

const verifiedNonForkCodexThreads = new Set<string>();

async function ensureCodexForkSynced(threadId?: string) {
  if (!threadId) return;
  if (readSession(store, threadId)) {
    verifiedNonForkCodexThreads.delete(threadId);
    return;
  }
  if (verifiedNonForkCodexThreads.has(threadId)) return;
  const res = await syncForkIfNeeded(store, threadId);
  if (res.verifiedNonFork) {
    if (verifiedNonForkCodexThreads.size >= 256) {
      const oldest = verifiedNonForkCodexThreads.values().next().value;
      if (oldest) verifiedNonForkCodexThreads.delete(oldest);
    }
    verifiedNonForkCodexThreads.add(threadId);
  }
}

async function handleTool(req: CallToolRequest) {
  const { name, arguments: rawArgs } = req.params;
  const topArgs = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
  const isDispatch = name === 'rp_app_dispatch';
  const dispatchAction = isDispatch ? String(topArgs.action || '').trim() : '';
  const effectiveName = isDispatch
    ? dispatchAction === 'save_taste'
      ? 'rp_app_save_taste'
      : `rp_app_${dispatchAction}`
    : name;
  const args = (
    isDispatch && topArgs.payload && typeof topArgs.payload === 'object' && !Array.isArray(topArgs.payload)
      ? topArgs.payload
      : topArgs
  ) as Record<string, unknown>;

  let release: (() => void) | undefined;
  const routingTicket =
    !isDispatch && !codexHost && !editorHost
      ? claimToolRoutingTicket(store.dataDir, effectiveName, args)
      : null;
  try {
    const meta = req.params._meta;
    if (!codexHost && !editorHost && meta?.['x-codex-turn-metadata'] !== undefined) {
      throw new Error('请为 Codex 单独配置 AGY_TAVERN_HOST=codex。');
    }
    if (editorHost && !editorTools.has(name)) throw new Error('工坊仅开放只读酒馆工具。');
    if (editorHost && ['rp_recall_floors','rp_search_lore','rp_inspect_campaign_index'].includes(name) &&
        (typeof args.campaignId !== 'string' || !args.campaignId.trim() || store.getCampaign(args.campaignId)?.id !== args.campaignId))
      throw new Error('请明确指定有效的目标剧目 ID。');
    if (codexHost && !codexTools.has(name)) throw new Error('Codex 导演无权执行该操作。');

    let codexUi: CodexUiContext | undefined = readerThread ? { threadId: readerThread } : undefined;
    let source: ReturnType<typeof parseCodexSource> | null = null;
    if (codexHost) {
      if (isDispatch) {
        if (meta?.['x-codex-turn-metadata'] !== undefined) {
          throw new Error('Codex 导演无权直接调用界面调度器。');
        }
        if (dispatchAction === 'check_update' || dispatchAction === 'apply_update') {
          throw new Error('Codex 模式请在源码目录通过 Git 更新。');
        }
        if (dispatchAction === 'update_campaign' && String(args.action || '') === 'sync_host_themes') {
          throw new Error('Codex 不安装 AGY 主题。');
        }
        const uiThreadId =
          meta?.threadId !== undefined && meta?.threadId !== null
            ? parseCodexThreadId(meta.threadId)
            : undefined;
        codexUi = { threadId: uiThreadId };
      } else if (name === 'rp_open_reader') {
        if (meta?.['x-codex-turn-metadata'] !== undefined) {
          const parsed = parseCodexSource(meta);
          await ensureCodexForkSynced(parsed.threadId);
        } else if (meta?.threadId !== undefined && meta?.threadId !== null) {
          const parsedThreadId = parseCodexThreadId(meta.threadId);
          await ensureCodexForkSynced(parsedThreadId);
        }
      } else {
        source = parseCodexSource(meta);
      }
    }

    if (
      codexUi?.threadId &&
      (effectiveName === 'rp_app_get_state' || effectiveName === 'rp_app_update_campaign')
    ) {
      await ensureCodexForkSynced(codexUi.threadId);
    }

    if (source) release = acquireCodexLock(store, source.threadId);
    const codex = source ? resolveCodexCall(store, source) : null;
    if (codex) {
      if ((args.campaignId !== undefined && args.campaignId !== codex.campaign.id) ||
          (args.branchId !== undefined && args.branchId !== codex.branch.id)) {
        throw new Error('请求的剧目或分支与当前线程不一致。');
      }
    }
    const buildState = (opts: Parameters<typeof buildStatePayload>[0] = {}) =>
      buildStatePayload(codexUi ? { ...opts, codexUi } : opts);
    switch (effectiveName) {
      case 'rp_open_reader': {
        const tab = args.tab === 'setup' ? 'setup' : 'reader';
        if (codexHost) {
          // Keep model context clean: the mounted MCP App hydrates full state via `rp_app_dispatch`.
          return {
            content: [{ type: 'text', text: 'AgyTavern 阅读器已打开。' }],
            structuredContent: { opened: true, tab },
          };
        }
        const nowMs = Date.now();
        const existingLeader = foregroundLeaseTracker.getActiveLeader(nowMs, effectiveLeaseTtlMs());
        const targetCampId =
          routingTicket?.campaignId ||
          (typeof args.campaignId === 'string' ? args.campaignId.trim() : '');
        const targetBranchId =
          routingTicket?.branchId ||
          (typeof args.branchId === 'string' ? args.branchId.trim() : '');
        const targetConvId =
          routingTicket?.conversationId ||
          (typeof args.conversationId === 'string' ? args.conversationId.trim() : '');
        const otherChatOwnsForeground = Boolean(
          existingLeader &&
            targetConvId &&
            existingLeader.conversationId &&
            existingLeader.conversationId !== targetConvId,
        );
        const state = buildState(
          targetCampId && !otherChatOwnsForeground
            ? {
                campaignId: targetCampId,
                ...(targetBranchId ? { branchId: targetBranchId } : {}),
              }
            : { standby: true },
        );
        const openBranchLabel = state.activeCampaign
          ? formatBranchLabel(
              state.activeBranch?.label,
              state.activeBranch?.arcNumber || state.activeCampaign.arcNumber,
              (state.arcNumbers?.length || 0) > 1 || state.activeCampaign.arcNumber > 1,
            )
          : '';
        return {
          content: [
            {
              type: 'text',
              text: state.activeCampaign
                ? `已打开 AgyTavern（剧目：${state.activeCampaign.name} · ${openBranchLabel} · 当前模式：${state.activeCampaign.mode === 'chat' ? '聊天/OOC' : '剧场'}）。`
                : '已打开 AgyTavern（当前对话处于未绑定待机状态；可在侧边栏选择角色卡或剧目启动）。',
            },
          ],
          structuredContent: { ...state, focusTab: tab },
        };
      }

      case 'rp_session_anchor': {
        const cfg = store.getConfig();
        const hookState = store.getHookState();
        const activeTurnCtx = store.getActiveTurnContext();
        const nowMs = Date.now();
        const ctxFresh =
          activeTurnCtx &&
          Number.isFinite(Date.parse(activeTurnCtx.updatedAt || '')) &&
          nowMs - Date.parse(activeTurnCtx.updatedAt) < ACTIVE_TURN_CTX_TTL_MS;
        const explicitConvId =
          typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
        const explicitCampId =
          typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
        const explicitBranchId =
          typeof args.branchId === 'string' ? args.branchId.trim() : '';
        const convId =
          routingTicket?.conversationId ||
          explicitConvId ||
          (ctxFresh ? activeTurnCtx?.conversationId || '' : '');
        const convTurnCtx = convId ? store.getConversationTurnContext(convId) : null;
        const bindable =
          routingTicket?.eligibleForBind !== undefined
            ? routingTicket.eligibleForBind !== false
            : convTurnCtx?.eligibleForBind !== undefined
              ? convTurnCtx.eligibleForBind !== false
              : ctxFresh
                ? activeTurnCtx?.eligibleForBind !== false
                : true;

        let camp: CampaignMeta | null = null;
        let branch: CampaignBranch | null = null;
        if (routingTicket?.campaignId) {
          camp = store.getCampaign(routingTicket.campaignId);
          if (camp) {
            branch =
              (routingTicket.branchId ? store.getBranch(camp.id, routingTicket.branchId) : null) ||
              (convId ? store.findBranchByConversation(camp.id, convId) : null) ||
              store.getActiveBranch(camp.id);
          }
        }
        if (!camp && convId) {
          const convMeta = store.getConversationHookState(convId) || hookState.conversations?.[convId];
          if (convMeta?.campaignId) {
            camp = store.getCampaign(convMeta.campaignId);
            if (camp) {
              branch =
                store.findBranchByConversation(camp.id, convId) ||
                store.getActiveBranch(camp.id);
            }
          }
          if (!camp && convTurnCtx?.campaignId) {
            camp = store.getCampaign(convTurnCtx.campaignId);
            if (camp) {
              branch =
                (convTurnCtx.branchId ? store.getBranch(camp.id, convTurnCtx.branchId) : null) ||
                store.getActiveBranch(camp.id);
            }
          }
        }
        if (!camp && explicitCampId) {
          camp = store.getCampaign(explicitCampId);
          if (camp) {
            branch =
              (explicitBranchId ? store.getBranch(camp.id, explicitBranchId) : null) ||
              (convId ? store.findBranchByConversation(camp.id, convId) : null) ||
              store.getActiveBranch(camp.id);
          }
        }
        if (convId && camp) {
          const existingConv = store.getConversationHookState(convId) || hookState.conversations?.[convId];
          if (existingConv) {
            store.saveConversationHookState(convId, {
              ...existingConv,
              sessionAnchored: true,
            });
          }
        }

        const anchorTurnId = `__anchor__:${convId || branch?.id || 'session'}`;
        const existingLeader = foregroundLeaseTracker.getActiveLeader(nowMs, effectiveLeaseTtlMs());
        const canSeedLease =
          !existingLeader ||
          !convId ||
          !existingLeader.conversationId ||
          existingLeader.conversationId === convId;
        if (canSeedLease) {
          foregroundLeaseTracker.upsertBeacon({
            turnId: anchorTurnId,
            campaignId: camp?.id || '',
            branchId: branch?.id || '',
            label: branch?.label,
            floor: 0,
            conversationId: convId || undefined,
            isAnchor: true,
            bindable: camp
              ? (store.getConversationHookState(convId) || hookState.conversations?.[convId])
                  ?.sessionInjected === false
              : bindable,
            nowMs,
            ttlMs: effectiveLeaseTtlMs(),
          });
        }

        const card = camp?.cardId ? store.getCard(camp.cardId) : null;
        const preset =
          (camp?.presetId ? store.getPreset(camp.presetId) : null) ||
          (cfg.activePresetId ? store.getPreset(cfg.activePresetId) : null);
        const floorCount = camp ? store.countCampaignTurns(camp.id) : 0;
        const anchorEffArc = branch?.arcNumber || camp?.arcNumber || 1;
        const anchorBranchLabel = camp
          ? formatBranchLabel(
              branch?.label,
              anchorEffArc,
              (camp.arcNumber || 1) > 1 || anchorEffArc > 1,
            )
          : '';
        const text = camp
          ? `已挂载 AgyTavern 会话锚点（剧目：${camp.name} · ${anchorBranchLabel}）。`
          : '已挂载 AgyTavern 会话锚点（未绑定待机状态；请直接在右侧侧边栏选卡启动）。';

        return {
          content: [{ type: 'text', text }],
          structuredContent: {
            turnBar: {
              isSessionAnchor: true,
              bindable: camp ? hookState.conversations?.[convId]?.sessionInjected === false : bindable,
              conversationId: convId || undefined,
              floorCount,
              turn: {
                id: anchorTurnId,
                floor: 0,
                arc: anchorEffArc,
                mode: camp?.mode || 'theater',
                options: [],
                comment: '',
                ...(convId ? { conversationId: convId } : {}),
                ...(branch?.id ? { branchId: branch.id } : {}),
              },
              campaignId: camp?.id || '',
              campaignName: camp?.name || '',
              arcNumber: anchorEffArc,
              branchId: branch?.id || '',
              branchLabel: anchorBranchLabel,
              outputMode: cfg.outputMode || 'chat_inline',
              estimatedArcTokens: 0,
              warnTokenK: camp?.warnTokenK || 110,
              cacheHitRatePct: null,
              totalUserTurns: 0,
              showCommentByDefault: false,
              showStatusBadge: false,
              commentLabel: '',
              resolvedCss: resolveEffectiveCustomCss({
                config: cfg,
                preset,
                card,
                target: 'turnBar',
              }),
            },
          },
        };
      }

      case 'rp_commit_turn': {
        const resolvedTool: {
          campaign: CampaignMeta;
          branch: CampaignBranch;
          conversationId?: string;
          transcriptPath?: string;
          captureFromStepIndex?: number;
        } = codex
          ? {
              campaign: codex.campaign,
              branch: codex.branch,
              conversationId: codex.branch.conversationId,
            }
          : resolveBranchForModelTool(args, routingTicket, {
              forbidUnboundTicketOverride: true,
            });
        const { campaign: camp, branch } = resolvedTool;
        const effConvId = resolvedTool.conversationId || branch.conversationId;
        if (codex) {
          if (!codex.active.canCommit || args.mode === 'chat') {
            throw new Error('OOC 讨论不写入剧情楼。');
          }
          const existing = store.readArcTurns(camp.id, branch.arcNumber).find(t =>
            t.codex?.threadId === codex.source.threadId && t.codex.turnId === codex.source.turnId);
          if (existing) {
            return {
              content: [{ type: 'text', text: `第 #${existing.floor} 楼已归档 [id:${existing.id}]` }],
            };
          }
          // Reject incomplete rollouts before any panel or variable mutation.
          const game = stripLegacyStoryWrappers(await captureCodexProse(codex));
          if (!game) throw new Error('Codex 正文为空，未归档。');
          args.game = game;
          args.userMessage = codex.active.prompt;
          args.mode = 'theater';
        }
        const cfg = store.getConfig();
        const outputMode = cfg.outputMode || 'chat_inline';
        const rawGameArg = String(args.game || '').trim();
        const options = Array.isArray(args.options)
          ? args.options.map(String).map((s) => s.trim()).filter(Boolean)
          : [];
        const comment = String(args.comment || '').trim();
        const mode: RpMode = args.mode === 'chat' || args.mode === 'theater' ? args.mode : camp.mode;
        const status =
          args.location || args.timeOfDay || args.mood || args.outfit || args.summary
            ? {
                location: args.location ? String(args.location) : undefined,
                timeOfDay: args.timeOfDay ? String(args.timeOfDay) : undefined,
                mood: args.mood ? String(args.mood) : undefined,
                outfit: args.outfit ? String(args.outfit) : undefined,
                summary: args.summary ? String(args.summary) : undefined,
              }
            : undefined;
        const tags: Record<string, string> = {};
        if (args.tags && typeof args.tags === 'object' && !Array.isArray(args.tags)) {
          for (const [k, v] of Object.entries(args.tags as Record<string, unknown>)) {
            const val = String(v ?? '').trim();
            if (k.trim() && val) tags[k.trim()] = val;
          }
        }
        const panels: StoryPanel[] = Array.isArray(args.panels)
          ? (args.panels as Array<Record<string, unknown>>)
              .map((p) => ({
                ...(typeof p.key === 'string' && p.key.trim() ? { key: p.key.trim() } : {}),
                title: String(p.title || '').trim(),
                content: String(p.content || '').trim(),
                collapsible: p.collapsible !== false,
                defaultCollapsed: Boolean(p.defaultCollapsed),
                ...(typeof p.persist === 'boolean' ? { persist: p.persist } : {}),
              }))
              .filter((p) => p.title && p.content)
          : [];
        const panelPatches = normalizePanelPatchesInput(args.panelPatches);

        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const preset =
          (camp.presetId ? store.getPreset(camp.presetId) : null) ||
          (cfg.activePresetId ? store.getPreset(cfg.activePresetId) : null);

        // Reconcile active branch ancestry before computing nextFloor & per-branch vars rollback
        const ancestry = getBranchAncestryTurns({ store, campaign: camp, branch });
        const reconciledCommit = reconcileBranchVarsOnRevert({
          store,
          campaign: camp,
          branch,
          currentArcTurns: ancestry.currentArcTurns,
          priorArcTurns: ancestry.priorArcTurns,
          liveTelemetry: ancestry.liveTelemetry,
          mode: 'commit',
        });
        const liveTurns = ancestry.currentArcTurns;
        const allAncestry = ancestry.allAncestryTurns;
        const prevHead = liveTurns[liveTurns.length - 1];
        const prevAncestryHead = allAncestry[allAncestry.length - 1];
        const nextFloor = prevAncestryHead ? prevAncestryHead.floor + 1 : 1;

        // In chat_inline mode, if `game` was omitted, try immediate capture from THIS conversation's transcript_full.jsonl;
        // if `/continue` set `captureFromStepIndex`, stitch from the interrupted turn's anchor step_index!
        const convTurnCtx = !codex && effConvId ? store.getConversationTurnContext(effConvId) : null;
        const convHookMeta = !codex && effConvId ? store.getConversationHookState(effConvId) : undefined;
        const captureFromStepIndex =
          resolvedTool.captureFromStepIndex !== undefined
            ? resolvedTool.captureFromStepIndex
            : convTurnCtx &&
                convTurnCtx.campaignId === camp.id &&
                convTurnCtx.branchId === branch.id &&
                typeof convTurnCtx.captureFromStepIndex === 'number'
              ? convTurnCtx.captureFromStepIndex
              : convHookMeta?.pendingUserStepIndex;

        const captured =
          !rawGameArg || !String(args.userMessage || '').trim()
            ? extractLatestTurnFromTranscript(
                resolvedTool.transcriptPath ||
                  convTurnCtx?.transcriptPath ||
                  branch.transcriptPath ||
                  ancestry.liveTelemetry?.transcriptPath,
                effConvId,
                captureFromStepIndex !== undefined
                  ? { fromUserStepIndex: captureFromStepIndex }
                  : undefined,
              )
            : null;
        const rawGame = stripLegacyStoryWrappers(rawGameArg || captured?.streamedProse || '');
        const rawUserMsg = sanitizeHostUserMessage(
          String(args.userMessage || '').trim() || captured?.userMessage || '',
        );

        // Optional non-destructive amend (full-floor rewrite or partial mid-floor splice)
        const amendFloorArg = toFiniteNumber(args.amendFloor);
        const amendAnchorArg =
          typeof args.amendAfterAnchor === 'string' ? args.amendAfterAnchor.trim() : '';
        const wantsAmend =
          Boolean(args.amend) || amendFloorArg !== undefined || Boolean(amendAnchorArg);

        let amendTarget: StoryTurn | undefined;
        let amendMode: 'replace' | 'splice' | undefined;
        let amendPrefix: string | undefined;
        let amendJoiner: string | undefined;
        let amendAnchor: string | undefined;
        let amendInstruction: string | undefined;
        let revisionNumber: number | undefined;
        let effectiveGame = rawGame;
        let effectiveUserMsg = rawUserMsg;
        let commitFloor = nextFloor;
        let parentTurnId: string | undefined = prevAncestryHead?.id;

        if (wantsAmend) {
          if (amendFloorArg !== undefined) {
            amendTarget = liveTurns.find((t) => t.floor === Math.round(amendFloorArg));
          } else {
            // Default to latest theater turn on current branch (falling back to prevHead)
            for (let i = liveTurns.length - 1; i >= 0; i--) {
              if (liveTurns[i].mode === 'theater') {
                amendTarget = liveTurns[i];
                break;
              }
            }
            if (!amendTarget) amendTarget = prevHead;
          }

          if (!amendTarget) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    amendFloorArg !== undefined
                      ? `⚠️ 当前分支本段中未找到第 #${Math.round(amendFloorArg)} 楼，无法修订。请检查 amendFloor 或省略 amend 作为新楼层提交。`
                      : '⚠️ 当前分支尚无可修订的本段楼层，请省略 amend 作为新楼层提交。',
                },
              ],
            };
          }

          if (amendAnchorArg) {
            const spliced = spliceAmendedProse(amendTarget.game || '', amendAnchorArg, rawGame);
            if (!spliced.matched) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `⚠️ 未在原第 #${amendTarget.floor} 楼正文中找到锚点「${amendAnchorArg}」（原楼层未被修改）。请从原第 #${amendTarget.floor} 楼复制一段精确连续的 10~25 字原句重试 amendAfterAnchor，或省略 amendAfterAnchor 进行整楼修订。`,
                  },
                ],
              };
            }
            amendMode = 'splice';
            amendPrefix = spliced.prefix;
            amendJoiner = spliced.joiner;
            amendAnchor = spliced.matchedAnchorText || amendAnchorArg;
            effectiveGame = spliced.mergedProse;
          } else {
            amendMode = 'replace';
          }

          commitFloor = amendTarget.floor;
          parentTurnId = amendTarget.parentTurnId;
          revisionNumber = (amendTarget.revisionNumber || (amendTarget.previousRevisions?.length || 0) + 1) + 1;
          effectiveUserMsg = amendTarget.userMessage || rawUserMsg;
          if (rawUserMsg && rawUserMsg !== amendTarget.userMessage) {
            amendInstruction = rawUserMsg;
          }
        }

        // Resolve persisted panels + incremental `panelPatches` BEFORE post-commit processor
        // so inline turn-bar UI, Reader, branch vars.json, Revert rollback, and `/compact` rehydration
        // all share the exact merged snapshot (and deferred Stop backfill never double-applies patches).
        const hasExplicitPanelOps = panels.length > 0 || panelPatches.length > 0;
        let basePersistedVars = reconciledCommit.vars;
        let patchAncestryTurns = allAncestry;
        if (amendTarget) {
          const targetIdx = allAncestry.findIndex((t) => t.id === amendTarget.id);
          const preAmendTurn = targetIdx > 0 ? allAncestry[targetIdx - 1] : undefined;
          if (hasExplicitPanelOps) {
            // Re-apply new panels/patches cleanly against pre-amend baseline so appendToSections never duplicates
            const preBase = readPersistedPanelsFromVars(
              preAmendTurn?.varsSnapshot ?? branch.initialVars ?? {},
            );
            const targetBase = readPersistedPanelsFromVars(amendTarget.varsSnapshot);
            // If a patch updates a panel that was first created on amendTarget itself, keep that key reachable
            const mergedBaseMap = new Map(preBase.map((r) => [r.key, r]));
            for (const p of panelPatches) {
              if (!mergedBaseMap.has(p.key)) {
                const fromTarget = targetBase.find((r) => r.key === p.key);
                if (fromTarget) mergedBaseMap.set(p.key, fromTarget);
              }
            }
            basePersistedVars = {
              ...reconciledCommit.vars,
              [PERSISTED_PANELS_VAR_KEY]: [...mergedBaseMap.values()],
            };
            patchAncestryTurns = targetIdx >= 0 ? allAncestry.slice(0, targetIdx) : allAncestry;
          } else if (amendTarget.varsSnapshot) {
            basePersistedVars = amendTarget.varsSnapshot;
          }
        }

        const basePersisted = readPersistedPanelsFromVars(basePersistedVars);
        const resolvedPanels = resolveCommitPanelsAndPersistedState({
          basePersisted,
          ancestryTurns: patchAncestryTurns,
          submittedPanels: panels,
          panelPatches,
          commitFloor,
        });
        if (resolvedPanels.persistedChanged || (amendTarget && hasExplicitPanelOps)) {
          store.mergeCampaignVars(
            camp.id,
            { [PERSISTED_PANELS_VAR_KEY]: resolvedPanels.nextPersisted },
            branch.id,
          );
        }

        const baseDraft = {
          mode,
          userMessage: effectiveUserMsg,
          game: effectiveGame,
          options,
          comment,
          commentLabel:
            (typeof args.commentLabel === 'string' && args.commentLabel.trim()) ||
            preset?.commentLabel ||
            undefined,
          tags,
          panels: resolvedPanels.mergedPanels,
          status,
        };

        // Run post-commit rules/processors immediately when new prose is present;
        // if prose is deferred to Stop hook backfill, let Stop hook run it once to avoid double side-effects.
        const processed = rawGame
          ? await runPostCommitProcessor({
              store,
              campaign: camp,
              branchId: branch.id,
              card,
              preset,
              draft: baseDraft,
            })
          : { draft: baseDraft, vars: store.getCampaignVars(camp.id, branch.id) };

        const turn = store.appendTurn(
          camp.id,
          {
            mode: processed.draft.mode,
            userMessage: processed.draft.userMessage,
            game: processed.draft.game,
            options: processed.draft.options,
            comment: processed.draft.comment,
            ...(processed.draft.commentLabel ? { commentLabel: processed.draft.commentLabel } : {}),
            ...(processed.draft.status ? { status: processed.draft.status } : {}),
            ...(Object.keys(processed.draft.tags).length > 0 ? { tags: processed.draft.tags } : {}),
            ...(processed.draft.panels.length > 0 ? { panels: processed.draft.panels } : {}),
            branchId: branch.id,
            ...(parentTurnId ? { parentTurnId } : {}),
            ...(branch.conversationId ? { conversationId: branch.conversationId } : {}),
            ...(codex ? { codex: codex.source } : {}),
            varsSnapshot: { ...processed.vars },
            ...(amendTarget
              ? {
                  amendsTurnId: amendTarget.id,
                  amendMode,
                  ...(amendAnchor ? { amendAnchor } : {}),
                  ...(amendPrefix !== undefined ? { amendPrefix } : {}),
                  ...(amendJoiner !== undefined ? { amendJoiner } : {}),
                  ...(amendInstruction ? { amendInstruction } : {}),
                  revisionNumber,
                  ...(amendTarget.starred ? { starred: true } : {}),
                  ...(amendTarget.starNote ? { starNote: amendTarget.starNote } : {}),
                }
              : {}),
          },
          commitFloor,
          branch.arcNumber,
        );

        store.saveBranch(camp.id, {
          ...reconciledCommit.branch,
          ...(codex && branch.codexTimeline ? {codexTimeline:[...branch.codexTimeline, turn.id]} : {}),
          lastSyncedHeadTurnId: turn.id,
          lastVarsWriteUserTurns: undefined,
          lastVarsWriteAt: undefined,
        });
        if (!codex) {
          store.saveCampaign({
            ...camp,
            activeBranchId: branch.id,
            lastSyncedHeadTurnId: turn.id,
            pinnedTimelineId: undefined,
          });
        }
        if (effConvId) {
          if (!codex) {
            recordPendingCommit(effConvId, turn.id);
            store.markConversationTurnFinished(effConvId);
          }
          store.upsertCampaignSession(camp.id, {
            conversationId: effConvId,
            arcNumber: branch.arcNumber,
            transcriptPath:
              resolvedTool.transcriptPath ||
              branch.transcriptPath ||
              ancestry.liveTelemetry?.transcriptPath,
            lastFloor: turn.floor,
            lastActiveAt: new Date().toISOString(),
            ...(turn.status?.summary ? { lastSummary: turn.status.summary } : {}),
          });
        }
        invalidateDataWarningsCache();

        if (codex) {
          // Codex feeds structuredContent back into the model. Do not echo the
          // story, variable snapshot or presentation data after every commit.
          bumpStateMutationNonce();
          return {
            content: [{ type: 'text', text: `第 #${turn.floor} 楼已${amendTarget ? '修订' : '归档'} [id:${turn.id}]。本轮结束。` }],
          };
        }

        const badge = [
          turn.status?.location,
          turn.status?.mood,
          ...Object.entries(turn.tags || {})
            .slice(0, 2)
            .map(([k, v]) => `${k}:${v}`),
        ]
          .filter(Boolean)
          .join(' · ');

        const liveTel = ancestry.liveTelemetry;
        const archive = store.getArchive(camp.id, branch.id);
        const handoffTail = store.getHandoffTail(camp.id, branch.id);
        const staticChars =
          (card?.description.length || 0) +
          (card?.personality.length || 0) +
          (card?.scenario.length || 0) +
          archive.length +
          4000;
        const estimatedArcTokens =
          liveTel && liveTel.realContextTokens > 0
            ? liveTel.realContextTokens
            : estimateArcContextTokens(staticChars, [...liveTurns, turn], handoffTail);

        const displayBranchLabel = formatBranchLabel(
          branch.label,
          branch.arcNumber,
          (camp.arcNumber || 1) > 1 || branch.arcNumber > 1,
        );
        const branchTag = branch.kind === 'fork' ? ` · ${displayBranchLabel}` : '';
        const actionVerb = amendTarget
          ? amendMode === 'splice'
            ? `已局部修订 v${revisionNumber}`
            : `已修订 v${revisionNumber}`
          : '已归档';
        const commitText = `✦ 第 #${turn.floor} 楼${actionVerb}（第 ${turn.arc} 段${branchTag}${badge ? ` · ${badge}` : ''}；请仅输出单个 \`✦\` 结束本轮，不要再输出任何正文、总结或道歉） [id:${turn.id}]`;

        bumpStateMutationNonce();
        return {
          content: [{ type: 'text', text: commitText }],
          structuredContent: {
            turnBar: {
              turn,
              campaignId: camp.id,
              campaignName: camp.name,
              arcNumber: branch.arcNumber,
              branchId: branch.id,
              branchLabel: displayBranchLabel,
              ...(amendMode ? { amendMode } : {}),
              ...(revisionNumber ? { revisionNumber } : {}),
              outputMode,
              estimatedArcTokens,
              warnTokenK: camp.warnTokenK || 110,
              cacheHitRatePct: liveTel?.cacheHitRatePct ?? null,
              totalUserTurns: liveTel?.totalUserTurns ?? liveTurns.length + 1,
              showCommentByDefault: cfg.showCommentByDefault,
              showStatusBadge: cfg.showStatusBadge,
              commentLabel: turn.commentLabel || preset?.commentLabel || '💬 导演备注',
              resolvedCss: resolveEffectiveCustomCss({
                config: cfg,
                preset,
                card,
                target: 'turnBar',
              }),
            },
            lastCommittedFloor: turn.floor,
          },
        };
      }

      case 'rp_recall_floors': {
        const { campaign: camp, branch } = codex ?? (editorHost
          ? resolveCampaignOrThrowForApp(args) : resolveBranchForModelTool(args, routingTicket));
        if (!branch || (editorHost && args.branchId && branch.id !== args.branchId)) throw new Error('未找到指定分支。');
        if (editorHost && !args.branchId && store.listBranches(camp.id).length > 1) throw new Error('该剧目存在多条分支，请指定 branchId。');
        const { allAncestryTurns } = getBranchAncestryTurns({ store, campaign: camp, branch });

        const parsedFloors = parseFloorsArg(args.floors);
        const fromFloor = toFiniteNumber(args.fromFloor ?? args.startFloor);
        const toFloor = toFiniteNumber(args.toFloor ?? args.endFloor);
        const arc = toFiniteNumber(args.arc);
        const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
        const starredOnly = args.starredOnly === true ? true : undefined;
        const mode: RpMode | undefined =
          args.mode === 'theater' || args.mode === 'chat' ? args.mode : undefined;
        const rawWindow = toFiniteNumber(args.contextWindow);
        const contextWindow =
          rawWindow !== undefined ? Math.max(0, Math.min(5, Math.floor(rawWindow))) : undefined;
        const rawLimit = toFiniteNumber(args.limit);
        const limit =
          rawLimit !== undefined ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : undefined;
        const rawOffset = toFiniteNumber(args.offset);
        const offset =
          rawOffset !== undefined ? Math.max(0, Math.floor(rawOffset)) : 0;
        const summaryOnly = args.summaryOnly === true;
        const rawMaxChars = toFiniteNumber(args.maxChars);
        // Hard-cap output to <= MAX_SAFE_MCP_RECALL_CHARS (3400) so Antigravity never truncates
        // the MCP response into an unreadable file:// path for `rp-director` (`tools: []`).
        const maxChars =
          rawMaxChars !== undefined
            ? Math.max(240, Math.min(MAX_SAFE_MCP_RECALL_CHARS, Math.floor(rawMaxChars)))
            : MAX_SAFE_MCP_RECALL_CHARS;

        // Synthesize transcript `/ooc` exchanges when searching OOC (`mode === 'chat'`) or keyword queries
        let recallPool = allAncestryTurns;
        if (mode === 'chat' || (!mode && query)) {
          const hookState = store.getHookState();
          const convState = branch.conversationId
            ? hookState.conversations[branch.conversationId]
            : undefined;
          const oocExcerpts = branch.conversationId?.startsWith('codex:')
            ? await codexDiscussions(store,branch.conversationId)
            : extractOocExcerptsFromTranscript(
            branch.transcriptPath || convState?.transcriptPath,
            branch.conversationId,
            40,
          );
          if (oocExcerpts.length > 0) {
            const existingChatUsers = new Set(
              allAncestryTurns
                .filter((t) => t.mode === 'chat')
                .map((t) => (t.userMessage || '').trim()),
            );
            const syntheticOoc: StoryTurn[] = oocExcerpts
              .filter((ex) => !existingChatUsers.has(ex.userMessage.trim()))
              .map((ex) => ({
                id: `ooc_transcript_${ex.index}`,
                floor: ex.index,
                arc: branch.arcNumber,
                timestamp: branch.updatedAt || new Date().toISOString(),
                mode: 'chat',
                userMessage: ex.userMessage,
                game: ex.assistantReply,
                options: [],
                comment: '来自本对话 /ooc 讨论记录',
              }));
            if (syntheticOoc.length > 0) {
              recallPool = [...allAncestryTurns, ...syntheticOoc];
            }
          }
        }

        const opts: RecallOptions = {
          ...(parsedFloors.length > 0 ? { floors: parsedFloors } : {}),
          ...(fromFloor !== undefined ? { fromFloor: Math.floor(fromFloor) } : {}),
          ...(toFloor !== undefined ? { toFloor: Math.floor(toFloor) } : {}),
          ...(arc !== undefined ? { arc: Math.floor(arc) } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(starredOnly ? { starredOnly: true } : {}),
          ...(mode ? { mode } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(limit !== undefined ? { limit } : {}),
          offset,
          summaryOnly,
          maxChars,
        };

        const res = recallFloorsHybrid(recallPool, opts);
        return {
          content: [
            {
              type: 'text',
              text: res.formattedText || '未检索到匹配的楼层或 OOC 记录。',
            },
          ],
        };
      }

      case 'rp_search_lore': {
        const { campaign: camp } = codex ?? (editorHost
          ? resolveCampaignOrThrowForApp(args)
          : resolveBranchForModelTool(args, routingTicket));
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const wbs = camp.activeWorldbookIds
          .map((id) => store.getWorldbook(id))
          .filter((w): w is NonNullable<typeof w> => w !== null);
        const all = collectAllLoreEntries(card, wbs);
        const q = String(args.query || '').trim().toLowerCase();
        const limit = Math.max(1, Math.min(15, Number(args.limit) || 8));

        const hits = all
          .filter((item) => {
            const hay = `${item.entry.comment}\n${item.entry.keys.join(' ')}\n${item.entry.content}`.toLowerCase();
            return hay.includes(q);
          })
          .slice(0, limit);

        if (hits.length === 0) {
          return { content: [{ type: 'text', text: `未找到包含「${args.query}」的世界书词条。` }] };
        }
        let text = hits
          .map(
            (h) =>
              `### ${h.entry.comment} (keys: ${h.entry.keys.join(', ') || '常驻'})\n${h.entry.content}`,
          )
          .join('\n\n---\n\n');
        if (text.length > MAX_SAFE_MCP_RECALL_CHARS) {
          text = text.slice(0, MAX_SAFE_MCP_RECALL_CHARS - 36) + '\n…[结果较长，请缩小关键词范围重试]';
        }
        return { content: [{ type: 'text', text }] };
      }

      case 'rp_ext_call': {
        const { campaign: camp, branch } = codex ?? resolveBranchForModelTool(args, routingTicket, {
          forbidUnboundTicketOverride: true,
        });
        const cfg = store.getConfig();
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const preset = camp.presetId
          ? store.getPreset(camp.presetId)
          : cfg.activePresetId
            ? store.getPreset(cfg.activePresetId)
            : null;
        const extId = typeof args.extension === 'string' ? args.extension.trim() : '';
        const actionName = typeof args.action === 'string' ? args.action.trim() : '';
        const actionArgs =
          args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : {};
        const res = await invokeExtensionAction({
          store,
          campaign: camp,
          branchId: branch.id,
          card,
          preset,
          extensionId: extId,
          actionName,
          args: actionArgs,
        });
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          const tel = readTranscriptTelemetry(branch.transcriptPath, branch.conversationId);
          if (tel && tel.totalUserTurns > 0) {
            store.saveBranch(camp.id, {
              ...branch,
              lastVarsWriteUserTurns: tel.totalUserTurns,
              lastVarsWriteAt: new Date().toISOString(),
            });
          }
        }
        return {
          ...(res.isError ? { isError: true } : {}),
          content: [{ type: 'text', text: res.text }],
          ...(res.data !== undefined ? { structuredContent: { extension: extId, action: actionName, result: res.data } } : {}),
        };
      }

      case 'rp_list_sessions': {
        if (codex) {
          const { listCodexSessions } = await import('../shared/codex-timeline.js');
          return {content:[{type:'text',text:listCodexSessions(store,codex.source.threadId,args.allCampaigns===true)}]};
        }
        const cfg = store.getConfig();
        const hookState = store.getHookState();
        const cardsById = new Map(store.listCards().map((c) => [c.id, c.name]));
        const allCamps = store.listCampaigns();
        const requestedId =
          (typeof args.campaignId === 'string' ? args.campaignId.trim() : '') ||
          routingTicket?.campaignId ||
          '';
        const targetCamps =
          args.allCampaigns === true || (editorHost && !requestedId)
            ? allCamps
            : requestedId
              ? allCamps.filter((c) => c.id === requestedId)
              : cfg.activeCampaignId
                ? allCamps.filter((c) => c.id === cfg.activeCampaignId)
                : allCamps.slice(0, 1);

        const entries = targetCamps.map((c) => {
          const branches = buildBranchTreeSummaries({
            store,
            campaign: c,
            hookState,
            activeBranchId: c.activeBranchId,
            getPendingIds: getPendingCommitIds,
          });
          return {
            campaign: c,
            cardName: cardsById.get(c.cardId) || c.cardId || '未知角色卡',
            branches,
          };
        });

        const turnCtx = editorHost ? null : store.getActiveTurnContext();
        const activeCamp = editorHost ? null : targetCamps[0];
        const currentConversationId =
          routingTicket?.conversationId ||
          (typeof args.conversationId === 'string' && args.conversationId.trim()) ||
          turnCtx?.conversationId ||
          (activeCamp ? store.getActiveBranch(activeCamp.id)?.conversationId : undefined);
        const markdown = formatBranchTreeJumpMarkdown({
          entries,
          currentConversationId,
        });
        return {
          content: [{ type: 'text', text: markdown }],
          structuredContent: {
            branchesByCampaign: entries.map((e) => ({
              campaignId: e.campaign.id,
              campaignName: e.campaign.name,
              cardName: e.cardName,
              arcNumber: e.campaign.arcNumber,
              branches: e.branches,
            })),
          },
        };
      }

      case 'rp_inspect_campaign_index': {
        const requestedId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
        const targetId = requestedId || getActiveCampaignOrThrow().id;
        const radar = buildCampaignRadarIndex(store, targetId);
        return {
          content: [{ type: 'text', text: radar.formattedMarkdown }],
          structuredContent: { ...radar },
        };
      }

      case 'rp_read_reference': {
        const refsDir = path.join(store.dataDir, 'references');
        const relPath = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        const action =
          args.action === 'list' || args.action === 'read'
            ? args.action
            : relPath
              ? 'read'
              : 'list';

        if (action === 'list') {
          const files = listReferenceFiles(refsDir);
          const text =
            files.length === 0
              ? 'data/references/ 目录下暂无可读参考文件（支持 .txt / .md / .json）。'
              : [
                  `# Reference Files (${files.length})`,
                  '',
                  ...files.map((f) => `- \`${f.relPath}\` (${f.sizeBytes} bytes)`),
                ].join('\n');
          return {
            content: [{ type: 'text', text }],
            structuredContent: { action: 'list', files },
          };
        }

        if (!relPath) {
          throw new Error('读取参考文件时 relPath 不能为空（列出目录请传 action: "list"）');
        }
        const rawMode = typeof args.mode === 'string' ? args.mode : undefined;
        const mode: ReferenceReadMode | undefined =
          rawMode === 'outline' ||
          rawMode === 'chapter' ||
          rawMode === 'excerpt' ||
          rawMode === 'search'
            ? rawMode
            : undefined;
        const chapterIndex = toFiniteNumber(args.chapterIndex);
        const startChar = toFiniteNumber(args.startChar);
        const maxChars = toFiniteNumber(args.maxChars);
        const query = typeof args.query === 'string' ? args.query : undefined;

        const result = readReferenceFile(refsDir, relPath, {
          ...(mode ? { mode } : {}),
          ...(chapterIndex !== undefined ? { chapterIndex: Math.floor(chapterIndex) } : {}),
          ...(startChar !== undefined ? { startChar: Math.floor(startChar) } : {}),
          ...(maxChars !== undefined ? { maxChars: Math.floor(maxChars) } : {}),
          ...(query !== undefined ? { query } : {}),
        });

        return {
          content: [{ type: 'text', text: result.previewText }],
          structuredContent: { ...result },
        };
      }

      case 'rp_validate_data': {
        const issues = validateDataDirectory(store.dataDir);
        cachedDataWarnings = { at: Date.now(), value: issues };
        const errorCount = issues.filter((i) => i.severity === 'error').length;
        const warnCount = issues.filter((i) => i.severity === 'warn').length;
        const text =
          issues.length === 0
            ? '✅ 数据完整性校验通过：data/ 目录下所有 JSON / JSONL 文件均未发现结构问题。'
            : [
                `⚠️ 数据完整性校验发现 ${issues.length} 项问题（${errorCount} error, ${warnCount} warn）：`,
                '',
                ...issues.map((i) => `- [${i.severity.toUpperCase()}] \`${i.file}\`: ${i.message}`),
              ].join('\n');
        return {
          content: [{ type: 'text', text }],
          structuredContent: { issues },
        };
      }

      // ---- App-only handlers ----
      case 'rp_app_get_state': {
        const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
        const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : undefined;
        const explicitNone = reqCampId === '__none__';
        const standby = Boolean(args.standby) || explicitNone;
        const forceRefresh = Boolean(args.forceRefresh);
        const sinceVersion = typeof args.sinceVersion === 'string' ? args.sinceVersion.trim() : '';
        if (!codexUi && !forceRefresh && sinceVersion) {
          let effectiveVerCampId = explicitNone ? '' : reqCampId;
          let effectiveVerBranchId = explicitNone ? undefined : reqBranchId;
          if (!effectiveVerCampId && standby && !explicitNone) {
            const fg = resolveStandbyForegroundCampaign(store.getActiveTurnContext(), Date.now());
            effectiveVerCampId = fg.campaign?.id || '';
            effectiveVerBranchId = fg.branchId;
          }
          const curVer = computeQuickStateVersion(
            effectiveVerCampId,
            effectiveVerBranchId,
            Boolean(standby && !effectiveVerCampId),
          );
          if (curVer === sinceVersion) {
            return {
              content: [{ type: 'text', text: 'unchanged' }],
              structuredContent: { unchanged: true, stateVersion: curVer },
            };
          }
        }
        const state = buildState({
          forceCatalogRefresh: forceRefresh,
          campaignId: reqCampId || undefined,
          branchId: reqBranchId || undefined,
          omitCardListAvatars: args.omitCardListAvatars !== false,
          standby,
        });
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: state,
        };
      }

      case 'rp_app_get_avatars': {
        const requestedIds = Array.isArray(args.cardIds)
          ? new Set(args.cardIds.map((x) => String(x || '').trim()).filter(Boolean))
          : null;
        const avatars: Record<string, string | null> = {};
        for (const c of store.listCards()) {
          if (requestedIds && !requestedIds.has(c.id)) continue;
          avatars[c.id] = getCachedCardAvatarDataUrl(c);
        }
        return {
          content: [{ type: 'text', text: `avatars:${Object.keys(avatars).length}` }],
          structuredContent: { avatars },
        };
      }

      case 'rp_app_focus_from_turn': {
        const turnId = typeof args.turnId === 'string' ? args.turnId.trim() : '';
        const reason = typeof args.reason === 'string' ? args.reason.trim() : 'mount';
        if (!turnId) {
          return { content: [{ type: 'text', text: 'ignored' }] };
        }
        const nowMs = Date.now();
        const ttlMs = effectiveLeaseTtlMs();
        if (reason === 'blur') {
          const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
          const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';
          foregroundLeaseTracker.blurTurn({
            turnId,
            campaignId: reqCampId || undefined,
            branchId: reqBranchId || undefined,
            nowMs,
            ttlMs,
          });
          return { content: [{ type: 'text', text: 'blurred' }] };
        }
        const isAnchor = turnId.startsWith('__anchor__:');
        const reqConvId =
          typeof args.conversationId === 'string' ? args.conversationId.trim() : undefined;
        // Zero-disk-I/O fast path for 2.0s foreground presence lease refresh (does NOT bump atMs/stateVersion!).
        // If this turnId is not yet in the lease map (e.g. right after an MCP server restart), it falls through
        // to resolveBranchFromTurnBeacon and automatically re-registers the active RP conversation!
        if (reason === 'heartbeat') {
          const hb = foregroundLeaseTracker.refreshHeartbeat({
            turnId,
            floor: toFiniteNumber(args.floor),
            nowMs,
            ttlMs,
          });
          if (hb.hit) {
            if (isAnchor) {
              const anchorStatus = buildAnchorLiveStatus(
                reqConvId || hb.entry?.conversationId,
                hb.entry?.campaignId,
                hb.entry?.branchId,
                hb.entry?.bindable !== false,
              );
              if (
                anchorStatus.bound &&
                anchorStatus.campaignId &&
                hb.entry &&
                (hb.entry.campaignId !== anchorStatus.campaignId ||
                  hb.entry.branchId !== (anchorStatus.branchId || ''))
              ) {
                hb.entry.campaignId = anchorStatus.campaignId;
                hb.entry.branchId = anchorStatus.branchId || '';
                hb.entry.label = anchorStatus.branchLabel;
              }
              return {
                content: [{ type: 'text', text: 'lease_ok' }],
                structuredContent: {
                  highestFloor: hb.highestFloor,
                  anchorStatus,
                },
              };
            }
            return {
              content: [{ type: 'text', text: 'lease_ok' }],
              structuredContent: { highestFloor: hb.highestFloor },
            };
          }
        }
        const resolved = resolveBranchFromTurnBeacon({
          store,
          turnId,
          floor: toFiniteNumber(args.floor),
          arc: toFiniteNumber(args.arc),
          campaignId: typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined,
          branchId: typeof args.branchId === 'string' ? args.branchId.trim() : undefined,
          conversationId: reqConvId,
        });
        if (!resolved) {
          if (isAnchor && reqConvId) {
            const bindable = args.bindable !== false;
            foregroundLeaseTracker.upsertBeacon({
              turnId,
              campaignId: '',
              branchId: '',
              floor: 0,
              conversationId: reqConvId,
              isAnchor: true,
              bindable,
              nowMs,
              ttlMs,
            });
            return {
              content: [{ type: 'text', text: 'focused:unbound_anchor' }],
              structuredContent: {
                highestFloor: 0,
                anchorStatus: { bound: false, bindable },
              },
            };
          }
          return { content: [{ type: 'text', text: 'unresolved' }] };
        }
        const floor = resolved.floor || toFiniteNumber(args.floor) || 0;
        const { highestFloor } = foregroundLeaseTracker.upsertBeacon({
          turnId,
          campaignId: resolved.campaign.id,
          branchId: resolved.branch.id,
          label: resolved.branch.label,
          floor,
          conversationId: reqConvId || resolved.branch.conversationId,
          isAnchor,
          bindable: isAnchor
            ? store.getHookState().conversations?.[reqConvId || resolved.branch.conversationId || '']
                ?.sessionInjected === false
            : false,
          nowMs,
          ttlMs,
        });
        const liveCfg = store.getConfig();
        const resolvedCard = resolved.campaign.cardId
          ? store.getCard(resolved.campaign.cardId)
          : null;
        const resolvedPreset =
          (resolved.campaign.presetId ? store.getPreset(resolved.campaign.presetId) : null) ||
          (liveCfg.activePresetId ? store.getPreset(liveCfg.activePresetId) : null);
        return {
          content: [{ type: 'text', text: `focused:${resolved.branch.id}` }],
          structuredContent: {
            campaignId: resolved.campaign.id,
            branchId: resolved.branch.id,
            floor,
            highestFloor,
            ...(isAnchor
              ? {
                  anchorStatus: buildAnchorLiveStatus(
                    reqConvId || resolved.branch.conversationId,
                    resolved.campaign.id,
                    resolved.branch.id,
                  ),
                }
              : {}),
            resolvedCss: resolveEffectiveCustomCss({
              config: liveCfg,
              preset: resolvedPreset,
              card: resolvedCard,
              target: 'turnBar',
            }),
          },
        };
      }

      case 'rp_app_update_campaign': {
        const action = String(args.action || 'update');
        let modeSwitchToast: string | undefined;
        if (action === 'sync_host_themes') {
          const op = String(args.op || 'install');
          if (op === 'uninstall') {
            uninstallHostThemePlugin();
          } else {
            installOrSyncHostThemePlugin({ bundleVersion: AGY_TAVERN_VERSION });
            if (args.followHost === true) {
              store.saveConfig({ themePreset: 'auto' });
            }
          }
        } else if (action === 'update_ui_config') {
          const widthPx = toFiniteNumber(args.readerWidthPx);
          store.saveConfig({
            ...(typeof args.fontSizePx === 'number' && Number.isFinite(args.fontSizePx)
              ? { fontSizePx: args.fontSizePx }
              : {}),
            ...(typeof args.lineHeight === 'number' && Number.isFinite(args.lineHeight)
              ? { lineHeight: args.lineHeight }
              : {}),
            ...(widthPx !== undefined
              ? { readerWidthPx: Math.max(560, Math.min(1100, Math.round(widthPx))) }
              : {}),
            ...(typeof args.showCommentByDefault === 'boolean'
              ? { showCommentByDefault: args.showCommentByDefault }
              : {}),
            ...(typeof args.showStatusBadge === 'boolean'
              ? { showStatusBadge: args.showStatusBadge }
              : {}),
            ...(args.outputMode === 'chat_inline' || args.outputMode === 'side_panel'
              ? { outputMode: args.outputMode }
              : {}),
            ...(typeof args.showLoreTriggerNotice === 'boolean'
              ? { showLoreTriggerNotice: args.showLoreTriggerNotice }
              : {}),
            ...(args.branchSortOrder === 'recent' ||
            args.branchSortOrder === 'tree' ||
            args.branchSortOrder === 'floors'
              ? { branchSortOrder: args.branchSortOrder }
              : {}),
            ...(args.cardSortOrder === 'recent' ||
            args.cardSortOrder === 'name' ||
            args.cardSortOrder === 'imported'
              ? { cardSortOrder: args.cardSortOrder }
              : {}),
            ...('themePreset' in args
              ? { themePreset: normalizeThemePreset(args.themePreset) }
              : {}),
            ...('customCss' in args
              ? { customCss: normalizeCustomCssBundleInput(args.customCss) }
              : {}),
            ...(typeof args.customCssSafeMode === 'boolean'
              ? { customCssSafeMode: args.customCssSafeMode }
              : {}),
            ...(typeof args.allowPresetCss === 'boolean'
              ? { allowPresetCss: args.allowPresetCss }
              : {}),
            ...(typeof args.allowCardCss === 'boolean'
              ? { allowCardCss: args.allowCardCss }
              : {}),
            ...('allowedImageDomains' in args && Array.isArray(args.allowedImageDomains)
              ? {
                  allowedImageDomains: Array.from(
                    new Set(
                      args.allowedImageDomains
                        .map((x) => normalizeOriginPattern(String(x || '')))
                        .filter((x): x is string => Boolean(x)),
                    ),
                  ),
                }
              : {}),
            ...(typeof args.autoCheckUpdates === 'boolean'
              ? { autoCheckUpdates: args.autoCheckUpdates }
              : {}),
          });
        } else if (action === 'switch' && typeof args.campaignId === 'string') {
          const target = store.getCampaign(args.campaignId);
          if (!target) throw new Error(`Campaign not found: ${args.campaignId}`);
          const initialMode: RpMode | undefined =
            args.initialMode === 'chat' || args.initialMode === 'theater'
              ? args.initialMode
              : undefined;
          if (!codexUi) {
            store.saveConfig({ activeCampaignId: target.id });
          }
          const bindRes =
            args.bindToForeground === true
              ? trySilentBindForegroundConversation(
                  target.id,
                  {
                    initialMode,
                    cleanupEphemeralPrev: true,
                  },
                  codexUi,
                )
              : { silentBound: false, reason: undefined };
          invalidateDataWarningsCache();
          const state = buildState({
            campaignId: target.id,
            ...(bindRes.branch?.id ? { branchId: bindRes.branch.id } : {}),
          });
          let bindToast: string | undefined;
          if (bindRes.silentBound) {
            bindToast =
              initialMode === 'chat'
                ? `✦ 已绑定「${target.name}」并进入 OOC 筹备模式，直接在左侧开聊即可（首轮自动注卡）！`
                : `✦ 已将当前对话静音绑定至「${target.name}」，直接在左侧发消息即可开始！`;
          } else if (args.bindToForeground === true) {
            bindToast =
              bindRes.reason === 'campaign_already_bound'
                ? `⚠️「${target.name}」已绑定到原有对话，不允许在新对话中重新启动；当前已切换为只读浏览，请切回原对话继续游玩。`
                : codexUi
                  ? '⚠️ 当前 Codex 线程不可重新绑定（已开始发言、正在生成或处于全局侧栏）；当前已切换为只读浏览，要续接请新建空白线程发 /rp。'
                  : '⚠️ 当前对话不可绑定（请先在全新空白对话发送 /rp 挂载锚点）；当前已切换为只读浏览。';
          }
          return {
            content: [{ type: 'text', text: `switched:${target.id}` }],
            structuredContent: {
              ...state,
              silentBound: bindRes.silentBound,
              ...(bindRes.silentBound ? { focusTab: 'reader' } : {}),
              ...(bindToast ? { toast: bindToast } : {}),
            },
          };
        } else if (action === 'create') {
          const fg = getBindableForegroundConversation(Date.now(), codexUi);
          if (!fg) {
            throw new Error(
              codexUi
                ? '当前 Codex 线程不可绑定（已开始发言、正在生成或处于全局侧栏）：请在空白线程中发送 /rp 后再选卡开新局。'
                : '当前没有可绑定的全新对话：请先在左侧新建空白对话（Agent 选 rp-director）并发送 /rp 挂载 #0 锚点，再选卡开新局。',
            );
          }
          const cardId = String(args.cardId || '');
          const card = store.getCard(cardId);
          if (!card) throw new Error('请先选择有效的角色卡');
          const prevCamp = store.getConfig().activeCampaignId
            ? store.getCampaign(store.getConfig().activeCampaignId)
            : null;
          const initialMode: RpMode =
            args.initialMode === 'chat' ? 'chat' : 'theater';
          let created = store.createCampaign({
            name: String(args.name || card.name),
            cardId: card.id,
            presetId:
              typeof args.presetId === 'string'
                ? args.presetId
                : prevCamp?.presetId || undefined,
            userName:
              typeof args.userName === 'string'
                ? args.userName
                : prevCamp?.userName || 'User',
            userPersona:
              typeof args.userPersona === 'string'
                ? args.userPersona
                : prevCamp?.userPersona || '',
            activeWorldbookIds: Array.isArray(args.activeWorldbookIds)
              ? args.activeWorldbookIds.map(String)
              : [],
            ...(Array.isArray(args.activeExtensionIds)
              ? { activeExtensionIds: args.activeExtensionIds.map(String) }
              : {}),
            ...(codexUi ? { skipActivate: true } : {}),
          });
          if (prevCamp || initialMode === 'chat') {
            created = store.saveCampaign({
              ...created,
              mode: initialMode,
              ...(prevCamp ? { keepTailTurns: prevCamp.keepTailTurns, warnTokenK: prevCamp.warnTokenK } : {}),
              ...(prevCamp?.personaId ? { personaId: prevCamp.personaId } : {}),
            });
          }
          const bindRes = trySilentBindForegroundConversation(
            created.id,
            {
              initialMode,
              cleanupEphemeralPrev: true,
            },
            codexUi,
          );
          if (!bindRes.silentBound) {
            store.deleteCampaign(created.id);
            throw new Error(
              codexUi
                ? '当前 Codex 线程已不可绑定（可能已开始发言或正在生成）：请新建空白线程并发送 /rp 后再开新局。'
                : '当前对话已不可绑定（可能已开始发言或不是空白对话）：请新建空白对话并发送 /rp 后再开新局。',
            );
          }
          invalidateDataWarningsCache();
          const state = buildState({
            campaignId: created.id,
            ...(bindRes.branch?.id ? { branchId: bindRes.branch.id } : {}),
          });
          return {
            content: [{ type: 'text', text: `created:${created.id}` }],
            structuredContent: {
              ...state,
              silentBound: true,
              focusTab: 'reader',
              toast:
                initialMode === 'chat'
                  ? `✦ 已新开「${created.name}」并静音绑定为 OOC 筹备模式，直接在左侧开聊设定即可（首轮自动注卡）！`
                  : `✦ 已新开「${created.name}」并静音绑定当前对话，直接在左侧发第一句行动即可开演！`,
            },
          };
        } else if (action === 'new_run') {
          const fg = getBindableForegroundConversation(Date.now(), codexUi);
          if (!fg) {
            throw new Error(
              codexUi
                ? '当前 Codex 线程不可绑定（已开始发言、正在生成或处于全局侧栏）：请新建空白线程并发送 /rp 后再开新局。'
                : '当前没有可绑定的全新对话：请先在左侧新建空白对话（Agent 选 rp-director）并发送 /rp 挂载 #0 锚点，再开新局。',
            );
          }
          const { campaign: prev } = resolveCampaignOrThrowForApp(args);
          const card = store.getCard(prev.cardId);
          const baseName = card?.name || prev.name.replace(/\s+#\d+$/, '');
          const sameCardCount = store.listCampaigns().filter((c) => c.cardId === prev.cardId).length;
          const initialMode: RpMode = args.initialMode === 'chat' ? 'chat' : 'theater';
          const created = store.createCampaign({
            name: `${baseName} #${sameCardCount + 1}`,
            cardId: prev.cardId,
            presetId: prev.presetId,
            userName: prev.userName,
            userPersona: prev.userPersona,
            activeWorldbookIds: [...prev.activeWorldbookIds],
            activeExtensionIds: [...(prev.activeExtensionIds || [])],
            ...(codexUi ? { skipActivate: true } : {}),
          });
          store.saveCampaign({
            ...created,
            mode: initialMode,
            greetingIndex: prev.greetingIndex,
            keepTailTurns: prev.keepTailTurns,
            warnTokenK: prev.warnTokenK,
            authorsNote: prev.authorsNote,
            ...(prev.personaId ? { personaId: prev.personaId } : {}),
            ...(prev.loreScanDepth !== undefined ? { loreScanDepth: prev.loreScanDepth } : {}),
            ...(prev.loreMaxRecursion !== undefined
              ? { loreMaxRecursion: prev.loreMaxRecursion }
              : {}),
            ...(prev.injectTasteAnchors !== undefined
              ? { injectTasteAnchors: prev.injectTasteAnchors }
              : {}),
          });
          const bindRes = trySilentBindForegroundConversation(
            created.id,
            {
              initialMode,
              cleanupEphemeralPrev: true,
            },
            codexUi,
          );
          if (!bindRes.silentBound) {
            store.deleteCampaign(created.id);
            throw new Error(
              codexUi
                ? '当前 Codex 线程已不可绑定（可能已开始发言或正在生成）：请新建空白线程并发送 /rp 后再开新局。'
                : '当前对话已不可绑定（可能已开始发言或不是空白对话）：请新建空白对话并发送 /rp 后再开新局。',
            );
          }
          invalidateDataWarningsCache();
          const state = buildState({
            campaignId: created.id,
            ...(bindRes.branch?.id ? { branchId: bindRes.branch.id } : {}),
          });
          return {
            content: [{ type: 'text', text: `created:${created.id}` }],
            structuredContent: {
              ...state,
              silentBound: true,
              focusTab: 'reader',
              toast: `✦ 已新开「${created.name}」并静音绑定当前对话，直接在左侧发消息即可开始！`,
            },
          };
        } else if (action === 'delete_campaign') {
          const targetId = String(args.campaignId || '').trim();
          if (!targetId) throw new Error('campaignId 不能为空');
          const codexOwners = store
            .listBranches(targetId)
            .map((b) => b.conversationId)
            .filter((cid): cid is string => Boolean(cid?.startsWith('codex:')))
            .map((cid) => cid.slice(6));
          for (const tid of codexOwners) {
            const ownerSession = readSession(store, tid);
            if (ownerSession?.campaignId === targetId && ownerSession.active) {
              throw new Error('该剧目关联的 Codex 线程正在生成，请稍后再删除。');
            }
          }
          store.deleteCampaign(targetId);
          for (const tid of codexOwners) {
            const ownerSession = readSession(store, tid);
            if (ownerSession?.campaignId === targetId) deleteSession(store, tid);
          }
          foregroundLeaseTracker.clearCampaignLeases(targetId);
        } else if (action === 'rename_campaign') {
          const targetId =
            (typeof args.campaignId === 'string' && args.campaignId.trim()) ||
            store.getConfig().activeCampaignId ||
            '';
          const nextName = typeof args.name === 'string' ? args.name.trim() : '';
          if (!targetId) throw new Error('campaignId 不能为空');
          if (!nextName) throw new Error('剧目名称不能为空');
          const target = store.getCampaign(targetId);
          if (!target) throw new Error(`未找到剧目：${targetId}`);
          store.saveCampaign({ ...target, name: nextName });
          invalidateDataWarningsCache();
          const state = buildState({ campaignId: target.id });
          return {
            content: [{ type: 'text', text: `renamed_campaign:${target.id}` }],
            structuredContent: { ...state, toast: `已重命名剧目为「${nextName}」` },
          };
        } else if (action === 'switch_timeline') {
          const { campaign: camp } = resolveCampaignOrThrowForApp(args);
          const timelineId = typeof args.timelineId === 'string' ? args.timelineId.trim() : '';
          const matchedBranch = timelineId
            ? store.findBranchByConversation(camp.id, timelineId)
            : null;
          if (!codexUi) {
            store.saveCampaign({
              ...camp,
              ...(matchedBranch ? { activeBranchId: matchedBranch.id } : {}),
              pinnedTimelineId: timelineId || undefined,
            });
          }
        } else if (action === 'switch_branch') {
          const { campaign: camp } = resolveCampaignOrThrowForApp(args);
          const branchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';
          const target = branchId ? store.getBranch(camp.id, branchId) : null;
          if (!target || target.id !== branchId) {
            throw new Error(`未找到分支：${branchId}`);
          }
          if (!codexUi) {
            store.saveCampaign({
              ...camp,
              activeBranchId: target.id,
              pinnedTimelineId: undefined,
            });
          }
          invalidateDataWarningsCache();
          const state = buildState({ campaignId: camp.id, branchId: target.id });
          return {
            content: [{ type: 'text', text: `switched_branch:${target.id}` }],
            structuredContent: {
              ...state,
              toast: `已切换至分支「${target.label}」`,
            },
          };
        } else if (action === 'rename_branch') {
          const { campaign: camp } = resolveCampaignOrThrowForApp(args);
          const branchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';
          const nextLabel = typeof args.label === 'string' ? args.label.trim() : '';
          const target = branchId ? store.getBranch(camp.id, branchId) : null;
          if (!target || target.id !== branchId) {
            throw new Error(`未找到分支：${branchId}`);
          }
          if (!nextLabel) throw new Error('分支名称不能为空');
          store.saveBranch(camp.id, { ...target, label: nextLabel });
          invalidateDataWarningsCache();
          const state = buildState({ campaignId: camp.id, branchId: target.id });
          return {
            content: [{ type: 'text', text: `renamed_branch:${target.id}` }],
            structuredContent: {
              ...state,
              toast: `已重命名分支为「${nextLabel}」`,
            },
          };
        } else if (action === 'switch_preset') {
          const presetId = String(args.presetId || '').trim();
          const preset = presetId ? store.getPreset(presetId) : null;
          if (!preset) throw new Error(`未找到预设：${presetId}`);
          store.saveConfig({ activePresetId: preset.id });
          const { campaign: camp } = resolveCampaignAndBranchForApp(args);
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
        } else if (action === 'delete_preset') {
          const presetId = String(args.presetId || '').trim();
          if (!presetId) throw new Error('presetId 不能为空');
          store.deletePreset(presetId);
        } else if (action === 'update_vars') {
          const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(args);
          const nextVars =
            args.vars && typeof args.vars === 'object' && !Array.isArray(args.vars)
              ? (args.vars as Record<string, unknown>)
              : {};
          store.saveCampaignVars(camp.id, nextVars, activeBranch?.id);
          if (activeBranch) {
            const anc = getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch });
            const curHead = anc.currentArcTurns[anc.currentArcTurns.length - 1];
            if (curHead) {
              store.updateTurnContent(camp.id, curHead.id, { varsSnapshot: { ...nextVars } });
              store.saveBranch(camp.id, {
                ...activeBranch,
                lastSyncedHeadTurnId: curHead.id,
                lastVarsWriteUserTurns: undefined,
                lastVarsWriteAt: undefined,
              });
            } else {
              store.saveBranch(camp.id, {
                ...activeBranch,
                initialVars: { ...nextVars },
                lastSyncedHeadTurnId: '__root__',
                lastVarsWriteUserTurns: undefined,
                lastVarsWriteAt: undefined,
              });
            }
          }
        } else if (action === 'toggle_module') {
          const cfg = store.getConfig();
          const { campaign: camp } = resolveCampaignAndBranchForApp(args);
          const presetId =
            (typeof args.presetId === 'string' && args.presetId) ||
            camp?.presetId ||
            cfg.activePresetId;
          const preset = presetId ? store.getPreset(presetId) : null;
          if (!preset) throw new Error('未找到预设');
          const modId = String(args.moduleId || '');
          const nextEnabled = Boolean(args.moduleEnabled);
          const targetMod = preset.modules.find((m) => m.id === modId);
          const radioGroup = targetMod?.radioGroup;
          preset.modules = preset.modules.map((m) => {
            if (m.id === modId) return { ...m, enabled: nextEnabled };
            // Enforce mutual exclusion when turning ON a radio-group sibling
            if (nextEnabled && radioGroup && m.radioGroup === radioGroup) {
              return { ...m, enabled: false };
            }
            return m;
          });
          store.savePreset(preset);
        } else if (action === 'toggle_lore_entry') {
          const targetKind = String(args.targetKind || '');
          const targetId = String(args.targetId || '');
          const uid = String(args.uid || '');
          const enabled = Boolean(args.enabled);
          if (targetKind === 'worldbook') {
            const wb = store.getWorldbook(targetId);
            if (!wb) throw new Error('未找到世界书');
            wb.entries = wb.entries.map((e) => (e.uid === uid ? { ...e, enabled } : e));
            store.saveWorldbook(wb);
          } else if (targetKind === 'card') {
            const card = store.getCard(targetId);
            if (!card) throw new Error('未找到角色卡');
            card.embeddedLorebook = (card.embeddedLorebook || []).map((e) =>
              e.uid === uid ? { ...e, enabled } : e,
            );
            store.saveCard(card);
          } else {
            throw new Error(`Unsupported targetKind: ${targetKind}`);
          }
        } else if (action === 'toggle_worldbook') {
          const { campaign: camp } = resolveCampaignOrThrowForApp(args);
          const wbId = String(args.worldbookId || '').trim();
          if (!wbId) throw new Error('worldbookId 不能为空');
          const attach = Boolean(args.attached);
          const nextIds = attach
            ? Array.from(new Set([...camp.activeWorldbookIds, wbId]))
            : camp.activeWorldbookIds.filter((id) => id !== wbId);
          store.saveCampaign({
            ...camp,
            activeWorldbookIds: nextIds,
          });
        } else if (action === 'toggle_extension') {
          const { campaign: camp } = resolveCampaignOrThrowForApp(args);
          const extId = String(args.extensionId || '').trim();
          if (!extId) throw new Error('extensionId 不能为空');
          const attach = Boolean(args.attached);
          const prevIds = Array.isArray(camp.activeExtensionIds) ? camp.activeExtensionIds : [];
          const nextIds = attach
            ? Array.from(new Set([...prevIds, extId]))
            : prevIds.filter((id) => id !== extId);
          store.saveCampaign({
            ...camp,
            activeExtensionIds: nextIds,
          });
          invalidateDataWarningsCache();
          const extMeta = listAvailableExtensions(store).find((e) => e.id === extId);
          const extLabel = extMeta ? extMeta.name : extId;
          const state = buildState({ campaignId: camp.id });
          return {
            content: [{ type: 'text', text: `extension:${extId}:${attach ? 'on' : 'off'}` }],
            structuredContent: {
              ...state,
              toast: attach
                ? `已为当前剧目挂载扩展「${extLabel}」（新开对话后生效静态规则，工具与斜杠命令立即可用）`
                : `已取消挂载扩展「${extLabel}」`,
            },
          };
        } else if (action === 'toggle_default_extension') {
          const extId = String(args.extensionId || '').trim();
          if (!extId) throw new Error('extensionId 不能为空');
          const enabled = Boolean(args.enabled);
          const cfg = store.getConfig();
          const prevDefaults = Array.isArray(cfg.defaultExtensionIds) ? cfg.defaultExtensionIds : [];
          const nextDefaults = enabled
            ? Array.from(new Set([...prevDefaults, extId]))
            : prevDefaults.filter((id) => id !== extId);
          store.saveConfig({ defaultExtensionIds: nextDefaults });
          invalidateDataWarningsCache();
          const extMeta = listAvailableExtensions(store).find((e) => e.id === extId);
          const extLabel = extMeta ? extMeta.name : extId;
          const state = buildState();
          return {
            content: [{ type: 'text', text: `default_extension:${extId}:${enabled ? 'on' : 'off'}` }],
            structuredContent: {
              ...state,
              toast: enabled
                ? `已将「${extLabel}」设为新剧目默认启用（之后新建剧目/导入新卡自动挂载）`
                : `已取消「${extLabel}」的新剧目默认启用`,
            },
          };
        } else if (action === 'delete_worldbook') {
          const wbId = String(args.worldbookId || '').trim();
          if (!wbId) throw new Error('worldbookId 不能为空');
          store.deleteWorldbook(wbId);
        } else if (action === 'apply_persona') {
          const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(args);
          const personaId = String(args.personaId || '').trim();
          const persona = personaId ? store.getPersona(personaId) : null;
          if (!persona) throw new Error(`未找到用户人设：${personaId}`);
          store.saveCampaign({
            ...camp,
            personaId: persona.id,
            userName: persona.name,
            userPersona: persona.description,
          });
          invalidateDataWarningsCache();
          const state = buildState({
            campaignId: camp.id,
            ...(activeBranch?.id ? { branchId: activeBranch.id } : {}),
          });
          return {
            content: [{ type: 'text', text: `applied_persona:${persona.id}` }],
            structuredContent: {
              ...state,
              toast: `已应用玩家人设「${persona.name}」`,
            },
          };
        } else {
          const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(args);
          if (codexUi && (args.mode === 'chat' || args.mode === 'theater')) {
            if (!codexUi.threadId) throw new Error('仅能在对话线程侧栏中切换模式。');
            const unlock = acquireCodexLock(store, codexUi.threadId);
            try {
              const session = readSession(store, codexUi.threadId);
              const targetBranchId =
                (typeof args.branchId === 'string' && args.branchId.trim()) || activeBranch?.id;
              if (!session || session.campaignId !== camp.id || session.branchId !== targetBranchId)
                throw new Error('仅能在已绑定的当前线程切换模式。');
              session.ooc = args.mode === 'chat';
              saveSession(store, session);
              if (session.active) {
                modeSwitchToast = session.ooc
                  ? '已切至 OOC 模式（将在下一轮生效，本轮生成不受影响）'
                  : '已切至剧场模式（将在下一轮生效，本轮生成不受影响）';
              }
            } finally { unlock(); }
          }
          const scanDepth = toFiniteNumber(args.loreScanDepth);
          const maxRecursion = toFiniteNumber(args.loreMaxRecursion);
          store.saveCampaign({
            ...camp,
            ...(!codexUi && typeof args.mode === 'string' && (args.mode === 'theater' || args.mode === 'chat')
              ? { mode: args.mode }
              : {}),
            ...(typeof args.presetId === 'string' ? { presetId: args.presetId } : {}),
            ...(Array.isArray(args.activeWorldbookIds)
              ? { activeWorldbookIds: args.activeWorldbookIds.map(String) }
              : {}),
            ...(Array.isArray(args.activeExtensionIds)
              ? { activeExtensionIds: args.activeExtensionIds.map(String) }
              : {}),
            ...(typeof args.personaId === 'string'
              ? { personaId: args.personaId.trim() || undefined }
              : {}),
            ...(typeof args.userName === 'string' ? { userName: args.userName } : {}),
            ...(typeof args.userPersona === 'string' ? { userPersona: args.userPersona } : {}),
            ...(typeof args.greetingIndex === 'number' ? { greetingIndex: args.greetingIndex } : {}),
            ...(typeof args.keepTailTurns === 'number' ? { keepTailTurns: args.keepTailTurns } : {}),
            ...(typeof args.warnTokenK === 'number' ? { warnTokenK: args.warnTokenK } : {}),
            ...(scanDepth !== undefined
              ? { loreScanDepth: Math.max(0, Math.min(20, Math.round(scanDepth))) }
              : {}),
            ...(maxRecursion !== undefined
              ? { loreMaxRecursion: Math.max(0, Math.min(5, Math.round(maxRecursion))) }
              : {}),
            ...(typeof args.injectTasteAnchors === 'boolean'
              ? { injectTasteAnchors: args.injectTasteAnchors }
              : {}),
            ...(typeof args.authorsNote === 'string' ? { authorsNote: args.authorsNote } : {}),
          });
        }
        invalidateDataWarningsCache();
        const preserveView =
          action !== 'switch' &&
          action !== 'create' &&
          action !== 'new_run' &&
          action !== 'delete_campaign';
        const viewCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
        const state = buildState(
          preserveView
            ? {
                campaignId: viewCampId,
                branchId: typeof args.branchId === 'string' ? args.branchId.trim() : undefined,
                ...((action === 'update_ui_config' || action === 'sync_host_themes') && !viewCampId
                  ? { standby: true }
                  : {}),
              }
            : { standby: action === 'delete_campaign' },
        );
        return {
          content: [{ type: 'text', text: 'updated' }],
          structuredContent: modeSwitchToast ? { ...state, toast: modeSwitchToast } : state,
        };
      }

      case 'rp_app_import_st': {
        const kind = String(args.kind);
        const relPath = String(args.relPath || '');
        const fullPath = resolveSafeStFile(relPath);
        let importedMessage = '';
        let focusTab: 'reader' | undefined;
        let createdCampId: string | undefined;
        if (kind === 'card') {
          const parsedCard = parseCharacterCardFile(fullPath);
          const existingSameId = store.getCard(parsedCard.id);
          if (existingSameId && existingSameId.sourcePath && existingSameId.sourcePath !== fullPath && existingSameId.name !== parsedCard.name) {
            parsedCard.id = store.ensureUniqueCardId(parsedCard.name);
          }
          const card = store.saveCard(parsedCard);
          if (fullPath.toLowerCase().endsWith('.png')) {
            store.saveCardAvatar(card.id, fs.readFileSync(fullPath));
            cachedAvatarsByCard.delete(card.id);
          }
          importedMessage = `已导入角色卡「${card.name}」（在全新对话发 /rp 即可选卡开局）`;
        } else if (kind === 'worldbook') {
          const wb = store.saveWorldbook(parseWorldbookFile(fullPath));
          importedMessage = `已导入世界书：${wb.name}（${wb.entries.length} 条）`;
          const cfg = store.getConfig();
          const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
          if (camp && !camp.activeWorldbookIds.includes(wb.id)) {
            store.saveCampaign({
              ...camp,
              activeWorldbookIds: [...camp.activeWorldbookIds, wb.id],
            });
          }
        } else if (kind === 'preset') {
          const preset = store.savePreset(parseStPresetFile(fullPath));
          store.saveConfig({ activePresetId: preset.id });
          const cfg = store.getConfig();
          const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
          importedMessage = `已导入并激活预设：${preset.name}（${preset.modules.length} 个可开关模块）`;
        } else if (kind === 'chat') {
          const rawText = fs.readFileSync(fullPath, 'utf8');
          const parsedChat = parseStChatJsonl(rawText, path.basename(fullPath, path.extname(fullPath)));
          const res = importParsedStChatIntoStore(store, parsedChat);
          createdCampId = res.campaign.id;
          focusTab = 'reader';
          importedMessage = `已导入酒馆对话「${res.campaign.name}」（共 ${res.turnCount} 楼，已载入最近 ${res.tailCount} 轮上下文）`;
        } else {
          throw new Error(`Unsupported import kind: ${kind}`);
        }
        invalidateDataWarningsCache();
        const state = buildState({
          forceCatalogRefresh: true,
          ...(createdCampId ? { campaignId: createdCampId } : { standby: true }),
        });
        return {
          content: [{ type: 'text', text: importedMessage }],
          structuredContent: {
            ...state,
            ...(focusTab ? { focusTab } : {}),
            toast: importedMessage,
          },
        };
      }

      case 'rp_app_toggle_floor_meta': {
        const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(args);
        const floor = Number(args.floor);
        const turnId = typeof args.turnId === 'string' ? args.turnId : undefined;
        store.updateTurnMeta(
          camp.id,
          floor,
          {
            ...(typeof args.starred === 'boolean' ? { starred: args.starred } : {}),
            ...(typeof args.starNote === 'string' ? { starNote: args.starNote } : {}),
            ...(typeof args.folded === 'boolean' ? { folded: args.folded } : {}),
          },
          turnId,
        );
        invalidateDataWarningsCache();
        const state = buildState({ campaignId: camp.id, branchId: activeBranch?.id });
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: state };
      }

      case 'rp_app_inspect_asset': {
        const kind = String(args.kind || '');
        const cfg = store.getConfig();
        const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
        const id = typeof args.id === 'string' ? args.id : '';

        if (kind === 'card') {
          const cardId = id || camp?.cardId || '';
          const card = cardId ? store.getCard(cardId) : null;
          if (!card) throw new Error('未找到角色卡');
          const avatarDataUrl = store.getCardAvatarDataUrl(card);
          return {
            content: [{ type: 'text', text: `card:${card.id}` }],
            structuredContent: {
              assetKind: 'card',
              asset: { ...card, avatarDataUrl },
              avatarDataUrl,
            },
          };
        }
        if (kind === 'worldbook') {
          const wb = id ? store.getWorldbook(id) : null;
          if (!wb) throw new Error('未找到世界书');
          return {
            content: [{ type: 'text', text: `worldbook:${wb.id}` }],
            structuredContent: { assetKind: 'worldbook', asset: wb },
          };
        }
        if (kind === 'preset') {
          const presetId = id || camp?.presetId || cfg.activePresetId || '';
          const preset = presetId ? store.getPreset(presetId) : null;
          if (!preset) throw new Error('未找到预设');
          return {
            content: [{ type: 'text', text: `preset:${preset.id}` }],
            structuredContent: { assetKind: 'preset', asset: preset },
          };
        }
        throw new Error(`Unsupported inspect kind: ${kind}`);
      }

      case 'rp_app_save_taste': {
        const rawScope = String(args.scope || 'campaign').trim();
        const scope =
          rawScope === 'global' ||
          rawScope === 'card' ||
          rawScope === 'card_preset' ||
          rawScope === 'campaign'
            ? rawScope
            : 'campaign';
        const markdown = String(args.markdown ?? '');
        const { campaign: camp, branch: activeBranch } = resolveCampaignAndBranchForApp(args);
        const cfg = store.getConfig();
        if (scope === 'global') {
          store.saveGlobalTasteAnchors(markdown);
        } else if (scope === 'card') {
          const targetCardId = String(args.cardId || camp?.cardId || '').trim();
          if (!targetCardId) throw new Error('当前剧目未绑定角色卡');
          store.saveCardTasteAnchors(targetCardId, markdown);
        } else if (scope === 'card_preset') {
          const targetCardId = String(args.cardId || camp?.cardId || '').trim();
          const targetPresetId = String(
            args.presetId || camp?.presetId || cfg.activePresetId || '',
          ).trim();
          if (!targetCardId) throw new Error('当前剧目未绑定角色卡');
          if (!targetPresetId) throw new Error('未指定目标预设');
          store.saveCardPresetTasteAnchors(targetCardId, targetPresetId, markdown);
        } else {
          if (!camp) throw new Error('尚无激活剧目');
          store.saveCampaignTasteAnchors(camp.id, markdown);
        }
        bumpStateMutationNonce();
        invalidateDataWarningsCache();
        const state = buildState({ campaignId: camp?.id, branchId: activeBranch?.id });
        const toast =
          scope === 'global'
            ? '已保存全局口味锚点'
            : scope === 'card'
              ? '已保存角色卡口味锚点'
              : scope === 'card_preset'
                ? '已保存「角色卡 × 预设」口味锚点'
                : '已保存本剧目口味锚点';
        return {
          content: [{ type: 'text', text: `saved_taste:${scope}` }],
          structuredContent: { ...state, toast },
        };
      }

      case 'rp_app_search_floors': {
        const { campaign: camp, branch: activeBranch } = resolveCampaignAndBranchForApp(args);
        if (!camp) {
          return {
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: { turns: [], total: 0, hasMore: false, usedQuery: '' },
          };
        }

        const ancestry = activeBranch
          ? getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch })
          : null;
        let pool: StoryTurn[] =
          args.includeCurrentArc === true
            ? [...(ancestry?.allAncestryTurns || [])]
            : [...(ancestry?.priorArcTurns || [])];

        const targetArc = toFiniteNumber(args.arc);
        if (targetArc !== undefined) {
          const arcNum = Math.floor(targetArc);
          pool = pool.filter((t) => t.arc === arcNum);
        }
        if (args.starredOnly === true) {
          pool = pool.filter((t) => Boolean(t.starred));
        }

        const rawLimit = toFiniteNumber(args.limit);
        const limit = Math.max(1, Math.min(200, rawLimit !== undefined ? Math.floor(rawLimit) : 50));
        const rawOffset = toFiniteNumber(args.offset);
        const offset = Math.max(0, rawOffset !== undefined ? Math.floor(rawOffset) : 0);
        const q = typeof args.query === 'string' ? args.query.trim() : '';

        if (q) {
          const coords = parseFloorCoordString(q);
          const res =
            coords.length > 0
              ? recallFloorsHybrid(pool, { floors: coords, limit: 100, maxChars: 200_000 })
              : recallFloorsHybrid(pool, {
                  query: q,
                  contextWindow: 0,
                  limit: 100,
                  maxChars: 200_000,
                });
          const slice = res.hits.slice(offset, offset + limit);
          const total = res.hits.length;
          const hasMore = offset + slice.length < total;
          return {
            content: [{ type: 'text', text: `matched:${total}` }],
            structuredContent: {
              turns: slice.map((h) => h.turn),
              total,
              hasMore,
              usedQuery: q,
            },
          };
        }

        pool.sort(
          (a, b) => b.arc - a.arc || b.floor - a.floor || b.timestamp.localeCompare(a.timestamp),
        );
        const turns = pool.slice(offset, offset + limit);
        const total = pool.length;
        const hasMore = offset + turns.length < total;
        return {
          content: [{ type: 'text', text: `listed:${total}` }],
          structuredContent: {
            turns,
            total,
            hasMore,
            usedQuery: '',
          },
        };
      }

      case 'rp_app_manage_asset': {
        const kind = String(args.kind || '');
        const op = String(args.op || '');
        const idArg = typeof args.id === 'string' ? args.id.trim() : '';
        const data =
          args.data && typeof args.data === 'object' && !Array.isArray(args.data)
            ? (args.data as Record<string, unknown>)
            : {};
        let toast = '';

        if (kind === 'card') {
          if (op === 'save') {
            const cardId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            const existing = cardId ? store.getCard(cardId) : null;
            const name =
              typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
            if (!name) throw new Error('角色卡名称不能为空');
            const alternateGreetings = Array.isArray(data.alternateGreetings)
              ? data.alternateGreetings.map(String).filter((s) => s.trim().length > 0)
              : existing?.alternateGreetings || [];
            const tags =
              'tags' in data ? parseStringList(data.tags) : existing?.tags || [];
            const nextCard: CharacterCardData = {
              id: existing ? existing.id : cardId || sanitizeId(name, 'card'),
              name,
              description:
                typeof data.description === 'string'
                  ? data.description
                  : existing?.description || '',
              personality:
                typeof data.personality === 'string'
                  ? data.personality
                  : existing?.personality || '',
              scenario:
                typeof data.scenario === 'string' ? data.scenario : existing?.scenario || '',
              firstMessage:
                typeof data.firstMessage === 'string'
                  ? data.firstMessage
                  : existing?.firstMessage || '',
              alternateGreetings,
              messageExample:
                typeof data.messageExample === 'string'
                  ? data.messageExample
                  : existing?.messageExample || '',
              systemPrompt:
                typeof data.systemPrompt === 'string'
                  ? data.systemPrompt
                  : existing?.systemPrompt || '',
              postHistoryInstructions:
                typeof data.postHistoryInstructions === 'string'
                  ? data.postHistoryInstructions
                  : existing?.postHistoryInstructions || '',
              creatorNotes:
                typeof data.creatorNotes === 'string'
                  ? data.creatorNotes
                  : existing?.creatorNotes || '',
              tags,
              ...(existing?.embeddedLorebook
                ? { embeddedLorebook: existing.embeddedLorebook }
                : {}),
              ...(existing?.avatarFile ? { avatarFile: existing.avatarFile } : {}),
              ...(existing?.sourcePath ? { sourcePath: existing.sourcePath } : {}),
              ...(existing?.stMeta ? { stMeta: existing.stMeta } : {}),
              ...('postRegex' in data && Array.isArray(data.postRegex)
                ? { postRegex: data.postRegex as PostRegexRule[] }
                : existing?.postRegex
                  ? { postRegex: existing.postRegex }
                  : {}),
              ...('customCss' in data
                ? data.customCss && typeof data.customCss === 'object' && !Array.isArray(data.customCss)
                  ? { customCss: data.customCss as CustomCssBundle }
                  : {}
                : existing?.customCss
                  ? { customCss: existing.customCss }
                  : {}),
              importedAt: existing?.importedAt || new Date().toISOString(),
            };
            const saved = store.saveCard(nextCard);
            if (typeof data.avatarBase64 === 'string' && data.avatarBase64.trim()) {
              const cleanB64 = data.avatarBase64
                .trim()
                .replace(/^data:[^,]*;base64,/i, '')
                .replace(/\s+/g, '');
              const avatarBuf = Buffer.from(cleanB64, 'base64');
              if (avatarBuf.length > 0 && avatarBuf.length <= 16 * 1024 * 1024) {
                store.saveCardAvatar(saved.id, avatarBuf);
                cachedAvatarsByCard.delete(saved.id);
              }
            }
            toast = existing
              ? `已保存角色卡「${saved.name}」`
              : `已新建角色卡「${saved.name}」（在全新对话发 /rp 即可选卡开局）`;
          } else if (op === 'delete') {
            const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            if (!targetId) throw new Error('删除角色卡时 id 不能为空');
            const cascadeMode =
              data.cascadeCampaigns === 'all' || args.cascadeCampaigns === 'all'
                ? 'all'
                : 'empty';
            const res = store.deleteCardWithCleanup(targetId, { cascadeCampaigns: cascadeMode });
            if (!res.removed) throw new Error(`未找到角色卡：${targetId}`);
            cachedAvatarsByCard.delete(sanitizeId(targetId, 'card'));
            cachedAvatarsByCard.delete(targetId);
            for (const cid of res.deletedCampaignIds) {
              foregroundLeaseTracker.clearCampaignLeases(cid);
            }
            if (cascadeMode === 'all' && res.deletedCampaignIds.length > 0) {
              toast = `已彻底删除角色卡及关联的 ${res.deletedCampaignIds.length} 个剧目存档`;
            } else if (res.deletedCampaignIds.length > 0 && res.detachedCampaignIds.length > 0) {
              toast = `已删除角色卡（自动清理 ${res.deletedCampaignIds.length} 个空剧目，保留 ${res.detachedCampaignIds.length} 个有剧情的存档并已解绑原卡）`;
            } else if (res.deletedCampaignIds.length > 0) {
              toast = `已彻底删除角色卡（同时清理了 ${res.deletedCampaignIds.length} 个未开玩的空剧目）`;
            } else if (res.detachedCampaignIds.length > 0) {
              toast = `已删除角色卡（保留 ${res.detachedCampaignIds.length} 个有剧情的存档并已解绑原卡）`;
            } else {
              toast = '已删除角色卡';
            }
          } else {
            throw new Error(`Unsupported op for card: ${op}`);
          }
        } else if (kind === 'worldbook') {
          if (op === 'save') {
            const wbId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            const existing = wbId ? store.getWorldbook(wbId) : null;
            const name =
              typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
            if (!name) throw new Error('世界书名称不能为空');
            const saved = store.saveWorldbook({
              id: existing ? existing.id : wbId || sanitizeId(name, 'wb'),
              name,
              ...('description' in data
                ? typeof data.description === 'string' && data.description.trim()
                  ? { description: data.description.trim() }
                  : {}
                : existing?.description
                  ? { description: existing.description }
                  : {}),
              ...(existing?.stMeta ? { stMeta: existing.stMeta } : {}),
              ...(existing?.sourcePath ? { sourcePath: existing.sourcePath } : {}),
              importedAt: existing?.importedAt || new Date().toISOString(),
              entries: existing ? existing.entries : [],
            });
            toast = existing ? `已保存世界书「${saved.name}」` : `已新建世界书「${saved.name}」`;
          } else if (op === 'delete') {
            const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            if (!targetId) throw new Error('删除世界书时 id 不能为空');
            store.deleteWorldbook(targetId);
            toast = '已删除世界书';
          } else {
            throw new Error(`Unsupported op for worldbook: ${op}`);
          }
        } else if (kind === 'lore_entry') {
          const targetKind = String(args.targetKind || data.targetKind || '');
          const targetId = String(args.targetId || data.targetId || '').trim();
          if ((targetKind !== 'card' && targetKind !== 'worldbook') || !targetId) {
            throw new Error('操作世界书词条需要有效的 targetKind ("card" | "worldbook") 和 targetId');
          }

          let entries: LorebookEntry[];
          const targetCard = targetKind === 'card' ? store.getCard(targetId) : null;
          const targetWb = targetKind === 'worldbook' ? store.getWorldbook(targetId) : null;
          if (targetKind === 'card') {
            if (!targetCard) throw new Error(`未找到角色卡：${targetId}`);
            entries = [...(targetCard.embeddedLorebook || [])];
          } else {
            if (!targetWb) throw new Error(`未找到世界书：${targetId}`);
            entries = [...targetWb.entries];
          }

          const persistEntries = (nextEntries: LorebookEntry[]) => {
            if (targetKind === 'card' && targetCard) {
              store.saveCard({ ...targetCard, embeddedLorebook: nextEntries });
            } else if (targetWb) {
              store.saveWorldbook({ ...targetWb, entries: nextEntries });
            }
          };

          if (op === 'save') {
            const rawUid =
              idArg || (typeof data.uid === 'string' ? data.uid.trim() : '');
            const existingIdx = rawUid ? entries.findIndex((e) => e.uid === rawUid) : -1;
            const existing = existingIdx >= 0 ? entries[existingIdx] : null;
            const uid = existing
              ? existing.uid
              : rawUid || `entry_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

            const selectiveLogic =
              'selectiveLogic' in data
                ? parseSelectiveLogicValue(data.selectiveLogic)
                : existing?.selectiveLogic;
            const caseSensitive =
              'caseSensitive' in data
                ? typeof data.caseSensitive === 'boolean'
                  ? data.caseSensitive
                  : undefined
                : existing?.caseSensitive;
            const matchWholeWords =
              'matchWholeWords' in data
                ? typeof data.matchWholeWords === 'boolean'
                  ? data.matchWholeWords
                  : undefined
                : existing?.matchWholeWords;
            const rawScanDepth = toFiniteNumber(data.scanDepth);
            const scanDepth =
              'scanDepth' in data
                ? rawScanDepth !== undefined && rawScanDepth >= 0
                  ? Math.floor(rawScanDepth)
                  : undefined
                : existing?.scanDepth;
            const preventRecursion =
              'preventRecursion' in data
                ? typeof data.preventRecursion === 'boolean'
                  ? data.preventRecursion
                  : undefined
                : existing?.preventRecursion;
            const excludeRecursion =
              'excludeRecursion' in data
                ? typeof data.excludeRecursion === 'boolean'
                  ? data.excludeRecursion
                  : undefined
                : existing?.excludeRecursion;

            const rawOrder = toFiniteNumber(data.order);
            const rawDepth = toFiniteNumber(data.depth);
            const nextPos: LorebookEntry['position'] =
              data.position === 'before_char' ||
              data.position === 'after_char' ||
              data.position === 'in_chat'
                ? data.position
                : existing?.position ?? 'in_chat';

            const nextEntry: LorebookEntry = {
              uid,
              comment:
                typeof data.comment === 'string'
                  ? data.comment.trim() || '未命名词条'
                  : existing?.comment || '未命名词条',
              content:
                typeof data.content === 'string' ? data.content : existing?.content || '',
              keys: 'keys' in data ? parseStringList(data.keys) : existing?.keys || [],
              secondaryKeys:
                'secondaryKeys' in data
                  ? parseStringList(data.secondaryKeys)
                  : existing?.secondaryKeys || [],
              constant:
                typeof data.constant === 'boolean'
                  ? data.constant
                  : existing?.constant ?? false,
              enabled:
                typeof data.enabled === 'boolean' ? data.enabled : existing?.enabled ?? true,
              selective:
                typeof data.selective === 'boolean'
                  ? data.selective
                  : existing?.selective ?? false,
              ...(selectiveLogic !== undefined ? { selectiveLogic } : {}),
              ...(caseSensitive !== undefined ? { caseSensitive } : {}),
              ...(matchWholeWords !== undefined ? { matchWholeWords } : {}),
              ...(scanDepth !== undefined ? { scanDepth } : {}),
              ...(preventRecursion !== undefined ? { preventRecursion } : {}),
              ...(excludeRecursion !== undefined ? { excludeRecursion } : {}),
              order: rawOrder !== undefined ? rawOrder : existing?.order ?? 100,
              position: nextPos,
              depth:
                rawDepth !== undefined ? Math.max(0, Math.floor(rawDepth)) : existing?.depth ?? 4,
              useRegex:
                typeof data.useRegex === 'boolean'
                  ? data.useRegex
                  : existing?.useRegex ?? false,
              ...(existing?.stExtra ? { stExtra: existing.stExtra } : {}),
            };

            if (existingIdx >= 0) {
              entries[existingIdx] = nextEntry;
            } else {
              entries.push(nextEntry);
            }
            persistEntries(entries);
            toast = existing
              ? `已更新词条「${nextEntry.comment}」`
              : `已新增词条「${nextEntry.comment}」`;
          } else if (op === 'delete') {
            const targetUid = idArg || (typeof data.uid === 'string' ? data.uid.trim() : '');
            if (!targetUid) throw new Error('删除词条时 id 不能为空');
            const nextEntries = entries.filter((e) => e.uid !== targetUid);
            persistEntries(nextEntries);
            toast = '已删除世界书词条';
          } else {
            throw new Error(`Unsupported op for lore_entry: ${op}`);
          }
        } else if (kind === 'preset') {
          if (op === 'save') {
            const presetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            const existing = presetId ? store.getPreset(presetId) : null;
            const name =
              typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
            if (!name) throw new Error('预设名称不能为空');

            const nextPreset: PresetProfile = {
              id: existing ? existing.id : presetId || sanitizeId(name, 'preset'),
              name,
              ...(existing?.sourcePath ? { sourcePath: existing.sourcePath } : {}),
              importedAt: existing?.importedAt || new Date().toISOString(),
              personaRolePrompt:
                typeof data.personaRolePrompt === 'string'
                  ? data.personaRolePrompt
                  : existing?.personaRolePrompt ?? DEFAULT_PERSONA_ROLE_PROMPT,
              modules: existing ? existing.modules : [],
              outputContractTheater:
                typeof data.outputContractTheater === 'string'
                  ? data.outputContractTheater
                  : existing?.outputContractTheater ?? DEFAULT_THEATER_CONTRACT,
              outputContractChat:
                typeof data.outputContractChat === 'string'
                  ? data.outputContractChat
                  : existing?.outputContractChat ?? DEFAULT_CHAT_CONTRACT,
              ...('quickActions' in data && Array.isArray(data.quickActions)
                ? { quickActions: data.quickActions as PresetQuickAction[] }
                : existing?.quickActions
                  ? { quickActions: existing.quickActions }
                  : {}),
              ...('preRules' in data && Array.isArray(data.preRules)
                ? { preRules: data.preRules as PreRule[] }
                : existing?.preRules
                  ? { preRules: existing.preRules }
                  : {}),
              ...('postExtractTags' in data && Array.isArray(data.postExtractTags)
                ? { postExtractTags: data.postExtractTags as PostExtractTagRule[] }
                : existing?.postExtractTags
                  ? { postExtractTags: existing.postExtractTags }
                  : {}),
              ...('postRegex' in data && Array.isArray(data.postRegex)
                ? { postRegex: data.postRegex as PostRegexRule[] }
                : existing?.postRegex
                  ? { postRegex: existing.postRegex }
                  : {}),
              ...('processorFile' in data
                ? typeof data.processorFile === 'string' && data.processorFile.trim()
                  ? { processorFile: path.basename(data.processorFile.trim()) }
                  : {}
                : existing?.processorFile
                  ? { processorFile: existing.processorFile }
                  : {}),
              ...('customCss' in data
                ? data.customCss && typeof data.customCss === 'object' && !Array.isArray(data.customCss)
                  ? { customCss: data.customCss as CustomCssBundle }
                  : {}
                : existing?.customCss
                  ? { customCss: existing.customCss }
                  : {}),
            };

            if ('commentLabel' in data) {
              const v = typeof data.commentLabel === 'string' ? data.commentLabel.trim() : '';
              if (v) nextPreset.commentLabel = v;
            } else if (existing?.commentLabel) {
              nextPreset.commentLabel = existing.commentLabel;
            }

            if ('compactionTemplate' in data) {
              const v =
                typeof data.compactionTemplate === 'string' ? data.compactionTemplate.trim() : '';
              if (v) nextPreset.compactionTemplate = v;
            } else if (existing?.compactionTemplate) {
              nextPreset.compactionTemplate = existing.compactionTemplate;
            }

            const saved = store.savePreset(nextPreset);
            toast = existing ? `已保存预设「${saved.name}」` : `已新建预设「${saved.name}」`;
          } else if (op === 'delete') {
            const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            if (!targetId) throw new Error('删除预设时 id 不能为空');
            store.deletePreset(targetId);
            toast = '已删除预设';
          } else {
            throw new Error(`Unsupported op for preset: ${op}`);
          }
        } else if (kind === 'preset_module') {
          const targetId = String(
            args.targetId || data.targetId || data.presetId || '',
          ).trim();
          const preset = targetId ? store.getPreset(targetId) : null;
          if (!preset) throw new Error(`未找到目标预设：${targetId}`);

          if (op === 'save') {
            const rawModId =
              idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            const existingIdx = rawModId
              ? preset.modules.findIndex((m) => m.id === rawModId)
              : -1;
            const existing = existingIdx >= 0 ? preset.modules[existingIdx] : null;
            const modName =
              typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
            if (!modName) throw new Error('模块名称不能为空');

            let modId = existing ? existing.id : sanitizeId(rawModId || modName, 'mod');
            if (!existing) {
              const used = new Set(preset.modules.map((m) => m.id));
              let suffix = 2;
              while (used.has(modId)) {
                modId = `${sanitizeId(rawModId || modName, 'mod')}_${suffix++}`;
              }
            }

            const radioGroup =
              'radioGroup' in data
                ? typeof data.radioGroup === 'string'
                  ? data.radioGroup.trim()
                  : ''
                : existing?.radioGroup || '';

            const nextMod: PresetModule = {
              id: modId,
              name: modName,
              category:
                typeof data.category === 'string' && data.category.trim()
                  ? data.category.trim()
                  : existing?.category || '通用规则',
              content:
                typeof data.content === 'string' ? data.content : existing?.content || '',
              enabled:
                typeof data.enabled === 'boolean' ? data.enabled : existing?.enabled ?? true,
              placement:
                data.placement === 'tail' || data.placement === 'system'
                  ? data.placement
                  : existing?.placement ?? 'system',
              ...(radioGroup ? { radioGroup } : {}),
            };

            const nextModules = [...preset.modules];
            if (existingIdx >= 0) {
              nextModules[existingIdx] = nextMod;
            } else {
              nextModules.push(nextMod);
            }
            if (nextMod.enabled && nextMod.radioGroup) {
              for (let i = 0; i < nextModules.length; i++) {
                if (
                  nextModules[i].id !== nextMod.id &&
                  nextModules[i].radioGroup === nextMod.radioGroup
                ) {
                  nextModules[i] = { ...nextModules[i], enabled: false };
                }
              }
            }
            store.savePreset({ ...preset, modules: nextModules });
            toast = existing
              ? `已更新预设模块「${nextMod.name}」`
              : `已新增预设模块「${nextMod.name}」`;
          } else if (op === 'delete') {
            const modId =
              idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            if (!modId) throw new Error('删除预设模块时 id 不能为空');
            store.savePreset({
              ...preset,
              modules: preset.modules.filter((m) => m.id !== modId),
            });
            toast = '已删除预设模块';
          } else {
            throw new Error(`Unsupported op for preset_module: ${op}`);
          }
        } else if (kind === 'persona') {
          if (op === 'save') {
            const personaId =
              idArg || (typeof data.id === 'string' ? data.id.trim() : '') || undefined;
            const existing = personaId ? store.getPersona(personaId) : null;
            const name = typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
            if (!name) throw new Error('玩家人设名称不能为空');
            const description =
              typeof data.description === 'string'
                ? data.description
                : existing?.description || '';
            const saved = store.savePersona({
              ...(personaId ? { id: personaId } : {}),
              name,
              description,
            });
            toast = existing
              ? `已保存玩家人设「${saved.name}」`
              : `已新建玩家人设「${saved.name}」`;
          } else if (op === 'delete') {
            const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
            if (!targetId) throw new Error('删除玩家人设时 id 不能为空');
            store.deletePersona(targetId);
            toast = '已删除玩家人设';
          } else {
            throw new Error(`Unsupported op for persona: ${op}`);
          }
        } else {
          throw new Error(`Unsupported manage_asset kind: ${kind}`);
        }

        invalidateDataWarningsCache();
        const rawViewCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
        const viewCampId =
          rawViewCampId && store.getCampaign(rawViewCampId) ? rawViewCampId : undefined;
        const viewCampDeleted = Boolean(rawViewCampId && !viewCampId);
        const viewBranchId = viewCampId && typeof args.branchId === 'string' ? args.branchId.trim() : undefined;
        const state = buildState({
          ...(viewCampId ? { campaignId: viewCampId } : {}),
          ...(viewBranchId ? { branchId: viewBranchId } : {}),
          ...(!viewCampId && (args.standby || viewCampDeleted) ? { standby: true } : {}),
        });
        return {
          content: [{ type: 'text', text: toast || 'ok' }],
          structuredContent: { ...state, toast },
        };
      }

      case 'rp_app_upload_asset': {
        const filename = String(args.filename || 'upload').trim() || 'upload';
        const base64Content = String(args.base64Content || '');
        const rawHint = typeof args.hintKind === 'string' ? args.hintKind : 'auto';
        const hintKind: UploadedAssetHintKind =
          rawHint === 'card' ||
          rawHint === 'worldbook' ||
          rawHint === 'preset' ||
          rawHint === 'chat' ||
          rawHint === 'bundle'
            ? rawHint
            : 'auto';

        const parsed = parseUploadedBase64Asset({ filename, base64Content, hintKind });
        let toast = '';
        let focusTab: 'reader' | undefined;
        let createdCampId: string | undefined;

        if (parsed.kind === 'card') {
          const existingSameId = store.getCard(parsed.card.id);
          if (existingSameId && existingSameId.name !== parsed.card.name) {
            parsed.card.id = store.ensureUniqueCardId(parsed.card.name);
          }
          const card = store.saveCard(parsed.card);
          if (parsed.pngBuffer) {
            store.saveCardAvatar(card.id, parsed.pngBuffer);
            cachedAvatarsByCard.delete(card.id);
          }
          toast = `已上传导入角色卡「${card.name}」（在全新对话发 /rp 即可选卡开局）`;
        } else if (parsed.kind === 'worldbook') {
          const wb = store.saveWorldbook(parsed.worldbook);
          toast = `已上传导入世界书：${wb.name}（${wb.entries.length} 条）`;
          const { campaign: camp } = resolveCampaignAndBranchForApp(args);
          if (camp && !camp.activeWorldbookIds.includes(wb.id)) {
            store.saveCampaign({
              ...camp,
              activeWorldbookIds: [...camp.activeWorldbookIds, wb.id],
            });
          }
        } else if (parsed.kind === 'chat') {
          const res = importParsedStChatIntoStore(store, parsed.chat, {
            ...(typeof args.cardId === 'string' && args.cardId.trim()
              ? { cardId: args.cardId.trim() }
              : {}),
          });
          createdCampId = res.campaign.id;
          focusTab = 'reader';
          toast = `已导入酒馆对话「${res.campaign.name}」（共 ${res.turnCount} 楼，已载入最近 ${res.tailCount} 轮续写上下文）`;
        } else if (parsed.kind === 'bundle') {
          const res = importCampaignBundle(store, parsed.bundle);
          createdCampId = res.campaign.id;
          focusTab = 'reader';
          toast = `已导入剧目备份包「${res.campaign.name}」（共 ${res.turnCount} 楼）`;
        } else {
          const preset = store.savePreset(parsed.preset);
          store.saveConfig({ activePresetId: preset.id });
          const { campaign: camp } = resolveCampaignAndBranchForApp(args);
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
          toast = `已上传导入并激活预设：${preset.name}（${preset.modules.length} 个可开关模块）`;
        }

        invalidateDataWarningsCache();
        const state = buildState({
          forceCatalogRefresh: true,
          ...(createdCampId ? { campaignId: createdCampId } : { standby: true }),
        });
        return {
          content: [{ type: 'text', text: toast }],
          structuredContent: {
            ...state,
            ...(focusTab ? { focusTab } : {}),
            toast,
          },
        };
      }

      case 'rp_app_export_asset': {
        const kind = String(args.kind || '');
        const { campaign: camp, branch: activeBranch } = resolveCampaignAndBranchForApp(args);

        const getCampaignTurns = () => {
          if (!camp) throw new Error('尚无激活的剧目可导出');
          const ancestry = activeBranch
            ? getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch })
            : null;
          return ancestry?.allAncestryTurns || [];
        };

        if (kind === 'campaign_markdown') {
          if (!camp) throw new Error('尚无激活的剧目可导出');
          const card = camp.cardId ? store.getCard(camp.cardId) : null;
          const turns = getCampaignTurns();
          const archive = store.getArchive(camp.id, activeBranch?.id);
          const { filename, markdown } = exportCampaignToMarkdown({
            campaign: camp,
            card,
            turns,
            archive,
            branchLabel: activeBranch?.label,
            ...(typeof args.includeComments === 'boolean'
              ? { includeComments: args.includeComments }
              : {}),
            ...(typeof args.includeOoc === 'boolean' ? { includeOoc: args.includeOoc } : {}),
            ...(typeof args.includeArchive === 'boolean'
              ? { includeArchive: args.includeArchive }
              : {}),
          });
          return {
            content: [{ type: 'text', text: `exported:${filename}` }],
            structuredContent: {
              kind: 'campaign_markdown',
              filename,
              mimeType: 'text/markdown;charset=utf-8',
              content: markdown,
            },
          };
        }

        if (kind === 'novel_txt' || kind === 'novel_md' || kind === 'novel_html') {
          if (!camp) throw new Error('尚无激活的剧目可导出');
          const card = camp.cardId ? store.getCard(camp.cardId) : null;
          const turns = getCampaignTurns();
          const format = kind === 'novel_txt' ? 'txt' : kind === 'novel_md' ? 'md' : 'html';
          const chapterSize = toFiniteNumber(args.chapterSize);
          const novel = exportCampaignToNovel({
            campaign: camp,
            card,
            turns,
            format,
            includeUserActions: args.includeUserActions === true,
            includeGreeting: args.includeGreeting !== false,
            ...(chapterSize !== undefined ? { chapterSize } : {}),
          });
          return {
            content: [{ type: 'text', text: `exported:${novel.filename}` }],
            structuredContent: {
              kind,
              filename: novel.filename,
              mimeType: novel.mimeType,
              content: novel.content,
            },
          };
        }

        if (kind === 'st_chat_jsonl') {
          if (!camp) throw new Error('尚无激活的剧目可导出');
          const card = camp.cardId ? store.getCard(camp.cardId) : null;
          const turns = getCampaignTurns();
          const jsonl = exportCampaignToStChatJsonl({
            campaign: camp,
            card,
            turns,
            includeOoc: args.includeOoc === true,
          });
          const safeName = (camp.name || 'chat').replace(/[\\/:*?"<>|]/g, '_').trim() || 'chat';
          const filename = `${safeName}.jsonl`;
          return {
            content: [{ type: 'text', text: `exported:${filename}` }],
            structuredContent: {
              kind: 'st_chat_jsonl',
              filename,
              mimeType: 'application/x-ndjson;charset=utf-8',
              content: jsonl,
            },
          };
        }

        if (kind === 'campaign_bundle') {
          if (!camp) throw new Error('尚无激活的剧目可导出');
          const bundle = exportCampaignBundle(store, camp.id);
          const safeName = (camp.name || 'campaign').replace(/[\\/:*?"<>|]/g, '_').trim() || 'campaign';
          const filename = `${safeName}.agytavern-bundle.json`;
          return {
            content: [{ type: 'text', text: `exported:${filename}` }],
            structuredContent: {
              kind: 'campaign_bundle',
              filename,
              mimeType: 'application/json;charset=utf-8',
              content: JSON.stringify(bundle, null, 2) + '\n',
            },
          };
        }

        if (kind === 'card_png' || kind === 'card_json') {
          const targetCardId =
            (typeof args.cardId === 'string' && args.cardId.trim()) || camp?.cardId || '';
          const card = targetCardId ? store.getCard(targetCardId) : null;
          if (!card) throw new Error('未找到可导出的角色卡');
          if (kind === 'card_json') {
            const filename = `${sanitizeId(card.name, 'card')}.card.json`;
            return {
              content: [{ type: 'text', text: `exported:${filename}` }],
              structuredContent: {
                kind: 'card_json',
                filename,
                mimeType: 'application/json;charset=utf-8',
                content: JSON.stringify(toStV2CardPayload(card), null, 2) + '\n',
              },
            };
          }
          const basePng = store.getCardAvatarBuffer(card);
          const pngBuf = embedCardJsonIntoPng(basePng, card);
          const filename = `${sanitizeId(card.name, 'card')}.png`;
          return {
            content: [{ type: 'text', text: `exported:${filename}` }],
            structuredContent: {
              kind: 'card_png',
              filename,
              mimeType: 'image/png',
              base64Content: pngBuf.toString('base64'),
            },
          };
        }

        if (kind === 'worldbook_json') {
          const targetWbId = typeof args.worldbookId === 'string' ? args.worldbookId.trim() : '';
          const wb = targetWbId ? store.getWorldbook(targetWbId) : null;
          if (!wb) throw new Error('未找到可导出的世界书');
          const filename = `${sanitizeId(wb.name, 'worldbook')}.worldbook.json`;
          return {
            content: [{ type: 'text', text: `exported:${filename}` }],
            structuredContent: {
              kind: 'worldbook_json',
              filename,
              mimeType: 'application/json;charset=utf-8',
              content: JSON.stringify(exportWorldbookToStJson(wb), null, 2) + '\n',
            },
          };
        }

        if (kind === 'preset_native_json' || kind === 'preset_st_json') {
          const cfg = store.getConfig();
          const targetPresetId =
            (typeof args.presetId === 'string' && args.presetId.trim()) ||
            camp?.presetId ||
            cfg.activePresetId ||
            '';
          const preset = targetPresetId ? store.getPreset(targetPresetId) : null;
          if (!preset) throw new Error('未找到可导出的预设');
          const obj =
            kind === 'preset_st_json'
              ? exportPresetToStJson(preset)
              : exportPresetToNativeJson(preset);
          const suffix = kind === 'preset_st_json' ? 'st-preset' : 'agytavern-preset';
          const filename = `${sanitizeId(preset.name, 'preset')}.${suffix}.json`;
          return {
            content: [{ type: 'text', text: `exported:${filename}` }],
            structuredContent: {
              kind,
              filename,
              mimeType: 'application/json;charset=utf-8',
              content: JSON.stringify(obj, null, 2) + '\n',
            },
          };
        }

        throw new Error(`Unsupported export kind: ${kind}`);
      }

      case 'rp_app_check_update': {
        const updateInfo = await checkForUpdates({
          currentVersion: AGY_TAVERN_VERSION,
          rootDir: store.rootDir,
          cacheDir: store.dataDir,
          force: Boolean(args.force),
        });
        return {
          content: [{ type: 'text', text: `update:${updateInfo.status}:${updateInfo.latestVersion}` }],
          structuredContent: { updateInfo },
        };
      }

      case 'rp_app_apply_update': {
        const releaseZipUrl =
          typeof args.downloadZipUrl === 'string' ? args.downloadZipUrl.trim() : undefined;
        const result = await applySafeUpdate({
          rootDir: store.rootDir,
          releaseZipUrl,
        });
        return {
          content: [{ type: 'text', text: result.message }],
          structuredContent: { updateResult: result },
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${msg}` }],
    };
  } finally {
    release?.();
  }
}

async function main() {
  if (readerThread) {
    readSession(store, readerThread); // validate the explicit thread before opening a port
    const { startReader } = await import('./codex-reader.js');
    const reader = await startReader(store, readerThread, readReaderHtmlCached(), (action,payload) =>
      handleTool({method:'tools/call',params:{name:'rp_app_dispatch',arguments:{action,payload}}}));
    const shutdown = () => { reader.server.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.stdout.write(reader.url + '\n');
    return;
  }
  server.setRequestHandler(CallToolRequestSchema,handleTool);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[agy-tavern] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
