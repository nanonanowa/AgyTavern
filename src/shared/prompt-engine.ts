import type {
  CampaignBranch,
  CampaignMeta,
  CharacterCardData,
  HandoffTailTurn,
  LorebookEntry,
  OutputMode,
  PresetProfile,
  RpMode,
  StoryTurn,
  TriggeredLoreRecord,
  WorldbookData,
} from './types.js';
import {
  collectAllLoreEntriesAnnotated,
  evaluateSelectiveLogic,
  matchesLoreKeyword,
  scanTriggeredLoreAdvanced,
} from './lore-engine.js';
import { CHECKPOINT_REHYDRATION_MARKER } from './telemetry.js';
import {
  DIRECTOR_NOTES_VAR_KEY,
  formatDirectorNotesForRehydration,
  formatPersistedPanelsForRehydration,
  PERSISTED_PANELS_VAR_KEY,
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
} from './panel-ledger.js';
import {
  formatLiveHudForRehydration,
  LIVE_HUD_VAR_KEY,
  readLiveHudFromVars,
} from './hud-state.js';

export const SIX_DIM_ARCHIVE_TEMPLATE = [
  '【世界观基线、OOC 协商共识与 Taste 约束】（长期常驻，只做冲突覆写与增量合并，严禁抽象稀释）',
  '本局定调的世界观规则、主角与配角自由定制的人设边界（含明确删掉的设定）、用户中途确认的剧情方向/保留的延后方案、文风节奏偏好与具体点名的雷点反例。',
  '',
  '【当前场景、衣着与实时状态快照】（每次 compact 覆写为最新实时状态）',
  '当前时间/地点/在场人物、角色衣着与外在细节、身体/精神与特殊状态、当前生效中的关键规则或场景机制。',
  '',
  '【关键道具、契约与规则账本】（动态合并，已失效及时销项）',
  '按条目记录：物品或约定名 → 当前持有者/藏匿位置 → 绑定条件、生效规则、时限与违约后果。',
  '',
  '【角色表里状态、隐性动机与信息差边界】（严禁越界剧透！）',
  '逐个核心角色列出：表面态度与日常人设 / 隐藏动机、真实盘算与心理防线变化 / 信息差边界（明确写清谁知道什么、谁绝不知道什么）。',
  '',
  '【长线暗线与未决伏笔】（动态账本，自动销项）',
  '仅保留尚未回收的悬念、矛盾点、外部变数与玩家要求留权的全局大开关；已揭晓的自动销项并归入年表。',
  '',
  '【分段剧情年表】（分层滚动）',
  '早期压缩段浓缩为每段 100~150 字核心脉络，本次压缩追加 300~500 字具体事件链（只记硬事实、关键对话与因果转折，不写抽象套话；若在场景中途触发压缩，需原样保留当前未完动作与对话断点的精确状态）。',
].join('\n');

const VOLATILE_STATIC_MACROS_RE =
  /\{\{(?:time|date|weekday|isotime|isodate|idle_duration|time_UTC[+-]?\d*)\}\}/gi;

/**
 * Strip per-minute/per-day volatile SillyTavern clock macros from static prefix
 * chunks so prefix caching never silently invalidates across turns or restarts.
 */
export function stripVolatileMacrosForStaticPrefix(text: string): string {
  return String(text || '').replace(VOLATILE_STATIC_MACROS_RE, '');
}

export function substituteBasicMacros(
  text: string,
  vars: { user: string; char: string },
  opts: { stripVolatileClockMacros?: boolean } = {},
): string {
  let out = String(text || '')
    .replace(/\{\{user\}\}/gi, vars.user)
    .replace(/\{\{char\}\}/gi, vars.char);
  if (opts.stripVolatileClockMacros) {
    out = stripVolatileMacrosForStaticPrefix(out);
  }
  return out;
}

export function collectAllLoreEntries(
  card: CharacterCardData | null,
  worldbooks: WorldbookData[],
): Array<{ key: string; entry: LorebookEntry }> {
  return collectAllLoreEntriesAnnotated(card, worldbooks).map(({ key, entry }) => ({
    key,
    entry,
  }));
}

export function scanTriggeredLore(
  allEntries: Array<{ key: string; entry: LorebookEntry }>,
  scanText: string,
  alreadyInjectedKeys: Set<string>,
): Array<{ key: string; entry: LorebookEntry }> {
  if (!scanText.trim()) return [];
  const triggered: Array<{ key: string; entry: LorebookEntry }> = [];
  for (const item of allEntries) {
    if (!item.entry.enabled || item.entry.constant) continue;
    if (alreadyInjectedKeys.has(item.key)) continue;
    if (item.entry.keys.length === 0) continue;

    const matchOpts = {
      useRegex: item.entry.useRegex,
      caseSensitive: item.entry.caseSensitive,
      matchWholeWords: item.entry.matchWholeWords,
    };
    const primaryHit = item.entry.keys.some((k) => matchesLoreKeyword(scanText, k, matchOpts));
    if (!primaryHit) continue;

    if (!evaluateSelectiveLogic(item.entry, scanText)) continue;
    triggered.push(item);
  }
  return triggered;
}

