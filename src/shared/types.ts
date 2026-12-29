import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

declare const __AGY_TAVERN_VERSION__: string | undefined;

function resolveRuntimeVersion(): string {
  if (typeof __AGY_TAVERN_VERSION__ === 'string' && __AGY_TAVERN_VERSION__.trim()) {
    return __AGY_TAVERN_VERSION__.trim();
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../../package.json', '../../plugin.json', '../../../package.json']) {
      const fp = path.resolve(here, rel);
      if (!fs.existsSync(fp)) continue;
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (
        parsed?.name === 'agy-tavern' &&
        typeof parsed.version === 'string' &&
        parsed.version.trim()
      ) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore
  }
  return '0.0.0';
}

export const AGY_TAVERN_VERSION: string = resolveRuntimeVersion();

export type RpMode = 'theater' | 'chat';

export type CgMode = 'off' | 'suggest' | 'auto';
export type CgProviderKind = 'host-native' | 'openai-compat' | 'gemini-api';

export interface TurnCgCue {
  /** Freeform director visual note for a striking scene moment (no rigid template) */
  brief: string;
  caption?: string;
  aspectRatio?: string;
}

export interface TurnCgAsset {
  id: string;
  /** Filename inside data/campaigns/<campaignId>/cg/ (empty while queued/pending) */
  file: string;
  mimeType: string;
  caption?: string;
  prompt?: string;
  provider: CgProviderKind | 'manual';
  aspectRatio?: string;
  status: 'queued' | 'pending' | 'ready' | 'failed';
  error?: string;
  /** Target branch ID when queued/created so Sidecar auto-dispatcher knows exact branch */
  branchId?: string;
  /** User-selected text or custom instruction that initiated this CG */
  sourceSnippet?: string;
  useCardAvatarRef?: boolean;
  usePinnedRef?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface CgSecrets {
  openaiApiKey?: string;
  geminiApiKey?: string;
}

export type SelectiveLogic = 'and_any' | 'not_all' | 'not_any' | 'and_all';

export interface QueriedLoreRecord {
  key: string;
  comment: string;
  source: string;
  turnNum?: number;
  summaryOnly?: boolean;
}

export interface QueriedReferenceRecord {
  relPath: string;
  query?: string;
  turnNum?: number;
}

export type BuiltinThemeId = 'auto' | 'dark-ink' | 'warm-paper' | 'clean-light';

export interface CustomCssBundle {
  /** Shared CSS variables or rules injected into BOTH sidebar reader and inline turn-bar */
  shared?: string;
  /** Sidebar webview (reader.html) specific CSS */
  sidebar?: string;
  /** Inline post-turn bar (turn-bar.html) specific CSS */
  turnBar?: string;
}

export interface LorebookEntry {
  uid: string;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  selective: boolean;
  /** SillyTavern 4-way secondary keyword logic (default: 'and_any') */
  selectiveLogic?: SelectiveLogic;
  caseSensitive?: boolean;
  matchWholeWords?: boolean;
  /** Per-entry scan depth override (turns to look back; 0 = current input only) */
  scanDepth?: number;
  /** If true, this entry's content will not trigger additional recursion passes */
  preventRecursion?: boolean;
  /** If true, this entry cannot be triggered during recursion passes */
  excludeRecursion?: boolean;
  order: number;
  position: 'before_char' | 'after_char' | 'in_chat';
  depth: number;
  useRegex: boolean;
  /** Opaque SillyTavern fields preserved losslessly across import/export */
  stExtra?: Record<string, unknown>;
}

export interface WorldbookData {
  id: string;
  name: string;
  description?: string;
  sourcePath?: string;
  importedAt: string;
  entries: LorebookEntry[];
  /** Book-level SillyTavern metadata preserved across export */
  stMeta?: Record<string, unknown>;
}

export interface CharacterCardData {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  alternateGreetings: string[];
  messageExample: string;
  systemPrompt: string;
  postHistoryInstructions: string;
  creatorNotes: string;
  tags: string[];
  embeddedLorebook?: LorebookEntry[];
  /** Card-scoped display regex cleaners (imported from ST extensions.regex_scripts or authored) */
  postRegex?: PostRegexRule[];
  /** Optional card-scoped custom CSS bundle (exported in V2/V3 extensions.agytavern.customCss) */
  customCss?: CustomCssBundle;
  /** Opaque SillyTavern V2/V3 metadata (creator, character_version, extensions, assets, characterBookMeta) */
  stMeta?: Record<string, unknown>;
  /** Relative filename of preserved PNG portrait inside data/cards/<id>/ (e.g. "avatar.png") */
  avatarFile?: string;
  sourcePath?: string;
  importedAt: string;
}

export interface UserPersonaProfile {
  id: string;
  name: string;
  description: string;
  updatedAt: string;
}

export interface ArchiveSnapshotInfo {
  filename: string;
  createdAt: string;
  sizeBytes: number;
  preview: string;
}

export interface CampaignSessionRecord {
  conversationId: string;
  arcNumber: number;
  transcriptPath?: string;
  createdAt: string;
  lastActiveAt: string;
  firstFloor?: number | null;
  lastFloor?: number | null;
  committedCount?: number;
  totalUserTurns?: number;
  firstUserMessage?: string;
  lastSummary?: string;
  isFork?: boolean;
}

export interface TriggeredLoreRecord {
  key: string;
  comment: string;
  source: string;
  constant: boolean;
  matchedKeys: string[];
  turnNum: number;
  recursionDepth: number;
}

export interface PresetModule {
  id: string;
  name: string;
  category: string;
  content: string;
  enabled: boolean;
  placement: 'system' | 'tail';
  /** Mutually exclusive radio group name; enabling one disables siblings in the same group */
  radioGroup?: string;
}

export interface PresetQuickAction {
  id: string;
  label: string;
  prompt: string;
  description?: string;
  mode?: RpMode | 'all';
}

export interface PostExtractTagRule {
  /** XML-like tag name to extract from `game`, e.g. "summary", "background", "status", "details" */
  tag: string;
  /** Display title for the extracted side-panel block (for <details>, <summary> child overrides) */
  title: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  /** Whether to remove the matched tag block from `game` prose (default true) */
  stripFromGame?: boolean;
}

export interface PostRegexRule {
  name?: string;
  pattern: string;
  flags?: string;
  replacement: string;
  target?: 'game' | 'comment' | 'all';
}

export interface PreRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: 'always' | 'every_n_turns' | 'keyword';
  intervalTurns?: number;
  keywords?: string[];
  mode?: RpMode | 'all';
  content: string;
}

