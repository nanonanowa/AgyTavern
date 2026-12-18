import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import './styles.css';
import { RpMarkdown } from './markdown';
import { SetupTab } from './SetupTab';
import { LogsTab } from './LogsTab';
import {
  buildRailEntries,
  formatRailItemClock,
  type RailGroupEntry,
  type RailNavItem,
} from './rail-groups';
import {
  isStudioState,
  substituteGreetingMacros,
  type FullCardAsset,
  type FullPresetAsset,
  type FullWorldbookAsset,
  type InspectorState,
  type McpToolResult,
  type StudioState,
  type TabKey,
  type ToastMsg,
} from './ui-types';

function AgyTavernApp() {
  const appRef = useRef<App | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const floorElsRef = useRef<Record<string, HTMLDivElement | null>>({});
  const railDotElsRef = useRef<Record<string, HTMLButtonElement | null>>({});
  const readerEndRef = useRef<HTMLDivElement | null>(null);
  const readerSearchInputRef = useRef<HTMLInputElement | null>(null);
  const typographyPopoverRef = useRef<HTMLDivElement | null>(null);
  const lorePopoverRef = useRef<HTMLDivElement | null>(null);
  const prevFloorCtxRef = useRef({ campId: '', timelineId: '', count: 0, lastId: '' });
  const didInitialBottomScrollRef = useRef('');
  const floorRailRef = useRef<HTMLElement | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const confirmTimerRef = useRef<number | undefined>(undefined);
  const railHideTimerRef = useRef<number | undefined>(undefined);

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
  const [userNameDraft, setUserNameDraft] = useState('User');
  const [userPersonaDraft, setUserPersonaDraft] = useState('');
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState('');
  const [keepTailDraft, setKeepTailDraft] = useState(15);
  const [warnKDraft, setWarnKDraft] = useState(110);
  const [unfoldedFloors, setUnfoldedFloors] = useState<Record<number, boolean>>({});
  const [floorRevIdx, setFloorRevIdx] = useState<Record<string, number>>({});
  const [collapsedPriorArcs, setCollapsedPriorArcs] = useState<Record<number, boolean>>({});
  const [activeNavKey, setActiveNavKey] = useState<string>('');
  const [flashNavKey, setFlashNavKey] = useState<string>('');
  const [hoveredRail, setHoveredRail] = useState<
    | { kind: 'single'; item: RailNavItem; y: number; rightPx: number }
    | { kind: 'group'; group: RailGroupEntry; y: number; rightPx: number }
    | null
  >(null);

  // Reader polish state
  const [typographyOpen, setTypographyOpen] = useState(false);
  const [lorePopoverOpen, setLorePopoverOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [readerSearch, setReaderSearch] = useState('');
  const [readerStarredOnly, setReaderStarredOnly] = useState(false);

  // Setup & inspector state
  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>({});
  const [inspector, setInspector] = useState<InspectorState | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [inspectorSearch, setInspectorSearch] = useState('');
  const [collapsedBlocks, setCollapsedBlocks] = useState<Record<string, boolean>>({});

  const syncSigRef = useRef('');
  const hasStateRef = useRef(false);
  // Per-iframe isolated view context (prevents cross-tab branch clobbering across Antigravity's LRU aux_pane frames)
  const viewCtxRef = useRef<{ campaignId: string; branchId: string }>({
    campaignId: '',
    branchId: '',
  });
  const mountedAtRef = useRef<number>(Date.now());
  const becameVisibleAtRef = useRef<number>(Date.now());
  const userPinnedBranchRef = useRef<boolean>(false);
  const lastSeenTurnAtRef = useRef<string>('');
  const lastSeenForkAtRef = useRef<string>('');
  const lastSeenBeaconAtRef = useRef<string>('');
  const snappingRef = useRef<boolean>(false);

  const showToast = useCallback((text: string, kind: 'info' | 'ok' | 'error' = 'info') => {
    setToast({ text, kind });
  }, []);

  useEffect(() => {
    if (!toast || toast.kind === 'error') return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Close Aa / Lore popovers on outside click or Escape
  useEffect(() => {
    if (!typographyOpen && !lorePopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (typographyOpen && typographyPopoverRef.current && !typographyPopoverRef.current.contains(target)) {
        setTypographyOpen(false);
      }
      if (lorePopoverOpen && lorePopoverRef.current && !lorePopoverRef.current.contains(target)) {
        setLorePopoverOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTypographyOpen(false);
        setLorePopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [typographyOpen, lorePopoverOpen]);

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

  const applyIncomingState = useCallback(
    (next: unknown, isPoll = false) => {
      if (!isStudioState(next)) return;
      hasStateRef.current = true;
      setLoadPhase('ready');

      const nextCampId = next.activeCampaign?.id || '';
      const nextBranchId = next.activeBranch?.id || '';

      // Helper to snap ONLY this currently visible iframe to a newly focused branch
      const snapThisIframeTo = (
        targetCampId: string,
        targetBranchId: string,
        toastMsg?: string,
      ) => {
        const app = appRef.current;
        if (!app || snappingRef.current) return;
        snappingRef.current = true;
        viewCtxRef.current = { campaignId: targetCampId, branchId: targetBranchId };
        app
          .callServerTool({
            name: 'rp_app_get_state',
            arguments: {
              ...(targetCampId ? { campaignId: targetCampId } : {}),
              ...(targetBranchId ? { branchId: targetBranchId } : {}),
            },
          })
          .then((res) => {
            const sc = (res as McpToolResult)?.structuredContent;
            if (isStudioState(sc)) {
              applyIncomingState(sc, false);
              if (toastMsg) showToast(toastMsg, 'info');
            }
          })
          .catch(() => {
            // ignore transient snap errors
          })
          .finally(() => {
            snappingRef.current = false;
          });
      };

      if (!isPoll) {
        viewCtxRef.current = { campaignId: nextCampId, branchId: nextBranchId };
        if (next.liveTurnEvent?.updatedAt && !lastSeenTurnAtRef.current) {
          lastSeenTurnAtRef.current = next.liveTurnEvent.updatedAt;
        }
        if (next.freshForkEvent?.updatedAt && !lastSeenForkAtRef.current) {
          lastSeenForkAtRef.current = next.freshForkEvent.updatedAt;
        }
        if (next.turnBeaconEvent?.updatedAt && !lastSeenBeaconAtRef.current) {
          lastSeenBeaconAtRef.current = next.turnBeaconEvent.updatedAt;
        }
      } else if (document.visibilityState === 'visible') {
        const curView = viewCtxRef.current;
        const becameVisAt = becameVisibleAtRef.current;

        // Layer 3a: Live PreInvocation turn sent inside THIS currently visible conversation
        // (15s window covers switching to a 0-turn conversation of another card right before opening side pane)
        if (
          next.liveTurnEvent?.updatedAt &&
          next.liveTurnEvent.updatedAt !== lastSeenTurnAtRef.current
        ) {
          lastSeenTurnAtRef.current = next.liveTurnEvent.updatedAt;
          const evMs = Date.parse(next.liveTurnEvent.updatedAt);
          if (
            Number.isFinite(evMs) &&
            evMs >= becameVisAt - 15_000 &&
            (next.liveTurnEvent.branchId !== curView.branchId ||
              next.liveTurnEvent.campaignId !== curView.campaignId)
          ) {
            snapThisIframeTo(next.liveTurnEvent.campaignId, next.liveTurnEvent.branchId);
            return;
          }
        }

        // Layer 3b: Brand-new Fork discovered right after clicking Fork
        if (
          next.freshForkEvent?.updatedAt &&
          next.freshForkEvent.updatedAt !== lastSeenForkAtRef.current
        ) {
          lastSeenForkAtRef.current = next.freshForkEvent.updatedAt;
          const evMs = Date.parse(next.freshForkEvent.updatedAt);
          const isFreshFrame =
            Date.now() - mountedAtRef.current < 30_000 && !userPinnedBranchRef.current;
          const happenedWhileVisible = Number.isFinite(evMs) && evMs >= becameVisAt - 500;
          if (
            (isFreshFrame || happenedWhileVisible) &&
            (next.freshForkEvent.branchId !== curView.branchId ||
              next.freshForkEvent.campaignId !== curView.campaignId)
          ) {
            const lbl = next.freshForkEvent.label ? `「${next.freshForkEvent.label}」` : '';
            snapThisIframeTo(
              next.freshForkEvent.campaignId,
              next.freshForkEvent.branchId,
              `🌿 已自动切至新分支${lbl}`,
            );
            return;
          }
        }

        // Layer 2: Trajectory turn-bar mount/reveal beacon (works across restarts, cached tabs & >5 conversations)
        // Cross-campaign beacons ALWAYS switch card/campaign; same-campaign inCurrentArc guards against scroll-up snaps.
        if (
          next.turnBeaconEvent?.updatedAt &&
          next.turnBeaconEvent.updatedAt !== lastSeenBeaconAtRef.current
        ) {
          lastSeenBeaconAtRef.current = next.turnBeaconEvent.updatedAt;
          const evMs = Date.parse(next.turnBeaconEvent.updatedAt);
          const isDifferentCampaign = next.turnBeaconEvent.campaignId !== curView.campaignId;
          const isDifferentBranch = next.turnBeaconEvent.branchId !== curView.branchId;
          const blockedBySameArcScrollUp =
            !isDifferentCampaign && Boolean(next.turnBeaconEvent.inCurrentArc);
          if (
            Number.isFinite(evMs) &&
            evMs >= becameVisAt - 15_000 &&
            !blockedBySameArcScrollUp &&
            (isDifferentCampaign || isDifferentBranch)
          ) {
            snapThisIframeTo(next.turnBeaconEvent.campaignId, next.turnBeaconEvent.branchId);
            return;
          }
        }
      }

      const turns = next.currentArcTurns || [];
      const sig = JSON.stringify({
        camp: nextCampId,
        cardId: next.activeCampaign?.cardId || '',
        activeCardId: next.activeCard?.id || '',
        arc: next.activeCampaign?.arcNumber,
        mode: next.activeCampaign?.mode,
        greeting: next.activeCampaign?.greetingIndex,
        wbIds: next.activeCampaign?.activeWorldbookIds,
        personaId: next.activeCampaign?.personaId || '',
        loreScanDepth: next.activeCampaign?.loreScanDepth,
        loreMaxRecursion: next.activeCampaign?.loreMaxRecursion,
        injectTasteAnchors: next.activeCampaign?.injectTasteAnchors,
        keepTailTurns: next.activeCampaign?.keepTailTurns,
        warnTokenK: next.activeCampaign?.warnTokenK,
        pinnedTl: next.activeCampaign?.pinnedTimelineId || '',
        activeTl: next.activeTimelineId || '',
        activeBr: nextBranchId,
        activeBrLabel: next.activeBranch?.label || '',
        liveTurnBr: next.liveTurnEvent?.branchId || '',
        branchSort: next.config?.branchSortOrder || 'recent',
        cardSort: next.config?.cardSortOrder || 'recent',
        legacyCompact: Boolean(next.config?.enableLegacyManualCompact),
        campsSig: (next.campaigns || [])
          .map((c) => `${c.id}:${c.lastActiveAt || c.updatedAt || ''}`)
          .join(','),
        branchesSig: (next.branches || [])
          .map(
            (b) =>
              `${b.id}:${b.label}:${b.turnCount}:${b.lastFloor}:${b.lastActiveAt}:${b.hasDraft ? 1 : 0}:${b.isActive ? 1 : 0}:${b.isPendingNext ? 1 : 0}`,
          )
          .join(','),
        timelines: (next.timelines || []).map(
          (t) => `${t.conversationId}:${t.committedCount}:${t.lastFloor}`,
        ),
        storedArc: next.storedArcTurnCount || 0,
        priorLen: next.priorArcTurns?.length || 0,
        sessionsLen: next.campaignSessions?.length || 0,
        floors: next.totalFloorCount,
        turnSig: [...(next.priorArcTurns || []), ...turns]
          .map(
            (t) =>
              `${t.id}:${t.starred ? 1 : 0}:${t.folded ? 1 : 0}:${t.starNote?.length || 0}:${t.game?.length || 0}:${t.revisionNumber || 1}:${t.previousRevisions?.length || 0}`,
          )
          .join(','),
        fontSize: next.config?.fontSizePx,
        lineHeight: next.config?.lineHeight,
        readerWidthPx: next.config?.readerWidthPx,
        showCommentByDefault: next.config?.showCommentByDefault,
        showStatusBadge: next.config?.showStatusBadge,
        outputMode: next.config?.outputMode || 'chat_inline',
        showLoreTriggerNotice: Boolean(next.config?.showLoreTriggerNotice),
        draftLen: next.archiveDraft?.length || 0,
        archLen: next.archive?.length || 0,
        cards: next.cards?.length || 0,
        activeAvatar: Boolean(next.activeCard?.avatarDataUrl),
        wbs: next.worldbooks?.length || 0,
        presets: next.presets?.length || 0,
        activePreset: next.activePreset?.id,
        enabledMods: next.activePreset?.modules?.filter((m) => m.enabled).length || 0,
        varsLen: Object.keys(next.campaignVars || {}).length,
        realTok: next.liveTelemetry?.realContextTokens || 0,
        userTurns: next.liveTelemetry?.totalUserTurns || 0,
        triggeredLore: next.triggeredLore?.length || 0,
        personas: (next.personas || []).map((p) => `${p.id}:${p.updatedAt}`).join(','),
        archiveSnapshots: next.archiveSnapshots?.length || 0,
        tasteGlobal: next.tasteAnchors?.global?.length || 0,
        tasteCamp: next.tasteAnchors?.campaign?.length || 0,
        dataWarnings: next.dataWarnings?.length || 0,
      });
      if (isPoll && sig === syncSigRef.current) return;
      syncSigRef.current = sig;
      setState(next);
      if (!isPoll) {
        if (next.focusTab) {
          const ft = next.focusTab as string;
          setTab(ft === 'reader' || ft === 'setup' || ft === 'logs' ? ft : 'setup');
        }
        if (next.toast) showToast(next.toast, 'ok');
        if (next.activeCampaign) {
          setUserNameDraft(next.activeCampaign.userName || 'User');
          setUserPersonaDraft(next.activeCampaign.userPersona || '');
          setAuthorsNoteDraft(next.activeCampaign.authorsNote || '');
          setKeepTailDraft(next.activeCampaign.keepTailTurns ?? 15);
          setWarnKDraft(next.activeCampaign.warnTokenK ?? 110);
        }
      }
    },
    [showToast],
  );

  const callTool = useCallback(
    async (name: string, args: Record<string, unknown> = {}): Promise<McpToolResult | null> => {
      const app = appRef.current;
      if (!app) return null;
      const action = typeof args.action === 'string' ? args.action : '';
      const isCampaignChange =
        name === 'rp_app_update_campaign' &&
        (action === 'switch' ||
          action === 'create' ||
          action === 'new_run' ||
          action === 'delete_campaign');
      if (name === 'rp_app_update_campaign' && action === 'switch_branch') {
        userPinnedBranchRef.current = true;
      } else if (isCampaignChange) {
        userPinnedBranchRef.current = false;
      }

      // Automatically inject THIS iframe's isolated campaignId/branchId into rp_app_* calls
      const scopedArgs: Record<string, unknown> = { ...args };
      const curView = viewCtxRef.current;
      const scopedTools = new Set([
        'rp_app_get_state',
        'rp_app_update_campaign',
        'rp_app_toggle_floor_meta',
        'rp_app_commit_archive',
        'rp_app_archive_ops',
        'rp_app_search_floors',
        'rp_app_export_asset',
      ]);
      if (scopedTools.has(name) && !isCampaignChange) {
        if (!('campaignId' in scopedArgs) && curView.campaignId) {
          scopedArgs.campaignId = curView.campaignId;
        }
        if (!('branchId' in scopedArgs) && curView.branchId) {
          scopedArgs.branchId = curView.branchId;
        }
      }

      setBusy(true);
      try {
        const res = (await app.callServerTool({ name, arguments: scopedArgs })) as McpToolResult;
        if (res?.isError) {
          const msg = res.content?.[0]?.text || '服务器返回错误';
          showToast(msg.replace(/^Error:\s*/i, ''), 'error');
          return res;
        }
        const sc = res?.structuredContent;
        if (isStudioState(sc)) {
          applyIncomingState(sc);
        }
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
    const app = new App({ name: 'AgyTavern', version: '0.2.0' }, {});
    appRef.current = app;

    app.ontoolresult = (result) => {
      const sc = (result as McpToolResult)?.structuredContent;
      if (isStudioState(sc)) applyIncomingState(sc);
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
          fallbackTimer = window.setTimeout(async () => {
            if (hasStateRef.current) return;
            try {
              const res = (await app.callServerTool({
                name: 'rp_app_get_state',
                arguments: {},
              })) as McpToolResult;
              const sc = res?.structuredContent;
              if (isStudioState(sc)) applyIncomingState(sc);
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
    let visTimer: number | undefined;
    const pollOnce = async () => {
      if (document.visibilityState === 'hidden') return;
      const app = appRef.current;
      if (!app) return;
      try {
        const curView = viewCtxRef.current;
        const res = (await app.callServerTool({
          name: 'rp_app_get_state',
          arguments: {
            ...(curView.campaignId ? { campaignId: curView.campaignId } : {}),
            ...(curView.branchId ? { branchId: curView.branchId } : {}),
          },
        })) as McpToolResult;
        const sc = res?.structuredContent;
        if (isStudioState(sc)) applyIncomingState(sc, true);
      } catch {
        // ignore transient poll errors
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        becameVisibleAtRef.current = Date.now();
        if (visTimer !== undefined) window.clearTimeout(visTimer);
        // Short 260ms delay so any sibling inline turn-bar mount beacon lands first
        visTimer = window.setTimeout(() => {
          void pollOnce();
        }, 260);
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    // Quick post-mount check so a sibling turn-bar beacon that lands right after cold open snaps in <1s
    const mountTimer = window.setTimeout(() => {
      void pollOnce();
    }, 650);
    const timer = window.setInterval(() => {
      void pollOnce();
    }, 2500);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (visTimer !== undefined) window.clearTimeout(visTimer);
      window.clearTimeout(mountTimer);
      window.clearInterval(timer);
    };
  }, [connected, applyIncomingState]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const scroller = mainScrollRef.current;
    if (!scroller) return;
    setUnreadFloorNum(null);
    setShowScrollToBottom(false);
    scroller.scrollTo({ top: scroller.scrollHeight, behavior });
  }, []);

  const scrollToTop = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const scroller = mainScrollRef.current;
    if (!scroller) return;
    scroller.scrollTo({ top: 0, behavior });
  }, []);

  // Reset initial-bottom scroll flag whenever leaving Reader so returning lands cleanly at latest floor
  useEffect(() => {
    if (tab !== 'reader') {
      didInitialBottomScrollRef.current = '';
      setShowScrollToBottom(false);
    }
  }, [tab]);

  // Default open / campaign-branch switch directly to the latest floor (bottom) when turns exist
  useEffect(() => {
    if (tab !== 'reader') return;
    const campId = state?.activeCampaign?.id || '';
    const timelineId = state?.activeBranch?.id || state?.activeTimelineId || '';
    const turns = state?.currentArcTurns || [];
    const prior = state?.priorArcTurns || [];
    const totalTurns = turns.length + prior.length;
    if (!campId) return;
    const ctxKey = `${campId}:${timelineId}`;
    if (didInitialBottomScrollRef.current === ctxKey) return;
    didInitialBottomScrollRef.current = ctxKey;

    if (totalTurns === 0 || readerSearch.trim() || readerStarredOnly) {
      mainScrollRef.current?.scrollTo({ top: 0, behavior: 'auto' });
      setShowScrollToBottom(false);
      return;
    }

    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        const scroller = mainScrollRef.current;
        if (!scroller) return;
        scroller.scrollTop = scroller.scrollHeight;
        setShowScrollToBottom(false);
        setUnreadFloorNum(null);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [
    tab,
    state?.activeCampaign?.id,
    state?.activeBranch?.id,
    state?.activeTimelineId,
    state?.currentArcTurns?.length,
    state?.priorArcTurns?.length,
    readerSearch,
    readerStarredOnly,
  ]);

  useEffect(() => {
    const campId = state?.activeCampaign?.id || '';
    const timelineId = state?.activeBranch?.id || state?.activeTimelineId || '';
    const turns = state?.currentArcTurns || [];
    const count = turns.length;
    const lastTurn = count > 0 ? turns[count - 1] : null;
    const lastId = lastTurn?.id || '';
    const prev = prevFloorCtxRef.current;

    if (campId !== prev.campId || timelineId !== prev.timelineId) {
      setUnfoldedFloors({});
      setFloorRevIdx({});
      setUnreadFloorNum(null);
      setEditingNoteTurnId(null);
      setLorePopoverOpen(false);
      if (campId !== prev.campId) {
        if (readerSearch || readerStarredOnly) {
          didInitialBottomScrollRef.current = '';
        }
        setReaderSearch('');
        setReaderStarredOnly(false);
        setSearchOpen(false);
        setCollapsedPriorArcs({});
      }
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
  }, [tab, state?.activeCampaign?.id, state?.activeBranch?.id, state?.activeTimelineId, state?.currentArcTurns]);

  const openInspector = useCallback(
    async (kind: 'card' | 'worldbook' | 'preset', id?: string) => {
      const app = appRef.current;
      if (!app) return;
      setInspectorLoading(true);
      setInspectorSearch('');
      setCollapsedBlocks({});
      try {
        const res = (await app.callServerTool({
          name: 'rp_app_inspect_asset',
          arguments: id ? { kind, id } : { kind },
        })) as McpToolResult;
        const sc = res?.structuredContent as { assetKind?: string; asset?: unknown } | undefined;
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

  const sendToChat = useCallback(
    async (text: string) => {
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
    },
    [canSendMessage, copyText, sendingChat, showToast],
  );

  const camp = state?.activeCampaign || null;
  const rawTokens = state?.estimatedArcTokens || 0;
  const estK = rawTokens >= 100000 ? String(Math.round(rawTokens / 1000)) : (rawTokens / 1000).toFixed(1);
  const liveTel = state?.liveTelemetry || null;
  const warnK = camp?.warnTokenK || 110;
  const meterPct = Math.min(100, Math.round(((state?.estimatedArcTokens || 0) / Math.max(1, warnK * 1000)) * 100));
  const meterClass = meterPct >= 100 ? 'danger' : meterPct >= 75 ? 'warn' : '';

  const fontSize = state?.config?.fontSizePx || 15;
  const lineHeight = state?.config?.lineHeight || 1.8;
  const readerWidthPx = state?.config?.readerWidthPx || 760;
  const showCommentByDefault = state?.config?.showCommentByDefault !== false;
  const showStatusBadge = state?.config?.showStatusBadge !== false;

  const rawGreetingText =
    state?.activeCard && camp
      ? camp.greetingIndex > 0 && state.activeCard.alternateGreetings[camp.greetingIndex - 1]
        ? state.activeCard.alternateGreetings[camp.greetingIndex - 1]
        : state.activeCard.firstMessage
      : '';
  const greetingText = rawGreetingText
    ? substituteGreetingMacros(rawGreetingText, camp?.userName, state?.activeCard?.name)
    : '';

  // Reader continuity: keep ALL prior compacted arc turns + current arc turns in one seamless stream
  const priorArcTurns = state?.priorArcTurns || [];
  const allCurrentTurns = state?.currentArcTurns || [];
  const allReaderTurns = useMemo(
    () => [...priorArcTurns, ...allCurrentTurns],
    [priorArcTurns, allCurrentTurns],
  );
  const starredInArcCount = useMemo(
    () => allReaderTurns.filter((t) => t.starred).length,
    [allReaderTurns],
  );
  const readerQuery = readerSearch.trim().toLowerCase();
  const isReaderFiltered = Boolean(readerQuery || readerStarredOnly);

  const filteredTurns = useMemo(() => {
    if (!isReaderFiltered) return allReaderTurns;
    return allReaderTurns.filter((t) => {
      if (readerStarredOnly && !t.starred) return false;
      if (!readerQuery) return true;
      const hay = [
        `#${t.floor}`,
        `第${t.arc}段`,
        t.userMessage,
        t.game,
        t.comment,
        t.starNote || '',
        t.status?.location || '',
        t.status?.mood || '',
        t.status?.summary || '',
        ...(t.panels || []).map((p) => `${p.title}\n${p.content}`),
      ]
        .join('\n')
        .toLowerCase();
      return hay.includes(readerQuery);
    });
  }, [allReaderTurns, isReaderFiltered, readerStarredOnly, readerQuery]);

  const showOpeningCard = Boolean(
    camp &&
      greetingText &&
      !readerStarredOnly &&
      (!readerQuery ||
        `${state?.activeCard?.name || ''}\n${greetingText}`.toLowerCase().includes(readerQuery)),
  );

  const actualLastTurn =
    allCurrentTurns.length > 0
      ? allCurrentTurns[allCurrentTurns.length - 1]
      : priorArcTurns.length > 0
        ? priorArcTurns[priorArcTurns.length - 1]
        : null;

  // Triggered worldbook entries separated into constant vs dynamic
  const triggeredLore = state?.triggeredLore || [];
  const constantLoreHits = useMemo(
    () => triggeredLore.filter((x) => x.constant),
    [triggeredLore],
  );
  const dynamicLoreHits = useMemo(
    () => triggeredLore.filter((x) => !x.constant),
    [triggeredLore],
  );

  // Synced floor rail navItems matching filtered Reader view
  const navItems = useMemo(() => {
    const items: RailNavItem[] = [];
    if (showOpeningCard) {
      items.push({
        key: 'opening',
        label: '#0 开场白',
        badge: state?.activeCard?.name,
        preview: greetingText.replace(/\s+/g, ' ').slice(0, 64),
        kind: 'opening',
        arc: filteredTurns[0]?.arc || camp?.arcNumber || 1,
        floor: 0,
      });
    }
    if (camp) {
      for (const t of filteredTurns) {
        const badgeParts = [t.starred ? '★' : '', t.status?.location, t.status?.mood].filter(
          Boolean,
        );
        const rawPreview =
          (t.starNote ? `★ ${t.starNote}` : '') || t.status?.summary || t.userMessage || t.game || '';
        items.push({
          key: `floor-${t.floor}`,
          label: `#${t.floor}`,
          badge: badgeParts.join(' · ') || (t.mode === 'chat' ? 'OOC' : undefined),
          preview: rawPreview.replace(/\s+/g, ' ').slice(0, 64),
          kind: t.mode === 'chat' ? 'ooc' : 'theater',
          arc: t.arc,
          floor: t.floor,
          timestamp: t.timestamp,
          starred: t.starred,
          folded: Boolean(t.folded && !unfoldedFloors[t.floor]),
        });
      }
    }
    return items;
  }, [showOpeningCard, state?.activeCard?.name, greetingText, camp, filteredTurns, unfoldedFloors]);

  const railEntries = useMemo(() => buildRailEntries(navItems), [navItems]);
  const navItemsKeySig = navItems.map((n) => n.key).join(',');
  const showFloorRail = Boolean(state && tab === 'reader' && camp && navItems.length >= 2);
  const currentActiveKey =
    (activeNavKey && navItems.some((n) => n.key === activeNavKey) ? activeNavKey : '') ||
    (navItems.length > 0 ? navItems[navItems.length - 1].key : '');
  const activeNavIdx = navItems.findIndex((n) => n.key === currentActiveKey);
  const activeRailEntryId = useMemo(() => {
    for (const entry of railEntries) {
      if (entry.kind === 'single' && entry.item.key === currentActiveKey) return entry.id;
      if (entry.kind === 'group' && entry.items.some((i) => i.key === currentActiveKey)) {
        return entry.id;
      }
    }
    return currentActiveKey;
  }, [railEntries, currentActiveKey]);

  const cancelRailHide = useCallback(() => {
    if (railHideTimerRef.current !== undefined) {
      window.clearTimeout(railHideTimerRef.current);
      railHideTimerRef.current = undefined;
    }
  }, []);

  const scheduleRailHide = useCallback(() => {
    cancelRailHide();
    railHideTimerRef.current = window.setTimeout(() => {
      setHoveredRail(null);
    }, 180);
  }, [cancelRailHide]);

  const getRailPopoverRightPx = useCallback(() => {
    const railRect = floorRailRef.current?.getBoundingClientRect();
    if (!railRect) return 38;
    return Math.max(38, Math.round(window.innerWidth - railRect.left + 8));
  }, []);

  const jumpToNavKey = useCallback((key: string, arcHint?: number) => {
    const scrollAndFlash = () => {
      const el = floorElsRef.current[key];
      if (!el) return;
      setActiveNavKey(key);
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setFlashNavKey(key);
      if (flashTimerRef.current !== undefined) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlashNavKey(''), 900);
    };

    if (typeof arcHint === 'number' && collapsedPriorArcs[arcHint]) {
      setCollapsedPriorArcs((prev) => ({ ...prev, [arcHint]: false }));
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(scrollAndFlash);
      });
      return;
    }
    scrollAndFlash();
  }, [collapsedPriorArcs]);

  useEffect(() => {
    if (tab !== 'reader' || !camp) return;
    const scroller = mainScrollRef.current;
    if (!scroller) return;
    const keys = navItemsKeySig ? navItemsKeySig.split(',') : [];
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      if (showFloorRail && keys.length > 0) {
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
      }
      const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      setShowScrollToBottom(distFromBottom > 260 && keys.length > 0);
      if (distFromBottom < 120) {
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
  }, [tab, showFloorRail, camp?.id, state?.activeTimelineId, navItemsKeySig]);

  useEffect(() => {
    if (!showFloorRail || !activeRailEntryId) return;
    railDotElsRef.current[activeRailEntryId]?.scrollIntoView({ block: 'nearest' });
  }, [showFloorRail, activeRailEntryId]);

  useEffect(() => {
    if (!showFloorRail) setHoveredRail(null);
  }, [showFloorRail, camp?.id, state?.activeBranch?.id]);

  // Keyboard shortcuts for Reader: Ctrl/Cmd+F, Alt+↑/↓, Alt+S, 1/2/3/4
  useEffect(() => {
    if (tab !== 'reader' || !camp) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // Ctrl+F / Cmd+F opens & focuses reader inline search even from inside inputs
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => {
          readerSearchInputRef.current?.focus();
          readerSearchInputRef.current?.select();
        });
        return;
      }

      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        targetEl?.isContentEditable
      ) {
        return;
      }

      // Alt+↑ / Alt+↓: previous / next floor
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        if (navItems.length === 0) return;
        e.preventDefault();
        const delta = e.key === 'ArrowUp' ? -1 : 1;
        const baseIdx = activeNavIdx >= 0 ? activeNavIdx : 0;
        const nextIdx = Math.max(0, Math.min(navItems.length - 1, baseIdx + delta));
        const target = navItems[nextIdx];
        if (target) jumpToNavKey(target.key, target.arc);
        return;
      }

      // Alt+S: jump to next starred floor (cycles)
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const starredIndices = navItems
          .map((item, idx) => (item.starred ? idx : -1))
          .filter((idx) => idx >= 0);
        if (starredIndices.length === 0) {
          showToast('当前视图中暂无已标星楼层', 'info');
          return;
        }
        const nextStarIdx =
          starredIndices.find((idx) => idx > activeNavIdx) ?? starredIndices[0];
        const target = navItems[nextStarIdx];
        if (target) jumpToNavKey(target.key, target.arc);
        return;
      }

      // 1 / 2 / 3 / 4: quick-pick latest floor option
      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4')
      ) {
        if (busy || sendingChat || !actualLastTurn) return;
        const isLastVisible = filteredTurns.some((t) => t.id === actualLastTurn.id);
        const isLastFolded = Boolean(actualLastTurn.folded && !unfoldedFloors[actualLastTurn.floor]);
        if (!isLastVisible || isLastFolded) return;
        const optIdx = Number(e.key) - 1;
        const opt = actualLastTurn.options?.[optIdx];
        if (opt) {
          e.preventDefault();
          sendToChat(opt);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    tab,
    camp,
    navItems,
    activeNavIdx,
    jumpToNavKey,
    showToast,
    busy,
    sendingChat,
    actualLastTurn,
    filteredTurns,
    unfoldedFloors,
    sendToChat,
  ]);

  const campaignsByCard = useMemo(() => {
    const cardMap = new Map<
      string,
      {
        cardId: string;
        cardName: string;
        importedAt: string;
        lastActiveAt: string;
        runs: StudioState['campaigns'];
      }
    >();
    for (const c of state?.cards || []) {
      cardMap.set(c.id, {
        cardId: c.id,
        cardName: c.name,
        importedAt: c.importedAt || '',
        lastActiveAt: '',
        runs: [],
      });
    }
    for (const run of state?.campaigns || []) {
      const cid = run.cardId || '__unknown__';
      if (!cardMap.has(cid)) {
        cardMap.set(cid, {
          cardId: cid,
          cardName: run.name || '未归类角色卡',
          importedAt: '',
          lastActiveAt: '',
          runs: [],
        });
      }
      const group = cardMap.get(cid)!;
      group.runs.push(run);
      const ts = run.lastActiveAt || run.updatedAt || '';
      if (ts > group.lastActiveAt) group.lastActiveAt = ts;
    }
    const groups = Array.from(cardMap.values());
    for (const g of groups) {
      g.runs.sort((a, b) =>
        (b.lastActiveAt || b.updatedAt || '').localeCompare(a.lastActiveAt || a.updatedAt || ''),
      );
    }
    const sortOrder = state?.config?.cardSortOrder || 'recent';
    groups.sort((a, b) => {
      if (sortOrder === 'name') {
        return a.cardName.localeCompare(b.cardName, 'zh-CN');
      }
      if (sortOrder === 'imported') {
        return (b.importedAt || '').localeCompare(a.importedAt || '');
      }
      const aTs = a.lastActiveAt || a.importedAt || '';
      const bTs = b.lastActiveAt || b.importedAt || '';
      return bTs.localeCompare(aTs) || a.cardName.localeCompare(b.cardName, 'zh-CN');
    });
    return groups;
  }, [state?.cards, state?.campaigns, state?.config?.cardSortOrder]);

  const sortedBranchesForSticky = useMemo(() => {
    const raw = [...(state?.branches || [])];
    const order = state?.config?.branchSortOrder || 'recent';
    if (order === 'tree') return raw;
    if (order === 'floors') {
      return raw.sort(
        (a, b) =>
          (b.lastFloor ?? 0) - (a.lastFloor ?? 0) ||
          b.turnCount - a.turnCount ||
          (b.lastActiveAt || '').localeCompare(a.lastActiveAt || ''),
      );
    }
    return raw.sort(
      (a, b) =>
        (b.lastActiveAt || '').localeCompare(a.lastActiveAt || '') ||
        (b.lastFloor ?? 0) - (a.lastFloor ?? 0),
    );
  }, [state?.branches, state?.config?.branchSortOrder]);

  const campaignVarsCount = Object.keys(state?.campaignVars || {}).length;
  const loreAndVarsTotal = triggeredLore.length + campaignVarsCount;

  return (
    <div className="app-shell">
      <div className="topbar">
        <div className="brand">
          {camp ? (
            <button
              type="button"
              className="topbar-card-btn"
              disabled={inspectorLoading}
              title={`当前角色卡：${state?.activeCard?.name || camp.name}（点击查看/编辑角色卡）`}
              onClick={() => {
                setTab('setup');
                void openInspector('card', camp.cardId);
              }}
            >
              {state?.activeCard?.avatarDataUrl ? (
                <img
                  className="topbar-card-avatar"
                  src={state.activeCard.avatarDataUrl}
                  alt={state.activeCard.name}
                />
              ) : (
                <span className="topbar-card-avatar topbar-card-fallback">
                  {(state?.activeCard?.name || camp.name || '✦').trim().slice(0, 1).toUpperCase()}
                </span>
              )}
            </button>
          ) : (
            <span className="brand-title">✦ AgyTavern</span>
          )}
          {state?.campaigns && state.campaigns.length > 0 ? (
            <select
              className="topbar-camp-select"
              disabled={busy}
              value={camp?.id || ''}
              title={`当前角色卡：${state?.activeCard?.name || '未绑定'} · 点击按角色卡分类切换存档剧目`}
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
        <button className={`tab-btn ${tab === 'setup' ? 'active' : ''}`} onClick={() => setTab('setup')}>
          设定 & 导入
          {(state?.dataWarnings?.length || 0) > 0 ? (
            <span className="tab-dot" title={`检测到 ${state?.dataWarnings?.length} 条数据校验告警`} />
          ) : null}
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

      <div
        className="main-wrap"
        style={{ '--reader-width': `${readerWidthPx}px` } as React.CSSProperties}
      >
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
                      : '正在同步剧目、角色卡与预设…'}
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
            <div
              className={`reader-column ${showFloorRail ? 'with-rail' : ''}`}
              style={{ maxWidth: readerWidthPx }}
            >
              {!camp ? (
                <div className="empty-state">
                  <p>还没有激活的剧目。</p>
                  <button className="btn primary" onClick={() => setTab('setup')}>
                    前往「设定 & 导入」导入或新建角色卡
                  </button>
                </div>
              ) : (
                <>
                  {/* Sticky Slim Reader Dock: Context Meter + Branch Switcher + 🔍 / 📚 / Aa Popovers */}
                  <div className="sticky-reader-dock">
                    <div className="ctx-bar sticky-ctx-bar">
                      <div className="ctx-meter">
                        <span>
                          <strong>{liveTel ? `${estK}k` : `~${estK}k`}</strong> / {warnK}k
                          <span className="ctx-meta-sub">
                            {' '}
                            · {liveTel ? `${liveTel.totalUserTurns} 轮 / ` : ''}
                            {allCurrentTurns.length} 楼
                            {liveTel && liveTel.cacheHitRatePct !== null
                              ? ` · 缓存 ${liveTel.cacheHitRatePct}%`
                              : ''}
                          </span>
                        </span>
                        <div className="ctx-bar-track">
                          <div className={`ctx-bar-fill ${meterClass}`} style={{ width: `${meterPct}%` }} />
                        </div>
                      </div>

                      <div className="row sticky-tools-right" style={{ gap: 5 }}>
                        {sortedBranchesForSticky.length >= 2 && (
                          <select
                            className="sticky-branch-select"
                            disabled={busy}
                            value={state.activeBranch?.id || ''}
                            title="当前分支（点击快速切换查看其他分支）"
                            onChange={(e) => {
                              if (e.target.value) {
                                callTool('rp_app_update_campaign', {
                                  action: 'switch_branch',
                                  branchId: e.target.value,
                                });
                              }
                            }}
                          >
                            {sortedBranchesForSticky.map((b) => {
                              const prefix =
                                (state.config.branchSortOrder || 'recent') === 'tree'
                                  ? '　'.repeat(Math.min(3, b.depth)) + (b.depth > 0 ? '└ ' : '')
                                  : '';
                              const span =
                                b.firstFloor && b.lastFloor
                                  ? b.firstFloor === b.lastFloor
                                    ? `#${b.firstFloor}`
                                    : `#${b.firstFloor}–#${b.lastFloor}`
                                  : '0 楼';
                              return (
                                <option key={b.id} value={b.id}>
                                  {prefix}
                                  {b.label}（{span}）
                                </option>
                              );
                            })}
                          </select>
                        )}

                        <button
                          type="button"
                          className={`btn sm ${searchOpen || isReaderFiltered ? 'primary' : ''}`}
                          onClick={() => {
                            const nextOpen = !searchOpen;
                            setSearchOpen(nextOpen);
                            setTypographyOpen(false);
                            setLorePopoverOpen(false);
                            if (nextOpen) {
                              window.requestAnimationFrame(() => {
                                readerSearchInputRef.current?.focus();
                              });
                            }
                          }}
                          title="搜索楼层与标星筛选（Ctrl+F）"
                          aria-expanded={searchOpen}
                        >
                          🔍
                          {isReaderFiltered
                            ? ` ${filteredTurns.length}/${allReaderTurns.length}`
                            : ''}
                        </button>

                        {loreAndVarsTotal > 0 && (
                          <div className="popover-anchor" ref={lorePopoverRef}>
                            <button
                              type="button"
                              className={`btn sm ${lorePopoverOpen ? 'primary' : ''}`}
                              onClick={() => {
                                setLorePopoverOpen((v) => !v);
                                setTypographyOpen(false);
                              }}
                              title={`查看本段已触发世界书（${triggeredLore.length}）与状态变量（${campaignVarsCount}）`}
                              aria-expanded={lorePopoverOpen}
                            >
                              📚 {triggeredLore.length}
                              {campaignVarsCount > 0 ? ` · 📊${campaignVarsCount}` : ''}
                            </button>
                            {lorePopoverOpen && (
                              <div className="lore-vars-popover" role="dialog" aria-label="世界书触发与状态变量">
                                {triggeredLore.length > 0 && (
                                  <div className="popover-section">
                                    <div className="popover-section-head">
                                      <strong>📚 本段已触发世界书 ({triggeredLore.length})</strong>
                                      <span className="row" style={{ gap: 4 }}>
                                        {constantLoreHits.length > 0 && (
                                          <span className="tag">常驻 {constantLoreHits.length}</span>
                                        )}
                                        {dynamicLoreHits.length > 0 && (
                                          <span className="tag gold">动态 {dynamicLoreHits.length}</span>
                                        )}
                                      </span>
                                    </div>
                                    <div className="triggered-lore-list">
                                      {dynamicLoreHits.length > 0 && (
                                        <div className="triggered-lore-group">
                                          <div className="triggered-lore-group-title">
                                            动态触发（{dynamicLoreHits.length}）
                                          </div>
                                          {dynamicLoreHits.map((item, idx) => (
                                            <div key={`dyn-${item.key}-${idx}`} className="triggered-lore-row">
                                              <div className="row" style={{ gap: 5 }}>
                                                <strong>{item.comment || item.key}</strong>
                                                <span className="tag">{item.source}</span>
                                                <span className="tag">第 {item.turnNum} 轮</span>
                                                {item.recursionDepth > 0 && (
                                                  <span className="tag gold">递归 #{item.recursionDepth}</span>
                                                )}
                                              </div>
                                              {item.matchedKeys && item.matchedKeys.length > 0 && (
                                                <div className="key-chips" style={{ padding: '4px 0 0' }}>
                                                  {item.matchedKeys.map((mk, mi) => (
                                                    <span key={mi} className="key-chip">
                                                      {mk}
                                                    </span>
                                                  ))}
                                                </div>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                      {constantLoreHits.length > 0 && (
                                        <div className="triggered-lore-group">
                                          <div className="triggered-lore-group-title">
                                            常驻注入（{constantLoreHits.length}）
                                          </div>
                                          {constantLoreHits.map((item, idx) => (
                                            <div key={`con-${item.key}-${idx}`} className="triggered-lore-row">
                                              <div className="row" style={{ gap: 5 }}>
                                                <strong>{item.comment || item.key}</strong>
                                                <span className="tag">{item.source}</span>
                                                <span className="tag gold">常驻</span>
                                              </div>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {campaignVarsCount > 0 && (
                                  <div className="popover-section">
                                    <div className="popover-section-head">
                                      <strong>📊 持久化状态变量 ({campaignVarsCount})</strong>
                                      <button
                                        className={`btn sm ${confirmKey === 'vars:clear' ? 'danger' : ''}`}
                                        disabled={busy}
                                        onClick={() =>
                                          requestConfirm('vars:clear', () =>
                                            callTool('rp_app_update_campaign', {
                                              action: 'update_vars',
                                              vars: {},
                                            }),
                                          )
                                        }
                                      >
                                        {confirmKey === 'vars:clear' ? '确认清空？' : '清空'}
                                      </button>
                                    </div>
                                    <pre className="popover-vars-pre">
                                      {JSON.stringify(state.campaignVars, null, 2)}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}

                        <div className="popover-anchor" ref={typographyPopoverRef}>
                          <button
                            type="button"
                            className={`btn sm ${typographyOpen ? 'primary' : ''}`}
                            onClick={() => {
                              setTypographyOpen((v) => !v);
                              setLorePopoverOpen(false);
                            }}
                            title="排版、栏宽与显示偏好"
                            aria-expanded={typographyOpen}
                          >
                            Aa
                          </button>
                          {typographyOpen && (
                            <div className="typography-popover" role="dialog" aria-label="排版与显示设置">
                              <div className="typo-row">
                                <span className="typo-label">字号</span>
                                <div className="row" style={{ gap: 4 }}>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busy || fontSize <= 12}
                                    onClick={() =>
                                      callTool('rp_app_update_campaign', {
                                        action: 'update_ui_config',
                                        fontSizePx: Math.max(12, fontSize - 1),
                                      })
                                    }
                                  >
                                    A-
                                  </button>
                                  <span className="typo-val">{fontSize}px</span>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busy || fontSize >= 22}
                                    onClick={() =>
                                      callTool('rp_app_update_campaign', {
                                        action: 'update_ui_config',
                                        fontSizePx: Math.min(22, fontSize + 1),
                                      })
                                    }
                                  >
                                    A+
                                  </button>
                                </div>
                              </div>

                              <div className="typo-row">
                                <span className="typo-label">行距</span>
                                <div className="mode-pill">
                                  {[1.6, 1.8, 2.0].map((lh) => (
                                    <button
                                      key={lh}
                                      type="button"
                                      disabled={busy}
                                      className={Math.abs(lineHeight - lh) < 0.05 ? 'active' : ''}
                                      onClick={() =>
                                        callTool('rp_app_update_campaign', {
                                          action: 'update_ui_config',
                                          lineHeight: lh,
                                        })
                                      }
                                    >
                                      {lh.toFixed(1)}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div className="typo-row">
                                <span className="typo-label">栏宽</span>
                                <div className="mode-pill">
                                  {(
                                    [
                                      [600, '窄'],
                                      [760, '适中'],
                                      [920, '宽'],
                                    ] as Array<[number, string]>
                                  ).map(([w, lbl]) => (
                                    <button
                                      key={w}
                                      type="button"
                                      disabled={busy}
                                      className={Math.abs(readerWidthPx - w) < 40 ? 'active' : ''}
                                      title={`${lbl} ${w}px`}
                                      onClick={() =>
                                        callTool('rp_app_update_campaign', {
                                          action: 'update_ui_config',
                                          readerWidthPx: w,
                                        })
                                      }
                                    >
                                      {lbl} {w}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div className="typo-divider" />

                              <label className="check-label typo-check">
                                <input
                                  type="checkbox"
                                  disabled={busy}
                                  checked={showCommentByDefault}
                                  onChange={(e) =>
                                    callTool('rp_app_update_campaign', {
                                      action: 'update_ui_config',
                                      showCommentByDefault: e.target.checked,
                                    })
                                  }
                                />
                                <span>默认展开导演备注</span>
                              </label>

                              <label className="check-label typo-check">
                                <input
                                  type="checkbox"
                                  disabled={busy}
                                  checked={showStatusBadge}
                                  onChange={(e) =>
                                    callTool('rp_app_update_campaign', {
                                      action: 'update_ui_config',
                                      showStatusBadge: e.target.checked,
                                    })
                                  }
                                />
                                <span>显示状态标签（地点/时间/心情/穿搭）</span>
                              </label>

                              <div className="typo-divider" />

                              <label className="check-label typo-check">
                                <input
                                  type="checkbox"
                                  disabled={busy}
                                  checked={Boolean(state.config.showLoreTriggerNotice)}
                                  onChange={(e) =>
                                    callTool('rp_app_update_campaign', {
                                      action: 'update_ui_config',
                                      showLoreTriggerNotice: e.target.checked,
                                    })
                                  }
                                />
                                <span>在对话流内回显本轮触发的世界书</span>
                              </label>
                            </div>
                          )}
                        </div>

                        {canSendMessage && Boolean(state.config.enableLegacyManualCompact) && (
                          <button
                            className={`btn sm ${meterPct >= 85 ? 'primary' : ''}`}
                            disabled={busy || sendingChat}
                            onClick={() =>
                              sendToChat(
                                '/rp-compact 请按当前预设或默认 6 维活态导演档案模板压缩当前上下文，生成草案并提交至侧边栏。',
                              )
                            }
                            title="旧版手动压缩：在当前热缓存会话中发起 /rp-compact 生成草案"
                          >
                            手动压缩
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Expandable Search & Starred Filter Bar (opens on 🔍 click or Ctrl+F) */}
                    {searchOpen && (
                      <div className="reader-filter-bar sticky-search-bar">
                        <div className="reader-search-wrap">
                          <input
                            ref={readerSearchInputRef}
                            type="text"
                            className="reader-search-input"
                            value={readerSearch}
                            onChange={(e) => setReaderSearch(e.target.value)}
                            placeholder="搜索本段楼层… (Ctrl+F / Esc 关闭)"
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                if (readerSearch) {
                                  setReaderSearch('');
                                } else {
                                  setSearchOpen(false);
                                  e.currentTarget.blur();
                                }
                              }
                            }}
                          />
                          {readerSearch && (
                            <button
                              type="button"
                              className="reader-search-clear"
                              onClick={() => setReaderSearch('')}
                              title="清除搜索"
                              aria-label="清除搜索"
                            >
                              ×
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          className={`filter-chip ${readerStarredOnly ? 'active' : ''}`}
                          onClick={() => setReaderStarredOnly((v) => !v)}
                          title="仅显示本段已标星楼层（快捷键 Alt+S 跳至下一标星）"
                        >
                          ★ 仅看标星 ({starredInArcCount})
                        </button>
                        {isReaderFiltered && (
                          <span className="tag gold" style={{ flexShrink: 0 }}>
                            {filteredTurns.length}/{allReaderTurns.length}
                          </span>
                        )}
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => setSearchOpen(false)}
                          title="收起搜索栏"
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </div>

                  {canSendMessage &&
                    state.activePreset?.quickActions &&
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

                  {/* Opening Greeting Card (#0) with Character Avatar */}
                  {showOpeningCard && (
                    <div
                      ref={(el) => {
                        floorElsRef.current['opening'] = el;
                      }}
                      className={`floor-card opening ${flashNavKey === 'opening' ? 'flash-target' : ''}`}
                    >
                      <div className="floor-header">
                        <div className="floor-meta">
                          {state.activeCard?.avatarDataUrl && (
                            <img
                              className="opening-avatar"
                              src={state.activeCard.avatarDataUrl}
                              alt={state.activeCard.name}
                            />
                          )}
                          <span className="tag gold">#0 开场白</span>
                          <span style={{ fontWeight: 600, color: 'var(--text-main)' }}>
                            {state.activeCard?.name}
                          </span>
                        </div>
                        {state.activeCard && state.activeCard.alternateGreetings.length > 0 && (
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

                  {allReaderTurns.length === 0 && (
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
                          正文将在主对话框逐字流式输出，并自动同步保留到本阅读器；临时场外交流直接发 <code>/ooc 你的话</code>，查历史对话发 <code>/sessions</code>。
                        </li>
                      </ol>
                    </div>
                  )}

                  {isReaderFiltered && filteredTurns.length === 0 && allReaderTurns.length > 0 && (
                    <div className="empty-state" style={{ padding: '22px 12px' }}>
                      <p style={{ margin: '0 0 10px' }}>没有符合当前筛选条件的楼层。</p>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setReaderSearch('');
                          setReaderStarredOnly(false);
                        }}
                      >
                        清除筛选
                      </button>
                    </div>
                  )}

                  {(state.archivedTotalCount || 0) > priorArcTurns.length && (
                    <div className="handoff-banner">
                      <span>
                        上方还有更早的 <strong>{(state.archivedTotalCount || 0) - priorArcTurns.length}</strong> 楼历史原文
                      </span>
                      <button className="btn sm" onClick={() => setTab('logs')}>
                        去「归档日志」翻阅 →
                      </button>
                    </div>
                  )}

                  {filteredTurns.map((turn, idx) => {
                    const activeArcNum = state.activeBranch?.arcNumber ?? camp.arcNumber;
                    const prevTurn = idx > 0 ? filteredTurns[idx - 1] : null;
                    const isPriorArc = turn.arc < activeArcNum;
                    const isArcCollapsed = !isReaderFiltered && isPriorArc && Boolean(collapsedPriorArcs[turn.arc]);
                    const startsNewArc = prevTurn ? prevTurn.arc !== turn.arc : isPriorArc;
                    const arcTurnCount = allReaderTurns.filter((t) => t.arc === turn.arc).length;

                    const isLast = actualLastTurn?.id === turn.id;
                    const isTempUnfolded = Boolean(turn.folded && unfoldedFloors[turn.floor]);
                    const isFolded = Boolean(turn.folded && !unfoldedFloors[turn.floor]);
                    const isEditingNote = editingNoteTurnId === turn.id;
                    const commentHeading =
                      turn.commentLabel || state.activePreset?.commentLabel || '💬 导演备注';
                    const revisions = [
                      ...(turn.previousRevisions || []),
                      {
                        id: turn.id,
                        timestamp: turn.timestamp,
                        game: turn.game,
                        comment: turn.comment,
                        options: turn.options,
                        status: turn.status,
                        tags: turn.tags,
                        panels: turn.panels,
                        amendMode: turn.amendMode,
                        amendAnchor: turn.amendAnchor,
                        amendInstruction: turn.amendInstruction,
                        revisionNumber:
                          turn.revisionNumber || (turn.previousRevisions?.length || 0) + 1,
                      },
                    ];
                    const totalRevs = revisions.length;
                    const activeRevIdx =
                      floorRevIdx[turn.id] !== undefined
                        ? Math.min(totalRevs - 1, Math.max(0, floorRevIdx[turn.id]))
                        : totalRevs - 1;
                    const viewingRev = revisions[activeRevIdx];
                    const isViewingOldRev = activeRevIdx < totalRevs - 1;

                    return (
                      <React.Fragment key={turn.id}>
                        {startsNewArc && (
                          <div className="arc-divider">
                            <span>
                              ✦{' '}
                              {isPriorArc
                                ? `第 ${turn.arc} 段（已压缩归档 · ${arcTurnCount} 楼）`
                                : `第 ${turn.arc} 段（当前活跃段${
                                    state.handoffTail && state.handoffTail.length > 0
                                      ? ` · 已衔接最近 ${state.handoffTail.length} 轮原文`
                                      : ''
                                  }）`}
                            </span>
                            {isPriorArc && !isReaderFiltered && (
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() =>
                                  setCollapsedPriorArcs((prev) => ({
                                    ...prev,
                                    [turn.arc]: !prev[turn.arc],
                                  }))
                                }
                              >
                                {isArcCollapsed ? `展开第 ${turn.arc} 段` : '收起本段'}
                              </button>
                            )}
                          </div>
                        )}
                        {!isArcCollapsed && (
                          <div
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
                            {totalRevs > 1 && (
                              <span
                                className="tag gold"
                                title={
                                  viewingRev.amendInstruction
                                    ? `修订说明：${viewingRev.amendInstruction}`
                                    : viewingRev.amendAnchor
                                      ? `局部修订锚点：${viewingRev.amendAnchor}`
                                      : `第 ${activeRevIdx + 1} 版（共 ${totalRevs} 版）`
                                }
                              >
                                {viewingRev.amendMode === 'splice'
                                  ? `局部修订 v${activeRevIdx + 1}`
                                  : activeRevIdx > 0
                                    ? `修订 v${activeRevIdx + 1}`
                                    : '原稿 v1'}
                              </span>
                            )}
                            {turn.mode === 'chat' && <span className="tag">OOC</span>}
                            {showStatusBadge && viewingRev.status?.timeOfDay && (
                              <span className="tag">🕒 {viewingRev.status.timeOfDay}</span>
                            )}
                            {showStatusBadge && viewingRev.status?.location && (
                              <span className="tag">📍 {viewingRev.status.location}</span>
                            )}
                            {showStatusBadge && viewingRev.status?.mood && (
                              <span className="tag">💭 {viewingRev.status.mood}</span>
                            )}
                            {showStatusBadge && viewingRev.status?.outfit && (
                              <span className="tag">👔 {viewingRev.status.outfit}</span>
                            )}
                            {viewingRev.tags &&
                              Object.entries(viewingRev.tags).map(([k, v]) => (
                                <span key={k} className="tag">
                                  {k}：{v}
                                </span>
                              ))}
                          </div>
                          <div className="floor-actions">
                            {totalRevs > 1 && (
                              <span
                                className="rev-switcher"
                                title="切换查看本楼修订历史（‹ / › 对照旧版）"
                              >
                                <button
                                  type="button"
                                  className="rev-btn"
                                  disabled={activeRevIdx <= 0}
                                  onClick={() =>
                                    setFloorRevIdx((prev) => ({
                                      ...prev,
                                      [turn.id]: Math.max(0, activeRevIdx - 1),
                                    }))
                                  }
                                >
                                  ‹
                                </button>
                                <span className="rev-label">
                                  v{activeRevIdx + 1}/{totalRevs}
                                </span>
                                <button
                                  type="button"
                                  className="rev-btn"
                                  disabled={activeRevIdx >= totalRevs - 1}
                                  onClick={() =>
                                    setFloorRevIdx((prev) => ({
                                      ...prev,
                                      [turn.id]: Math.min(totalRevs - 1, activeRevIdx + 1),
                                    }))
                                  }
                                >
                                  ›
                                </button>
                              </span>
                            )}
                            <button
                              className="icon-btn"
                              onClick={() =>
                                copyText(viewingRev.game, `已复制第 #${turn.floor} 楼正文`)
                              }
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
                            {isViewingOldRev && (
                              <div className="rev-history-banner">
                                <span>
                                  🕰 正在查看第 #{turn.floor} 楼历史版本 v{activeRevIdx + 1}（非当前定稿）
                                </span>
                                <button
                                  type="button"
                                  className="btn sm"
                                  onClick={() =>
                                    setFloorRevIdx((prev) => ({
                                      ...prev,
                                      [turn.id]: totalRevs - 1,
                                    }))
                                  }
                                >
                                  回到最新 v{totalRevs}
                                </button>
                              </div>
                            )}
                            {turn.userMessage && <div className="user-quote">{turn.userMessage}</div>}
                            <RpMarkdown
                              className="prose"
                              style={{ fontSize, lineHeight }}
                              text={viewingRev.game}
                            />
                            {viewingRev.panels && viewingRev.panels.length > 0 && (
                              <div className="turn-panels">
                                {viewingRev.panels.map((panel, pi) =>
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
                            {viewingRev.comment &&
                              (showCommentByDefault ? (
                                <div className="comment-box">
                                  <div className="comment-label">{commentHeading}</div>
                                  <RpMarkdown text={viewingRev.comment} />
                                </div>
                              ) : (
                                <details className="comment-box comment-details">
                                  <summary className="comment-label">{commentHeading}</summary>
                                  <div style={{ marginTop: 6 }}>
                                    <RpMarkdown text={viewingRev.comment} />
                                  </div>
                                </details>
                              ))}
                            {isLast && !isViewingOldRev && viewingRev.options.length > 0 && (
                              <div className="options-list">
                                {viewingRev.options.map((opt, oi) => (
                                  <div key={oi} className="option-row">
                                    <button
                                      className="option-btn"
                                      disabled={busy || sendingChat}
                                      onClick={() => sendToChat(opt)}
                                      title={
                                        canSendMessage
                                          ? `点击直接发送到所属对话${oi < 4 ? `（快捷键 ${oi + 1}）` : ''}；刚 Fork 完首轮建议点右侧「复制」`
                                          : '点击复制此选项'
                                      }
                                    >
                                      <span className="option-btn-text">
                                        {oi < 4 && <kbd className="opt-kbd">{oi + 1}</kbd>}
                                        <span>{opt}</span>
                                      </span>
                                      <span className="option-arrow">{canSendMessage ? '→' : '复制'}</span>
                                    </button>
                                    {canSendMessage && (
                                      <button
                                        type="button"
                                        className="option-copy-btn"
                                        title="复制此选项到剪贴板（Fork 后首轮可直接粘贴到新分支发送）"
                                        onClick={() => void copyText(opt, '已复制选项文本')}
                                      >
                                        复制
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </>
                        )}
                          </div>
                        )}
                      </React.Fragment>
                    );
                  })}
                  {priorArcTurns.length > 0 && allCurrentTurns.length === 0 && (
                    <div className="arc-ready-banner">
                      <div>
                        <strong>
                          ✦ 上一段已压缩归档，现已进入「{state.activeBranch?.label || `第 ${camp.arcNumber} 段`}」
                        </strong>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
                          在左侧新建一条对话（选 <code>rp-director</code>）即可无缝续写（自动携带本分支新版 6 维档案
                          {state.handoffTail && state.handoffTail.length > 0
                            ? ` + 最近 ${state.handoffTail.length} 轮原文`
                            : ''}
                          ），新楼层将直接续接在下方。
                        </div>
                      </div>
                    </div>
                  )}
                  <div ref={readerEndRef} />
                </>
              )}
            </div>
          )}

          {state && tab === 'setup' && (
            <SetupTab
              state={state}
              busy={busy}
              confirmKey={confirmKey}
              inspector={inspector}
              setInspector={setInspector}
              inspectorLoading={inspectorLoading}
              inspectorSearch={inspectorSearch}
              setInspectorSearch={setInspectorSearch}
              collapsedBlocks={collapsedBlocks}
              setCollapsedBlocks={setCollapsedBlocks}
              expandedModules={expandedModules}
              setExpandedModules={setExpandedModules}
              userNameDraft={userNameDraft}
              setUserNameDraft={setUserNameDraft}
              userPersonaDraft={userPersonaDraft}
              setUserPersonaDraft={setUserPersonaDraft}
              authorsNoteDraft={authorsNoteDraft}
              setAuthorsNoteDraft={setAuthorsNoteDraft}
              keepTailDraft={keepTailDraft}
              setKeepTailDraft={setKeepTailDraft}
              warnKDraft={warnKDraft}
              setWarnKDraft={setWarnKDraft}
              canSendMessage={canSendMessage}
              sendToChat={sendToChat}
              callTool={callTool}
              openInspector={openInspector}
              toggleLoreEntry={toggleLoreEntry}
              requestConfirm={requestConfirm}
              copyText={copyText}
              showToast={showToast}
              setTab={setTab}
              readerWidthPx={readerWidthPx}
            />
          )}

          {state && tab === 'logs' && (
            <LogsTab
              state={state}
              busy={busy}
              callTool={callTool}
              copyText={copyText}
              readerWidthPx={readerWidthPx}
            />
          )}
        </div>

        {tab === 'reader' && (unreadFloorNum !== null || showScrollToBottom) && (
          <button
            className={`scroll-bottom-pill ${unreadFloorNum !== null ? 'has-new' : ''} ${showFloorRail ? 'with-rail' : ''}`}
            title={unreadFloorNum !== null ? `跳转到新楼 #${unreadFloorNum}` : '快速直达最新楼层'}
            onClick={() => {
              if (unreadFloorNum !== null) {
                const target = `floor-${unreadFloorNum}`;
                setUnreadFloorNum(null);
                jumpToNavKey(target);
              } else {
                scrollToBottom('smooth');
              }
            }}
          >
            {unreadFloorNum !== null
              ? `↓ 新楼 #${unreadFloorNum}`
              : `↓ 回到最新${actualLastTurn ? ` (#${actualLastTurn.floor})` : ''}`}
          </button>
        )}

        {showFloorRail && (
          <nav
            ref={floorRailRef}
            className="floor-rail"
            aria-label="楼层快速导航"
            onMouseEnter={cancelRailHide}
            onMouseLeave={scheduleRailHide}
          >
            <button
              className="rail-step-btn"
              disabled={activeNavIdx <= 0}
              title="直达顶部 (#0)"
              onClick={() => scrollToTop('smooth')}
            >
              ⤒
            </button>
            <button
              className="rail-step-btn"
              disabled={activeNavIdx <= 0}
              title="上一楼（Alt+↑）"
              onClick={() => {
                const prev = navItems[Math.max(0, activeNavIdx - 1)];
                if (prev) jumpToNavKey(prev.key, prev.arc);
              }}
            >
              ↑
            </button>
            <div className="floor-rail-list">
              {railEntries.map((entry) => {
                if (entry.kind === 'group') {
                  const isActiveGroup = entry.id === activeRailEntryId;
                  const isHoveredGroup =
                    hoveredRail?.kind === 'group' && hoveredRail.group.id === entry.id;
                  const pillClasses = [
                    'rail-pill',
                    entry.hasStarred ? 'starred' : '',
                    isActiveGroup ? 'active' : '',
                    isHoveredGroup ? 'hovered' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <button
                      key={entry.id}
                      ref={(el) => {
                        railDotElsRef.current[entry.id] = el;
                      }}
                      className="rail-pill-btn"
                      aria-label={`${entry.title}（${entry.items.length} 楼）`}
                      onClick={() => {
                        const target =
                          entry.items.find((i) => i.key === currentActiveKey) || entry.items[0];
                        if (target) jumpToNavKey(target.key, target.arc);
                        setHoveredRail(null);
                      }}
                      onMouseEnter={(e) => {
                        cancelRailHide();
                        const rect = e.currentTarget.getBoundingClientRect();
                        setHoveredRail({
                          kind: 'group',
                          group: entry,
                          y: rect.top + rect.height / 2,
                          rightPx: getRailPopoverRightPx(),
                        });
                      }}
                    >
                      <span className={pillClasses} />
                    </button>
                  );
                }

                const { item } = entry;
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
                    key={entry.id}
                    ref={(el) => {
                      railDotElsRef.current[entry.id] = el;
                    }}
                    className="rail-dot-btn"
                    aria-label={`跳转到 ${item.label}`}
                    onClick={() => {
                      jumpToNavKey(item.key, item.arc);
                      setHoveredRail(null);
                    }}
                    onMouseEnter={(e) => {
                      cancelRailHide();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setHoveredRail({
                        kind: 'single',
                        item,
                        y: rect.top + rect.height / 2,
                        rightPx: getRailPopoverRightPx(),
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
                if (next) jumpToNavKey(next.key, next.arc);
              }}
            >
              ↓
            </button>
            <button
              className="rail-step-btn"
              disabled={!showScrollToBottom && activeNavIdx >= navItems.length - 1}
              title="直达底部（最新楼层）"
              onClick={() => scrollToBottom('smooth')}
            >
              ⤓
            </button>
          </nav>
        )}

        {showFloorRail && hoveredRail?.kind === 'single' && (
          <div
            className="rail-tooltip"
            style={{
              right: `${hoveredRail.rightPx}px`,
              top: `${Math.max(88, Math.min(window.innerHeight - 54, hoveredRail.y))}px`,
            }}
          >
            <div className="rail-tooltip-head">
              <span>{hoveredRail.item.label}</span>
              {hoveredRail.item.badge && (
                <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>
                  {hoveredRail.item.badge}
                </span>
              )}
            </div>
            {hoveredRail.item.preview && (
              <div className="rail-tooltip-body">{hoveredRail.item.preview}</div>
            )}
          </div>
        )}

        {showFloorRail && hoveredRail?.kind === 'group' && (() => {
          const estHeight = Math.min(340, 62 + hoveredRail.group.items.length * 29);
          const half = estHeight / 2;
          const clampedTop = Math.max(
            72 + half,
            Math.min(window.innerHeight - 16 - half, hoveredRail.y),
          );
          return (
            <div
              className="rail-group-popover"
              role="dialog"
              aria-label={hoveredRail.group.title}
              style={{
                right: `${hoveredRail.rightPx}px`,
                top: `${Math.max(72, clampedTop)}px`,
              }}
              onMouseEnter={cancelRailHide}
              onMouseLeave={scheduleRailHide}
            >
              <div className="rail-group-head">
                <div className="rail-group-title">{hoveredRail.group.title}</div>
                <div className="rail-group-sub">{hoveredRail.group.subtitle}</div>
              </div>
              <div className="rail-group-list">
                {hoveredRail.group.items.map((item) => {
                  const isCurrent = item.key === currentActiveKey;
                  const clock = formatRailItemClock(item.timestamp);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`rail-group-row ${isCurrent ? 'active' : ''}`}
                      onClick={() => {
                        jumpToNavKey(item.key, item.arc);
                        setHoveredRail(null);
                      }}
                    >
                      <span className="rail-group-row-meta">
                        {item.starred && <span className="rail-group-star">★</span>}
                        <span>{item.label}</span>
                        {clock && <span className="rail-group-clock">{clock}</span>}
                      </span>
                      <span className="rail-group-row-text">
                        {item.preview || item.badge || item.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<AgyTavernApp />);