function splitOversizedLineByUtf8Bytes(line: string, maxBytes: number): string[] {
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return [line];
  const parts: string[] = [];
  let rest = line;
  while (rest.length > 0) {
    if (Buffer.byteLength(rest, 'utf8') <= maxBytes) {
      parts.push(rest);
      break;
    }
    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(rest.slice(0, mid), 'utf8') <= maxBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    let cut = lo;
    if (cut > 1 && rest.charCodeAt(cut - 1) >= 0xd800 && rest.charCodeAt(cut - 1) <= 0xdbff) {
      cut -= 1;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return parts;
}

/**
 * Split long injected text into byte-safe chunks (<20KB) so Antigravity hook
 * step limits never silently truncate startup lore/tail turns.
 */
export function splitIntoHookChunks(text: string, maxBytes = 18000): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return [clean];

  const paragraphs = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let buf = '';

  for (const para of paragraphs) {
    const candidate = buf ? `${buf}\n\n${para}` : para;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      buf = candidate;
    } else {
      if (buf) chunks.push(buf);
      if (Buffer.byteLength(para, 'utf8') <= maxBytes) {
        buf = para;
      } else {
        // Fallback split by line (and by UTF-8 byte boundary if a single line itself exceeds maxBytes)
        let lineBuf = '';
        for (const line of para.split('\n')) {
          const cand = lineBuf ? `${lineBuf}\n${line}` : line;
          if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
            lineBuf = cand;
          } else {
            if (lineBuf) chunks.push(lineBuf);
            if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
              lineBuf = line;
            } else {
              const hardParts = splitOversizedLineByUtf8Bytes(line, maxBytes);
              for (let i = 0; i < hardParts.length - 1; i += 1) {
                chunks.push(hardParts[i]);
              }
              lineBuf = hardParts[hardParts.length - 1] || '';
            }
          }
        }
        buf = lineBuf;
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

const MAX_PROMPT_VARS_CHARS = 6000;

/**
 * Filter out `_`-prefixed extension internal runtime keys (such as `_dice`)
 * before injecting `vars.json` into SessionStart or post-`/compact` rehydration.
 */
export function filterPromptVisibleCampaignVars(
  campaignVars?: Record<string, unknown>,
): Record<string, unknown> {
  if (!campaignVars || typeof campaignVars !== 'object' || Array.isArray(campaignVars)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(campaignVars)) {
    if (!k.startsWith('_')) {
      out[k] = v;
    }
  }
  return out;
}

export function buildSessionStartSections(params: {
  host?: 'agy' | 'codex';
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  campaignVars?: Record<string, unknown>;
  tasteAnchors?: string;
  outputMode?: OutputMode;
  branch?: CampaignBranch | null;
  includeOpeningGreeting?: boolean;
}): {
  sections: string[];
  constantKeys: string[];
  constantRecords: TriggeredLoreRecord[];
} {
  const {
    campaign,
    card,
    preset,
    worldbooks,
    archiveMarkdown,
    handoffTail,
    campaignVars,
    tasteAnchors,
    branch,
    includeOpeningGreeting = true,
  } = params;
  const effectiveArc = branch?.arcNumber ?? campaign.arcNumber;
  const effectiveCompactions = branch?.compactionCount ?? campaign.compactionCount;
  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars, { stripVolatileClockMacros: true });

  const allLore = collectAllLoreEntriesAnnotated(card, worldbooks);
  const constantEntries = allLore.filter((x) => x.entry.constant);
  const constantBefore = constantEntries.filter((x) => x.entry.position === 'before_char');
  const constantAfter = constantEntries.filter((x) => x.entry.position !== 'before_char');

  const sections: string[] = [];
  sections.push(
    `[AgyTavern · 当前剧目：${campaign.name} | 第 ${effectiveArc} 段 | id:${campaign.id}${
      branch ? ` | 分支:${branch.id}` : ''
    } | 预设：${preset?.name || '默认'} | 用户：${vars.user} | 角色：${vars.char}]`,
  );

  const effectivePersonaPrompt =
    preset?.personaRolePrompt?.trim() ||
    [
      '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
      '请严格以本会话提供的角色设定、世界观资料、压缩档案、近期剧情和下方激活的写作规则为准进行创作。',
      '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
    ].join('\n');
  sections.push(sub(effectivePersonaPrompt));

  if (preset) {
    const sysMods = preset.modules.filter((m) => m.enabled && m.placement === 'system');
    if (sysMods.length > 0) {
      sections.push(
        '## 常驻写作、人设与输出规范\n' +
          sysMods.map((m) => `### ${m.name}\n${sub(m.content)}`).join('\n\n'),
      );
    }
  }

  const cleanedTheaterContract = (preset?.outputContractTheater || '')
    .split(/\r?\n/)
    .filter((line) => !/写入\s*`?rp_commit_turn`?\s*的\s*`?game`?\s*字段/.test(line))
    .join('\n')
    .trim();
  const contracts = [cleanedTheaterContract, preset?.outputContractChat || '']
    .filter(Boolean)
    .map(sub);
  contracts.push(
    [
      '【当前输出通道：主对话框逐字流式（最高优先级，覆盖旧酒馆 XML/JSON 标签要求）】',
      '- 正文模式下，请直接在主聊天框逐字流式输出**纯净自然排版**的主剧情正文，**严禁输出 `<game>`、`</game>`、`<options>`、`<comment>` 等旧酒馆 XML 外壳标签**，也不要把正文隐藏到工具参数里。',
      ...(params.host === 'codex' ? [
        '- 在同一条可见消息中写完正文，随即调用一次 `rp_commit_turn` 提交选项、摘要、标签、`hud`、面板补丁（`panelPatches`）与可选幕后手记（`directorNotes`）等元数据，不要重复传入正文或玩家输入。持久面板首次提交 `key` 和 `persist: true`（高频变动数值写成 `{{hud.<key>}}` 并通过 `hud` 增量更新；低频结构增删传 `panelPatches: [{ key, edits: [{ target, replacement }] }]`）。',
        '- 归档成功即结束本轮，无需额外回复。归档失败时如实告知玩家。',
      ] : [
        '- 正文写完后（**正文段末与末尾严禁写 `✦`**），**必须在同一次响应内立即附带调用一次** `mcp_agy-tavern_agy-tavern_rp_commit_turn`（即 `rp_commit_turn`）仅提交元数据（按当前预设契约按需填写 `options`、`comment`、`status`、`tags`、`hud`、`panels`/`panelPatches`、可选私密 `directorNotes`/`directorNoteEdits` 等，**无需重复传入 `game`**；长期账本/状态栏面板首轮带 `key` + `persist: true` 传一次模板，高频数值在模板内写 `{{hud.<key>|默认值}}` 并通过 `hud` 增量更新，低频结构变动用 `panelPatches: [{ key, edits: [{ target, replacement }] }]` 精确替换，无变化直接省略自动继承；**不要写“本轮正文已完成，以下提交元数据”等预告语**）。',
        '- 提交后本轮将自动结束（若宿主未自动结束，仅输出单个 `✦` 结束本轮，不要再输出任何正文、总结或道歉）。',
      ]),
      '- 用户若以 `/ooc ...` 发言，表示单轮临时场外讨论（直接自然回复，无需调用 `rp_commit_turn`，下一轮自动恢复剧场）。',
    ].join('\n'),
  );
  sections.push('## 输出与模式契约\n' + contracts.join('\n\n'));

  if (preset?.compactionTemplate?.trim()) {
    sections.push(
      '## 本预设专属压缩规范（压缩上下文时遵循）\n' +
        sub(preset.compactionTemplate.trim()),
    );
  }

  if (campaign.userPersona.trim()) {
    sections.push(`## 用户人设（${vars.user}）\n${sub(campaign.userPersona)}`);
  }

  if (tasteAnchors?.trim() && campaign.injectTasteAnchors !== false) {
    sections.push(`## 玩家口味与文风锚点（Taste Anchors）\n${sub(tasteAnchors.trim())}`);
  }

  if (constantBefore.length > 0) {
    sections.push(
      '## 常驻世界观设定（前置）\n' +
        constantBefore
          .map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`)
          .join('\n\n'),
    );
  }

  if (card) {
    const cardParts: string[] = [`## 角色卡：${card.name}`];
    if (card.systemPrompt) cardParts.push(`### 卡片系统说明\n${sub(card.systemPrompt)}`);
    if (card.description) cardParts.push(`### 角色描述\n${sub(card.description)}`);
    if (card.personality) cardParts.push(`### 性格特征\n${sub(card.personality)}`);
    if (card.scenario) cardParts.push(`### 背景与场景\n${sub(card.scenario)}`);
    if (card.messageExample) cardParts.push(`### 对话范例\n${sub(card.messageExample)}`);
    sections.push(cardParts.join('\n\n'));
  }

  if (constantAfter.length > 0) {
    sections.push(
      '## 常驻世界观设定（后置）\n' +
        constantAfter
          .map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`)
          .join('\n\n'),
    );
  }

  if (archiveMarkdown.trim()) {
    sections.push(
      `## 活态导演压缩档案（截至第 ${Math.max(1, effectiveCompactions || effectiveArc - 1)} 次压缩归档）\n` +
        '以下为本局已归档的硬事实、角色信息差边界与设定账本，请严格遵循；如需查阅某历史原楼层原文，请调用 `rp_recall_floors` 工具：\n\n' +
        archiveMarkdown.trim(),
    );
  }

  const visibleVars = filterPromptVisibleCampaignVars(campaignVars);
  if (Object.keys(visibleVars).length > 0) {
    let serializedVars = JSON.stringify(visibleVars, null, 2);
    if (serializedVars.length > MAX_PROMPT_VARS_CHARS) {
      serializedVars =
        serializedVars.slice(0, MAX_PROMPT_VARS_CHARS - 40) +
        '\n…[变量内容较长，其余字段已省略]';
    }
    sections.push(
      '## 当前持久化状态变量（Campaign Vars）\n```json\n' +
        serializedVars +
        '\n```',
    );
  }

  const liveHud = readLiveHudFromVars(campaignVars);
  if (Object.keys(liveHud).length > 0) {
    const renderedHud = formatLiveHudForRehydration(liveHud);
    if (renderedHud) {
      sections.push(renderedHud);
    }
  }

  const persistedPanels = readPersistedPanelsFromVars(campaignVars);
  if (persistedPanels.length > 0) {
    const renderedPersisted = formatPersistedPanelsForRehydration(persistedPanels);
    if (renderedPersisted) {
      sections.push(renderedPersisted);
    }
  }

  const directorNotes = readDirectorNotesFromVars(campaignVars);
  if (directorNotes) {
    const renderedNotes = formatDirectorNotesForRehydration(sub(directorNotes));
    if (renderedNotes) {
      sections.push(renderedNotes);
    }
  }

  // Opening Scene (#0)
  const greeting =
    includeOpeningGreeting && card
      ? campaign.greetingIndex > 0 && card.alternateGreetings[campaign.greetingIndex - 1]
        ? card.alternateGreetings[campaign.greetingIndex - 1]
        : card.firstMessage || ''
      : '';
  if (greeting.trim()) {
    sections.push(
      `## #0 开场白（已向 ${vars.user} 展示）\n${sub(greeting.trim())}`,
    );
  }

  // Handoff tail turns from previous compacted segment (preserves exact prose cadence!)
  if (handoffTail.length > 0) {
    const tailText = handoffTail
      .map((t) => {
        const blocks = [`### 第 #${t.floor} 楼（第 ${t.arc} 段 · ${t.mode === 'chat' ? 'OOC' : '剧场'}）`];
        if (t.userMessage) blocks.push(`**${vars.user}**：${t.userMessage}`);
        if (t.game) blocks.push(`**正文**：\n${t.game}`);
        return blocks.join('\n');
      })
      .join('\n\n---\n\n');
    sections.push(
      `## 上次压缩保留的尾部原文衔接（最近 ${handoffTail.length} 轮，请无缝续写语感与当前场景状态）\n${tailText}`,
    );
  }

  // Static post-history instructions & preset `tail` modules are injected ONCE at the very end
  // of the SessionStart / post-compact bundle (Depth-0 placement) rather than duplicated into
  // Antigravity's append-only conversation history on every PreInvocation turn.
  const tailMods = (preset?.modules || []).filter(
    (m) => m.enabled && m.placement === 'tail' && m.content.trim(),
  );
  const postHistoryParts: string[] = [];
  if (tailMods.length > 0) {
    postHistoryParts.push(
      tailMods.map((m) => `### ${m.name}\n${sub(m.content).trim()}`).join('\n\n'),
    );
  }
  if (card?.postHistoryInstructions?.trim()) {
    postHistoryParts.push(
      `### 卡片尾注（每轮创作纪律，必守）\n${sub(card.postHistoryInstructions.trim())}`,
    );
  }
  if (postHistoryParts.length > 0) {
    sections.push(
      '## 后置创作纪律与尾注（Post-History Instructions）\n' +
        postHistoryParts.join('\n\n'),
    );
  }

  const constantRecords: TriggeredLoreRecord[] = constantEntries.map((x) => ({
    key: x.key,
    comment: x.entry.comment,
    source: x.source,
    constant: true,
    matchedKeys: [],
    turnNum: 0,
    recursionDepth: 0,
  }));

  return {
    sections,
    constantKeys: constantEntries.map((x) => x.key),
    constantRecords,
  };
}

/**
 * Build the BYTE-STABLE static startup bundle injected ONCE on SessionStart.
 * Staying immutable across all turns of the segment guarantees maximum prefix caching!
 */
export function buildSessionStartBundle(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  campaignVars?: Record<string, unknown>;
  tasteAnchors?: string;
  outputMode?: OutputMode;
}): {
  chunks: string[];
  constantKeys: string[];
  constantRecords: TriggeredLoreRecord[];
  estimatedStaticTokens: number;
} {
  const { sections, constantKeys, constantRecords } = buildSessionStartSections(params);
  const fullText = sections.join('\n\n---\n\n');
  return {
    chunks: splitIntoHookChunks(fullText),
    constantKeys,
    constantRecords,
    estimatedStaticTokens: Math.round(fullText.length * 0.68),
  };
}

/**
 * Build cache-safe tail rules appended at PreInvocation (invocationNum === 0 ONLY).
 * Appending at the end keeps the entire prior conversation prefix cache intact.
 */
export function buildPreInvocationTail(params: {
  host?: 'agy' | 'codex';
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  lastUserInput: string;
  recentTurns: StoryTurn[];
  alreadyInjectedKeys: Set<string>;
  estimatedArcTokens: number;
  extraPreBlocks?: string[];
  turnNum?: number;
  outputMode?: OutputMode;
  effectiveMode?: RpMode;
  isSingleTurnOoc?: boolean;
  modeSwitchNotice?: string;
  skipLoreScan?: boolean;
  /** Active branch ID for unambiguous concurrent multi-conversation tool routing */
  branchId?: string;
  /** When true (right after /ooc or when user asks to rewrite), append a 1-line amend hint */
  suggestAmendHint?: boolean;
  /** When true (CG mode is 'suggest' or 'auto' with cooldown clear), allow optional freeform cgCue on rp_commit_turn */
  cgEligibleForCue?: boolean;
}): {
  text: string;
  newlyTriggeredKeys: string[];
  newlyTriggeredRecords: TriggeredLoreRecord[];
} {
  const {
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput,
    recentTurns,
    alreadyInjectedKeys,
    estimatedArcTokens,
    extraPreBlocks,
    effectiveMode = campaign.mode,
    isSingleTurnOoc = false,
    modeSwitchNotice,
    skipLoreScan = false,
    branchId,
    suggestAmendHint = false,
    cgEligibleForCue = false,
  } = params;

  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars);

  const allLore = collectAllLoreEntriesAnnotated(card, worldbooks);
  const triggered = skipLoreScan
    ? []
    : scanTriggeredLoreAdvanced({
        allEntries: allLore,
        lastUserInput,
        recentTurns,
        alreadyInjectedKeys,
        defaultScanDepth: campaign.loreScanDepth ?? 3,
        maxRecursion: campaign.loreMaxRecursion ?? 2,
      });

  const parts: string[] = [];

  if (triggered.length > 0) {
    parts.push(
      '[本轮动态触发的世界书词条]\n' +
        triggered.map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`).join('\n\n'),
    );
  }

  if (campaign.authorsNote?.trim() && effectiveMode === 'theater') {
    parts.push(`[导演注释 / Author's Note]\n${sub(campaign.authorsNote.trim())}`);
  }

  if (extraPreBlocks && extraPreBlocks.length > 0 && effectiveMode === 'theater') {
    parts.push(
      '[本轮预设预处理指令]\n' + extraPreBlocks.map((b) => sub(b)).join('\n\n'),
    );
  }

  // Keep PreInvocation ultra-compact and preset-agnostic so repeated turns never bloat the trajectory.
  // Static `card.postHistoryInstructions` and `placement: "tail"` preset modules are injected once
  // at the end of SessionStart / post-`/compact` rehydration instead of repeated every turn.
  const ruleLines: string[] = [];
  if (modeSwitchNotice) {
    ruleLines.push(modeSwitchNotice);
  }
  if (effectiveMode === 'theater') {
    // Always place the compact streaming + tool-commit anchor LAST so it has highest recency weight
    // without appending redundant kilobytes into Antigravity's append-only trajectory.
    const routeHint = branchId
      ? `（传 \`campaignId: "${campaign.id}", branchId: "${branchId}"\`，勿传 \`game\`）`
      : `（传 \`campaignId: "${campaign.id}"\`，勿传 \`game\`）`;
    const hasActiveExtensions = (campaign.activeExtensionIds || []).length > 0;
    ruleLines.push(
      params.host === 'codex'
        ? '直接在主聊天中写正文，写完同轮调用一次 `rp_commit_turn`，只交元数据。成功后结束本轮。'
        : hasActiveExtensions
          ? `[本轮锚点 · 正文流式模式（必守）] 先在主框流式输出纯净正文（勿带 \`<game>\`/\`<options>\` 等旧 XML 标签，**正文段末与末尾严禁写 \`✦\`**）；若中途需调用扩展工具（\`rp_ext_call\`），直接在该处停笔并在同一次回复内附带调用，拿到结果后继续续写；整楼写完后**必须在同一次回复内直接附带调用** \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（\`rp_commit_turn\`）提交元数据${routeHint}，提交后本轮自动结束（未自动结束时仅输出单个 \`✦\`）。`
          : `[本轮锚点 · 正文流式模式（必守）] 先在主框流式输出纯净正文（勿带 \`<game>\`/\`<options>\` 等旧 XML 标签，**正文末尾严禁写 \`✦\`**），写完后**必须在同一次回复内直接附带调用** \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（\`rp_commit_turn\`）提交元数据${routeHint}，提交后本轮自动结束（未自动结束时仅输出单个 \`✦\`）。`,
    );
    if (suggestAmendHint) {
      ruleLines.push(
        `[修订提示] 若本轮是按用户反馈重写/修改上一楼而非推进下一楼，调用 \`rp_commit_turn\` 时请传 \`amend: true\`（整楼覆盖）；若仅保留上一楼前半段、从中间某句后重写后半段，**只需流式输出改写后的后半段**，并传 \`amend: true\` 与 \`amendAfterAnchor: "<原楼保留部分末尾 10~25 字精确原句>"\`，系统将自动无缝拼接并保留旧版本。`,
      );
    }
    if (cgEligibleForCue) {
      ruleLines.push(
        `[场景 CG 提示（可选）] 若本楼恰好出现极具画面感的名场面（如新场景首见、关键人物登场、情感高光），可在 \`rp_commit_turn\` 附带可选字段 \`cgCue: { brief, caption?, aspectRatio? }\`（自由描述那一帧的构图、光影、人物外貌/服饰与情绪，由独立美术室绘制，主对话内勿调用画图工具）；普通推进或过渡楼直接省略。`,
      );
    }
  } else if (isSingleTurnOoc) {
    ruleLines.push(
      `[本轮锚点 · 单轮 OOC 讨论] 用户以 \`/ooc\` 发起临时场外交流（下一轮将自动恢复剧场模式）。请直接自然回复讨论，不要推进剧情正文，也无需调用 \`rp_commit_turn\`。`,
    );
  } else {
    ruleLines.push(
      `[本轮锚点 · 持久 OOC 模式] 当前为持久 OOC 场外讨论模式（用户发送 \`/ooc off\` 或点击右侧/底栏「剧场」按钮可切回剧场）。请直接自然回复讨论，不要推进剧情正文，也不要调用 \`rp_commit_turn\`。`,
    );
  }

  const warnThreshold = (campaign.warnTokenK || 300) * 1000;
  if (warnThreshold > 0 && estimatedArcTokens >= warnThreshold) {
    ruleLines.push(
      `[上下文提示] 当前会话估算上下文已达 ~${Math.round(estimatedArcTokens / 1000)}k tokens（超过建议阈值 ${campaign.warnTokenK || 300}k），本轮正常完成后可在末尾简短提醒用户从 \`/\` 菜单发送 \`/compact\` 进行原位压缩。`,
    );
  }

  parts.push(ruleLines.join('\n'));

  const turnNum = params.turnNum ?? 1;
  const newlyTriggeredRecords: TriggeredLoreRecord[] = triggered.map((x) => ({
    key: x.key,
    comment: x.entry.comment,
    source: x.source,
    constant: false,
    matchedKeys: x.matchedKeys,
    turnNum,
    recursionDepth: x.recursionDepth,
  }));

  return {
    text: parts.join('\n\n'),
    newlyTriggeredKeys: triggered.map((x) => x.key),
    newlyTriggeredRecords,
  };
}

export function estimateArcContextTokens(
  staticChars: number,
  arcTurns: StoryTurn[],
  handoffTail: HandoffTailTurn[],
): number {
  let chars = staticChars;
  for (const t of handoffTail) {
    chars += (t.userMessage?.length || 0) + (t.game?.length || 0) + 60;
  }
  for (const t of arcTurns) {
    chars +=
      (t.userMessage?.length || 0) +
      (t.game?.length || 0) +
      (t.comment?.length || 0) +
      100;
  }
  return Math.round(chars * 0.68);
}

/**
 * Build RP-tailored compaction directives injected via PreInvocation immediately
 * BEFORE Antigravity's native `context_summary` runs on `/compact`.
 */
export function buildNativeCompactionPreGuide(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  arcTurns: StoryTurn[];
  branch?: CampaignBranch | null;
  userExtraInstructions?: string;
}): string {
  const { campaign, card, preset, arcTurns, branch, userExtraInstructions } = params;
  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars);
  const keepTail = Math.max(1, campaign.keepTailTurns || 5);
  const effectiveArc = branch?.arcNumber ?? campaign.arcNumber;

  const templateBody = sub(
    preset?.compactionTemplate?.trim() || SIX_DIM_ARCHIVE_TEMPLATE,
  );

  const lines: string[] = [
    '[AgyTavern · 原生 /compact RP 压缩专项指令（请摘要模型务必遵循）]',
    `本会话是长篇互动叙事与角色扮演剧目（剧目：${campaign.name} | 第 ${effectiveArc} 段 | 角色：${vars.char} | 玩家：${vars.user}），**并非软件工程或代码开发任务**。`,
    '',
    '### 压缩策略与省字原则',
    `1. **不要浪费篇幅重复静态设定**：压缩完成后，AgyTavern 会在下一轮自动原样重注完整的角色卡、预设写作/输出规范、常驻世界书、当前持久化变量与最近 ${keepTail} 轮完整正文原文。因此请把几乎全部摘要预算留给**动态剧情硬事实、OOC 共识、最新状态快照、道具契约、角色信息差边界与未决伏笔**。`,
    '2. **严禁抽象稀释**：把系统要求的摘要栏目直接用来承接下方 6 维导演档案内容（例如：世界观增量/OOC 共识/Taste 雷点写入 Commitments & Constraints；精确 `[#楼层]` 事件年表与道具契约写入 Progress；角色表里动机与信息差边界写入 Key Findings & Decisions；当前场景断点、穿戴/身体与生效机制快照写入 Active Context；未决伏笔与下一步衔接点写入 Next Steps）。',
    '3. **保留精确楼层坐标**：关键事件尽量附带 `[#楼层号]` 坐标，方便后续随时用 `rp_recall_floors` 回查原句。',
    '',
    '### 必保内容清单（RP 压缩模板）',
    templateBody,
  ];

  if (arcTurns.length > 0) {
    const firstFloor = arcTurns[0].floor;
    const lastTurn = arcTurns[arcTurns.length - 1];
    const lastFloor = lastTurn.floor;
    lines.push(
      '',
      `### 本分支实时楼层锚点（共 ${arcTurns.length} 楼：#${firstFloor} ~ #${lastFloor}）`,
    );

    const statusBits: string[] = [];
    if (lastTurn.status?.timeOfDay) statusBits.push(`时间：${lastTurn.status.timeOfDay}`);
    if (lastTurn.status?.location) statusBits.push(`地点：${lastTurn.status.location}`);
    if (lastTurn.status?.mood) statusBits.push(`情绪：${lastTurn.status.mood}`);
    if (lastTurn.status?.outfit) statusBits.push(`衣着：${lastTurn.status.outfit}`);
    if (lastTurn.status?.summary) statusBits.push(`概要：${lastTurn.status.summary}`);
    if (lastTurn.tags && Object.keys(lastTurn.tags).length > 0) {
      statusBits.push(
        `状态标签：${Object.entries(lastTurn.tags)
          .map(([k, v]) => `${k}=${v}`)
          .join(' / ')}`,
      );
    }
    if (statusBits.length > 0) {
      lines.push(`- **最新楼层 #${lastFloor} 状态快照**：${statusBits.join(' · ')}`);
    }

    const starred = arcTurns.filter((t) => t.starred);
    if (starred.length > 0) {
      lines.push('- **⭐ 玩家手动收藏的高光楼层（务必在年表与关键发现中保留核心事实）**：');
      for (const t of starred.slice(-30)) {
        const snippet = (t.status?.summary || t.game || t.userMessage || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        const note = t.starNote ? `【批注：${t.starNote}】` : '';
        lines.push(`  - [#${t.floor}] ${note}${snippet}`);
      }
    }
  }

  const trimmedExtra = (userExtraInstructions || '').trim();
  if (trimmedExtra) {
    lines.push(
      '',
      '### 模式 2 专项衔接说明',
      '- **对摘要模型**：用户本次在 `/compact` 后附带了专项指令，请**最高优先级**严格执行用户的保留/丢弃要求，再结合上方 RP 必保清单完成摘要。',
      '- **对压缩后紧接回复的工作模型**：若用户的附加文字仅是压缩要求（未要求推进新剧情），请严格按用户要求的确认语简短回复（若未指定则回复「已按要求完成压缩，请继续输入下一步行动。」），**不要推进剧情，也不要调用 `rp_commit_turn`**，以便下一轮自动原样重注完整角色卡与预设。',
    );
  }

  return lines.join('\n');
}

function truncateUtf8Bytes(text: string, maxBytes: number, suffix = ''): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) return suffix.slice(0, maxBytes);

  // Binary search by code-point-safe JS string index so CJK characters and surrogate pairs are never split
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  if (cut > 0 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) {
    cut -= 1;
  }
  const sliced = text.slice(0, cut);
  const lastNl = sliced.lastIndexOf('\n');
  const clean = lastNl > cut * 0.6 ? sliced.slice(0, lastNl) : sliced;
  return `${clean.trimEnd()}${suffix}`;
}

