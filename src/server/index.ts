import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  type CallToolRequest,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  acquireCodexLock,
  captureCodexProse,
  codexDiscussions,
  codexStore,
  parseCodexSource,
  parseCodexThreadId,
  readSession,
  resolveCodexCall,
} from '../shared/codex-session.js';
import { TavernStore } from '../shared/storage.js';
import {
  estimateArcContextTokens,
} from '../shared/prompt-engine.js';
import {
  collectAllLoreEntriesAnnotated,
  searchLoreEntriesHybrid,
} from '../shared/lore-engine.js';
import {
  extractLatestTurnFromTranscript,
  extractOocExcerptsFromTranscript,
  readTranscriptTelemetry,
  sanitizeHostUserMessage,
  stripLegacyStoryWrappers,
} from '../shared/telemetry.js';
import {
  buildBranchTreeSummaries,
  formatBranchLabel,
  formatBranchTreeJumpMarkdown,
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  resolveOrRegisterConversationBranch,
} from '../shared/branch-engine.js';
import {
  claimToolRoutingTicket,
  type ToolRoutingTicket,
} from '../shared/tool-routing.js';
import { spliceAmendedProse } from '../shared/amend.js';
import { runPostCommitProcessor } from '../shared/processor.js';
import { invokeExtensionAction } from '../shared/extensions.js';
import {
  attachCgToFloor,
  generateWithExternalCgProvider,
  markCgJobStatus,
  normalizeAspectRatio,
  queueOrPendingCgOnFloor,
  resolveCampaignCgPolicy,
  resolveReferenceImagePaths,
  shouldAutoTriggerCg,
} from '../shared/cg-engine.js';
import type { CgProviderKind, TurnCgCue } from '../shared/types.js';
import {
  MAX_MCP_TOOL_CHARS,
  MAX_SAFE_MCP_RECALL_CHARS,
  recallFloorsHybrid,
  type RecallOptions,
} from '../shared/recall.js';
import {
  listReferenceFiles,
  readReferenceFile,
  type ReferenceReadMode,
} from '../shared/reference-reader.js';
import {
  buildCampaignRadarIndex,
  validateDataDirectory,
} from '../shared/data-guard.js';
import {
  DIRECTOR_NOTES_VAR_KEY,
  normalizePanelPatchesInput,
  PERSISTED_PANELS_VAR_KEY,
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
  resolveCommitPanelsAndPersistedState,
  resolveDirectorNotesUpdate,
} from '../shared/panel-ledger.js';
import {
  applyHudPatch,
  hudRecordsEqual,
  interpolatePanelsWithHud,
  LIVE_HUD_VAR_KEY,
  normalizeHudPatchInput,
  readLiveHudFromVars,
} from '../shared/hud-state.js';
import { recordRecentTurnCommit } from '../shared/turn-commit-marker.js';
import {
  resolveAllowedImageDomains,
  resolveEffectiveCustomCss,
} from '../shared/css-engine.js';
import {
  AGY_TAVERN_VERSION,
  type CampaignBranch,
  type CampaignMeta,
  type RpMode,
  type StoryPanel,
  type StoryTurn,
} from '../shared/types.js';
import type { UiSessionContext } from '../core/session-context.js';
import {
  buildStatePayload,
  bumpStateMutationNonce as bumpRuntimeNonce,
  createAppEngineRuntime,
  ensureCodexForkSynced,
  getPendingCommitIds as getRuntimePendingCommitIds,
  invalidateDataWarningsCache as invalidateRuntimeWarnings,
  parseFloorsArg,
  recordPendingCommit as recordRuntimePendingCommit,
  resolveCampaignOrThrowForApp as resolveRuntimeCampaignOrThrow,
  toFiniteNumber,
} from '../core/state-builder.js';
import { handleUiDispatch } from '../core/ui-dispatcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://agy-tavern/reader.html';
const TURN_BAR_URI = 'ui://agy-tavern/turn-bar.html';

const readerThread = process.argv[2] === '--codex-reader' ? process.argv[3] : undefined;
const codexHost = !readerThread && process.env.AGY_TAVERN_HOST === 'codex';
const editorHost = !readerThread && process.env.AGY_TAVERN_HOST === 'codex-editor';
const editorTools = new Set([
  'rp_recall_floors',
  'rp_search_lore',
  'rp_read_reference',
  'rp_list_sessions',
  'rp_inspect_campaign_index',
  'rp_validate_data',
  'rp_cg_studio',
]);
const codexTools = new Set([
  'rp_open_reader',
  'rp_commit_turn',
  'rp_recall_floors',
  'rp_search_lore',
  'rp_ext_call',
  'rp_list_sessions',
  'rp_read_reference',
  'rp_cg_studio',
  'rp_app_dispatch',
]);

const store = codexHost || editorHost || readerThread ? codexStore() : new TavernStore();
const rt = createAppEngineRuntime(store);

let cachedHtml: { fp: string; mtimeMs: number; html: string } | null = null;
let cachedTurnBarHtml: { fp: string; mtimeMs: number; html: string } | null = null;

function bumpStateMutationNonce(): void {
  bumpRuntimeNonce(rt);
}

function invalidateDataWarningsCache(): void {
  invalidateRuntimeWarnings(rt);
}

function recordPendingCommit(convId: string, turnId: string): void {
  recordRuntimePendingCommit(rt, convId, turnId);
}

function getPendingCommitIds(convId: string): string[] {
  return getRuntimePendingCommitIds(rt, convId);
}

function resolveCampaignOrThrowForApp(args: Record<string, unknown>) {
  return resolveRuntimeCampaignOrThrow(store, args);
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

function resolveTurnBarHtmlPath(): string {
  const candidates = [
    process.env.AGY_TAVERN_TURNBAR_HTML,
    path.resolve(__dirname, '../ui/turn-bar.html'),
    path.resolve(store.rootDir, 'dist/ui/turn-bar.html'),
  ].filter((p): p is string => Boolean(p));

  for (const fp of candidates) {
    if (fs.existsSync(fp)) return fp;
  }
  return path.resolve(__dirname, '../ui/turn-bar.html');
}

function readTurnBarHtmlCached(): string {
  const htmlPath = resolveTurnBarHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    return '<!doctype html><html><body><div>AgyTavern TurnBar UI not built yet. Run npm run build.</div></body></html>';
  }
  const stat = fs.statSync(htmlPath);
  if (
    cachedTurnBarHtml &&
    cachedTurnBarHtml.fp === htmlPath &&
    cachedTurnBarHtml.mtimeMs === stat.mtimeMs
  ) {
    return cachedTurnBarHtml.html;
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  cachedTurnBarHtml = { fp: htmlPath, mtimeMs: stat.mtimeMs, html };
  return html;
}

function getActiveCampaignOrThrow() {
  const cfg = store.getConfig();
  const camp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : store.listCampaigns()[0];
  if (!camp) {
    throw new Error('尚无激活的剧目（Campaign），请先在 AgyTavern 侧边栏导入角色卡并创建剧目。');
  }
  return camp;
}

const ACTIVE_TURN_CTX_TTL_MS = 10 * 60 * 1000;

/**
 * Resolve which campaign & branch a model-invoked MCP tool (`rp_commit_turn`,
 * `rp_recall_floors`, `rp_search_lore`, `rp_ext_call`, etc.) should operate on.
 *
 * 3-tier concurrent-safe routing order (eliminates multi-conversation cross-talk):
 * 1. Host-authenticated `PreToolUse` ticket (exact `conversationId` + `campaignId` + `branchId`).
 * 2. Explicit per-call `conversationId` / `campaignId` / `branchId` args (stamped by `PreInvocation`).
 * 3. Per-conversation `conv-turns/` registry (preferring active `inFlight` turns), then legacy fallback.
 */
function resolveBranchForModelTool(
  args: Record<string, unknown> = {},
  ticket?: ToolRoutingTicket | null,
  opts?: { forbidUnboundTicketOverride?: boolean },
): {
  campaign: CampaignMeta;
  branch: CampaignBranch;
  conversationId?: string;
  transcriptPath?: string;
  captureFromStepIndex?: number;
} {
  const reqConvId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
  const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
  const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';

  // Tier 1: Host-authenticated PreToolUse routing ticket (100% immune to concurrent cross-talk)
  if (ticket?.conversationId) {
    const convTurnCtx = store.getConversationTurnContext(ticket.conversationId);
    if (ticket.campaignId && ticket.branchId) {
      const tCamp = store.getCampaign(ticket.campaignId);
      if (tCamp) {
        const tBranch = store.getBranch(tCamp.id, ticket.branchId) || store.getActiveBranch(tCamp.id);
        if (tBranch) {
          return {
            campaign: tCamp,
            branch: tBranch,
            conversationId: ticket.conversationId,
            transcriptPath: ticket.transcriptPath || convTurnCtx?.transcriptPath || tBranch.transcriptPath,
            captureFromStepIndex: ticket.captureFromStepIndex ?? convTurnCtx?.captureFromStepIndex,
          };
        }
      }
    }
    const byConv = resolveOrRegisterConversationBranch({
      store,
      conversationId: ticket.conversationId,
      transcriptPath: ticket.transcriptPath,
      hookState: store.getHookState(),
      allowFallback: false,
    });
    if (byConv) {
      return {
        campaign: byConv.campaign,
        branch: byConv.branch,
        conversationId: ticket.conversationId,
        transcriptPath: ticket.transcriptPath || convTurnCtx?.transcriptPath || byConv.branch.transcriptPath,
        captureFromStepIndex: ticket.captureFromStepIndex ?? convTurnCtx?.captureFromStepIndex,
      };
    }
    // Never let an unbound conversation commit or mutate another concurrent RP conversation!
    if (opts?.forbidUnboundTicketOverride || !reqCampId) {
      throw new Error('当前对话尚未绑定 AgyTavern 剧目，请先发送 /rp 并在右侧选择角色卡启动。');
    }
  }

  // Tier 2: Explicit per-call routing args (`conversationId` / `campaignId` + `branchId`)
  if (reqConvId) {
    const convTurnCtx = store.getConversationTurnContext(reqConvId);
    const byConv = resolveOrRegisterConversationBranch({
      store,
      conversationId: reqConvId,
      transcriptPath: convTurnCtx?.transcriptPath,
      hookState: store.getHookState(),
      allowFallback: false,
    });
    if (byConv) {
      return {
        campaign: byConv.campaign,
        branch: byConv.branch,
        conversationId: reqConvId,
        transcriptPath: convTurnCtx?.transcriptPath || byConv.branch.transcriptPath,
        captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
      };
    }
  }
  if (reqCampId) {
    const explicitCamp = store.getCampaign(reqCampId);
    if (explicitCamp) {
      const explicitBranch =
        (reqBranchId ? store.getBranch(explicitCamp.id, reqBranchId) : null) ||
        store.getActiveBranch(explicitCamp.id);
      if (explicitBranch) {
        const convTurnCtx = explicitBranch.conversationId
          ? store.getConversationTurnContext(explicitBranch.conversationId)
          : null;
        return {
          campaign: explicitCamp,
          branch: explicitBranch,
          conversationId: explicitBranch.conversationId,
          transcriptPath: convTurnCtx?.transcriptPath || explicitBranch.transcriptPath,
          captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
        };
      }
    }
  }

  // Tier 3: Per-conversation active turn contexts (prefer active in-flight turn), then legacy fallback
  const contexts = store
    .listActiveTurnContexts(ACTIVE_TURN_CTX_TTL_MS)
    .filter((c) => Boolean(c.campaignId && c.branchId));
  const preferredCtx = contexts.find((c) => c.inFlight === true) || contexts[0] || null;
  if (preferredCtx) {
    const ctxCamp = store.getCampaign(preferredCtx.campaignId);
    if (ctxCamp && (!reqCampId || ctxCamp.id === reqCampId)) {
      const ctxBranch = store.getBranch(ctxCamp.id, preferredCtx.branchId);
      if (ctxBranch) {
        return {
          campaign: ctxCamp,
          branch: ctxBranch,
          conversationId: preferredCtx.conversationId || ctxBranch.conversationId,
          transcriptPath: preferredCtx.transcriptPath || ctxBranch.transcriptPath,
          captureFromStepIndex: preferredCtx.captureFromStepIndex,
        };
      }
    }
  }

  const camp =
    (reqCampId ? store.getCampaign(reqCampId) : null) || getActiveCampaignOrThrow();
  const branch = store.getActiveBranch(camp.id);
  if (!branch) {
    throw new Error(`剧目「${camp.name}」尚无有效分支节点`);
  }
  return {
    campaign: camp,
    branch,
    conversationId: branch.conversationId,
    transcriptPath: branch.transcriptPath,
  };
}

const server = new Server(
  { name: 'agy-tavern', version: AGY_TAVERN_VERSION },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

// ---- Resources (MCP App single-file HTML) ----
function buildUiResourceCspMeta() {
  const cfg = store.getConfig();
  return {
    csp: {
      resourceDomains: resolveAllowedImageDomains(cfg.allowedImageDomains),
    },
  };
}

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const cspMeta = buildUiResourceCspMeta();
  return {
    resources: [
      {
        uri: APP_URI,
        name: 'AgyTavern Side Panel Reader & Studio',
        description: 'Interactive RP floor reader, 6-dim archive editor, ST importer, and preset module controls.',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            prefersBorder: false,
            ...cspMeta,
          },
          'openai/ui': {
            availableDisplayModes: ['inline', 'fullscreen'],
          },
        },
      },
      {
        uri: TURN_BAR_URI,
        name: 'AgyTavern Inline Turn Control Bar',
        description: 'Lightweight inline floor controls rendered directly beneath streamed story turns in chat.',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            prefersBorder: false,
            ...cspMeta,
          },
          'com.google.antigravity/ui': {
            scrollable: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const cspMeta = buildUiResourceCspMeta();
  if (req.params.uri === APP_URI) {
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: readReaderHtmlCached(),
          _meta: {
            ui: {
              prefersBorder: false,
              ...cspMeta,
            },
            'openai/ui': {
              availableDisplayModes: ['inline', 'fullscreen'],
            },
            'openai/widgetDescription': 'AgyTavern 角色扮演阅读器、选卡开局与资产设置面板',
          },
        },
      ],
    };
  }
  if (req.params.uri === TURN_BAR_URI) {
    return {
      contents: [
        {
          uri: TURN_BAR_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: readTurnBarHtmlCached(),
          _meta: {
            ui: {
              prefersBorder: false,
              ...cspMeta,
            },
            'com.google.antigravity/ui': {
              scrollable: false,
            },
          },
        },
      ],
    };
  }
  throw new Error(`Unknown resource URI: ${req.params.uri}`);
});