export interface PresetProfile {
  id: string;
  name: string;
  sourcePath?: string;
  importedAt: string;
  personaRolePrompt: string;
  modules: PresetModule[];
  outputContractTheater: string;
  outputContractChat: string;
  /** Optional custom heading for the turn comment box (defaults to generic "💬 导演备注") */
  commentLabel?: string;
  /** Optional custom compaction archive template overriding the default 6-dim template */
  compactionTemplate?: string;
  /** Optional preset-defined quick action buttons shown in the reader toolbar */
  quickActions?: PresetQuickAction[];
  /** Declarative pre-turn rules evaluated at PreInvocation (appended safely at tail) */
  preRules?: PreRule[];
  /** Declarative post-commit XML tag extractors turning tagged blocks into collapsible panels */
  postExtractTags?: PostExtractTagRule[];
  /** Declarative post-commit regex cleaners */
  postRegex?: PostRegexRule[];
  /** Optional companion JS processor file inside data/presets/<id>/ (e.g. "processor.mjs") */
  processorFile?: string;
  /** Optional preset-scoped custom CSS bundle */
  customCss?: CustomCssBundle;
  /** Opaque SillyTavern preset metadata preserved for inspection/export */
  stMeta?: Record<string, unknown>;
}

export interface StoryPanel {
  key?: string;
  title: string;
  content: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  /** When true (requires `key`), persist in branch state and auto-inherit across subsequent turns */
  persist?: boolean;
}

