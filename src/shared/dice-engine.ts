import crypto from 'node:crypto';

export type DiceRuleset = 'auto' | 'anko' | 'coc' | 'dnd' | 'plain';

export type DiceOutcomeTier =
  | 'critical_success'
  | 'extreme_success'
  | 'hard_success'
  | 'success'
  | 'failure'
  | 'fumble'
  | 'anko_crit_pending'
  | 'info';

export interface DiceTermBreakdown {
  raw: string;
  sign: 1 | -1;
  kind: 'dice' | 'coc_bp' | 'constant';
  count?: number;
  sides?: number;
  rolls?: number[];
  kept?: number[];
  dropped?: number[];
  /** For COC bonus/penalty tens dice */
  tensDice?: number[];
  unitsDie?: number;
  modifierLabel?: string;
  subtotal: number;
}

export interface DiceRollRequest {
  /** Dice expression, e.g. "1d100", "3d6+5", "1d100<=65", "1d100b1<=60", "2d20kh1+4>=15" */
  expr?: string;
  /** Reason / skill / Anko question label */
  reason?: string;
  /** Ruleset hint (default 'auto') */
  ruleset?: DiceRuleset;
  /** Optional explicit comparison target (overrides or supplements inline <= / >=) */
  target?: number;
  /** Comparison operator when explicit target is supplied */
  comparator?: '<=' | '<' | '>=' | '>';
  /** COC 7e bonus dice (1 or 2) */
  bonusDice?: number;
  /** COC 7e penalty dice (1 or 2) */
  penaltyDice?: number;
  /** D&D 5e advantage (converts 1d20 -> 2d20kh1) */
  advantage?: boolean;
  /** D&D 5e disadvantage (converts 1d20 -> 2d20kl1) */
  disadvantage?: boolean;
  /** Anko option table (auto-matches range prefixes like "1-3 ..." or 1-based index) */
  options?: string[];
  /** Hidden KP/DM roll */
  secret?: boolean;
  /** Silent behind-the-screen roll (implies secret=true and omits from player-facing TurnBar dice panel) */
  silent?: boolean;
  /** Optional spoiler-safe label shown to player in turn roll panel when secret=true (pass "" to hide label completely) */
  publicLabel?: string;
  /** Who initiated the roll ('player' | 'director') */
  roller?: 'player' | 'director';
}

export interface DiceRollResult {
  expression: string;
  normalizedExpr: string;
  reason?: string;
  ruleset: Exclude<DiceRuleset, 'auto'>;
  total: number;
  terms: DiceTermBreakdown[];
  target?: number;
  comparator?: '<=' | '<' | '>=' | '>';
  tier: DiceOutcomeTier;
  tierLabel: string;
  matchedOption?: string;
  matchedOptionIndex?: number;
  naturalD20?: number;
  secret?: boolean;
  silent?: boolean;
  publicLabel?: string;
  roller: 'player' | 'director';
  timestamp: string;
  summaryLine: string;
}

const MAX_DICE_COUNT = 100;
const MAX_DICE_SIDES = 100_000;
const MAX_TERMS = 20;

function randomDie(sides: number): number {
  return crypto.randomInt(1, sides + 1);
}

/**
 * Roll a COC 7th-edition percentile die with bonus (>0) or penalty (<0) tens dice.
 * Units die: 0..9; tens dice: 0..9 (00 + 0 = 100).
 */
function rollCocPercentile(bpDelta: number): DiceTermBreakdown {
  const clamped = Math.max(-2, Math.min(2, Math.trunc(bpDelta)));
  const units = crypto.randomInt(0, 10);
  const tensCount = 1 + Math.abs(clamped);
  const tensDice: number[] = [];
  for (let i = 0; i < tensCount; i++) {
    tensDice.push(crypto.randomInt(0, 10));
  }
  const candidates = tensDice.map((t) => {
    const val = t * 10 + units;
    return val === 0 ? 100 : val;
  });
  const chosen = clamped > 0 ? Math.min(...candidates) : Math.max(...candidates);
  const label = clamped > 0 ? `b${clamped}` : clamped < 0 ? `p${Math.abs(clamped)}` : '';
  return {
    raw: `1d100${label}`,
    sign: 1,
    kind: 'coc_bp',
    count: 1,
    sides: 100,
    rolls: candidates,
    kept: [chosen],
    dropped: candidates.filter((_, idx) => idx !== candidates.indexOf(chosen)),
    tensDice,
    unitsDie: units,
    modifierLabel: label ? (clamped > 0 ? `奖励骰×${clamped}` : `惩罚骰×${Math.abs(clamped)}`) : undefined,
    subtotal: chosen,
  };
}

function parseOptionRange(optionText: string): [number, number] | null {
  const clean = optionText.trim();
  // Match leading "1-3", "1~3", "1–3", "[1-3]", "1-3.", "1-3:"
  const rangeMatch = clean.match(/^[\[(【]?\s*(\d+)\s*[-~～–—]\s*(\d+)\s*[\])】]?(?:[\s.:：、,，-]|$)/);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      return [Math.min(a, b), Math.max(a, b)];
    }
  }
  // Match leading single number "10.", "10:", "10 "
  const singleMatch = clean.match(/^[\[(【]?\s*(\d+)\s*[\])】]?(?:[\s.:：、,，]|$)/);
  if (singleMatch) {
    const n = Number(singleMatch[1]);
    if (Number.isFinite(n)) return [n, n];
  }
  return null;
}