function formatHandoffTailTurn(t: HandoffTailTurn, userName: string): string {
  const blocks = [
    `### 第 #${t.floor} 楼（第 ${t.arc} 段 · ${t.mode === 'chat' ? 'OOC' : '剧场'}）`,
  ];
  if (t.userMessage) blocks.push(`**${userName}**：${t.userMessage}`);
  if (t.game) blocks.push(`**正文**：\n${t.game}`);
  return blocks.join('\n');
}

function compactSectionsToByteBudget(sections: string[], maxTotalBytes: number): string[] {
  const sep = '\n\n---\n\n';
  const totalBytes = (arr: string[]) => Buffer.byteLength(arr.join(sep), 'utf8');
  if (totalBytes(sections) <= maxTotalBytes) return sections;

  const out = [...sections];
  const notice =
    '\n\n…[为适配宿主 Hook 体积上限已精简此节，完整设定与前文可随时调用 `rp_search_lore` / `rp_recall_floors` 精确查证]';

  // Shrink verbose sections in ascending importance order; never touch banner (idx 0) or compact contracts/HUD
  const shrinkPriorities: Array<{ test: (s: string) => boolean; minBytes: number }> = [
    { test: (s) => s.startsWith('## 上次压缩保留的尾部原文衔接'), minBytes: 4000 },
    { test: (s) => s.startsWith('## 常驻世界观设定'), minBytes: 3500 },
    { test: (s) => s.startsWith('## 常驻写作、人设与输出规范'), minBytes: 5000 },
    { test: (s) => s.startsWith('## 角色卡：'), minBytes: 5000 },
    { test: (s) => s.startsWith('## 玩家口味与文风锚点'), minBytes: 1500 },
  ];

  for (const rule of shrinkPriorities) {
    if (totalBytes(out) <= maxTotalBytes) break;
    for (let i = 1; i < out.length; i += 1) {
      if (!rule.test(out[i])) continue;
      const excess = totalBytes(out) - maxTotalBytes;
      if (excess <= 0) break;
      const curBytes = Buffer.byteLength(out[i], 'utf8');
      if (curBytes <= rule.minBytes) continue;
      const targetBytes = Math.max(rule.minBytes, curBytes - excess - 128);
      out[i] = truncateUtf8Bytes(out[i], targetBytes, notice);
    }
  }

  // Last-resort trim of the largest non-banner sections if still above budget
  for (let pass = 0; pass < 6 && totalBytes(out) > maxTotalBytes; pass += 1) {
    const excess = totalBytes(out) - maxTotalBytes;
    let largestIdx = -1;
    let largestBytes = 0;
    for (let i = 1; i < out.length; i += 1) {
      const b = Buffer.byteLength(out[i], 'utf8');
      if (b > largestBytes) {
        largestBytes = b;
        largestIdx = i;
      }
    }
    if (largestIdx < 0 || largestBytes <= 1200) break;
    const targetBytes = Math.max(1200, largestBytes - excess - 128);
    out[largestIdx] = truncateUtf8Bytes(out[largestIdx], targetBytes, notice);
  }

  return out;
}