export interface PanelEditOp {
  /** Exact substring in the existing panel content to replace (use "" to append at the end) */
  target: string;
  /** Replacement text (use "" to delete target) */
  replacement: string;
}

export interface PanelPatch {
  /** Stable panel key targeting an existing persisted/ancestor panel (or creating a new one with `title` + `content`) */
  key: string;
  /** Optional updated display title (or initial title when creating a new persisted panel via patch) */
  title?: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  /** Set true to remove and stop persisting this panel from this turn onward */
  remove?: boolean;
  /** Full content replacement shorthand for an existing persisted panel */
  content?: string;
  /** Exact substring replacements applied sequentially (same semantics as native edit_file; never fuzzy-deletes sections) */
  edits?: PanelEditOp[];
}

export interface PersistedPanelRecord {
  key: string;
  title: string;
  content: string;
  collapsible: boolean;
  defaultCollapsed: boolean;
  updatedFloor?: number;
}

export interface TurnStatusSnapshot {
  location?: string;
  timeOfDay?: string;
  mood?: string;
  outfit?: string;
  summary?: string;
}

export interface StoryTurnRevision {
  id: string;
  timestamp: string;
  game: string;
  comment: string;
  options: string[];
  status?: TurnStatusSnapshot;
  tags?: Record<string, string>;
  hud?: Record<string, string>;
  panels?: StoryPanel[];
  amendMode?: 'replace' | 'splice';
  amendAnchor?: string;
  amendInstruction?: string;
  revisionNumber: number;
}

export interface StoryTurn {
  id: string;
  floor: number;
  arc: number;
  timestamp: string;
  mode: RpMode;
  userMessage: string;
  game: string;
  options: string[];
  comment: string;
  commentLabel?: string;
  status?: TurnStatusSnapshot;
  /** Open key-value header badges (e.g. { "地点": "...", "好感": "72" }) */
  tags?: Record<string, string>;
  /** Persistent incremental live HUD snapshot interpolated into persisted panels via `{{hud.<key>}}` */
  hud?: Record<string, string>;
  /** Open structured blocks rendered below prose (status cards, summaries, inner thoughts, etc.) */
  panels?: StoryPanel[];
  /** Codex host identity is independent of story floors, including revisions. */
  codex?: { threadId: string; turnId: string; callId: string };
  /** Originating conversation ID for branch/fork disambiguation */
  conversationId?: string;
  /** Branch ID within campaign branches.json */
  branchId?: string;
  /** Parent turn ID forming the story DAG across forks & compactions */
  parentTurnId?: string;
  /** Snapshot of branch vars.json right after this turn committed (enables auto-rollback on Revert/Fork) */
  varsSnapshot?: Record<string, unknown>;
  /** If set, this turn non-destructively amends (supersedes) the referenced turn ID on this timeline */
  amendsTurnId?: string;
  /** 'replace' for full-floor rewrite; 'splice' for keeping prefix through amendAnchor + rewriting suffix */
  amendMode?: 'replace' | 'splice';
  /** Anchor phrase used for partial-floor splice amend */
  amendAnchor?: string;
  /** Preserved prefix from the original floor for Stop-hook lossless backfill on partial splice amends */
  amendPrefix?: string;
  /** Exact separator between amendPrefix and new suffix ('', '\n', or '\n\n') */
  amendJoiner?: string;
  /** User's rewrite instruction when amending (while userMessage retains the original story action) */
  amendInstruction?: string;
  /** 1-based revision number on this timeline (2+ when amended) */
  revisionNumber?: number;
  /** Non-destructive revision history populated during timeline projection (oldest v1 first) */
  previousRevisions?: StoryTurnRevision[];
  starred?: boolean;
  starNote?: string;
  folded?: boolean;
  /** Optional lightweight freeform visual cue emitted by director in rp_commit_turn */
  cgCue?: TurnCgCue;
  /** Attached scene CG assets (stored on disk under data/campaigns/<id>/cg/; never inline base64) */
  cgAssets?: TurnCgAsset[];
}