// ---- Tools ----
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'rp_open_reader',
      description: codexHost
        ? 'Open or refresh the AgyTavern side panel reader & RP studio.'
        : 'Open the AgyTavern full-page global asset manager (the live conversation side panel runs as a UI Sidecar).',
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['reader', 'setup'],
            description: 'Optional tab to focus in the UI.',
          },
          conversationId: { type: 'string', description: 'Optional calling conversation ID for concurrent isolation.' },
          campaignId: { type: 'string', description: 'Optional target campaign ID.' },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
        },
      },
      _meta: {
        'antigravity/alwaysLoad': true,
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'AgyTavern' },
          ],
        },
        'openai/ui': {
          entrypoints: [
            { type: 'thread' },
            { type: 'global' },
          ],
        },
        'openai/outputTemplate': APP_URI,
        'openai/toolInvocation/invoking': '正在打开 AgyTavern 阅读器…',
        'openai/toolInvocation/invoked': 'AgyTavern 阅读器已就绪',
      },
    },
    {
      name: 'rp_commit_turn',
      description: codexHost
        ? 'Archive the story just streamed in this turn. Send metadata only, omit game and userMessage. Never call for OOC.'
        : 'Commit a completed RP story turn and render inline floor controls (action options, status tags, comment, star bookmark, context meter). In chat-first streaming mode (default), omit `game` (prose is streamed directly in chat and auto-archived from transcript); in side-panel mode, pass full prose in `game`.',
      inputSchema: {
        type: 'object',
        properties: {
          userMessage: { type: 'string', description: 'Optional user prompt/action for this turn.' },
          game: {
            type: 'string',
            description:
              'Main narrative prose. Omit in chat-first streaming mode (already streamed in chat); required in side-panel mode.',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional player action options (rendered as direct-send buttons).',
          },
          comment: { type: 'string', description: 'Optional director/OOC remark (omit or leave empty if unused).' },
          commentLabel: { type: 'string', description: 'Optional custom heading for the comment box.' },
          mode: { type: 'string', enum: ['theater', 'chat'], description: 'Turn mode (defaults to campaign mode).' },
          tags: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional open key-value header badges (e.g. location, mood, affection, time).',
          },
          hud: {
            type: 'object',
            additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
            description:
              'Persistent incremental live state values referenced inside persisted panels via `{{hud.<key>}}` or `{{hud.<key>|fallback}}` (e.g. { "HP": "22/34", "现金": "12,760 贝币", "战场态势": null }). Omitted keys carry forward automatically; pass null or "" to delete.',
          },
          panels: {
            type: 'array',
            description:
              'Optional structured/collapsible blocks rendered below prose (Markdown or HTML status cards). For long-lived character/relationship ledgers or HTML status bars, submit ONCE with a stable `key` and `persist: true` (using `{{hud.<key>|default}}` placeholders for volatile numbers); on subsequent turns omit unchanged persisted panels, update volatile numbers via `hud`, and update structural lines via `panelPatches`.',
            items: {
              type: 'object',
              required: ['title', 'content'],
              properties: {
                key: { type: 'string' },
                title: { type: 'string' },
                content: { type: 'string' },
                collapsible: { type: 'boolean' },
                defaultCollapsed: { type: 'boolean' },
                persist: {
                  type: 'boolean',
                  description:
                    'Set true (with a stable `key`) to persist this panel template across subsequent turns on this branch.',
                },
              },
            },
          },
          panelPatches: {
            type: 'array',
            description:
              'Incremental exact-substring updates for persisted panels (same mental model as native `edit_file`; works on both Markdown and HTML panels and never fuzzy-deletes sections).',
            items: {
              type: 'object',
              required: ['key'],
              properties: {
                key: { type: 'string', description: 'Target persisted panel key (e.g. "character_ledger").' },
                title: { type: 'string', description: 'Optional updated panel title.' },
                collapsible: { type: 'boolean' },
                defaultCollapsed: { type: 'boolean' },
                remove: { type: 'boolean', description: 'Set true to remove and stop persisting this panel.' },
                content: { type: 'string', description: 'Optional full-content replacement shorthand.' },
                edits: {
                  type: 'array',
                  description:
                    'Sequential `{ target, replacement }` exact substring replacements (pass `target: ""` to append a new line at the end; pass `replacement: ""` to delete matched lines).',
                  items: {
                    type: 'object',
                    required: ['target', 'replacement'],
                    properties: {
                      target: {
                        type: 'string',
                        description: 'Exact substring in the persisted panel template to replace (or "" to append).',
                      },
                      replacement: {
                        type: 'string',
                        description: 'Replacement string (or "" to delete `target`).',
                      },
                    },
                  },
                },
              },
            },
          },
          directorNotes: {
            type: ['string', 'null'],
            description:
              'Optional private backstage director notes (never shown in player UI; preserved across Fork/Revert and rehydrated after `/compact`). Use sparingly (3-5 concise lines) for unrevealed foreshadowing, hidden NPC agendas, or pacing plans; omit when unchanged, pass null or "" to clear.',
          },
          directorNoteEdits: {
            type: 'array',
            description:
              'Optional incremental `{ target, replacement }` edits applied to existing `directorNotes` (pass `target: ""` to append a new note).',
            items: {
              type: 'object',
              required: ['target', 'replacement'],
              properties: {
                target: { type: 'string' },
                replacement: { type: 'string' },
              },
            },
          },
          location: { type: 'string' },
          timeOfDay: { type: 'string' },
          mood: { type: 'string' },
          outfit: { type: 'string' },
          summary: { type: 'string', description: 'Optional 1-line summary of what happened this floor.' },
          cgCue: {
            type: 'object',
            description:
              'Optional freeform visual cue ONLY when this floor features a genuinely cinematic/memorable moment worth illustrating as a scene CG (handled asynchronously by the separate Art Studio / external engine, never drawn in main chat). Omit on ordinary turns.',
            properties: {
              brief: {
                type: 'string',
                description:
                  'Freeform scene description (framing, lighting, character look/outfit as established in this campaign, atmosphere).',
              },
              caption: { type: 'string', description: 'Optional short poetic title for the CG card.' },
              aspectRatio: { type: 'string', description: 'Optional aspect ratio (e.g. "16:9", "4:3", "3:4", "1:1").' },
            },
            required: ['brief'],
          },
          amend: {
            type: 'boolean',
            description:
              'Set true ONLY when rewriting/amending the previous story floor (e.g. after /ooc feedback) instead of advancing to a new floor. Non-destructively replaces that floor on this branch and preserves revision history.',
          },
          amendFloor: {
            type: 'number',
            description:
              'Optional explicit floor number to amend when amend=true (defaults to the latest story floor on this branch).',
          },
          amendAfterAnchor: {
            type: 'string',
            description:
              'Optional exact 10-30 char phrase from the original target floor when rewriting ONLY from the middle onward. Everything up to and including this anchor is kept verbatim, and the newly streamed prose replaces everything after it.',
          },
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (recommended for concurrent multi-conversation safety).',
          },
          branchId: {
            type: 'string',
            description: 'Optional target branch ID (recommended for concurrent multi-branch safety).',
          },
          conversationId: {
            type: 'string',
            description: 'Optional calling conversation ID.',
          },
        },
      },
      ...(!codexHost
        ? {
            _meta: {
              'antigravity/alwaysLoad': true,
              ui: {
                resourceUri: TURN_BAR_URI,
              },
            },
          }
        : {}),
    },
    {
      name: 'rp_recall_floors',
      description:
        'Recall exact floors by coordinates (e.g. [[17, 19], 42]) or keyword search across archived & active-branch floors.',
      inputSchema: {
        type: 'object',
        properties: {
          floors: {
            type: 'array',
            description:
              'Optional explicit floor coordinates: array of floor numbers or [start, end] 2-number tuples (e.g. [[17, 19], 42]). A string coordinate expression like "17-19, 42" is also accepted.',
            items: {
              anyOf: [
                { type: 'number' },
                { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              ],
            },
          },
          fromFloor: { type: 'number', description: 'Optional starting floor number (inclusive).' },
          toFloor: { type: 'number', description: 'Optional ending floor number (inclusive).' },
          arc: { type: 'number', description: 'Optional specific arc number.' },
          query: { type: 'string', description: 'Optional keyword/phrase to search for.' },
          starredOnly: { type: 'boolean', description: 'If true, only include starred bookmark floors.' },
          mode: {
            type: 'string',
            enum: ['theater', 'chat'],
            description: 'Optional mode filter ("theater" story prose or "chat" OOC).',
          },
          contextWindow: {
            type: 'number',
            description: 'Number of neighboring floors (±N) to include around matches (default 1 for query, 0 for explicit coordinates).',
          },
          limit: { type: 'number', description: 'Max primary matches to return (default 12).' },
          offset: {
            type: 'number',
            description: 'Zero-based pagination offset for reading subsequent pages when results exceed single-call budget (default 0).',
          },
          summaryOnly: {
            type: 'boolean',
            description: 'When true, returns compact 1-line summaries + short excerpts so many floors fit in one call.',
          },
          maxChars: {
            type: 'number',
            description: `Output character budget (default ${MAX_SAFE_MCP_RECALL_CHARS}, max ${MAX_MCP_TOOL_CHARS}).`,
          },
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (useful for rp-studio-editor or concurrent sessions).',
          },
          branchId: {
            type: 'string',
            description: 'Optional target branch ID (required for workshop recall on multi-branch campaigns).',
          },
          conversationId: {
            type: 'string',
            description: 'Optional calling conversation ID.',
          },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_search_lore',
      description:
        'Search, browse TOC, or read single/batch full text of active character card and attached worldbook entries using CJK-aware BM25 ranking and intra-entry `charOffset` continuation.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['search', 'toc', 'entry'],
            description: '"search" (default BM25 hybrid), "toc" (compact paginated directory), or "entry" (read single/batch entries verbatim with charOffset).',
          },
          query: { type: 'string', description: 'Keyword/phrase (supports space-separated multi-term queries) for BM25 search or TOC filtering.' },
          entryKey: {
            type: 'string',
            description: 'Exact entry key (e.g. "wb:id:uid" or "card:id:uid") or comment/uid when mode is "entry".',
          },
          entryKeys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Batch read multiple worldbook entries by key/uid/title in a single call.',
          },
          limit: { type: 'number', description: 'Max entries to return (default 8 for search, 20 for toc).' },
          offset: { type: 'number', description: 'Zero-based entry pagination offset (default 0).' },
          charOffset: {
            type: 'number',
            description: 'Character offset for continuing a long (>3400 char) worldbook entry.',
          },
          summaryOnly: {
            type: 'boolean',
            description: 'When true, return compact 1-line summaries instead of full entry contents.',
          },
          maxChars: {
            type: 'number',
            description: `Output character budget (default ${MAX_SAFE_MCP_RECALL_CHARS}, max ${MAX_MCP_TOOL_CHARS}).`,
          },
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (required for rp-studio-editor inspecting a specific campaign).',
          },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
          conversationId: { type: 'string', description: 'Optional calling conversation ID.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_ext_call',
      description:
        'Invoke an action exposed by a mounted AgyTavern campaign extension (e.g. built-in `dice` extension for Anko/COC/D&D rolls, or custom extensions under data/extensions/<id>/). Omit `extension` or pass `extension: "list"` to inspect mounted extensions.',
      inputSchema: {
        type: 'object',
        properties: {
          extension: {
            type: 'string',
            description: 'Mounted extension ID (e.g. "dice", or "list" to inspect active extensions).',
          },
          action: {
            type: 'string',
            description:
              'Action name defined by the extension (e.g. "roll", "draw", "history", "clear_history", or "help" to inspect action schemas).',
          },
          args: {
            type: 'object',
            description: 'Action parameters object (e.g. { expr: "1d10", reason: "...", options: [...] }).',
          },
          campaignId: { type: 'string', description: 'Optional target campaign ID.' },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
          conversationId: { type: 'string', description: 'Optional calling conversation ID.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_list_sessions',
      description:
        'List all Antigravity conversations linked to the active campaign (or all campaigns) grouped by compaction arc and Fork branches, returning clickable conversation:// jump links.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string', description: 'Optional specific campaign ID (defaults to active campaign).' },
          branchId: { type: 'string', description: 'Optional target branch ID.' },
          conversationId: { type: 'string', description: 'Optional calling conversation ID.' },
          allCampaigns: { type: 'boolean', description: 'If true, list sessions across every saved campaign.' },
        },
      },
      _meta: { 'antigravity/alwaysLoad': true },
    },
    {
      name: 'rp_inspect_campaign_index',
      description:
        'Build a compact structural index of a campaign (active card/worldbook/preset metadata, per-arc floor breakdowns, starred floors, OOC counts, archive headings, taste anchors, vars keys, and data integrity warnings).',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: {
            type: 'string',
            description: 'Optional target campaign ID (defaults to active campaign).',
          },
        },
      },
    },
    {
      name: 'rp_read_reference',
      description:
        'Browse or read reference books/novels/lore docs inside data/references/ (supports list, outline, chapter, excerpt, and search modes).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'read'],
            description: 'List readable files in data/references/ or read a specific file.',
          },
          relPath: {
            type: 'string',
            description: 'Relative path inside data/references/ when action is "read".',
          },
          mode: {
            type: 'string',
            enum: ['outline', 'chapter', 'excerpt', 'search'],
            description: 'Reading mode: chapter outline, specific chapter, char excerpt, or substring search.',
          },
          chapterIndex: { type: 'number', description: '0-based chapter index when mode is "chapter".' },
          startChar: { type: 'number', description: '0-based starting character offset when mode is "excerpt".' },
          maxChars: { type: 'number', description: 'Maximum characters to return (default 3400).' },
          query: { type: 'string', description: 'Substring query when mode is "search".' },
        },
      },
    },
    {
      name: 'rp_validate_data',
      description:
        'Validate all JSON and JSONL files under AgyTavern data/ and report syntax errors, corrupted lines, or missing required fields.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string', description: 'Optional calling conversation ID for concurrent isolation.' },
          campaignId: { type: 'string', description: 'Optional bound campaign ID.' },
          branchId: { type: 'string', description: 'Optional bound branch ID.' },
        },
      },
    },
    {
      name: 'rp_cg_studio',
      description:
        'AgyTavern Art Studio tool (for dedicated Art Studio conversations, Codex artist threads, or rp-studio-editor): attach a locally generated CG image (from Antigravity Nano Banana or Codex GPT Image 2) to a story floor, generate via configured external image API (openai-compat / gemini-api), or read/save campaign visual-notes.md.',
      inputSchema: {
        type: 'object',
        required: ['action', 'campaignId'],
        properties: {
          action: {
            type: 'string',
            enum: ['attach', 'generate', 'get_visual_notes', 'save_visual_notes'],
            description: 'Art Studio action to perform.',
          },
          campaignId: { type: 'string', description: 'Target campaign ID.' },
          branchId: { type: 'string', description: 'Optional target branch ID (defaults to active branch).' },
          floor: { type: 'number', description: 'Target 1-based story floor number (required for attach / generate).' },
          imagePath: {
            type: 'string',
            description: 'Absolute local path of the generated PNG/JPEG/WebP image (required for action="attach").',
          },
          caption: { type: 'string', description: 'Optional short caption displayed on the CG card.' },
          prompt: {
            type: 'string',
            description: 'Prompt used to generate the image (required for action="generate", optional metadata for "attach").',
          },
          aspectRatio: {
            type: 'string',
            description: 'Optional aspect ratio ("16:9" | "4:3" | "3:4" | "1:1", default "16:9").',
          },
          provider: {
            type: 'string',
            enum: ['host-native', 'openai-compat', 'gemini-api', 'manual'],
            description: 'Provider tag for attach, or external provider override for generate.',
          },
          replaceAssetId: { type: 'string', description: 'Optional existing CG asset ID to replace in place.' },
          useCardAvatarRef: {
            type: 'boolean',
            description: 'Opt-in: include character card avatar.png as reference image (default false).',
          },
          usePinnedRef: {
            type: 'boolean',
            description: 'Opt-in: include campaign pinned reference CG (default false).',
          },
          content: {
            type: 'string',
            description: 'Markdown visual notes content for action="save_visual_notes".',
          },
        },
      },
    },
    // ---- Multiplexed App-only dispatcher (keeps total MCP tools strictly <= 11, well under AGY's 20-tool cap) ----
    {
      name: 'rp_app_dispatch',
      description: 'Unified AgyTavern MCP App UI dispatcher (invisible to the model).',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'get_state',
              'get_avatars',
              'get_cg_media',
              'cg_action',
              'focus_from_turn',
              'update_campaign',
              'import_st',
              'toggle_floor_meta',
              'inspect_asset',
              'save_taste',
              'search_floors',
              'manage_asset',
              'upload_asset',
              'export_asset',
              'check_update',
              'apply_update',
            ],
          },
          payload: {
            type: 'object',
            additionalProperties: true,
            description: 'Action-specific parameters for the UI dispatcher.',
          },
        },
      },
      _meta: {
        ui: { visibility: ['app'] },
        'openai/visibility': 'private',
        'openai/widgetAccessible': true,
      },
    },
  ].filter(tool => editorHost ? editorTools.has(tool.name) : !codexHost || codexTools.has(tool.name)),
}));


