import { LiteMcpApp } from './lite-mcp-app';
import { syncDocumentColorScheme, syncHostThemeContext } from './html-panel';
import { UI_CLIENT_VERSION, type McpToolResult } from './ui-types';

export interface SidecarWindowBridge {
  conversationId?: string | null;
  fetch?: (url: string, options?: RequestInit) => Promise<Response>;
  ui?: {
    toggleConversation?: (conversationId: string, options?: Record<string, unknown>) => void;
    toggleAuxPane?: (request: { tabType: 'fileView' | 'browserView'; uri: string }) => void;
    setTabTitle?: (title: string | null) => void;
    openExternal?: (url: string) => void;
  };
}

declare global {
  interface Window {
    sidecar?: SidecarWindowBridge;
    __ANTIGRAVITY_SIDECAR_SEARCH__?: string;
    openai?: {
      sendFollowUpMessage?: (opts: { prompt: string }) => Promise<unknown>;
    };
  }
}

export interface CodexSendTarget {
  campaignId: string;
  branchId: string;
  head: string;
}

export interface HostTransportCapabilities {
  mode: 'agy-sidecar' | 'mcp-app';
  canSendMessage: boolean;
  hasNativeMessageCap: boolean;
  wantsCodexTarget: boolean;
  canSwitchConversation: boolean;
  canOpenFile: boolean;
  canSetTabTitle: boolean;
}

export interface HostTransport {
  readonly mode: 'agy-sidecar' | 'mcp-app';
  connect(): Promise<HostTransportCapabilities>;
  getConversationId(): string;
  dispatch(
    action: string,
    payload?: Record<string, unknown>,
    opts?: { backgroundPoll?: boolean },
  ): Promise<McpToolResult>;
  sendMessage(text: string, opts?: { codexTarget?: CodexSendTarget }): Promise<void>;
  openConversation(conversationId: string): boolean;
  openFile(fileUri: string): boolean;
  setTabTitle(title: string | null): void;
  onToolResult(cb: (res: McpToolResult) => void): () => void;
  dispose(): void;
}

function readSidecarConversationId(): string {
  const fromBridge = window.sidecar?.conversationId;
  if (typeof fromBridge === 'string' && fromBridge.trim()) {
    return fromBridge.trim();
  }
  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    window.location.search ||
    '';
  const params = new URLSearchParams(
    rawSearch && !rawSearch.startsWith('?') ? `?${rawSearch}` : rawSearch,
  );
  return (params.get('conversationId') || '').trim();
}