export interface HandoffTailTurn {
  floor: number;
  arc: number;
  mode: RpMode;
  userMessage: string;
  game: string;
  comment?: string;
  status?: TurnStatusSnapshot;
  tags?: Record<string, string>;
  hud?: Record<string, string>;
}

export type BranchKind = 'root' | 'compaction' | 'fork';

export interface CampaignBranch {
  /** Ordered raw turn IDs retained by a native Codex fork or revert. */
  codexTimeline?: string[];
  id: string;
  label: string;
  arcNumber: number;
  kind: BranchKind;
  parentBranchId?: string;
  forkedFromTurnId?: string;
  forkedFromFloor?: number;
  conversationId?: string;
  transcriptPath?: string;
  compactionCount: number;
  createdAt: string;
  updatedAt: string;
  lastSyncedHeadTurnId?: string;
  /** Baseline vars when this branch had 0 turns (preserved if user Reverts all the way to floor 0) */
  initialVars?: Record<string, unknown>;
  /** User-turn count when an uncommitted extension/slash write last modified vars.json */
  lastVarsWriteUserTurns?: number;
  /** ISO timestamp of the last uncommitted vars write (grace window against poll race) */
  lastVarsWriteAt?: string;
}

export interface ActiveTurnContext {
  conversationId: string;
  campaignId: string;
  branchId: string;
  arcNumber: number;
  transcriptPath?: string;
  updatedAt: string;
  /** True while this conversation's turn is actively running (PreInvocation -> Stop/commit) */
  inFlight?: boolean;
  /** When set by `/continue`, instructs rp_commit_turn to capture userMessage & prose starting from this step_index */
  captureFromStepIndex?: number;
  /** Recorded by bare `/rp` on an unbound conversation so rp_session_anchor knows whether sidebar silent-bind is allowed */
  eligibleForBind?: boolean;
}

export interface ExtensionSlashCommandSpec {
  /** Primary slash command without leading '/' (e.g. 'r') */
  name: string;
  /** Optional alias names without leading '/' (e.g. ['roll']) */
  aliases?: string[];
  /** Human-readable usage hint (e.g. '/r 1d100<=65 [行动]') */
  usage: string;
  description: string;
}

export interface ExtensionActionSpec {
  /** Action name invoked via rp_ext_call({ extension, action, args }) */
  name: string;
  description: string;
  /** Compact argument hint for AI & UI display */
  parameters?: string;
  /** Optional parameter name aliases normalized before handler execution */
  argAliases?: Record<string, string>;
}

export interface AgyExtensionManifest {
  id: string;
  name: string;
  version?: string;
  description: string;
  icon?: string;
  builtin?: boolean;
  /** Relative workspace directory for custom extensions under data/extensions/<id>/ */
  dir?: string;
  /** Optional static prompt file inside extension dir (default: prompt.md) */
  promptFile?: string;
  /** Optional ESM entry module inside extension dir (default: index.mjs) */
  entry?: string;
  slashCommands?: ExtensionSlashCommandSpec[];
  actions?: ExtensionActionSpec[];
}

