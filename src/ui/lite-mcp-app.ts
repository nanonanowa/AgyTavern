/**
 * Lightweight zero-dependency MCP Apps client (SEP-1865 / protocolVersion 2026-01-26).
 *
 * Wire-compatible with `@modelcontextprotocol/ext-apps` (`App` + `PostMessageTransport`)
 * without bundling 242 KB of `zod` into every `turn-bar.html` and `reader.html` iframe.
 */

export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';

export interface LiteAppInfo {
  name: string;
  version: string;
}

export interface LiteAppOptions {
  autoResize?: boolean;
  requestTimeoutMs?: number;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: number;
}

export class LiteMcpApp {
  private readonly appInfo: LiteAppInfo;
  private readonly capabilities: Record<string, unknown>;
  private readonly autoResize: boolean;
  private readonly requestTimeoutMs: number;
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRpc>();
  private hostCapabilities?: Record<string, unknown>;
  private hostInfo?: Record<string, unknown>;
  private hostContext?: Record<string, unknown>;
  private listenerAttached = false;
  private stopResize?: () => void;

  ontoolresult?: (params: unknown) => void;
  ontoolinput?: (params: unknown) => void;
  onhostcontextchanged?: (ctx: Record<string, unknown>) => void;
  onteardown?: () => Promise<Record<string, unknown>> | Record<string, unknown>;

  constructor(
    appInfo: LiteAppInfo,
    capabilities: Record<string, unknown> = {},
    options: LiteAppOptions = {},
  ) {
    this.appInfo = appInfo;
    this.capabilities = capabilities;
    this.autoResize = options.autoResize !== false;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  }

  private readonly handleMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;

    // Response to an outgoing request
    if ('id' in data && !('method' in data)) {
      const resp = data as unknown as JsonRpcResponse;
      const entry = this.pending.get(resp.id);
      if (!entry) return;
      this.pending.delete(resp.id);
      window.clearTimeout(entry.timer);
      if (resp.error) {
        const code = resp.error.code ?? -32000;
        const msg = resp.error.message || 'Unknown MCP error';
        entry.reject(new Error(`MCP error ${code}: ${msg}`));
      } else {
        entry.resolve(resp.result);
      }
      return;
    }

    const method = typeof data.method === 'string' ? data.method : '';
    if (!method) return;
    const params = (data.params && typeof data.params === 'object'
      ? data.params
      : {}) as Record<string, unknown>;

    // Host -> View request (has both `id` and `method`)
    if ('id' in data) {
      const id = data.id as number | string;
      if (method === 'ping') {
        this.post({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'ui/resource-teardown') {
        Promise.resolve(this.onteardown ? this.onteardown() : {})
          .then((res) => {
            this.post({ jsonrpc: '2.0', id, result: res || {} });
          })
          .catch(() => {
            this.post({ jsonrpc: '2.0', id, result: {} });
          });
        return;
      }
      this.post({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      return;
    }

    // Host -> View notification
    if (method === 'ui/notifications/tool-result') {
      this.ontoolresult?.(params);
    } else if (method === 'ui/notifications/tool-input') {
      this.ontoolinput?.(params);
    } else if (method === 'ui/notifications/host-context-changed') {
      const prevStyles =
        (this.hostContext?.styles as Record<string, unknown> | undefined) || undefined;
      const nextStyles = (params.styles as Record<string, unknown> | undefined) || undefined;
      this.hostContext = {
        ...(this.hostContext || {}),
        ...params,
        ...(prevStyles || nextStyles
          ? {
              styles: {
                ...(prevStyles || {}),
                ...(nextStyles || {}),
                variables: {
                  ...((prevStyles?.variables as Record<string, unknown> | undefined) || {}),
                  ...((nextStyles?.variables as Record<string, unknown> | undefined) || {}),
                },
              },
            }
          : {}),
      };
      this.onhostcontextchanged?.(params);
    }
  };

  private post(message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
    window.parent.postMessage(message, '*');
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    this.post({
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {}),
    });
  }

  private request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout (${method})`));
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.post({
        jsonrpc: '2.0',
        id,
        method,
        ...(params ? { params } : {}),
      });
    });
  }

  getHostContext(): Record<string, unknown> | undefined {
    return this.hostContext;
  }

  getHostCapabilities(): Record<string, unknown> | undefined {
    return this.hostCapabilities;
  }

  getHostInfo(): Record<string, unknown> | undefined {
    return this.hostInfo;
  }

  setupSizeChangedNotifications(): () => void {
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const report = () => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        const docEl = document.documentElement;
        const prevH = docEl.style.height;
        docEl.style.height = 'max-content';
        const h = Math.ceil(docEl.getBoundingClientRect().height);
        docEl.style.height = prevH;
        const w = Math.ceil(window.innerWidth);
        if (w !== lastW || h !== lastH) {
          lastW = w;
          lastH = h;
          this.sendNotification('ui/notifications/size-changed', { width: w, height: h });
        }
      });
    };
    report();
    if (typeof ResizeObserver === 'undefined') {
      return () => {};
    }
    const ro = new ResizeObserver(report);
    ro.observe(document.documentElement);
    if (document.body) ro.observe(document.body);
    return () => ro.disconnect();
  }

  async connect(): Promise<void> {
    if (!this.listenerAttached) {
      window.addEventListener('message', this.handleMessage);
      this.listenerAttached = true;
    }
    const res = await this.request<{
      hostCapabilities?: Record<string, unknown>;
      hostInfo?: Record<string, unknown>;
      hostContext?: Record<string, unknown>;
    }>('ui/initialize', {
      appCapabilities: this.capabilities,
      appInfo: this.appInfo,
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
    });
    if (!res || typeof res !== 'object') {
      throw new Error('Host returned invalid ui/initialize result');
    }
    this.hostCapabilities = res.hostCapabilities;
    this.hostInfo = res.hostInfo;
    this.hostContext = res.hostContext;
    this.sendNotification('ui/notifications/initialized', {});
    if (this.autoResize) {
      this.stopResize?.();
      this.stopResize = this.setupSizeChangedNotifications();
    }
  }

  callServerTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.request('tools/call', params as Record<string, unknown>);
  }

  sendMessage(params: {
    codexTarget?: {campaignId:string; branchId:string; head:string};
    role: 'user';
    content: Array<{ type: 'text'; text: string }>;
  }): Promise<unknown> {
    return this.request('ui/message', params as Record<string, unknown>);
  }

  openLink(params: { url: string }): Promise<unknown> {
    return this.request('ui/open-link', params as Record<string, unknown>);
  }

  close(): void {
    this.stopResize?.();
    this.stopResize = undefined;
    if (this.listenerAttached) {
      window.removeEventListener('message', this.handleMessage);
      this.listenerAttached = false;
    }
    for (const [, p] of this.pending) {
      window.clearTimeout(p.timer);
      p.reject(new Error('App closed'));
    }
    this.pending.clear();
  }
}