function detectSidecarThemeMode(doc: Document): 'light' | 'dark' {
  const probe = doc.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #18181b)';
  doc.documentElement.appendChild(probe);
  const computed = window.getComputedStyle(probe).color;
  probe.remove();
  const nums = (computed.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return 'dark';
  const scale = computed.startsWith('color(') ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum < 0.5 ? 'dark' : 'light';
}

let lastSidecarThemeSignature = '';

function clearPreloadBodyOverrides(doc: Document): void {
  if (!doc.body) return;
  doc.body.style.removeProperty('background');
  doc.body.style.removeProperty('color');
  doc.body.style.removeProperty('font-family');
}

/**
 * Bridge Antigravity Sidecar `/preload.js` host tokens (`--background`, `--foreground`,
 * `--primary`, `--secondary`, `--muted`, `--muted-foreground`, `--border`, `--destructive`,
 * `--font-family`) onto the MCP App semantic tokens consumed by `styles.css`.
 */
export function syncSidecarHostTheme(doc: Document): void {
  clearPreloadBodyOverrides(doc);
  const root = doc.documentElement;
  const inlineGet = (name: string) => root.style.getPropertyValue(name).trim();
  const cs =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(root)
      : null;
  // Never read `--accent` via getComputedStyle: AgyTavern's own styles.css defines
  // `:root { --accent: ... }` as the bright highlight color, which collides with
  // shadcn's muted surface `--accent` when the host theme omits `--accent`.
  const get = (name: string) =>
    inlineGet(name) || (name === '--accent' ? '' : cs?.getPropertyValue(name).trim() || '');

  const bg = get('--background');
  const fg = get('--foreground');
  if (!bg && !fg) return;

  const card = get('--card');
  const popover = get('--popover');
  const muted = get('--muted');
  const secondary = get('--secondary');
  const accent = get('--accent');
  const mutedFg = get('--muted-foreground');
  const secondaryFg = get('--secondary-foreground');
  const border = get('--border');
  const input = get('--input');
  const primary = get('--primary');
  const primaryFg = get('--primary-foreground');
  const ring = get('--ring');
  const destructive = get('--destructive');
  const fontFamily = get('--font-family');

  const sig = [
    bg,
    fg,
    card,
    popover,
    muted,
    secondary,
    accent,
    mutedFg,
    secondaryFg,
    border,
    input,
    primary,
    primaryFg,
    ring,
    destructive,
    fontFamily,
  ].join('|');
  if (sig === lastSidecarThemeSignature) return;
  lastSidecarThemeSignature = sig;

  const theme = detectSidecarThemeMode(doc);
  const variables: Record<string, string | undefined> = {
    '--color-background-primary': bg || undefined,
    '--color-background-secondary': card || popover || muted || bg || undefined,
    '--color-background-tertiary': secondary || muted || accent || undefined,
    '--color-text-primary': fg || undefined,
    '--color-text-secondary': mutedFg || secondaryFg || undefined,
    '--color-border-primary': border || input || undefined,
    '--color-ring-primary': primary || ring || undefined,
    '--color-text-info': primary || undefined,
    '--color-text-danger': destructive || undefined,
    '--font-sans': fontFamily || undefined,
  };

  syncHostThemeContext(doc, { theme, styles: { variables } });
  if (primaryFg && primary) {
    root.style.setProperty('--agy-host-accent-contrast', primaryFg);
  }
  syncDocumentColorScheme(doc);
}

class SidecarTransport implements HostTransport {
  readonly mode = 'agy-sidecar' as const;
  private themeObserver?: MutationObserver;

  async connect(): Promise<HostTransportCapabilities> {
    const applyTheme = () => {
      syncSidecarHostTheme(document);
      this.themeObserver?.takeRecords();
    };
    applyTheme();
    if (typeof MutationObserver !== 'undefined') {
      let raf = 0;
      this.themeObserver = new MutationObserver(() => {
        if (raf) window.cancelAnimationFrame(raf);
        raf = window.requestAnimationFrame(() => {
          raf = 0;
          applyTheme();
        });
      });
      this.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style'],
      });
    }
    const ui = window.sidecar?.ui;
    return {
      mode: 'agy-sidecar',
      canSendMessage: false,
      hasNativeMessageCap: false,
      wantsCodexTarget: false,
      canSwitchConversation: typeof ui?.toggleConversation === 'function',
      canOpenFile: typeof ui?.toggleAuxPane === 'function',
      canSetTabTitle: typeof ui?.setTabTitle === 'function',
    };
  }

  getConversationId(): string {
    return readSidecarConversationId();
  }

  async dispatch(
    action: string,
    payload: Record<string, unknown> = {},
    opts?: { backgroundPoll?: boolean },
  ): Promise<McpToolResult> {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);
    const convId = this.getConversationId();

    if (action === 'get_state') {
      const q = new URLSearchParams();
      if (convId) q.set('conversationId', convId);
      if (typeof payload.campaignId === 'string' && payload.campaignId) {
        q.set('campaignId', payload.campaignId);
      }
      if (typeof payload.branchId === 'string' && payload.branchId) {
        q.set('branchId', payload.branchId);
      }
      if (payload.standby === true) q.set('standby', '1');
      if (typeof payload.sinceVersion === 'string' && payload.sinceVersion) {
        q.set('sinceVersion', payload.sinceVersion);
      }
      if (payload.forceRefresh === true) q.set('forceRefresh', '1');
      if (payload.omitCardListAvatars === false) q.set('omitCardListAvatars', '0');

      const res = await f(`/api/state?${q.toString()}`, {
        method: 'GET',
        ...(opts?.backgroundPoll ? { headers: { 'X-Sidecar-Background-Poll': '1' } } : {}),
      });
      if (!res.ok) {
        throw new Error(`Sidecar /api/state failed (${res.status}): ${await res.text()}`);
      }
      return (await res.json()) as McpToolResult;
    }

    const res = await f('/api/dispatch', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: convId,
        action,
        payload,
      }),
    });
    if (!res.ok) {
      throw new Error(`Sidecar /api/dispatch failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as McpToolResult;
  }

  async sendMessage(): Promise<void> {
    throw new Error('Sidecar 视图采用复制发送模式');
  }

  openConversation(conversationId: string): boolean {
    const fn = window.sidecar?.ui?.toggleConversation;
    if (typeof fn !== 'function' || !conversationId.trim()) return false;
    fn(conversationId.trim());
    return true;
  }

  openFile(fileUri: string): boolean {
    const fn = window.sidecar?.ui?.toggleAuxPane;
    if (typeof fn !== 'function' || !fileUri.trim()) return false;
    fn({ tabType: 'fileView', uri: fileUri.trim() });
    return true;
  }

  setTabTitle(title: string | null): void {
    window.sidecar?.ui?.setTabTitle?.(title);
  }

  onToolResult(): () => void {
    return () => {};
  }

  dispose(): void {
    this.themeObserver?.disconnect();
    this.themeObserver = undefined;
  }
}

class McpAppTransport implements HostTransport {
  readonly mode = 'mcp-app' as const;
  private readonly app = new LiteMcpApp({ name: 'AgyTavern', version: UI_CLIENT_VERSION }, {}, { autoResize: false });
  private readonly listeners = new Set<(res: McpToolResult) => void>();
  private hasNativeMessageCap = false;

  async connect(): Promise<HostTransportCapabilities> {
    this.app.ontoolresult = (result) => {
      for (const cb of this.listeners) {
        cb(result as McpToolResult);
      }
    };
    this.app.onhostcontextchanged = (ctx) => {
      syncHostThemeContext(document, ctx);
    };
    await this.app.connect();
    syncHostThemeContext(document, this.app.getHostContext());
    const caps = this.app.getHostCapabilities() as Record<string, unknown> | undefined;
    const hasNativeMsg = Boolean(caps?.message);
    const hasOpenAiFollowUp = typeof window.openai?.sendFollowUpMessage === 'function';
    this.hasNativeMessageCap = hasNativeMsg;
    return {
      mode: 'mcp-app',
      canSendMessage: hasNativeMsg || hasOpenAiFollowUp,
      hasNativeMessageCap: hasNativeMsg,
      wantsCodexTarget: Boolean(caps?.codexTarget),
      canSwitchConversation: false,
      canOpenFile: false,
      canSetTabTitle: false,
    };
  }

  getConversationId(): string {
    return '';
  }

  async dispatch(action: string, payload: Record<string, unknown> = {}): Promise<McpToolResult> {
    return (await this.app.callServerTool({
      name: 'rp_app_dispatch',
      arguments: { action, payload },
    })) as McpToolResult;
  }

  async sendMessage(text: string, opts?: { codexTarget?: CodexSendTarget }): Promise<void> {
    if (this.hasNativeMessageCap) {
      await this.app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
        ...(opts?.codexTarget ? { codexTarget: opts.codexTarget } : {}),
      });
      return;
    }
    if (typeof window.openai?.sendFollowUpMessage === 'function') {
      await window.openai.sendFollowUpMessage({ prompt: text });
      return;
    }
    throw new Error('当前视图不支持直接发送消息');
  }

  openConversation(): boolean {
    return false;
  }

  openFile(): boolean {
    return false;
  }

  setTabTitle(): void {
    // MCP App surface does not expose tab title updates
  }

  onToolResult(cb: (res: McpToolResult) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  dispose(): void {
    this.listeners.clear();
    this.app.close();
  }
}

export function isSidecarEnvironment(): boolean {
  return typeof window !== 'undefined' && typeof window.sidecar === 'object' && window.sidecar !== null;
}

export function createHostTransport(): HostTransport {
  return isSidecarEnvironment() ? new SidecarTransport() : new McpAppTransport();
}
