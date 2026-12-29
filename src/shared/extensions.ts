import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AgyExtensionManifest,
  CampaignMeta,
  CharacterCardData,
  PresetProfile,
  RpMode,
  StoryPanel,
} from './types.js';
import type { TavernStore } from './storage.js';
import { isPathInside } from './storage.js';
import type { PostCommitDraft } from './processor.js';
import {
  drawFromPool,
  parseSlashRollArgs,
  rollDice,
  type DiceDeckState,
  type DiceDrawRequest,
  type DiceDrawResult,
  type DiceRollRequest,
  type DiceRollResult,
} from './dice-engine.js';

export type MaybePromise<T> = T | Promise<T>;

export interface ExtensionBaseContext {
  store: TavernStore;
  campaign: CampaignMeta;
  branchId?: string;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  vars: Record<string, unknown>;
}

export interface ExtensionSlashResult {
  /** If true, finish locally without invoking the LLM (0 model tokens) */
  terminate?: boolean;
  /** Inline Markdown displayed to the user in chat */
  userMarkdown?: string;
  /** System message injected into conversation trajectory */
  systemMessage?: string;
  /** Patch merged into branch-isolated vars.json */
  varsPatch?: Record<string, unknown>;
}

export interface ExtensionActionResult {
  text: string;
  data?: unknown;
  varsPatch?: Record<string, unknown>;
  isError?: boolean;
}

export interface AgyExtensionModule {
  beforeSessionStart?: (
    ctx: ExtensionBaseContext & { sections: string[] },
  ) => MaybePromise<{
    extraSections?: string[];
    varsPatch?: Record<string, unknown>;
  } | void>;

  onSlashCommand?: (
    ctx: ExtensionBaseContext & {
      command: string;
      argsText: string;
      rawInput: string;
      mode: RpMode;
      turnCount: number;
    },
  ) => MaybePromise<ExtensionSlashResult | void>;

  beforeTurn?: (
    ctx: ExtensionBaseContext & {
      lastUserInput: string;
      turnCount: number;
      mode: RpMode;
    },
  ) => MaybePromise<{
    extraTail?: string;
    varsPatch?: Record<string, unknown>;
  } | void>;

  actions?: Record<
    string,
    (args: Record<string, unknown>, ctx: ExtensionBaseContext) => MaybePromise<ExtensionActionResult>
  >;

  afterCommitTurn?: (
    draft: PostCommitDraft,
    ctx: ExtensionBaseContext,
  ) => MaybePromise<(Partial<PostCommitDraft> & { varsPatch?: Record<string, unknown> }) | void>;
}

export interface LoadedExtension {
  manifest: AgyExtensionManifest;
  promptMarkdown: string;
  module: AgyExtensionModule | null;
}

// ============================================================================
// Built-in Extension #1: `dice` — Anko / COC 7e / D&D 5e True-Random Dice Roller
// ============================================================================

interface DiceVarsBucket {
  pendingRolls?: DiceRollResult[];
  recentRolls?: DiceRollResult[];
  decks?: Record<string, DiceDeckState>;
}

const MAX_PERSISTED_DICE_DECKS = 32;

function readDiceBucket(vars: Record<string, unknown>): {
  pendingRolls: DiceRollResult[];
  recentRolls: DiceRollResult[];
  decks: Record<string, DiceDeckState>;
} {
  const raw = vars._dice;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { pendingRolls: [], recentRolls: [], decks: {} };
  }
  const obj = raw as DiceVarsBucket;
  const decks: Record<string, DiceDeckState> = {};
  if (obj.decks && typeof obj.decks === 'object' && !Array.isArray(obj.decks)) {
    for (const [k, v] of Object.entries(obj.decks)) {
      if (
        k.trim() &&
        v &&
        typeof v === 'object' &&
        typeof v.sig === 'string' &&
        Array.isArray(v.drawn)
      ) {
        decks[k.trim()] = {
          sig: v.sig,
          drawn: [...v.drawn],
          last: Array.isArray(v.last) ? [...v.last] : [],
          drawCount: Number.isFinite(Number(v.drawCount)) ? Math.trunc(Number(v.drawCount)) : 0,
          updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
        };
      }
    }
  }
  return {
    pendingRolls: Array.isArray(obj.pendingRolls) ? [...obj.pendingRolls] : [],
    recentRolls: Array.isArray(obj.recentRolls) ? [...obj.recentRolls] : [],
    decks,
  };
}

function pruneDiceDecks(decks: Record<string, DiceDeckState>): Record<string, DiceDeckState> {
  const entries = Object.entries(decks);
  if (entries.length <= MAX_PERSISTED_DICE_DECKS) return decks;
  entries.sort((a, b) => (b[1].updatedAt || '').localeCompare(a[1].updatedAt || ''));
  const out: Record<string, DiceDeckState> = {};
  for (const [k, v] of entries.slice(0, MAX_PERSISTED_DICE_DECKS)) {
    out[k] = v;
  }
  return out;
}

