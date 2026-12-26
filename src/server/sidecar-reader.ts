import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { TavernStore } from '../shared/storage.js';
import {
  buildArtStudioTaskPrompt,
  claimQueuedHostCgJobs,
  markCgJobStatus,
  readCgMediaFile,
  resolveCampaignCgPolicy,
  resolveReferenceImagePaths,
} from '../shared/cg-engine.js';
import { drainPendingConversationTitleUpdates } from '../shared/conversation-title.js';
import {
  bumpStateMutationNonce,
  createAppEngineRuntime,
  type AppEngineRuntime,
} from '../core/state-builder.js';
import {
  handleUiDispatch,
  type UiDispatchResult,
  type UiDispatchSidecarOps,
} from '../core/ui-dispatcher.js';
import type { UiSessionContext } from '../core/session-context.js';
import type { CampaignMeta } from '../shared/types.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_TAG = '<script src="/preload.js"></script>';

export function injectSidecarPreloadTag(html: string): string {
  if (html.includes('/preload.js')) return html;
  const headOpen = html.match(/<head\b[^>]*>/i);
  if (headOpen && headOpen.index !== undefined) {
    const insertAt = headOpen.index + headOpen[0].length;
    return `${html.slice(0, insertAt)}\n    ${PRELOAD_TAG}${html.slice(insertAt)}`;
  }
  return `${PRELOAD_TAG}\n${html}`;
}

export function resolveSidecarReaderHtmlPath(storeRootDir: string, baseDir = __dirname): string {
  const candidates = [
    process.env.AGY_TAVERN_APP_HTML,
    path.resolve(baseDir, '../../dist/ui/index.html'),
    path.resolve(baseDir, '../ui/index.html'),
    path.resolve(storeRootDir, 'dist/ui/index.html'),
  ].filter((p): p is string => Boolean(p));

  for (const fp of candidates) {
    if (fs.existsSync(fp)) return fp;
  }
  return path.resolve(baseDir, '../../dist/ui/index.html');
}

export interface SidecarHandlerDeps {
  getConversationMetadata?: (conversationId: string) => Record<string, unknown> | null;
  defaultConversationId?: () => string | undefined;
  dispatchArtStudioMessage?: UiDispatchSidecarOps['dispatchArtStudioMessage'];
}

function extractProjectIdFromMetadata(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const root = meta as Record<string, unknown>;
  const resp = (root.response as Record<string, unknown> | undefined) || root;
  const convMeta =
    (resp.conversationMetadata as Record<string, unknown> | undefined) ||
    (resp.conversation_metadata as Record<string, unknown> | undefined) ||
    resp;
  const inner = (convMeta.metadata as Record<string, unknown> | undefined) || convMeta;
  const pid =
    (typeof inner.projectId === 'string' && inner.projectId.trim()) ||
    (typeof inner.project_id === 'string' && inner.project_id.trim()) ||
    '';
  return pid || undefined;
}

export function extractNewConversationId(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const root = raw as Record<string, unknown>;
  const resp = (root.response as Record<string, unknown> | undefined) || root;
  const nc =
    (resp.newConversation as Record<string, unknown> | undefined) ||
    (resp.new_conversation as Record<string, unknown> | undefined) ||
    resp;
  const id =
    (typeof nc.conversationId === 'string' && nc.conversationId.trim()) ||
    (typeof nc.conversation_id === 'string' && nc.conversation_id.trim()) ||
    (typeof root.conversationId === 'string' && root.conversationId.trim()) ||
    '';
  return id;
}

function extractParentConversationId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const root = meta as Record<string, unknown>;
  const resp = (root.response as Record<string, unknown> | undefined) || root;
  const convMeta =
    (resp.conversationMetadata as Record<string, unknown> | undefined) ||
    (resp.conversation_metadata as Record<string, unknown> | undefined) ||
    resp;
  const inner = (convMeta.metadata as Record<string, unknown> | undefined) || convMeta;
  const parent =
    (typeof inner.parentConversationId === 'string' && inner.parentConversationId.trim()) ||
    (typeof inner.parent_conversation_id === 'string' && inner.parent_conversation_id.trim()) ||
    '';
  return parent || undefined;
}

