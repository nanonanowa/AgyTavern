import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import type {
  CampaignMeta,
  CharacterCardData,
  PostExtractTagRule,
  PostRegexRule,
  PreRule,
  PresetProfile,
  RpMode,
  StoryPanel,
  StoryTurn,
} from './types.js';
import type { TavernStore } from './storage.js';
import {
  runExtensionsAfterCommit,
  runExtensionsBeforeTurn,
  runExtensionsSessionStart,
} from './extensions.js';
import {
  applyHudPatch,
  hudRecordsEqual,
  interpolatePanelsWithHud,
  LIVE_HUD_VAR_KEY,
  normalizeHudPatchInput,
} from './hud-state.js';

export interface PresetProcessorModule {
  beforeSessionStart?: (ctx: {
    campaign: CampaignMeta;
    card: CharacterCardData | null;
    preset: PresetProfile;
    vars: Record<string, unknown>;
    sections: string[];
  }) =>
    | Promise<{
        sections?: string[];
        extraSections?: string[];
        varsPatch?: Record<string, unknown>;
      } | void>
    | {
        sections?: string[];
        extraSections?: string[];
        varsPatch?: Record<string, unknown>;
      }
    | void;

  beforeTurn?: (ctx: {
    campaign: CampaignMeta;
    card: CharacterCardData | null;
    preset: PresetProfile;
    vars: Record<string, unknown>;
    lastUserInput: string;
    turnCount: number;
    mode: RpMode;
  }) =>
    | Promise<{
        extraTail?: string;
        varsPatch?: Record<string, unknown>;
      } | void>
    | {
        extraTail?: string;
        varsPatch?: Record<string, unknown>;
      }
    | void;

  afterCommitTurn?: (
    turn: PostCommitDraft,
    ctx: {
      campaign: CampaignMeta;
      card: CharacterCardData | null;
      preset: PresetProfile;
      vars: Record<string, unknown>;
    },
  ) =>
    | Promise<(Partial<PostCommitDraft> & { varsPatch?: Record<string, unknown> }) | void>
    | (Partial<PostCommitDraft> & { varsPatch?: Record<string, unknown> })
    | void;
}

export interface PostCommitDraft {
  mode: RpMode;
  userMessage: string;
  game: string;
  options: string[];
  comment: string;
  commentLabel?: string;
  tags: Record<string, string>;
  hud?: Record<string, string>;
  panels: StoryPanel[];
  status?: StoryTurn['status'];
}

const processorCache = new Map<string, { mtime: number; mod: PresetProcessorModule }>();