function buildDiceVarsPatch(params: {
  pendingRolls: DiceRollResult[];
  recentRolls: DiceRollResult[];
  decks: Record<string, DiceDeckState>;
}): Record<string, unknown> {
  const prunedDecks = pruneDiceDecks(params.decks);
  return {
    _dice: {
      pendingRolls: params.pendingRolls,
      recentRolls: params.recentRolls,
      ...(Object.keys(prunedDecks).length > 0 ? { decks: prunedDecks } : {}),
    },
  };
}

function appendPendingRolls(
  vars: Record<string, unknown>,
  added: DiceRollResult[],
  decksOverride?: Record<string, DiceDeckState>,
): Record<string, unknown> {
  const bucket = readDiceBucket(vars);
  const nextPending = [...bucket.pendingRolls, ...added].slice(-25);
  return buildDiceVarsPatch({
    pendingRolls: nextPending,
    recentRolls: bucket.recentRolls,
    decks: decksOverride ?? bucket.decks,
  });
}

const DICE_EXTENSION_PROMPT = [
  '## 🎲 扩展规则：安科 / 跑团骰子（`dice`）',
  '本剧目已挂载真随机骰子扩展。凡随机裁决、安科选项表、不放回抽样、数值判定或技能检定，**严禁自行口头编造点数**，必调 `rp_ext_call` 获取真实结果（支持正文写到分叉处直接停笔调用工具再续写，完整参数可调 `action: "help"`）：',
  '- **掷骰（`dice.roll`）**：单次 `{ expr, reason, ruleset?, options?, advantage?, disadvantage?, bonusDice?, penaltyDice?, secret?, publicLabel?, silent? }`，已知多项判定优先合并为 `{ rolls: [...] }` 一次掷完；查看历史用 `action: "history"`。',
  '- **不放回抽取 / 记忆牌堆（`dice.draw`）**：支持 `pool` / `sides` / `range: [a,b]`、`count`、`exclude`、`window`、`reset`、`silent` 及批量 `{ draws: [...] }`；命名 `deck` 随分支记忆，抽空自动重洗且防首尾连撞。',
  '- **玩法要点**：安科先列选项表再传 `options`（命中 `10` 补掷 `1d2`：`1=大成功，2=大失败`），绝不暗改点数；COC 7 版支持 `1d100<=目标值` 及奖惩骰 `b1/p1`；D&D 5e 支持 `1d20+加值>=DC`、优劣势及复合骰式（`4d6kh3` 等）。暗骰传 `secret: true`（可附 `publicLabel` 防剧透事由）；屏风后完全静默不写入底栏面板传 `silent: true`。',
  '- **玩家手动掷骰**：支持 `/r 1d100`、`/r 1d100<=65 撬门`、`/r anko A | B | C`；注入 `[本轮玩家骰点结果]` 时直接沿用，勿重掷。本轮明骰自动汇总进 `🎲 本轮骰点记录` 面板。',
].join('\n');

const DICE_MANIFEST: AgyExtensionManifest = {
  id: 'dice',
  name: '安科与跑团骰子',
  version: '1.1.0',
  description:
    '支持安科选项表（含大成功/大失败补掷）、不放回抽取与命名记忆牌堆、COC 7 版检定与奖惩骰、D&D 5e 优劣势与 DC 判定、/r 手动掷骰，并在楼层中附上骰点记录。',
  icon: '🎲',
  builtin: true,
  slashCommands: [
    {
      name: 'r',
      aliases: ['roll'],
      usage: '/r 1d100 | /r 1d100<=65 撬锁 | /r anko 选项A | 选项B | 选项C',
      description: '掷骰；附上行动描述时按点数推进剧情',
    },
  ],
  actions: [
    {
      name: 'roll',
      description: '单次或批量掷骰（支持安科选项表、COC 奖惩骰、D&D 优劣势与暗骰）',
      parameters:
        '{ expr?: string, reason?: string, publicLabel?: string, ruleset?: "auto"|"anko"|"coc"|"dnd"|"plain", target?: number, bonusDice?: 1|2, penaltyDice?: 1|2, advantage?: boolean, disadvantage?: boolean, options?: string[], secret?: boolean, silent?: boolean, rolls?: RollRequest[] }',
    },
    {
      name: 'draw',
      description:
        '真随机不放回抽取（支持单次批量连抽互不重复、临时排除 exclude、以及命名牌堆 deck 跨轮分支记忆与抽空自动洗牌）',
      parameters:
        '{ pool?: string[], sides?: number, range?: [number, number], expr?: string, count?: number, exclude?: (string|number)[], deck?: string, window?: number, reset?: boolean, reason?: string, publicLabel?: string, secret?: boolean, silent?: boolean, draws?: DrawRequest[] }',
    },
    {
      name: 'history',
      description: '查看当前分支最近的骰点记录',
      parameters: '{ limit?: number }',
    },
    {
      name: 'clear_history',
      description: '清空当前分支的骰点记录与牌堆状态',
      parameters: '{}',
    },
  ],
};

