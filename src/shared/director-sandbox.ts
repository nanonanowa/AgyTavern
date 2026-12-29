import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatterMarkdown } from './asset-codec.js';
import { isPathInside, type TavernStore } from './storage.js';
import type { CampaignBranch, CampaignMeta } from './types.js';

export type NativeFileToolKind = 'read' | 'write' | 'search';

export interface ParsedNativeFileToolCall {
  toolName: string;
  kind: NativeFileToolKind;
  rawPath: string;
}

export interface DirectorSandboxDecision {
  decision: 'allow' | 'deny';
  reason?: string;
  resolvedPath?: string;
}

const READ_TOOLS = new Set(['read_file', 'view_file']);
const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);
const SEARCH_TOOLS = new Set(['grep_search', 'find_by_name', 'list_dir']);

/** Workshop / Art Studio MCP tools blocked inside bound story director conversations */
export const DIRECTOR_BLOCKED_MCP_TOOLS = new Set([
  'rp_inspect_campaign_index',
  'rp_validate_data',
  'rp_cg_studio',
]);

const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const OWN_STEP_OUTPUT_REL_RE = /^\d+\/output\.txt$/;

function parseArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return {};
}

function extractPathFromArgs(args: Record<string, unknown>, kind: NativeFileToolKind): string {
  const candidates =
    kind === 'search'
      ? ['SearchPath', 'SearchDirectory', 'DirectoryPath', 'Path', 'AbsolutePath', 'path', 'dir']
      : ['Path', 'TargetFile', 'AbsolutePath', 'file_path', 'path'];

  for (const key of candidates) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  const lowerMap = new Map(Object.entries(args).map(([k, v]) => [k.toLowerCase(), v]));
  for (const key of candidates) {
    const val = lowerMap.get(key.toLowerCase());
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

/**
 * Identify native Antigravity file/search tool calls from `PreToolUse` payloads.
 */
export function extractNativeFileToolCall(toolCall?: {
  name?: string;
  args?: unknown;
}): ParsedNativeFileToolCall | null {
  if (!toolCall || typeof toolCall.name !== 'string') return null;
  const rawName = toolCall.name.trim().toLowerCase().replace(/^cortex_step_type_/, '');
  let kind: NativeFileToolKind | null = null;
  if (READ_TOOLS.has(rawName)) kind = 'read';
  else if (WRITE_TOOLS.has(rawName)) kind = 'write';
  else if (SEARCH_TOOLS.has(rawName)) kind = 'search';
  if (!kind) return null;

  const args = parseArgsObject(toolCall.args);
  const rawPath = extractPathFromArgs(args, kind);
  return { toolName: rawName, kind, rawPath };
}

/**
 * Resolve a target path through all existing symlinks cleanly even when leaf files or
 * subdirectories do not exist yet.
 */
export function resolvePathFollowingSymlinks(targetPath: string, baseDir?: string): string {
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir || process.cwd(), targetPath);

  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }

  const trailing: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(path.basename(cur));
    cur = parent;
  }
  const realAncestor = fs.realpathSync(cur);
  return path.join(realAncestor, ...trailing);
}

function realPathOrResolved(p: string): string {
  try {
    if (fs.existsSync(p)) return fs.realpathSync(p);
  } catch {
    // fallback below
  }
  return resolvePathFollowingSymlinks(p);
}

function hasHiddenPathSegmentRelative(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath).split(path.sep).join('/');
  if (!rel || rel === '.') return false;
  return rel.split('/').some((seg) => seg.startsWith('.'));
}