function matchAnkoOption(
  total: number,
  options: string[],
): { matchedOption?: string; matchedOptionIndex?: number } {
  if (!options || options.length === 0) return {};
  // 1. Prefer explicit numeric range prefixes (e.g. "1-3 遇到强敌", "10 大成功/大失败")
  const hasAnyExplicitRange = options.some((opt) => parseOptionRange(opt) !== null);
  if (hasAnyExplicitRange) {
    for (let i = 0; i < options.length; i++) {
      const range = parseOptionRange(options[i]);
      if (range && total >= range[0] && total <= range[1]) {
        return { matchedOption: options[i].trim(), matchedOptionIndex: i + 1 };
      }
    }
  }
  // 2. Fallback to 1-based index match
  if (total >= 1 && total <= options.length) {
    return { matchedOption: options[total - 1].trim(), matchedOptionIndex: total };
  }
  return {};
}

function inferMaxOptionNumber(options: string[]): number {
  let maxNum = options.length;
  for (const opt of options) {
    const r = parseOptionRange(opt);
    if (r && r[1] > maxNum) maxNum = r[1];
  }
  return Math.max(2, maxNum);
}

function evaluateCoc7e(total: number, target: number): { tier: DiceOutcomeTier; tierLabel: string } {
  const safeTarget = Math.max(1, Math.round(target));
  const fumbleThreshold = safeTarget < 50 ? 96 : 100;
  if (total === 1) {
    return { tier: 'critical_success', tierLabel: '✨ 大成功' };
  }
  if (total >= fumbleThreshold) {
    return { tier: 'fumble', tierLabel: '💥 大失败' };
  }
  if (total <= Math.floor(safeTarget / 5)) {
    return { tier: 'extreme_success', tierLabel: '🎯 极难成功' };
  }
  if (total <= Math.floor(safeTarget / 2)) {
    return { tier: 'hard_success', tierLabel: '✅ 困难成功' };
  }
  if (total <= safeTarget) {
    return { tier: 'success', tierLabel: '✅ 常规成功' };
  }
  return { tier: 'failure', tierLabel: '❌ 失败' };
}

function evaluateDnd5e(
  total: number,
  target: number | undefined,
  comparator: '<=' | '<' | '>=' | '>' | undefined,
  naturalD20: number | undefined,
): { tier: DiceOutcomeTier; tierLabel: string } {
  if (naturalD20 === 20) {
    return { tier: 'critical_success', tierLabel: '✨ 大成功 (Nat 20)' };
  }
  if (naturalD20 === 1) {
    return { tier: 'fumble', tierLabel: '💥 大失败 (Nat 1)' };
  }
  if (target !== undefined) {
    const op = comparator || '>=';
    const ok =
      op === '>=' ? total >= target : op === '>' ? total > target : op === '<=' ? total <= target : total < target;
    return ok
      ? { tier: 'success', tierLabel: `✅ 成功 (${total} ${op} ${target})` }
      : { tier: 'failure', tierLabel: `❌ 失败 (${total} vs ${op}${target})` };
  }
  return { tier: 'info', tierLabel: `点数 ${total}` };
}

function formatTermDetail(t: DiceTermBreakdown, idx: number): string {
  const prefix = idx === 0 ? (t.sign === -1 ? '-' : '') : t.sign === -1 ? ' - ' : ' + ';
  if (t.kind === 'constant') {
    return `${prefix}${Math.abs(t.subtotal)}`;
  }
  if (t.kind === 'coc_bp') {
    const candText = (t.rolls || []).join('/');
    return `${prefix}[${candText} → ${t.subtotal}${t.modifierLabel ? ` (${t.modifierLabel})` : ''}]`;
  }
  const rolls = t.rolls || [];
  if (t.dropped && t.dropped.length > 0) {
    const keptStr = (t.kept || []).join(', ');
    const dropStr = t.dropped.join(', ');
    return `${prefix}[取:${keptStr} | 弃:${dropStr}]`;
  }
  return `${prefix}[${rolls.join(', ')}]`;
}

/**
 * Evaluate a single dice roll request using OS CSPRNG (`crypto.randomInt`).
 */