async function loadCompanionProcessor(
  store: TavernStore,
  preset: PresetProfile | null,
): Promise<PresetProcessorModule | null> {
  if (!preset?.processorFile) return null;
  const fullPath = store.resolvePresetProcessorPath(preset.processorFile, preset.id);
  if (!fullPath || !fs.existsSync(fullPath)) return null;
  try {
    const mtime = Math.trunc(fs.statSync(fullPath).mtimeMs);
    const cached = processorCache.get(fullPath);
    if (cached && cached.mtime === mtime) return cached.mod;

    let loaded: Record<string, unknown>;
    try {
      const modUrl = `${pathToFileURL(fullPath).href}?v=${mtime}`;
      loaded = (await import(/* @vite-ignore */ modUrl)) as Record<string, unknown>;
    } catch {
      const source = fs.readFileSync(fullPath, 'utf8');
      const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
      loaded = (await import(/* @vite-ignore */ dataUrl)) as Record<string, unknown>;
    }
    const candidate = (loaded.default && typeof loaded.default === 'object'
      ? loaded.default
      : loaded) as PresetProcessorModule;
    processorCache.set(fullPath, { mtime, mod: candidate });
    return candidate;
  } catch (err) {
    process.stderr.write(
      `[AgyTavern] Failed to load processor ${preset.processorFile}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return null;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const STRAY_COT_BLOCK_RE = /<(?:think|think_nya|thinking)\b[^>]*>[\s\S]*?<\/(?:think|think_nya|thinking)>/gi;

export function applyPostRegexRules(
  draft: PostCommitDraft,
  rules: PostRegexRule[] | undefined,
): PostCommitDraft {
  if (!rules || rules.length === 0) return draft;
  // Strip any stray CoT blocks first so greedy card/preset regexes (e.g. MVU/UpdateVariable)
  // can never match text inside thinking tags and accidentally swallow story prose.
  let game = draft.game.replace(STRAY_COT_BLOCK_RE, '');
  let comment = draft.comment;
  for (const rule of rules) {
    if (!rule.pattern) continue;
    try {
      const re = new RegExp(rule.pattern, rule.flags ?? 'g');
      const target = rule.target || 'game';
      if (target === 'game' || target === 'all') {
        const nextGame = game.replace(re, rule.replacement ?? '');
        // Never allow a single regex rule to wipe non-empty story prose down to blank
        if (game.trim().length === 0 || nextGame.trim().length > 0) {
          game = nextGame;
        }
      }
      if (target === 'comment' || target === 'all') {
        comment = comment.replace(re, rule.replacement ?? '');
      }
    } catch {
      // skip invalid user regex safely
    }
  }
  return {
    ...draft,
    game: game.replace(/\n{3,}/g, '\n\n').trim(),
    comment: comment.trim(),
  };
}

export function applyPostExtractTagRules(
  draft: PostCommitDraft,
  rules: PostExtractTagRule[] | undefined,
): PostCommitDraft {
  if (!rules || rules.length === 0) return draft;
  let game = draft.game;
  const extracted: StoryPanel[] = [...draft.panels];

  for (const rule of rules) {
    const tag = String(rule.tag || '').trim();
    if (!tag || !/^[a-zA-Z0-9_-]+$/.test(tag)) continue;
    const strip = rule.stripFromGame !== false;

    if (tag.toLowerCase() === 'details') {
      const re = /<details\b[^>]*>([\s\S]*?)<\/details>/gi;
      let idx = 0;
      game = game.replace(re, (full, inner: string) => {
        idx += 1;
        let title = rule.title || '折叠详情';
        let body = String(inner || '');
        const sumMatch = body.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
        if (sumMatch) {
          title = sumMatch[1].replace(/<[^>]+>/g, '').trim() || title;
          body = body.replace(sumMatch[0], '');
        }
        const cleanedBody = body.trim();
        if (cleanedBody) {
          extracted.push({
            key: `details_${idx}`,
            title,
            content: cleanedBody,
            collapsible: rule.collapsible !== false,
            defaultCollapsed: rule.defaultCollapsed !== false,
          });
        }
        return strip ? '' : full;
      });
    } else {
      const escaped = escapeRegExp(tag);
      const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'gi');
      let idx = 0;
      game = game.replace(re, (full, inner: string) => {
        idx += 1;
        const cleanedBody = String(inner || '').trim();
        if (cleanedBody) {
          extracted.push({
            key: `${tag}_${idx}`,
            title: rule.title || tag,
            content: cleanedBody,
            collapsible: rule.collapsible !== false,
            defaultCollapsed: rule.defaultCollapsed ?? true,
          });
        }
        return strip ? '' : full;
      });
    }
  }

  return {
    ...draft,
    game: game.replace(/\n{3,}/g, '\n\n').trim(),
    panels: extracted,
  };
}

export function evaluateDeclarativePreRules(
  rules: PreRule[] | undefined,
  ctx: { mode: RpMode; turnCount: number; lastUserInput: string },
): string[] {
  if (!rules || rules.length === 0) return [];
  const out: string[] = [];
  const lowerInput = ctx.lastUserInput.toLowerCase();

  for (const rule of rules) {
    if (!rule.enabled || !rule.content?.trim()) continue;
    if (rule.mode && rule.mode !== 'all' && rule.mode !== ctx.mode) continue;

    let hit = false;
    if (rule.trigger === 'always') {
      hit = true;
    } else if (rule.trigger === 'every_n_turns') {
      const interval = Math.max(1, Number(rule.intervalTurns) || 5);
      hit = ctx.turnCount > 0 && ctx.turnCount % interval === 0;
    } else if (rule.trigger === 'keyword') {
      const kws = Array.isArray(rule.keywords) ? rule.keywords : [];
      hit = kws.some((k) => k.trim() && lowerInput.includes(k.trim().toLowerCase()));
    }

    if (hit) {
      out.push(rule.content.trim());
    }
  }
  return out;
}

export async function runSessionStartProcessor(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  sections: string[];
  branchId?: string;
}): Promise<{ sections: string[]; vars: Record<string, unknown> }> {
  const { store, campaign, card, preset, branchId } = params;
  let sections = [...params.sections];
  let vars = store.getCampaignVars(campaign.id, branchId);

  const proc = await loadCompanionProcessor(store, preset);
  if (proc?.beforeSessionStart && preset) {
    try {
      const res = await proc.beforeSessionStart({
        campaign,
        card,
        preset,
        vars,
        sections: [...sections],
      });
      if (res) {
        if (Array.isArray(res.sections)) sections = res.sections;
        if (Array.isArray(res.extraSections)) sections.push(...res.extraSections.filter(Boolean));
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
        }
      }
    } catch (err) {
      process.stderr.write(
        `[AgyTavern] beforeSessionStart processor error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const extRes = await runExtensionsSessionStart({
    store,
    campaign,
    branchId,
    card,
    preset,
    sections,
  });
  sections = extRes.sections;
  vars = extRes.vars;

  return { sections, vars };
}

export async function runPreTurnProcessor(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  lastUserInput: string;
  turnCount: number;
  branchId?: string;
  mode?: RpMode;
}): Promise<{ extraBlocks: string[]; vars: Record<string, unknown> }> {
  const { store, campaign, card, preset, lastUserInput, turnCount, branchId } = params;
  const effectiveMode = params.mode || campaign.mode;
  let vars = store.getCampaignVars(campaign.id, branchId);
  const extraBlocks =
    effectiveMode === 'theater'
      ? evaluateDeclarativePreRules(preset?.preRules, {
          mode: effectiveMode,
          turnCount,
          lastUserInput,
        })
      : [];

  const proc = effectiveMode === 'theater' ? await loadCompanionProcessor(store, preset) : null;
  if (proc?.beforeTurn && preset) {
    try {
      const res = await proc.beforeTurn({
        campaign,
        card,
        preset,
        vars,
        lastUserInput,
        turnCount,
        mode: effectiveMode,
      });
      if (res) {
        if (typeof res.extraTail === 'string' && res.extraTail.trim()) {
          extraBlocks.push(res.extraTail.trim());
        }
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
        }
      }
    } catch (err) {
      process.stderr.write(
        `[AgyTavern] beforeTurn processor error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const extPre = await runExtensionsBeforeTurn({
    store,
    campaign,
    branchId,
    card,
    preset,
    lastUserInput,
    turnCount,
    mode: effectiveMode,
  });
  if (extPre.extraBlocks.length > 0) {
    extraBlocks.push(...extPre.extraBlocks);
  }
  vars = extPre.vars;

  return { extraBlocks, vars };
}

export async function runPostCommitProcessor(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  draft: PostCommitDraft;
  branchId?: string;
}): Promise<{ draft: PostCommitDraft; vars: Record<string, unknown> }> {
  const { store, campaign, card, preset, branchId } = params;
  let vars = store.getCampaignVars(campaign.id, branchId);
  const combinedRegex = [...(card?.postRegex || []), ...(preset?.postRegex || [])];
  let draft = applyPostRegexRules(params.draft, combinedRegex);
  draft = applyPostExtractTagRules(draft, preset?.postExtractTags);

  const proc = await loadCompanionProcessor(store, preset);
  const initialHud = params.draft.hud ? { ...params.draft.hud } : {};
  if (proc?.afterCommitTurn && preset) {
    try {
      const res = await proc.afterCommitTurn({ ...draft }, { campaign, card, preset, vars });
      if (res) {
        let nextHud = draft.hud;
        if (res.hud && typeof res.hud === 'object') {
          const parsed = normalizeHudPatchInput(res.hud);
          if (parsed.hasInput) {
            nextHud = applyHudPatch(draft.hud || {}, parsed.patch).nextHud;
          }
        }
        draft = {
          ...draft,
          ...(typeof res.game === 'string' ? { game: res.game } : {}),
          ...(Array.isArray(res.options) ? { options: res.options } : {}),
          ...(typeof res.comment === 'string' ? { comment: res.comment } : {}),
          ...(typeof res.commentLabel === 'string' ? { commentLabel: res.commentLabel } : {}),
          ...(res.tags && typeof res.tags === 'object' ? { tags: res.tags } : {}),
          ...(nextHud !== undefined ? { hud: nextHud } : {}),
          ...(Array.isArray(res.panels) ? { panels: res.panels } : {}),
        };
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          vars = store.mergeCampaignVars(campaign.id, res.varsPatch, branchId);
        }
      }
    } catch (err) {
      process.stderr.write(
        `[AgyTavern] afterCommitTurn processor error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const extPost = await runExtensionsAfterCommit({
    store,
    campaign,
    branchId,
    card,
    preset,
    draft,
  });
  draft = extPost.draft;
  vars = extPost.vars;

  const finalHud = draft.hud || {};
  if (!hudRecordsEqual(initialHud, finalHud)) {
    vars = store.mergeCampaignVars(
      campaign.id,
      { [LIVE_HUD_VAR_KEY]: Object.keys(finalHud).length > 0 ? finalHud : null },
      branchId,
    );
  }
  if (Array.isArray(draft.panels) && draft.panels.length > 0) {
    draft = {
      ...draft,
      panels: interpolatePanelsWithHud(draft.panels, finalHud),
    };
  }

  return { draft, vars };
}
