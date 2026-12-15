import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { TavernStore } from '../shared/storage.js';
import {
  parseCharacterCardFile,
  parseStPresetFile,
  parseWorldbookFile,
  resolveSafeStFile,
  scanStCatalog,
} from '../shared/st-importer.js';
import {
  collectAllLoreEntries,
  estimateArcContextTokens,
  SIX_DIM_ARCHIVE_TEMPLATE,
} from '../shared/prompt-engine.js';
import {
  discoverCampaignTimelines,
  projectArcTurnsForTimeline,
  type CampaignTimelineSummary,
  type LiveTranscriptTelemetry,
} from '../shared/telemetry.js';
import { runPostCommitProcessor } from '../shared/processor.js';
import type { CampaignMeta, RpMode, StoryPanel, StoryTurn } from '../shared/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://agy-tavern/reader.html';

const store = new TavernStore();

let cachedHtml: { fp: string; mtimeMs: number; html: string } | null = null;
let cachedCatalog: { at: number; value: ReturnType<typeof scanStCatalog> } | null = null;
const ST_CATALOG_TTL_MS = 15_000;
// Short-lived in-memory guard so a turn committed milliseconds ago shows before transcript.jsonl flushes
const PENDING_COMMIT_TTL_MS = 8_000;
const pendingCommitsByConv = new Map<string, Array<{ turnId: string; at: number }>>();

function recordPendingCommit(convId: string, turnId: string): void {
  const now = Date.now();
  const prev = (pendingCommitsByConv.get(convId) || []).filter(
    (x) => now - x.at < PENDING_COMMIT_TTL_MS,
  );
  prev.push({ turnId, at: now });
  pendingCommitsByConv.set(convId, prev);
}

function getPendingCommitIds(convId: string): string[] {
  const now = Date.now();
  const alive = (pendingCommitsByConv.get(convId) || []).filter(
    (x) => now - x.at < PENDING_COMMIT_TTL_MS,
  );
  if (alive.length > 0) pendingCommitsByConv.set(convId, alive);
  else pendingCommitsByConv.delete(convId);
  return alive.map((x) => x.turnId);
}

function resolveCampaignTimeline(
  campaign: CampaignMeta,
  extraPendingTurnId?: string,
): {
  activeTimeline: LiveTranscriptTelemetry | null;
  timelines: CampaignTimelineSummary[];
  projectedArcTurns: StoryTurn[];
  storedArcTurns: StoryTurn[];
} {
  const storedArcTurns = store.readArcTurns(campaign.id, campaign.arcNumber);
  const hookState = store.getHookState();
  const allTimelines = discoverCampaignTimelines(campaign, hookState);

  const activeTimeline =
    (campaign.pinnedTimelineId
      ? allTimelines.find((t) => t.conversationId === campaign.pinnedTimelineId)
      : undefined) ||
    allTimelines[0] ||
    null;

  let projectedArcTurns = storedArcTurns;
  if (activeTimeline) {
    const pending = getPendingCommitIds(activeTimeline.conversationId);
    if (extraPendingTurnId && !pending.includes(extraPendingTurnId)) {
      pending.push(extraPendingTurnId);
    }
    projectedArcTurns = projectArcTurnsForTimeline(
      storedArcTurns,
      activeTimeline.committedRefs,
      pending,
    );
  }

  const timelines: CampaignTimelineSummary[] = allTimelines.map((t) => {
    const turns = projectArcTurnsForTimeline(
      storedArcTurns,
      t.committedRefs,
      getPendingCommitIds(t.conversationId),
    );
    return {
      conversationId: t.conversationId,
      transcriptPath: t.transcriptPath,
      mtimeMs: t.mtimeMs,
      committedCount: turns.length,
      totalUserTurns: t.totalUserTurns,
      lastFloor: turns.length > 0 ? turns[turns.length - 1].floor : null,
      isActive: activeTimeline?.conversationId === t.conversationId,
    };
  });

  return { activeTimeline, timelines, projectedArcTurns, storedArcTurns };
}

function getStCatalog(forceRefresh = false): ReturnType<typeof scanStCatalog> {
  const now = Date.now();
  if (!forceRefresh && cachedCatalog && now - cachedCatalog.at < ST_CATALOG_TTL_MS) {
    return cachedCatalog.value;
  }
  const value = scanStCatalog();
  cachedCatalog = { at: now, value };
  return value;
}

function resolveReaderHtmlPath(): string {
  const candidates = [
    process.env.AGY_TAVERN_APP_HTML,
    path.resolve(__dirname, '../ui/index.html'),
    path.resolve(store.rootDir, 'dist/ui/index.html'),
  ].filter((p): p is string => Boolean(p));

  for (const fp of candidates) {
    if (fs.existsSync(fp)) return fp;
  }
  return path.resolve(__dirname, '../ui/index.html');
}