function parseSingleRollArg(
  raw: Record<string, unknown>,
  defaults?: { secret?: boolean; silent?: boolean; publicLabel?: string },
): DiceRollRequest {
  const rawExpr =
    typeof raw.expr === 'string'
      ? raw.expr
      : typeof raw.expression === 'string'
        ? raw.expression
        : typeof raw.formula === 'string'
          ? raw.formula
          : undefined;
  const rawReason =
    typeof raw.reason === 'string'
      ? raw.reason.trim()
      : typeof raw.label === 'string'
        ? raw.label.trim()
        : undefined;
  const rawTarget =
    typeof raw.target === 'number' && Number.isFinite(raw.target)
      ? raw.target
      : typeof raw.dc === 'number' && Number.isFinite(raw.dc)
        ? raw.dc
        : undefined;
  const hasExplicitDc = typeof raw.dc === 'number' && Number.isFinite(raw.dc);
  const isSilent = raw.silent !== undefined ? raw.silent === true : defaults?.silent === true;
  const isSecret =
    isSilent || (raw.secret !== undefined ? raw.secret === true : defaults?.secret === true);
  const publicLabel =
    typeof raw.publicLabel === 'string' ? raw.publicLabel.trim() : defaults?.publicLabel;
  return {
    expr: rawExpr,
    reason: rawReason,
    ruleset:
      raw.ruleset === 'anko' ||
      raw.ruleset === 'coc' ||
      raw.ruleset === 'dnd' ||
      raw.ruleset === 'plain' ||
      raw.ruleset === 'auto'
        ? raw.ruleset
        : hasExplicitDc
          ? 'dnd'
          : 'auto',
    target: rawTarget,
    comparator:
      raw.comparator === '<=' ||
      raw.comparator === '<' ||
      raw.comparator === '>=' ||
      raw.comparator === '>'
        ? raw.comparator
        : hasExplicitDc
          ? '>='
          : undefined,
    bonusDice: typeof raw.bonusDice === 'number' ? raw.bonusDice : undefined,
    penaltyDice: typeof raw.penaltyDice === 'number' ? raw.penaltyDice : undefined,
    advantage: raw.advantage === true,
    disadvantage: raw.disadvantage === true,
    options: Array.isArray(raw.options) ? raw.options.map(String) : undefined,
    secret: isSecret,
    ...(isSilent ? { silent: true } : {}),
    ...(publicLabel !== undefined ? { publicLabel } : {}),
    roller: raw.roller === 'player' ? 'player' : 'director',
  };
}

function parseSingleDrawArg(
  raw: Record<string, unknown>,
  defaults?: { secret?: boolean; silent?: boolean; publicLabel?: string },
): DiceDrawRequest {
  const rawPool = Array.isArray(raw.pool)
    ? raw.pool
    : Array.isArray(raw.options)
      ? raw.options
      : Array.isArray(raw.items)
        ? raw.items
        : undefined;
  const rawSides =
    typeof raw.sides === 'number' && Number.isFinite(raw.sides) ? raw.sides : undefined;
  const rawRange =
    Array.isArray(raw.range) && raw.range.length === 2
      ? ([Number(raw.range[0]), Number(raw.range[1])] as [number, number])
      : undefined;
  const rawExpr =
    typeof raw.expr === 'string'
      ? raw.expr
      : typeof raw.expression === 'string'
        ? raw.expression
        : typeof raw.formula === 'string'
          ? raw.formula
          : undefined;
  const rawCount =
    raw.count !== undefined
      ? Number(raw.count)
      : raw.n !== undefined
        ? Number(raw.n)
        : undefined;
  const rawExclude = Array.isArray(raw.exclude)
    ? raw.exclude
    : Array.isArray(raw.skip)
      ? raw.skip
      : undefined;
  const rawDeck =
    typeof raw.deck === 'string'
      ? raw.deck.trim()
      : typeof raw.deckId === 'string'
        ? raw.deckId.trim()
        : undefined;
  const rawWindow =
    typeof raw.window === 'number' && Number.isFinite(raw.window)
      ? raw.window
      : typeof raw.keepRecent === 'number' && Number.isFinite(raw.keepRecent)
        ? raw.keepRecent
        : undefined;
  const rawReason =
    typeof raw.reason === 'string'
      ? raw.reason.trim()
      : typeof raw.label === 'string'
        ? raw.label.trim()
        : undefined;

  const isSilent = raw.silent !== undefined ? raw.silent === true : defaults?.silent === true;
  const isSecret =
    isSilent || (raw.secret !== undefined ? raw.secret === true : defaults?.secret === true);
  const publicLabel =
    typeof raw.publicLabel === 'string' ? raw.publicLabel.trim() : defaults?.publicLabel;

  return {
    ...(rawPool ? { pool: rawPool.map(String) } : {}),
    ...(rawSides !== undefined ? { sides: rawSides } : {}),
    ...(rawRange ? { range: rawRange } : {}),
    ...(rawExpr ? { expr: rawExpr } : {}),
    ...(rawCount !== undefined && Number.isFinite(rawCount) ? { count: rawCount } : {}),
    ...(rawExclude ? { exclude: rawExclude as Array<string | number> } : {}),
    ...(rawDeck ? { deck: rawDeck } : {}),
    ...(rawWindow !== undefined ? { window: rawWindow } : {}),
    ...(raw.reset === true ? { reset: true } : {}),
    ...(rawReason ? { reason: rawReason } : {}),
    ...(isSecret ? { secret: true } : {}),
    ...(isSilent ? { silent: true } : {}),
    ...(publicLabel !== undefined ? { publicLabel } : {}),
    roller: raw.roller === 'player' ? 'player' : 'director',
  };
}