async function handleTool(req: CallToolRequest) {
  const { name, arguments: rawArgs } = req.params;
  const topArgs = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
  const isDispatch = name === 'rp_app_dispatch';
  const dispatchAction = isDispatch ? String(topArgs.action || '').trim() : '';
  const args = (
    isDispatch && topArgs.payload && typeof topArgs.payload === 'object' && !Array.isArray(topArgs.payload)
      ? topArgs.payload
      : topArgs
  ) as Record<string, unknown>;

  let release: (() => void) | undefined;
  const routingTicket =
    !isDispatch && !codexHost && !editorHost
      ? claimToolRoutingTicket(store.dataDir, name, args)
      : null;
  try {
    const meta = req.params._meta;
    if (!codexHost && !editorHost && meta?.['x-codex-turn-metadata'] !== undefined) {
      throw new Error('请为 Codex 单独配置 AGY_TAVERN_HOST=codex。');
    }
    if (editorHost && !editorTools.has(name)) throw new Error('工坊仅开放只读酒馆工具。');
    if (
      editorHost &&
      ['rp_recall_floors', 'rp_search_lore', 'rp_inspect_campaign_index'].includes(name) &&
      (typeof args.campaignId !== 'string' ||
        !args.campaignId.trim() ||
        store.getCampaign(args.campaignId)?.id !== args.campaignId)
    ) {
      throw new Error('请明确指定有效的目标剧目 ID。');
    }
    if (codexHost && !codexTools.has(name)) throw new Error('Codex 导演无权执行该操作。');

    let sessionCtx: UiSessionContext = readerThread
      ? { host: 'codex', threadId: readerThread }
      : codexHost
        ? { host: 'codex' }
        : { host: 'global' };
    let source: ReturnType<typeof parseCodexSource> | null = null;

    if (codexHost) {
      if (isDispatch) {
        if (meta?.['x-codex-turn-metadata'] !== undefined) {
          throw new Error('Codex 导演无权直接调用界面调度器。');
        }
        const uiThreadId =
          meta?.threadId !== undefined && meta?.threadId !== null
            ? parseCodexThreadId(meta.threadId)
            : undefined;
        sessionCtx = { host: 'codex', threadId: uiThreadId };
      } else if (name === 'rp_open_reader') {
        if (meta?.['x-codex-turn-metadata'] !== undefined) {
          const parsed = parseCodexSource(meta);
          await ensureCodexForkSynced(rt, parsed.threadId);
        } else if (meta?.threadId !== undefined && meta?.threadId !== null) {
          const parsedThreadId = parseCodexThreadId(meta.threadId);
          await ensureCodexForkSynced(rt, parsedThreadId);
        }
      } else {
        source = parseCodexSource(meta);
      }
    }

    if (isDispatch) {
      return await handleUiDispatch(rt, {
        action: dispatchAction,
        payload: args,
        sessionCtx,
      });
    }

    if (source) release = acquireCodexLock(store, source.threadId);
    const codex = source ? resolveCodexCall(store, source) : null;
    if (codex) {
      if (
        (args.campaignId !== undefined && args.campaignId !== codex.campaign.id) ||
        (args.branchId !== undefined && args.branchId !== codex.branch.id)
      ) {
        throw new Error('请求的剧目或分支与当前线程不一致。');
      }
    }

    switch (name) {
      case 'rp_open_reader': {
        const tab = args.tab === 'setup' ? 'setup' : 'reader';
        if (codexHost) {
          return {
            content: [{ type: 'text', text: 'AgyTavern 阅读器已打开。' }],
            structuredContent: { opened: true, tab },
          };
        }
        const targetCampId =
          routingTicket?.campaignId ||
          (typeof args.campaignId === 'string' ? args.campaignId.trim() : '');
        const targetBranchId =
          routingTicket?.branchId ||
          (typeof args.branchId === 'string' ? args.branchId.trim() : '');
        const state = buildStatePayload(
          rt,
          targetCampId
            ? {
                campaignId: targetCampId,
                ...(targetBranchId ? { branchId: targetBranchId } : {}),
                sessionCtx,
              }
            : { standby: true, sessionCtx },
        );
        const openBranchLabel = state.activeCampaign
          ? formatBranchLabel(
              state.activeBranch?.label,
              state.activeBranch?.arcNumber || state.activeCampaign.arcNumber,
              (state.arcNumbers?.length || 0) > 1 || state.activeCampaign.arcNumber > 1,
            )
          : '';
        return {
          content: [
            {
              type: 'text',
              text: state.activeCampaign
                ? `已打开 AgyTavern（剧目：${state.activeCampaign.name} · ${openBranchLabel} · 当前模式：${state.activeCampaign.mode === 'chat' ? '聊天/OOC' : '剧场'}）。`
                : '已打开 AgyTavern（全局资产与存档浏览视图；实时对话同步请点击侧栏 + → AgyTavern）。',
            },
          ],
          structuredContent: { ...state, focusTab: tab },
        };
      }

      case 'rp_commit_turn': {
        const resolvedTool: {
          campaign: CampaignMeta;
          branch: CampaignBranch;
          conversationId?: string;
          transcriptPath?: string;
          captureFromStepIndex?: number;
        } = codex
          ? {
              campaign: codex.campaign,
              branch: codex.branch,
              conversationId: codex.branch.conversationId,
            }
          : resolveBranchForModelTool(args, routingTicket, {
              forbidUnboundTicketOverride: true,
            });
        const { campaign: camp, branch } = resolvedTool;
        const effConvId = resolvedTool.conversationId || branch.conversationId;
        if (codex) {
          if (!codex.active.canCommit || args.mode === 'chat') {
            throw new Error('OOC 讨论不写入剧情楼。');
          }
          const existing = store.readArcTurns(camp.id, branch.arcNumber).find(t =>
            t.codex?.threadId === codex.source.threadId && t.codex.turnId === codex.source.turnId);
          if (existing) {
            return {
              content: [{ type: 'text', text: `第 #${existing.floor} 楼已归档 [id:${existing.id}]` }],
            };
          }
          // Reject incomplete rollouts before any panel or variable mutation.
          const game = stripLegacyStoryWrappers(await captureCodexProse(codex));
          if (!game) throw new Error('Codex 正文为空，未归档。');
          args.game = game;
          args.userMessage = codex.active.prompt;
          args.mode = 'theater';
        }
        const cfg = store.getConfig();
        const outputMode = cfg.outputMode || 'chat_inline';
        const rawGameArg = String(args.game || '').trim();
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
                ...(typeof p.persist === 'boolean' ? { persist: p.persist } : {}),
              }))
              .filter((p) => p.title && p.content)
          : [];
        const panelPatches = normalizePanelPatchesInput(args.panelPatches);

        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const defaultPresetId = store.getDefaultPresetId(codex ? 'codex' : 'agy');
        const preset =
          (camp.presetId ? store.getPreset(camp.presetId) : null) ||
          (defaultPresetId ? store.getPreset(defaultPresetId) : null);

        // Reconcile active branch ancestry before computing nextFloor & per-branch vars rollback
        const ancestry = getBranchAncestryTurns({ store, campaign: camp, branch });
        const reconciledCommit = reconcileBranchVarsOnRevert({
          store,
          campaign: camp,
          branch,
          currentArcTurns: ancestry.currentArcTurns,
          priorArcTurns: ancestry.priorArcTurns,
          liveTelemetry: ancestry.liveTelemetry,
          mode: 'commit',
        });
        const liveTurns = ancestry.currentArcTurns;
        const allAncestry = ancestry.allAncestryTurns;
        const prevHead = liveTurns[liveTurns.length - 1];
        const prevAncestryHead = allAncestry[allAncestry.length - 1];
        const nextFloor = prevAncestryHead ? prevAncestryHead.floor + 1 : 1;

        // In chat_inline mode, if `game` was omitted, try immediate capture from THIS conversation's transcript_full.jsonl;
        // if `/continue` set `captureFromStepIndex`, stitch from the interrupted turn's anchor step_index!
        const convTurnCtx = !codex && effConvId ? store.getConversationTurnContext(effConvId) : null;
        const convHookMeta = !codex && effConvId ? store.getConversationHookState(effConvId) : undefined;
        const captureFromStepIndex =
          resolvedTool.captureFromStepIndex !== undefined
            ? resolvedTool.captureFromStepIndex
            : convTurnCtx &&
                convTurnCtx.campaignId === camp.id &&
                convTurnCtx.branchId === branch.id &&
                typeof convTurnCtx.captureFromStepIndex === 'number'
              ? convTurnCtx.captureFromStepIndex
              : convHookMeta?.pendingUserStepIndex;

        const captured =
          !rawGameArg || !String(args.userMessage || '').trim()
            ? extractLatestTurnFromTranscript(
                resolvedTool.transcriptPath ||
                  convTurnCtx?.transcriptPath ||
                  branch.transcriptPath ||
                  ancestry.liveTelemetry?.transcriptPath,
                effConvId,
                captureFromStepIndex !== undefined
                  ? { fromUserStepIndex: captureFromStepIndex }
                  : undefined,
              )
            : null;
        const rawGame = stripLegacyStoryWrappers(rawGameArg || captured?.streamedProse || '');
        const rawUserMsg = sanitizeHostUserMessage(
          String(args.userMessage || '').trim() || captured?.userMessage || '',
        );

        // Optional non-destructive amend (full-floor rewrite or partial mid-floor splice)
        const amendFloorArg = toFiniteNumber(args.amendFloor);
        const amendAnchorArg =
          typeof args.amendAfterAnchor === 'string' ? args.amendAfterAnchor.trim() : '';
        const wantsAmend =
          Boolean(args.amend) || amendFloorArg !== undefined || Boolean(amendAnchorArg);

        let amendTarget: StoryTurn | undefined;
        let amendMode: 'replace' | 'splice' | undefined;
        let amendPrefix: string | undefined;
        let amendJoiner: string | undefined;
        let amendAnchor: string | undefined;
        let amendInstruction: string | undefined;
        let revisionNumber: number | undefined;
        let effectiveGame = rawGame;
        let effectiveUserMsg = rawUserMsg;
        let commitFloor = nextFloor;
        let parentTurnId: string | undefined = prevAncestryHead?.id;

        if (wantsAmend) {
          if (amendFloorArg !== undefined) {
            amendTarget = liveTurns.find((t) => t.floor === Math.round(amendFloorArg));
          } else {
            // Default to latest theater turn on current branch (falling back to prevHead)
            for (let i = liveTurns.length - 1; i >= 0; i--) {
              if (liveTurns[i].mode === 'theater') {
                amendTarget = liveTurns[i];
                break;
              }
            }
            if (!amendTarget) amendTarget = prevHead;
          }

          if (!amendTarget) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    amendFloorArg !== undefined
                      ? `⚠️ 当前分支本段中未找到第 #${Math.round(amendFloorArg)} 楼，无法修订。请检查 amendFloor 或省略 amend 作为新楼层提交。`
                      : '⚠️ 当前分支尚无可修订的本段楼层，请省略 amend 作为新楼层提交。',
                },
              ],
            };
          }

          if (amendAnchorArg) {
            const spliced = spliceAmendedProse(amendTarget.game || '', amendAnchorArg, rawGame);
            if (!spliced.matched) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `⚠️ 未在原第 #${amendTarget.floor} 楼正文中找到锚点「${amendAnchorArg}」（原楼层未被修改）。请从原第 #${amendTarget.floor} 楼复制一段精确连续的 10~25 字原句重试 amendAfterAnchor，或省略 amendAfterAnchor 进行整楼修订。`,
                  },
                ],
              };
            }
            amendMode = 'splice';
            amendPrefix = spliced.prefix;
            amendJoiner = spliced.joiner;
            amendAnchor = spliced.matchedAnchorText || amendAnchorArg;
            effectiveGame = spliced.mergedProse;
          } else {
            amendMode = 'replace';
          }

          commitFloor = amendTarget.floor;
          parentTurnId = amendTarget.parentTurnId;
          revisionNumber = (amendTarget.revisionNumber || (amendTarget.previousRevisions?.length || 0) + 1) + 1;
          effectiveUserMsg = amendTarget.userMessage || rawUserMsg;
          if (rawUserMsg && rawUserMsg !== amendTarget.userMessage) {
            amendInstruction = rawUserMsg;
          }
        }

        // Resolve persisted panels + incremental `panelPatches` + `hud` + `directorNotes` BEFORE post-commit processor
        // so inline turn-bar UI, Reader, branch vars.json, Revert rollback, and `/compact` rehydration
        // all share the exact merged snapshot (and deferred Stop backfill never double-applies patches).
        const hasExplicitPanelOps = panels.length > 0 || panelPatches.length > 0;
        let basePersistedVars = reconciledCommit.vars;
        let preAmendBaselineVars: Record<string, unknown> = reconciledCommit.vars;
        let patchAncestryTurns = allAncestry;
        if (amendTarget) {
          const targetIdx = allAncestry.findIndex((t) => t.id === amendTarget.id);
          const preAmendTurn = targetIdx > 0 ? allAncestry[targetIdx - 1] : undefined;
          preAmendBaselineVars = preAmendTurn?.varsSnapshot ?? branch.initialVars ?? {};
          if (hasExplicitPanelOps) {
            const preBase = readPersistedPanelsFromVars(preAmendBaselineVars);
            const targetBase = readPersistedPanelsFromVars(amendTarget.varsSnapshot);
            const mergedBaseMap = new Map(preBase.map((r) => [r.key, r]));
            for (const p of panelPatches) {
              if (!mergedBaseMap.has(p.key)) {
                const fromTarget = targetBase.find((r) => r.key === p.key);
                if (fromTarget) mergedBaseMap.set(p.key, fromTarget);
              }
            }
            basePersistedVars = {
              ...reconciledCommit.vars,
              [PERSISTED_PANELS_VAR_KEY]: [...mergedBaseMap.values()],
            };
            patchAncestryTurns = targetIdx >= 0 ? allAncestry.slice(0, targetIdx) : allAncestry;
          } else if (amendTarget.varsSnapshot) {
            basePersistedVars = amendTarget.varsSnapshot;
          }
        }

        const basePersisted = readPersistedPanelsFromVars(basePersistedVars);
        const resolvedPanels = resolveCommitPanelsAndPersistedState({
          basePersisted,
          ancestryTurns: patchAncestryTurns,
          submittedPanels: panels,
          panelPatches,
          commitFloor,
        });
        if (resolvedPanels.persistedChanged || (amendTarget && hasExplicitPanelOps)) {
          store.mergeCampaignVars(
            camp.id,
            {
              [PERSISTED_PANELS_VAR_KEY]:
                resolvedPanels.nextPersisted.length > 0 ? resolvedPanels.nextPersisted : null,
            },
            branch.id,
          );
        }

        // Persistent incremental live HUD (`vars._liveHud`) — amend-safe against pre-amend baseline
        const parsedHud = normalizeHudPatchInput(args.hud);
        const baseHud = amendTarget
          ? parsedHud.hasInput
            ? readLiveHudFromVars(preAmendBaselineVars)
            : amendTarget.varsSnapshot
              ? readLiveHudFromVars(amendTarget.varsSnapshot)
              : { ...(amendTarget.hud || {}) }
          : readLiveHudFromVars(reconciledCommit.vars);
        const hudResolved = parsedHud.hasInput
          ? applyHudPatch(baseHud, parsedHud.patch)
          : { nextHud: baseHud, changed: false, updatedKeys: [], deletedKeys: [] };
        const shouldPersistHudVar =
          hudResolved.changed ||
          (Boolean(amendTarget) &&
            !hudRecordsEqual(readLiveHudFromVars(reconciledCommit.vars), hudResolved.nextHud));
        if (shouldPersistHudVar) {
          store.mergeCampaignVars(
            camp.id,
            {
              [LIVE_HUD_VAR_KEY]:
                Object.keys(hudResolved.nextHud).length > 0 ? hudResolved.nextHud : null,
            },
            branch.id,
          );
        }

        // Private director backstage notes (`vars._directorNotes`) — amend-safe against pre-amend baseline
        const hasNotesInput =
          args.directorNotes === null ||
          typeof args.directorNotes === 'string' ||
          (Array.isArray(args.directorNoteEdits) && args.directorNoteEdits.length > 0);
        const baseDirectorNotes = amendTarget
          ? hasNotesInput
            ? readDirectorNotesFromVars(preAmendBaselineVars)
            : readDirectorNotesFromVars(amendTarget.varsSnapshot ?? reconciledCommit.vars)
          : readDirectorNotesFromVars(reconciledCommit.vars);
        const notesResolved = resolveDirectorNotesUpdate({
          baseNotes: baseDirectorNotes,
          rawDirectorNotes: args.directorNotes,
          rawDirectorNoteEdits: args.directorNoteEdits,
        });
        const shouldPersistNotesVar =
          notesResolved.changed ||
          (Boolean(amendTarget) &&
            notesResolved.nextNotes !== readDirectorNotesFromVars(reconciledCommit.vars));
        if (shouldPersistNotesVar) {
          store.mergeCampaignVars(
            camp.id,
            {
              [DIRECTOR_NOTES_VAR_KEY]: notesResolved.nextNotes ? notesResolved.nextNotes : null,
            },
            branch.id,
          );
        }

        // When `rawGame` is present, `runPostCommitProcessor` runs right below and interpolates `{{hud.*}}`
        // AFTER `afterCommitTurn` (so companion processors modifying `hud` still reflect in panels).
        // When `rawGame` is empty (deferred to Stop hook backfill), interpolate immediately for the TurnBar card.
        const panelsForDraft = rawGame
          ? resolvedPanels.mergedPanels
          : interpolatePanelsWithHud(resolvedPanels.mergedPanels, hudResolved.nextHud);

        const baseDraft = {
          mode,
          userMessage: effectiveUserMsg,
          game: effectiveGame,
          options,
          comment,
          commentLabel:
            (typeof args.commentLabel === 'string' && args.commentLabel.trim()) ||
            preset?.commentLabel ||
            undefined,
          tags,
          ...(Object.keys(hudResolved.nextHud).length > 0 ? { hud: hudResolved.nextHud } : {}),
          panels: panelsForDraft,
          status,
        };

        // Run post-commit rules/processors immediately when new prose is present;
        // if prose is deferred to Stop hook backfill, let Stop hook run it once to avoid double side-effects.
        const processed = rawGame
          ? await runPostCommitProcessor({
              store,
              campaign: camp,
              branchId: branch.id,
              card,
              preset,
              draft: baseDraft,
            })
          : { draft: baseDraft, vars: store.getCampaignVars(camp.id, branch.id) };

        const rawCgCue =
          args.cgCue && typeof args.cgCue === 'object' && !Array.isArray(args.cgCue)
            ? (args.cgCue as Record<string, unknown>)
            : null;
        const parsedCgCue: TurnCgCue | undefined =
          rawCgCue && typeof rawCgCue.brief === 'string' && rawCgCue.brief.trim()
            ? {
                brief: rawCgCue.brief.trim(),
                ...(typeof rawCgCue.caption === 'string' && rawCgCue.caption.trim()
                  ? { caption: rawCgCue.caption.trim() }
                  : {}),
                ...(typeof rawCgCue.aspectRatio === 'string' && rawCgCue.aspectRatio.trim()
                  ? { aspectRatio: normalizeAspectRatio(rawCgCue.aspectRatio) }
                  : {}),
              }
            : undefined;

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
            ...(processed.draft.hud && Object.keys(processed.draft.hud).length > 0
              ? { hud: processed.draft.hud }
              : {}),
            ...(processed.draft.panels.length > 0 ? { panels: processed.draft.panels } : {}),
            ...(parsedCgCue ? { cgCue: parsedCgCue } : {}),
            branchId: branch.id,
            ...(parentTurnId ? { parentTurnId } : {}),
            ...(branch.conversationId ? { conversationId: branch.conversationId } : {}),
            ...(codex ? { codex: codex.source } : {}),
            varsSnapshot: { ...processed.vars },
            ...(amendTarget
              ? {
                  amendsTurnId: amendTarget.id,
                  amendMode,
                  ...(amendAnchor ? { amendAnchor } : {}),
                  ...(amendPrefix !== undefined ? { amendPrefix } : {}),
                  ...(amendJoiner !== undefined ? { amendJoiner } : {}),
                  ...(amendInstruction ? { amendInstruction } : {}),
                  revisionNumber,
                  ...(amendTarget.starred ? { starred: true } : {}),
                  ...(amendTarget.starNote ? { starNote: amendTarget.starNote } : {}),
                }
              : {}),
          },
          commitFloor,
          branch.arcNumber,
        );

        // Non-blocking auto-CG trigger when director emitted a cgCue and cooldown permits
        const cgPolicyForBar = resolveCampaignCgPolicy(cfg, camp);
        let initialAutoCgAsset: NonNullable<StoryTurn['cgAssets']>[number] | null = null;
        if (parsedCgCue && !amendTarget && shouldAutoTriggerCg(store, camp, branch, turn.floor)) {
          const cgPolicy = cgPolicyForBar;
          const fullPrompt = [cgPolicy.styleNote, parsedCgCue.brief].filter(Boolean).join('\n\n');
          if (cgPolicy.provider === 'host-native') {
            if (!codex) {
              initialAutoCgAsset = queueOrPendingCgOnFloor(store, {
                campaignId: camp.id,
                branchId: branch.id,
                floor: turn.floor,
                status: 'queued',
                provider: 'host-native',
                prompt: parsedCgCue.brief,
                caption: parsedCgCue.caption,
                aspectRatio: parsedCgCue.aspectRatio || '16:9',
                useCardAvatarRef: cgPolicy.useCardAvatarRef,
                usePinnedRef: Boolean(camp.cgPinnedRefAsset?.file),
              });
            }
          } else {
            const extProvider = cgPolicy.provider;
            const pendingAsset = queueOrPendingCgOnFloor(store, {
              campaignId: camp.id,
              branchId: branch.id,
              floor: turn.floor,
              status: 'pending',
              provider: extProvider,
              prompt: fullPrompt,
              caption: parsedCgCue.caption,
              aspectRatio: parsedCgCue.aspectRatio || '16:9',
              useCardAvatarRef: cgPolicy.useCardAvatarRef,
              usePinnedRef: Boolean(camp.cgPinnedRefAsset?.file),
            });
            initialAutoCgAsset = pendingAsset;
            const refs = resolveReferenceImagePaths(store, camp, {
              useCardAvatarRef: cgPolicy.useCardAvatarRef,
              usePinnedRef: Boolean(camp.cgPinnedRefAsset?.file),
            });
            void generateWithExternalCgProvider(store, {
              provider: extProvider,
              prompt: fullPrompt,
              aspectRatio: parsedCgCue.aspectRatio || '16:9',
              referenceImages: refs,
            })
              .then((img) => {
                attachCgToFloor(store, {
                  campaignId: camp.id,
                  branchId: branch.id,
                  floor: turn.floor,
                  imageBuffer: img.buffer,
                  caption: parsedCgCue.caption,
                  prompt: img.revisedPrompt || fullPrompt,
                  provider: extProvider,
                  aspectRatio: parsedCgCue.aspectRatio || '16:9',
                  replaceAssetId: pendingAsset.id,
                });
                bumpStateMutationNonce();
              })
              .catch((err) => {
                markCgJobStatus(store, {
                  campaignId: camp.id,
                  branchId: branch.id,
                  floor: turn.floor,
                  assetId: pendingAsset.id,
                  status: 'failed',
                  error: err instanceof Error ? err.message : String(err),
                });
                bumpStateMutationNonce();
              });
          }
        }

        store.saveBranch(camp.id, {
          ...reconciledCommit.branch,
          ...(codex && branch.codexTimeline ? {codexTimeline:[...branch.codexTimeline, turn.id]} : {}),
          lastSyncedHeadTurnId: turn.id,
          lastVarsWriteUserTurns: undefined,
          lastVarsWriteAt: undefined,
        });
        if (!codex) {
          store.saveCampaign({
            ...camp,
            activeBranchId: branch.id,
            lastSyncedHeadTurnId: turn.id,
            pinnedTimelineId: undefined,
          });
        }
        if (effConvId) {
          if (!codex) {
            recordPendingCommit(effConvId, turn.id);
            recordRecentTurnCommit(store.dataDir, {
              conversationId: effConvId,
              campaignId: camp.id,
              branchId: branch.id,
              turnId: turn.id,
              floor: turn.floor,
              arcNumber: branch.arcNumber,
            });
            store.markConversationTurnFinished(effConvId);
          }
          store.upsertCampaignSession(camp.id, {
            conversationId: effConvId,
            arcNumber: branch.arcNumber,
            transcriptPath:
              resolvedTool.transcriptPath ||
              branch.transcriptPath ||
              ancestry.liveTelemetry?.transcriptPath,
            lastFloor: turn.floor,
            lastActiveAt: new Date().toISOString(),
            ...(turn.status?.summary ? { lastSummary: turn.status.summary } : {}),
          });
        }
        invalidateDataWarningsCache();

        const unmatchedSummaryParts: string[] = [];
        if (resolvedPanels.unmatchedEdits.length > 0) {
          unmatchedSummaryParts.push(
            ...resolvedPanels.unmatchedEdits
              .slice(0, 3)
              .map((u) => `panel(${u.key}): "${u.target.replace(/\s+/g, ' ').slice(0, 36)}"`),
          );
        }
        if (notesResolved.unmatchedTargets.length > 0) {
          unmatchedSummaryParts.push(
            ...notesResolved.unmatchedTargets
              .slice(0, 2)
              .map((t) => `directorNotes: "${t.replace(/\s+/g, ' ').slice(0, 36)}"`),
          );
        }
        const unmatchedHint =
          unmatchedSummaryParts.length > 0
            ? `\n⚠️ 部分增量替换未匹配到原文（原内容已安全保留）：${unmatchedSummaryParts.join('；')}`
            : '';

        if (codex) {
          // Codex feeds structuredContent back into the model. Do not echo the
          // story, variable snapshot or presentation data after every commit.
          bumpStateMutationNonce();
          return {
            content: [
              {
                type: 'text',
                text: `第 #${turn.floor} 楼已${amendTarget ? '修订' : '归档'} [id:${turn.id}]。本轮结束。${unmatchedHint}`,
              },
            ],
          };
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

        const liveTel = ancestry.liveTelemetry;
        const archive = store.getArchive(camp.id, branch.id);
        const handoffTail = store.getHandoffTail(camp.id, branch.id);
        const staticChars =
          (card?.description.length || 0) +
          (card?.personality.length || 0) +
          (card?.scenario.length || 0) +
          archive.length +
          4000;
        const estimatedArcTokens =
          liveTel && liveTel.realContextTokens > 0
            ? liveTel.realContextTokens
            : estimateArcContextTokens(staticChars, [...liveTurns, turn], handoffTail);

        const displayBranchLabel = formatBranchLabel(
          branch.label,
          branch.arcNumber,
          (camp.arcNumber || 1) > 1 || branch.arcNumber > 1,
        );
        const branchTag = branch.kind === 'fork' ? ` · ${displayBranchLabel}` : '';
        const actionVerb = amendTarget
          ? amendMode === 'splice'
            ? `已局部修订 v${revisionNumber}`
            : `已修订 v${revisionNumber}`
          : '已归档';
        const commitText = `✦ 第 #${turn.floor} 楼${actionVerb}（第 ${turn.arc} 段${branchTag}${badge ? ` · ${badge}` : ''}） [id:${turn.id}]${unmatchedHint}`;

        const turnForBar = initialAutoCgAsset
          ? { ...turn, cgAssets: [...(turn.cgAssets || []), initialAutoCgAsset] }
          : turn;

        bumpStateMutationNonce();
        return {
          content: [{ type: 'text', text: commitText }],
          structuredContent: {
            turnBar: {
              turn: turnForBar,
              campaignId: camp.id,
              campaignName: camp.name,
              arcNumber: branch.arcNumber,
              branchId: branch.id,
              branchLabel: displayBranchLabel,
              ...(amendMode ? { amendMode } : {}),
              ...(revisionNumber ? { revisionNumber } : {}),
              outputMode,
              cgMode: cgPolicyForBar.mode,
              estimatedArcTokens,
              warnTokenK: camp.warnTokenK || 300,
              cacheHitRatePct: liveTel?.cacheHitRatePct ?? null,
              totalUserTurns: liveTel?.totalUserTurns ?? liveTurns.length + 1,
              showCommentByDefault: cfg.showCommentByDefault,
              showStatusBadge: cfg.showStatusBadge,
              commentLabel: turn.commentLabel || preset?.commentLabel || '💬 导演备注',
              resolvedCss: resolveEffectiveCustomCss({
                config: cfg,
                preset,
                card,
                target: 'turnBar',
              }),
            },
            lastCommittedFloor: turn.floor,
          },
        };
      }

      case 'rp_recall_floors': {
        const { campaign: camp, branch } = codex ?? (editorHost
          ? resolveCampaignOrThrowForApp(args) : resolveBranchForModelTool(args, routingTicket));
        if (!branch || (editorHost && args.branchId && branch.id !== args.branchId)) throw new Error('未找到指定分支。');
        if (editorHost && !args.branchId && store.listBranches(camp.id).length > 1) throw new Error('该剧目存在多条分支，请指定 branchId。');
        const { allAncestryTurns } = getBranchAncestryTurns({ store, campaign: camp, branch });

        const parsedFloors = parseFloorsArg(args.floors);
        const fromFloor = toFiniteNumber(args.fromFloor ?? args.startFloor);
        const toFloor = toFiniteNumber(args.toFloor ?? args.endFloor);
        const arc = toFiniteNumber(args.arc);
        const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
        const starredOnly = args.starredOnly === true ? true : undefined;
        const mode: RpMode | undefined =
          args.mode === 'theater' || args.mode === 'chat' ? args.mode : undefined;
        const rawWindow = toFiniteNumber(args.contextWindow);
        const contextWindow =
          rawWindow !== undefined ? Math.max(0, Math.min(5, Math.floor(rawWindow))) : undefined;
        const rawLimit = toFiniteNumber(args.limit);
        const limit =
          rawLimit !== undefined ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : undefined;
        const rawOffset = toFiniteNumber(args.offset);
        const offset =
          rawOffset !== undefined ? Math.max(0, Math.floor(rawOffset)) : 0;
        const summaryOnly = args.summaryOnly === true;
        const rawMaxChars = toFiniteNumber(args.maxChars);
        const maxChars =
          rawMaxChars !== undefined
            ? Math.max(240, Math.min(MAX_MCP_TOOL_CHARS, Math.floor(rawMaxChars)))
            : MAX_SAFE_MCP_RECALL_CHARS;

        // Synthesize transcript `/ooc` exchanges when searching OOC (`mode === 'chat'`) or keyword queries
        let recallPool = allAncestryTurns;
        if (mode === 'chat' || (!mode && query)) {
          const hookState = store.getHookState();
          const convState = branch.conversationId
            ? hookState.conversations[branch.conversationId]
            : undefined;
          const oocExcerpts = branch.conversationId?.startsWith('codex:')
            ? await codexDiscussions(store,branch.conversationId)
            : extractOocExcerptsFromTranscript(
            branch.transcriptPath || convState?.transcriptPath,
            branch.conversationId,
            40,
          );
          if (oocExcerpts.length > 0) {
            const existingChatUsers = new Set(
              allAncestryTurns
                .filter((t) => t.mode === 'chat')
                .map((t) => (t.userMessage || '').trim()),
            );
            const syntheticOoc: StoryTurn[] = oocExcerpts
              .filter((ex) => !existingChatUsers.has(ex.userMessage.trim()))
              .map((ex) => ({
                id: `ooc_transcript_${ex.index}`,
                floor: ex.index,
                arc: branch.arcNumber,
                timestamp: branch.updatedAt || new Date().toISOString(),
                mode: 'chat',
                userMessage: ex.userMessage,
                game: ex.assistantReply,
                options: [],
                comment: '来自本对话 /ooc 讨论记录',
              }));
            if (syntheticOoc.length > 0) {
              recallPool = [...allAncestryTurns, ...syntheticOoc];
            }
          }
        }

        const opts: RecallOptions = {
          ...(parsedFloors.length > 0 ? { floors: parsedFloors } : {}),
          ...(fromFloor !== undefined ? { fromFloor: Math.floor(fromFloor) } : {}),
          ...(toFloor !== undefined ? { toFloor: Math.floor(toFloor) } : {}),
          ...(arc !== undefined ? { arc: Math.floor(arc) } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(starredOnly ? { starredOnly: true } : {}),
          ...(mode ? { mode } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(limit !== undefined ? { limit } : {}),
          offset,
          summaryOnly,
          maxChars,
        };

        const res = recallFloorsHybrid(recallPool, opts);
        return {
          content: [
            {
              type: 'text',
              text: res.formattedText || '未检索到匹配的楼层或 OOC 记录。',
            },
          ],
        };
      }

      case 'rp_search_lore': {
        const { campaign: camp } = codex ?? (editorHost
          ? resolveCampaignOrThrowForApp(args)
          : resolveBranchForModelTool(args, routingTicket));
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const wbs = camp.activeWorldbookIds
          .map((id) => store.getWorldbook(id))
          .filter((w): w is NonNullable<typeof w> => w !== null);
        const all = collectAllLoreEntriesAnnotated(card, wbs);
        const rawMode = typeof args.mode === 'string' ? args.mode.trim() : '';
        const mode = rawMode === 'toc' || rawMode === 'entry' || rawMode === 'search' ? rawMode : undefined;
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const entryKey = typeof args.entryKey === 'string' ? args.entryKey.trim() : '';
        const entryKeys = Array.isArray(args.entryKeys)
          ? args.entryKeys.map((k) => String(k || '').trim()).filter(Boolean)
          : undefined;
        const rawLimit = toFiniteNumber(args.limit);
        const rawOffset = toFiniteNumber(args.offset);
        const rawCharOffset = toFiniteNumber(args.charOffset);
        const rawMaxChars = toFiniteNumber(args.maxChars);

        const res = searchLoreEntriesHybrid(all, {
          ...(mode ? { mode } : {}),
          ...(query ? { query } : {}),
          ...(entryKey ? { entryKey } : {}),
          ...(entryKeys && entryKeys.length > 0 ? { entryKeys } : {}),
          ...(rawLimit !== undefined ? { limit: Math.floor(rawLimit) } : {}),
          ...(rawOffset !== undefined ? { offset: Math.floor(rawOffset) } : {}),
          ...(rawCharOffset !== undefined ? { charOffset: Math.floor(rawCharOffset) } : {}),
          summaryOnly: args.summaryOnly === true,
          maxChars:
            rawMaxChars !== undefined
              ? Math.max(240, Math.min(MAX_MCP_TOOL_CHARS, Math.floor(rawMaxChars)))
              : MAX_SAFE_MCP_RECALL_CHARS,
        });
        // Dedup full-entry `rp_search_lore` reads with `PreInvocation` so already-read entries
        // are not redundantly re-injected on subsequent turns.
        if (
          !codex &&
          !editorHost &&
          args.summaryOnly !== true &&
          mode !== 'toc' &&
          res.matchedEntries &&
          res.matchedEntries.length > 0
        ) {
          const effConvId =
            routingTicket?.conversationId ||
            (typeof args.conversationId === 'string' ? args.conversationId.trim() : '');
          if (effConvId) {
            const convState = store.getConversationHookState(effConvId);
            if (convState && convState.campaignId === camp.id) {
              const turnNum = convState.turnCounter || 1;
              convState.injectedLoreUids = { ...(convState.injectedLoreUids || {}) };
              const qLog = Array.isArray(convState.queriedLoreLog)
                ? [...convState.queriedLoreLog]
                : [];
              let mutated = false;
              for (const m of res.matchedEntries) {
                if (convState.injectedLoreUids[m.key] === undefined) {
                  convState.injectedLoreUids[m.key] = turnNum;
                  mutated = true;
                }
                if (!qLog.some((x) => x.key === m.key)) {
                  qLog.push({
                    key: m.key,
                    comment: m.comment,
                    source: m.source,
                    turnNum,
                  });
                  mutated = true;
                }
              }
              if (mutated) {
                convState.queriedLoreLog = qLog;
                store.saveConversationHookState(effConvId, convState);
              }
            }
          }
        }
        return { content: [{ type: 'text', text: res.formattedText }] };
      }

      case 'rp_ext_call': {
        const { campaign: camp, branch } = codex ?? resolveBranchForModelTool(args, routingTicket, {
          forbidUnboundTicketOverride: true,
        });
        const defaultPresetId = store.getDefaultPresetId(codex ? 'codex' : 'agy');
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const preset = camp.presetId
          ? store.getPreset(camp.presetId)
          : defaultPresetId
            ? store.getPreset(defaultPresetId)
            : null;
        const extId = typeof args.extension === 'string' ? args.extension.trim() : '';
        const actionName = typeof args.action === 'string' ? args.action.trim() : '';
        const actionArgs =
          args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : {};
        const res = await invokeExtensionAction({
          store,
          campaign: camp,
          branchId: branch.id,
          card,
          preset,
          extensionId: extId,
          actionName,
          args: actionArgs,
        });
        if (res.varsPatch && typeof res.varsPatch === 'object') {
          const tel = readTranscriptTelemetry(branch.transcriptPath, branch.conversationId);
          if (tel && tel.totalUserTurns > 0) {
            store.saveBranch(camp.id, {
              ...branch,
              lastVarsWriteUserTurns: tel.totalUserTurns,
              lastVarsWriteAt: new Date().toISOString(),
            });
          }
        }
        return {
          ...(res.isError ? { isError: true } : {}),
          content: [{ type: 'text', text: res.text }],
          ...(res.data !== undefined ? { structuredContent: { extension: extId, action: actionName, result: res.data } } : {}),
        };
      }

      case 'rp_list_sessions': {
        if (codex) {
          const { listCodexSessions } = await import('../shared/codex-timeline.js');
          return {content:[{type:'text',text:listCodexSessions(store,codex.source.threadId,args.allCampaigns===true)}]};
        }
        const cfg = store.getConfig();
        const hookState = store.getHookState();
        const cardsById = new Map(store.listCards().map((c) => [c.id, c.name]));
        const allCamps = store.listCampaigns();
        const requestedId =
          (typeof args.campaignId === 'string' ? args.campaignId.trim() : '') ||
          routingTicket?.campaignId ||
          '';
        const targetCamps =
          args.allCampaigns === true || (editorHost && !requestedId)
            ? allCamps
            : requestedId
              ? allCamps.filter((c) => c.id === requestedId)
              : cfg.activeCampaignId
                ? allCamps.filter((c) => c.id === cfg.activeCampaignId)
                : allCamps.slice(0, 1);

        const entries = targetCamps.map((c) => {
          const branches = buildBranchTreeSummaries({
            store,
            campaign: c,
            hookState,
            activeBranchId: c.activeBranchId,
            getPendingIds: getPendingCommitIds,
          });
          return {
            campaign: c,
            cardName: cardsById.get(c.cardId) || c.cardId || '未知角色卡',
            branches,
          };
        });

        const turnCtx = editorHost ? null : store.getActiveTurnContext();
        const activeCamp = editorHost ? null : targetCamps[0];
        const currentConversationId =
          routingTicket?.conversationId ||
          (typeof args.conversationId === 'string' && args.conversationId.trim()) ||
          turnCtx?.conversationId ||
          (activeCamp ? store.getActiveBranch(activeCamp.id)?.conversationId : undefined);
        const markdown = formatBranchTreeJumpMarkdown({
          entries,
          currentConversationId,
        });
        return {
          content: [{ type: 'text', text: markdown }],
          structuredContent: {
            branchesByCampaign: entries.map((e) => ({
              campaignId: e.campaign.id,
              campaignName: e.campaign.name,
              cardName: e.cardName,
              arcNumber: e.campaign.arcNumber,
              branches: e.branches,
            })),
          },
        };
      }

      case 'rp_cg_studio': {
        const subAction = typeof args.action === 'string' ? args.action.trim() : '';
        const campaignId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
        if (!campaignId) throw new Error('campaignId 不能为空');
        const camp = store.getCampaign(campaignId);
        if (!camp) throw new Error(`未找到剧目：${campaignId}`);

        if (subAction === 'get_visual_notes') {
          const notes = store.getCampaignVisualNotes(camp.id);
          return {
            content: [
              {
                type: 'text',
                text: notes
                  ? `# 《${camp.name}》本局视觉备忘\n\n${notes}`
                  : `《${camp.name}》暂无视觉备忘（可使用 rp_cg_studio action="save_visual_notes" 保存）。`,
              },
            ],
            structuredContent: { campaignId: camp.id, visualNotes: notes },
          };
        }

        if (subAction === 'save_visual_notes') {
          const content = typeof args.content === 'string' ? args.content : '';
          store.saveCampaignVisualNotes(camp.id, content);
          bumpStateMutationNonce();
          return {
            content: [
              {
                type: 'text',
                text: content.trim()
                  ? `✅ 已保存《${camp.name}》的本局视觉备忘（${content.trim().length} 字）。`
                  : `✅ 已清空《${camp.name}》的本局视觉备忘。`,
              },
            ],
            structuredContent: { campaignId: camp.id, saved: true },
          };
        }

        const branchId = typeof args.branchId === 'string' && args.branchId.trim()
          ? args.branchId.trim()
          : camp.activeBranchId || store.getActiveBranch(camp.id)?.id;
        const floor = toFiniteNumber(args.floor);
        if (floor === undefined || floor < 1) {
          throw new Error('请指定有效的楼层号 floor (>= 1)');
        }

        if (subAction === 'attach') {
          const imagePath = typeof args.imagePath === 'string' ? args.imagePath.trim() : '';
          if (!imagePath) throw new Error('action="attach" 必须提供 imagePath');
          const providerRaw = typeof args.provider === 'string' ? args.provider : 'host-native';
          const provider: CgProviderKind | 'manual' =
            providerRaw === 'openai-compat' ||
            providerRaw === 'gemini-api' ||
            providerRaw === 'manual'
              ? providerRaw
              : 'host-native';
          const attached = attachCgToFloor(store, {
            campaignId: camp.id,
            branchId,
            floor: Math.floor(floor),
            imagePath,
            caption: typeof args.caption === 'string' ? args.caption : undefined,
            prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
            aspectRatio: typeof args.aspectRatio === 'string' ? args.aspectRatio : undefined,
            provider,
            replaceAssetId: typeof args.replaceAssetId === 'string' ? args.replaceAssetId : undefined,
          });
          bumpStateMutationNonce();
          return {
            content: [
              {
                type: 'text',
                text: `✅ 已将场景 CG 挂载到《${camp.name}》第 #${Math.floor(floor)} 楼（文件：${attached.asset.file}，右侧阅读器将自动刷新显示）。`,
              },
            ],
            structuredContent: {
              campaignId: camp.id,
              branchId: attached.asset.branchId,
              floor: Math.floor(floor),
              asset: attached.asset,
            },
          };
        }

        if (subAction === 'generate') {
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
          if (!prompt) throw new Error('action="generate" 必须提供 prompt');
          const policy = resolveCampaignCgPolicy(store.getConfig(), camp);
          const requestedProv = typeof args.provider === 'string' ? args.provider : '';
          const extProvider: 'openai-compat' | 'gemini-api' =
            requestedProv === 'gemini-api'
              ? 'gemini-api'
              : requestedProv === 'openai-compat'
                ? 'openai-compat'
                : policy.provider === 'gemini-api'
                  ? 'gemini-api'
                  : 'openai-compat';
          const refs = resolveReferenceImagePaths(store, camp, {
            useCardAvatarRef: args.useCardAvatarRef === true,
            usePinnedRef: args.usePinnedRef === true,
          });
          const generated = await generateWithExternalCgProvider(store, {
            provider: extProvider,
            prompt,
            aspectRatio: typeof args.aspectRatio === 'string' ? args.aspectRatio : '16:9',
            referenceImages: refs,
          });
          const attached = attachCgToFloor(store, {
            campaignId: camp.id,
            branchId,
            floor: Math.floor(floor),
            imageBuffer: generated.buffer,
            caption: typeof args.caption === 'string' ? args.caption : undefined,
            prompt: generated.revisedPrompt || prompt,
            aspectRatio: typeof args.aspectRatio === 'string' ? args.aspectRatio : '16:9',
            provider: extProvider,
            replaceAssetId: typeof args.replaceAssetId === 'string' ? args.replaceAssetId : undefined,
          });
          bumpStateMutationNonce();
          return {
            content: [
              {
                type: 'text',
                text: `✅ 已通过 ${extProvider} 生成场景 CG 并挂载到《${camp.name}》第 #${Math.floor(floor)} 楼（${attached.asset.file}）。`,
              },
            ],
            structuredContent: {
              campaignId: camp.id,
              branchId: attached.asset.branchId,
              floor: Math.floor(floor),
              asset: attached.asset,
            },
          };
        }

        throw new Error(`不支持的 rp_cg_studio action: ${subAction}`);
      }

      case 'rp_inspect_campaign_index': {
        const requestedId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
        const targetId = requestedId || getActiveCampaignOrThrow().id;
        const radar = buildCampaignRadarIndex(store, targetId);
        return {
          content: [{ type: 'text', text: radar.formattedMarkdown }],
          structuredContent: { ...radar },
        };
      }

      case 'rp_read_reference': {
        const refsDir = path.join(store.dataDir, 'references');
        const relPath = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        const action =
          args.action === 'list' || args.action === 'read'
            ? args.action
            : relPath
              ? 'read'
              : 'list';

        if (action === 'list') {
          const files = listReferenceFiles(refsDir);
          const text =
            files.length === 0
              ? 'data/references/ 目录下暂无可读参考文件（支持 .txt / .md / .json）。'
              : [
                  `# Reference Files (${files.length})`,
                  '',
                  ...files.map((f) => `- \`${f.relPath}\` (${f.sizeBytes} bytes)`),
                ].join('\n');
          return {
            content: [{ type: 'text', text }],
            structuredContent: { action: 'list', files },
          };
        }

        if (!relPath) {
          throw new Error('读取参考文件时 relPath 不能为空（列出目录请传 action: "list"）');
        }
        const rawMode = typeof args.mode === 'string' ? args.mode : undefined;
        const mode: ReferenceReadMode | undefined =
          rawMode === 'outline' ||
          rawMode === 'chapter' ||
          rawMode === 'excerpt' ||
          rawMode === 'search'
            ? rawMode
            : undefined;
        const chapterIndex = toFiniteNumber(args.chapterIndex);
        const startChar = toFiniteNumber(args.startChar);
        const maxChars = toFiniteNumber(args.maxChars);
        const query = typeof args.query === 'string' ? args.query : undefined;

        const result = readReferenceFile(refsDir, relPath, {
          ...(mode ? { mode } : {}),
          ...(chapterIndex !== undefined ? { chapterIndex: Math.floor(chapterIndex) } : {}),
          ...(startChar !== undefined ? { startChar: Math.floor(startChar) } : {}),
          ...(maxChars !== undefined ? { maxChars: Math.floor(maxChars) } : {}),
          ...(query !== undefined ? { query } : {}),
        });

        return {
          content: [{ type: 'text', text: result.previewText }],
          structuredContent: { ...result },
        };
      }

      case 'rp_validate_data': {
        const issues = validateDataDirectory(store.dataDir);
        rt.cachedDataWarnings = { at: Date.now(), value: issues };
        const errorCount = issues.filter((i) => i.severity === 'error').length;
        const warnCount = issues.filter((i) => i.severity === 'warn').length;
        const text =
          issues.length === 0
            ? '✅ 数据完整性校验通过：data/ 目录下所有 JSON / JSONL 文件均未发现结构问题。'
            : [
                `⚠️ 数据完整性校验发现 ${issues.length} 项问题（${errorCount} error, ${warnCount} warn）：`,
                '',
                ...issues.map((i) => `- [${i.severity.toUpperCase()}] \`${i.file}\`: ${i.message}`),
              ].join('\n');
        return {
          content: [{ type: 'text', text }],
          structuredContent: { issues },
        };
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
  } finally {
    release?.();
  }
}

async function main() {
  if (readerThread) {
    readSession(store, readerThread); // validate the explicit thread before opening a port
    const { startReader } = await import('./codex-reader.js');
    const reader = await startReader(store, readerThread, readReaderHtmlCached(), (action,payload) =>
      handleTool({method:'tools/call',params:{name:'rp_app_dispatch',arguments:{action,payload}}}));
    const shutdown = () => { reader.server.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.stdout.write(reader.url + '\n');
    return;
  }
  server.setRequestHandler(CallToolRequestSchema,handleTool);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[agy-tavern] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