export function createSidecarApiHandlers(
  rt: AppEngineRuntime,
  deps: SidecarHandlerDeps = {},
) {
  const parentConvCache = new Map<string, string>();

  const resolveParentConvId = (convId: string): string | undefined => {
    if (!convId) return undefined;
    if (parentConvCache.has(convId)) {
      return parentConvCache.get(convId) || undefined;
    }
    if (!deps.getConversationMetadata) return undefined;
    try {
      const meta = deps.getConversationMetadata(convId);
      const parent = extractParentConversationId(meta) || '';
      if (parentConvCache.size >= 256) {
        const oldest = parentConvCache.keys().next().value;
        if (oldest !== undefined) parentConvCache.delete(oldest);
      }
      parentConvCache.set(convId, parent);
      return parent || undefined;
    } catch {
      return undefined;
    }
  };

  const buildSessionCtx = (rawConvId: unknown): UiSessionContext => {
    const convId =
      (typeof rawConvId === 'string' ? rawConvId.trim() : '') ||
      (deps.defaultConversationId?.() || '').trim();
    if (!convId) {
      return { host: 'agy-sidecar', conversationId: '' };
    }
    // Skip expensive `agentapi get-conversation-metadata` lookup when this
    // conversationId is already directly bound to a branch in the store.
    const alreadyBound = rt.store
      .listCampaigns()
      .some((c) => Boolean(rt.store.findBranchByConversation(c.id, convId)));
    const parentConversationId = alreadyBound ? undefined : resolveParentConvId(convId);
    return {
      host: 'agy-sidecar',
      conversationId: convId,
      ...(parentConversationId ? { parentConversationId } : {}),
    };
  };

  const drainQueuedAutoCg = async (): Promise<void> => {
    if (!deps.dispatchArtStudioMessage) return;
    const jobs = claimQueuedHostCgJobs(rt.store);
    if (jobs.length === 0) return;
    for (const job of jobs) {
      const camp = rt.store.getCampaign(job.campaignId);
      if (!camp) continue;
      const policy = resolveCampaignCgPolicy(rt.store.getConfig(), camp);
      const branch = rt.store.getBranch(camp.id, job.branchId);
      const refs = resolveReferenceImagePaths(rt.store, camp, {
        useCardAvatarRef: Boolean(job.asset.useCardAvatarRef),
        usePinnedRef: Boolean(job.asset.usePinnedRef),
      });
      const prompt = buildArtStudioTaskPrompt({
        campaign: camp,
        branchId: job.branchId,
        floor: job.floor,
        brief: job.asset.prompt,
        sourceSnippet: job.asset.sourceSnippet,
        caption: job.asset.caption,
        aspectRatio: job.asset.aspectRatio,
        styleNote: policy.styleNote || undefined,
        visualNotes: rt.store.getCampaignVisualNotes(camp.id) || undefined,
        referenceImages: refs,
        hostKind: 'agy',
        isFirstMessage: !camp.artConversationId,
      });
      try {
        const dispatched = await deps.dispatchArtStudioMessage({
          campaign: camp,
          storyConversationId: branch?.conversationId,
          prompt,
          model: policy.artModel,
        });
        if (dispatched.conversationId && dispatched.conversationId !== camp.artConversationId) {
          rt.store.saveCampaign({ ...camp, artConversationId: dispatched.conversationId });
        }
        bumpStateMutationNonce(rt);
      } catch (err) {
        markCgJobStatus(rt.store, {
          campaignId: camp.id,
          branchId: job.branchId,
          floor: job.floor,
          assetId: job.asset.id,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
        bumpStateMutationNonce(rt);
      }
    }
  };

  const handleStateGet = async (data: Record<string, unknown>): Promise<UiDispatchResult> => {
    void drainQueuedAutoCg();
    void drainPendingConversationTitleUpdates(rt.store).catch(() => {});
    const sessionCtx = buildSessionCtx(data.conversationId);
    const payload: Record<string, unknown> = {
      ...(typeof data.campaignId === 'string' && data.campaignId.trim()
        ? { campaignId: data.campaignId.trim() }
        : {}),
      ...(typeof data.branchId === 'string' && data.branchId.trim()
        ? { branchId: data.branchId.trim() }
        : {}),
      ...(data.standby === '1' || data.standby === 'true' || data.standby === true
        ? { standby: true }
        : {}),
      ...(typeof data.sinceVersion === 'string' && data.sinceVersion.trim()
        ? { sinceVersion: data.sinceVersion.trim() }
        : {}),
      ...(data.forceRefresh === '1' || data.forceRefresh === 'true' || data.forceRefresh === true
        ? { forceRefresh: true }
        : {}),
      omitCardListAvatars:
        data.omitCardListAvatars === '0' ||
        data.omitCardListAvatars === 'false' ||
        data.omitCardListAvatars === false
          ? false
          : true,
    };
    try {
      return await handleUiDispatch(rt, {
        action: 'get_state',
        payload,
        sessionCtx,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${msg}` }],
      };
    }
  };

  const handleDispatchPost = async (data: Record<string, unknown>): Promise<UiDispatchResult> => {
    const sessionCtx = buildSessionCtx(data.conversationId);
    const action = typeof data.action === 'string' ? data.action.trim() : '';
    const payload =
      data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)
        ? (data.payload as Record<string, unknown>)
        : {};
    try {
      const res = await handleUiDispatch(rt, {
        action,
        payload,
        sessionCtx,
        sidecarOps: deps.dispatchArtStudioMessage
          ? { dispatchArtStudioMessage: deps.dispatchArtStudioMessage }
          : undefined,
      });
      void drainPendingConversationTitleUpdates(rt.store).catch(() => {});
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${msg}` }],
      };
    }
  };

  const handleMediaGet = (
    data: Record<string, unknown>,
  ): { buffer: Buffer; mimeType: string } | null => {
    const campaignId = typeof data.campaignId === 'string' ? data.campaignId.trim() : '';
    const file = typeof data.file === 'string' ? data.file.trim() : '';
    if (!campaignId || !file) return null;
    const found = readCgMediaFile(rt.store, campaignId, file);
    if (!found) return null;
    return { buffer: found.buffer, mimeType: found.mimeType };
  };

  return { handleStateGet, handleDispatchPost, handleMediaGet, drainQueuedAutoCg };
}

export async function startSidecarReader(): Promise<void> {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const store = new TavernStore();
  const rt = createAppEngineRuntime(store);
  const app = new SidecarApp();

  let cachedHtml: { fp: string; mtimeMs: number; html: string } | null = null;
  const readPageHtml = (): string => {
    const htmlPath = resolveSidecarReaderHtmlPath(store.rootDir, __dirname);
    if (!fs.existsSync(htmlPath)) {
      return injectSidecarPreloadTag(
        '<!doctype html><html><head><meta charset="utf-8"><title>AgyTavern</title></head><body><h3>AgyTavern UI not built yet. Run npm run build.</h3></body></html>',
      );
    }
    const stat = fs.statSync(htmlPath);
    if (cachedHtml && cachedHtml.fp === htmlPath && cachedHtml.mtimeMs === stat.mtimeMs) {
      return cachedHtml.html;
    }
    const raw = fs.readFileSync(htmlPath, 'utf8');
    const html = injectSidecarPreloadTag(raw);
    cachedHtml = { fp: htmlPath, mtimeMs: stat.mtimeMs, html };
    return html;
  };

  const runAgentApiAsync = async (
    apiArgs: string[],
    projectId?: string,
  ): Promise<Record<string, unknown>> => {
    const env = { ...process.env };
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const execArgs = exe ? ['agentapi', ...apiArgs] : apiArgs;
    const { stdout } = await execFileAsync(file, execArgs, {
      encoding: 'utf8',
      env,
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = String(stdout || '').trim();
    return trimmed ? (JSON.parse(trimmed) as Record<string, unknown>) : {};
  };

  const dispatchArtStudioMessage: NonNullable<UiDispatchSidecarOps['dispatchArtStudioMessage']> =
    async ({ campaign, storyConversationId, prompt, model }: {
      campaign: CampaignMeta;
      storyConversationId?: string;
      prompt: string;
      model?: string;
    }) => {
      let projectId = app.config.projectId;
      if (storyConversationId) {
        try {
          const meta = app.getConversationMetadata(storyConversationId);
          const resolvedPid = extractProjectIdFromMetadata(meta);
          if (resolvedPid) projectId = resolvedPid;
        } catch {
          // keep default sidecar projectId
        }
      }
      const effModel = (model || 'flash').trim() || 'flash';
      const existingArtId = (campaign.artConversationId || '').trim();

      if (existingArtId) {
        try {
          await runAgentApiAsync(
            ['send-message', '--as-user', `--model=${effModel}`, existingArtId, prompt],
            projectId,
          );
          return { conversationId: existingArtId, created: false };
        } catch {
          // Fallback to regular sidecar send-message (older LS builds or if --as-user isn't accepted)
          try {
            await runAgentApiAsync(
              ['send-message', `--title=🎨 美术室 · ${campaign.name}`, existingArtId, prompt],
              projectId,
            );
            return { conversationId: existingArtId, created: false };
          } catch {
            // Existing Art Studio conversation was likely deleted by user -> recreate below
          }
        }
      }

      const raw = await runAgentApiAsync(
        [
          'new-conversation',
          `--model=${effModel}`,
          `--title=🎨 美术室 · ${campaign.name}`,
          prompt,
        ],
        projectId,
      );
      const newConvId = extractNewConversationId(raw);
      if (!newConvId) {
        throw new Error('Antigravity 未返回新美术室 conversationId');
      }
      return { conversationId: newConvId, created: true };
    };

  const handlers = createSidecarApiHandlers(rt, {
    defaultConversationId: () => app.config.conversationId,
    getConversationMetadata: (convId) => app.getConversationMetadata(convId),
    dispatchArtStudioMessage,
  });

  app.page(
    '/',
    () =>
      new Response(readPageHtml(), {
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
      }),
  );

  app.api('/api/state', (data) => handlers.handleStateGet(data), 'GET');
  app.api('/api/dispatch', (data) => handlers.handleDispatchPost(data), 'POST');
  app.api(
    '/api/media',
    (data) => {
      const media = handlers.handleMediaGet(data);
      if (!media) {
        return new Response('Not found', { status: 404, contentType: 'text/plain' });
      }
      return new Response(media.buffer, {
        status: 200,
        contentType: media.mimeType,
        headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
      });
    },
    'GET',
  );

  void drainPendingConversationTitleUpdates(rt.store).catch(() => {});
  const autoCgTimer = setInterval(() => {
    void handlers.drainQueuedAutoCg().catch(() => {});
    void drainPendingConversationTitleUpdates(rt.store).catch(() => {});
  }, 3000);
  autoCgTimer.unref();

  await app.run();
}

const isMainEntry = (() => {
  try {
    if (!process.argv[1]) return false;
    const resolvedHref = pathToFileURL(path.resolve(process.argv[1])).href;
    if (resolvedHref === import.meta.url) return true;
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMainEntry) {
  startSidecarReader().catch((err) => {
    process.stderr.write(
      `[agy-tavern-sidecar] fatal: ${err instanceof Error ? err.stack : String(err)}\n`,
    );
    process.exit(1);
  });
}