export function rollDice(req: DiceRollRequest): DiceRollResult {
  const roller = req.roller || 'director';
  const options = Array.isArray(req.options)
    ? req.options.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  // Default expression when omitted: 1dN for Anko options, otherwise 1d100
  let rawExpr = String(req.expr || '').trim();
  if (!rawExpr) {
    rawExpr = options.length > 0 ? `1d${inferMaxOptionNumber(options)}` : '1d100';
  }

  // Normalize fullwidth symbols & unicode operators
  let expr = rawExpr
    .replace(/\s+/g, '')
    .replace(/Ｄ/g, 'd')
    .replace(/＋/g, '+')
    .replace(/－/g, '-')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/＜/g, '<')
    .replace(/＞/g, '>');

  // Extract inline comparator & target (e.g. "1d100<=65" or "1d20+5>=15")
  let comparator: '<=' | '<' | '>=' | '>' | undefined = req.comparator;
  let target: number | undefined =
    typeof req.target === 'number' && Number.isFinite(req.target) ? req.target : undefined;

  const cmpMatch = expr.match(/(<=|>=|<|>)(-?\d+)$/);
  if (cmpMatch) {
    comparator = cmpMatch[1] as '<=' | '<' | '>=' | '>';
    target = Number(cmpMatch[2]);
    expr = expr.slice(0, cmpMatch.index);
  }

  // Handle explicit D&D advantage/disadvantage flags on simple d20 expressions
  if (req.advantage && !req.disadvantage && /^(?:1)?d20(?=$|[+-])/i.test(expr)) {
    expr = expr.replace(/^(?:1)?d20/i, '2d20kh1');
  } else if (req.disadvantage && !req.advantage && /^(?:1)?d20(?=$|[+-])/i.test(expr)) {
    expr = expr.replace(/^(?:1)?d20/i, '2d20kl1');
  }

  // Handle explicit COC bonus/penalty dice flags on 1d100
  const explicitBpDelta =
    (typeof req.bonusDice === 'number' && req.bonusDice > 0 ? Math.min(2, Math.trunc(req.bonusDice)) : 0) -
    (typeof req.penaltyDice === 'number' && req.penaltyDice > 0 ? Math.min(2, Math.trunc(req.penaltyDice)) : 0);

  if (!expr) {
    throw new Error(`无效的骰子表达式：「${rawExpr}」`);
  }

  // Tokenize into signed terms
  const termMatches = expr.match(/[+-]?[^+-]+/g);
  if (!termMatches || termMatches.length === 0 || termMatches.length > MAX_TERMS) {
    throw new Error(`无法解析骰子表达式：「${rawExpr}」（最多支持 ${MAX_TERMS} 项）`);
  }

  const terms: DiceTermBreakdown[] = [];
  let total = 0;
  let naturalD20: number | undefined;
  let isSingleD100 = false;
  let isSingleD10 = false;
  let isSingleD2 = false;
  let hasCocBp = false;
  let hasD20 = false;

  for (const rawTok of termMatches) {
    const sign: 1 | -1 = rawTok.startsWith('-') ? -1 : 1;
    const body = rawTok.replace(/^[+-]/, '');
    if (!body) throw new Error(`骰子表达式存在空项：「${rawExpr}」`);

    // 1. Plain integer constant
    if (/^\d+$/.test(body)) {
      const val = Number(body);
      if (!Number.isSafeInteger(val) || val > 1_000_000) {
        throw new Error(`常数值超出范围：${body}`);
      }
      terms.push({ raw: body, sign, kind: 'constant', subtotal: sign * val });
      total += sign * val;
      continue;
    }

    // 2. COC bonus/penalty percentile shorthand: 1d100b1 / d100p2 / b1 / p1
    const cocBpMatch = body.match(/^(?:(?:1)?d100)?([bp])([12])$/i);
    if (cocBpMatch) {
      if (sign === -1) throw new Error(`COC 奖惩骰不支持负号前缀：${rawTok}`);
      const kindChar = cocBpMatch[1].toLowerCase();
      const cnt = Number(cocBpMatch[2]);
      const delta = kindChar === 'b' ? cnt : -cnt;
      const bd = rollCocPercentile(delta);
      terms.push(bd);
      total += bd.subtotal;
      isSingleD100 = termMatches.length === 1;
      hasCocBp = true;
      continue;
    }

    // 3. Standard dice term: [count]d<sides>[khN|klN|dhN|dlN]
    const diceMatch = body.match(/^(\d*)d(\d+)(?:(kh|kl|dh|dl|k|h|l)(\d+))?$/i);
    if (!diceMatch) {
      throw new Error(`不支持的骰子语法：「${body}」（示例：1d100、3d6+5、2d20kh1、1d100b1<=65）`);
    }

    const count = diceMatch[1] ? Number(diceMatch[1]) : 1;
    const sides = Number(diceMatch[2]);
    if (!Number.isInteger(count) || count < 1 || count > MAX_DICE_COUNT) {
      throw new Error(`骰子颗数必须在 1~${MAX_DICE_COUNT} 之间（收到 ${count}）`);
    }
    if (!Number.isInteger(sides) || sides < 2 || sides > MAX_DICE_SIDES) {
      throw new Error(`骰子面数必须在 2~${MAX_DICE_SIDES} 之间（收到 d${sides}）`);
    }

    // If explicit COC bonus/penalty flag was provided on a 1d100 term
    if (count === 1 && sides === 100 && explicitBpDelta !== 0 && !diceMatch[3] && sign === 1) {
      const bd = rollCocPercentile(explicitBpDelta);
      terms.push(bd);
      total += bd.subtotal;
      isSingleD100 = termMatches.length === 1;
      hasCocBp = true;
      continue;
    }

    const rolls: number[] = [];
    for (let i = 0; i < count; i++) {
      rolls.push(randomDie(sides));
    }

    let kept = [...rolls];
    let dropped: number[] = [];
    let modifierLabel: string | undefined;

    if (diceMatch[3] && diceMatch[4]) {
      const op = diceMatch[3].toLowerCase();
      const n = Math.max(1, Math.min(count, Number(diceMatch[4])));
      const indexed = rolls.map((val, idx) => ({ val, idx }));

      if (op === 'kh' || op === 'k' || op === 'h') {
        indexed.sort((a, b) => b.val - a.val || a.idx - b.idx);
        kept = indexed.slice(0, n).map((x) => x.val);
        dropped = indexed.slice(n).map((x) => x.val);
        modifierLabel = `取高 ${n}`;
      } else if (op === 'kl' || op === 'l') {
        indexed.sort((a, b) => a.val - b.val || a.idx - b.idx);
        kept = indexed.slice(0, n).map((x) => x.val);
        dropped = indexed.slice(n).map((x) => x.val);
        modifierLabel = `取低 ${n}`;
      } else if (op === 'dh') {
        indexed.sort((a, b) => b.val - a.val || a.idx - b.idx);
        dropped = indexed.slice(0, n).map((x) => x.val);
        kept = indexed.slice(n).map((x) => x.val);
        modifierLabel = `弃高 ${n}`;
      } else if (op === 'dl') {
        indexed.sort((a, b) => a.val - b.val || a.idx - b.idx);
        dropped = indexed.slice(0, n).map((x) => x.val);
        kept = indexed.slice(n).map((x) => x.val);
        modifierLabel = `弃低 ${n}`;
      }
    }

    const sum = kept.reduce((acc, v) => acc + v, 0);
    terms.push({
      raw: body,
      sign,
      kind: 'dice',
      count,
      sides,
      rolls,
      kept,
      dropped,
      modifierLabel,
      subtotal: sign * sum,
    });
    total += sign * sum;

    if (sides === 20 && kept.length === 1 && sign === 1) {
      hasD20 = true;
      naturalD20 = kept[0];
    }
    if (termMatches.length === 1 && count === 1 && sign === 1) {
      if (sides === 100) isSingleD100 = true;
      if (sides === 10) isSingleD10 = true;
      if (sides === 2) isSingleD2 = true;
    }
  }

  // Resolve effective ruleset
  let effectiveRuleset: Exclude<DiceRuleset, 'auto'>;
  if (req.ruleset && req.ruleset !== 'auto') {
    effectiveRuleset = req.ruleset;
  } else if (options.length > 0) {
    effectiveRuleset = 'anko';
  } else if (hasCocBp || (isSingleD100 && target !== undefined && (comparator === '<=' || comparator === '<'))) {
    effectiveRuleset = 'coc';
  } else if (hasD20 && (target !== undefined || req.advantage || req.disadvantage || naturalD20 !== undefined)) {
    effectiveRuleset = 'dnd';
  } else if (isSingleD10 || isSingleD2) {
    effectiveRuleset = 'anko';
  } else {
    effectiveRuleset = 'plain';
  }

  // Evaluate outcome tier & matched option
  let tier: DiceOutcomeTier = 'info';
  let tierLabel = `结果 ${total}`;
  let matchedOption: string | undefined;
  let matchedOptionIndex: number | undefined;

  if (effectiveRuleset === 'anko') {
    if (options.length > 0) {
      const m = matchAnkoOption(total, options);
      matchedOption = m.matchedOption;
      matchedOptionIndex = m.matchedOptionIndex;
      if (matchedOption && /(大成功.*大失败|大失败.*大成功|crit.*fumble)/i.test(matchedOption)) {
        tier = 'anko_crit_pending';
        tierLabel = `⚡ 命中大成功/大失败位（请补掷 1d2：1=大成功 / 2=大失败）`;
      } else if (matchedOption) {
        tier = 'success';
        tierLabel = `🎯 命中：${matchedOption}`;
      } else {
        tier = 'info';
        tierLabel = `安科点数 ${total}`;
      }
    } else if (isSingleD2 && /(大成功|大失败|crit|fumble)/i.test(req.reason || '')) {
      tier = total === 1 ? 'critical_success' : 'fumble';
      tierLabel = total === 1 ? '✨ 大成功！(1d2=1)' : '💥 大失败！(1d2=2)';
    } else if (isSingleD10 && total === 10) {
      tier = 'anko_crit_pending';
      tierLabel = '⚡ 1d10=10（若第 10 项为大成功/大失败位，请补掷 1d2）';
    } else if (isSingleD100 && total <= 5) {
      tier = 'critical_success';
      tierLabel = `✨ 安科大成功区间 (${total})`;
    } else if (isSingleD100 && total >= 96) {
      tier = 'fumble';
      tierLabel = `💥 安科大失败区间 (${total})`;
    } else if (target !== undefined) {
      const op = comparator || '<=';
      const ok =
        op === '<=' ? total <= target : op === '<' ? total < target : op === '>=' ? total >= target : total > target;
      tier = ok ? 'success' : 'failure';
      tierLabel = ok ? `✅ 通过 (${total} ${op} ${target})` : `❌ 未通过 (${total} vs ${op}${target})`;
    }
  } else if (effectiveRuleset === 'coc') {
    if (target !== undefined) {
      const ev = evaluateCoc7e(total, target);
      tier = ev.tier;
      tierLabel = ev.tierLabel;
    } else if (isSingleD100 && total === 1) {
      tier = 'critical_success';
      tierLabel = '✨ 大成功 (1)';
    } else if (isSingleD100 && total === 100) {
      tier = 'fumble';
      tierLabel = '💥 大失败 (100)';
    }
  } else if (effectiveRuleset === 'dnd') {
    const ev = evaluateDnd5e(total, target, comparator, naturalD20);
    tier = ev.tier;
    tierLabel = ev.tierLabel;
  } else if (target !== undefined) {
    const op = comparator || '<=';
    const ok =
      op === '<=' ? total <= target : op === '<' ? total < target : op === '>=' ? total >= target : total > target;
    tier = ok ? 'success' : 'failure';
    tierLabel = ok ? `✅ 成功 (${total} ${op} ${target})` : `❌ 失败 (${total} vs ${op}${target})`;
  }

  const isSilent = req.silent === true;
  const isSecret = req.secret === true || isSilent;
  const normalizedExpr = `${expr}${target !== undefined ? `${comparator || '<='}${target}` : ''}`;
  const detail = terms.map((t, i) => formatTermDetail(t, i)).join('');
  const who = roller === 'player' ? '玩家' : '导游';
  const reasonTag = req.reason ? `【${req.reason}】` : '';
  const summaryLine = `${isSecret ? '🔒[暗骰] ' : ''}${who}${reasonTag} \`${normalizedExpr}\` → ${detail} = **${total}**${
    tierLabel && tierLabel !== `结果 ${total}` ? ` · ${tierLabel}` : ''
  }`;

  return {
    expression: rawExpr,
    normalizedExpr,
    ...(req.reason ? { reason: req.reason } : {}),
    ruleset: effectiveRuleset,
    total,
    terms,
    ...(target !== undefined ? { target } : {}),
    ...(comparator ? { comparator } : {}),
    tier,
    tierLabel,
    ...(matchedOption ? { matchedOption } : {}),
    ...(matchedOptionIndex !== undefined ? { matchedOptionIndex } : {}),
    ...(naturalD20 !== undefined ? { naturalD20 } : {}),
    ...(isSecret ? { secret: true } : {}),
    ...(isSilent ? { silent: true } : {}),
    ...(req.publicLabel !== undefined ? { publicLabel: req.publicLabel } : {}),
    roller,
    timestamp: new Date().toISOString(),
    summaryLine,
  };
}