export interface CampaignMeta {
  id: string;
  name: string;
  cardId: string;
  presetId: string;
  activeWorldbookIds: string[];
  /** Campaign-mounted lightweight extensions (built-in or data/extensions/<id>/) */
  activeExtensionIds?: string[];
  greetingIndex: number;
  personaId?: string;
  userName: string;
  userPersona: string;
  mode: RpMode;
  arcNumber: number;
  keepTailTurns: number;
  warnTokenK: number;
  /** Default number of recent turns scanned for dynamic worldbook triggers (default: 3) */
  loreScanDepth?: number;
  /** Maximum worldbook recursion depth (0 = disabled, default: 2) */
  loreMaxRecursion?: number;
  /** Whether to inject campaign/global taste-anchors.md into SessionStart (default: true) */
  injectTasteAnchors?: boolean;
  createdAt: string;
  updatedAt: string;
  lastCompactedAt?: string;
  compactionCount: number;
  authorsNote?: string;
  /** Currently active/selected branch ID in branches.json */
  activeBranchId?: string;
  /** Pending child branch created by compaction, waiting to be claimed by the next new conversation */
  pendingNextBranchId?: string;
  /** Optional user-pinned conversation timeline ID when viewing multiple Fork branches */
  pinnedTimelineId?: string;
  /** Last reconciled timeline head turn ID (used to trigger varsSnapshot rollback on Revert/Fork) */
  lastSyncedHeadTurnId?: string;
  /** Dedicated Art Studio conversation ID bound to this campaign (isolated from story branches) */
  artConversationId?: string;
  /** Per-campaign CG mode override (omit to inherit GlobalConfig.cgDefaultMode) */
  cgMode?: CgMode;
  /** Per-campaign CG provider override (omit to inherit GlobalConfig.cgDefaultProvider) */
  cgProvider?: CgProviderKind;
  /** Minimum floors between automatic CG triggers (default: 4) */
  cgCooldownFloors?: number;
  /** Optional freeform art direction / style preference (empty = full LLM freedom) */
  cgStyleNote?: string;
  /** Opt-in: pass character card avatar.png as reference image (default false — characters are often improvised) */
  cgUseCardAvatarRef?: boolean;
  /** Optional generated CG pinned by user as visual reference for subsequent CGs in THIS campaign */
  cgPinnedRefAsset?: {
    file: string;
    caption?: string;
    floor?: number;
  };
}

export type OutputMode = 'chat_inline' | 'side_panel';
export type BranchSortOrder = 'recent' | 'tree' | 'floors';
export type CardSortOrder = 'recent' | 'name' | 'imported';

export interface GlobalConfig {
  activeCampaignId: string;
  activePresetId: string;
  /** Independent remembered default preset for Codex host (falls back to activePresetId when unset) */
  codexActivePresetId?: string;
  fontSizePx: number;
  lineHeight: number;
  readerWidthPx: number;
  showCommentByDefault: boolean;
  showStatusBadge: boolean;
  /** Primary display surface: 'chat_inline' streams prose in main chat + inline turn bar; 'side_panel' uses side reader */
  outputMode: OutputMode;
  /** Whether to show an inline user-only notice in chat when dynamic worldbook entries trigger (default: false) */
  showLoreTriggerNotice: boolean;
  /** Hide PreInvocation hook rows (`Hook Json PreInvocation >`) and auto-rehydration/fork notices in main chat (default: true) */
  hideHookNotices?: boolean;
  /** Max progress-gated Stop-hook auto-continuations per turn (0 = disabled, default: 6, max: 20) */
  stopContinuationLimit?: number;
  /** Preferred ordering for the campaign branch list in UI (default: 'recent') */
  branchSortOrder?: BranchSortOrder;
  /** Preferred ordering for character cards in UI (default: 'recent') */
  cardSortOrder?: CardSortOrder;
  /** Built-in visual theme preset (default: 'auto') */
  themePreset?: BuiltinThemeId;
  /** Global user custom CSS applied to sidebar & turn-bar */
  customCss?: CustomCssBundle;
  /** Master toggle for custom CSS (Safe Mode disables all custom CSS layers immediately) */
  customCssSafeMode?: boolean;
  /** Allow preset-bundled CSS (default: true) */
  allowPresetCss?: boolean;
  /** Allow character-card-bundled CSS (default: true) */
  allowCardCss?: boolean;
  /** Additional user-configured external image/font CDN origins allowed in MCP App CSP */
  allowedImageDomains?: string[];
  /** Non-blocking startup update check against GitHub Releases (default: true) */
  autoCheckUpdates?: boolean;
  /** Remembered default extensions automatically mounted onto every newly created campaign */
  defaultExtensionIds?: string[];
  /** Global default CG trigger mode ('off' | 'suggest' | 'auto', default 'off') */
  cgDefaultMode?: CgMode;
  /** Global default CG provider ('host-native' | 'openai-compat' | 'gemini-api', default 'host-native') */
  cgDefaultProvider?: CgProviderKind;
  /** Default minimum floor gap between automatic CG triggers (default: 4) */
  cgCooldownFloors?: number;
  /** Optional global default freeform style note */
  cgStyleNote?: string;
  /** Model tier for Antigravity Art Studio background conversation (default: 'flash') */
  cgArtModel?: string;
  /** External OpenAI-compatible Images API base URL (e.g. https://api.openai.com/v1) */
  cgOpenAiBaseUrl?: string;
  /** External OpenAI-compatible Images API model ID (e.g. gpt-image-1 / flux) */
  cgOpenAiModel?: string;
  /** External Gemini API base URL (default https://generativelanguage.googleapis.com) */
  cgGeminiBaseUrl?: string;
  /** External Gemini Image model ID (e.g. gemini-2.5-flash-image) */
  cgGeminiModel?: string;
}

