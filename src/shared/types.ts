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
  status?: TurnStatusSnapshot;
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
