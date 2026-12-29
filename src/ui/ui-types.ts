export interface ToastMsg {
  text: string;
  kind: 'info' | 'ok' | 'error';
}

declare const __AGY_TAVERN_VERSION__: string | undefined;

export const UI_CLIENT_VERSION: string =
  typeof __AGY_TAVERN_VERSION__ === 'string' && __AGY_TAVERN_VERSION__.trim()
    ? __AGY_TAVERN_VERSION__.trim()
    : '0.0.0';

export type TabKey = 'reader' | 'campaigns' | 'worldbooks' | 'persona' | 'presets' | 'settings';
export type SettingsSubTab = 'general' | 'extensions' | 'cg' | 'appearance' | 'io';

export type SelectiveLogic = 'and_any' | 'not_all' | 'not_any' | 'and_all';

export interface TimelineSummary {
  conversationId: string;
  mtimeMs: number;
  committedCount: number;
  totalUserTurns: number;
  lastFloor: number | null;
  isActive: boolean;
}

export interface StoryPanel {
  key?: string;
  title: string;
  content: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  persist?: boolean;
}

export interface TurnRevisionItem {
  id: string;
  timestamp: string;
  game: string;
  comment: string;
  options: string[];
  status?: {
    location?: string;
    timeOfDay?: string;
    mood?: string;
    outfit?: string;
    summary?: string;
  };
  tags?: Record<string, string>;
  hud?: Record<string, string>;
  panels?: StoryPanel[];
  amendMode?: 'replace' | 'splice';
  amendAnchor?: string;
  amendInstruction?: string;
  revisionNumber: number;
}

export type CgMode = 'off' | 'suggest' | 'auto';
export type CgProviderKind = 'host-native' | 'openai-compat' | 'gemini-api';

export interface TurnCgCue {
  brief: string;
  caption?: string;
  aspectRatio?: string;
}