/**
 * Parse a player `/r` or `/roll` argument string.
 * Supports:
 * - `/r 1d100` (pure local roll)
 * - `/r 1d100<=65` (pure local COC check)
 * - `/r 1d100<=65 侦查` or `/r 1d100<=65 我试着撬开铁门` (roll + action/reason)
 * - `/r anko 选项A | 选项B | 选项C` (quick Anko option table roll)
 * - `/r d20 adv +5>=15 敏捷豁免` / `/r 2d20kh1+5>=15 敏捷豁免`
 */
export function parseSlashRollArgs(argsText: string): {
  request: DiceRollRequest;
  trailingAction: string;
  isAnkoInlineTable: boolean;
} {
  const trimmed = argsText.trim();
  if (!trimmed) {
    return {
      request: { expr: '1d100', roller: 'player' },
      trailingAction: '',
      isAnkoInlineTable: false,
    };
  }

  // Shorthand: `/r anko 选项1 | 选项2 | 选项3` (or `/r 安科 ...`)
  const ankoMatch = trimmed.match(/^(?:anko|安科)\s+([\s\S]+)$/i);
  if (ankoMatch) {
    const rawOpts = ankoMatch[1]
      .split(/\s*[|｜/]\s*|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawOpts.length >= 2) {
      return {
        request: {
          options: rawOpts,
          ruleset: 'anko',
          reason: '安科选项表',
          roller: 'player',
        },
        trailingAction: '',
        isAnkoInlineTable: true,
      };
    }
  }

  // First token is the dice expression (e.g. "1d100<=65", "3d6+5", "2d20kh1+3>=14", "1d100b1<=50")
  const firstMatch = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const firstTok = (firstMatch?.[1] || '').trim();
  let rest = (firstMatch?.[2] || '').trim();

  // Optional immediate `adv`/`dis` token right after d20 expression
  let advantage = false;
  let disadvantage = false;
  const advMatch = rest.match(/^(adv|advantage|优势|dis|disadvantage|劣势)(?:\s+([\s\S]*))?$/i);
  if (advMatch) {
    const flag = advMatch[1].toLowerCase();
    if (flag === 'adv' || flag === 'advantage' || flag === '优势') advantage = true;
    else disadvantage = true;
    rest = (advMatch[2] || '').trim();
  }

  // Check if firstTok looks like a valid dice expression; if not, treat entire text as reason on 1d100
  const looksLikeDice = /^(?:\d*d\d+|b[12]|p[12])/i.test(firstTok);
  if (!looksLikeDice) {
    return {
      request: {
        expr: '1d100',
        reason: trimmed,
        roller: 'player',
      },
      trailingAction: trimmed,
      isAnkoInlineTable: false,
    };
  }

  return {
    request: {
      expr: firstTok,
      ...(advantage ? { advantage: true } : {}),
      ...(disadvantage ? { disadvantage: true } : {}),
      ...(rest ? { reason: rest.slice(0, 60) } : {}),
      roller: 'player',
    },
    trailingAction: rest,
    isAnkoInlineTable: false,
  };
}