/**
 * Build the static + recent-verbatim-tail rehydration sections injected ONCE right after
 * a native Antigravity CHECKPOINT (manual `/compact` or automatic compaction).
 * Restores full Character Card, Preset rules/modules, Constant Worldbook, live Campaign Vars,
 * and last N verbatim full turns so RP style, persona, and continuity never degrade.
 */
export function buildPostCheckpointRehydrationSections(params: {
  host?: 'agy' | 'codex';
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  arcTurns: StoryTurn[];
  campaignVars?: Record<string, unknown>;
  tasteAnchors?: string;
  outputMode?: OutputMode;
  branch?: CampaignBranch | null;
  checkpointStepIndex: number;
  /** Optional floor numbers already present verbatim AFTER the checkpoint (avoids duplicating live turns) */
  excludeTailFloors?: Set<number>;
  /** Optional strict UTF-8 byte budget for progressive retry fallback if host drops oversized hook payloads */
  maxTotalBytes?: number;
}): {
  sections: string[];
  constantKeys: string[];
  constantRecords: TriggeredLoreRecord[];
  rehydratedTailCount: number;
  trimmedByBudget?: boolean;
} {
  const keepTail = Math.max(0, params.campaign.keepTailTurns ?? 5);
  const excludeFloors = params.excludeTailFloors;

  // Merge prior handoffTail + current branch arcTurns, keeping the latest N unique pre-checkpoint floors verbatim
  const byFloor = new Map<number, HandoffTailTurn>();
  for (const t of params.handoffTail) {
    if (excludeFloors?.has(t.floor)) continue;
    byFloor.set(t.floor, t);
  }
  for (const t of params.arcTurns) {
    if (excludeFloors?.has(t.floor)) continue;
    byFloor.set(t.floor, {
      floor: t.floor,
      arc: t.arc,
      mode: t.mode,
      userMessage: t.userMessage,
      game: t.game,
      comment: t.comment || undefined,
      ...(t.status ? { status: t.status } : {}),
      ...(t.tags && Object.keys(t.tags).length > 0 ? { tags: t.tags } : {}),
      ...(t.hud && Object.keys(t.hud).length > 0 ? { hud: t.hud } : {}),
    });
  }
  const mergedTail =
    keepTail > 0
      ? [...byFloor.values()].sort((a, b) => a.floor - b.floor).slice(-keepTail)
      : [];

  const maxTotalBytes =
    typeof params.maxTotalBytes === 'number' && params.maxTotalBytes > 0
      ? Math.floor(params.maxTotalBytes)
      : undefined;

  let effectiveTail = mergedTail;
  let trimmedByBudget = false;

  const makeBanner = (tailCount: number, wasTrimmed: boolean) =>
    [
      CHECKPOINT_REHYDRATION_MARKER,
      params.host === 'codex'
        ? '以下为当前分支的完整设定与最近原文。结合先前共识和最新玩家要求衔接，保留 OOC 与剧场的区别。'
        : `检测到本对话刚刚完成了原生上下文压缩（Checkpoint #${params.checkpointStepIndex}）。以下重新载入角色卡、预设规则、常驻世界书、当前持久化变量及最近 ${tailCount} 轮原文；请与上方 \`<CONTEXT_SUMMARY>\` 中的剧情摘要衔接并继续推进故事。${
            wasTrimmed
              ? '（注：为适配宿主 Hook 单次体积上限，本次重注已自动精简较早尾部原文或超长静态索引，更早楼层与设定可随时用 `rp_recall_floors` / `rp_search_lore` 精确回查。）'
              : ''
          }`,
    ].join('\n');

  if (maxTotalBytes !== undefined) {
    const staticOnly = buildSessionStartSections({
      host: params.host,
      campaign: params.campaign,
      card: params.card,
      preset: params.preset,
      worldbooks: params.worldbooks,
      archiveMarkdown: '',
      handoffTail: [],
      campaignVars: params.campaignVars,
      tasteAnchors: params.tasteAnchors,
      outputMode: params.outputMode,
      branch: params.branch,
      includeOpeningGreeting: mergedTail.length === 0,
    });
    const probeBanner = makeBanner(mergedTail.length, true);
    const staticBytes = Buffer.byteLength(
      [probeBanner, ...staticOnly.sections].join('\n\n---\n\n'),
      'utf8',
    );
    const userName = params.campaign.userName || 'User';
    if (mergedTail.length > 0) {
      let remaining = maxTotalBytes - staticBytes - 260;
      const keptRev: HandoffTailTurn[] = [];
      for (let i = mergedTail.length - 1; i >= 0; i -= 1) {
        const turnBytes = Buffer.byteLength(formatHandoffTailTurn(mergedTail[i], userName), 'utf8') + 12;
        if (remaining >= turnBytes) {
          keptRev.push(mergedTail[i]);
          remaining -= turnBytes;
        } else {
          break;
        }
      }
      effectiveTail = keptRev.reverse();
      if (effectiveTail.length < mergedTail.length) {
        trimmedByBudget = true;
      }
    }
  }

  // Do NOT re-inject stale legacy archive.md here: the freshly generated native
  // <CONTEXT_SUMMARY> already supersedes older segment archives and prevents
  // outdated physical/scene snapshots from contradicting the latest state.
  const built = buildSessionStartSections({
    host: params.host,
    campaign: params.campaign,
    card: params.card,
    preset: params.preset,
    worldbooks: params.worldbooks,
    archiveMarkdown: '',
    handoffTail: effectiveTail,
    campaignVars: params.campaignVars,
    tasteAnchors: params.tasteAnchors,
    outputMode: params.outputMode,
    branch: params.branch,
    includeOpeningGreeting: mergedTail.length === 0,
  });

  let sections = [makeBanner(effectiveTail.length, trimmedByBudget), ...built.sections];
  if (maxTotalBytes !== undefined) {
    const beforeBytes = Buffer.byteLength(sections.join('\n\n---\n\n'), 'utf8');
    if (beforeBytes > maxTotalBytes) {
      trimmedByBudget = true;
      sections[0] = makeBanner(effectiveTail.length, true);
      sections = compactSectionsToByteBudget(sections, maxTotalBytes);
    }
  }

  return {
    sections,
    constantKeys: built.constantKeys,
    constantRecords: built.constantRecords,
    rehydratedTailCount: effectiveTail.length,
    ...(trimmedByBudget ? { trimmedByBudget: true } : {}),
  };
}