function drawResultToRollRecord(res: DiceDrawResult): DiceRollResult {
  const firstNum = res.drawnNumbers?.[0] ?? res.drawnIndices[0] + 1;
  return {
    expression: res.deck ? `draw:${res.deck}(${res.poolLabel})` : `draw(${res.poolLabel})`,
    normalizedExpr: res.poolLabel,
    ...(res.reason ? { reason: res.reason } : {}),
    ruleset: 'plain',
    total: Number.isFinite(firstNum) ? firstNum : 0,
    terms: [],
    tier: 'info',
    tierLabel: res.drawn.join(' / '),
    ...(res.drawn.length === 1 ? { matchedOption: res.drawn[0] } : {}),
    ...(res.secret ? { secret: true } : {}),
    ...(res.silent ? { silent: true } : {}),
    ...(res.publicLabel !== undefined ? { publicLabel: res.publicLabel } : {}),
    roller: res.roller,
    timestamp: res.timestamp,
    summaryLine: res.summaryLine,
  };
}

const DICE_MODULE: AgyExtensionModule = {
  onSlashCommand({ argsText, vars }) {
    try {
      const parsed = parseSlashRollArgs(argsText);
      const res = rollDice(parsed.request);
      const varsPatch = appendPendingRolls(vars, [res]);

      // Pure local roll (no narrative action text, or inline Anko option table) -> 0 model tokens!
      const isPureLocal = !parsed.trailingAction || parsed.isAnkoInlineTable;
      if (isPureLocal) {
        const mdLines = [`> 🎲 ${res.summaryLine}`];
        if (parsed.isAnkoInlineTable && parsed.request.options) {
          mdLines.push(
            '> ' +
              parsed.request.options
                .map((opt, idx) =>
                  res.matchedOptionIndex === idx + 1 ? `**${idx + 1}. ${opt}**` : `${idx + 1}. ${opt}`,
                )
                .join(' ｜ '),
          );
        }
        return {
          terminate: true,
          userMarkdown: mdLines.join('\n'),
          systemMessage: `[玩家本地掷骰已记录，暂不推进剧情；若用户下一轮引用本次点数请以此为准] ${res.summaryLine}`,
          varsPatch,
        };
      }

      // Roll + trailing story action -> show roll badge AND let model narrate outcome in the same turn!
      return {
        terminate: false,
        userMarkdown: `> 🎲 ${res.summaryLine}`,
        systemMessage: `[本轮玩家骰点结果]\n${res.summaryLine}\n请严格依据上述骰点与判定等级推进本轮剧情，不要重新掷同一个检定，也不要篡改点数。`,
        varsPatch,
      };
    } catch (err) {
      return {
        terminate: true,
        userMarkdown: `> ⚠️ **骰子语法错误**：${err instanceof Error ? err.message : String(err)}\n> 示例：\`/r 1d100\` · \`/r 1d100<=65 我试着撬门\` · \`/r 2d20kh1+4>=15 敏捷豁免\` · \`/r anko 选项A | 选项B | 选项C\``,
      };
    }
  },

  actions: {
    roll(args, ctx) {
      try {
        const batchRaw = Array.isArray(args.rolls) ? args.rolls : null;
        const defaults = {
          silent: args.silent === true,
          secret: args.secret === true || args.silent === true,
          ...(typeof args.publicLabel === 'string' ? { publicLabel: args.publicLabel.trim() } : {}),
        };
        const requests: DiceRollRequest[] = batchRaw
          ? batchRaw
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .slice(0, 12)
              .map((item) => parseSingleRollArg(item, defaults))
          : [parseSingleRollArg(args)];

        if (requests.length === 0) {
          return {
            isError: true,
            text: '请提供骰子表达式 `expr`（如 `"1d100"`）、安科选项 `options`，或批量数组 `rolls`。',
          };
        }

        const results = requests.map((req) => rollDice(req));
        const varsPatch = appendPendingRolls(ctx.vars, results);
        const textLines = [
          `🎲 **掷骰结果（${results.length} 项）**：`,
          ...results.map((r, i) => `${results.length > 1 ? `${i + 1}. ` : ''}${r.summaryLine}`),
        ];

        return {
          text: textLines.join('\n'),
          data: results.length === 1 ? results[0] : results,
          varsPatch,
        };
      } catch (err) {
        return {
          isError: true,
          text: `掷骰失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },

    draw(args, ctx) {
      try {
        const batchRaw = Array.isArray(args.draws) ? args.draws : null;
        const defaults = {
          silent: args.silent === true,
          secret: args.secret === true || args.silent === true,
          ...(typeof args.publicLabel === 'string' ? { publicLabel: args.publicLabel.trim() } : {}),
        };
        const requests: DiceDrawRequest[] = batchRaw
          ? batchRaw
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .slice(0, 12)
              .map((item) => parseSingleDrawArg(item, defaults))
          : [parseSingleDrawArg(args)];

        if (requests.length === 0) {
          return {
            isError: true,
            text: '请提供候选池 `pool`、面数 `sides`、区间 `range`、简写 `expr` 或批量数组 `draws`。',
          };
        }

        const bucket = readDiceBucket(ctx.vars);
        const nextDecks: Record<string, DiceDeckState> = { ...bucket.decks };
        const results: DiceDrawResult[] = [];
        const rollRecords: DiceRollResult[] = [];

        for (const req of requests) {
          const prevDeck = req.deck ? nextDecks[req.deck] : undefined;
          const res = drawFromPool(req, prevDeck);
          results.push(res);
          if (req.deck) {
            if (res.resetOnly) {
              delete nextDecks[req.deck];
            } else if (res.nextDeckState) {
              nextDecks[req.deck] = res.nextDeckState;
            }
          }
          if (!res.resetOnly) {
            rollRecords.push(drawResultToRollRecord(res));
          }
        }

        const varsPatch = appendPendingRolls(ctx.vars, rollRecords, nextDecks);
        const textLines = [
          `🃏 **不放回抽取结果（${results.length} 项）**：`,
          ...results.map((r, i) => `${results.length > 1 ? `${i + 1}. ` : ''}${r.summaryLine}`),
        ];
        const cleanData = results.map(({ nextDeckState: _internal, ...pub }) => pub);

        return {
          text: textLines.join('\n'),
          data: cleanData.length === 1 ? cleanData[0] : cleanData,
          varsPatch,
        };
      } catch (err) {
        return {
          isError: true,
          text: `不放回抽取失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },

    history(args, ctx) {
      const limit = Math.max(1, Math.min(30, Number(args.limit) || 12));
      const bucket = readDiceBucket(ctx.vars);
      const combined = [...bucket.recentRolls, ...bucket.pendingRolls].slice(-limit);
      if (combined.length === 0) {
        return { text: '当前分支尚无掷骰记录。', data: [] };
      }
      return {
        text: [
          `🎲 **最近 ${combined.length} 条骰点记录**：`,
          ...combined.map((r, idx) => `${idx + 1}. ${r.summaryLine}`),
        ].join('\n'),
        data: combined,
      };
    },

    clear_history(_args, _ctx) {
      return {
        text: '已清空当前分支的骰点历史记录。',
        varsPatch: { _dice: null },
      };
    },
  },

  afterCommitTurn(draft, ctx) {
    const bucket = readDiceBucket(ctx.vars);
    if (bucket.pendingRolls.length === 0) return;

    const visibleRolls = bucket.pendingRolls.filter((r) => !r.silent);
    const nextRecent = [...bucket.recentRolls, ...bucket.pendingRolls].slice(-30);
    const varsPatch = buildDiceVarsPatch({
      pendingRolls: [],
      recentRolls: nextRecent,
      decks: bucket.decks,
    });

    if (visibleRolls.length === 0) {
      return { varsPatch };
    }

    const lines = visibleRolls.map((r, idx) => {
      if (r.secret) {
        const shownLabel = r.publicLabel !== undefined ? r.publicLabel : (r.reason || '');
        return `${idx + 1}. 🔒 **暗骰**${shownLabel ? `【${shownLabel}】` : ''}（点数已由导游留档）`;
      }
      return `${idx + 1}. ${r.summaryLine}`;
    });

    const panel: StoryPanel = {
      key: 'ext_dice_rolls',
      title: `🎲 本轮骰点记录（${visibleRolls.length} 次）`,
      content: lines.join('\n'),
      collapsible: true,
      defaultCollapsed: false,
    };

    const existingWithoutDice = draft.panels.filter((p) => p.key !== 'ext_dice_rolls');

    return {
      panels: [...existingWithoutDice, panel],
      varsPatch,
    };
  },
};

const BUILTIN_EXTENSIONS: LoadedExtension[] = [
  {
    manifest: DICE_MANIFEST,
    promptMarkdown: DICE_EXTENSION_PROMPT,
    module: DICE_MODULE,
  },
];

// ============================================================================
// Extension Discovery, Dynamic Hot-Reloading & Lifecycle Runners
// ============================================================================

const extModuleCache = new Map<string, { mtime: number; mod: AgyExtensionModule }>();

async function loadCustomExtensionModule(entryPath: string): Promise<AgyExtensionModule | null> {
  if (!fs.existsSync(entryPath)) return null;
  try {
    const mtime = Math.trunc(fs.statSync(entryPath).mtimeMs);
    const cached = extModuleCache.get(entryPath);
    if (cached && cached.mtime === mtime) return cached.mod;

    let loaded: Record<string, unknown>;
    try {
      const modUrl = `${pathToFileURL(entryPath).href}?v=${mtime}`;
      loaded = (await import(/* @vite-ignore */ modUrl)) as Record<string, unknown>;
    } catch {
      const source = fs.readFileSync(entryPath, 'utf8');
      const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
      loaded = (await import(/* @vite-ignore */ dataUrl)) as Record<string, unknown>;
    }
    const candidate = (
      loaded.default && typeof loaded.default === 'object' ? loaded.default : loaded
    ) as AgyExtensionModule;
    extModuleCache.set(entryPath, { mtime, mod: candidate });
    return candidate;
  } catch (err) {
    process.stderr.write(
      `[AgyTavern Extensions] Failed to load ${entryPath}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return null;
  }
}

function readCustomExtensionManifests(store: TavernStore): Array<{
  manifest: AgyExtensionManifest;
  dirPath: string;
}> {
  const root = store.extensionsRootDir();
  if (!fs.existsSync(root)) return [];
  const out: Array<{ manifest: AgyExtensionManifest; dirPath: string }> = [];

  for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const dirPath = path.join(root, dirent.name);
    const manifestPath = path.join(dirPath, 'extension.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<AgyExtensionManifest>;
      const id = String(raw.id || dirent.name).trim();
      if (!id) continue;
      const relDir = path.relative(store.rootDir, dirPath).split(path.sep).join('/');
      out.push({
        dirPath,
        manifest: {
          id,
          name: String(raw.name || id).trim(),
          version: typeof raw.version === 'string' ? raw.version : undefined,
          description: String(raw.description || '').trim(),
          icon: typeof raw.icon === 'string' ? raw.icon : '🧩',
          builtin: false,
          dir: relDir,
          promptFile: typeof raw.promptFile === 'string' ? raw.promptFile : 'prompt.md',
          entry: typeof raw.entry === 'string' ? raw.entry : 'index.mjs',
          slashCommands: Array.isArray(raw.slashCommands) ? raw.slashCommands : [],
          actions: Array.isArray(raw.actions) ? raw.actions : [],
        },
      });
    } catch (err) {
      process.stderr.write(
        `[AgyTavern Extensions] Invalid manifest ${manifestPath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  return out;
}

/**
 * List all available extensions (built-in + custom `data/extensions/<id>/`).
 * A custom extension with the same `id` overrides a built-in extension.
 */
export function listAvailableExtensions(store: TavernStore): AgyExtensionManifest[] {
  const byId = new Map<string, AgyExtensionManifest>();
  for (const b of BUILTIN_EXTENSIONS) {
    byId.set(b.manifest.id, b.manifest);
  }
  for (const c of readCustomExtensionManifests(store)) {
    byId.set(c.manifest.id, c.manifest);
  }
  return Array.from(byId.values());
}

/**
 * Load all extensions currently mounted on `campaign.activeExtensionIds`.
 */
export async function loadActiveCampaignExtensions(
  store: TavernStore,
  campaign: CampaignMeta,
): Promise<LoadedExtension[]> {
  const activeIds = Array.isArray(campaign.activeExtensionIds) ? campaign.activeExtensionIds : [];
  if (activeIds.length === 0) return [];

  const builtinMap = new Map<string, LoadedExtension>(
    BUILTIN_EXTENSIONS.map((b) => [b.manifest.id, b]),
  );
  const customMap = new Map(
    readCustomExtensionManifests(store).map((c) => [c.manifest.id, c]),
  );

  const loaded: LoadedExtension[] = [];
  for (const id of activeIds) {
    const custom = customMap.get(id);
    if (custom) {
      const promptFile = custom.manifest.promptFile || 'prompt.md';
      const entryFile = custom.manifest.entry || 'index.mjs';
      const promptPath = path.resolve(custom.dirPath, promptFile);
      const entryPath = path.resolve(custom.dirPath, entryFile);

      let promptMarkdown = '';
      if (isPathInside(custom.dirPath, promptPath) && fs.existsSync(promptPath)) {
        try {
          promptMarkdown = fs.readFileSync(promptPath, 'utf8').trim();
        } catch {
          promptMarkdown = '';
        }
      }
      const mod = isPathInside(custom.dirPath, entryPath)
        ? await loadCustomExtensionModule(entryPath)
        : null;
      loaded.push({
        manifest: custom.manifest,
        promptMarkdown,
        module: mod,
      });
      continue;
    }

    const builtin = builtinMap.get(id);
    if (builtin) {
      loaded.push(builtin);
    }
  }
  return loaded;
}

export async function runExtensionsSessionStart(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branchId?: string;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  sections: string[];
}): Promise<{ sections: string[]; vars: Record<string, unknown> }> {
  const { store, campaign, branchId, card, preset } = params;
  const exts = await loadActiveCampaignExtensions(store, campaign);
  let sections = [...params.sections];
  let vars = store.getCampaignVars(campaign.id, branchId);

  for (const ext of exts) {
    if (ext.promptMarkdown) {
      sections.push(ext.promptMarkdown);
    }
    if (ext.module?.beforeSessionStart) {
      try {
        const res = await ext.module.beforeSessionStart({
          store,
          campaign,
          branchId,
          card,
          preset,
          vars,
          sections,
        });
        if (res && typeof res === 'object') {
          if (Array.isArray(res.extraSections)) {
            sections = [...sections, ...res.extraSections.filter((s) => typeof s === 'string' && s.trim())];
          }
          if (res.varsPatch && typeof res.varsPatch === 'object') {
            vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
          }
        }
      } catch (err) {
        process.stderr.write(
          `[AgyTavern Extensions] beforeSessionStart(${ext.manifest.id}) error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }
  return { sections, vars };
}

export async function runExtensionsSlashCommand(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branchId?: string;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  rawInput: string;
  cmdInput: string;
  mode: RpMode;
  turnCount: number;
}): Promise<(ExtensionSlashResult & { extensionId: string }) | null> {
  const { store, campaign, branchId, card, preset, rawInput, cmdInput, mode, turnCount } = params;
  const slashMatch = cmdInput.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!slashMatch) return null;

  const cmdName = slashMatch[1].toLowerCase();
  const argsText = (slashMatch[2] || '').trim();
  const exts = await loadActiveCampaignExtensions(store, campaign);
  if (exts.length === 0) return null;

  let vars = store.getCampaignVars(campaign.id, branchId);
  for (const ext of exts) {
    const specs = ext.manifest.slashCommands || [];
    const matched = specs.some(
      (s) =>
        s.name.toLowerCase() === cmdName ||
        (Array.isArray(s.aliases) && s.aliases.some((a) => a.toLowerCase() === cmdName)),
    );
    if (!matched || !ext.module?.onSlashCommand) continue;

    try {
      const res = await ext.module.onSlashCommand({
        store,
        campaign,
        branchId,
        card,
        preset,
        vars,
        command: cmdName,
        argsText,
        rawInput,
        mode,
        turnCount,
      });
      if (res && typeof res === 'object') {
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
        }
        return { ...res, extensionId: ext.manifest.id };
      }
    } catch (err) {
      return {
        extensionId: ext.manifest.id,
        terminate: true,
        userMarkdown: `> ⚠️ **扩展「${ext.manifest.name}」执行 \`/${cmdName}\` 出错**：${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }
  return null;
}

export async function runExtensionsBeforeTurn(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branchId?: string;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  lastUserInput: string;
  turnCount: number;
  mode: RpMode;
}): Promise<{ extraBlocks: string[]; vars: Record<string, unknown> }> {
  const { store, campaign, branchId, card, preset, lastUserInput, turnCount, mode } = params;
  const exts = await loadActiveCampaignExtensions(store, campaign);
  const extraBlocks: string[] = [];
  let vars = store.getCampaignVars(campaign.id, branchId);

  for (const ext of exts) {
    if (!ext.module?.beforeTurn) continue;
    try {
      const res = await ext.module.beforeTurn({
        store,
        campaign,
        branchId,
        card,
        preset,
        vars,
        lastUserInput,
        turnCount,
        mode,
      });
      if (res && typeof res === 'object') {
        if (typeof res.extraTail === 'string' && res.extraTail.trim()) {
          extraBlocks.push(res.extraTail.trim());
        }
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
        }
      }
    } catch (err) {
      process.stderr.write(
        `[AgyTavern Extensions] beforeTurn(${ext.manifest.id}) error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  return { extraBlocks, vars };
}

export async function runExtensionsAfterCommit(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branchId?: string;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  draft: PostCommitDraft;
}): Promise<{ draft: PostCommitDraft; vars: Record<string, unknown> }> {
  const { store, campaign, branchId, card, preset } = params;
  const exts = await loadActiveCampaignExtensions(store, campaign);
  let vars = store.getCampaignVars(campaign.id, branchId);
  if (exts.length === 0) {
    return { draft: params.draft, vars };
  }
  let draft: PostCommitDraft = {
    ...params.draft,
    tags: { ...(params.draft.tags || {}) },
    panels: [...(params.draft.panels || [])],
  };

  for (const ext of exts) {
    if (!ext.module?.afterCommitTurn) continue;
    try {
      const res = await ext.module.afterCommitTurn(draft, {
        store,
        campaign,
        branchId,
        card,
        preset,
        vars,
      });
      if (res && typeof res === 'object') {
        if (typeof res.game === 'string') draft.game = res.game;
        if (typeof res.comment === 'string') draft.comment = res.comment;
        if (typeof res.commentLabel === 'string') draft.commentLabel = res.commentLabel;
        if (Array.isArray(res.options)) draft.options = res.options;
        if (res.tags && typeof res.tags === 'object') draft.tags = { ...draft.tags, ...res.tags };
        if (Array.isArray(res.panels)) draft.panels = res.panels;
        if (res.status && typeof res.status === 'object') {
          draft.status = { ...(draft.status || {}), ...res.status };
        }
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
        }
      }
    } catch (err) {
      process.stderr.write(
        `[AgyTavern Extensions] afterCommitTurn(${ext.manifest.id}) error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  return { draft, vars };
}

function formatExtensionHelpMarkdown(
  manifest: AgyExtensionManifest,
  filterAction?: string,
): string {
  const actions = manifest.actions || [];
  const wanted = filterAction?.trim().toLowerCase();
  const matched = wanted
    ? actions.filter((a) => a.name.toLowerCase() === wanted)
    : actions;
  const shown = matched.length > 0 ? matched : actions;

  const lines: string[] = [
    `### ${manifest.icon || '🧩'} ${manifest.name}（\`${manifest.id}\`）动作与参数参考`,
  ];
  if (manifest.description) {
    lines.push(manifest.description);
  }
  if (shown.length === 0) {
    lines.push('_该扩展未声明可调用动作。_');
  } else {
    lines.push('');
    for (const a of shown) {
      lines.push(`- **\`${a.name}\`**：${a.description}`);
      if (a.parameters) {
        lines.push(`  - 参数：\`${a.parameters}\``);
      }
    }
  }
  if (!wanted && Array.isArray(manifest.slashCommands) && manifest.slashCommands.length > 0) {
    lines.push('', '**快捷斜杠命令**：');
    for (const sc of manifest.slashCommands) {
      lines.push(`- \`${sc.usage}\` — ${sc.description}`);
    }
  }
  return lines.join('\n');
}

function normalizeActionArgsWithAliases(
  rawArgs: Record<string, unknown>,
  argAliases?: Record<string, string>,
): Record<string, unknown> {
  const effectiveArgs: Record<string, unknown> = { ...(rawArgs || {}) };
  if (!argAliases || typeof argAliases !== 'object') {
    return effectiveArgs;
  }
  for (const [aliasKey, canonicalKey] of Object.entries(argAliases)) {
    if (!aliasKey || !canonicalKey || aliasKey === canonicalKey) continue;
    if (!(aliasKey in effectiveArgs) || effectiveArgs[aliasKey] === undefined) continue;
    const aliasVal = effectiveArgs[aliasKey];
    const existingVal = effectiveArgs[canonicalKey];
    if (existingVal === undefined) {
      effectiveArgs[canonicalKey] = aliasVal;
    } else if (Array.isArray(existingVal) && Array.isArray(aliasVal)) {
      effectiveArgs[canonicalKey] = [...existingVal, ...aliasVal];
    }
    delete effectiveArgs[aliasKey];
  }
  return effectiveArgs;
}

/**
 * Invoke an extension action from the unified MCP tool `rp_ext_call`.
 */
export async function invokeExtensionAction(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branchId?: string;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  extensionId: string;
  actionName: string;
  args: Record<string, unknown>;
}): Promise<ExtensionActionResult> {
  const { store, campaign, branchId, card, preset, extensionId, actionName, args } = params;
  const exts = await loadActiveCampaignExtensions(store, campaign);

  if (!extensionId || extensionId === 'list') {
    if (exts.length === 0) {
      return {
        text: '当前剧目尚未挂载任何扩展（可在右侧 AgyTavern → 设置 → 扩展与变量 中为本剧目勾选启用，例如 `dice` 骰子扩展）。',
        data: [],
      };
    }
    const lines = [
      `当前剧目已挂载 ${exts.length} 个扩展（可传 \`action: "help"\` 查看任意扩展的完整参数签名）：`,
      ...exts.map((e) => {
        const acts = (e.manifest.actions || []).map((a) => `\`${a.name}\``).join(', ') || '无动作';
        return `- ${e.manifest.icon || '🧩'} **${e.manifest.name}** (\`${e.manifest.id}\`) · 动作：${acts}`;
      }),
    ];
    return {
      text: lines.join('\n'),
      data: exts.map((e) => e.manifest),
    };
  }

  const target = exts.find((e) => e.manifest.id === extensionId);
  if (!target) {
    const allAvail = listAvailableExtensions(store);
    const exists = allAvail.some((e) => e.id === extensionId);
    return {
      isError: true,
      text: exists
        ? `扩展「${extensionId}」尚未挂载到当前剧目「${campaign.name}」。请先在右侧 AgyTavern → 设置 → 扩展与变量 中为当前剧目勾选启用。`
        : `未找到扩展「${extensionId}」。当前可用扩展：${allAvail.map((e) => `\`${e.id}\``).join('、') || '无'}。`,
    };
  }

  const normalizedAction = String(actionName || '').trim();
  const fn = target.module?.actions?.[normalizedAction];

  if (
    !fn &&
    (!normalizedAction ||
      normalizedAction === 'help' ||
      normalizedAction === 'schema' ||
      normalizedAction === 'describe')
  ) {
    const filterAction =
      args && typeof args.action === 'string' ? args.action.trim() : undefined;
    return {
      text: formatExtensionHelpMarkdown(target.manifest, filterAction),
      data: {
        extension: target.manifest.id,
        actions: target.manifest.actions || [],
      },
    };
  }

  if (!fn) {
    const availActions = Object.keys(target.module?.actions || {});
    return {
      isError: true,
      text: `扩展「${target.manifest.name}」不存在动作 \`${normalizedAction}\`。可用动作：${
        availActions.map((a) => `\`${a}\``).join('、') || '无'
      }。\n提示：调用 \`action: "help"\` 可查看全部动作的完整参数签名。`,
    };
  }

  const actionSpec = (target.manifest.actions || []).find((a) => a.name === normalizedAction);
  const effectiveArgs = normalizeActionArgsWithAliases(args || {}, actionSpec?.argAliases);

  const vars = store.getCampaignVars(campaign.id, branchId);
  try {
    const result = await fn(effectiveArgs, {
      store,
      campaign,
      branchId,
      card,
      preset,
      vars,
    });
    if (result.varsPatch && typeof result.varsPatch === 'object') {
      store.mergeCampaignVars(campaign.id, result.varsPatch, branchId);
    }
    return result;
  } catch (err) {
    return {
      isError: true,
      text: `扩展「${target.manifest.name}」执行 \`${normalizedAction}\` 失败：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