// ============================================================================
// Generic True-Random Without-Replacement Draw Engine (Stateless & Named Decks)
// ============================================================================

const MAX_DRAW_POOL = 1000;
const MAX_DRAW_COUNT = 50;

export interface DiceDeckState {
  /** Short hash fingerprint of pool contents so pool changes reset cleanly without storing text */
  sig: string;
  /** 0-based pool indices already drawn in the current cycle (or sliding window history) */
  drawn: number[];
  /** 0-based pool indices from the immediately preceding draw (avoids back-to-back on reshuffle) */
  last: number[];
  /** Total draw operations performed on this deck */
  drawCount: number;
  updatedAt: string;
}

export interface DiceDrawRequest {
  /** Explicit candidate pool items (e.g. ["朴实直白", "热络外放", ...]) */
  pool?: string[];
  /** Shorthand integer pool 1..sides (e.g. sides: 6 -> ["1", "2", "3", "4", "5", "6"]) */
  sides?: number;
  /** Inclusive integer range [min, max] (e.g. [1, 6]) */
  range?: [number, number];
  /** Shorthand expression like "1d6", "d6", or "1-6" */
  expr?: string;
  /** Number of distinct items to draw (default 1; pass 0 with reset: true to reset a deck only) */
  count?: number;
  /** Temporary one-off exclusions for this draw (item string, leading number, or 1-based index) */
  exclude?: Array<string | number>;
  /** Optional named deck ID for branch-isolated cross-turn without-replacement memory */
  deck?: string;
  /** Optional sliding-window no-repeat size (avoids repeating the last N draws instead of full cycle) */
  window?: number;
  /** Clear existing deck history before drawing */
  reset?: boolean;
  /** Optional label/reason */
  reason?: string;
  /** Hidden KP/DM draw */
  secret?: boolean;
  /** Silent behind-the-screen draw (implies secret=true and omits from TurnBar panels) */
  silent?: boolean;
  /** Spoiler-safe TurnBar label when secret=true (without silent) */
  publicLabel?: string;
  /** Who initiated the draw */
  roller?: 'player' | 'director';
}

