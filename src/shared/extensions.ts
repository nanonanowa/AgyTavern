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
  parseSlashRollArgs,
  rollDice,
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
}

function readDiceBucket(vars: Record<string, unknown>): {
  pendingRolls: DiceRollResult[];
  recentRolls: DiceRollResult[];
} {
  const raw = vars._dice;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { pendingRolls: [], recentRolls: [] };
  }
  const obj = raw as DiceVarsBucket;
  return {
    pendingRolls: Array.isArray(obj.pendingRolls) ? [...obj.pendingRolls] : [],
    recentRolls: Array.isArray(obj.recentRolls) ? [...obj.recentRolls] : [],
  };
}

function appendPendingRolls(
  vars: Record<string, unknown>,
  added: DiceRollResult[],
): Record<string, unknown> {
  const bucket = readDiceBucket(vars);
  const nextPending = [...bucket.pendingRolls, ...added].slice(-25);
  return {
    _dice: {
      pendingRolls: nextPending,
      recentRolls: bucket.recentRolls,
    },
  };
}

const DICE_EXTENSION_PROMPT = [
  '## 🎲 扩展规则：安科 / 跑团骰子（`dice`）',
  '本剧目已挂载骰子扩展。凡是需要随机裁决、安科选项表、数值判定或技能检定时，**严禁自行口头编造点数**，必须调用 `rp_ext_call` 获取点数后再按结果续写剧情：',
  '',
  '### 1. 工具调用方式（`rp_ext_call`）',
  '- 单次掷骰：`rp_ext_call({ extension: "dice", action: "roll", args: { expr: "1d10", reason: "推开门看到谁", options: ["1-3 青梅竹马", "4-6 神秘商人", "7-8 巡逻卫兵", "9 空房间", "10 大成功/大失败"] } })`',
  '- 批量连掷（已知的多项判定可一次掷完）：`rp_ext_call({ extension: "dice", action: "roll", args: { rolls: [{ expr: "1d100<=65", reason: "侦查检定", ruleset: "coc" }, { expr: "1d6", reason: "伤害" }] } })`',
  '- **中途停笔掷骰（完全支持）**：不仅可以在落笔前掷骰，**流式写正文到中途若临时出现新分叉、突发检定或命中大成功/大失败需补掷，请直接在该处停笔调用 `dice.roll`**，拿到真随机点数后在下一步继续续写后半段正文，待整楼全部写完再调 `rp_commit_turn`（系统会自动将本轮多段流式正文无缝拼接为同一楼，绝不可因“正文已写到一半”而跳过掷骰或暗编点数）。',
  '- 查看最近骰点记录：`rp_ext_call({ extension: "dice", action: "history" })`',
  '',
  '### 2. 支持的三类玩法',
  '- **安科（Anko）**：先清晰列出选项表（可带区间前缀如 `1-3`、`4-6`、`10 大成功/大失败`），再传 `options` 调用 `dice.roll`；若命中 `10`（大成功/大失败位），可紧接着补掷一次 `{ expr: "1d2", reason: "大成功/大失败判定" }`（`1=大成功，2=大失败`）。必须严格服从骰点结果，哪怕走向出人意料也绝不暗改点数！',
  '- **COC 7 版**：支持 `1d100<=目标值`（自动判定大成功 / 极难 / 困难 / 常规 / 失败 / 大失败）与奖惩骰（`1d100b1<=65` / `1d100p1<=65`，或参数 `bonusDice` / `penaltyDice`）。',
  '- **D&D 5e**：支持 `1d20+加值>=DC`、优劣势（`2d20kh1` / `2d20kl1` 或参数 `advantage: true` / `disadvantage: true`）以及自然 20 / 自然 1 判定；亦支持 `4d6kh3`、`3d6+2`、`1d8+1d4` 等任意复合骰式；暗骰可传 `secret: true`（若 `reason` 含未揭晓底牌，可附传 `publicLabel: "DM 幕后暗骰"` 或 `""` 防止底栏面板向玩家剧透事由）。',
  '',
  '### 3. 玩家手动掷骰',
  '- 玩家可随时在输入框发 `/r 1d100`、`/r 1d100<=65 我试着撬门` 或 `/r anko 选项A | 选项B | 选项C`；当本轮注入了 `[本轮玩家骰点结果]` 时，直接以该点数为准续写，无需重复掷骰。',
  '- 本轮所有明骰会在 `rp_commit_turn` 提交时自动汇总为折叠的 `🎲 本轮骰点记录` 面板供玩家核验。',
].join('\n');