export interface TurnCgAsset {
  id: string;
  file: string;
  mimeType: string;
  caption?: string;
  prompt?: string;
  provider: CgProviderKind | 'manual';
  aspectRatio?: string;
  status: 'queued' | 'pending' | 'ready' | 'failed';
  error?: string;
  branchId?: string;
  sourceSnippet?: string;
  useCardAvatarRef?: boolean;
  usePinnedRef?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface CgGalleryItem {
  id: string;
  floor: number;
  branchId: string;
  file: string;
  mimeType: string;
  caption?: string;
  prompt?: string;
  provider: CgProviderKind | 'manual';
  aspectRatio?: string;
  status: TurnCgAsset['status'];
  error?: string;
  createdAt: string;
  isPinnedRef?: boolean;
}

export interface CgGlobalStatus {
  defaultMode: CgMode;
  defaultProvider: CgProviderKind;
  cooldownFloors: number;
  styleNote: string;
  artModel: string;
  openaiBaseUrl: string;
  openaiModel: string;
  geminiBaseUrl: string;
  geminiModel: string;
  hasOpenAiKey: boolean;
  hasGeminiKey: boolean;
}

export interface CampaignCgInfo {
  effectiveMode: CgMode;
  effectiveProvider: CgProviderKind;
  modeOverride: CgMode | '';
  providerOverride: CgProviderKind | '';
  cooldownFloors: number;
  styleNote: string;
  useCardAvatarRef: boolean;
  hasCardAvatar: boolean;
  pinnedRefAsset: { file: string; caption?: string; floor?: number } | null;
  artConversationId: string;
  storyConversationId: string;
  visualNotes: string;
}

export interface TurnItem {
  id: string;
  floor: number;
  arc: number;
  timestamp: string;
  mode: 'theater' | 'chat';
  userMessage: string;
  game: string;
  options: string[];
  comment: string;
  commentLabel?: string;
  status?: {
    location?: string;
    timeOfDay?: string;
    mood?: string;
    outfit?: string;
    summary?: string;
  };
  tags?: Record<string, string>;
  hud?: Record<string, string>;
  panels?: StoryPanel[];
  amendsTurnId?: string;
  amendMode?: 'replace' | 'splice';
  amendAnchor?: string;
  amendInstruction?: string;
  revisionNumber?: number;
  previousRevisions?: TurnRevisionItem[];
  starred?: boolean;
  starNote?: string;
  folded?: boolean;
  cgCue?: TurnCgCue;
  cgAssets?: TurnCgAsset[];
}

export interface PresetModule {
  id: string;
  name: string;
  category: string;
  content: string;
  enabled: boolean;
  placement: 'system' | 'tail';
  radioGroup?: string;
}

export interface PresetQuickAction {
  id: string;
  label: string;
  prompt: string;
  description?: string;
  mode?: 'theater' | 'chat' | 'all';
}

export interface LorebookEntry {
  uid: string;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  selective?: boolean;
  selectiveLogic?: SelectiveLogic;
  caseSensitive?: boolean;
  matchWholeWords?: boolean;
  scanDepth?: number;
  preventRecursion?: boolean;
  excludeRecursion?: boolean;
  order: number;
  position: 'before_char' | 'after_char' | 'in_chat' | string;
  depth?: number;
  useRegex?: boolean;
}

export interface CustomCssBundle {
  shared?: string;
  sidebar?: string;
  turnBar?: string;
}

export type BuiltinThemeId = 'auto' | 'dark-ink' | 'warm-paper' | 'clean-light';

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

export interface UpdateCheckInfo {
  status: 'update_available' | 'up_to_date' | 'offline';
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseNotes: string;
  downloadZipUrl?: string;
  publishedAt?: string;
  checkedAt: string;
  installMode: 'git' | 'prebuilt';
  error?: string;
}

export interface ResolvedCustomCssPayload {
  themePreset: BuiltinThemeId;
  safeMode: boolean;
  presetCss: string;
  cardCss: string;
  globalCss: string;
  hasAnyCustomCss: boolean;
}

export interface FullCardAsset {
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
  postRegex?: Array<{ name?: string; pattern: string; flags?: string; replacement: string }>;
  customCss?: CustomCssBundle;
  avatarFile?: string;
  avatarDataUrl?: string | null;
}

export interface FullWorldbookAsset {
  id: string;
  name: string;
  description?: string;
  entries: LorebookEntry[];
}

export interface FullPresetAsset {
  id: string;
  name: string;
  personaRolePrompt: string;
  modules: PresetModule[];
  outputContractTheater: string;
  outputContractChat: string;
  commentLabel?: string;
  compactionTemplate?: string;
  quickActions?: PresetQuickAction[];
  preRules?: Array<{ id: string; name: string; enabled: boolean; trigger: string; content: string }>;
  postExtractTags?: Array<{ tag: string; title: string; defaultCollapsed?: boolean }>;
  postRegex?: Array<{ name?: string; pattern: string; flags?: string; replacement: string }>;
  processorFile?: string;
  customCss?: CustomCssBundle;
}

export type InspectorState =
  | { kind: 'card'; data: FullCardAsset }
  | { kind: 'worldbook'; data: FullWorldbookAsset }
  | { kind: 'preset'; data: FullPresetAsset };

export interface UserPersonaProfile {
  id: string;
  name: string;
  description: string;
  updatedAt: string;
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

export interface ArchiveSnapshotInfo {
  filename: string;
  createdAt: string;
  sizeBytes: number;
  preview: string;
}

export interface DataWarningItem {
  file: string;
  severity: 'error' | 'warn';
  message: string;
}

export interface CampaignSessionItem {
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

export interface BranchSummary {
  id: string;
  label: string;
  arcNumber: number;
  kind: 'root' | 'compaction' | 'fork';
  parentBranchId?: string;
  forkedFromTurnId?: string;
  forkedFromFloor?: number;
  conversationId?: string;
  depth: number;
  turnCount: number;
  firstFloor: number | null;
  lastFloor: number | null;
  totalUserTurns: number;
  hasArchive: boolean;
  hasDraft: boolean;
  isActive: boolean;
  isPendingNext: boolean;
  lastActiveAt: string;
  lastSummary?: string;
}

export interface ActiveBranchInfo {
  id: string;
  label: string;
  arcNumber: number;
  kind: 'root' | 'compaction' | 'fork';
  parentBranchId?: string;
  forkedFromFloor?: number;
  conversationId?: string;
  compactionCount: number;
}

export interface StudioState {
  codexReader?: boolean;
  agySidecar?: boolean;
  isArtStudioConversation?: boolean;
  cgStatus?: CgGlobalStatus;
  campaignCg?: CampaignCgInfo | null;
  cgGallery?: CgGalleryItem[];
  config: {
    activeCampaignId: string;
    activePresetId: string;
    codexActivePresetId?: string;
    fontSizePx: number;
    lineHeight: number;
    readerWidthPx?: number;
    showCommentByDefault?: boolean;
    showStatusBadge?: boolean;
    outputMode?: 'chat_inline' | 'side_panel';
    showLoreTriggerNotice?: boolean;
    hideHookNotices?: boolean;
    stopContinuationLimit?: number;
    branchSortOrder?: 'recent' | 'tree' | 'floors';
    cardSortOrder?: 'recent' | 'name' | 'imported';
    themePreset?: BuiltinThemeId;
    customCss?: CustomCssBundle;
    customCssSafeMode?: boolean;
    allowPresetCss?: boolean;
    allowCardCss?: boolean;
    allowedImageDomains?: string[];
    autoCheckUpdates?: boolean;
    defaultExtensionIds?: string[];
  };
  campaigns: Array<{
    id: string;
    name: string;
    cardId: string;
    arcNumber: number;
    compactionCount?: number;
    turnCount?: number;
    hasBoundConversation?: boolean;
    boundConversationId?: string;
    mode: 'theater' | 'chat';
    updatedAt?: string;
    lastActiveAt?: string;
  }>;
  activeCampaign: {
    id: string;
    name: string;
    cardId: string;
    presetId: string;
    activeWorldbookIds: string[];
    activeExtensionIds?: string[];
    greetingIndex: number;
    personaId?: string;
    userName: string;
    userPersona: string;
    mode: 'theater' | 'chat';
    arcNumber: number;
    keepTailTurns: number;
    warnTokenK: number;
    loreScanDepth?: number;
    loreMaxRecursion?: number;
    injectTasteAnchors?: boolean;
    compactionCount: number;
    lastCompactedAt?: string;
    authorsNote?: string;
    pinnedTimelineId?: string;
    activeBranchId?: string;
    pendingNextBranchId?: string;
  } | null;
  activeBranch?: ActiveBranchInfo | null;
  branches?: BranchSummary[];
  liveTurnEvent?: {
    campaignId: string;
    branchId: string;
    conversationId?: string;
    updatedAt: string;
  } | null;
  foregroundConversation?: {
    conversationId: string;
    campaignId: string;
    branchId?: string;
    bindable: boolean;
    sessionInjected: boolean;
    isArtStudio?: boolean;
  } | null;
  silentBound?: boolean;
  activeCard: {
    id: string;
    name: string;
    firstMessage: string;
    alternateGreetings: string[];
    avatarKey?: string;
    avatarDataUrl?: string | null;
  } | null;
  activePreset: {
    id: string;
    name: string;
    modules: PresetModule[];
    commentLabel?: string;
    compactionTemplate?: string;
    quickActions?: PresetQuickAction[];
    processorFile?: string;
  } | null;
  cards: Array<{
    id: string;
    name: string;
    tags?: string[];
    embeddedLoreCount: number;
    greetingsCount: number;
    avatarKey?: string;
    avatarDataUrl?: string | null;
    importedAt?: string;
  }>;
  worldbooks: Array<{ id: string; name: string; entryCount: number }>;
  extensions?: Array<{
    id: string;
    name: string;
    version?: string;
    description: string;
    icon?: string;
    builtin?: boolean;
    dir?: string;
    slashCommands?: Array<{
      name: string;
      aliases?: string[];
      usage: string;
      description: string;
    }>;
    actions?: Array<{
      name: string;
      description: string;
      parameters?: string;
    }>;
  }>;
  presets: Array<{
    id: string;
    name: string;
    modules: PresetModule[];
    commentLabel?: string;
    processorFile?: string;
  }>;
  personas?: UserPersonaProfile[];
  triggeredLore?: TriggeredLoreRecord[];
  archiveSnapshots?: ArchiveSnapshotInfo[];
  tasteAnchors?: {
    global: string;
    card?: string;
    cardPreset?: string;
    campaign: string;
    cardId?: string;
    cardName?: string;
    presetId?: string;
    presetName?: string;
    cardPresetMap?: Record<string, string>;
  };
  dataWarnings?: DataWarningItem[];
  archivedTotalCount?: number;
  arcNumbers: number[];
  priorArcTurns?: TurnItem[];
  currentArcTurns: TurnItem[];
  storedArcTurnCount?: number;
  timelines?: TimelineSummary[];
  campaignSessions?: CampaignSessionItem[];
  activeTimelineId?: string | null;
  totalFloorCount: number;
  archivedTurnsPreview: TurnItem[];
  archive: string;
  archiveDraft: string;
  handoffTail: Array<{ floor: number; arc: number; userMessage: string; game: string }>;
  estimatedArcTokens: number;
  liveTelemetry?: {
    realContextTokens: number;
    promptTokens: number;
    lastInputTokens: number;
    lastCacheReadTokens: number;
    lastOutputTokens: number;
    cacheHitRatePct: number | null;
    totalUserTurns: number;
    model: string;
  } | null;
  campaignVars?: Record<string, unknown>;
  sixDimTemplate: string;
  stCatalog: {
    stRoot: string | null;
    cards: Array<{ name: string; relPath: string }>;
    worldbooks: Array<{ name: string; relPath: string }>;
    presets: Array<{ name: string; relPath: string }>;
    chats?: Array<{ name: string; characterDir: string; relPath: string }>;
  };
  focusTab?: TabKey;
  toast?: string;
  serverVersion?: string;
  stateVersion?: string;
  resolvedCss?: ResolvedCustomCssPayload;
  effectiveAllowedImageDomains?: string[];
  hostThemePlugin?: HostThemePluginStatus;
}

export interface McpToolResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export type CallToolFn = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<McpToolResult | null>;

export type RequestConfirmFn = (key: string, onConfirmed: () => void) => void;
export type ShowToastFn = (text: string, kind?: 'info' | 'ok' | 'error') => void;
export type CopyTextFn = (text: string, okMsg?: string) => Promise<void>;
export type SendToChatFn = (text: string) => Promise<void>;

export function isStudioState(val: unknown): val is StudioState {
  if (!val || typeof val !== 'object') return false;
  const rec = val as Record<string, unknown>;
  return typeof rec.config === 'object' && rec.config !== null && Array.isArray(rec.campaigns);
}

export function substituteGreetingMacros(text: string, userName?: string, charName?: string): string {
  const u = (userName || 'User').trim() || 'User';
  const c = (charName || '').trim();
  return text
    .replace(/\{\{user\}\}/gi, u)
    .replace(/\{\{char\}\}/gi, c || '{{char}}');
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortTime(iso: string | undefined): string {
  if (!iso) return '';
  return iso.replace('T', ' ').slice(0, 16);
}

/**
 * Normalize legacy `/rp-compact`-era branch labels on single-arc campaigns so users
 * don't see confusing `· 第 1 段` suffixes everywhere while preserving legacy multi-arc
 * (`第 2 段+`) labels and custom user-renamed branch names.
 */
export function formatBranchLabel(
  label?: string,
  arcNumber = 1,
  hasMultiArc = false,
): string {
  const raw = (label || '').trim();
  const multi = hasMultiArc || arcNumber > 1;
  if (!raw) return multi ? `主线 · 第 ${arcNumber} 段` : '主线';
  if (multi) return raw;
  const cleaned = raw
    .replace(/\s*·\s*第\s*1\s*段(?=\s*[）)]|$)/g, '')
    .replace(/（\s*第\s*1\s*段(?:新开)?\s*）/g, '')
    .trim();
  return cleaned || '主线';
}

export function triggerBlobDownload(blob: Blob, filename: string): boolean {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  } catch {
    return false;
  }
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const binary = window.atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