export interface DiceDrawResult {
  deck?: string;
  reason?: string;
  poolLabel: string;
  poolSize: number;
  drawn: string[];
  drawnIndices: number[];
  drawnNumbers?: number[];
  remainingCount: number;
  remaining?: string[];
  reshuffled: boolean;
  resetOnly?: boolean;
  window?: number;
  secret?: boolean;
  silent?: boolean;
  publicLabel?: string;
  roller: 'player' | 'director';
  timestamp: string;
  summaryLine: string;
  nextDeckState?: DiceDeckState;
}

function shuffleIndicesInPlace(arr: number[]): number[] {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function computePoolSignature(pool: string[]): string {
  return crypto.createHash('sha256').update(pool.join('\0')).digest('hex').slice(0, 12);
}

function resolveDrawPool(req: DiceDrawRequest): { pool: string[]; poolLabel: string } {
  if (Array.isArray(req.pool) && req.pool.length > 0) {
    const cleaned = req.pool.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (cleaned.length === 0) {
      throw new Error('候选池 `pool` 不能为空。');
    }
    if (cleaned.length > MAX_DRAW_POOL) {
      throw new Error(`候选池最多支持 ${MAX_DRAW_POOL} 项（收到 ${cleaned.length} 项）。`);
    }
    return { pool: cleaned, poolLabel: `${cleaned.length} 项候选池` };
  }

  if (typeof req.sides === 'number' && Number.isFinite(req.sides)) {
    const n = Math.trunc(req.sides);
    if (n < 2 || n > MAX_DRAW_POOL) {
      throw new Error(`面数 \`sides\` 必须在 2~${MAX_DRAW_POOL} 之间（收到 ${req.sides}）。`);
    }
    return {
      pool: Array.from({ length: n }, (_, i) => String(i + 1)),
      poolLabel: `1..${n}`,
    };
  }

  if (Array.isArray(req.range) && req.range.length === 2) {
    const a = Math.trunc(Number(req.range[0]));
    const b = Math.trunc(Number(req.range[1]));
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) {
      throw new Error('区间 `range` 无效：需为 [min, max] 且 max > min。');
    }
    const len = b - a + 1;
    if (len > MAX_DRAW_POOL) {
      throw new Error(`区间 \`range\` 跨度不能超过 ${MAX_DRAW_POOL}（收到 ${len}）。`);
    }
    return {
      pool: Array.from({ length: len }, (_, i) => String(a + i)),
      poolLabel: `${a}..${b}`,
    };
  }

  const expr = String(req.expr || '').trim().replace(/\s+/g, '');
  if (expr) {
    const dieMatch = expr.match(/^(?:1)?d(\d+)$/i);
    if (dieMatch) {
      const n = Number(dieMatch[1]);
      if (!Number.isInteger(n) || n < 2 || n > MAX_DRAW_POOL) {
        throw new Error(`表达式 \`${expr}\` 的面数必须在 2~${MAX_DRAW_POOL} 之间。`);
      }
      return {
        pool: Array.from({ length: n }, (_, i) => String(i + 1)),
        poolLabel: `1..${n}`,
      };
    }
    const rangeMatch = expr.match(/^(-?\d+)[-~～–—](-?\d+)$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (b <= a || b - a + 1 > MAX_DRAW_POOL) {
        throw new Error(`区间表达式 \`${expr}\` 无效或跨度超过 ${MAX_DRAW_POOL}。`);
      }
      return {
        pool: Array.from({ length: b - a + 1 }, (_, i) => String(a + i)),
        poolLabel: `${a}..${b}`,
      };
    }
    throw new Error(`不支持的抽样表达式「${expr}」（请使用 sides、pool、range 或如 "1d6" / "1-6"）。`);
  }

  throw new Error('请提供候选池 `pool`、面数 `sides`、区间 `range` 或简写 `expr`（如 `"1d6"`）。');
}