const DICE_MANIFEST: AgyExtensionManifest = {
  id: 'dice',
  name: '安科与跑团骰子',
  version: '1.0.0',
  description:
    '支持安科选项表（含大成功/大失败补掷）、COC 7 版检定与奖惩骰、D&D 5e 优劣势与 DC 判定、/r 手动掷骰，并在楼层中附上骰点记录。',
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
        '{ expr?: string, reason?: string, publicLabel?: string, ruleset?: "auto"|"anko"|"coc"|"dnd"|"plain", target?: number, bonusDice?: 1|2, penaltyDice?: 1|2, advantage?: boolean, disadvantage?: boolean, options?: string[], secret?: boolean, rolls?: RollRequest[] }',
    },
    {
      name: 'history',
      description: '查看当前分支最近的骰点记录',
      parameters: '{ limit?: number }',
    },
    {
      name: 'clear_history',
      description: '清空当前分支的骰点记录',
      parameters: '{}',
    },
  ],
};

function parseSingleRollArg(raw: Record<string, unknown>): DiceRollRequest {
  return {
    expr: typeof raw.expr === 'string' ? raw.expr : typeof raw.expression === 'string' ? raw.expression : undefined,
    reason: typeof raw.reason === 'string' ? raw.reason.trim() : undefined,
    ruleset:
      raw.ruleset === 'anko' ||
      raw.ruleset === 'coc' ||
      raw.ruleset === 'dnd' ||
      raw.ruleset === 'plain' ||
      raw.ruleset === 'auto'
        ? raw.ruleset
        : 'auto',
    target: typeof raw.target === 'number' && Number.isFinite(raw.target) ? raw.target : undefined,
    comparator:
      raw.comparator === '<=' ||
      raw.comparator === '<' ||
      raw.comparator === '>=' ||
      raw.comparator === '>'
        ? raw.comparator
        : undefined,
    bonusDice: typeof raw.bonusDice === 'number' ? raw.bonusDice : undefined,
    penaltyDice: typeof raw.penaltyDice === 'number' ? raw.penaltyDice : undefined,
    advantage: raw.advantage === true,
    disadvantage: raw.disadvantage === true,
    options: Array.isArray(raw.options) ? raw.options.map(String) : undefined,
    secret: raw.secret === true,
    ...(typeof raw.publicLabel === 'string' ? { publicLabel: raw.publicLabel.trim() } : {}),
    roller: raw.roller === 'player' ? 'player' : 'director',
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
        const requests: DiceRollRequest[] = batchRaw
          ? batchRaw
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .slice(0, 12)
              .map(parseSingleRollArg)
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

    const lines = bucket.pendingRolls.map((r, idx) => {
      if (r.secret) {
        const shownLabel = r.publicLabel !== undefined ? r.publicLabel : (r.reason || '');
        return `${idx + 1}. 🔒 **暗骰**${shownLabel ? `【${shownLabel}】` : ''}（点数已由导游留档）`;
      }
      return `${idx + 1}. ${r.summaryLine}`;
    });

    const panel: StoryPanel = {
      key: 'ext_dice_rolls',
      title: `🎲 本轮骰点记录（${bucket.pendingRolls.length} 次）`,
      content: lines.join('\n'),
      collapsible: true,
      defaultCollapsed: false,
    };

    const existingWithoutDice = draft.panels.filter((p) => p.key !== 'ext_dice_rolls');
    const nextRecent = [...bucket.recentRolls, ...bucket.pendingRolls].slice(-30);

    return {
      panels: [...existingWithoutDice, panel],
      varsPatch: {
        _dice: {
          pendingRolls: [],
          recentRolls: nextRecent,
        },
      },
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

  // Utility listing when extensionId is empty or actionName === 'list'
  if (!extensionId || extensionId === 'list') {
    if (exts.length === 0) {
      return {
        text: '当前剧目尚未挂载任何扩展（可在右侧 AgyTavern → 设置 → 扩展与变量 中为本剧目勾选启用，例如 `dice` 骰子扩展）。',
        data: [],
      };
    }
    const lines = [
      `当前剧目已挂载 ${exts.length} 个扩展：`,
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

  const fn = target.module?.actions?.[actionName];
  if (!fn) {
    const availActions = Object.keys(target.module?.actions || {});
    return {
      isError: true,
      text: `扩展「${target.manifest.name}」不存在动作 \`${actionName}\`。可用动作：${
        availActions.map((a) => `\`${a}\``).join('、') || '无'
      }。`,
    };
  }

  const vars = store.getCampaignVars(campaign.id, branchId);
  try {
    const result = await fn(args || {}, {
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
      text: `扩展「${target.manifest.name}」执行 \`${actionName}\` 失败：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