function collectAllowedPluginSkillDirs(store: TavernStore): string[] {
  const rawCandidates = [
    path.join(store.rootDir, 'plugin', 'skills'),
    path.join(store.rootDir, '.plugin-dist', 'agy-tavern', 'skills'),
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-tavern', 'skills'),
  ];
  const entryScript = process.argv[1];
  if (entryScript) {
    try {
      const hookDir = path.dirname(path.resolve(entryScript));
      const maybePluginRoot = path.resolve(hookDir, '..', '..');
      rawCandidates.push(path.join(maybePluginRoot, 'skills'));
    } catch {
      // ignore
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of rawCandidates) {
    if (!fs.existsSync(dir)) continue;
    const real = realPathOrResolved(dir);
    if (!seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

function isAllowedPluginSkillRead(store: TavernStore, realTarget: string): boolean {
  if (!realTarget.toLowerCase().endsWith('.md')) return false;
  for (const skillsDir of collectAllowedPluginSkillDirs(store)) {
    if (
      isPathInside(skillsDir, realTarget) &&
      !hasHiddenPathSegmentRelative(skillsDir, realTarget)
    ) {
      return true;
    }
  }
  return false;
}

function isAllowedOwnStepOutputRead(
  realTarget: string,
  conversationId?: string,
  transcriptPath?: string,
): boolean {
  const convId = (conversationId || '').trim();
  if (!convId || !SAFE_CONV_ID_RE.test(convId)) return false;

  const candidateStepsDirs: string[] = [];
  if (transcriptPath && transcriptPath.trim()) {
    try {
      const logsDir = path.dirname(path.resolve(transcriptPath));
      const sysGenDir = path.dirname(logsDir);
      const convBrainDir = path.dirname(sysGenDir);
      if (
        path.basename(logsDir) === 'logs' &&
        path.basename(sysGenDir) === '.system_generated' &&
        path.basename(convBrainDir) === convId
      ) {
        candidateStepsDirs.push(path.join(sysGenDir, 'steps'));
      }
    } catch {
      // ignore invalid transcriptPath
    }
  }
  const home = os.homedir();
  candidateStepsDirs.push(
    path.join(home, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'steps'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'steps'),
  );

  for (const dir of candidateStepsDirs) {
    const realStepsDir = realPathOrResolved(dir);
    if (!isPathInside(realStepsDir, realTarget)) continue;
    const rel = path.relative(realStepsDir, realTarget).split(path.sep).join('/');
    if (OWN_STEP_OUTPUT_REL_RE.test(rel)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate whether a bound RP director conversation is permitted to execute a native
 * file tool on `call.rawPath`.
 *
 * Security & isolation invariants:
 * - `rp-director` is strictly READ-ONLY (`write` and `search` calls are always denied;
 *   story state lives in `rp_commit_turn` -> `hud`, `panels`/`panelPatches`, `directorNotes`).
 * - Reads are restricted to:
 *   1) AgyTavern's own plugin `skills/` Markdown docs
 *   2) This conversation's OWN host-truncated `.system_generated/steps/<N>/output.txt`
 *      (never `logs/transcript.jsonl` and never another conversation's `brain/<other>/`)
 *   3) THIS campaign's mounted `worldbooks/<active>/entries/`, `cards/<cardId>/lore/`
 *      + card top-level `.md`, `data/references/`, mounted extension `prompt.md`,
 *      campaign `visual-notes.md`, and THIS branch's `archive.md`.
 * - Blocks other campaigns, other branches, `turns/`, `vars.json`, `runtime/`
 *   (including `cg-secrets.json`), `config.json`, dotfiles, and symlink escapes.
 */
export function evaluateDirectorFileAccess(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  call: ParsedNativeFileToolCall;
  cwd?: string;
  conversationId?: string;
  transcriptPath?: string;
}): DirectorSandboxDecision {
  const { store, campaign, branch, call, cwd, conversationId, transcriptPath } = params;

  if (call.kind === 'write') {
    return {
      decision: 'deny',
      reason:
        'rp-director 处于纯叙事只读模式，禁止直接修改本地文件；状态更新请通过 `rp_commit_turn`（`hud` / `panelPatches` / `directorNotes`）提交，改卡或编辑资产请切换至 `rp-studio-editor`。',
    };
  }

  if (call.kind === 'search') {
    return {
      decision: 'deny',
      reason:
        'rp-director 禁止直接扫描本地目录；检索世界书或历史楼层请使用 `rp_search_lore` / `rp_recall_floors`，读取已知路径请使用 `read_file`。',
    };
  }

  if (!call.rawPath || call.rawPath.includes('\0')) {
    return {
      decision: 'deny',
      reason: '缺少有效的读取路径参数。',
    };
  }

  let realTarget: string;
  try {
    realTarget = resolvePathFollowingSymlinks(call.rawPath, cwd || store.rootDir);
  } catch {
    return {
      decision: 'deny',
      reason: `无法解析目标路径：${call.rawPath}`,
    };
  }

  if (
    isAllowedPluginSkillRead(store, realTarget) ||
    isAllowedOwnStepOutputRead(
      realTarget,
      conversationId || branch.conversationId,
      transcriptPath || branch.transcriptPath,
    )
  ) {
    return { decision: 'allow', resolvedPath: realTarget };
  }

  const realDataDir = realPathOrResolved(store.dataDir);
  if (!isPathInside(realDataDir, realTarget)) {
    return {
      decision: 'deny',
      reason: `rp-director 仅允许读取当前剧目挂载的世界书、角色卡、参考书库与本会话截断输出（已拦截越界路径：${call.rawPath}）。`,
    };
  }

  // 1. Current branch `archive.md` (read-only)
  const realBranchDir = realPathOrResolved(store.branchDir(campaign.id, branch.id));
  if (path.resolve(realTarget) === path.resolve(path.join(realBranchDir, 'archive.md'))) {
    return { decision: 'allow', resolvedPath: realTarget };
  }

  // 2. Current campaign `visual-notes.md` (read-only)
  const realVisualNotes = realPathOrResolved(store.campaignVisualNotesPath(campaign.id));
  if (path.resolve(realTarget) === path.resolve(realVisualNotes)) {
    return { decision: 'allow', resolvedPath: realTarget };
  }

  // 3. References directory (`data/references/**`, non-hidden text files)
  const realRefsDir = realPathOrResolved(path.join(store.dataDir, 'references'));
  if (isPathInside(realRefsDir, realTarget)) {
    if (hasHiddenPathSegmentRelative(realRefsDir, realTarget)) {
      return {
        decision: 'deny',
        reason: '禁止访问参考书库中的隐藏文件或元数据。',
      };
    }
    return { decision: 'allow', resolvedPath: realTarget };
  }

  // 4. Mounted worldbooks' `entries/**` for THIS campaign only
  for (const wbId of campaign.activeWorldbookIds || []) {
    const realWbEntries = realPathOrResolved(path.join(store.worldbookDir(wbId), 'entries'));
    if (
      isPathInside(realWbEntries, realTarget) &&
      !hasHiddenPathSegmentRelative(realWbEntries, realTarget)
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  // 5. Mounted character card's `lore/**` and top-level prose `.md` files (read-only)
  if (campaign.cardId) {
    const realCardDir = realPathOrResolved(store.cardDir(campaign.cardId));
    const realCardLore = realPathOrResolved(path.join(store.cardDir(campaign.cardId), 'lore'));
    if (
      isPathInside(realCardLore, realTarget) &&
      !hasHiddenPathSegmentRelative(realCardLore, realTarget)
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
    if (
      isPathInside(realCardDir, realTarget) &&
      !hasHiddenPathSegmentRelative(realCardDir, realTarget) &&
      realTarget.toLowerCase().endsWith('.md')
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  // 6. Mounted extensions' `prompt.md` (read-only)
  for (const extId of campaign.activeExtensionIds || []) {
    const realExtPrompt = realPathOrResolved(path.join(store.extensionDir(extId), 'prompt.md'));
    if (path.resolve(realTarget) === path.resolve(realExtPrompt)) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  return {
    decision: 'deny',
    reason: `无权读取路径 \`${call.rawPath}\`。rp-director 仅可读取当前剧目挂载的世界书、角色卡设定与参考书库（禁止读取其他剧目、其他分支、turns/*.jsonl、vars.json 或 runtime 配置）。`,
  };
}

function resolveLoreMetadataFromFilePath(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  resolvedPath: string;
}): { key: string; comment: string; source: string } | null {
  const { store, campaign, resolvedPath } = params;
  if (!resolvedPath.toLowerCase().endsWith('.md') || !fs.existsSync(resolvedPath)) {
    return null;
  }

  let keyPrefix = '';
  let source = '';

  if (campaign.cardId) {
    const realCardLore = realPathOrResolved(path.join(store.cardDir(campaign.cardId), 'lore'));
    if (isPathInside(realCardLore, resolvedPath)) {
      keyPrefix = `card:${campaign.cardId}`;
      const card = store.getCard(campaign.cardId);
      source = card?.name ? `角色书(${card.name})` : `角色书(${campaign.cardId})`;
    }
  }

  if (!keyPrefix) {
    for (const wbId of campaign.activeWorldbookIds || []) {
      const realWbEntries = realPathOrResolved(path.join(store.worldbookDir(wbId), 'entries'));
      if (isPathInside(realWbEntries, resolvedPath)) {
        keyPrefix = `wb:${wbId}`;
        const wb = store.getWorldbook(wbId);
        source = wb?.name || wbId;
        break;
      }
    }
  }

  if (!keyPrefix) return null;

  try {
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const { meta } = parseFrontmatterMarkdown(raw, resolvedPath);
    const fallbackUid = path.basename(resolvedPath).replace(/\.md$/i, '');
    const uid =
      typeof meta.uid === 'string' && meta.uid.trim() ? meta.uid.trim() : fallbackUid;
    const comment =
      typeof meta.comment === 'string' && meta.comment.trim() ? meta.comment.trim() : uid;
    return {
      key: `${keyPrefix}:${uid}`,
      comment,
      source,
    };
  } catch {
    return null;
  }
}

/**
 * Transparently record lore & reference reads performed via native `read_file` so:
 * 1. `PreInvocation` never duplicate-injects worldbook entries the director already read directly.
 * 2. `/compact` pre-guide can include directly-read lore entries & reference files.
 */
export function recordDirectorNativeFileReadTelemetry(params: {
  store: TavernStore;
  conversationId: string;
  campaign: CampaignMeta;
  resolvedPath: string;
}): void {
  const { store, conversationId, campaign, resolvedPath } = params;
  const convId = (conversationId || '').trim();
  if (!convId) return;
  const convState = store.getConversationHookState(convId);
  if (!convState || convState.campaignId !== campaign.id) return;

  const turnNum = convState.turnCounter || 1;
  let mutated = false;

  const loreMeta = resolveLoreMetadataFromFilePath({ store, campaign, resolvedPath });
  if (loreMeta) {
    convState.injectedLoreUids = { ...(convState.injectedLoreUids || {}) };
    if (convState.injectedLoreUids[loreMeta.key] === undefined) {
      convState.injectedLoreUids[loreMeta.key] = turnNum;
      mutated = true;
    }
    const qLog = Array.isArray(convState.queriedLoreLog) ? [...convState.queriedLoreLog] : [];
    const existingIdx = qLog.findIndex((x) => x.key === loreMeta.key);
    if (existingIdx === -1) {
      qLog.push({
        key: loreMeta.key,
        comment: loreMeta.comment,
        source: loreMeta.source,
        turnNum,
      });
      convState.queriedLoreLog = qLog;
      mutated = true;
    } else if (qLog[existingIdx].summaryOnly) {
      qLog[existingIdx] = { ...qLog[existingIdx], summaryOnly: false, turnNum };
      convState.queriedLoreLog = qLog;
      mutated = true;
    }
  }

  const realRefsDir = realPathOrResolved(path.join(store.dataDir, 'references'));
  if (isPathInside(realRefsDir, resolvedPath)) {
    const relPath = path.relative(realRefsDir, resolvedPath).split(path.sep).join('/');
    if (relPath && !relPath.startsWith('..')) {
      const refLog = Array.isArray(convState.queriedReferencesLog)
        ? [...convState.queriedReferencesLog]
        : [];
      if (!refLog.some((r) => r.relPath === relPath)) {
        refLog.push({ relPath, turnNum });
        convState.queriedReferencesLog = refLog;
        mutated = true;
      }
    }
  }

  if (mutated) {
    store.saveConversationHookState(convId, convState);
  }
}