const DEFAULT_IMPORTER_PERSONA_LINE_RE =
  /^(?:你是一名专注长篇互动叙事与角色扮演的叙事导演与(?:写手|小说作者)。|请严格以本会话提供的角色(?:卡)?设定、.*为准进行创作。|(?:全程沉浸在故事语境中，)?严禁代入编程助手身份，严禁在故事正文中提及代码.*)$/;

/**
 * Build a full writing preset bundle for `rp-studio-editor`
 * (injected via its dedicated per-agent `SessionStart` hook or `/rp-preset`).
 * Preserves ALL enabled preset modules verbatim (zero heuristic stripping) plus
 * optional Taste Anchors, omits only AgyTavern's `rp-director` turn-commit shell,
 * and adds crisp editor workflow rules.
 */
export function buildEditorPresetBundle(params: {
  host?: 'agy' | 'codex';
  preset: PresetProfile | null;
  tasteAnchors?: string;
  campaignName?: string;
  isOverride?: boolean;
}): {
  chunks: string[];
  enabledModuleCount: number;
  estimatedTokens: number;
} {
  const { preset, tasteAnchors, campaignName, isOverride = false } = params;
  const enabledMods = (preset?.modules || []).filter((m) => m.enabled && m.content.trim());
  const cleanTaste = stripVolatileMacrosForStaticPrefix((tasteAnchors || '').trim()).trim();

  const customPersonaLines = (preset?.personaRolePrompt || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !DEFAULT_IMPORTER_PERSONA_LINE_RE.test(line));
  const customPersona = stripVolatileMacrosForStaticPrefix(customPersonaLines.join('\n')).trim();

  if (!preset && !cleanTaste) {
    return { chunks: [], enabledModuleCount: 0, estimatedTokens: 0 };
  }

  const sections: string[] = [];
  const headerParts = [
    preset
      ? `工坊写作预设：${preset.name} | id:${preset.id} | 启用模块：${enabledMods.length} 个`
      : '工坊写作偏好（未绑定预设）',
  ];
  if (campaignName) headerParts.push(`剧目 Taste：${campaignName}`);
  sections.push(`[AgyTavern · ${headerParts.join(' | ')}]`);

  if (isOverride) {
    sections.push(
      '[预设已切换 / 重载] 请以本次新载入的写作预设与锚点为准，覆盖本对话此前载入的旧预设。',
    );
  }

  sections.push(
    [
      '## 工坊模式前置说明（rp-studio-editor）',
      '以下是当前工作区激活的创作预设（原样完整载入）。你当前担任 **AgyTavern 资产工坊（`rp-studio-editor`）** 的执笔与维护助手：',
      params.host === 'codex'
        ? '- 使用当前项目可用的文件工具与 Git 维护资产，保留模板占位符和 JSON、CSS、脚本、元数据的准确语法。'
        : '- 照常调用 `read_file` / `edit_file` / `write_file` / `run_command` 与 `git` 维护资产；写入磁盘的 JSON、CSS、脚本、命令与 `---json` 元数据必须保持严格准确的语法与技术事实。',
      '- **严禁调用 `rp_commit_turn`**，也不要在角色卡文本、世界书条目或小说精修正文中额外附带剧场回合的 `<options>`、`<comment>`、`<summary>` 等回合交互外壳（除非用户明确要求编写示例）。',
    ].join('\n'),
  );

  if (customPersona) {
    sections.push(`## 预设导语与角色定位\n${customPersona}`);
  }

  if (enabledMods.length > 0) {
    sections.push(
      '## 当前激活预设全部启用模块（原样完整载入）\n' +
        enabledMods
          .map(
            (m) =>
              `### ${m.name}\n${stripVolatileMacrosForStaticPrefix(m.content).trim()}`,
          )
          .join('\n\n'),
    );
  }

  if (cleanTaste) {
    sections.push(`## 玩家口味与文风锚点（Taste Anchors）\n${cleanTaste}`);
  }

  sections.push(
    '## 工坊执笔与互动准则\n请自然遵循上方预设确立的语气风格与写作规范与用户互动，并在撰写、改写或润色角色卡描述、开场白、世界书条目与小说正文时完整落实上方文风与叙事要求（写卡/世界书时规范保留 `{{user}}`、`{{char}}` 占位符，不要把聊天口癖误写入代码/配置字段或非对应人设的卡正文里）。',
  );

  const fullText = sections.join('\n\n---\n\n');
  return {
    chunks: splitIntoHookChunks(fullText),
    enabledModuleCount: enabledMods.length,
    estimatedTokens: Math.round(fullText.length * 0.68),
  };
}
