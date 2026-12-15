export type RpMode = 'theater' | 'chat';

export interface LorebookEntry {
  uid: string;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  selective: boolean;
  order: number;
  position: 'before_char' | 'after_char' | 'in_chat';
  depth: number;
  useRegex: boolean;
}

export interface WorldbookData {
  id: string;
  name: string;
  sourcePath?: string;
  importedAt: string;
  entries: LorebookEntry[];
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
  sourcePath?: string;
  importedAt: string;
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
  /** Optional companion JS processor file inside data/presets/ (e.g. "my-preset.processor.mjs") */
  processorFile?: string;
}

export interface StoryPanel {
  key?: string;
  title: string;
  content: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}

export interface TurnStatusSnapshot {
  location?: string;
  timeOfDay?: string;
  mood?: string;
  outfit?: string;
  summary?: string;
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
  /** Open structured blocks rendered below prose (status cards, summaries, inner thoughts, etc.) */
  panels?: StoryPanel[];
  /** Originating Antigravity conversation ID for branch/fork disambiguation */
  conversationId?: string;
  /** Snapshot of campaign vars.json right after this turn committed (enables auto-rollback on Revert/Fork) */
  varsSnapshot?: Record<string, unknown>;
  starred?: boolean;
  starNote?: string;
  folded?: boolean;
}

export interface HandoffTailTurn {
  floor: number;
  arc: number;
  mode: RpMode;
  userMessage: string;
  game: string;
  comment?: string;
}

export interface CampaignMeta {
  id: string;
  name: string;
  cardId: string;
  presetId: string;
  activeWorldbookIds: string[];
  greetingIndex: number;
  userName: string;
  userPersona: string;
  mode: RpMode;
  arcNumber: number;
  keepTailTurns: number;
  warnTokenK: number;
  createdAt: string;
  updatedAt: string;
  lastCompactedAt?: string;
  compactionCount: number;
  authorsNote?: string;
  /** Optional user-pinned conversation timeline ID when viewing multiple Fork branches */
  pinnedTimelineId?: string;
  /** Last reconciled timeline head turn ID (used to trigger varsSnapshot rollback on Revert/Fork) */
  lastSyncedHeadTurnId?: string;
}

export interface GlobalConfig {
  activeCampaignId: string;
  activePresetId: string;
  fontSizePx: number;
  lineHeight: number;
  readerWidthPx: number;
  showCommentByDefault: boolean;
  showStatusBadge: boolean;
}

export interface HookRuntimeState {
  conversations: Record<
    string,
    {
      campaignId: string;
      arcNumber: number;
      injectedLoreUids: Record<string, number>;
      turnCounter: number;
      lastInjectedAt: string;
      transcriptPath?: string;
    }
  >;
}
