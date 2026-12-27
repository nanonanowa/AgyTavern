import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { z } from 'zod';
import { AGY_TAVERN_VERSION } from './types.js';

export function resolveCodexControlSocketPath(): string {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return process.env.AGY_TAVERN_CODEX_SOCKET || path.join(home, 'app-server-control/app-server-control.sock');
}

export function extractCodexThreadId(conversationId?: string): string | null {
  const raw = String(conversationId || '').trim();
  if (!raw) return null;
  if (raw.startsWith('codex:')) {
    const tid = raw.slice('codex:'.length).trim();
    return tid || null;
  }
  return null;
}

const turnPage = z.object({
  data: z.array(z.object({id: z.string()})),
  nextCursor: z.string().nullish(),
});

// This transport stays on the host. No general App Server RPC is exposed to the Reader.
export class CodexApp {
  private sequence = 0;
  private pending = new Map<number, {resolve: (v: unknown) => void; reject: (e: Error) => void}>();
  private constructor(private socket: WebSocket, notify: (method: string, params: unknown) => void) {
    socket.on('message', data => {
      const msg = JSON.parse(data.toString());
      if (msg.method) {
        if (msg.id == null) notify(msg.method, msg.params);
        return;
      }
      const waiting = this.pending.get(msg.id);
      if (!waiting) return;
      if (msg.error) waiting.reject(new Error(msg.error.message));
      else waiting.resolve(msg.result);
    });
    const gone = () => {
      for (const request of this.pending.values()) request.reject(new Error('Codex 连接已关闭。'));
    };
    socket.on('error', gone);
    socket.on('close', gone);
  }
  static async connect(notify: (method: string, params: unknown) => void = () => {}) {
    const file = resolveCodexControlSocketPath();
    if (!path.isAbsolute(file)) throw new Error('Codex 本地套接字需要绝对路径。');
    const socket = new WebSocket('ws+unix://' + file + ':/', { handshakeTimeout: 3000 });
    const app = new CodexApp(socket, notify);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      await app.request('initialize', { clientInfo: {name: 'agy_tavern_reader', version: AGY_TAVERN_VERSION} });
      socket.send(JSON.stringify({method:'initialized'}));
      return app;
    } catch (err) {
      app.close();
      throw err;
    }
  }
  get connected() {return this.socket.readyState === WebSocket.OPEN;}
  close() {this.socket.close();}
  private request(method: string, params: object) {
    if (!this.connected) throw new Error('Codex 未连接。');
    const id = ++this.sequence;
    const timer = setTimeout(() => this.pending.get(id)?.reject(new Error('Codex 请求超时，请先确认会话状态。')), 5000);
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.socket.send(JSON.stringify({method, id, params}));
    }).finally(() => {clearTimeout(timer); this.pending.delete(id);});
  }
  async history(threadId: string) {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = turnPage.parse(await this.request('thread/turns/list', { threadId, cursor, limit: 200, itemsView: 'summary' }));
      for (const t of page.data) ids.add(t.id);
      cursor = page.nextCursor || undefined;
    } while (cursor);
    return ids;
  }
  async status(threadId: string) {
    const result = await this.request('thread/read', {threadId, includeTurns:false});
    const {thread} = z.object({thread: z.object({id:z.literal(threadId),status:z.object({type:z.string()})})}).parse(result);
    return thread.status.type;
  }
  async threadMeta(threadId: string) {
    const result = await this.request('thread/read', { threadId, includeTurns: false });
    const { thread } = z
      .object({
        thread: z.object({
          id: z.literal(threadId),
          path: z.string().nullish(),
          forkedFromId: z.string().nullish(),
          status: z.object({ type: z.string() }).optional(),
        }),
      })
      .parse(result);
    return {
      path: thread.path || undefined,
      forkedFromId: thread.forkedFromId || undefined,
      status: thread.status?.type,
    };
  }
  async attach(threadId: string) {
    if (await this.status(threadId) === 'notLoaded') throw new Error('请先在 Codex 打开对应线程。');
    await this.request('thread/resume', {threadId, excludeTurns:true});
  }
  async send(threadId: string, text: string) {
    if (await this.status(threadId) !== 'idle') throw new Error('会话未就绪或正在生成，请稍后再发送。');
    await this.request('turn/start', {threadId, input:[{type:'text',text}]});
  }
  async setName(threadId: string, name: string) {
    const clean = String(name || '').trim();
    if (!clean) return;
    await this.request('thread/name/set', { threadId, name: clean });
  }
}

/**
 * Best-effort sync of a Codex thread's sidebar title via App Server `thread/name/set`.
 * Never throws; returns false immediately when running headless / without a live socket.
 */
export async function trySetCodexThreadTitle(
  threadOrConversationId: string | undefined,
  title: string,
  opts?: { app?: CodexApp },
): Promise<boolean> {
  const rawId = String(threadOrConversationId || '').trim();
  const threadId = rawId.startsWith('codex:') ? rawId.slice('codex:'.length).trim() : rawId;
  const cleanTitle = String(title || '').trim();
  if (!threadId || !cleanTitle) return false;

  const inVitest = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  if (!opts?.app && inVitest && !process.env.AGY_TAVERN_CODEX_SOCKET) {
    return false;
  }

  let client = opts?.app;
  let ownsClient = false;
  try {
    if (!client) {
      const sock = resolveCodexControlSocketPath();
      if (!path.isAbsolute(sock) || !fs.existsSync(sock)) {
        return false;
      }
      client = await CodexApp.connect();
      ownsClient = true;
    }
    await client.setName(threadId, cleanTitle);
    return true;
  } catch {
    return false;
  } finally {
    if (ownsClient) client?.close();
  }
}
