import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import './styles.css';
import { RpMarkdown } from './markdown';

function substituteGreetingMacros(text: string, userName?: string, charName?: string): string {
  const u = (userName || 'User').trim() || 'User';
  const c = (charName || '').trim();
  return text
    .replace(/\{\{user\}\}/gi, u)
    .replace(/\{\{char\}\}/gi, c || '{{char}}');
}

interface ToastMsg {
  text: string;
  kind: 'info' | 'ok' | 'error';
}

interface TimelineSummary {
  conversationId: string;
  mtimeMs: number;
  committedCount: number;
  totalUserTurns: number;
  lastFloor: number | null;
  isActive: boolean;
}

type TabKey = 'reader' | 'archive' | 'setup' | 'logs';

interface StoryPanel {
  key?: string;
  title: string;
  content: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}

interface TurnItem {
  id: string;
  floor: number;
  arc: number;
  timestamp: string;
  mode: 'theater' | 'chat';
  userMessage: string;
  game: string;
  options: string[];
  comment: string;
  commentLabel?: string;
  status?: {
    location?: string;
    timeOfDay?: string;
    mood?: string;
    outfit?: string;
    summary?: string;
  };
  tags?: Record<string, string>;
  panels?: StoryPanel[];
  starred?: boolean;
  starNote?: string;
  folded?: boolean;
}

interface PresetModule {
  id: string;
  name: string;
  category: string;
  content: string;
  enabled: boolean;
  placement: 'system' | 'tail';
  radioGroup?: string;
}

interface PresetQuickAction {
  id: string;
  label: string;
  prompt: string;
  description?: string;
  mode?: 'theater' | 'chat' | 'all';
}

interface LorebookEntry {
  uid: string;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  order: number;
  position: string;
}

interface FullCardAsset {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  alternateGreetings: string[];
  messageExample: string;
  systemPrompt: string;
  postHistoryInstructions: string;
  creatorNotes: string;
  tags: string[];
  embeddedLorebook?: LorebookEntry[];
}

interface FullWorldbookAsset {
  id: string;
  name: string;
  entries: LorebookEntry[];
}

interface FullPresetAsset {
  id: string;
  name: string;
  personaRolePrompt: string;
  modules: PresetModule[];
  outputContractTheater: string;
  outputContractChat: string;
  commentLabel?: string;
  compactionTemplate?: string;
  quickActions?: PresetQuickAction[];
  preRules?: Array<{ id: string; name: string; enabled: boolean; trigger: string; content: string }>;
  postExtractTags?: Array<{ tag: string; title: string; defaultCollapsed?: boolean }>;
  postRegex?: Array<{ name?: string; pattern: string; flags?: string; replacement: string }>;
  processorFile?: string;
}

type InspectorState =
  | { kind: 'card'; data: FullCardAsset }
  | { kind: 'worldbook'; data: FullWorldbookAsset }
  | { kind: 'preset'; data: FullPresetAsset };

interface StudioState {
  config: {
    activeCampaignId: string;
    activePresetId: string;
    fontSizePx: number;
    lineHeight: number;
  };
  campaigns: Array<{
    id: string;
    name: string;
    cardId: string;
    arcNumber: number;
    compactionCount?: number;
    mode: 'theater' | 'chat';
    updatedAt?: string;
  }>;
  activeCampaign: {
    id: string;
    name: string;
    cardId: string;
    presetId: string;
    activeWorldbookIds: string[];
    greetingIndex: number;
    userName: string;
    userPersona: string;
    mode: 'theater' | 'chat';
    arcNumber: number;
    keepTailTurns: number;
    warnTokenK: number;
    compactionCount: number;
    lastCompactedAt?: string;
    authorsNote?: string;
    pinnedTimelineId?: string;
  } | null;
  activeCard: {
    id: string;
    name: string;
    firstMessage: string;
    alternateGreetings: string[];
  } | null;
  activePreset: {
    id: string;
    name: string;
    modules: PresetModule[];
    commentLabel?: string;
    compactionTemplate?: string;
    quickActions?: PresetQuickAction[];
    processorFile?: string;
  } | null;
  cards: Array<{ id: string; name: string; embeddedLoreCount: number; greetingsCount: number }>;
  worldbooks: Array<{ id: string; name: string; entryCount: number }>;
  presets: Array<{
    id: string;
    name: string;
    modules: PresetModule[];
    commentLabel?: string;
    processorFile?: string;
  }>;
  arcNumbers: number[];
  currentArcTurns: TurnItem[];
  storedArcTurnCount?: number;
  timelines?: TimelineSummary[];
  activeTimelineId?: string | null;
  totalFloorCount: number;
  archivedTurnsPreview: TurnItem[];
  archive: string;
  archiveDraft: string;
  handoffTail: Array<{ floor: number; arc: number; userMessage: string; game: string }>;
  estimatedArcTokens: number;
  liveTelemetry?: {
    realContextTokens: number;
    promptTokens: number;
    lastInputTokens: number;
    lastCacheReadTokens: number;
    lastOutputTokens: number;
    cacheHitRatePct: number | null;
    totalUserTurns: number;
    model: string;
  } | null;
  campaignVars?: Record<string, unknown>;
  sixDimTemplate: string;
  stCatalog: {
    stRoot: string | null;
    cards: Array<{ name: string; relPath: string }>;
    worldbooks: Array<{ name: string; relPath: string }>;
    presets: Array<{ name: string; relPath: string }>;
  };
  focusTab?: TabKey;
  toast?: string;
}

