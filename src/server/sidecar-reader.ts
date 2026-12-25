import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TavernStore } from '../shared/storage.js';
import {
  createAppEngineRuntime,
  type AppEngineRuntime,
} from '../core/state-builder.js';
import {
  handleUiDispatch,
  type UiDispatchResult,
} from '../core/ui-dispatcher.js';
import type { UiSessionContext } from '../core/session-context.js';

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

  const handleStateGet = async (data: Record<string, unknown>): Promise<UiDispatchResult> => {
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
      return await handleUiDispatch(rt, {
        action,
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

  return { handleStateGet, handleDispatchPost };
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

  const handlers = createSidecarApiHandlers(rt, {
    defaultConversationId: () => app.config.conversationId,
    getConversationMetadata: (convId) => app.getConversationMetadata(convId),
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