function resolveExcludedIndices(pool: string[], exclude?: Array<string | number>): Set<number> {
  const excluded = new Set<number>();
  if (!Array.isArray(exclude) || exclude.length === 0) return excluded;

  for (const raw of exclude) {
    if (raw === null || raw === undefined) continue;
    const str = String(raw).trim();
    if (!str) continue;

    let matched = false;
    for (let i = 0; i < pool.length; i += 1) {
      if (pool[i] === str) {
        excluded.add(i);
        matched = true;
      }
    }
    if (matched) continue;

    if (/^-?\d+$/.test(str)) {
      const num = Number(str);
      for (let i = 0; i < pool.length; i += 1) {
        const range = parseOptionRange(pool[i]);
        if (range && range[0] === num && range[1] === num) {
          excluded.add(i);
          matched = true;
        }
      }
      if (!matched && num >= 1 && num <= pool.length) {
        excluded.add(num - 1);
      }
    }
  }
  return excluded;
}

/**
 * Draw `count` distinct items without replacement from a pool or numeric range using CSPRNG,
 * optionally backed by a persistent branch-isolated deck state (full-cycle or sliding-window).
 */
export function drawFromPool(
  req: DiceDrawRequest,
  prevDeckState?: DiceDeckState | null,
): DiceDrawResult {
  const now = new Date().toISOString();
  const roller = req.roller || 'director';
  const deckName =
    typeof req.deck === 'string' && req.deck.trim() ? req.deck.trim().slice(0, 64) : undefined;
  const isSilent = req.silent === true;
  const isSecret = req.secret === true || isSilent;
  const rawCount = req.count === undefined ? 1 : Math.trunc(Number(req.count));

  if (req.reset === true && rawCount === 0 && deckName) {
    const summaryLine = `${isSecret ? '🔒[暗骰] ' : ''}♻️ 已重置牌堆 \`${deckName}\``;
    return {
      deck: deckName,
      ...(req.reason ? { reason: req.reason } : {}),
      poolLabel: '已重置',
      poolSize: 0,
      drawn: [],
      drawnIndices: [],
      remainingCount: 0,
      reshuffled: true,
      resetOnly: true,
      ...(isSecret ? { secret: true } : {}),
      ...(isSilent ? { silent: true } : {}),
      ...(req.publicLabel !== undefined ? { publicLabel: req.publicLabel } : {}),
      roller,
      timestamp: now,
      summaryLine,
      nextDeckState: undefined,
    };
  }

  const { pool, poolLabel } = resolveDrawPool(req);
  const poolSig = computePoolSignature(pool);
  const excludedSet = resolveExcludedIndices(pool, req.exclude);
  const usableIndices: number[] = [];
  for (let i = 0; i < pool.length; i += 1) {
    if (!excludedSet.has(i)) usableIndices.push(i);
  }

  if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > MAX_DRAW_COUNT) {
    throw new Error(`抽取数量 \`count\` 必须在 1~${MAX_DRAW_COUNT} 之间（收到 ${req.count}）。`);
  }
  if (rawCount > usableIndices.length) {
    throw new Error(
      `当前可用候选仅 ${usableIndices.length} 项（总池 ${pool.length} 项${
        excludedSet.size > 0 ? `，已排除 ${excludedSet.size} 项` : ''
      }），无法单次不放回抽取 ${rawCount} 项。`,
    );
  }

  const requestedWindow =
    typeof req.window === 'number' && Number.isFinite(req.window) && req.window > 0
      ? Math.trunc(req.window)
      : 0;
  const effectiveWindow =
    requestedWindow > 0
      ? Math.min(requestedWindow, Math.max(0, usableIndices.length - rawCount))
      : 0;

  let pickedIndices: number[] = [];
  let reshuffled = false;
  let remainingCount = 0;
  let remainingIndices: number[] = [];
  let nextDeckState: DiceDeckState | undefined;

  if (!deckName) {
    const shuffled = shuffleIndicesInPlace([...usableIndices]);
    pickedIndices = shuffled.slice(0, rawCount);
    remainingIndices = shuffled.slice(rawCount);
    remainingCount = remainingIndices.length;
  } else {
    const validPrev =
      !req.reset &&
      prevDeckState &&
      prevDeckState.sig === poolSig &&
      Array.isArray(prevDeckState.drawn)
        ? {
            drawn: prevDeckState.drawn.filter(
              (i) => Number.isInteger(i) && i >= 0 && i < pool.length,
            ),
            last: Array.isArray(prevDeckState.last)
              ? prevDeckState.last.filter((i) => Number.isInteger(i) && i >= 0 && i < pool.length)
              : [],
            drawCount: Number.isFinite(Number(prevDeckState.drawCount))
              ? Math.trunc(Number(prevDeckState.drawCount))
              : 0,
          }
        : {
            drawn: [],
            last: [],
            drawCount: prevDeckState?.drawCount ? Math.trunc(Number(prevDeckState.drawCount)) : 0,
          };

    if (effectiveWindow > 0) {
      const recentBlocked = new Set(validPrev.drawn.slice(-effectiveWindow));
      const eligible = usableIndices.filter((i) => !recentBlocked.has(i));
      const source = eligible.length >= rawCount ? eligible : usableIndices;
      pickedIndices = shuffleIndicesInPlace([...source]).slice(0, rawCount);
      const nextDrawn = [...validPrev.drawn, ...pickedIndices].slice(
        -Math.max(effectiveWindow, rawCount),
      );
      const nextBlocked = new Set(nextDrawn.slice(-effectiveWindow));
      remainingIndices = usableIndices.filter((i) => !nextBlocked.has(i));
      remainingCount = remainingIndices.length;
      nextDeckState = {
        sig: poolSig,
        drawn: nextDrawn,
        last: [...pickedIndices],
        drawCount: validPrev.drawCount + 1,
        updatedAt: now,
      };
    } else {
      const drawnSet = new Set(validPrev.drawn);
      const eligible = usableIndices.filter((i) => !drawnSet.has(i));

      let nextDrawn: number[];
      if (eligible.length >= rawCount) {
        pickedIndices = shuffleIndicesInPlace([...eligible]).slice(0, rawCount);
        nextDrawn = [...validPrev.drawn, ...pickedIndices];
        reshuffled = false;
      } else {
        const part1 = shuffleIndicesInPlace([...eligible]);
        const needMore = rawCount - part1.length;
        const part1Set = new Set(part1);
        const lastSet = new Set(validPrev.last);

        const freshWithoutLast = usableIndices.filter(
          (i) => !part1Set.has(i) && !lastSet.has(i),
        );
        const freshFallback = usableIndices.filter((i) => !part1Set.has(i));
        const freshSource =
          freshWithoutLast.length >= needMore ? freshWithoutLast : freshFallback;
        const part2 = shuffleIndicesInPlace([...freshSource]).slice(0, needMore);

        pickedIndices = [...part1, ...part2];
        nextDrawn = [...part2];
        reshuffled = true;
      }

      const nextDrawnSet = new Set(nextDrawn);
      remainingIndices = usableIndices.filter((i) => !nextDrawnSet.has(i));
      remainingCount = remainingIndices.length;
      nextDeckState = {
        sig: poolSig,
        drawn: nextDrawn,
        last: [...pickedIndices],
        drawCount: validPrev.drawCount + 1,
        updatedAt: now,
      };
    }
  }

  const drawn = pickedIndices.map((i) => pool[i]);
  const maybeNums = drawn.map((item) => {
    if (/^-?\d+$/.test(item)) return Number(item);
    const range = parseOptionRange(item);
    return range && range[0] === range[1] ? range[0] : null;
  });
  const drawnNumbers = maybeNums.every((n): n is number => n !== null) ? maybeNums : undefined;

  const who = roller === 'player' ? '玩家' : '导游';
  const reasonTag = req.reason ? `【${req.reason}】` : '';
  const deckTag = deckName
    ? `牌堆 \`${deckName}\`（${poolLabel} 抽 ${rawCount}）`
    : `不放回（${poolLabel} 抽 ${rawCount}）`;
  const resultText = drawn.length === 1 ? `**${drawn[0]}**` : `**[${drawn.join(' / ')}]**`;
  const statusBits: string[] = [];
  if (req.reset) statusBits.push('已重洗');
  else if (reshuffled) statusBits.push('♻️自动洗牌');
  if (effectiveWindow > 0) {
    statusBits.push(`滑窗避重 ${effectiveWindow}`);
  } else if (deckName) {
    statusBits.push(
      remainingCount === 0
        ? `余 0/${usableIndices.length}（下次自动重洗）`
        : `余 ${remainingCount}/${usableIndices.length}`,
    );
  }
  const summaryLine = `${isSecret ? '🔒[暗骰] ' : ''}${who}${reasonTag} ${deckTag} → ${resultText}${
    statusBits.length > 0 ? ` · ${statusBits.join(' · ')}` : ''
  }`;

  return {
    ...(deckName ? { deck: deckName } : {}),
    ...(req.reason ? { reason: req.reason } : {}),
    poolLabel,
    poolSize: pool.length,
    drawn,
    drawnIndices: pickedIndices,
    ...(drawnNumbers ? { drawnNumbers } : {}),
    remainingCount,
    ...(pool.length <= 24 ? { remaining: remainingIndices.map((i) => pool[i]) } : {}),
    reshuffled,
    ...(effectiveWindow > 0 ? { window: effectiveWindow } : {}),
    ...(isSecret ? { secret: true } : {}),
    ...(isSilent ? { silent: true } : {}),
    ...(req.publicLabel !== undefined ? { publicLabel: req.publicLabel } : {}),
    roller,
    timestamp: now,
    summaryLine,
    ...(nextDeckState ? { nextDeckState } : {}),
  };
}