function AgyTavernApp() {
  const appRef = useRef<App | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const floorElsRef = useRef<Record<string, HTMLDivElement | null>>({});
  const railDotElsRef = useRef<Record<string, HTMLButtonElement | null>>({});
  const readerEndRef = useRef<HTMLDivElement | null>(null);
  const prevFloorCtxRef = useRef({ campId: '', timelineId: '', count: 0, lastId: '' });
  const flashTimerRef = useRef<number | undefined>(undefined);
  const confirmTimerRef = useRef<number | undefined>(undefined);
  const [connected, setConnected] = useState(false);
  const [loadPhase, setLoadPhase] = useState<'connecting' | 'syncing' | 'ready' | 'error'>('connecting');
  const [canSendMessage, setCanSendMessage] = useState(false);
  const [state, setState] = useState<StudioState | null>(null);
  const [tab, setTab] = useState<TabKey>('reader');
  const [busy, setBusy] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const [toast, setToast] = useState<ToastMsg | null>(null);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [unreadFloorNum, setUnreadFloorNum] = useState<number | null>(null);
  const [editingNoteTurnId, setEditingNoteTurnId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [archiveEditor, setArchiveEditor] = useState('');
  const [userNameDraft, setUserNameDraft] = useState('User');
  const [userPersonaDraft, setUserPersonaDraft] = useState('');
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState('');
  const [keepTailDraft, setKeepTailDraft] = useState(15);
  const [warnKDraft, setWarnKDraft] = useState(110);
  const [unfoldedFloors, setUnfoldedFloors] = useState<Record<number, boolean>>({});
  const [activeNavKey, setActiveNavKey] = useState<string>('');
  const [flashNavKey, setFlashNavKey] = useState<string>('');
  const [hoveredDot, setHoveredDot] = useState<{
    key: string;
    label: string;
    badge?: string;
    preview: string;
    y: number;
  } | null>(null);
  const [logSearch, setLogSearch] = useState('');
  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>({});
  const [inspector, setInspector] = useState<InspectorState | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [inspectorSearch, setInspectorSearch] = useState('');
  const [collapsedBlocks, setCollapsedBlocks] = useState<Record<string, boolean>>({});
  const syncSigRef = useRef('');
  const prevDraftLenRef = useRef(0);
  const hasStateRef = useRef(false);

  const showToast = useCallback((text: string, kind: 'info' | 'ok' | 'error' = 'info') => {
    setToast({ text, kind });
  }, []);

  useEffect(() => {
    if (!toast || toast.kind === 'error') return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const requestConfirm = useCallback(
    (key: string, onConfirmed: () => void) => {
      if (confirmKey === key) {
        if (confirmTimerRef.current !== undefined) window.clearTimeout(confirmTimerRef.current);
        setConfirmKey(null);
        onConfirmed();
      } else {
        setConfirmKey(key);
        if (confirmTimerRef.current !== undefined) window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = window.setTimeout(() => setConfirmKey(null), 3200);
      }
    },
    [confirmKey],
  );

  const copyText = useCallback(
    async (text: string, okMsg = '已复制到剪贴板') => {
      try {
        await navigator.clipboard.writeText(text);
        showToast(okMsg, 'ok');
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
          showToast(okMsg, 'ok');
        } catch {
          showToast('复制失败，请手动选中复制', 'error');
        } finally {
          document.body.removeChild(ta);
        }
      }
    },
    [showToast],
  );

  const applyIncomingState = useCallback((next: StudioState | undefined, isPoll = false) => {
    if (!next || typeof next !== 'object') return;
    hasStateRef.current = true;
    setLoadPhase('ready');
    const turns = next.currentArcTurns || [];
    const sig = JSON.stringify({
      camp: next.activeCampaign?.id,
      arc: next.activeCampaign?.arcNumber,
      mode: next.activeCampaign?.mode,
      greeting: next.activeCampaign?.greetingIndex,
      wbIds: next.activeCampaign?.activeWorldbookIds,
      pinnedTl: next.activeCampaign?.pinnedTimelineId || '',
      activeTl: next.activeTimelineId || '',
      timelines: (next.timelines || []).map((t) => `${t.conversationId}:${t.committedCount}:${t.lastFloor}`),
      storedArc: next.storedArcTurnCount || 0,
      floors: next.totalFloorCount,
      turnSig: turns.map((t) => `${t.id}:${t.starred ? 1 : 0}:${t.folded ? 1 : 0}:${t.starNote?.length || 0}`).join(','),
      fontSize: next.config?.fontSizePx,
      lineHeight: next.config?.lineHeight,
      draftLen: next.archiveDraft?.length || 0,
      archLen: next.archive?.length || 0,
      cards: next.cards?.length || 0,
      wbs: next.worldbooks?.length || 0,
      presets: next.presets?.length || 0,
      activePreset: next.activePreset?.id,
      enabledMods: next.activePreset?.modules?.filter((m) => m.enabled).length || 0,
      varsLen: Object.keys(next.campaignVars || {}).length,
      realTok: next.liveTelemetry?.realContextTokens || 0,
      userTurns: next.liveTelemetry?.totalUserTurns || 0,
    });
    if (isPoll && sig === syncSigRef.current) return;
    const prevDraftLen = prevDraftLenRef.current;
    prevDraftLenRef.current = next.archiveDraft?.length || 0;
    syncSigRef.current = sig;
    setState(next);
    if (!isPoll) {
      if (next.focusTab) setTab(next.focusTab);
      if (next.toast) showToast(next.toast, 'ok');
      setArchiveEditor(next.archiveDraft || next.archive || next.sixDimTemplate || '');
      if (next.activeCampaign) {
        setUserNameDraft(next.activeCampaign.userName || 'User');
        setUserPersonaDraft(next.activeCampaign.userPersona || '');
        setAuthorsNoteDraft(next.activeCampaign.authorsNote || '');
        setKeepTailDraft(next.activeCampaign.keepTailTurns ?? 15);
        setWarnKDraft(next.activeCampaign.warnTokenK ?? 110);
      }
    } else if (next.archiveDraft && next.archiveDraft.length !== prevDraftLen) {
      setArchiveEditor(next.archiveDraft);
    }
  }, [showToast]);

  const callTool = useCallback(
    async (name: string, args: Record<string, unknown> = {}) => {
      const app = appRef.current;
      if (!app) return null;
      setBusy(true);
      try {
        const res = await app.callServerTool({ name, arguments: args });
        const sc = (res as { structuredContent?: StudioState })?.structuredContent;
        if (sc) applyIncomingState(sc);
        return res;
      } catch (err) {
        showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, 'error');
        return null;
      } finally {
        setBusy(false);
      }
    },
    [applyIncomingState, showToast],
  );

  useEffect(() => {
    const app = new App({ name: 'AgyTavern', version: '0.1.0' }, {});
    appRef.current = app;

    app.ontoolresult = (result) => {
      const sc = (result as { structuredContent?: StudioState })?.structuredContent;
      if (sc) applyIncomingState(sc);
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    let fallbackTimer: number | undefined;

    app
      .connect()
      .then(async () => {
        setConnected(true);
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
        setCanSendMessage(Boolean(caps?.message));
        if (!hasStateRef.current) {
          setLoadPhase('syncing');
          // Wait briefly for host to deliver rp_open_reader's ontoolresult before firing a fallback RPC
          fallbackTimer = window.setTimeout(async () => {
            if (hasStateRef.current) return;
            try {
              const res = await app.callServerTool({ name: 'rp_app_get_state', arguments: {} });
              const sc = (res as { structuredContent?: StudioState })?.structuredContent;
              if (sc) applyIncomingState(sc);
            } catch (err) {
              setLoadPhase('error');
              showToast(`读取状态失败：${err instanceof Error ? err.message : String(err)}`, 'error');
            }
          }, 120);
        }
      })
      .catch((err) => {
        setLoadPhase('error');
        showToast(`连接宿主失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      });
    return () => {
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    };
  }, [applyIncomingState, showToast]);

  useEffect(() => {
    if (!connected) return;
    const timer = window.setInterval(async () => {
      if (document.visibilityState === 'hidden') return;
      const app = appRef.current;
      if (!app) return;
      try {
        const res = await app.callServerTool({ name: 'rp_app_get_state', arguments: {} });
        const sc = (res as { structuredContent?: StudioState })?.structuredContent;
        if (sc) applyIncomingState(sc, true);
      } catch {
        // ignore transient poll errors
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [connected, applyIncomingState]);

  useEffect(() => {
    const campId = state?.activeCampaign?.id || '';
    const timelineId = state?.activeTimelineId || '';
    const turns = state?.currentArcTurns || [];
    const count = turns.length;
    const lastTurn = count > 0 ? turns[count - 1] : null;
    const lastId = lastTurn?.id || '';
    const prev = prevFloorCtxRef.current;

    if (campId !== prev.campId || timelineId !== prev.timelineId) {
      setUnfoldedFloors({});
      setUnreadFloorNum(null);
      setEditingNoteTurnId(null);
      prevFloorCtxRef.current = { campId, timelineId, count, lastId };
      return;
    }

    if (count > prev.count && lastTurn && lastId !== prev.lastId) {
      const scroller = mainScrollRef.current;
      const nearBottom =
        !scroller ||
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 220;
      if (tab === 'reader' && nearBottom) {
        const el = floorElsRef.current[`floor-${lastTurn.floor}`];
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          readerEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }
        setUnreadFloorNum(null);
      } else if (tab === 'reader') {
        setUnreadFloorNum(lastTurn.floor);
      }
    }
    prevFloorCtxRef.current = { campId, timelineId, count, lastId };
  }, [tab, state?.activeCampaign?.id, state?.activeTimelineId, state?.currentArcTurns]);

  const openInspector = useCallback(
    async (kind: 'card' | 'worldbook' | 'preset', id?: string) => {
      const app = appRef.current;
      if (!app) return;
      setInspectorLoading(true);
      setInspectorSearch('');
      setCollapsedBlocks({});
      try {
        const res = await app.callServerTool({
          name: 'rp_app_inspect_asset',
          arguments: id ? { kind, id } : { kind },
        });
        const sc = (res as { structuredContent?: { assetKind?: string; asset?: unknown } })
          ?.structuredContent;
        if (sc?.assetKind === 'card' && sc.asset) {
          const card = sc.asset as FullCardAsset;
          if ((card.embeddedLorebook?.length || 0) > 5) {
            const initCollapsed: Record<string, boolean> = {};
            for (const e of card.embeddedLorebook || []) initCollapsed[`cardlore:${e.uid}`] = true;
            setCollapsedBlocks(initCollapsed);
          }
          setInspector({ kind: 'card', data: card });
        } else if (sc?.assetKind === 'worldbook' && sc.asset) {
          const wb = sc.asset as FullWorldbookAsset;
          if (wb.entries.length > 5) {
            const initCollapsed: Record<string, boolean> = {};
            for (const e of wb.entries) initCollapsed[`wb:${e.uid}`] = true;
            setCollapsedBlocks(initCollapsed);
          }
          setInspector({ kind: 'worldbook', data: wb });
        } else if (sc?.assetKind === 'preset' && sc.asset) {
          const pr = sc.asset as FullPresetAsset;
          if (pr.modules.length > 8) {
            const initCollapsed: Record<string, boolean> = {};
            for (const m of pr.modules) initCollapsed[`pmod:${m.id}`] = true;
            setCollapsedBlocks(initCollapsed);
          }
          setInspector({ kind: 'preset', data: pr });
        }
        mainScrollRef.current?.scrollTo({ top: 0, behavior: 'auto' });
      } catch (err) {
        showToast(`读取详情失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        setInspectorLoading(false);
      }
    },
    [showToast],
  );

  const toggleLoreEntry = useCallback(
    async (targetKind: 'card' | 'worldbook', targetId: string, uid: string, enabled: boolean) => {
      await callTool('rp_app_update_campaign', {
        action: 'toggle_lore_entry',
        targetKind,
        targetId,
        uid,
        enabled,
      });
      setInspector((prev) => {
        if (!prev) return prev;
        if (prev.kind === 'worldbook' && targetKind === 'worldbook' && prev.data.id === targetId) {
          return {
            kind: 'worldbook',
            data: {
              ...prev.data,
              entries: prev.data.entries.map((e) => (e.uid === uid ? { ...e, enabled } : e)),
            },
          };
        }
        if (prev.kind === 'card' && targetKind === 'card' && prev.data.id === targetId) {
          return {
            kind: 'card',
            data: {
              ...prev.data,
              embeddedLorebook: (prev.data.embeddedLorebook || []).map((e) =>
                e.uid === uid ? { ...e, enabled } : e,
              ),
            },
          };
        }
        return prev;
      });
    },
    [callTool],
  );

  const sendToChat = async (text: string) => {
    const app = appRef.current;
    if (!app || !canSendMessage) {
      await copyText(text, '当前全屏视图暂不支持直发，已复制到剪贴板，可粘贴至左侧对话');
      return;
    }
    if (sendingChat) return;
    setSendingChat(true);
    try {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
    } catch (err) {
      showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      window.setTimeout(() => setSendingChat(false), 600);
    }
  };

  const camp = state?.activeCampaign || null;
  const rawTokens = state?.estimatedArcTokens || 0;
  const estK = rawTokens >= 100000 ? String(Math.round(rawTokens / 1000)) : (rawTokens / 1000).toFixed(1);
  const liveTel = state?.liveTelemetry || null;
  const warnK = camp?.warnTokenK || 110;
  const meterPct = Math.min(100, Math.round(((state?.estimatedArcTokens || 0) / Math.max(1, warnK * 1000)) * 100));
  const meterClass = meterPct >= 100 ? 'danger' : meterPct >= 75 ? 'warn' : '';
  const fontSize = state?.config?.fontSizePx || 15;
  const lineHeight = state?.config?.lineHeight || 1.8;

  const rawGreetingText =
    state?.activeCard && camp
      ? camp.greetingIndex > 0 && state.activeCard.alternateGreetings[camp.greetingIndex - 1]
        ? state.activeCard.alternateGreetings[camp.greetingIndex - 1]
        : state.activeCard.firstMessage
      : '';
  const greetingText = rawGreetingText
    ? substituteGreetingMacros(rawGreetingText, camp?.userName, state?.activeCard?.name)
    : '';

  const navItems: Array<{
    key: string;
    label: string;
    badge?: string;
    preview: string;
    kind: 'opening' | 'theater' | 'ooc';
    starred?: boolean;
    folded?: boolean;
  }> = [];
  if (camp && greetingText) {
    navItems.push({
      key: 'opening',
      label: '#0 开场白',
      badge: state?.activeCard?.name,
      preview: greetingText.replace(/\s+/g, ' ').slice(0, 64),
      kind: 'opening',
    });
  }
  if (camp && state?.currentArcTurns) {
    for (const t of state.currentArcTurns) {
      const badgeParts = [t.starred ? '★' : '', t.status?.location, t.status?.mood].filter(Boolean);
      const rawPreview =
        (t.starNote ? `★ ${t.starNote}` : '') || t.status?.summary || t.userMessage || t.game || '';
      navItems.push({
        key: `floor-${t.floor}`,
        label: `#${t.floor}`,
        badge: badgeParts.join(' · ') || (t.mode === 'chat' ? 'OOC' : undefined),
        preview: rawPreview.replace(/\s+/g, ' ').slice(0, 64),
        kind: t.mode === 'chat' ? 'ooc' : 'theater',
        starred: t.starred,
        folded: Boolean(t.folded && !unfoldedFloors[t.floor]),
      });
    }
  }
  const navItemsKeySig = navItems.map((n) => n.key).join(',');
  const showFloorRail = Boolean(state && tab === 'reader' && camp && navItems.length >= 2);
  const currentActiveKey =
    (activeNavKey && navItems.some((n) => n.key === activeNavKey) ? activeNavKey : '') ||
    (navItems.length > 0 ? navItems[navItems.length - 1].key : '');
  const activeNavIdx = navItems.findIndex((n) => n.key === currentActiveKey);

  const jumpToNavKey = useCallback((key: string) => {
    const el = floorElsRef.current[key];
    if (!el) return;
    setActiveNavKey(key);
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setFlashNavKey(key);
    if (flashTimerRef.current !== undefined) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlashNavKey(''), 900);
  }, []);

  useEffect(() => {
    if (!showFloorRail) return;
    const scroller = mainScrollRef.current;
    if (!scroller) return;
    const keys = navItemsKeySig ? navItemsKeySig.split(',') : [];
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      const scrollerRect = scroller.getBoundingClientRect();
      const anchorY = scrollerRect.top + Math.min(140, scrollerRect.height * 0.28);
      let bestKey = keys[0] || '';
      let bestDist = Number.POSITIVE_INFINITY;
      for (const k of keys) {
        const el = floorElsRef.current[k];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top <= anchorY && rect.bottom >= anchorY) {
          bestKey = k;
          bestDist = 0;
          break;
        }
        const dist = Math.abs(rect.top - anchorY);
        if (dist < bestDist) {
          bestDist = dist;
          bestKey = k;
        }
      }
      if (bestKey) setActiveNavKey(bestKey);
      if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120) {
        setUnreadFloorNum(null);
      }
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(updateActive);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    updateActive();
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [showFloorRail, camp?.id, state?.activeTimelineId, navItemsKeySig]);

  useEffect(() => {
    if (!showFloorRail || !currentActiveKey) return;
    railDotElsRef.current[currentActiveKey]?.scrollIntoView({ block: 'nearest' });
  }, [showFloorRail, currentActiveKey]);

  useEffect(() => {
    if (!showFloorRail) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      const delta = e.key === 'ArrowUp' ? -1 : 1;
      const nextIdx = Math.max(0, Math.min(navItems.length - 1, activeNavIdx + delta));
      const target = navItems[nextIdx];
      if (target) jumpToNavKey(target.key);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showFloorRail, activeNavIdx, navItems, jumpToNavKey]);

  const campaignsByCard = (() => {
    const cardMap = new Map<
      string,
      {
        cardId: string;
        cardName: string;
        greetingsCount?: number;
        embeddedLoreCount?: number;
        runs: StudioState['campaigns'];
      }
    >();
    for (const c of state?.cards || []) {
      cardMap.set(c.id, {
        cardId: c.id,
        cardName: c.name,
        greetingsCount: c.greetingsCount,
        embeddedLoreCount: c.embeddedLoreCount,
        runs: [],
      });
    }
    for (const run of state?.campaigns || []) {
      const cid = run.cardId || '__unknown__';
      if (!cardMap.has(cid)) {
        cardMap.set(cid, {
          cardId: cid,
          cardName: run.name || '未归类角色卡',
          runs: [],
        });
      }
      cardMap.get(cid)!.runs.push(run);
    }
    return Array.from(cardMap.values());
  })();

  return (
    <div className="app-shell">
      <div className="topbar">
        <div className="brand">
          <span className="brand-title">✦ AgyTavern</span>
          {state?.campaigns && state.campaigns.length > 0 ? (
            <select
              className="topbar-camp-select"
              disabled={busy}
              value={camp?.id || ''}
              title="按角色卡分类切换存档剧目"
              onChange={(e) => {
                if (e.target.value) {
                  callTool('rp_app_update_campaign', { action: 'switch', campaignId: e.target.value });
                }
              }}
            >
              {campaignsByCard
                .filter((g) => g.runs.length > 0)
                .map((g) => (
                  <optgroup key={g.cardId} label={g.cardName}>
                    {g.runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} ·{' '}
                        {(r.compactionCount || 0) > 0
                          ? `已压缩 ${r.compactionCount} 次`
                          : `第 ${r.arcNumber} 段`}
                      </option>
                    ))}
                  </optgroup>
                ))}
            </select>
          ) : (
            <span className="camp-badge">{connected ? '未选择剧目' : '连接中…'}</span>
          )}
        </div>
        <div className="topbar-controls">
          {camp && (
            <div className="mode-pill" title="切换剧场模式与 OOC 聊天模式">
              <button
                className={camp.mode === 'theater' ? 'active' : ''}
                disabled={busy}
                onClick={() => callTool('rp_app_update_campaign', { action: 'update', mode: 'theater' })}
              >
                剧场
              </button>
              <button
                className={camp.mode === 'chat' ? 'active' : ''}
                disabled={busy}
                onClick={() => callTool('rp_app_update_campaign', { action: 'update', mode: 'chat' })}
              >
                OOC
              </button>
            </div>
          )}
          {camp && (
            <button
              className="btn sm"
              disabled={busy}
              title="保留旧局，基于当前角色卡/世界书/预设新建一个 0 楼层新存档（新建对话前点击）"
              onClick={() => callTool('rp_app_update_campaign', { action: 'new_run' })}
            >
              + 新局
            </button>
          )}
          <button
            className="icon-btn"
            disabled={busy}
            onClick={() => callTool('rp_app_get_state', { forceRefresh: true })}
            title="刷新状态与 SillyTavern 目录"
          >
            ↻
          </button>
        </div>
      </div>

      <div className="tabs">
        <button className={`tab-btn ${tab === 'reader' ? 'active' : ''}`} onClick={() => setTab('reader')}>
          阅读
        </button>
        <button className={`tab-btn ${tab === 'archive' ? 'active' : ''}`} onClick={() => setTab('archive')}>
          档案 & 压缩
          {state?.archiveDraft ? <span className="tab-dot" title="有待审阅的 6 维草案" /> : null}
        </button>
        <button className={`tab-btn ${tab === 'setup' ? 'active' : ''}`} onClick={() => setTab('setup')}>
          设定 & 导入
        </button>
        <button className={`tab-btn ${tab === 'logs' ? 'active' : ''}`} onClick={() => setTab('logs')}>
          归档日志
        </button>
      </div>

      {toast && (
        <div className={`toast-bar ${toast.kind !== 'info' ? toast.kind : ''}`}>
          <span>{toast.text}</span>
          <button className="icon-btn" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}

      <div className="main-wrap">
        <div className="main-scroll" ref={mainScrollRef}>
        {!state ? (
          <div className="boot-screen">
            <div className="boot-orb">✦</div>
            <div className="boot-title">AgyTavern</div>
            {loadPhase !== 'error' ? (
              <>
                <div className="boot-bar">
                  <div className="boot-bar-inner" />
                </div>
                <div className="boot-sub">
                  {loadPhase === 'connecting'
                    ? '正在与 Antigravity 宿主建立通道…'
                    : '正在同步剧目、角色卡与 6 维档案…'}
                </div>
              </>
            ) : (
              <>
                <div className="boot-sub">加载未能完成，请重试或重启 AgyTavern MCP 服务</div>
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() => {
                    setLoadPhase('syncing');
                    callTool('rp_app_get_state', { forceRefresh: true });
                  }}
                >
                  重新加载
                </button>
              </>
            )}
          </div>
        ) : null}

        {state && tab === 'reader' && (
          <div className={`reader-column ${showFloorRail ? 'with-rail' : ''}`}>
            {!camp ? (
              <div className="empty-state">
                <p>还没有激活的剧目。</p>
                <button className="btn primary" onClick={() => setTab('setup')}>
                  前往「设定 & 导入」导入 SillyTavern 角色卡与预设
                </button>
              </div>
            ) : (
              <>
                <div className="ctx-bar">
                  <div className="ctx-meter">
                    <span>
                      {liveTel ? '实时上下文（含 OOC）：' : '估算上下文：'}
                      <strong>{liveTel ? `${estK}k` : `~${estK}k`}</strong> / {warnK}k tok（
                      {liveTel
                        ? `共 ${liveTel.totalUserTurns} 轮 · 正文 ${state?.currentArcTurns.length || 0} 楼${
                            liveTel.cacheHitRatePct !== null ? ` · 缓存 ${liveTel.cacheHitRatePct}%` : ''
                          }`
                        : `${state?.currentArcTurns.length || 0} 轮`}
                      ）
                    </span>
                    <div className="ctx-bar-track">
                      <div className={`ctx-bar-fill ${meterClass}`} style={{ width: `${meterPct}%` }} />
                    </div>
                  </div>
                  <div className="row">
                    <button
                      className="btn sm"
                      disabled={busy}
                      title="缩小字号"
                      onClick={() =>
                        callTool('rp_app_update_campaign', {
                          action: 'update_ui_config',
                          fontSizePx: Math.max(12, fontSize - 1),
                        })
                      }
                    >
                      A-
                    </button>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', minWidth: 26, textAlign: 'center' }}>
                      {fontSize}
                    </span>
                    <button
                      className="btn sm"
                      disabled={busy}
                      title="放大字号"
                      onClick={() =>
                        callTool('rp_app_update_campaign', {
                          action: 'update_ui_config',
                          fontSizePx: Math.min(22, fontSize + 1),
                        })
                      }
                    >
                      A+
                    </button>
                    <button
                      className="btn sm"
                      disabled={busy}
                      title="循环切换行距（1.6 紧凑 / 1.8 适中 / 2.0 舒展）"
                      onClick={() => {
                        const nextLh = lineHeight < 1.7 ? 1.8 : lineHeight < 1.9 ? 2.0 : 1.6;
                        callTool('rp_app_update_campaign', {
                          action: 'update_ui_config',
                          lineHeight: nextLh,
                        });
                      }}
                    >
                      行距 {lineHeight.toFixed(1)}
                    </button>
                    {canSendMessage && (
                      <button
                        className={`btn sm ${meterPct >= 85 ? 'primary' : ''}`}
                        disabled={busy || sendingChat}
                        onClick={() => sendToChat('/rp-compact 请按当前预设或默认 6 维活态导演档案模板压缩当前上下文，生成草案并提交至侧边栏。')}
                        title="上下文变长时，随时在当前热缓存会话中发起 RP 压缩（支持场景中途无痕断点）"
                      >
                        压缩
                      </button>
                    )}
                  </div>
                </div>

                {((state?.timelines && state.timelines.length >= 2) ||
                  ((state?.storedArcTurnCount || 0) > (state?.currentArcTurns?.length || 0))) && (
                  <div className="timeline-bar">
                    <span>
                      🌿 时间线对齐：当前显示 <strong>{state?.currentArcTurns?.length || 0}</strong> 楼
                      {(state?.storedArcTurnCount || 0) > (state?.currentArcTurns?.length || 0)
                        ? `（已自动隐藏 ${(state?.storedArcTurnCount || 0) - (state?.currentArcTurns?.length || 0)} 条回滚/其他分支楼层）`
                        : ''}
                    </span>
                    {state?.timelines && state.timelines.length >= 2 && (
                      <select
                        disabled={busy}
                        value={camp.pinnedTimelineId || ''}
                        title="在原对话与 Fork 分支之间切换阅读视图（默认为自动跟随最新对话）"
                        style={{ padding: '3px 8px', fontSize: 11.5 }}
                        onChange={(e) =>
                          callTool('rp_app_update_campaign', {
                            action: 'switch_timeline',
                            timelineId: e.target.value,
                          })
                        }
                      >
                        <option value="">自动跟随最新对话</option>
                        {state.timelines.map((tl, idx) => (
                          <option key={tl.conversationId} value={tl.conversationId}>
                            分支 {idx + 1}（{tl.conversationId.slice(0, 8)} · {tl.committedCount} 楼
                            {tl.lastFloor ? ` · 至 #${tl.lastFloor}` : ''}）
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                {canSendMessage &&
                  state?.activePreset?.quickActions &&
                  state.activePreset.quickActions.filter(
                    (qa) => !qa.mode || qa.mode === 'all' || qa.mode === camp.mode,
                  ).length > 0 && (
                    <div className="quick-actions-bar">
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>快捷动作：</span>
                      {state.activePreset.quickActions
                        .filter((qa) => !qa.mode || qa.mode === 'all' || qa.mode === camp.mode)
                        .map((qa) => (
                          <button
                            key={qa.id}
                            className="quick-action-chip"
                            title={qa.description || qa.prompt}
                            onClick={() => sendToChat(qa.prompt)}
                          >
                            {qa.label}
                          </button>
                        ))}
                    </div>
                  )}

                {state?.campaignVars && Object.keys(state.campaignVars).length > 0 && (
                  <details className="vars-drawer">
                    <summary>
                      <span className="vars-drawer-title">
                        📊 剧目持久化状态变量（{Object.keys(state.campaignVars).length} 项）
                      </span>
                      <button
                        className={`btn sm ${confirmKey === 'vars:clear' ? 'danger' : ''}`}
                        disabled={busy}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          requestConfirm('vars:clear', () =>
                            callTool('rp_app_update_campaign', { action: 'update_vars', vars: {} }),
                          );
                        }}
                      >
                        {confirmKey === 'vars:clear' ? '确认清空？' : '清空'}
                      </button>
                    </summary>
                    <pre>{JSON.stringify(state.campaignVars, null, 2)}</pre>
                  </details>
                )}

                {greetingText && (
                  <div
                    ref={(el) => {
                      floorElsRef.current['opening'] = el;
                    }}
                    className={`floor-card opening ${flashNavKey === 'opening' ? 'flash-target' : ''}`}
                  >
                    <div className="floor-header">
                      <div className="floor-meta">
                        <span className="tag gold">#0 开场白</span>
                        <span>{state?.activeCard?.name}</span>
                      </div>
                      {state?.activeCard && state.activeCard.alternateGreetings.length > 0 && (
                        <select
                          disabled={busy}
                          value={camp.greetingIndex || 0}
                          onChange={(e) =>
                            callTool('rp_app_update_campaign', {
                              action: 'update',
                              greetingIndex: Number(e.target.value),
                            })
                          }
                          title="切换角色卡开场白（新开对话后生效）"
                        >
                          <option value={0}>开场白 #1（默认）</option>
                          {state.activeCard.alternateGreetings.map((_, i) => (
                            <option key={i + 1} value={i + 1}>
                              开场白 #{i + 2}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    <RpMarkdown
                      className="prose"
                      style={{ fontSize, lineHeight }}
                      text={greetingText}
                    />
                  </div>
                )}

                {(!state?.currentArcTurns || state.currentArcTurns.length === 0) && (
                  <div className="panel-section" style={{ marginTop: 12 }}>
                    <h3>▶ 准备就绪：如何开始这一局</h3>
                    <ol style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 13, lineHeight: 1.75 }}>
                      <li>确认上方开场白、世界书和预设都已选好（可在「设定 & 导入」微调）。</li>
                      <li>
                        在左侧点击 <strong>New Conversation</strong> 开一条<strong>新对话</strong>（让 <code>SessionStart</code> 注入这张卡与世界书）。
                      </li>
                      <li>
                        在对话输入框左下角把 Agent 切换为 <strong><code>rp-director</code></strong>，选好模型，直接发送你的第一句行动或「开始吧」。
                      </li>
                      <li>
                        点右侧 <strong><code>+ → Plugins → AgyTavern</code></strong> 展开本面板，即可边聊边看小说排版楼层并一键点选行动选项。
                      </li>
                    </ol>
                  </div>
                )}

                {state?.handoffTail && state.handoffTail.length > 0 && (
                  <div className="handoff-banner">
                    <span>
                      已自动衔接上次压缩保留的最近 <strong>{state.handoffTail.length}</strong> 轮原文
                    </span>
                    <button className="btn sm" onClick={() => setTab('logs')}>
                      查看归档日志 →
                    </button>
                  </div>
                )}

                {state?.currentArcTurns.map((turn, idx) => {
                  const isLast = idx === state.currentArcTurns.length - 1;
                  const isTempUnfolded = Boolean(turn.folded && unfoldedFloors[turn.floor]);
                  const isFolded = Boolean(turn.folded && !unfoldedFloors[turn.floor]);
                  const isEditingNote = editingNoteTurnId === turn.id;
                  return (
                    <div
                      key={turn.id}
                      ref={(el) => {
                        floorElsRef.current[`floor-${turn.floor}`] = el;
                      }}
                      className={`floor-card ${turn.mode === 'chat' ? 'ooc-floor' : ''} ${
                        turn.starred ? 'starred-floor' : ''
                      } ${flashNavKey === `floor-${turn.floor}` ? 'flash-target' : ''}`}
                    >
                      <div className="floor-header">
                        <div className="floor-meta">
                          <span className="tag gold">#{turn.floor}</span>
                          <span className="tag">第 {turn.arc} 段</span>
                          {turn.mode === 'chat' && <span className="tag">OOC</span>}
                          {turn.status?.timeOfDay && <span className="tag">🕒 {turn.status.timeOfDay}</span>}
                          {turn.status?.location && <span className="tag">📍 {turn.status.location}</span>}
                          {turn.status?.mood && <span className="tag">💭 {turn.status.mood}</span>}
                          {turn.status?.outfit && <span className="tag">👔 {turn.status.outfit}</span>}
                          {turn.tags &&
                            Object.entries(turn.tags).map(([k, v]) => (
                              <span key={k} className="tag">
                                {k}：{v}
                              </span>
                            ))}
                        </div>
                        <div className="floor-actions">
                          <button
                            className="icon-btn"
                            onClick={() => copyText(turn.game, `已复制第 #${turn.floor} 楼正文`)}
                            title="复制本楼正文"
                          >
                            复制
                          </button>
                          <button
                            className={`icon-btn ${turn.starred ? 'on' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              callTool('rp_app_toggle_floor_meta', {
                                floor: turn.floor,
                                turnId: turn.id,
                                starred: !turn.starred,
                              })
                            }
                            title="⭐ 标记此楼给改卡助手重点看"
                          >
                            {turn.starred ? '★ 已标星' : '☆ 标星'}
                          </button>
                          {isTempUnfolded ? (
                            <>
                              <button
                                className="icon-btn"
                                onClick={() =>
                                  setUnfoldedFloors((prev) => ({ ...prev, [turn.floor]: false }))
                                }
                                title="重新收起此楼"
                              >
                                收起
                              </button>
                              <button
                                className="icon-btn on"
                                disabled={busy}
                                onClick={() =>
                                  callTool('rp_app_toggle_floor_meta', {
                                    floor: turn.floor,
                                    turnId: turn.id,
                                    folded: false,
                                  })
                                }
                                title="取消本楼的持久化折叠状态"
                              >
                                取消折叠
                              </button>
                            </>
                          ) : (
                            <button
                              className={`icon-btn ${turn.folded ? 'on' : ''}`}
                              disabled={busy}
                              onClick={() =>
                                callTool('rp_app_toggle_floor_meta', {
                                  floor: turn.floor,
                                  turnId: turn.id,
                                  folded: !turn.folded,
                                })
                              }
                              title="视觉折叠本楼（保留上下文缓存）"
                            >
                              {turn.folded ? '已折叠' : '折叠'}
                            </button>
                          )}
                        </div>
                      </div>

                      {turn.starred && (
                        <div className="star-note-row">
                          {isEditingNote ? (
                            <>
                              <input
                                type="text"
                                value={noteDraft}
                                onChange={(e) => setNoteDraft(e.target.value)}
                                placeholder="写一句标星批注（例如：这里 OOC 了 / 文风很棒）…"
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    setEditingNoteTurnId(null);
                                    callTool('rp_app_toggle_floor_meta', {
                                      floor: turn.floor,
                                      turnId: turn.id,
                                      starred: true,
                                      starNote: noteDraft.trim(),
                                    });
                                  } else if (e.key === 'Escape') {
                                    setEditingNoteTurnId(null);
                                  }
                                }}
                                autoFocus
                              />
                              <button
                                className="btn sm primary"
                                disabled={busy}
                                onClick={() => {
                                  setEditingNoteTurnId(null);
                                  callTool('rp_app_toggle_floor_meta', {
                                    floor: turn.floor,
                                    turnId: turn.id,
                                    starred: true,
                                    starNote: noteDraft.trim(),
                                  });
                                }}
                              >
                                保存
                              </button>
                              <button className="btn sm" onClick={() => setEditingNoteTurnId(null)}>
                                取消
                              </button>
                            </>
                          ) : (
                            <>
                              <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
                                {turn.starNote
                                  ? `★ 批注：${turn.starNote}`
                                  : '★ 已标星（可添加批注，改卡助手会重点审阅）'}
                              </span>
                              <button
                                className="btn sm"
                                onClick={() => {
                                  setNoteDraft(turn.starNote || '');
                                  setEditingNoteTurnId(turn.id);
                                }}
                              >
                                {turn.starNote ? '编辑批注' : '+ 批注'}
                              </button>
                            </>
                          )}
                        </div>
                      )}

                      {isFolded ? (
                        <button
                          className="option-btn"
                          style={{ width: '100%' }}
                          onClick={() =>
                            setUnfoldedFloors((prev) => ({ ...prev, [turn.floor]: true }))
                          }
                        >
                          <span>
                            ▸ 已视觉折叠第 #{turn.floor} 楼（
                            {turn.status?.summary || turn.userMessage.slice(0, 48) || '点击展开'}）
                          </span>
                        </button>
                      ) : (
                        <>
                          {turn.userMessage && <div className="user-quote">{turn.userMessage}</div>}
                          <RpMarkdown
                            className="prose"
                            style={{ fontSize, lineHeight }}
                            text={turn.game}
                          />
                          {turn.panels && turn.panels.length > 0 && (
                            <div className="turn-panels">
                              {turn.panels.map((panel, pi) =>
                                panel.collapsible === false ? (
                                  <div key={panel.key || pi} className="turn-panel">
                                    <div className="turn-panel-summary" style={{ cursor: 'default' }}>
                                      {panel.title}
                                    </div>
                                    <RpMarkdown className="turn-panel-body" text={panel.content} />
                                  </div>
                                ) : (
                                  <details
                                    key={panel.key || pi}
                                    className="turn-panel"
                                    open={!panel.defaultCollapsed}
                                  >
                                    <summary className="turn-panel-summary">{panel.title}</summary>
                                    <RpMarkdown className="turn-panel-body" text={panel.content} />
                                  </details>
                                ),
                              )}
                            </div>
                          )}
                          {turn.comment && (
                            <div className="comment-box">
                              <div className="comment-label">
                                {turn.commentLabel || state?.activePreset?.commentLabel || '💬 导演备注'}
                              </div>
                              <RpMarkdown text={turn.comment} />
                            </div>
                          )}
                          {isLast && turn.options.length > 0 && (
                            <div className="options-list">
                              {turn.options.map((opt, oi) => (
                                <button
                                  key={oi}
                                  className="option-btn"
                                  disabled={busy || sendingChat}
                                  onClick={() => sendToChat(opt)}
                                  title={canSendMessage ? '点击直接发送此选项到对话' : '点击复制此选项'}
                                >
                                  <span>{opt}</span>
                                  <span className="option-arrow">{canSendMessage ? '→' : '复制'}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
                <div ref={readerEndRef} />
              </>
            )}
          </div>
        )}

        {state && tab === 'archive' && (
          <div className="reader-column">
            <div className="panel-section">
              <h3>
                6 维活态导演档案{' '}
                {state?.archiveDraft ? (
                  <span className="tag gold">有待审阅的新草案</span>
                ) : (
                  <span className="tag">当前生效版本</span>
                )}
              </h3>
              <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
                绝不使用 AGY 内置通用压缩。上下文变长时随时可点「1. 生成压缩档案草案」（哪怕在场景中途也能无痕断点）→ 在此审改 → 点「2. 确认压缩并归档」后新开对话即可无缝续写（自动携带新版档案 + 最近 {keepTailDraft} 轮原文）。
              </p>
              <div className="row" style={{ marginBottom: 10 }}>
                {canSendMessage && (
                  <button
                    className="btn"
                    disabled={busy || !camp}
                    onClick={() =>
                      sendToChat('/rp-compact 请按 6 维活态导演档案模板压缩当前上下文，生成草案并提交至侧边栏。')
                    }
                  >
                    1. 生成压缩档案草案
                  </button>
                )}
                <label style={{ fontSize: 12 }}>
                  保留尾部轮数：
                  <input
                    type="number"
                    min={0}
                    max={50}
                    value={keepTailDraft}
                    onChange={(e) => setKeepTailDraft(Number(e.target.value) || 0)}
                    style={{ width: 64, marginLeft: 4 }}
                  />
                </label>
                <label style={{ fontSize: 12 }}>
                  提醒阈值(k)：
                  <input
                    type="number"
                    min={20}
                    max={500}
                    value={warnKDraft}
                    onChange={(e) => setWarnKDraft(Number(e.target.value) || 110)}
                    style={{ width: 72, marginLeft: 4 }}
                  />
                </label>
              </div>
              <textarea
                rows={18}
                value={archiveEditor}
                onChange={(e) => setArchiveEditor(e.target.value)}
                placeholder="在此编辑 6 维活态导演档案..."
              />
              <div className="row" style={{ marginTop: 10, justifyContent: 'space-between' }}>
                <button
                  className="btn"
                  disabled={busy || !camp}
                  onClick={() =>
                    callTool('rp_app_commit_archive', {
                      archiveMarkdown: archiveEditor,
                      advanceArc: false,
                      keepTailTurns: keepTailDraft,
                      warnTokenK: warnKDraft,
                    })
                  }
                >
                  仅保存档案（继续当前对话）
                </button>
                <button
                  className="btn primary"
                  disabled={busy || !camp}
                  onClick={() =>
                    callTool('rp_app_commit_archive', {
                      archiveMarkdown: archiveEditor,
                      advanceArc: true,
                      keepTailTurns: keepTailDraft,
                      warnTokenK: warnKDraft,
                    })
                  }
                >
                  2. 确认压缩并归档（准备新对话续接）
                </button>
              </div>
            </div>
          </div>
        )}

        {state && tab === 'setup' && inspector && (
          <div className="reader-column">
            <div className="panel-section">
              <div className="inspector-header">
                <div className="row">
                  <button className="btn" onClick={() => setInspector(null)}>
                    ← 返回设定
                  </button>
                  <strong style={{ fontSize: 14 }}>
                    {inspector.kind === 'card' && `角色卡：${inspector.data.name}`}
                    {inspector.kind === 'worldbook' && `世界书：${inspector.data.name}`}
                    {inspector.kind === 'preset' && `预设全文：${inspector.data.name}`}
                  </strong>
                </div>
                <input
                  type="text"
                  value={inspectorSearch}
                  onChange={(e) => setInspectorSearch(e.target.value)}
                  placeholder="筛选关键词…"
                  style={{ width: 170 }}
                />
              </div>

              {inspector.kind === 'card' && (() => {
                const c = inspector.data;
                const q = inspectorSearch.trim().toLowerCase();
                const fields: Array<{ key: string; label: string; text: string }> = [
                  { key: 'desc', label: '角色描述 (Description)', text: c.description },
                  { key: 'pers', label: '性格特征 (Personality)', text: c.personality },
                  { key: 'scen', label: '背景与场景 (Scenario)', text: c.scenario },
                  { key: 'sys', label: '卡片系统说明 (System Prompt)', text: c.systemPrompt },
                  { key: 'phi', label: '卡片尾注 (Post-History)', text: c.postHistoryInstructions },
                  { key: 'ex', label: '对话范例 (Message Example)', text: c.messageExample },
                  { key: 'notes', label: '作者备注 (Creator Notes)', text: c.creatorNotes },
                  { key: 'g0', label: '开场白 #1（默认）', text: c.firstMessage },
                  ...c.alternateGreetings.map((g, i) => ({
                    key: `g${i + 1}`,
                    label: `开场白 #${i + 2}`,
                    text: g,
                  })),
                ].filter((f) => f.text?.trim() && (!q || `${f.label}\n${f.text}`.toLowerCase().includes(q)));

                const lore = (c.embeddedLorebook || []).filter(
                  (e) =>
                    !q ||
                    `${e.comment}\n${e.keys.join(' ')}\n${e.content}`.toLowerCase().includes(q),
                );

                return (
                  <>
                    <div className="row" style={{ marginBottom: 10, fontSize: 12, color: 'var(--text-muted)' }}>
                      <span className="tag">文本段落 {fields.length}</span>
                      <span className="tag">内嵌世界书 {(c.embeddedLorebook || []).length} 条</span>
                      {c.tags?.length > 0 && <span className="tag">标签：{c.tags.join(' / ')}</span>}
                    </div>
                    {fields.map((f) => {
                      const isCollapsed = Boolean(collapsedBlocks[`card:${f.key}`]);
                      return (
                        <div key={f.key} className="inspector-section">
                          <div className="inspector-section-head">
                            <button
                              className="module-card-toggle"
                              onClick={() =>
                                setCollapsedBlocks((prev) => ({
                                  ...prev,
                                  [`card:${f.key}`]: !prev[`card:${f.key}`],
                                }))
                              }
                            >
                              <span>{isCollapsed ? '▸' : '▾'} {f.label}</span>
                            </button>
                            <span className="tag">{f.text.length} 字</span>
                          </div>
                          {!isCollapsed && <pre className="inspector-pre">{f.text}</pre>}
                        </div>
                      );
                    })}

                    {lore.length > 0 && (
                      <>
                        <h3 style={{ margin: '14px 0 8px' }}>角色卡内嵌世界书（{lore.length} 条）</h3>
                        {lore.map((entry) => {
                          const bk = `cardlore:${entry.uid}`;
                          const isCollapsed = Boolean(collapsedBlocks[bk]);
                          return (
                            <div key={entry.uid} className="inspector-section">
                              <div className="inspector-section-head">
                                <button
                                  className="module-card-toggle"
                                  onClick={() =>
                                    setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                                  }
                                >
                                  <span>{isCollapsed ? '▸' : '▾'} {entry.comment || `词条 #${entry.uid}`}</span>
                                </button>
                                <div className="row">
                                  <span className={`tag ${entry.constant ? 'gold' : ''}`}>
                                    {entry.constant ? '常驻' : '关键词触发'}
                                  </span>
                                  <span className="tag">{entry.content.length} 字</span>
                                  <input
                                    type="checkbox"
                                    checked={entry.enabled}
                                    disabled={busy}
                                    title="启用/停用此词条"
                                    onChange={(e) => toggleLoreEntry('card', c.id, entry.uid, e.target.checked)}
                                  />
                                </div>
                              </div>
                              {entry.keys.length > 0 && (
                                <div className="key-chips">
                                  {entry.keys.map((k, idx) => (
                                    <span key={idx} className="key-chip">{k}</span>
                                  ))}
                                </div>
                              )}
                              {!isCollapsed && <pre className="inspector-pre">{entry.content}</pre>}
                            </div>
                          );
                        })}
                      </>
                    )}
                  </>
                );
              })()}

              {inspector.kind === 'worldbook' && (() => {
                const wb = inspector.data;
                const q = inspectorSearch.trim().toLowerCase();
                const constantCount = wb.entries.filter((e) => e.constant).length;
                const enabledCount = wb.entries.filter((e) => e.enabled).length;
                const filtered = wb.entries.filter(
                  (e) =>
                    !q ||
                    `${e.comment}\n${e.keys.join(' ')}\n${e.content}`.toLowerCase().includes(q),
                );
                return (
                  <>
                    <div className="row" style={{ marginBottom: 10, justifyContent: 'space-between' }}>
                      <div className="row" style={{ fontSize: 12 }}>
                        <span className="tag">共 {wb.entries.length} 条</span>
                        <span className="tag gold">常驻 {constantCount}</span>
                        <span className="tag">关键词触发 {wb.entries.length - constantCount}</span>
                        <span className="tag">已启用 {enabledCount}</span>
                      </div>
                      <div className="row">
                        <button className="btn sm" onClick={() => setCollapsedBlocks({})}>
                          全部展开
                        </button>
                        <button
                          className="btn sm"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            for (const e of wb.entries) next[`wb:${e.uid}`] = true;
                            setCollapsedBlocks(next);
                          }}
                        >
                          全部收起
                        </button>
                      </div>
                    </div>

                    {filtered.map((entry) => {
                      const bk = `wb:${entry.uid}`;
                      const isCollapsed = Boolean(collapsedBlocks[bk]);
                      return (
                        <div key={entry.uid} className="inspector-section">
                          <div className="inspector-section-head">
                            <button
                              className="module-card-toggle"
                              onClick={() =>
                                setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                              }
                            >
                              <span>{isCollapsed ? '▸' : '▾'} {entry.comment || `词条 #${entry.uid}`}</span>
                            </button>
                            <div className="row">
                              <span className={`tag ${entry.constant ? 'gold' : ''}`}>
                                {entry.constant ? '常驻' : '触发'}
                              </span>
                              <span className="tag">
                                {entry.position} · #{entry.order}
                              </span>
                              <span className="tag">{entry.content.length} 字</span>
                              <input
                                type="checkbox"
                                checked={entry.enabled}
                                disabled={busy}
                                title="启用/停用此词条"
                                onChange={(e) => toggleLoreEntry('worldbook', wb.id, entry.uid, e.target.checked)}
                              />
                            </div>
                          </div>
                          {entry.keys.length > 0 && (
                            <div className="key-chips">
                              {entry.keys.map((k, idx) => (
                                <span key={idx} className="key-chip">{k}</span>
                              ))}
                            </div>
                          )}
                          {!isCollapsed && <pre className="inspector-pre">{entry.content}</pre>}
                        </div>
                      );
                    })}
                    {filtered.length === 0 && (
                      <div className="empty-state">没有匹配「{inspectorSearch}」的词条。</div>
                    )}
                  </>
                );
              })()}

              {inspector.kind === 'preset' && (() => {
                const livePreset =
                  state.presets.find((p) => p.id === inspector.data.id) || state.activePreset;
                const p = inspector.data;
                const modules = livePreset ? livePreset.modules : p.modules;
                const q = inspectorSearch.trim().toLowerCase();
                const coreBlocks = [
                  { key: 'role', label: '预设总纲 / 导演身份 (personaRolePrompt)', text: p.personaRolePrompt },
                  { key: 'theater', label: '正文模式输出契约 (outputContractTheater)', text: p.outputContractTheater },
                  { key: 'chat', label: 'OOC 聊天输出契约 (outputContractChat)', text: p.outputContractChat },
                  ...(p.compactionTemplate
                    ? [{ key: 'compact', label: '预设专属压缩模板 (compactionTemplate)', text: p.compactionTemplate }]
                    : []),
                  ...(p.quickActions?.length
                    ? [
                        {
                          key: 'qa',
                          label: `预设快捷动作 (${p.quickActions.length} 个)`,
                          text: p.quickActions.map((x) => `- [${x.label}] ${x.prompt}`).join('\n'),
                        },
                      ]
                    : []),
                  ...(p.preRules?.length
                    ? [
                        {
                          key: 'pre',
                          label: `声明式预处理规则 (${p.preRules.length} 条)`,
                          text: p.preRules
                            .map((r) => `- (${r.enabled ? 'ON' : 'off'} · ${r.trigger}) ${r.name}: ${r.content}`)
                            .join('\n'),
                        },
                      ]
                    : []),
                  ...(p.postExtractTags?.length || p.postRegex?.length || p.processorFile
                    ? [
                        {
                          key: 'post',
                          label: '后处理与伴生脚本配置',
                          text: [
                            p.processorFile ? `伴生脚本：data/presets/${p.processorFile}` : '',
                            p.postExtractTags?.length
                              ? `标签抽取：${p.postExtractTags.map((t) => `<${t.tag}> → ${t.title}`).join('，')}`
                              : '',
                            p.postRegex?.length
                              ? `后处理正则：${p.postRegex.length} 条`
                              : '',
                          ]
                            .filter(Boolean)
                            .join('\n'),
                        },
                      ]
                    : []),
                ].filter((b) => b.text?.trim() && (!q || `${b.label}\n${b.text}`.toLowerCase().includes(q)));

                const filteredMods = modules.filter(
                  (m) => !q || `${m.name}\n${m.category}\n${m.content}`.toLowerCase().includes(q),
                );
                return (
                  <>
                    <div className="row" style={{ marginBottom: 10, justifyContent: 'space-between' }}>
                      <div className="row">
                        <span className="tag">总模块 {modules.length}</span>
                        <span className="tag gold">已启用 {modules.filter((m) => m.enabled).length}</span>
                        <span className="tag">
                          已启用总字数{' '}
                          {modules.filter((m) => m.enabled).reduce((s, m) => s + m.content.length, 0)} 字
                        </span>
                      </div>
                      <div className="row">
                        <button className="btn sm" onClick={() => setCollapsedBlocks({})}>
                          全部展开
                        </button>
                        <button
                          className="btn sm"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            for (const b of coreBlocks) next[`pcore:${b.key}`] = true;
                            for (const m of modules) next[`pmod:${m.id}`] = true;
                            setCollapsedBlocks(next);
                          }}
                        >
                          全部收起
                        </button>
                      </div>
                    </div>

                    {coreBlocks.map((b) => {
                      const bk = `pcore:${b.key}`;
                      const isCollapsed = Boolean(collapsedBlocks[bk]);
                      return (
                        <div key={b.key} className="inspector-section">
                          <div className="inspector-section-head">
                            <button
                              className="module-card-toggle"
                              onClick={() =>
                                setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                              }
                            >
                              <span>{isCollapsed ? '▸' : '▾'} {b.label}</span>
                            </button>
                            <span className="tag">{b.text.length} 字</span>
                          </div>
                          {!isCollapsed && <pre className="inspector-pre">{b.text}</pre>}
                        </div>
                      );
                    })}

                    <h3 style={{ margin: '14px 0 8px' }}>预设模块明细（{filteredMods.length} 个）</h3>
                    {filteredMods.map((m) => {
                      const bk = `pmod:${m.id}`;
                      const isCollapsed = Boolean(collapsedBlocks[bk]);
                      return (
                        <div key={m.id} className="inspector-section">
                          <div className="inspector-section-head">
                            <button
                              className="module-card-toggle"
                              onClick={() =>
                                setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                              }
                            >
                              <span>{isCollapsed ? '▸' : '▾'} {m.name}</span>
                            </button>
                            <div className="row">
                              <span className="tag">
                                {m.category} · {m.placement === 'tail' ? '尾注' : '常驻'}
                              </span>
                              <span className="tag">{m.content.length} 字</span>
                              <input
                                type="checkbox"
                                checked={m.enabled}
                                disabled={busy}
                                title="启用/停用此模块"
                                onChange={(e) =>
                                  callTool('rp_app_update_campaign', {
                                    action: 'toggle_module',
                                    presetId: p.id,
                                    moduleId: m.id,
                                    moduleEnabled: e.target.checked,
                                  })
                                }
                              />
                            </div>
                          </div>
                          {!isCollapsed && <pre className="inspector-pre">{m.content}</pre>}
                        </div>
                      );
                    })}
                  </>
                );
              })()}
            </div>
          </div>
        )}

        {state && tab === 'setup' && !inspector && (
          <div className="reader-column">
            {camp && (
              <div className="panel-section">
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                  <h3 style={{ margin: 0 }}>当前激活剧目概览</h3>
                  <button className="btn primary" onClick={() => setTab('reader')}>
                    前往「阅读」查看开场白 →
                  </button>
                </div>
                <div style={{ fontSize: 12.5, lineHeight: 1.8 }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
                    <div>
                      <strong>角色卡：</strong>
                      {state?.activeCard?.name || camp.cardId}{' '}
                      {state?.activeCard && (
                        <span className="tag">
                          共 {1 + state.activeCard.alternateGreetings.length} 个开场白
                        </span>
                      )}
                    </div>
                    <button
                      className="btn sm"
                      disabled={inspectorLoading}
                      onClick={() => openInspector('card', camp.cardId)}
                    >
                      查看角色卡内容
                    </button>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4, flexWrap: 'wrap' }}>
                    <div className="row">
                      <strong>当前预设：</strong>
                      {state?.presets && state.presets.length > 0 ? (
                        <select
                          disabled={busy}
                          value={state?.activePreset?.id || ''}
                          onChange={(e) => {
                            if (e.target.value) {
                              callTool('rp_app_update_campaign', {
                                action: 'switch_preset',
                                presetId: e.target.value,
                              });
                            }
                          }}
                          title="在已导入/移植的原生预设间自由切换（保留各预设模块开关）"
                        >
                          {state.presets.map((pr) => (
                            <option key={pr.id} value={pr.id}>
                              {pr.name}（{pr.modules.filter((m) => m.enabled).length}/{pr.modules.length}）
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span>未选择预设</span>
                      )}
                      {state?.activePreset?.processorFile && (
                        <span className="tag gold" title={`伴生脚本：${state.activePreset.processorFile}`}>
                          ⚙ 含处理器
                        </span>
                      )}
                    </div>
                    {state?.activePreset && (
                      <div className="row">
                        <button
                          className="btn sm"
                          disabled={inspectorLoading}
                          onClick={() => openInspector('preset', state.activePreset?.id)}
                        >
                          查看预设全文
                        </button>
                        {state.presets.length > 1 && (
                          <button
                            className={`btn sm ${confirmKey === `preset:${state.activePreset.id}` ? 'danger' : ''}`}
                            disabled={busy}
                            title="仅删除 AgyTavern 内保存的该预设副本，不影响 SillyTavern 原文件"
                            onClick={() =>
                              requestConfirm(`preset:${state.activePreset!.id}`, () =>
                                callTool('rp_app_update_campaign', {
                                  action: 'delete_preset',
                                  presetId: state.activePreset?.id,
                                }),
                              )
                            }
                          >
                            {confirmKey === `preset:${state.activePreset.id}` ? '确认移除？' : '移除'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <strong>已挂载世界书（{camp.activeWorldbookIds.length} 本）：</strong>
                    {state?.worldbooks && state.worldbooks.length > 0 ? (
                      <div className="module-stack" style={{ marginTop: 6 }}>
                        {state.worldbooks.map((w) => {
                          const attached = camp.activeWorldbookIds.includes(w.id);
                          return (
                            <div key={w.id} className="module-card">
                              <div className="module-card-head">
                                <span style={{ minWidth: 0, flex: 1 }}>
                                  <strong>{w.name}</strong>
                                  <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>
                                    {w.entryCount} 条词条 · {attached ? '已挂载到本剧目' : '未挂载'}
                                  </span>
                                </span>
                                <div className="row">
                                  <button
                                    className="btn sm"
                                    disabled={inspectorLoading}
                                    onClick={() => openInspector('worldbook', w.id)}
                                  >
                                    查看词条
                                  </button>
                                  <button
                                    className={`btn sm ${confirmKey === `wb:${w.id}` ? 'danger' : ''}`}
                                    disabled={busy}
                                    title="仅删除 AgyTavern 内导入的副本，不影响 SillyTavern 原文件"
                                    onClick={() =>
                                      requestConfirm(`wb:${w.id}`, () =>
                                        callTool('rp_app_update_campaign', {
                                          action: 'delete_worldbook',
                                          worldbookId: w.id,
                                        }),
                                      )
                                    }
                                  >
                                    {confirmKey === `wb:${w.id}` ? '确认移除？' : '移除'}
                                  </button>
                                  <input
                                    type="checkbox"
                                    checked={attached}
                                    disabled={busy}
                                    title="挂载/取消挂载到当前剧目"
                                    onChange={(e) =>
                                      callTool('rp_app_update_campaign', {
                                        action: 'toggle_worldbook',
                                        worldbookId: w.id,
                                        attached: e.target.checked,
                                      })
                                    }
                                  />
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <span style={{ color: 'var(--text-muted)' }}> 暂无外挂世界书（角色卡内嵌词条会自动生效）</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="panel-section">
              <h3>角色卡与存档剧目（按角色卡分类）</h3>
              {campaignsByCard.length > 0 ? (
                campaignsByCard.map((group) => (
                  <div key={group.cardId} className="card-group-box">
                    <div className="card-group-head">
                      <div>
                        <strong>{group.cardName}</strong>{' '}
                        {typeof group.greetingsCount === 'number' && (
                          <span className="tag">{group.greetingsCount} 开场白</span>
                        )}{' '}
                        {typeof group.embeddedLoreCount === 'number' && group.embeddedLoreCount > 0 && (
                          <span className="tag">内嵌世界书 {group.embeddedLoreCount}</span>
                        )}
                      </div>
                      <div className="row">
                        {group.cardId !== '__unknown__' && (
                          <button
                            className="btn sm"
                            disabled={inspectorLoading}
                            onClick={() => openInspector('card', group.cardId)}
                          >
                            查看角色卡
                          </button>
                        )}
                        {group.cardId !== '__unknown__' && (
                          <button
                            className="btn sm primary"
                            disabled={busy}
                            onClick={() => {
                              if (camp && camp.cardId === group.cardId) {
                                callTool('rp_app_update_campaign', { action: 'new_run' });
                              } else {
                                callTool('rp_app_update_campaign', {
                                  action: 'create',
                                  cardId: group.cardId,
                                  name: `${group.cardName} #${group.runs.length + 1}`,
                                });
                              }
                            }}
                          >
                            + 新开一局
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="card-run-list">
                      {group.runs.length > 0 ? (
                        group.runs.map((run) => {
                          const isCurrent = camp?.id === run.id;
                          return (
                            <div
                              key={run.id}
                              className={`card-run-row ${isCurrent ? 'active' : ''}`}
                            >
                              <div className="row" style={{ minWidth: 0, flex: 1 }}>
                                <span
                                  style={{
                                    fontWeight: isCurrent ? 600 : 400,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {run.name}
                                </span>
                                <span className="tag">
                                  {(run.compactionCount || 0) > 0
                                    ? `已压缩 ${run.compactionCount} 次`
                                    : `第 ${run.arcNumber} 段`}
                                </span>
                                {isCurrent && <span className="tag gold">当前</span>}
                              </div>
                              <div className="row">
                                {!isCurrent && (
                                  <button
                                    className="btn sm"
                                    disabled={busy}
                                    onClick={() =>
                                      callTool('rp_app_update_campaign', {
                                        action: 'switch',
                                        campaignId: run.id,
                                      })
                                    }
                                  >
                                    切换
                                  </button>
                                )}
                                {(state?.campaigns.length || 0) > 1 && (
                                  <button
                                    className={`btn sm ${confirmKey === `camp:${run.id}` ? 'danger' : ''}`}
                                    disabled={busy}
                                    onClick={() =>
                                      requestConfirm(`camp:${run.id}`, () =>
                                        callTool('rp_app_update_campaign', {
                                          action: 'delete_campaign',
                                          campaignId: run.id,
                                        }),
                                      )
                                    }
                                  >
                                    {confirmKey === `camp:${run.id}` ? '确认删除？' : '删除'}
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '4px 6px' }}>
                          暂无存档，点右上角「+ 新开一局」创建。
                        </div>
                      )}
                    </div>
                  </div>
                ))
              ) : (
                <div className="empty-state" style={{ padding: '16px 0' }}>
                  暂无已导入角色卡，请在下方从 SillyTavern 导入。
                </div>
              )}
            </div>

            <div className="panel-section">
              <h3>当前剧目玩家设定与导演注释</h3>
              <div className="row" style={{ marginBottom: 10 }}>
                <input
                  type="text"
                  value={userNameDraft}
                  onChange={(e) => setUserNameDraft(e.target.value)}
                  placeholder="玩家称呼 {{user}}"
                  style={{ width: 150 }}
                />
                <button
                  className="btn primary"
                  disabled={busy || !camp}
                  onClick={() =>
                    callTool('rp_app_update_campaign', {
                      action: 'update',
                      userName: userNameDraft,
                      userPersona: userPersonaDraft,
                      authorsNote: authorsNoteDraft,
                      keepTailTurns: keepTailDraft,
                      warnTokenK: warnKDraft,
                    })
                  }
                >
                  保存玩家与注释设置
                </button>
              </div>
              <textarea
                rows={3}
                value={userPersonaDraft}
                onChange={(e) => setUserPersonaDraft(e.target.value)}
                placeholder="玩家人设描述（可选，写入 SessionStart 静态段）"
                style={{ marginBottom: 8 }}
              />
              <textarea
                rows={2}
                value={authorsNoteDraft}
                onChange={(e) => setAuthorsNoteDraft(e.target.value)}
                placeholder="导演注释 Author's Note（挂在每轮末尾，不破前缀缓存）"
              />
            </div>

            {state?.activePreset && (
              <div className="panel-section">
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                  <h3 style={{ margin: 0 }}>当前预设模块：{state.activePreset.name}</h3>
                  <button
                    className="btn sm"
                    disabled={inspectorLoading}
                    onClick={() => openInspector('preset', state.activePreset?.id)}
                  >
                    查看总纲 / 全部模块
                  </button>
                </div>
                <div className="module-stack">
                  {state.activePreset.modules.map((m) => {
                    const isOpen = Boolean(expandedModules[m.id]);
                    return (
                      <div key={m.id} className="module-card">
                        <div className="module-card-head">
                          <button
                            className="module-card-toggle"
                            onClick={() =>
                              setExpandedModules((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                            }
                            title="点击展开/收起模块完整内容"
                          >
                            <span>{isOpen ? '▾' : '▸'}</span>
                            <span>
                              <strong>{m.name}</strong>
                              <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>
                                {m.category}
                                {m.radioGroup ? ` · 单选互斥(${m.radioGroup})` : ''} ·{' '}
                                {m.placement === 'tail' ? '尾注' : '常驻'} · {m.content.length} 字
                              </span>
                            </span>
                          </button>
                          <input
                            type="checkbox"
                            checked={m.enabled}
                            disabled={busy}
                            title="启用/停用此模块"
                            onChange={(e) =>
                              callTool('rp_app_update_campaign', {
                                action: 'toggle_module',
                                presetId: state.activePreset?.id,
                                moduleId: m.id,
                                moduleEnabled: e.target.checked,
                              })
                            }
                          />
                        </div>
                        {isOpen && <pre className="inspector-pre">{m.content}</pre>}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="panel-section">
              <h3>从 SillyTavern 一键只读导入（{state?.stCatalog?.stRoot || '未挂载'}）</h3>
              {state?.stCatalog?.stRoot ? (
                <>
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                    预设（OpenAI Settings）：简单预设可一键导入；含 EJS / 复杂脚本的预设建议切到 <code>rp-studio-editor</code> 运行 <code>/port-preset</code> 精译移植
                  </p>
                  <div className="import-list" style={{ marginBottom: 12 }}>
                    {state.stCatalog.presets.map((p) => (
                      <div key={p.relPath} className="import-row">
                        <span>{p.name}</span>
                        <button
                          className="btn"
                          disabled={busy}
                          onClick={() =>
                            callTool('rp_app_import_st', { kind: 'preset', relPath: p.relPath })
                          }
                        >
                          导入并激活
                        </button>
                      </div>
                    ))}
                  </div>

                  <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                    角色卡（characters）：导入并自动创建剧目
                  </p>
                  <div className="import-list" style={{ marginBottom: 12 }}>
                    {state.stCatalog.cards.map((c) => {
                      const base = c.name.replace(/\.(png|json)$/i, '');
                      const isActive =
                        Boolean(state.activeCard?.name) &&
                        (state.activeCard?.name === base ||
                          base.includes(state.activeCard?.name || '') ||
                          (state.activeCard?.name || '').includes(base));
                      return (
                        <div key={c.relPath} className="import-row">
                          <span>
                            {c.name}{' '}
                            {isActive && <span className="tag gold">✓ 当前激活</span>}
                          </span>
                          <button
                            className="btn"
                            disabled={busy}
                            onClick={() =>
                              callTool('rp_app_import_st', {
                                kind: 'card',
                                relPath: c.relPath,
                                createCampaignIfCard: true,
                              })
                            }
                          >
                            {isActive ? '重新导入新局' : '导入开局'}
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                    世界书（worlds）：导入并自动挂载到当前剧目
                  </p>
                  <div className="import-list">
                    {state.stCatalog.worldbooks.map((w) => {
                      const base = w.name.replace(/\.json$/i, '');
                      const matchedWb = state.worldbooks.find(
                        (item) =>
                          item.name === base ||
                          item.id.includes(base.slice(0, 12)) ||
                          base.includes(item.name),
                      );
                      const isMounted = Boolean(
                        matchedWb && camp?.activeWorldbookIds.includes(matchedWb.id),
                      );
                      return (
                        <div key={w.relPath} className="import-row">
                          <span>
                            {w.name}{' '}
                            {isMounted && <span className="tag gold">✓ 已挂载</span>}
                          </span>
                          <div className="row">
                            {isMounted && matchedWb && (
                              <button
                                className="btn sm"
                                disabled={busy}
                                onClick={() =>
                                  callTool('rp_app_update_campaign', {
                                    action: 'toggle_worldbook',
                                    worldbookId: matchedWb.id,
                                    attached: false,
                                  })
                                }
                              >
                                取消挂载
                              </button>
                            )}
                            <button
                              className="btn sm"
                              disabled={busy}
                              onClick={() =>
                                callTool('rp_app_import_st', { kind: 'worldbook', relPath: w.relPath })
                              }
                            >
                              {isMounted ? '重新导入' : '导入挂载'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  未检测到只读 SillyTavern 目录（容器内默认挂载 <code>/mnt/st-data</code>）。
                </p>
              )}
            </div>
          </div>
        )}

        {state && tab === 'logs' && (
          <div className="reader-column">
            <div className="panel-section">
              <h3>
                历史压缩归档日志（共 {state?.totalFloorCount || 0} 楼，支持模型原生{' '}
                <code>rp_recall_floors</code> 闪回）
              </h3>
              <input
                type="text"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder="筛选历史归档楼层关键词..."
                style={{ width: '100%', marginBottom: 10 }}
              />
              {(state?.archivedTurnsPreview || [])
                .filter(
                  (t) =>
                    !logSearch.trim() ||
                    `${t.userMessage}\n${t.game}\n${t.comment}\n${t.starNote || ''}`
                      .toLowerCase()
                      .includes(logSearch.trim().toLowerCase()),
                )
                .map((t) => (
                  <div
                    key={t.id}
                    className={`floor-card ${t.mode === 'chat' ? 'ooc-floor' : ''} ${
                      t.starred ? 'starred-floor' : ''
                    }`}
                    style={{ marginBottom: 10 }}
                  >
                    <div className="floor-header">
                      <span className="tag gold">
                        第 {t.arc} 段 · #{t.floor} {t.starred ? '★' : ''}
                      </span>
                      <span>{t.timestamp.slice(0, 16)}</span>
                    </div>
                    {t.starNote && (
                      <div className="star-note-row">
                        <span>★ 批注：{t.starNote}</span>
                      </div>
                    )}
                    {t.userMessage && <div className="user-quote">{t.userMessage}</div>}
                    <RpMarkdown
                      className="prose"
                      style={{ fontSize: 13, lineHeight: 1.65 }}
                      text={t.game}
                    />
                    {t.panels && t.panels.length > 0 && (
                      <div className="turn-panels">
                        {t.panels.map((panel, pi) => (
                          <details key={panel.key || pi} className="turn-panel">
                            <summary className="turn-panel-summary">{panel.title}</summary>
                            <RpMarkdown className="turn-panel-body" text={panel.content} />
                          </details>
                        ))}
                      </div>
                    )}
                    {t.comment && (
                      <div className="comment-box">
                        <div className="comment-label">
                          {t.commentLabel || state?.activePreset?.commentLabel || '💬 导演备注'}
                        </div>
                        <RpMarkdown text={t.comment} />
                      </div>
                    )}
                  </div>
                ))}
              {(!state?.archivedTurnsPreview || state.archivedTurnsPreview.length === 0) && (
                <div className="empty-state">尚未执行过压缩归档，暂无已归档的历史楼层。</div>
              )}
            </div>
          </div>
        )}
        </div>

        {tab === 'reader' && unreadFloorNum !== null && (
          <button
            className="new-floor-pill"
            onClick={() => {
              const target = `floor-${unreadFloorNum}`;
              setUnreadFloorNum(null);
              jumpToNavKey(target);
            }}
          >
            ↓ 新楼 #{unreadFloorNum}
          </button>
        )}

        {showFloorRail && (
          <nav className="floor-rail" aria-label="楼层快速导航">
            <button
              className="rail-step-btn"
              disabled={activeNavIdx <= 0}
              title="上一楼（Alt+↑）"
              onClick={() => {
                const prev = navItems[Math.max(0, activeNavIdx - 1)];
                if (prev) jumpToNavKey(prev.key);
              }}
            >
              ↑
            </button>
            <div className="floor-rail-list" onMouseLeave={() => setHoveredDot(null)}>
              {navItems.map((item) => {
                const isActive = item.key === currentActiveKey;
                const dotClasses = [
                  'rail-dot',
                  item.kind === 'opening' ? 'opening' : '',
                  item.kind === 'ooc' ? 'ooc' : '',
                  item.starred ? 'starred' : '',
                  item.folded ? 'folded' : '',
                  isActive ? 'active' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <button
                    key={item.key}
                    ref={(el) => {
                      railDotElsRef.current[item.key] = el;
                    }}
                    className="rail-dot-btn"
                    aria-label={`跳转到 ${item.label}`}
                    onClick={() => jumpToNavKey(item.key)}
                    onMouseEnter={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setHoveredDot({
                        key: item.key,
                        label: item.label,
                        badge: item.badge,
                        preview: item.preview,
                        y: rect.top + rect.height / 2,
                      });
                    }}
                  >
                    <span className={dotClasses} />
                  </button>
                );
              })}
            </div>
            <button
              className="rail-step-btn"
              disabled={activeNavIdx < 0 || activeNavIdx >= navItems.length - 1}
              title="下一楼（Alt+↓）"
              onClick={() => {
                const next = navItems[Math.min(navItems.length - 1, activeNavIdx + 1)];
                if (next) jumpToNavKey(next.key);
              }}
            >
              ↓
            </button>
          </nav>
        )}

        {showFloorRail && hoveredDot && (
          <div
            className="rail-tooltip"
            style={{
              top: `${Math.max(88, Math.min(window.innerHeight - 54, hoveredDot.y))}px`,
            }}
          >
            <div className="rail-tooltip-head">
              <span>{hoveredDot.label}</span>
              {hoveredDot.badge && (
                <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>
                  {hoveredDot.badge}
                </span>
              )}
            </div>
            {hoveredDot.preview && <div className="rail-tooltip-body">{hoveredDot.preview}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<AgyTavernApp />);