function readReaderHtmlCached(): string {
  const htmlPath = resolveReaderHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    return '<!doctype html><html><body><h3>AgyTavern UI not built yet. Run npm run build.</h3></body></html>';
  }
  const stat = fs.statSync(htmlPath);
  if (cachedHtml && cachedHtml.fp === htmlPath && cachedHtml.mtimeMs === stat.mtimeMs) {
    return cachedHtml.html;
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  cachedHtml = { fp: htmlPath, mtimeMs: stat.mtimeMs, html };
  return html;
}

function buildStatePayload(
  opts: { forceCatalogRefresh?: boolean; extraPendingTurnId?: string } = {},
) {
  const config = store.getConfig();
  const campaigns = store.listCampaigns();
  const activeCampaign = config.activeCampaignId
    ? store.getCampaign(config.activeCampaignId)
    : campaigns[0] || null;
  const cards = store.listCards();
  const worldbooks = store.listWorldbooks();
  const presets = store.listPresets();
  const activeCard = activeCampaign?.cardId ? store.getCard(activeCampaign.cardId) : null;
  const activePreset =
    (activeCampaign?.presetId ? store.getPreset(activeCampaign.presetId) : null) ||
    (config.activePresetId ? store.getPreset(config.activePresetId) : null) ||
    presets[0] ||
    null;

  const arcNumbers = activeCampaign ? store.listArcNumbers(activeCampaign.id) : [];
  const timelineInfo = activeCampaign
    ? resolveCampaignTimeline(activeCampaign, opts.extraPendingTurnId)
    : null;
  const currentArcTurns = timelineInfo ? timelineInfo.projectedArcTurns : [];
  const storedArcTurnCount = timelineInfo ? timelineInfo.storedArcTurns.length : 0;
  const allTurns = activeCampaign ? store.readAllTurns(activeCampaign.id) : [];
  const archivedTurns = allTurns.filter(
    (t) => activeCampaign && t.arc < activeCampaign.arcNumber,
  );
  const archive = activeCampaign ? store.getArchive(activeCampaign.id) : '';
  const archiveDraft = activeCampaign ? store.getArchiveDraft(activeCampaign.id) : '';
  const handoffTail = activeCampaign ? store.getHandoffTail(activeCampaign.id) : [];

  const staticChars =
    (activeCard?.description.length || 0) +
    (activeCard?.personality.length || 0) +
    (activeCard?.scenario.length || 0) +
    archive.length +
    4000;
  const liveTelemetry = timelineInfo?.activeTimeline || null;

  const fallbackEstimatedTokens = activeCampaign
    ? estimateArcContextTokens(staticChars, currentArcTurns, handoffTail)
    : 0;
  const estimatedArcTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : fallbackEstimatedTokens;

  return {
    config,
    campaigns,
    activeCampaign,
    activeCard,
    activePreset,
    cards: cards.map((c) => ({
      id: c.id,
      name: c.name,
      tags: c.tags,
      embeddedLoreCount: c.embeddedLorebook?.length || 0,
      greetingsCount: 1 + (c.alternateGreetings?.length || 0),
    })),
    worldbooks: worldbooks.map((w) => ({
      id: w.id,
      name: w.name,
      entryCount: w.entries.length,
    })),
    presets,
    arcNumbers,
    currentArcTurns,
    storedArcTurnCount,
    timelines: timelineInfo?.timelines || [],
    activeTimelineId: liveTelemetry?.conversationId || null,
    totalFloorCount: archivedTurns.length + currentArcTurns.length,
    archivedTurnsPreview: archivedTurns.slice(-40),
    archive,
    archiveDraft,
    handoffTail,
    estimatedArcTokens,
    liveTelemetry,
    campaignVars: activeCampaign ? store.getCampaignVars(activeCampaign.id) : {},
    sixDimTemplate: activePreset?.compactionTemplate?.trim() || SIX_DIM_ARCHIVE_TEMPLATE,
    stCatalog: getStCatalog(Boolean(opts.forceCatalogRefresh)),
  };
}

function getActiveCampaignOrThrow() {
  const cfg = store.getConfig();
  const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : store.listCampaigns()[0];
  if (!camp) {
    throw new Error('尚无激活的剧目（Campaign），请先在 AgyTavern 侧边栏导入角色卡并创建剧目。');
  }
  return camp;
}

const server = new Server(
  { name: 'agy-tavern', version: '0.1.0' },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

// ---- Resources (MCP App single-file HTML) ----
server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'AgyTavern Side Panel Reader & Studio',
      description: 'Interactive RP floor reader, 6-dim archive editor, ST importer, and preset module controls.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${req.params.uri}`);
  }
  const html = readReaderHtmlCached();

  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
      },
    ],
  };
});