export interface ConversationHookState {
  campaignId: string;
  arcNumber: number;
  injectedLoreUids: Record<string, number>;
  triggeredLoreLog?: TriggeredLoreRecord[];
  queriedLoreLog?: QueriedLoreRecord[];
  queriedReferencesLog?: QueriedReferenceRecord[];
  turnCounter: number;
  lastInjectedAt: string;
  transcriptPath?: string;
  /** True when the latest user turn is an active theater turn expected to finish with rp_commit_turn */
  lastTurnExpectCommit?: boolean;
  /** True when the previous turn was an /ooc discussion (enables conditional amend reminder on next turn) */
  lastTurnWasOoc?: boolean;
  /** Anchor step_index of an uncommitted theater turn being resumed via /continue */
  pendingUserStepIndex?: number;
  /** Latest USER_INPUT step_index already handled by PreInvocation (guards queued-message dequeues when invocationNum > 0) */
  lastHandledUserStepIndex?: number;
  /** Latest USER_INPUT step_index for which Stop hook already issued an auto-commit retry */
  lastAutoCommitRetryStepIndex?: number;
  /** Number of Stop-hook continuations already issued for `lastAutoCommitRetryStepIndex` */
  lastAutoCommitRetryCount?: number;
  /** Tool-step count observed after `lastAutoCommitRetryStepIndex` when Stop last continued */
  lastAutoCommitRetryToolCount?: number;
  /**
   * False when silently pre-bound from the right sidebar before the first user turn;
   * triggers automatic one-shot static bundle injection on Turn 1. Undefined/true = already injected.
   */
  sessionInjected?: boolean;
  /** Active transcript highestStepIndex recorded when SessionStart static bundle was injected */
  sessionInjectedAtStepIndex?: number;
  /** True once an inline `#0` rp_session_anchor card has been mounted in this conversation */
  sessionAnchored?: boolean;
  /** Checkpoint step_index for which PreInvocation last attempted post-CHECKPOINT rehydration */
  lastRehydrationAttemptCheckpointStep?: number;
  /** Consecutive rehydration attempts made for `lastRehydrationAttemptCheckpointStep` without the marker landing */
  rehydrationAttemptCount?: number;
}

export interface HookRuntimeState {
  conversations: Record<string, ConversationHookState>;
}

export interface DataIntegrityIssue {
  file: string;
  severity: 'error' | 'warn';
  message: string;
}