// ---- Tools ----
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'rp_open_reader',
      description: 'Open or refresh the AgyTavern side panel reader & RP studio.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['reader', 'archive', 'setup', 'logs'],
            description: 'Optional tab to focus in the UI.',
          },
        },
      },
      _meta: {
        'antigravity/alwaysLoad': true,
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'AgyTavern' },
            { type: 'global', title: 'AgyTavern' },
          ],
        },
      },
    },
    {
      name: 'rp_commit_turn',
      description:
        'Commit a completed RP story turn to the active campaign and update the AgyTavern side panel reader. Only `game` is required; all other fields (`options`, `comment`, `tags`, `panels`, status fields) are optional and controlled by the active preset contract.',
      inputSchema: {
        type: 'object',
        required: ['game'],
        properties: {
          userMessage: { type: 'string', description: 'The user prompt/action for this turn.' },
          game: { type: 'string', description: 'Main narrative prose (required).' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional player action options (omit or leave empty if the active preset does not use options).',
          },
          comment: { type: 'string', description: 'Optional director/OOC remark (omit or leave empty if unused).' },
          commentLabel: { type: 'string', description: 'Optional custom heading for the comment box.' },
          mode: { type: 'string', enum: ['theater', 'chat'], description: 'Turn mode (defaults to campaign mode).' },
          tags: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional open key-value header badges (e.g. location, mood, affection, time).',
          },
          panels: {
            type: 'array',
            description: 'Optional structured/collapsible blocks rendered below prose (status panel, summary card, inner thoughts, background NPC updates, etc.).',
            items: {
              type: 'object',
              required: ['title', 'content'],
              properties: {
                key: { type: 'string' },
                title: { type: 'string' },
                content: { type: 'string' },
                collapsible: { type: 'boolean' },
                defaultCollapsed: { type: 'boolean' },
              },
            },
          },
          location: { type: 'string' },
          timeOfDay: { type: 'string' },
          mood: { type: 'string' },
          outfit: { type: 'string' },
          summary: { type: 'string', description: 'Optional 1-line summary of what happened this floor.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_recall_floors',
      description:
        'On-demand flashback tool: search or read exact archived raw floors from earlier arcs (replaces rp-recall without bloating context).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional keyword/phrase to search across archived floors.' },
          startFloor: { type: 'number', description: 'Optional starting floor number (inclusive).' },
          endFloor: { type: 'number', description: 'Optional ending floor number (inclusive).' },
          arc: { type: 'number', description: 'Optional specific arc number.' },
          limit: { type: 'number', description: 'Max floors to return (default 6, max 15).' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_search_lore',
      description: 'Search the active character card and attached worldbooks for specific lore entries.',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Keyword to match against lorebook titles, keys, or content.' },
          limit: { type: 'number', description: 'Max entries to return (default 8).' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_save_archive_draft',
      description:
        'Save a 6-dimensional live director archive draft generated during /rp-compact so the user can review and commit it in the AgyTavern side panel.',
      inputSchema: {
        type: 'object',
        required: ['draftMarkdown'],
        properties: {
          draftMarkdown: { type: 'string', description: 'Full updated 6-dimensional archive Markdown.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    // ---- App-only tools (invisible to the model) ----
    {
      name: 'rp_app_get_state',
      description: 'Return full AgyTavern state for the MCP App UI.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'rp_app_update_campaign',
      description: 'Update active campaign settings, mode, authorsNote, or switch/create campaign.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'update',
              'switch',
              'create',
              'new_run',
              'delete_campaign',
              'switch_timeline',
              'switch_preset',
              'delete_preset',
              'toggle_module',
              'toggle_lore_entry',
              'toggle_worldbook',
              'delete_worldbook',
              'update_vars',
              'update_ui_config',
            ],
          },
          campaignId: { type: 'string' },
          timelineId: { type: 'string' },
          name: { type: 'string' },
          cardId: { type: 'string' },
          presetId: { type: 'string' },
          worldbookId: { type: 'string' },
          attached: { type: 'boolean' },
          vars: { type: 'object', additionalProperties: true },
          activeWorldbookIds: { type: 'array', items: { type: 'string' } },
          mode: { type: 'string', enum: ['theater', 'chat'] },
          userName: { type: 'string' },
          userPersona: { type: 'string' },
          greetingIndex: { type: 'number' },
          keepTailTurns: { type: 'number' },
          warnTokenK: { type: 'number' },
          authorsNote: { type: 'string' },
          moduleId: { type: 'string' },
          moduleEnabled: { type: 'boolean' },
          targetKind: { type: 'string', enum: ['card', 'worldbook'] },
          targetId: { type: 'string' },
          uid: { type: 'string' },
          enabled: { type: 'boolean' },
          fontSizePx: { type: 'number' },
          lineHeight: { type: 'number' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'rp_app_import_st',
      description: 'Import a SillyTavern character card, worldbook, or OpenAI preset from mounted read-only ST data.',
      inputSchema: {
        type: 'object',
        required: ['kind', 'relPath'],
        properties: {
          kind: { type: 'string', enum: ['card', 'worldbook', 'preset'] },
          relPath: { type: 'string' },
          createCampaignIfCard: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'rp_app_toggle_floor_meta',
      description: 'Toggle star bookmark, star note, or OOC visual fold on a floor.',
      inputSchema: {
        type: 'object',
        required: ['floor'],
        properties: {
          floor: { type: 'number' },
          turnId: { type: 'string' },
          starred: { type: 'boolean' },
          starNote: { type: 'string' },
          folded: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'rp_app_commit_archive',
      description: 'Approve and save the archive, snapshot previous archive, prepare handoff tail, and advance segment.',
      inputSchema: {
        type: 'object',
        required: ['archiveMarkdown'],
        properties: {
          archiveMarkdown: { type: 'string' },
          advanceArc: { type: 'boolean' },
          keepTailTurns: { type: 'number' },
          warnTokenK: { type: 'number' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'rp_app_inspect_asset',
      description: 'Read full contents of a character card, worldbook, or preset for inspection in the AgyTavern UI.',
      inputSchema: {
        type: 'object',
        required: ['kind'],
        properties: {
          kind: { type: 'string', enum: ['card', 'worldbook', 'preset'] },
          id: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: rawArgs } = req.params;
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;

  try {
    switch (name) {
      case 'rp_open_reader': {
        const state = buildStatePayload();
        const tab = typeof args.tab === 'string' ? args.tab : 'reader';
        return {
          content: [
            {
              type: 'text',
              text: state.activeCampaign
                ? `已打开 AgyTavern（剧目：${state.activeCampaign.name} · 第 ${state.activeCampaign.arcNumber} 段 · 当前模式：${state.activeCampaign.mode === 'chat' ? '聊天/OOC' : '剧场'}）。`
                : '已打开 AgyTavern 侧边栏，请先在「设定 & 导入」页导入角色卡并创建剧目。',
            },
          ],
          structuredContent: { ...state, focusTab: tab },
        };
      }

      case 'rp_commit_turn': {
        const camp = getActiveCampaignOrThrow();
        const rawGame = String(args.game || '').trim();
        if (!rawGame) throw new Error('`game` 正文不能为空');
        const options = Array.isArray(args.options)
          ? args.options.map(String).map((s) => s.trim()).filter(Boolean)
          : [];
        const comment = String(args.comment || '').trim();
        const mode: RpMode = args.mode === 'chat' || args.mode === 'theater' ? args.mode : camp.mode;
        const status =
          args.location || args.timeOfDay || args.mood || args.outfit || args.summary
            ? {
                location: args.location ? String(args.location) : undefined,
                timeOfDay: args.timeOfDay ? String(args.timeOfDay) : undefined,
                mood: args.mood ? String(args.mood) : undefined,
                outfit: args.outfit ? String(args.outfit) : undefined,
                summary: args.summary ? String(args.summary) : undefined,
              }
            : undefined;
        const tags: Record<string, string> = {};
        if (args.tags && typeof args.tags === 'object' && !Array.isArray(args.tags)) {
          for (const [k, v] of Object.entries(args.tags as Record<string, unknown>)) {
            const val = String(v ?? '').trim();
            if (k.trim() && val) tags[k.trim()] = val;
          }
        }
        const panels: StoryPanel[] = Array.isArray(args.panels)
          ? (args.panels as Array<Record<string, unknown>>)
              .map((p) => ({
                ...(typeof p.key === 'string' && p.key.trim() ? { key: p.key.trim() } : {}),
                title: String(p.title || '').trim(),
                content: String(p.content || '').trim(),
                collapsible: p.collapsible !== false,
                defaultCollapsed: Boolean(p.defaultCollapsed),
              }))
              .filter((p) => p.title && p.content)
          : [];

        const cfg = store.getConfig();
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const preset =
          (camp.presetId ? store.getPreset(camp.presetId) : null) ||
          (cfg.activePresetId ? store.getPreset(cfg.activePresetId) : null);

        // Reconcile active timeline before computing nextFloor & post-commit vars
        const timelineInfo = resolveCampaignTimeline(camp);
        const liveTurns = timelineInfo.projectedArcTurns;
        const prevHead = liveTurns[liveTurns.length - 1];
        const prevHeadId = prevHead?.id || '__root__';
        if (camp.lastSyncedHeadTurnId && camp.lastSyncedHeadTurnId !== prevHeadId) {
          if (prevHead?.varsSnapshot) {
            store.saveCampaignVars(camp.id, prevHead.varsSnapshot);
          } else if (!prevHead) {
            store.saveCampaignVars(camp.id, {});
          }
        }
        const archivedMaxFloor = store
          .readAllTurns(camp.id)
          .filter((t) => t.arc < camp.arcNumber)
          .reduce((m, t) => Math.max(m, t.floor), 0);
        const nextFloor = prevHead ? prevHead.floor + 1 : archivedMaxFloor + 1;

        const processed = await runPostCommitProcessor({
          store,
          campaign: camp,
          card,
          preset,
          draft: {
            mode,
            userMessage: String(args.userMessage || '').trim(),
            game: rawGame,
            options,
            comment,
            commentLabel:
              (typeof args.commentLabel === 'string' && args.commentLabel.trim()) ||
              preset?.commentLabel ||
              undefined,
            tags,
            panels,
            status,
          },
        });

        const turn = store.appendTurn(
          camp.id,
          {
            mode: processed.draft.mode,
            userMessage: processed.draft.userMessage,
            game: processed.draft.game,
            options: processed.draft.options,
            comment: processed.draft.comment,
            ...(processed.draft.commentLabel ? { commentLabel: processed.draft.commentLabel } : {}),
            ...(processed.draft.status ? { status: processed.draft.status } : {}),
            ...(Object.keys(processed.draft.tags).length > 0 ? { tags: processed.draft.tags } : {}),
            ...(processed.draft.panels.length > 0 ? { panels: processed.draft.panels } : {}),
            ...(timelineInfo.activeTimeline
              ? { conversationId: timelineInfo.activeTimeline.conversationId }
              : {}),
            ...(Object.keys(processed.vars).length > 0 ? { varsSnapshot: processed.vars } : {}),
          },
          nextFloor,
        );

        store.saveCampaign({
          ...camp,
          lastSyncedHeadTurnId: turn.id,
          ...(timelineInfo.activeTimeline ? { pinnedTimelineId: undefined } : {}),
        });
        if (timelineInfo.activeTimeline) {
          recordPendingCommit(timelineInfo.activeTimeline.conversationId, turn.id);
        }

        const badge = [
          turn.status?.location,
          turn.status?.mood,
          ...Object.entries(turn.tags || {})
            .slice(0, 2)
            .map(([k, v]) => `${k}:${v}`),
        ]
          .filter(Boolean)
          .join(' · ');
        const state = buildStatePayload({ extraPendingTurnId: turn.id });
        return {
          content: [
            {
              type: 'text',
              text: `✦ 第 #${turn.floor} 楼已落笔至侧边栏（第 ${turn.arc} 段${badge ? ` · ${badge}` : ''}） [id:${turn.id}]`,
            },
          ],
          structuredContent: { ...state, focusTab: 'reader', lastCommittedFloor: turn.floor },
        };
      }

      case 'rp_recall_floors': {
        const camp = getActiveCampaignOrThrow();
        const limit = Math.max(1, Math.min(15, Number(args.limit) || 6));
        let pool: StoryTurn[] =
          typeof args.arc === 'number'
            ? store.readArcTurns(camp.id, args.arc)
            : store.readAllTurns(camp.id);

        if (typeof args.startFloor === 'number') {
          pool = pool.filter((t) => t.floor >= (args.startFloor as number));
        }
        if (typeof args.endFloor === 'number') {
          pool = pool.filter((t) => t.floor <= (args.endFloor as number));
        }
        if (typeof args.query === 'string' && args.query.trim()) {
          const q = args.query.trim().toLowerCase();
          pool = pool.filter((t) =>
            `${t.userMessage}\n${t.game}\n${t.comment}\n${t.status?.summary || ''}`
              .toLowerCase()
              .includes(q),
          );
        }

        const matched = pool.slice(-limit);
        if (matched.length === 0) {
          return {
            content: [{ type: 'text', text: '未检索到匹配的归档原楼层。' }],
          };
        }
        const formatted = matched
          .map(
            (t) =>
              `### 第 #${t.floor} 楼（第 ${t.arc} 段 · ${t.timestamp.slice(0, 16)}）\n` +
              (t.userMessage ? `**用户**：${t.userMessage}\n` : '') +
              `**正文**：\n${t.game}` +
              (t.comment ? `\n**留言**：${t.comment}` : ''),
          )
          .join('\n\n---\n\n');

        return {
          content: [{ type: 'text', text: `共召回 ${matched.length} 条历史楼层：\n\n${formatted}` }],
        };
      }

      case 'rp_search_lore': {
        const camp = getActiveCampaignOrThrow();
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const wbs = camp.activeWorldbookIds
          .map((id) => store.getWorldbook(id))
          .filter((w): w is NonNullable<typeof w> => w !== null);
        const all = collectAllLoreEntries(card, wbs);
        const q = String(args.query || '').trim().toLowerCase();
        const limit = Math.max(1, Math.min(15, Number(args.limit) || 8));

        const hits = all
          .filter((item) => {
            const hay = `${item.entry.comment}\n${item.entry.keys.join(' ')}\n${item.entry.content}`.toLowerCase();
            return hay.includes(q);
          })
          .slice(0, limit);

        if (hits.length === 0) {
          return { content: [{ type: 'text', text: `未找到包含「${args.query}」的世界书词条。` }] };
        }
        const text = hits
          .map(
            (h) =>
              `### ${h.entry.comment} (keys: ${h.entry.keys.join(', ') || '常驻'})\n${h.entry.content}`,
          )
          .join('\n\n---\n\n');
        return { content: [{ type: 'text', text }] };
      }

      case 'rp_save_archive_draft': {
        const camp = getActiveCampaignOrThrow();
        const draft = String(args.draftMarkdown || '').trim();
        if (!draft) throw new Error('draftMarkdown 不能为空');
        store.saveArchiveDraft(camp.id, draft);
        const state = buildStatePayload();
        return {
          content: [
            {
              type: 'text',
              text: `已将本次压缩的 6 维活态导演档案草案保存至侧边栏「档案 & 压缩」页，请用户在侧边栏审阅并点击「2. 确认压缩并归档（准备新对话续接）」。`,
            },
          ],
          structuredContent: { ...state, focusTab: 'archive' },
        };
      }

      // ---- App-only handlers ----
      case 'rp_app_get_state': {
        const state = buildStatePayload({ forceCatalogRefresh: Boolean(args.forceRefresh) });
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: state,
        };
      }

      case 'rp_app_update_campaign': {
        const action = String(args.action || 'update');
        if (action === 'update_ui_config') {
          store.saveConfig({
            ...(typeof args.fontSizePx === 'number' ? { fontSizePx: args.fontSizePx } : {}),
            ...(typeof args.lineHeight === 'number' ? { lineHeight: args.lineHeight } : {}),
          });
        } else if (action === 'switch' && typeof args.campaignId === 'string') {
          const target = store.getCampaign(args.campaignId);
          if (!target) throw new Error(`Campaign not found: ${args.campaignId}`);
          store.saveConfig({ activeCampaignId: target.id });
        } else if (action === 'create') {
          const cardId = String(args.cardId || '');
          const card = store.getCard(cardId);
          if (!card) throw new Error('请先选择有效的角色卡');
          store.createCampaign({
            name: String(args.name || card.name),
            cardId: card.id,
            presetId: typeof args.presetId === 'string' ? args.presetId : undefined,
            userName: typeof args.userName === 'string' ? args.userName : 'User',
            userPersona: typeof args.userPersona === 'string' ? args.userPersona : '',
            activeWorldbookIds: Array.isArray(args.activeWorldbookIds)
              ? args.activeWorldbookIds.map(String)
              : [],
          });
        } else if (action === 'new_run') {
          const prev = getActiveCampaignOrThrow();
          const card = store.getCard(prev.cardId);
          const baseName = card?.name || prev.name.replace(/\s+#\d+$/, '');
          const sameCardCount = store.listCampaigns().filter((c) => c.cardId === prev.cardId).length;
          const created = store.createCampaign({
            name: `${baseName} #${sameCardCount + 1}`,
            cardId: prev.cardId,
            presetId: prev.presetId,
            userName: prev.userName,
            userPersona: prev.userPersona,
            activeWorldbookIds: [...prev.activeWorldbookIds],
          });
          store.saveCampaign({
            ...created,
            greetingIndex: prev.greetingIndex,
            keepTailTurns: prev.keepTailTurns,
            warnTokenK: prev.warnTokenK,
            authorsNote: prev.authorsNote,
          });
          const state = buildStatePayload();
          return {
            content: [{ type: 'text', text: `created:${created.id}` }],
            structuredContent: {
              ...state,
              focusTab: 'reader',
              toast: `已新开一局「${created.name}」（旧局已保留在剧目列表），在左侧新建对话选 rp-director 即可从 #0 开场白干净开玩！`,
            },
          };
        } else if (action === 'delete_campaign') {
          const targetId = String(args.campaignId || '').trim();
          if (!targetId) throw new Error('campaignId 不能为空');
          store.deleteCampaign(targetId);
        } else if (action === 'switch_timeline') {
          const camp = getActiveCampaignOrThrow();
          const timelineId = typeof args.timelineId === 'string' ? args.timelineId.trim() : '';
          store.saveCampaign({
            ...camp,
            pinnedTimelineId: timelineId || undefined,
          });
        } else if (action === 'switch_preset') {
          const presetId = String(args.presetId || '').trim();
          const preset = presetId ? store.getPreset(presetId) : null;
          if (!preset) throw new Error(`未找到预设：${presetId}`);
          store.saveConfig({ activePresetId: preset.id });
          const cfg = store.getConfig();
          const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
        } else if (action === 'delete_preset') {
          const presetId = String(args.presetId || '').trim();
          if (!presetId) throw new Error('presetId 不能为空');
          store.deletePreset(presetId);
        } else if (action === 'update_vars') {
          const camp = getActiveCampaignOrThrow();
          const nextVars =
            args.vars && typeof args.vars === 'object' && !Array.isArray(args.vars)
              ? (args.vars as Record<string, unknown>)
              : {};
          store.saveCampaignVars(camp.id, nextVars);
        } else if (action === 'toggle_module') {
          const cfg = store.getConfig();
          const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
          const presetId =
            (typeof args.presetId === 'string' && args.presetId) ||
            camp?.presetId ||
            cfg.activePresetId;
          const preset = presetId ? store.getPreset(presetId) : null;
          if (!preset) throw new Error('未找到预设');
          const modId = String(args.moduleId || '');
          const nextEnabled = Boolean(args.moduleEnabled);
          const targetMod = preset.modules.find((m) => m.id === modId);
          const radioGroup = targetMod?.radioGroup;
          preset.modules = preset.modules.map((m) => {
            if (m.id === modId) return { ...m, enabled: nextEnabled };
            // Enforce mutual exclusion when turning ON a radio-group sibling
            if (nextEnabled && radioGroup && m.radioGroup === radioGroup) {
              return { ...m, enabled: false };
            }
            return m;
          });
          store.savePreset(preset);
        } else if (action === 'toggle_lore_entry') {
          const targetKind = String(args.targetKind || '');
          const targetId = String(args.targetId || '');
          const uid = String(args.uid || '');
          const enabled = Boolean(args.enabled);
          if (targetKind === 'worldbook') {
            const wb = store.getWorldbook(targetId);
            if (!wb) throw new Error('未找到世界书');
            wb.entries = wb.entries.map((e) => (e.uid === uid ? { ...e, enabled } : e));
            store.saveWorldbook(wb);
          } else if (targetKind === 'card') {
            const card = store.getCard(targetId);
            if (!card) throw new Error('未找到角色卡');
            card.embeddedLorebook = (card.embeddedLorebook || []).map((e) =>
              e.uid === uid ? { ...e, enabled } : e,
            );
            store.saveCard(card);
          } else {
            throw new Error(`Unsupported targetKind: ${targetKind}`);
          }
        } else if (action === 'toggle_worldbook') {
          const camp = getActiveCampaignOrThrow();
          const wbId = String(args.worldbookId || '').trim();
          if (!wbId) throw new Error('worldbookId 不能为空');
          const attach = Boolean(args.attached);
          const nextIds = attach
            ? Array.from(new Set([...camp.activeWorldbookIds, wbId]))
            : camp.activeWorldbookIds.filter((id) => id !== wbId);
          store.saveCampaign({
            ...camp,
            activeWorldbookIds: nextIds,
          });
        } else if (action === 'delete_worldbook') {
          const wbId = String(args.worldbookId || '').trim();
          if (!wbId) throw new Error('worldbookId 不能为空');
          store.deleteWorldbook(wbId);
        } else {
          const camp = getActiveCampaignOrThrow();
          store.saveCampaign({
            ...camp,
            ...(typeof args.mode === 'string' && (args.mode === 'theater' || args.mode === 'chat')
              ? { mode: args.mode }
              : {}),
            ...(typeof args.presetId === 'string' ? { presetId: args.presetId } : {}),
            ...(Array.isArray(args.activeWorldbookIds)
              ? { activeWorldbookIds: args.activeWorldbookIds.map(String) }
              : {}),
            ...(typeof args.userName === 'string' ? { userName: args.userName } : {}),
            ...(typeof args.userPersona === 'string' ? { userPersona: args.userPersona } : {}),
            ...(typeof args.greetingIndex === 'number' ? { greetingIndex: args.greetingIndex } : {}),
            ...(typeof args.keepTailTurns === 'number' ? { keepTailTurns: args.keepTailTurns } : {}),
            ...(typeof args.warnTokenK === 'number' ? { warnTokenK: args.warnTokenK } : {}),
            ...(typeof args.authorsNote === 'string' ? { authorsNote: args.authorsNote } : {}),
          });
        }
        const state = buildStatePayload();
        return { content: [{ type: 'text', text: 'updated' }], structuredContent: state };
      }

      case 'rp_app_import_st': {
        const kind = String(args.kind);
        const relPath = String(args.relPath || '');
        const fullPath = resolveSafeStFile(relPath);
        let importedMessage = '';
        if (kind === 'card') {
          const card = store.saveCard(parseCharacterCardFile(fullPath));
          importedMessage = `已导入角色卡：${card.name}`;
          if (args.createCampaignIfCard !== false) {
            const camp = store.createCampaign({ name: card.name, cardId: card.id });
            importedMessage += `，并创建激活剧目「${camp.name}」`;
          }
        } else if (kind === 'worldbook') {
          const wb = store.saveWorldbook(parseWorldbookFile(fullPath));
          importedMessage = `已导入世界书：${wb.name}（${wb.entries.length} 条）`;
          const cfg = store.getConfig();
          const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
          if (camp && !camp.activeWorldbookIds.includes(wb.id)) {
            store.saveCampaign({
              ...camp,
              activeWorldbookIds: [...camp.activeWorldbookIds, wb.id],
            });
          }
        } else if (kind === 'preset') {
          const preset = store.savePreset(parseStPresetFile(fullPath));
          store.saveConfig({ activePresetId: preset.id });
          const cfg = store.getConfig();
          const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
          importedMessage = `已导入并激活预设：${preset.name}（${preset.modules.length} 个可开关模块）`;
        } else {
          throw new Error(`Unsupported import kind: ${kind}`);
        }
        const state = buildStatePayload({ forceCatalogRefresh: true });
        return {
          content: [{ type: 'text', text: importedMessage }],
          structuredContent: { ...state, toast: importedMessage },
        };
      }

      case 'rp_app_toggle_floor_meta': {
        const camp = getActiveCampaignOrThrow();
        const floor = Number(args.floor);
        const turnId = typeof args.turnId === 'string' ? args.turnId : undefined;
        store.updateTurnMeta(
          camp.id,
          floor,
          {
            ...(typeof args.starred === 'boolean' ? { starred: args.starred } : {}),
            ...(typeof args.starNote === 'string' ? { starNote: args.starNote } : {}),
            ...(typeof args.folded === 'boolean' ? { folded: args.folded } : {}),
          },
          turnId,
        );
        const state = buildStatePayload();
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: state };
      }

      case 'rp_app_commit_archive': {
        const camp = getActiveCampaignOrThrow();
        const markdown = String(args.archiveMarkdown || '').trim();
        if (!markdown) throw new Error('档案内容不能为空');
        if (typeof args.warnTokenK === 'number' && Number.isFinite(args.warnTokenK)) {
          store.saveCampaign({ ...camp, warnTokenK: args.warnTokenK });
        }
        const timelineInfo = resolveCampaignTimeline(camp);
        const res = store.commitArchiveAndAdvanceArc(camp.id, markdown, {
          advanceArc: args.advanceArc !== false,
          keepTailTurns: typeof args.keepTailTurns === 'number' ? args.keepTailTurns : undefined,
          turnsOverride: timelineInfo.projectedArcTurns,
        });
        const state = buildStatePayload();
        return {
          content: [
            {
              type: 'text',
              text:
                args.advanceArc !== false
                  ? `上下文已压缩归档！已保留尾部 ${res.tailCount} 轮衔接原文（进入第 ${res.meta.arcNumber} 段）。在左侧新建一条对话（选 rp-director）即可无缝续写。`
                  : `6 维活态导演档案已保存（继续留在当前第 ${res.meta.arcNumber} 段对话）。`,
            },
          ],
          structuredContent: {
            ...state,
            toast:
              args.advanceArc !== false
                ? `压缩归档完成（已保留最近 ${res.tailCount} 轮原文），新开对话选 rp-director 即可无缝续写！`
                : '档案已保存（未切新对话）。',
          },
        };
      }

      case 'rp_app_inspect_asset': {
        const kind = String(args.kind || '');
        const cfg = store.getConfig();
        const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
        const id = typeof args.id === 'string' ? args.id : '';

        if (kind === 'card') {
          const cardId = id || camp?.cardId || '';
          const card = cardId ? store.getCard(cardId) : null;
          if (!card) throw new Error('未找到角色卡');
          return {
            content: [{ type: 'text', text: `card:${card.id}` }],
            structuredContent: { assetKind: 'card', asset: card },
          };
        }
        if (kind === 'worldbook') {
          const wb = id ? store.getWorldbook(id) : null;
          if (!wb) throw new Error('未找到世界书');
          return {
            content: [{ type: 'text', text: `worldbook:${wb.id}` }],
            structuredContent: { assetKind: 'worldbook', asset: wb },
          };
        }
        if (kind === 'preset') {
          const presetId = id || camp?.presetId || cfg.activePresetId || '';
          const preset = presetId ? store.getPreset(presetId) : null;
          if (!preset) throw new Error('未找到预设');
          return {
            content: [{ type: 'text', text: `preset:${preset.id}` }],
            structuredContent: { assetKind: 'preset', asset: preset },
          };
        }
        throw new Error(`Unsupported inspect kind: ${kind}`);
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${msg}` }],
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[agy-tavern] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
