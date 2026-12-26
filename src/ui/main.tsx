import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { createHostTransport, type HostTransport } from './host-transport';
import './styles.css';
import { HighlightText, RichPanelContent, RpMarkdown } from './markdown';
import { applyLayeredCustomCssToDocument } from './html-panel';
import { collectRenderedSearchHits, type ReaderSearchHitInfo } from './reader-search';
import { SetupTab } from './SetupTab';
import { HelpModal } from './HelpModal';
import {
  canUseDirectHttpMedia,
  CgComposerModal,
  CgGalleryModal,
  CgLightboxModal,
  FloorCgStrip,
  type CgComposerDraft,
  type CgLightboxTarget,
} from './CgStudio';
import {
  buildRailEntries,
  formatRailItemClock,
  type RailGroupEntry,
  type RailNavItem,
} from './rail-groups';
import {
  formatBranchLabel,
  isStudioState,
  substituteGreetingMacros,
  UI_CLIENT_VERSION,
  type FullCardAsset,
  type FullPresetAsset,
  type FullWorldbookAsset,
  type InspectorState,
  type McpToolResult,
  type SettingsSubTab,
  type StudioState,
  type TabKey,
  type ToastMsg,
  type UpdateCheckInfo,
} from './ui-types';

function toDispatchAction(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'rp_app_archive_ops' && args.action === 'save_taste') return 'save_taste';
  return toolName.startsWith('rp_app_') ? toolName.slice('rp_app_'.length) : toolName;
}

function isMcpToolMismatchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /MCP error\s*-?7|tool\s+not\s+found|unknown\s+tool|rp_app_dispatch/i.test(msg);
}

function AgyTavernApp() {
  const transportRef = useRef<HostTransport | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const floorElsRef = useRef<Record<string, HTMLDivElement | null>>({});
  const railDotElsRef = useRef<Record<string, HTMLButtonElement | null>>({});
  const readerEndRef = useRef<HTMLDivElement | null>(null);
  const stickyDockRef = useRef<HTMLDivElement | null>(null);
  const readerSearchInputRef = useRef<HTMLInputElement | null>(null);
  const searchHitElsRef = useRef<HTMLElement[]>([]);
  const searchHitRowElsRef = useRef<Record<number, HTMLButtonElement | null>>({});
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
  const [hostMode, setHostMode] = useState<'agy-sidecar' | 'mcp-app'>('mcp-app');
  const [canSendMessage, setCanSendMessage] = useState(false);
  const [canSwitchConversation, setCanSwitchConversation] = useState(false);
  const [canOpenFile, setCanOpenFile] = useState(false);
  const wantsCodexTargetRef = useRef(false);
  const [state, setState] = useState<StudioState | null>(null);
  const [tab, setTab] = useState<TabKey>('reader');
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>('general');
  const [busy, setBusy] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const [toast, setToast] = useState<ToastMsg | null>(null);
  const [mcpMismatchNotice, setMcpMismatchNotice] = useState<string | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckInfo | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const didAutoUpdateCheckRef = useRef(false);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [unreadFloorNum, setUnreadFloorNum] = useState<number | null>(null);
  const [editingNoteTurnId, setEditingNoteTurnId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [amendComposer, setAmendComposer] = useState<{
    mode: 'replace' | 'splice';
    floor: number;
    anchor: string;
    instruction: string;
  } | null>(null);
  const [cgComposer, setCgComposer] = useState<CgComposerDraft | null>(null);
  const [cgLightbox, setCgLightbox] = useState<CgLightboxTarget | null>(null);
  const [cgGalleryOpen, setCgGalleryOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [dismissedCgCueFloors, setDismissedCgCueFloors] = useState<Record<number, boolean>>({});
  const [cgMediaCache, setCgMediaCache] = useState<Record<string, string>>({});
  const cgMediaInFlightRef = useRef<Set<string>>(new Set());
  const [selectionCgPill, setSelectionCgPill] = useState<{
    floor: number;
    text: string;
    x: number;
    y: number;
  } | null>(null);
  const [onboardingDragOver, setOnboardingDragOver] = useState(false);
  const onboardingFileRef = useRef<HTMLInputElement | null>(null);
  const [userNameDraft, setUserNameDraft] = useState('User');
  const [userPersonaDraft, setUserPersonaDraft] = useState('');
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState('');
  const [keepTailDraft, setKeepTailDraft] = useState(5);
  const [warnKDraft, setWarnKDraft] = useState(300);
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
  const [editingPopoverVars, setEditingPopoverVars] = useState<string | null>(null);
  const [popoverVarsErr, setPopoverVarsErr] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [immersiveMode, setImmersiveMode] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [readerSearch, setReaderSearch] = useState('');
  const [readerStarredOnly, setReaderStarredOnly] = useState(false);
  const [searchHits, setSearchHits] = useState<ReaderSearchHitInfo[]>([]);
  const [activeSearchHitIdx, setActiveSearchHitIdx] = useState(0);
  const [searchHitListOpen, setSearchHitListOpen] = useState(true);
  const [searchScrollTick, setSearchScrollTick] = useState(0);
  const prevHighlightQueryRef = useRef('');
  const [loadedFullPriorTurns, setLoadedFullPriorTurns] = useState<{
    key: string;
    turns: StudioState['priorArcTurns'];
  } | null>(null);
  const [loadingOlderPrior, setLoadingOlderPrior] = useState(false);

  // Setup & inspector state
  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>({});
  const [inspector, setInspector] = useState<InspectorState | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [inspectorSearch, setInspectorSearch] = useState('');
  const [collapsedBlocks, setCollapsedBlocks] = useState<Record<string, boolean>>({});

  const syncSigRef = useRef('');
  const stateVersionRef = useRef('');
  const hasStateRef = useRef(false);
  const avatarCacheRef = useRef<Map<string, { key: string; dataUrl: string | null }>>(new Map());
  const avatarFetchInFlightRef = useRef(false);
  const lastDraftSyncRef = useRef({
    campId: '',
    userName: 'User',
    userPersona: '',
    authorsNote: '',
  });
  // Per-iframe isolated view context (prevents cross-tab branch clobbering across host frames)
  const viewCtxRef = useRef<{ campaignId: string; branchId: string }>({
    campaignId: '',
    branchId: '',
  });
  const sidecarConvIdRef = useRef<string>('');
  const manualStandbyRef = useRef<boolean>(false);
  const pollInFlightRef = useRef<boolean>(false);
  const toolInFlightRef = useRef<number>(0);
  const mutationSeqRef = useRef<number>(0);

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

  // Clamp Aa / Lore popovers horizontally inside the visible pane so narrow wrapped toolbars never clip left/right
  useLayoutEffect(() => {
    if (!typographyOpen && !lorePopoverOpen) return;

    const clampPopover = (anchorEl: HTMLDivElement | null, selector: string, idealWidth: number) => {
      if (!anchorEl) return;
      const pop = anchorEl.querySelector<HTMLElement>(selector);
      if (!pop) return;
      const margin = 10;
      const scroller = mainScrollRef.current;
      const scrollerRect = scroller?.getBoundingClientRect();
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const boundLeft = (scrollerRect ? Math.max(0, scrollerRect.left) : 0) + margin;
      const visibleRightEdge = scrollerRect
        ? scrollerRect.left + (scroller!.clientWidth || scrollerRect.width)
        : vw;
      const boundRight = Math.max(boundLeft + 160, visibleRightEdge - margin);
      const effectiveWidth = Math.min(idealWidth, boundRight - boundLeft);
      const anchorRect = anchorEl.getBoundingClientRect();
      // Prefer right-aligning with the trigger button on wide panes, clamped inside [boundLeft, boundRight - effectiveWidth]
      const targetViewportLeft = Math.min(
        boundRight - effectiveWidth,
        Math.max(boundLeft, anchorRect.right - effectiveWidth),
      );
      pop.style.width = `${Math.round(effectiveWidth)}px`;
      pop.style.right = 'auto';
      pop.style.left = `${Math.round(targetViewportLeft - anchorRect.left)}px`;
    };

    const updatePositions = () => {
      if (lorePopoverOpen) clampPopover(lorePopoverRef.current, '.lore-vars-popover', 320);
      if (typographyOpen) clampPopover(typographyPopoverRef.current, '.typography-popover', 268);
    };

    updatePositions();
    window.addEventListener('resize', updatePositions);
    const ro =
      typeof ResizeObserver !== 'undefined' && mainScrollRef.current
        ? new ResizeObserver(updatePositions)
        : null;
    if (ro && mainScrollRef.current) ro.observe(mainScrollRef.current);
    return () => {
      window.removeEventListener('resize', updatePositions);
      ro?.disconnect();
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
      if (next.serverVersion && next.serverVersion !== UI_CLIENT_VERSION) {
        setMcpMismatchNotice(
          `界面已更新至 v${UI_CLIENT_VERSION}，但后台服务仍是 v${next.serverVersion}。请在 Plugins → Installed → MCP Servers 中对 agy-tavern 点 Restart，或重启 Antigravity。`,
        );
      } else {
        setMcpMismatchNotice(null);
      }

      if (next.stateVersion) {
        stateVersionRef.current = next.stateVersion;
      }

      // Merge cached card avatars (including activeCard!) so lightweight polls & cold boots omit
      // multi-MB PNG base64 payloads and lazily fetch missing avatars once per session via `get_avatars`.
      const missingAvatarSet = new Set<string>();
      const mergedCards = (next.cards || []).map((c) => {
        const key = c.avatarKey || '';
        if (c.avatarDataUrl !== undefined) {
          avatarCacheRef.current.set(c.id, { key, dataUrl: c.avatarDataUrl ?? null });
          return c;
        }
        const cached = avatarCacheRef.current.get(c.id);
        if (cached && cached.key === key) {
          return { ...c, avatarDataUrl: cached.dataUrl };
        }
        if (key) {
          missingAvatarSet.add(c.id);
        }
        return { ...c, avatarDataUrl: cached?.dataUrl ?? null };
      });
      let mergedActiveCard = next.activeCard;
      if (mergedActiveCard) {
        const acKey = mergedActiveCard.avatarKey || '';
        if (mergedActiveCard.avatarDataUrl !== undefined) {
          avatarCacheRef.current.set(mergedActiveCard.id, {
            key: acKey,
            dataUrl: mergedActiveCard.avatarDataUrl ?? null,
          });
        } else {
          const cachedAc = avatarCacheRef.current.get(mergedActiveCard.id);
          if (cachedAc && (!acKey || cachedAc.key === acKey)) {
            mergedActiveCard = { ...mergedActiveCard, avatarDataUrl: cachedAc.dataUrl };
          } else {
            if (acKey) missingAvatarSet.add(mergedActiveCard.id);
            mergedActiveCard = { ...mergedActiveCard, avatarDataUrl: cachedAc?.dataUrl ?? null };
          }
        }
      }
      const missingAvatarCardIds = Array.from(missingAvatarSet);
      const hydratedNext: StudioState = {
        ...next,
        cards: mergedCards,
        activeCard: mergedActiveCard,
      };

      if (missingAvatarCardIds.length > 0 && transportRef.current && !avatarFetchInFlightRef.current) {
        avatarFetchInFlightRef.current = true;
        transportRef.current
          .dispatch('get_avatars', { cardIds: missingAvatarCardIds })
          .then((res) => {
            const avs = (res as McpToolResult)?.structuredContent?.avatars as
              | Record<string, string | null>
              | undefined;
            if (!avs) return;
            for (const c of hydratedNext.cards) {
              if (c.id in avs) {
                avatarCacheRef.current.set(c.id, { key: c.avatarKey || '', dataUrl: avs[c.id] ?? null });
              }
            }
            if (hydratedNext.activeCard && hydratedNext.activeCard.id in avs) {
              avatarCacheRef.current.set(hydratedNext.activeCard.id, {
                key: hydratedNext.activeCard.avatarKey || '',
                dataUrl: avs[hydratedNext.activeCard.id] ?? null,
              });
            }
            setState((prev) =>
              prev
                ? {
                    ...prev,
                    cards: prev.cards.map((c) =>
                      c.id in avs ? { ...c, avatarDataUrl: avs[c.id] ?? null } : c,
                    ),
                    activeCard:
                      prev.activeCard && prev.activeCard.id in avs
                        ? { ...prev.activeCard, avatarDataUrl: avs[prev.activeCard.id] ?? null }
                        : prev.activeCard,
                  }
                : prev,
            );
          })
          .catch(() => {
            // ignore transient avatar fetch errors
          })
          .finally(() => {
            avatarFetchInFlightRef.current = false;
          });
      }

      const nextCampId = hydratedNext.activeCampaign?.id || '';
      const nextBranchId = hydratedNext.activeBranch?.id || '';

      if (!isPoll) {
        if (nextCampId) {
          manualStandbyRef.current = false;
          viewCtxRef.current = { campaignId: nextCampId, branchId: nextBranchId };
        } else {
          viewCtxRef.current = {
            campaignId: manualStandbyRef.current ? '__none__' : '',
            branchId: '',
          };
        }
      } else if (!viewCtxRef.current.campaignId && nextCampId) {
        manualStandbyRef.current = false;
        viewCtxRef.current = { campaignId: nextCampId, branchId: nextBranchId };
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
        extIds: next.activeCampaign?.activeExtensionIds || [],
        defExts: next.config?.defaultExtensionIds ?? null,
        exts: (next.extensions || []).map((e) => e.id).join(','),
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
        fgConv: next.foregroundConversation
          ? `${next.foregroundConversation.conversationId}:${next.foregroundConversation.campaignId}:${next.foregroundConversation.bindable ? 1 : 0}:${next.foregroundConversation.sessionInjected ? 1 : 0}`
          : '',
        branchSort: next.config?.branchSortOrder || 'recent',
        cardSort: next.config?.cardSortOrder || 'recent',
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
        hideHookNotices: next.config?.hideHookNotices !== false,
        stopContinuationLimit: next.config?.stopContinuationLimit ?? 6,
        draftLen: next.archiveDraft?.length || 0,
        archLen: next.archive?.length || 0,
        cards: next.cards?.length || 0,
        activeAvatar: Boolean(hydratedNext.activeCard?.avatarDataUrl),
        wbs: next.worldbooks?.length || 0,
        presets: next.presets?.length || 0,
        activePreset: next.activePreset?.id,
        enabledMods: next.activePreset?.modules?.filter((m) => m.enabled).length || 0,
        varsLen: Object.keys(next.campaignVars || {}).length,
        varsJson: JSON.stringify(next.campaignVars || {}),
        realTok: next.liveTelemetry?.realContextTokens || 0,
        userTurns: next.liveTelemetry?.totalUserTurns || 0,
        triggeredLore: next.triggeredLore?.length || 0,
        personas: (next.personas || []).map((p) => `${p.id}:${p.updatedAt}`).join(','),
        archiveSnapshots: next.archiveSnapshots?.length || 0,
        tasteGlobal: next.tasteAnchors?.global?.length || 0,
        tasteCard: next.tasteAnchors?.card?.length || 0,
        tasteCardPreset: next.tasteAnchors?.cardPreset?.length || 0,
        tasteCardId: next.tasteAnchors?.cardId || '',
        tastePresetId: next.tasteAnchors?.presetId || '',
        tasteCardPresetMapSig: Object.entries(next.tasteAnchors?.cardPresetMap || {})
          .map(([k, v]) => `${k}:${v.length}`)
          .sort()
          .join(','),
        tasteCamp: next.tasteAnchors?.campaign?.length || 0,
        dataWarnings: next.dataWarnings?.length || 0,
        themePreset: next.config?.themePreset || 'auto',
        safeMode: Boolean(next.config?.customCssSafeMode),
        cssSig: `${next.resolvedCss?.globalCss?.length || 0}:${next.resolvedCss?.presetCss?.length || 0}:${next.resolvedCss?.cardCss?.length || 0}`,
      });
      if (isPoll && sig === syncSigRef.current) return;
      syncSigRef.current = sig;
      setState(hydratedNext);
      if (!isPoll) {
        if (hydratedNext.focusTab) {
          const ft = hydratedNext.focusTab as string;
          if (
            ft === 'reader' ||
            ft === 'campaigns' ||
            ft === 'worldbooks' ||
            ft === 'persona' ||
            ft === 'presets' ||
            ft === 'settings'
          ) {
            setTab(ft);
          } else if (ft === 'setup') {
            setTab('campaigns');
          } else {
            setTab('reader');
          }
        }
        if (hydratedNext.toast) showToast(hydratedNext.toast, 'ok');
        if (hydratedNext.activeCampaign) {
          const ac = hydratedNext.activeCampaign;
          const prevSync = lastDraftSyncRef.current;
          const campSwitched = prevSync.campId !== ac.id;
          const srvUserName = ac.userName || 'User';
          const srvPersona = ac.userPersona || '';
          const srvNote = ac.authorsNote || '';
          if (campSwitched || srvUserName !== prevSync.userName) {
            setUserNameDraft(srvUserName);
          }
          if (campSwitched || srvPersona !== prevSync.userPersona) {
            setUserPersonaDraft(srvPersona);
          }
          if (campSwitched || srvNote !== prevSync.authorsNote) {
            setAuthorsNoteDraft(srvNote);
          }
          lastDraftSyncRef.current = {
            campId: ac.id,
            userName: srvUserName,
            userPersona: srvPersona,
            authorsNote: srvNote,
          };
          setKeepTailDraft(ac.keepTailTurns ?? 5);
          setWarnKDraft(ac.warnTokenK ?? 300);
        }
      }
    },
    [showToast],
  );

  const callTool = useCallback(
    async (name: string, args: Record<string, unknown> = {}): Promise<McpToolResult | null> => {
      const transport = transportRef.current;
      if (!transport) return null;
      const action = typeof args.action === 'string' ? args.action : '';
      const isCampaignChange =
        name === 'rp_app_update_campaign' &&
        (action === 'switch' ||
          action === 'create' ||
          action === 'new_run' ||
          action === 'delete_campaign');

      // Automatically inject THIS iframe's isolated campaignId/branchId into rp_app_* calls
      const scopedArgs: Record<string, unknown> = { ...args };
      const curView = viewCtxRef.current;
      const scopedTools = new Set([
        'rp_app_get_state',
        'rp_app_update_campaign',
        'rp_app_toggle_floor_meta',
        'rp_app_save_taste',
        'rp_app_archive_ops',
        'rp_app_search_floors',
        'rp_app_export_asset',
        'rp_app_upload_asset',
        'rp_app_import_st',
        'rp_app_manage_asset',
        'rp_app_cg_action',
      ]);
      if (scopedTools.has(name) && !isCampaignChange) {
        if (!('campaignId' in scopedArgs) && curView.campaignId) {
          scopedArgs.campaignId = curView.campaignId;
        } else if (!('campaignId' in scopedArgs) && !curView.campaignId && !('standby' in scopedArgs)) {
          scopedArgs.standby = true;
        }
        if (!('branchId' in scopedArgs) && curView.branchId) {
          scopedArgs.branchId = curView.branchId;
        }
      }

      mutationSeqRef.current += 1;
      toolInFlightRef.current += 1;
      setBusy(true);
      try {
        const dispatchAction = toDispatchAction(name, scopedArgs);
        const res = await transport.dispatch(dispatchAction, scopedArgs);
        if (res?.isError) {
          const msg = res.content?.[0]?.text || '服务器返回错误';
          if (isMcpToolMismatchError(msg)) {
            setMcpMismatchNotice(
              '插件已升级，但后台服务尚未重启。请在 Plugins → Installed 中重启 agy-tavern，或重启 Antigravity。',
            );
          }
          showToast(msg.replace(/^Error:\s*/i, ''), 'error');
          return res;
        }
        const sc = res?.structuredContent;
        if (isStudioState(sc)) {
          mutationSeqRef.current += 1;
          applyIncomingState(sc);
        }
        return res;
      } catch (err) {
        if (isMcpToolMismatchError(err)) {
          setMcpMismatchNotice(
            '插件已升级，但后台服务尚未重启。请在 Plugins → Installed 中重启 agy-tavern，或重启 Antigravity。',
          );
        }
        showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, 'error');
        return null;
      } finally {
        toolInFlightRef.current = Math.max(0, toolInFlightRef.current - 1);
        setBusy(false);
      }
    },
    [applyIncomingState, showToast],
  );

  useEffect(() => {
    const transport = createHostTransport();
    transportRef.current = transport;

    const unsubResult = transport.onToolResult((result) => {
      const sc = result?.structuredContent;
      if (isStudioState(sc)) {
        applyIncomingState(sc);
      } else if (sc && typeof sc === 'object' && (sc as { tab?: unknown }).tab === 'setup') {
        setTab('campaigns');
      }
    });

    let fallbackTimer: number | undefined;
    let disposed = false;

    const hydrateInitialState = async () => {
      if (disposed || hasStateRef.current) return;
      try {
        const res = await transport.dispatch('get_state', {
          standby: true,
          omitCardListAvatars: true,
        });
        if (disposed) return;
        const sc = res?.structuredContent;
        if (isStudioState(sc)) applyIncomingState(sc);
      } catch (err) {
        if (disposed) return;
        setLoadPhase('error');
        if (isMcpToolMismatchError(err)) {
          setMcpMismatchNotice(
            '插件已升级，但后台服务尚未重启。请在 Plugins → Installed 中重启 agy-tavern，或重启 Antigravity。',
          );
        }
        showToast(`读取状态失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    };

    transport
      .connect()
      .then((caps) => {
        if (disposed) return;
        setConnected(true);
        setHostMode(caps.mode);
        setCanSendMessage(caps.canSendMessage);
        setCanSwitchConversation(caps.canSwitchConversation);
        setCanOpenFile(caps.canOpenFile);
        wantsCodexTargetRef.current = caps.wantsCodexTarget;
        sidecarConvIdRef.current = transport.getConversationId();
        if (!hasStateRef.current) {
          setLoadPhase('syncing');
          if (caps.mode === 'agy-sidecar') {
            void hydrateInitialState();
          } else {
            fallbackTimer = window.setTimeout(() => {
              void hydrateInitialState();
            }, 120);
          }
        }
      })
      .catch((err) => {
        if (disposed) return;
        setLoadPhase('error');
        showToast(`连接宿主失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      });

    return () => {
      disposed = true;
      unsubResult();
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      transport.dispose();
    };
  }, [applyIncomingState, showToast]);

  useEffect(() => {
    if (!connected) return;
    const isFrameHidden = () =>
      document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
    let wasHidden = isFrameHidden();

    const pollOnce = async () => {
      if (isFrameHidden()) {
        wasHidden = true;
        return;
      }
      if (pollInFlightRef.current || toolInFlightRef.current > 0) return;
      const transport = transportRef.current;
      if (!transport) return;

      const curConv = transport.getConversationId();
      if (transport.mode === 'agy-sidecar' && curConv !== sidecarConvIdRef.current) {
        sidecarConvIdRef.current = curConv;
        manualStandbyRef.current = false;
        viewCtxRef.current = { campaignId: '', branchId: '' };
        stateVersionRef.current = '';
      }

      const seqAtStart = mutationSeqRef.current;
      pollInFlightRef.current = true;
      try {
        const curView = viewCtxRef.current;
        const res = await transport.dispatch(
          'get_state',
          {
            ...(curView.campaignId ? { campaignId: curView.campaignId } : { standby: true }),
            ...(curView.branchId ? { branchId: curView.branchId } : {}),
            ...(stateVersionRef.current ? { sinceVersion: stateVersionRef.current } : {}),
            omitCardListAvatars: true,
          },
          { backgroundPoll: true },
        );
        if (mutationSeqRef.current !== seqAtStart || toolInFlightRef.current > 0) return;
        const sc = res?.structuredContent;
        if (sc && (sc as { unchanged?: boolean }).unchanged === true) return;
        if (isStudioState(sc)) applyIncomingState(sc, true);
      } catch {
        // ignore transient poll errors
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const wakeIfVisible = () => {
      if (isFrameHidden()) {
        wasHidden = true;
        return;
      }
      if (!wasHidden) return;
      wasHidden = false;
      void pollOnce();
    };

    document.addEventListener('visibilitychange', wakeIfVisible);
    window.addEventListener('resize', wakeIfVisible);
    const timer = window.setInterval(() => {
      void pollOnce();
    }, 2500);
    return () => {
      document.removeEventListener('visibilitychange', wakeIfVisible);
      window.removeEventListener('resize', wakeIfVisible);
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
      const transport = transportRef.current;
      if (!transport) return;
      setInspectorLoading(true);
      setInspectorSearch('');
      setCollapsedBlocks({});
      try {
        const res = await transport.dispatch('inspect_asset', id ? { kind, id } : { kind });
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

  // Apply 3-layer custom CSS + built-in theme whenever state updates
  useEffect(() => {
    applyLayeredCustomCssToDocument(document, state?.resolvedCss || null);
  }, [state?.resolvedCss]);

  // Emergency Safe Mode hotkey (Ctrl+Shift+Alt+0) + Esc exits immersive mode
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.altKey && (e.key === '0' || e.code === 'Digit0')) {
        e.preventDefault();
        const nextSafe = !Boolean(state?.config?.customCssSafeMode);
        void callTool('rp_app_update_campaign', {
          action: 'update_ui_config',
          customCssSafeMode: nextSafe,
        });
        showToast(
          nextSafe
            ? '🛡 已进入 CSS 安全模式，自定义样式已停用（Ctrl+Shift+Alt+0 恢复）'
            : '已退出 CSS 安全模式，自定义样式已恢复',
          'info',
        );
        return;
      }
      if (e.key === 'Escape' && immersiveMode) {
        setImmersiveMode(false);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [state?.config?.customCssSafeMode, immersiveMode, callTool, showToast]);

  // Immune Shadow DOM Safe Mode rescue button (unbreakable even if user CSS sets `body * { display: none !important }`)
  useEffect(() => {
    const active = Boolean(
      state?.resolvedCss?.hasAnyCustomCss || state?.config?.customCssSafeMode,
    );
    const HOST_ID = 'agy-safe-mode-shadow-host';
    let host = document.getElementById(HOST_ID);
    if (!active) {
      if (host) host.remove();
      return;
    }
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('style', 'all: initial; position: fixed; left: 8px; bottom: 8px; z-index: 2147483647;');
      document.body.appendChild(host);
    }
    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    const isSafe = Boolean(state?.config?.customCssSafeMode);
    shadow.replaceChildren();
    const st = document.createElement('style');
    st.textContent = `
      button {
        all: initial;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        line-height: 1;
        padding: 5px 8px;
        border-radius: 999px;
        cursor: pointer;
        border: 1px solid ${isSafe ? '#f59e0b' : 'rgba(217,168,108,0.35)'};
        background: ${isSafe ? '#291f0d' : 'rgba(23,21,19,0.78)'};
        color: ${isSafe ? '#fbbf24' : '#d9a86c'};
        opacity: ${isSafe ? '0.96' : '0.45'};
        transition: opacity 0.15s;
      }
      button:hover { opacity: 1; }
    `;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = isSafe ? '🛡 安全模式 · 恢复 CSS' : '🛡';
    btn.title = isSafe
      ? 'CSS 安全模式中，点击恢复自定义样式（Ctrl+Shift+Alt+0）'
      : '样式错乱时点此进入安全模式（Ctrl+Shift+Alt+0）';
    btn.addEventListener('click', () => {
      void callTool('rp_app_update_campaign', {
        action: 'update_ui_config',
        customCssSafeMode: !isSafe,
      });
    });
    shadow.append(st, btn);
    return () => {
      // keep host synced on next effect
    };
  }, [state?.resolvedCss?.hasAnyCustomCss, state?.config?.customCssSafeMode, callTool]);

  const runUpdateCheck = useCallback(
    async (force = false) => {
      const transport = transportRef.current;
      if (!transport) return;
      if (force) setCheckingUpdate(true);
      try {
        const res = await transport.dispatch('check_update', { force });
        const info = res?.structuredContent?.updateInfo as UpdateCheckInfo | undefined;
        if (info) {
          setUpdateInfo(info);
          if (info.hasUpdate) setUpdateBannerDismissed(false);
          if (force) {
            if (info.hasUpdate) {
              showToast(`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}）`, 'ok');
            } else if (info.status === 'offline') {
              showToast('无法连接 GitHub，已跳过更新检查', 'info');
            } else {
              showToast(`当前已是最新版本 v${info.currentVersion}`, 'ok');
            }
          }
        }
      } catch {
        if (force) showToast('检查更新失败，请检查网络', 'error');
      } finally {
        if (force) setCheckingUpdate(false);
      }
    },
    [showToast],
  );

  const runApplyUpdate = useCallback(async () => {
    const transport = transportRef.current;
    if (!transport || applyingUpdate) return;
    setApplyingUpdate(true);
    try {
      const res = await transport.dispatch('apply_update', {
        ...(updateInfo?.downloadZipUrl ? { downloadZipUrl: updateInfo.downloadZipUrl } : {}),
      });
      const upd = res?.structuredContent?.updateResult as
        | { ok?: boolean; message?: string; restartRequired?: boolean }
        | undefined;
      if (upd?.ok) {
        showToast(upd.message || '更新完成，请重启 MCP 服务生效', 'ok');
        setUpdateBannerDismissed(true);
        if (upd.restartRequired) {
          setMcpMismatchNotice(
            upd.message || '更新完成，请在 Plugins → Installed → MCP Servers 中对 agy-tavern 点 Restart。',
          );
        }
      } else {
        showToast(upd?.message || '自动更新失败，请前往 GitHub Releases 手动更新', 'error');
      }
    } catch (err) {
      showToast(`更新失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setApplyingUpdate(false);
    }
  }, [applyingUpdate, updateInfo?.downloadZipUrl, showToast]);

  // Non-blocking background update check once per session open (silently skips on network failure)
  useEffect(() => {
    if (!connected || !state || didAutoUpdateCheckRef.current) return;
    didAutoUpdateCheckRef.current = true;
    if (state.config.autoCheckUpdates === false || state.codexReader) return;
    const t = window.setTimeout(() => {
      void runUpdateCheck(false);
    }, 1200);
    return () => window.clearTimeout(t);
  }, [connected, Boolean(state), state?.config.autoCheckUpdates, runUpdateCheck]);

  const openConversation = useCallback((conversationId: string) => {
    const ok = transportRef.current?.openConversation(conversationId);
    if (!ok) {
      showToast('当前视图不支持直接切换对话，请使用复制链接或 /sessions', 'info');
    }
  }, [showToast]);

  const openFile = useCallback((fileUri: string) => {
    transportRef.current?.openFile(fileUri);
  }, []);

  const useDirectHttpMedia = useMemo(() => canUseDirectHttpMedia(hostMode), [hostMode]);

  const requestLazyCgMedia = useCallback((campaignId: string, file: string) => {
    const key = `${campaignId}:${file}`;
    if (!campaignId || !file || cgMediaInFlightRef.current.has(key)) return;
    const transport = transportRef.current;
    if (!transport) return;
    cgMediaInFlightRef.current.add(key);
    void transport
      .dispatch('get_cg_media', { campaignId, file })
      .then((res) => {
        const sc = res?.structuredContent as { dataUrl?: string } | undefined;
        if (sc?.dataUrl) {
          setCgMediaCache((prev) => ({ ...prev, [key]: sc.dataUrl! }));
        }
      })
      .catch(() => {
        // ignore transient lazy media failure
      })
      .finally(() => {
        cgMediaInFlightRef.current.delete(key);
      });
  }, []);

  const runCgAction = useCallback(
    async (payload: Record<string, unknown>) => {
      const res = await callTool('rp_app_cg_action', payload);
      const sc = res?.structuredContent as
        | {
            copyPrompt?: string;
            artConversationId?: string;
            openArtStudio?: boolean;
            toast?: string;
          }
        | undefined;
      if (sc?.copyPrompt) {
        await copyText(sc.copyPrompt, sc.toast || '已复制美术室指令到剪贴板');
      }
      if (sc?.openArtStudio && sc?.artConversationId && canSwitchConversation) {
        openConversation(sc.artConversationId);
      }
      return res;
    },
    [callTool, canSwitchConversation, copyText, openConversation],
  );

  // Floating "🎨 画这一段" pill when user selects text inside any story floor
  useEffect(() => {
    if (tab !== 'reader' || !state?.activeCampaign) {
      setSelectionCgPill(null);
      return;
    }
    const updateSelectionPill = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionCgPill(null);
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 6 || text.length > 1500) {
        setSelectionCgPill(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const commonNode =
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? (range.commonAncestorContainer as Element)
          : range.commonAncestorContainer.parentElement;
      const floorHost = commonNode?.closest('[data-cg-floor]');
      if (!floorHost) {
        setSelectionCgPill(null);
        return;
      }
      const floorNum = Number(floorHost.getAttribute('data-cg-floor'));
      if (!Number.isFinite(floorNum) || floorNum < 1) {
        setSelectionCgPill(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSelectionCgPill(null);
        return;
      }
      setSelectionCgPill({
        floor: floorNum,
        text,
        x: Math.max(76, Math.min(window.innerWidth - 76, rect.left + rect.width / 2)),
        y: Math.max(54, rect.top - 8),
      });
    };
    const clearPill = () => setSelectionCgPill(null);
    document.addEventListener('mouseup', updateSelectionPill);
    document.addEventListener('keyup', updateSelectionPill);
    const scroller = mainScrollRef.current;
    scroller?.addEventListener('scroll', clearPill, { passive: true });
    return () => {
      document.removeEventListener('mouseup', updateSelectionPill);
      document.removeEventListener('keyup', updateSelectionPill);
      scroller?.removeEventListener('scroll', clearPill);
    };
  }, [tab, state?.activeCampaign?.id]);

  const sendToChat = useCallback(
    async (text: string) => {
      const transport = transportRef.current;
      const inCodexGlobalView = Boolean(state?.codexReader && !state.foregroundConversation);
      if (!transport || !canSendMessage || inCodexGlobalView) {
        await copyText(
          text,
          hostMode === 'agy-sidecar'
            ? '已复制到剪贴板，粘贴到左侧对话发送即可'
            : '全屏视图不支持直接发送，已复制，请粘贴到左侧对话',
        );
        return;
      }
      if (sendingChat) return;
      setSendingChat(true);
      try {
        await transport.sendMessage(text, {
          ...(state?.codexReader && wantsCodexTargetRef.current
            ? {
                codexTarget: {
                  campaignId: state.activeCampaign?.id || '',
                  branchId: state.activeBranch?.id || '',
                  head: state.currentArcTurns.at(-1)?.id || state.priorArcTurns?.at(-1)?.id || '',
                },
              }
            : {}),
        });
      } catch (err) {
        showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        window.setTimeout(() => setSendingChat(false), 600);
      }
    },
    [canSendMessage, copyText, hostMode, sendingChat, showToast, state],
  );

  const camp = state?.activeCampaign || null;
  const isAgySidecar = hostMode === 'agy-sidecar' || Boolean(state?.agySidecar);
  const hasCodexThread = Boolean(state?.codexReader && state?.foregroundConversation);
  const hasBoundHostSurface = Boolean(canSendMessage || hasCodexThread || isAgySidecar);
  const canBindCurrentChat = Boolean(
    hasBoundHostSurface && state?.foregroundConversation?.bindable,
  );
  const fgCampId = state?.foregroundConversation?.campaignId || '';
  const fgBranchId = state?.foregroundConversation?.branchId || '';
  const isViewingBoundChat = Boolean(
    hasBoundHostSurface &&
      camp &&
      fgCampId &&
      fgCampId === camp.id &&
      (!fgBranchId || !state?.activeBranch || fgBranchId === state.activeBranch.id),
  );
  const canDirectSendToBoundChat = Boolean(canSendMessage && isViewingBoundChat);

  // Dynamically sync Antigravity side-pane tab title with the active campaign name
  useEffect(() => {
    if (!connected || hostMode !== 'agy-sidecar') return;
    transportRef.current?.setTabTitle(camp ? camp.name : null);
  }, [connected, hostMode, camp?.id, camp?.name]);
  const viewedCampaignMeta = camp ? state?.campaigns.find((c) => c.id === camp.id) || null : null;
  const viewedCampaignHasBoundConv = Boolean(
    viewedCampaignMeta?.hasBoundConversation ||
      state?.activeBranch?.conversationId ||
      (state?.branches || []).some((b) => Boolean(b.conversationId)),
  );
  const rawTokens = state?.estimatedArcTokens || 0;
  const estK = rawTokens >= 100000 ? String(Math.round(rawTokens / 1000)) : (rawTokens / 1000).toFixed(1);
  const liveTel = state?.liveTelemetry || null;
  const warnK = camp?.warnTokenK || 300;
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
  const priorCtxKey = `${camp?.id || ''}:${state?.activeBranch?.id || ''}`;
  const priorArcTurns =
    loadedFullPriorTurns && loadedFullPriorTurns.key === priorCtxKey && loadedFullPriorTurns.turns
      ? loadedFullPriorTurns.turns
      : state?.priorArcTurns || [];
  const allCurrentTurns = state?.currentArcTurns || [];
  const allReaderTurns = useMemo(
    () => [...priorArcTurns, ...allCurrentTurns],
    [priorArcTurns, allCurrentTurns],
  );
  const hasMultiArc = useMemo(
    () =>
      (state?.arcNumbers?.length || 0) > 1 ||
      (camp?.arcNumber || 1) > 1 ||
      allReaderTurns.some((t) => t.arc > 1) ||
      (state?.branches || []).some((b) => (b.arcNumber || 1) > 1),
    [state?.arcNumbers, camp?.arcNumber, allReaderTurns, state?.branches],
  );
  const starredInArcCount = useMemo(
    () => allReaderTurns.filter((t) => t.starred).length,
    [allReaderTurns],
  );
  const deferredReaderSearch = useDeferredValue(readerSearch);
  const activeHighlightQuery = deferredReaderSearch.trim();
  const readerQuery = activeHighlightQuery.toLowerCase();
  const isReaderFiltered = Boolean(readerQuery || readerStarredOnly);

  const filteredTurns = useMemo(() => {
    if (!isReaderFiltered) return allReaderTurns;
    return allReaderTurns.filter((t) => {
      if (readerStarredOnly && !t.starred) return false;
      if (!readerQuery) return true;
      const hay = [
        `#${t.floor}`,
        t.arc > 1 ? `第${t.arc}段` : '',
        t.userMessage,
        t.game,
        t.comment,
        t.starNote || '',
        t.status?.timeOfDay || '',
        t.status?.location || '',
        t.status?.mood || '',
        t.status?.outfit || '',
        t.status?.summary || '',
        ...Object.entries(t.tags || {}).map(([k, v]) => `${k}：${v}`),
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

  const jumpToSearchHit = useCallback((targetIdx: number) => {
    const els = searchHitElsRef.current;
    if (els.length === 0) return;
    const clamped = ((targetIdx % els.length) + els.length) % els.length;
    setActiveSearchHitIdx(clamped);
    setSearchScrollTick((n) => n + 1);
  }, []);

  const stepSearchHit = useCallback(
    (delta: 1 | -1) => {
      const total = searchHitElsRef.current.length;
      if (total === 0) return;
      jumpToSearchHit(activeSearchHitIdx + delta);
    },
    [activeSearchHitIdx, jumpToSearchHit],
  );

  // Collect rendered <mark data-agy-search-hit="1"> nodes across light DOM & Shadow DOM panels
  useEffect(() => {
    const queryChanged = prevHighlightQueryRef.current !== activeHighlightQuery;
    prevHighlightQueryRef.current = activeHighlightQuery;

    if (tab !== 'reader' || !camp || !activeHighlightQuery || !mainScrollRef.current) {
      for (const el of searchHitElsRef.current) {
        el.classList.remove('is-active');
      }
      searchHitElsRef.current = [];
      setSearchHits([]);
      setActiveSearchHitIdx(0);
      return;
    }

    const { elements, items } = collectRenderedSearchHits(mainScrollRef.current);
    searchHitElsRef.current = elements;
    setSearchHits(items);

    if (elements.length === 0) {
      setActiveSearchHitIdx(0);
      return;
    }

    if (queryChanged) {
      setActiveSearchHitIdx(0);
      setSearchScrollTick((n) => n + 1);
    } else {
      setActiveSearchHitIdx((prev) => Math.min(prev, elements.length - 1));
    }
  }, [
    tab,
    camp,
    state?.activeBranch?.id,
    activeHighlightQuery,
    filteredTurns,
    floorRevIdx,
    unfoldedFloors,
    showOpeningCard,
    greetingText,
  ]);

  // Keep active <mark> highlight class & hit-list row visibility synced without re-rendering floors
  useEffect(() => {
    const els = searchHitElsRef.current;
    for (let i = 0; i < els.length; i++) {
      els[i].classList.toggle('is-active', i === activeSearchHitIdx);
    }
    const activeItem = searchHits[activeSearchHitIdx];
    if (activeItem?.floorKey) {
      setActiveNavKey(activeItem.floorKey);
    }
    if (searchHitListOpen) {
      searchHitRowElsRef.current[activeSearchHitIdx]?.scrollIntoView({ block: 'nearest' });
    }
  }, [searchHits, activeSearchHitIdx, searchHitListOpen]);

  // Scroll reader container to center the active matched line below the sticky search dock
  useEffect(() => {
    if (searchScrollTick === 0) return;
    const container = mainScrollRef.current;
    const targetEl = searchHitElsRef.current[activeSearchHitIdx];
    if (!container || !targetEl) return;

    // Open any closed ancestor <details> (across ShadowRoot host boundary if needed)
    let cur: Node | null = targetEl;
    while (cur && cur !== container) {
      if (cur instanceof HTMLDetailsElement && !cur.open) {
        cur.open = true;
      }
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if ('host' in cur && (cur as ShadowRoot).host) {
        cur = (cur as ShadowRoot).host;
      } else {
        break;
      }
    }

    window.requestAnimationFrame(() => {
      const cRect = container.getBoundingClientRect();
      const dockBottom = stickyDockRef.current
        ? Math.max(cRect.top, stickyDockRef.current.getBoundingClientRect().bottom)
        : cRect.top + 88;
      const visibleTop = Math.min(cRect.height * 0.55, Math.max(0, dockBottom - cRect.top));
      const visibleHeight = Math.max(120, cRect.height - visibleTop);
      const mRect = targetEl.getBoundingClientRect();
      const desiredTop =
        container.scrollTop + (mRect.top - cRect.top) - visibleTop - visibleHeight * 0.32;
      container.scrollTo({
        top: Math.max(0, Math.round(desiredTop)),
        behavior: 'smooth',
      });
    });
  }, [searchScrollTick, activeSearchHitIdx]);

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

      // F3 / Shift+F3 or Ctrl+G / Cmd+G steps through search hits
      if (
        e.key === 'F3' ||
        ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'g')
      ) {
        if (searchHitElsRef.current.length > 0) {
          e.preventDefault();
          stepSearchHit(e.shiftKey ? -1 : 1);
          return;
        }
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

      // Alt+1 / Alt+2 / Alt+3 / Alt+4: quick-pick latest floor option (Alt prevents accidental triggers)
      if (
        !e.ctrlKey &&
        !e.metaKey &&
        e.altKey &&
        !e.shiftKey &&
        (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4')
      ) {
        if (busy || sendingChat || !actualLastTurn || !canDirectSendToBoundChat) return;
        const isFreshFork = Boolean(
          state?.activeBranch?.kind === 'fork' &&
            state.activeBranch.forkedFromFloor !== undefined &&
            actualLastTurn.floor <= state.activeBranch.forkedFromFloor,
        );
        if (isFreshFork) return;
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
    canDirectSendToBoundChat,
    state?.activeBranch,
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

  return (
    <div className={`app-shell ${immersiveMode ? 'immersive' : ''}`}>
      {immersiveMode && (
        <button
          type="button"
          className="immersive-exit-pill"
          onClick={() => setImmersiveMode(false)}
          title="退出沉浸阅读（Esc）"
        >
          ✕ 退出沉浸
        </button>
      )}
      <div className="topbar">
        <div className="brand">
          {camp ? (
            <button
              type="button"
              className="topbar-card-btn"
              disabled={inspectorLoading}
              title={`当前角色卡：${state?.activeCard?.name || camp.name}（点击查看或编辑）`}
              onClick={() => {
                setTab('campaigns');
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
              title={`当前角色卡：${state?.activeCard?.name || '未选中（待机）'} · 点击切换剧目或返回待机`}
              onChange={(e) => {
                if (e.target.value) {
                  manualStandbyRef.current = false;
                  callTool('rp_app_update_campaign', { action: 'switch', campaignId: e.target.value });
                } else {
                  manualStandbyRef.current = true;
                  viewCtxRef.current = { campaignId: '__none__', branchId: '' };
                  callTool('rp_app_get_state', { campaignId: '__none__', standby: true });
                }
              }}
            >
              <option value="">— 未选中剧目（待机）—</option>
              {campaignsByCard
                .filter((g) => g.runs.length > 0)
                .map((g) => (
                  <optgroup key={g.cardId} label={g.cardName}>
                    {g.runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} ·{' '}
                        {(r.turnCount || 0) > 0
                          ? `${r.turnCount} 楼${
                              (r.compactionCount || 0) > 0 ? ` · 已压缩 ${r.compactionCount} 次` : ''
                            }`
                          : (r.arcNumber || 1) > 1
                            ? `第 ${r.arcNumber} 段`
                            : '0 楼'}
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
          {camp && isViewingBoundChat && (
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
          {camp && !isViewingBoundChat && !state?.isArtStudioConversation && (
            <span className="tag" title="左侧对话未绑定此剧目，仅可浏览">
              👀 仅浏览
            </span>
          )}
          {camp && (() => {
            const readyCount = (state?.cgGallery || []).filter((g) => g.status === 'ready').length;
            const pendingCount = (state?.cgGallery || []).filter(
              (g) => g.status === 'pending' || g.status === 'queued',
            ).length;
            return (
              <button
                className={`icon-btn ${pendingCount > 0 ? 'on' : ''}`}
                disabled={busy}
                onClick={() => setCgGalleryOpen(true)}
                title={
                  pendingCount > 0
                    ? `场景 CG 画廊（${readyCount} 张已解锁，${pendingCount} 张绘制中…）`
                    : `场景 CG 画廊与独立美术室（${readyCount} 张）`
                }
              >
                🖼{readyCount > 0 ? ` ${readyCount}` : ''}
                {pendingCount > 0 ? ' ·' : ''}
              </button>
            );
          })()}
          <button
            className="icon-btn"
            disabled={busy}
            onClick={() => callTool('rp_app_get_state', { forceRefresh: true })}
            title="刷新状态与 SillyTavern 目录"
          >
            ↻
          </button>
          <button
            type="button"
            className={`icon-btn ${helpOpen ? 'on' : ''}`}
            onClick={() => setHelpOpen((v) => !v)}
            title="隐藏玩法与斜杠命令速查"
          >
            ?
          </button>
        </div>
      </div>

      <div className="tabs" role="tablist" aria-label="主导航">
        {(
          [
            ['reader', '阅读'],
            ['campaigns', '剧目与卡'],
            ['worldbooks', '世界书'],
            ['persona', '玩家与口味'],
            ['presets', '预设'],
            ['settings', '设置'],
          ] as Array<[TabKey, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab-btn ${tab === key ? 'active' : ''}`}
            onClick={() => {
              if (key !== tab) setInspector(null);
              setTab(key);
            }}
          >
            {label}
            {key === 'settings' && (state?.dataWarnings?.length || 0) > 0 ? (
              <span className="tab-dot" title={`检测到 ${state?.dataWarnings?.length} 条数据校验告警`} />
            ) : null}
          </button>
        ))}
      </div>

      {state?.isArtStudioConversation && camp && (
        <div className="art-studio-banner">
          <span>
            🎨 《<strong>{camp.name}</strong>》专属美术室（独立对话，不影响主剧情）
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn sm" onClick={() => setCgGalleryOpen(true)}>
              🖼 CG 画廊 / 视觉备忘
            </button>
            {canSwitchConversation && state.campaignCg?.storyConversationId && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => openConversation(state.campaignCg!.storyConversationId)}
              >
                ↗ 返回主剧情对话
              </button>
            )}
          </div>
        </div>
      )}

      {mcpMismatchNotice && (
        <div className="toast-bar error">
          <span>⚠️ {mcpMismatchNotice}</span>
          <button className="icon-btn" onClick={() => setMcpMismatchNotice(null)}>
            ×
          </button>
        </div>
      )}

      {updateInfo?.hasUpdate && !updateBannerDismissed && (
        <div className="toast-bar ok" style={{ flexWrap: 'wrap' }}>
          <span>
            ✨ 发现新版本 <strong>v{updateInfo.latestVersion}</strong>（当前 v{updateInfo.currentVersion}）
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn sm primary"
              disabled={applyingUpdate}
              onClick={() => void runApplyUpdate()}
              title="一键更新（保留全部角色卡与存档）"
            >
              {applyingUpdate ? '更新中…' : '一键更新'}
            </button>
            <a
              className="btn sm"
              href={updateInfo.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ textDecoration: 'none' }}
            >
              查看日志
            </a>
            <button className="icon-btn" onClick={() => setUpdateBannerDismissed(true)} title="本次忽略">
              ×
            </button>
          </div>
        </div>
      )}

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
                      ? '正在连接…'
                      : '正在同步剧目、角色卡与预设…'}
                  </div>
                </>
              ) : (
                <>
                  <div className="boot-sub">加载失败，请重试或重启 AgyTavern MCP 服务</div>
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
                state.cards.length > 0 || state.campaigns.length > 0 ? (() => {
                  const isCodex = Boolean(state.codexReader);
                  const isGlobalView = isCodex
                    ? !state.foregroundConversation
                    : !isAgySidecar && !canSendMessage;
                  const isBlankSidecarDraft = Boolean(isAgySidecar && !state.foregroundConversation);
                  const fgBoundCampId =
                    !canBindCurrentChat && state.foregroundConversation?.campaignId
                      ? state.foregroundConversation.campaignId
                      : '';
                  const fgBoundCamp = fgBoundCampId
                    ? state.campaigns.find((c) => c.id === fgBoundCampId) || null
                    : null;
                  const isExistingNonRpChat = Boolean(
                    hasBoundHostSurface &&
                      state.foregroundConversation &&
                      !state.foregroundConversation.campaignId &&
                      !state.foregroundConversation.bindable,
                  );
                  const needsRpMount = Boolean(!isCodex && !isAgySidecar && canSendMessage && !state.foregroundConversation);
                  const lobbyTitle = isGlobalView
                    ? '✦ AgyTavern 资产库 & 存档浏览'
                    : canBindCurrentChat
                      ? '✦ 当前对话已就绪 · 选择角色卡开局'
                      : fgBoundCampId
                        ? '✦ 当前对话已绑定剧目'
                        : isExistingNonRpChat
                          ? '✦ 当前对话已有其他聊天记录'
                          : isBlankSidecarDraft
                            ? '✦ 新对话尚未开始'
                            : '✦ 当前对话未启用 AgyTavern';
                  const lobbyTag = isGlobalView
                    ? '全局视图 · 仅浏览'
                    : canBindCurrentChat
                      ? isCodex
                        ? '✦ Codex 线程已就绪'
                        : '✦ 会话已同步'
                      : fgBoundCampId
                        ? '仅浏览其他存档'
                        : isExistingNonRpChat
                          ? '只读浏览'
                          : isBlankSidecarDraft
                            ? '空白草稿 · 待机'
                            : '待机中';
                  const lobbyDesc = isGlobalView
                    ? isCodex
                      ? '全局视图：可管理角色卡、世界书、预设与 CSS，或点下方「浏览」阅读历史存档。开新局请在 Codex 游玩项目新建空白线程并发送 /rp。'
                      : '全局视图：可管理角色卡、世界书、预设与 CSS，或点下方「浏览」阅读历史存档。开新局请在左侧新建空白对话（Agent 选 rp-director）并发送 /rp。'
                    : canBindCurrentChat
                      ? isCodex
                        ? '当前 Codex 线程已就绪：点角色卡的「▶ 新开并启动」或「💬 筹备」（先 OOC 讨论再开演）即可开局，发首句前可随时换卡或改设定。'
                        : '当前对话已就绪：点角色卡的「▶ 新开并启动」或「💬 筹备」（先 OOC 讨论再开演）即可开局，发首句前可随时换卡或改设定。'
                      : fgBoundCampId
                        ? `当前${isCodex ? ' Codex 线程' : '左侧对话'}正在进行「${fgBoundCamp?.name || fgBoundCampId}」，同一对话内不能另开新局或切换剧目；可点下方「浏览」查看其他存档，或回到当前剧目。`
                        : isExistingNonRpChat
                          ? isCodex
                            ? '当前 Codex 线程已有其他对话记录。可以继续浏览历史存档或管理设定；开新局请新建空白线程并发送 /rp。'
                            : '新局只能在空白对话中开启。可以继续浏览历史存档或管理设定；开新局请点左侧 + New Conversation 新建空白对话并发送 /rp。'
                          : isBlankSidecarDraft
                            ? '当前是空白新对话。请在左侧发送 /rp，侧边栏会自动同步并解锁选卡开局；也可以先管理角色卡或打开旧存档。'
                            : '当前对话未启用 AgyTavern，不影响日常使用。若左侧是空白对话（Agent 选 rp-director），发送 /rp 即可选卡开局：';

                  return (
                  <div className="panel-section onboarding-card">
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <h3 style={{ margin: 0, fontSize: 14.5 }}>{lobbyTitle}</h3>
                      <span className="tag">{lobbyTag}</span>
                    </div>
                    <p style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 0, lineHeight: 1.65 }}>
                      {lobbyDesc}
                    </p>

                    {isBlankSidecarDraft && (
                      <div className="row" style={{ marginBottom: 10 }}>
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() =>
                            void copyText('/rp', '已复制 /rp，粘贴到左侧对话发送即可选卡开局')
                          }
                        >
                          复制 /rp 命令
                        </button>
                      </div>
                    )}

                    {needsRpMount && (
                      <div className="row" style={{ marginBottom: 10 }}>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busy || sendingChat}
                          onClick={() => void sendToChat('/rp')}
                        >
                          ✦ 在本对话启用 AgyTavern（/rp）
                        </button>
                      </div>
                    )}

                    {fgBoundCampId && (
                      <div className="row" style={{ marginBottom: 10 }}>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busy}
                          onClick={() => {
                            manualStandbyRef.current = false;
                            void callTool('rp_app_update_campaign', {
                              action: 'switch',
                              campaignId: fgBoundCampId,
                            });
                          }}
                        >
                          ↩ 回到「{fgBoundCamp?.name || '当前剧目'}」
                        </button>
                      </div>
                    )}

                    {state.cards.length > 0 && (
                      <div style={{ marginTop: 10 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>
                          {canBindCurrentChat
                            ? `🃏 选择角色卡开新局（${state.cards.length} 张）`
                            : `🃏 角色卡库（${state.cards.length} 张）`}
                        </div>
                        <div className="module-stack">
                          {state.cards.slice(0, 8).map((c) => {
                            const runCount = state.campaigns.filter((r) => r.cardId === c.id).length;
                            return (
                              <div key={c.id} className="import-row">
                                <div className="row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
                                  {c.avatarDataUrl ? (
                                    <img className="avatar-thumb avatar-sm" src={c.avatarDataUrl} alt={c.name} />
                                  ) : (
                                    <span className="avatar-thumb avatar-sm avatar-fallback">
                                      {(c.name || '?').slice(0, 1).toUpperCase()}
                                    </span>
                                  )}
                                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    <strong>{c.name}</strong>
                                    {runCount > 0 && (
                                      <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 6 }}>
                                        已有 {runCount} 局
                                      </span>
                                    )}
                                  </span>
                                </div>
                                <div className="row" style={{ gap: 5 }}>
                                  {canBindCurrentChat ? (
                                    <>
                                      <button
                                        type="button"
                                        className="btn sm"
                                        disabled={busy || sendingChat}
                                        title="新开一局，先用 OOC 商量开局与设定（不计入剧情楼层）"
                                        onClick={() =>
                                          void callTool('rp_app_update_campaign', {
                                            action: 'create',
                                            cardId: c.id,
                                            name: runCount > 0 ? `${c.name} #${runCount + 1}` : c.name,
                                            initialMode: 'chat',
                                            bindToForeground: true,
                                          })
                                        }
                                      >
                                        💬 筹备
                                      </button>
                                      <button
                                        type="button"
                                        className="btn sm primary"
                                        disabled={busy || sendingChat}
                                        onClick={() =>
                                          void callTool('rp_app_update_campaign', {
                                            action: 'create',
                                            cardId: c.id,
                                            name: runCount > 0 ? `${c.name} #${runCount + 1}` : c.name,
                                            initialMode: 'theater',
                                            bindToForeground: true,
                                          })
                                        }
                                      >
                                        ▶ 新开并启动
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn sm"
                                      disabled={inspectorLoading}
                                      onClick={() => {
                                        setTab('campaigns');
                                        void openInspector('card', c.id);
                                      }}
                                    >
                                      查看卡
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {state.campaigns.length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', marginBottom: 6 }}>
                          📖 已有剧目存档（{state.campaigns.length} 局）
                        </div>
                        <div className="module-stack">
                          {[...state.campaigns]
                            .sort((a, b) =>
                              (b.lastActiveAt || b.updatedAt || '').localeCompare(
                                a.lastActiveAt || a.updatedAt || '',
                              ),
                            )
                            .slice(0, 8)
                            .map((r) => (
                              <div key={r.id} className="import-row">
                                <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  <strong>{r.name}</strong>
                                  <span className="tag" style={{ marginLeft: 6 }}>
                                    {(r.turnCount || 0) > 0
                                      ? `${r.turnCount} 楼${
                                          (r.compactionCount || 0) > 0
                                            ? ` · 已压缩 ${r.compactionCount} 次`
                                            : ''
                                        }`
                                      : (r.arcNumber || 1) > 1
                                        ? `第 ${r.arcNumber} 段`
                                        : '0 楼'}
                                  </span>
                                  {!r.hasBoundConversation && (
                                    <span className="tag" style={{ marginLeft: 4 }} title="尚未绑定对话的导入存档或旧备份">
                                      未绑定
                                    </span>
                                  )}
                                </span>
                                <div className="row" style={{ gap: 5 }}>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busy}
                                    onClick={() =>
                                      callTool('rp_app_update_campaign', {
                                        action: 'switch',
                                        campaignId: r.id,
                                      })
                                    }
                                  >
                                    浏览
                                  </button>
                                  {canSwitchConversation &&
                                    r.boundConversationId &&
                                    !r.boundConversationId.startsWith('codex:') &&
                                    r.boundConversationId !== state.foregroundConversation?.conversationId && (
                                      <button
                                        type="button"
                                        className="btn sm"
                                        title="直接跳转到此剧目绑定的对话"
                                        onClick={() => openConversation(r.boundConversationId!)}
                                      >
                                        ↗ 前往对话
                                      </button>
                                    )}
                                  {canBindCurrentChat && !r.hasBoundConversation && (
                                    <button
                                      type="button"
                                      className="btn sm primary"
                                      disabled={busy || sendingChat}
                                      title="此存档未绑定对话（如导入的聊天记录或备份），点击在当前对话续接"
                                      onClick={() =>
                                        void callTool('rp_app_update_campaign', {
                                          action: 'switch',
                                          campaignId: r.id,
                                          bindToForeground: true,
                                        })
                                      }
                                    >
                                      ▶ 续接此档
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    <div className="row" style={{ marginTop: 12, justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        提示：继续已有存档请切回原对话；开新局请新建空白对话并发送 /rp。
                      </span>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setSettingsSubTab('io');
                          setTab('settings');
                        }}
                      >
                        导入新卡 / 管理设定 →
                      </button>
                    </div>
                  </div>
                  );
                })() : (
                <div className="panel-section onboarding-card">
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <h3 style={{ margin: 0, fontSize: 15 }}>✦ 欢迎来到 AgyTavern</h3>
                    <span className="tag gold">3 步开玩</span>
                  </div>
                  <p style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 0, lineHeight: 1.65 }}>
                    无需复杂配置：只有你主动启动的 RP 对话才会生效，日常对话不受影响。
                  </p>

                  <ol className="onboarding-steps">
                    <li>
                      <strong>导入角色卡</strong>：把 SillyTavern <code>.png</code> 角色卡（或 <code>.json</code> / <code>.jsonl</code> 聊天记录）直接拖进下方框内。
                    </li>
                    <li>
                      <strong>内置预设</strong>：已内置叙事预设，可在「预设」页微调或导入酒馆预设。
                    </li>
                    <li>
                      {state.codexReader ? (
                        <>
                          <strong>新建空白 Codex 线程</strong>：在游玩项目发送 <code>/rp</code> 打开阅读器，选卡点「▶ 新开并启动」即可开玩！
                        </>
                      ) : (
                        <>
                          <strong>左侧新建空白对话</strong>：Agent 切为 <code>rp-director</code>，发送 <code>/rp</code> 并在右侧选卡点「▶ 新开并启动」即可开玩！
                        </>
                      )}
                    </li>
                  </ol>

                  <div
                    className={`upload-dropzone ${onboardingDragOver ? 'drag-over' : ''}`}
                    role="button"
                    tabIndex={0}
                    style={{ marginTop: 10 }}
                    onClick={() => onboardingFileRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onboardingFileRef.current?.click();
                      }
                    }}
                    onDragEnter={(e) => {
                      e.preventDefault();
                      setOnboardingDragOver(true);
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setOnboardingDragOver(true);
                    }}
                    onDragLeave={(e) => {
                      e.preventDefault();
                      setOnboardingDragOver(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setOnboardingDragOver(false);
                      const file = e.dataTransfer.files?.[0];
                      if (!file) return;
                      const reader = new FileReader();
                      reader.onload = () => {
                        const raw = typeof reader.result === 'string' ? reader.result : '';
                        const comma = raw.indexOf(',');
                          void callTool('rp_app_upload_asset', {
                            filename: file.name,
                            base64Content: comma >= 0 ? raw.slice(comma + 1) : raw,
                            hintKind: 'auto',
                            createCampaignIfCard: false,
                          });
                        };
                        reader.readAsDataURL(file);
                      }}
                    >
                      <input
                        ref={onboardingFileRef}
                        type="file"
                        accept=".png,.json,.jsonl,.txt"
                        style={{ display: 'none' }}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (!file) return;
                          const reader = new FileReader();
                          reader.onload = () => {
                            const raw = typeof reader.result === 'string' ? reader.result : '';
                            const comma = raw.indexOf(',');
                            void callTool('rp_app_upload_asset', {
                              filename: file.name,
                              base64Content: comma >= 0 ? raw.slice(comma + 1) : raw,
                              hintKind: 'auto',
                              createCampaignIfCard: false,
                            });
                          };
                          reader.readAsDataURL(file);
                          e.target.value = '';
                        }}
                      />
                      <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--accent)' }}>
                        拖拽角色卡 .png / .json 到此处，或点击选择文件
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                        保留立绘、开场白与内嵌世界书；导入后在新对话发 /rp 即可选卡开玩
                      </div>
                  </div>

                  <div className="row" style={{ marginTop: 10, justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      className="btn sm"
                      onClick={() => {
                        setSettingsSubTab('io');
                        setTab('settings');
                      }}
                    >
                      手动新建角色卡 / 更多导入选项 →
                    </button>
                  </div>
                </div>
                )
              ) : (
                <>
                  {/* Sticky Slim Reader Dock: Context Meter + Branch Switcher + 🔍 / 📚 / Aa Popovers */}
                  <div className="sticky-reader-dock" ref={stickyDockRef}>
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
                                  {formatBranchLabel(b.label, b.arcNumber, hasMultiArc)}（{span}）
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
                          title="搜索正文行并定位跳转（Ctrl+F）"
                          aria-expanded={searchOpen}
                        >
                          🔍
                          {activeHighlightQuery
                            ? ` ${searchHits.length}处`
                            : isReaderFiltered
                              ? ` ${filteredTurns.length}/${allReaderTurns.length}`
                              : ''}
                        </button>

                        <div className="popover-anchor" ref={lorePopoverRef}>
                          <button
                            type="button"
                            className={`btn sm ${lorePopoverOpen ? 'primary' : ''}`}
                            onClick={() => {
                              setLorePopoverOpen((v) => !v);
                              setTypographyOpen(false);
                              setEditingPopoverVars(null);
                              setPopoverVarsErr('');
                            }}
                            title={`查看本段已触发世界书（${triggeredLore.length}）与状态变量（${campaignVarsCount}）`}
                            aria-expanded={lorePopoverOpen}
                          >
                            📚 {triggeredLore.length}
                            {campaignVarsCount > 0 ? ` · 📊${campaignVarsCount}` : ''}
                          </button>
                          {lorePopoverOpen && (
                            <div className="lore-vars-popover" role="dialog" aria-label="世界书触发与状态变量">
                              {triggeredLore.length > 0 ? (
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
                              ) : (
                                <div className="popover-section">
                                  <div className="popover-section-head">
                                    <strong>📚 本段已触发世界书 (0)</strong>
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                    本段暂未触发世界书词条。
                                  </div>
                                </div>
                              )}

                              <div className="popover-section">
                                <div className="popover-section-head">
                                  <strong>📊 状态变量 ({campaignVarsCount})</strong>
                                  <div className="row" style={{ gap: 4 }}>
                                    {editingPopoverVars === null ? (
                                      <button
                                        type="button"
                                        className="btn sm"
                                        disabled={busy}
                                        onClick={() => {
                                          setPopoverVarsErr('');
                                          setEditingPopoverVars(
                                            JSON.stringify(state.campaignVars || {}, null, 2),
                                          );
                                        }}
                                      >
                                        编辑
                                      </button>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          className="btn sm primary"
                                          disabled={busy}
                                          onClick={async () => {
                                            try {
                                              const parsed = JSON.parse(editingPopoverVars);
                                              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                                                setPopoverVarsErr('必须是 JSON 对象（{ ... }）');
                                                return;
                                              }
                                              setPopoverVarsErr('');
                                              const res = await callTool('rp_app_update_campaign', {
                                                action: 'update_vars',
                                                vars: parsed,
                                              });
                                              if (res && !res.isError) {
                                                setEditingPopoverVars(null);
                                                showToast('已保存状态变量', 'ok');
                                              }
                                            } catch (err) {
                                              setPopoverVarsErr(
                                                `JSON 语法错误：${err instanceof Error ? err.message : String(err)}`,
                                              );
                                            }
                                          }}
                                        >
                                          保存
                                        </button>
                                        <button
                                          type="button"
                                          className="btn sm"
                                          onClick={() => {
                                            setEditingPopoverVars(null);
                                            setPopoverVarsErr('');
                                          }}
                                        >
                                          取消
                                        </button>
                                      </>
                                    )}
                                    {campaignVarsCount > 0 && editingPopoverVars === null && (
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
                                    )}
                                  </div>
                                </div>
                                {editingPopoverVars !== null ? (
                                  <div>
                                    <textarea
                                      rows={7}
                                      value={editingPopoverVars}
                                      onChange={(e) => setEditingPopoverVars(e.target.value)}
                                      style={{
                                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                                        fontSize: 11,
                                        lineHeight: 1.45,
                                      }}
                                    />
                                    {popoverVarsErr && (
                                      <div style={{ color: 'var(--danger)', fontSize: 11, marginTop: 4 }}>
                                        {popoverVarsErr}
                                      </div>
                                    )}
                                  </div>
                                ) : campaignVarsCount > 0 ? (
                                  <pre className="popover-vars-pre">
                                    {JSON.stringify(state.campaignVars, null, 2)}
                                  </pre>
                                ) : (
                                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                    当前分支暂无状态变量；点「编辑」可写入初始 JSON（如 HP、SAN、金币），扩展也会自动维护自己的数据。
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>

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

                              <div className="typo-row">
                                <span className="typo-label">主题</span>
                                <div className="mode-pill">
                                  {(
                                    [
                                      ['auto', '自动'],
                                      ['dark-ink', '墨夜'],
                                      ['warm-paper', '暖纸'],
                                      ['clean-light', '浅白'],
                                    ] as Array<[string, string]>
                                  ).map(([tid, lbl]) => (
                                    <button
                                      key={tid}
                                      type="button"
                                      disabled={busy}
                                      className={(state.config.themePreset || 'auto') === tid ? 'active' : ''}
                                      onClick={() =>
                                        callTool('rp_app_update_campaign', {
                                          action: 'update_ui_config',
                                          themePreset: tid,
                                        })
                                      }
                                    >
                                      {lbl}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div className="typo-divider" />

                              <label className="check-label typo-check">
                                <input
                                  type="checkbox"
                                  checked={immersiveMode}
                                  onChange={(e) => {
                                    setImmersiveMode(e.target.checked);
                                    if (e.target.checked) setTypographyOpen(false);
                                  }}
                                />
                                <span>沉浸阅读模式（隐藏顶栏，按 Esc 退出）</span>
                              </label>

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

                              <label className="check-label typo-check">
                                <input
                                  type="checkbox"
                                  disabled={busy}
                                  checked={state.config.hideHookNotices !== false}
                                  onChange={(e) =>
                                    callTool('rp_app_update_campaign', {
                                      action: 'update_ui_config',
                                      hideHookNotices: e.target.checked,
                                    })
                                  }
                                />
                                <span>隐藏主对话框的 Hook 与压缩重注提示</span>
                              </label>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Expandable Search & Line-Locator Bar (opens on 🔍 click or Ctrl+F) */}
                    {searchOpen && (
                      <div className="sticky-search-bar">
                        <div className="reader-filter-bar">
                          <div className="reader-search-wrap">
                            <input
                              ref={readerSearchInputRef}
                              type="text"
                              className="reader-search-input"
                              value={readerSearch}
                              onChange={(e) => setReaderSearch(e.target.value)}
                              placeholder="搜索并定位到行… (Enter 下一处 / Shift+Enter 上一处)"
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  stepSearchHit(e.shiftKey ? -1 : 1);
                                } else if (e.key === 'ArrowDown' && searchHits.length > 0) {
                                  e.preventDefault();
                                  stepSearchHit(1);
                                } else if (e.key === 'ArrowUp' && searchHits.length > 0) {
                                  e.preventDefault();
                                  stepSearchHit(-1);
                                } else if (e.key === 'Escape') {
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
                                onClick={() => {
                                  setReaderSearch('');
                                  readerSearchInputRef.current?.focus();
                                }}
                                title="清除搜索"
                                aria-label="清除搜索"
                              >
                                ×
                              </button>
                            )}
                          </div>

                          {activeHighlightQuery && (
                            <div className="search-nav-group">
                              <span
                                className={`search-hit-count ${searchHits.length === 0 ? 'empty' : ''}`}
                                title={`共在 ${filteredTurns.length + (showOpeningCard ? 1 : 0)} 个楼层中命中 ${searchHits.length} 处`}
                              >
                                {searchHits.length > 0
                                  ? `${activeSearchHitIdx + 1} / ${searchHits.length} 处`
                                  : '0 处'}
                              </span>
                              <button
                                type="button"
                                className="icon-btn search-step-btn"
                                disabled={searchHits.length === 0}
                                onClick={() => stepSearchHit(-1)}
                                title="定位到上一处命中行（Shift+Enter / ↑）"
                                aria-label="上一处命中"
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                className="icon-btn search-step-btn"
                                disabled={searchHits.length === 0}
                                onClick={() => stepSearchHit(1)}
                                title="定位到下一处命中行（Enter / ↓）"
                                aria-label="下一处命中"
                              >
                                ↓
                              </button>
                              {searchHits.length > 0 && (
                                <button
                                  type="button"
                                  className={`filter-chip ${searchHitListOpen ? 'active' : ''}`}
                                  onClick={() => setSearchHitListOpen((v) => !v)}
                                  title="展开/收起命中行列表"
                                >
                                  ≣ 命中行 ({searchHits.length})
                                </button>
                              )}
                            </div>
                          )}

                          <button
                            type="button"
                            className={`filter-chip ${readerStarredOnly ? 'active' : ''}`}
                            onClick={() => setReaderStarredOnly((v) => !v)}
                            title="仅显示本段已标星楼层（快捷键 Alt+S 跳至下一标星）"
                          >
                            ★ 仅看标星 ({starredInArcCount})
                          </button>
                          {readerStarredOnly && !activeHighlightQuery && (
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

                        {activeHighlightQuery && searchHitListOpen && searchHits.length > 0 && (
                          <div className="reader-hit-list" role="listbox" aria-label="搜索命中行列表">
                            {searchHits.map((hit) => {
                              const isAct = hit.index === activeSearchHitIdx;
                              return (
                                <button
                                  key={`${hit.floorKey}-${hit.index}`}
                                  ref={(el) => {
                                    searchHitRowElsRef.current[hit.index] = el;
                                  }}
                                  type="button"
                                  role="option"
                                  aria-selected={isAct}
                                  className={`reader-hit-row ${isAct ? 'active' : ''}`}
                                  onClick={() => jumpToSearchHit(hit.index)}
                                >
                                  <span className="reader-hit-floor">{hit.floorLabel}</span>
                                  {hit.sectionLabel !== '正文' && (
                                    <span className="reader-hit-sec">{hit.sectionLabel}</span>
                                  )}
                                  <span className="reader-hit-snippet">
                                    {hit.prefix}
                                    <mark className="reader-hit-kw">{hit.matchText}</mark>
                                    {hit.suffix}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {isViewingBoundChat &&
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

                  {/* Previewing a different campaign/branch than active chat warning */}
                  {state.liveTurnEvent &&
                    (state.liveTurnEvent.campaignId !== camp.id ||
                      (state.activeBranch && state.liveTurnEvent.branchId !== state.activeBranch.id)) &&
                    Number.isFinite(Date.parse(state.liveTurnEvent.updatedAt)) &&
                    Date.now() - Date.parse(state.liveTurnEvent.updatedAt) < 2 * 60 * 60 * 1000 && (() => {
                      const liveCamp = state.campaigns.find((c) => c.id === state.liveTurnEvent?.campaignId);
                      return (
                        <div className="handoff-banner" style={{ marginBottom: 4 }}>
                          <span>
                            👀 当前正在预览「<strong>{camp.name}</strong>
                            {state.activeBranch
                              ? ` · ${formatBranchLabel(
                                  state.activeBranch.label,
                                  state.activeBranch.arcNumber,
                                  hasMultiArc,
                                )}`
                              : ''}
                            」，你最近发言的对话在「
                            <strong>{liveCamp?.name || state.liveTurnEvent?.campaignId}</strong>」
                          </span>
                          <button
                            type="button"
                            className="btn sm primary"
                            disabled={busy}
                            onClick={() => {
                              const ev = state.liveTurnEvent!;
                              if (ev.campaignId !== camp.id) {
                                void callTool('rp_app_update_campaign', {
                                  action: 'switch',
                                  campaignId: ev.campaignId,
                                });
                              } else {
                                void callTool('rp_app_update_campaign', {
                                  action: 'switch_branch',
                                  branchId: ev.branchId,
                                });
                              }
                            }}
                          >
                            切回正在玩的对话
                          </button>
                        </div>
                      );
                    })()}

                  {/* Opening Greeting Card (#0) with Character Avatar */}
                  {showOpeningCard && (
                    <div
                      ref={(el) => {
                        floorElsRef.current['opening'] = el;
                      }}
                      data-search-floor-key="opening"
                      data-search-floor-label="#0"
                      className={`floor-card opening ${flashNavKey === 'opening' ? 'flash-target' : ''}`}
                    >
                      <div className="floor-header">
                        <div className="floor-meta" data-search-section="标签">
                          {state.activeCard?.avatarDataUrl && (
                            <img
                              className="opening-avatar"
                              src={state.activeCard.avatarDataUrl}
                              alt={state.activeCard.name}
                            />
                          )}
                          <span className="tag gold">#0 开场白</span>
                          <span style={{ fontWeight: 600, color: 'var(--text-main)' }}>
                            <HighlightText text={state.activeCard?.name || ''} query={activeHighlightQuery} />
                          </span>
                        </div>
                        {state.activeCard && state.activeCard.alternateGreetings.length > 0 && (() => {
                          const previewOf = (raw: string) => {
                            const s = substituteGreetingMacros(
                              raw || '',
                              camp.userName,
                              state.activeCard?.name,
                            )
                              .replace(/\s+/g, ' ')
                              .trim();
                            return s ? ` — ${s.slice(0, 22)}${s.length > 22 ? '…' : ''}` : '';
                          };
                          return (
                            <select
                              disabled={busy}
                              value={camp.greetingIndex || 0}
                              style={{ maxWidth: 260 }}
                              onChange={(e) =>
                                callTool('rp_app_update_campaign', {
                                  action: 'update',
                                  greetingIndex: Number(e.target.value),
                                })
                              }
                              title="切换角色卡开场白（新开对话后生效）"
                            >
                              <option value={0}>
                                开场白 #1（默认）{previewOf(state.activeCard.firstMessage)}
                              </option>
                              {state.activeCard.alternateGreetings.map((ag, i) => (
                                <option key={i + 1} value={i + 1}>
                                  开场白 #{i + 2}{previewOf(ag)}
                                </option>
                              ))}
                            </select>
                          );
                        })()}
                      </div>
                      <div data-search-section="正文">
                        <RpMarkdown
                          className="prose"
                          style={{ fontSize, lineHeight }}
                          text={greetingText}
                          highlightQuery={activeHighlightQuery}
                        />
                      </div>
                    </div>
                  )}

                  {(allReaderTurns.length === 0 || !viewedCampaignHasBoundConv) && (
                    <div className="panel-section" style={{ marginTop: 12 }}>
                      {state.foregroundConversation?.campaignId === camp.id &&
                      hasBoundHostSurface ? (
                        <>
                          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                            <h3 style={{ margin: 0 }}>
                              ✦ 当前对话已就绪（{camp.mode === 'chat' ? '💬 OOC 筹备模式' : '🎭 剧场模式'}）
                            </h3>
                            <div className="row" style={{ gap: 6 }}>
                              {!state.foregroundConversation.sessionInjected && (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={busy}
                                  title="发出首句消息前可随时返回换一张角色卡"
                                  onClick={() => {
                                    manualStandbyRef.current = true;
                                    viewCtxRef.current = { campaignId: '__none__', branchId: '' };
                                    void callTool('rp_app_get_state', { campaignId: '__none__', standby: true });
                                  }}
                                >
                                  ↩ 换张卡
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn sm"
                                disabled={busy}
                                onClick={() =>
                                  callTool('rp_app_update_campaign', {
                                    action: 'update',
                                    mode: camp.mode === 'chat' ? 'theater' : 'chat',
                                  })
                                }
                              >
                                {camp.mode === 'chat' ? '🎭 切回剧场开演' : '💬 先切 OOC 筹备'}
                              </button>
                            </div>
                          </div>
                          <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.7 }}>
                            {state.foregroundConversation.sessionInjected
                              ? '角色卡、预设与世界书已载入；在左侧继续 OOC 讨论或发送剧情行动即可。'
                              : '本对话已绑定本剧目。发出首句前可随时切换开场白、改人设、换卡或切换剧场 / OOC；在左侧输入第一句话即可开玩。'}
                          </p>
                        </>
                      ) : !viewedCampaignHasBoundConv ? (
                        <>
                          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                            <h3 style={{ margin: 0 }}>
                              📦 未绑定对话的存档{allReaderTurns.length > 0 ? `（共 ${allReaderTurns.length} 楼）` : ''}
                            </h3>
                            {canBindCurrentChat && (
                              <button
                                type="button"
                                className="btn sm primary"
                                disabled={busy || sendingChat}
                                onClick={() =>
                                  void callTool('rp_app_update_campaign', {
                                    action: 'switch',
                                    campaignId: camp.id,
                                    bindToForeground: true,
                                  })
                                }
                              >
                                ▶ 在当前对话续接此存档
                              </button>
                            )}
                          </div>
                          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.65 }}>
                            {canBindCurrentChat
                              ? state.codexReader
                                ? '点击上方按钮即可在当前线程续接此存档。'
                                : '点击上方按钮即可在当前对话续接此存档。'
                              : state.codexReader
                                ? '此存档尚未绑定对话（例如导入的 SillyTavern 聊天记录或备份包）。如需续玩，请在游玩项目新建空白 Codex 线程发送 /rp，再点击「续接此档」。'
                                : '此存档尚未绑定对话（例如导入的 SillyTavern 聊天记录或备份包）。如需续玩，请先在左侧新建空白对话（Agent 选 rp-director）发送 /rp，再点击「续接此档」。'}
                          </p>
                        </>
                      ) : (
                        <>
                          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                            <h3 style={{ margin: 0 }}>👀 只读浏览模式</h3>
                            <div className="row" style={{ gap: 6 }}>
                              {canSwitchConversation &&
                                viewedCampaignMeta?.boundConversationId &&
                                !viewedCampaignMeta.boundConversationId.startsWith('codex:') && (
                                  <button
                                    type="button"
                                    className="btn sm primary"
                                    onClick={() => openConversation(viewedCampaignMeta.boundConversationId!)}
                                  >
                                    ↗ 前往原对话
                                  </button>
                                )}
                              <span className="tag">已绑定其他对话</span>
                            </div>
                          </div>
                          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.65 }}>
                            {state.codexReader ? (
                              <>
                                此剧目已绑定到另一条对话，不能在当前线程中重复启动。切回原对话即可继续本局；要开新局请新建空白 Codex 线程并发送 <code>/rp</code>。
                              </>
                            ) : (
                              <>
                                此剧目已绑定到另一条对话，不能在当前视图中重复启动。切回原对话即可继续本局；要开新局请新建空白对话（<code>rp-director</code>）并发送 <code>/rp</code>。
                              </>
                            )}
                          </p>
                        </>
                      )}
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
                      <button
                        type="button"
                        className="btn sm"
                        disabled={loadingOlderPrior || busy}
                        onClick={async () => {
                          setLoadingOlderPrior(true);
                          try {
                            const res = await callTool('rp_app_search_floors', {
                              limit: 2000,
                              offset: 0,
                              includeCurrentArc: false,
                            });
                            const sc = res?.structuredContent as { turns?: StudioState['priorArcTurns'] } | undefined;
                            if (Array.isArray(sc?.turns)) {
                              setLoadedFullPriorTurns({ key: priorCtxKey, turns: sc.turns });
                            }
                          } finally {
                            setLoadingOlderPrior(false);
                          }
                        }}
                      >
                        {loadingOlderPrior ? '加载中…' : '展开全部更早楼层'}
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
                    const isFolded = Boolean(
                      turn.folded && !unfoldedFloors[turn.floor] && !activeHighlightQuery,
                    );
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
                            data-search-floor-key={`floor-${turn.floor}`}
                            data-search-floor-label={`#${turn.floor}`}
                            className={`floor-card ${turn.mode === 'chat' ? 'ooc-floor' : ''} ${
                              turn.starred ? 'starred-floor' : ''
                            } ${flashNavKey === `floor-${turn.floor}` ? 'flash-target' : ''}`}
                          >
                        <div className="floor-header">
                          <div className="floor-meta" data-search-section="标签">
                            <span className="tag gold">#{turn.floor}</span>
                            {(hasMultiArc || turn.arc > 1) && (
                              <span className="tag">第 {turn.arc} 段</span>
                            )}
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
                              <span className="tag">
                                🕒 <HighlightText text={viewingRev.status.timeOfDay} query={activeHighlightQuery} />
                              </span>
                            )}
                            {showStatusBadge && viewingRev.status?.location && (
                              <span className="tag">
                                📍 <HighlightText text={viewingRev.status.location} query={activeHighlightQuery} />
                              </span>
                            )}
                            {showStatusBadge && viewingRev.status?.mood && (
                              <span className="tag">
                                💭 <HighlightText text={viewingRev.status.mood} query={activeHighlightQuery} />
                              </span>
                            )}
                            {showStatusBadge && viewingRev.status?.outfit && (
                              <span className="tag">
                                👔 <HighlightText text={viewingRev.status.outfit} query={activeHighlightQuery} />
                              </span>
                            )}
                            {viewingRev.tags &&
                              Object.entries(viewingRev.tags).map(([k, v]) => (
                                <span key={k} className="tag">
                                  <HighlightText text={`${k}：${v}`} query={activeHighlightQuery} />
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
                              disabled={busy}
                              onClick={() =>
                                setCgComposer({
                                  floor: turn.floor,
                                  prompt: turn.cgCue?.brief || '',
                                  caption: turn.cgCue?.caption || '',
                                  aspectRatio: turn.cgCue?.aspectRatio || '16:9',
                                })
                              }
                              title={`为第 #${turn.floor} 楼生成场景 CG（也可先划选正文片段）`}
                            >
                              🎨
                            </button>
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
                              title="标星此楼，改卡助手会重点参考"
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
                                  title="取消本楼折叠"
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
                                title="折叠本楼（仅隐藏显示，不影响上下文）"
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
                                <span
                                  data-search-section="批注"
                                  style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}
                                >
                                  {turn.starNote ? (
                                    <>
                                      ★ 批注：
                                      <HighlightText text={turn.starNote} query={activeHighlightQuery} />
                                    </>
                                  ) : (
                                    '★ 已标星（可添加批注，改卡助手会重点审阅）'
                                  )}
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
                              ▸ 已折叠第 #{turn.floor} 楼（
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
                            {turn.userMessage && (
                              <div className="user-quote" data-search-section="输入">
                                <HighlightText text={turn.userMessage} query={activeHighlightQuery} />
                              </div>
                            )}
                            <div data-search-section="正文" data-cg-floor={turn.floor}>
                              <RpMarkdown
                                className="prose"
                                style={{ fontSize, lineHeight }}
                                text={viewingRev.game}
                                highlightQuery={activeHighlightQuery}
                              />
                            </div>
                            {camp && (
                              <FloorCgStrip
                                campaignId={camp.id}
                                floor={turn.floor}
                                assets={turn.cgAssets || []}
                                cgCue={turn.cgCue}
                                campaignCg={state?.campaignCg}
                                useDirectHttp={useDirectHttpMedia}
                                cgMediaCache={cgMediaCache}
                                onRequestLazyMedia={requestLazyCgMedia}
                                dismissedCue={Boolean(dismissedCgCueFloors[turn.floor])}
                                onDismissCue={() =>
                                  setDismissedCgCueFloors((prev) => ({
                                    ...prev,
                                    [turn.floor]: true,
                                  }))
                                }
                                canSwitchConversation={canSwitchConversation}
                                onOpenArtStudio={() =>
                                  void runCgAction({ action: 'open_art_studio' })
                                }
                                onOpenComposer={(draft) => setCgComposer(draft)}
                                onQuickGenerateFromCue={(cue) =>
                                  void runCgAction({
                                    action: 'generate',
                                    floor: turn.floor,
                                    prompt: cue.brief,
                                    caption: cue.caption || '',
                                    aspectRatio: cue.aspectRatio || '16:9',
                                    useCardAvatarRef: Boolean(state?.campaignCg?.useCardAvatarRef),
                                    usePinnedRef: Boolean(state?.campaignCg?.pinnedRefAsset?.file),
                                  })
                                }
                                onOpenLightbox={(target) => setCgLightbox(target)}
                                onPinRef={(asset) =>
                                  void runCgAction(
                                    state?.campaignCg?.pinnedRefAsset?.file === asset.file
                                      ? { action: 'unpin_ref' }
                                      : {
                                          action: 'pin_ref',
                                          file: asset.file,
                                          floor: turn.floor,
                                          caption: asset.caption || `第 #${turn.floor} 楼 CG`,
                                        },
                                  )
                                }
                                onDeleteCg={(assetId) =>
                                  void runCgAction({
                                    action: 'delete_cg',
                                    floor: turn.floor,
                                    assetId,
                                  })
                                }
                                busy={busy}
                              />
                            )}
                            {viewingRev.panels && viewingRev.panels.length > 0 && (
                              <div className="turn-panels" data-search-section="面板">
                                {viewingRev.panels.map((panel, pi) => {
                                  const panelMatchesQuery = Boolean(
                                    readerQuery &&
                                      `${panel.title}\n${panel.content}`.toLowerCase().includes(readerQuery),
                                  );
                                  return panel.collapsible === false ? (
                                    <div key={panel.key || pi} className="turn-panel">
                                      <div className="turn-panel-summary" style={{ cursor: 'default' }}>
                                        <HighlightText text={panel.title} query={activeHighlightQuery} />
                                      </div>
                                      <RichPanelContent
                                        className="turn-panel-body"
                                        text={panel.content}
                                        highlightQuery={activeHighlightQuery}
                                      />
                                    </div>
                                  ) : (
                                    <details
                                      key={`${panel.key || pi}-${panelMatchesQuery ? 'hit' : 'std'}`}
                                      className="turn-panel"
                                      open={!panel.defaultCollapsed || panelMatchesQuery}
                                    >
                                      <summary className="turn-panel-summary">
                                        <HighlightText text={panel.title} query={activeHighlightQuery} />
                                      </summary>
                                      <RichPanelContent
                                        className="turn-panel-body"
                                        text={panel.content}
                                        highlightQuery={activeHighlightQuery}
                                      />
                                    </details>
                                  );
                                })}
                              </div>
                            )}
                            {viewingRev.comment &&
                              (showCommentByDefault ? (
                                <div className="comment-box" data-search-section="备注">
                                  <div className="comment-label">{commentHeading}</div>
                                  <RichPanelContent
                                    text={viewingRev.comment}
                                    highlightQuery={activeHighlightQuery}
                                  />
                                </div>
                              ) : (
                                <details
                                  key={`cmt-${
                                    readerQuery && viewingRev.comment.toLowerCase().includes(readerQuery)
                                      ? 'hit'
                                      : 'std'
                                  }`}
                                  className="comment-box comment-details"
                                  data-search-section="备注"
                                  open={Boolean(
                                    readerQuery && viewingRev.comment.toLowerCase().includes(readerQuery),
                                  )}
                                >
                                  <summary className="comment-label">{commentHeading}</summary>
                                  <div style={{ marginTop: 6 }}>
                                    <RichPanelContent
                                      text={viewingRev.comment}
                                      highlightQuery={activeHighlightQuery}
                                    />
                                  </div>
                                </details>
                              ))}
                            {isLast && !isViewingOldRev && isViewingBoundChat && (
                              <div className="amend-bar">
                                <button
                                  type="button"
                                  className={`btn sm ${amendComposer?.mode === 'replace' && amendComposer.floor === turn.floor ? 'primary' : ''}`}
                                  disabled={busy || sendingChat}
                                  title="重写本楼正文（保留修订历史，不新增楼层）"
                                  onClick={() =>
                                    setAmendComposer((prev) =>
                                      prev && prev.mode === 'replace' && prev.floor === turn.floor
                                        ? null
                                        : { mode: 'replace', floor: turn.floor, anchor: '', instruction: '' },
                                    )
                                  }
                                >
                                  ↻ 重写本楼
                                </button>
                                <button
                                  type="button"
                                  className={`btn sm ${amendComposer?.mode === 'splice' && amendComposer.floor === turn.floor ? 'primary' : ''}`}
                                  disabled={busy || sendingChat}
                                  title="只改本楼某段或某句，其余不变（保留修订历史）"
                                  onClick={() =>
                                    setAmendComposer((prev) =>
                                      prev && prev.mode === 'splice' && prev.floor === turn.floor
                                        ? null
                                        : { mode: 'splice', floor: turn.floor, anchor: '', instruction: '' },
                                    )
                                  }
                                >
                                  ✂️ 局部改写
                                </button>
                                <span
                                  className="amend-limit-hint"
                                  title={
                                    state.codexReader
                                      ? '完整回退或分叉请用 Codex 的 Fork / Revert，阅读器会自动同步'
                                      : '插件无法修改左侧历史消息；完整回退或删楼请在左侧消息上点 Fork / Revert'
                                  }
                                >
                                  {state.codexReader ? '彻底回退/分叉请用 Codex Fork·Revert' : '彻底删楼/回退请用左侧 Fork·Revert'}
                                </span>
                              </div>
                            )}
                            {isLast &&
                              !isViewingOldRev &&
                              isViewingBoundChat &&
                              amendComposer &&
                              amendComposer.floor === turn.floor && (
                                <div className="amend-composer-box">
                                  {amendComposer.mode === 'splice' && (
                                    <label className="form-field" style={{ marginBottom: 6 }}>
                                      <span>保留到哪里（粘贴保留部分的最后一句，其后内容将重写）</span>
                                      <input
                                        type="text"
                                        value={amendComposer.anchor}
                                        onChange={(e) =>
                                          setAmendComposer({ ...amendComposer, anchor: e.target.value })
                                        }
                                        placeholder="粘贴保留部分末尾的原句…"
                                      />
                                    </label>
                                  )}
                                  <label className="form-field">
                                    <span>
                                      {amendComposer.mode === 'replace'
                                        ? '重写要求（留空则按原意换一种写法重写本楼）'
                                        : '想改成什么样（必填）'}
                                    </span>
                                    <input
                                      type="text"
                                      value={amendComposer.instruction}
                                      onChange={(e) =>
                                        setAmendComposer({ ...amendComposer, instruction: e.target.value })
                                      }
                                      placeholder={
                                        amendComposer.mode === 'replace'
                                          ? '例如：节奏慢一点，语气更克制，多写环境细节…'
                                          : '例如：改成她没有立刻答应，而是先反问了一句…'
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === 'Escape') setAmendComposer(null);
                                      }}
                                    />
                                  </label>
                                  <div className="row" style={{ justifyContent: 'flex-end', gap: 6, marginTop: 6 }}>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => setAmendComposer(null)}
                                    >
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      className="btn sm primary"
                                      disabled={
                                        busy ||
                                        sendingChat ||
                                        (amendComposer.mode === 'splice' &&
                                          (!amendComposer.anchor.trim() || !amendComposer.instruction.trim()))
                                      }
                                      onClick={() => {
                                        const prompt =
                                          amendComposer.mode === 'replace'
                                            ? `[修订请求 · 整楼重写 #${turn.floor}] 请原地重写上一楼（#${turn.floor}）的正文${
                                                amendComposer.instruction.trim()
                                                  ? `，具体要求：${amendComposer.instruction.trim()}`
                                                  : '，换一种更具画面感的写法重新演绎'
                                              }。完成后务必调用 rp_commit_turn(amend: true, amendMode: "replace") 原地更新本楼，不要新增楼层。`
                                            : `[修订请求 · 局部改写 #${turn.floor}] 请保留上一楼（#${turn.floor}）直到「${amendComposer.anchor.trim()}」为止的原文。修改要求：${amendComposer.instruction.trim()}。只输出锚点之后的完整新后文并调用 rp_commit_turn(amend: true, amendAfterAnchor: ${JSON.stringify(amendComposer.anchor.trim())})。`;
                                        setAmendComposer(null);
                                        void sendToChat(prompt);
                                      }}
                                    >
                                      {canSendMessage ? '发送修订指令' : '复制修订指令'}
                                    </button>
                                  </div>
                                </div>
                              )}
                            {isLast && !isViewingOldRev && viewingRev.options.length > 0 && (() => {
                              const isFreshForkZeroTurns = Boolean(
                                !state.codexReader && state.activeBranch?.kind === 'fork' &&
                                  state.activeBranch.forkedFromFloor !== undefined &&
                                  turn.floor <= state.activeBranch.forkedFromFloor,
                              );
                              const canDirectSendOpt = canDirectSendToBoundChat && !isFreshForkZeroTurns;
                              return (
                                <div className="options-list">
                                  {isFreshForkZeroTurns && isViewingBoundChat && (
                                    <div className="fork-safe-tip">
                                      🌿 这是刚分叉的新分支。为避免误发到旧分支，下方选项暂改为复制，在新分支发送一轮后恢复直接发送。
                                    </div>
                                  )}
                                  {viewingRev.options.map((opt, oi) => (
                                    <div key={oi} className="option-row">
                                      <button
                                        className="option-btn"
                                        disabled={busy || sendingChat}
                                        onClick={() =>
                                          canDirectSendOpt
                                            ? void sendToChat(opt)
                                            : void copyText(
                                                opt,
                                                isFreshForkZeroTurns
                                                  ? '已复制选项文本，请粘贴到左侧新分支发送'
                                                  : isAgySidecar
                                                    ? '已复制选项文本，粘贴到左侧对话发送即可'
                                                    : '浏览模式下无法直接发送，已复制选项文本',
                                              )
                                        }
                                        title={
                                          canDirectSendOpt
                                            ? `点击直接发送到所属对话${oi < 4 ? `（快捷键 Alt+${oi + 1}）` : ''}`
                                            : '点击复制此选项'
                                        }
                                      >
                                        <span className="option-btn-text">
                                          {oi < 4 && canDirectSendOpt && (
                                            <kbd className="opt-kbd">Alt+{oi + 1}</kbd>
                                          )}
                                          <span>{opt}</span>
                                        </span>
                                        <span className="option-arrow">
                                          {canDirectSendOpt ? '→' : '复制'}
                                        </span>
                                      </button>
                                      {canDirectSendOpt && (
                                        <button
                                          type="button"
                                          className="option-copy-btn"
                                          title="复制此选项到剪贴板"
                                          onClick={() => void copyText(opt, '已复制选项文本')}
                                        >
                                          复制
                                        </button>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              );
                            })()}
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
                          ✦ 上一段已压缩归档，现已进入「
                          {formatBranchLabel(state.activeBranch?.label, camp.arcNumber, true)}」
                        </strong>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
                          {state.codexReader ? (
                            <>
                              在 Codex 游玩项目新建线程并绑定本剧目即可继续（自动带上剧情档案
                              {state.handoffTail && state.handoffTail.length > 0
                                ? ` + 最近 ${state.handoffTail.length} 轮原文`
                                : ''}
                              ），新楼层会接在下方。
                            </>
                          ) : (
                            <>
                              在左侧新建一条对话（选 <code>rp-director</code>）即可继续（自动带上剧情档案
                              {state.handoffTail && state.handoffTail.length > 0
                                ? ` + 最近 ${state.handoffTail.length} 轮原文`
                                : ''}
                              ），新楼层会接在下方。
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                  <div ref={readerEndRef} />
                </>
              )}
            </div>
          )}

          {state && tab !== 'reader' && (
            <SetupTab
              state={state}
              activeTab={tab}
              settingsSubTab={settingsSubTab}
              setSettingsSubTab={setSettingsSubTab}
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
              canBindCurrentChat={canBindCurrentChat}
              canSwitchConversation={canSwitchConversation}
              canOpenFile={canOpenFile}
              isSidecarMode={isAgySidecar}
              openConversation={openConversation}
              openFile={openFile}
              sendToChat={sendToChat}
              callTool={callTool}
              openInspector={openInspector}
              toggleLoreEntry={toggleLoreEntry}
              requestConfirm={requestConfirm}
              copyText={copyText}
              showToast={showToast}
              setTab={setTab}
              readerWidthPx={readerWidthPx}
              updateInfo={updateInfo}
              checkingUpdate={checkingUpdate}
              applyingUpdate={applyingUpdate}
              onCheckUpdate={() => void runUpdateCheck(true)}
              onApplyUpdate={() => void runApplyUpdate()}
              runCgAction={runCgAction}
            />
          )}
        </div>

        {tab === 'reader' && (unreadFloorNum !== null || showScrollToBottom) && (
          <button
            className={`scroll-bottom-pill ${unreadFloorNum !== null ? 'has-new' : ''} ${showFloorRail ? 'with-rail' : ''}`}
            title={unreadFloorNum !== null ? `跳转到新楼 #${unreadFloorNum}` : '回到最新楼层'}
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

      {selectionCgPill && (
        <button
          type="button"
          className="cg-selection-pill"
          style={{ left: `${selectionCgPill.x}px`, top: `${selectionCgPill.y}px` }}
          onMouseDown={(e) => {
            e.preventDefault();
            const picked = selectionCgPill;
            setSelectionCgPill(null);
            window.getSelection()?.removeAllRanges();
            setCgComposer({
              floor: picked.floor,
              prompt: '',
              sourceSnippet: picked.text,
            });
          }}
        >
          🎨 画这一段（#{selectionCgPill.floor}）
        </button>
      )}

      {cgComposer && camp && (
        <CgComposerModal
          draft={cgComposer}
          campaignCg={state?.campaignCg}
          cgStatus={state?.cgStatus}
          isAgySidecar={isAgySidecar}
          canSwitchConversation={canSwitchConversation}
          busy={busy}
          onClose={() => setCgComposer(null)}
          onSubmit={(opts) => {
            setCgComposer(null);
            void runCgAction({ action: 'generate', ...opts });
          }}
        />
      )}

      {cgLightbox && camp && (
        <CgLightboxModal
          campaignId={camp.id}
          target={cgLightbox}
          pinnedFile={state?.campaignCg?.pinnedRefAsset?.file}
          useDirectHttp={useDirectHttpMedia}
          cgMediaCache={cgMediaCache}
          onRequestLazyMedia={requestLazyCgMedia}
          canSwitchConversation={canSwitchConversation}
          onClose={() => setCgLightbox(null)}
          onPinToggle={() =>
            void runCgAction(
              state?.campaignCg?.pinnedRefAsset?.file === cgLightbox.asset.file
                ? { action: 'unpin_ref' }
                : {
                    action: 'pin_ref',
                    file: cgLightbox.asset.file,
                    floor: cgLightbox.floor,
                    caption: cgLightbox.asset.caption || `第 #${cgLightbox.floor} 楼 CG`,
                  },
            )
          }
          onRedraw={() => {
            const t = cgLightbox;
            setCgLightbox(null);
            setCgComposer({
              floor: t.floor,
              prompt: t.asset.prompt || t.asset.sourceSnippet || '',
              sourceSnippet: t.asset.sourceSnippet,
              caption: t.asset.caption || '',
              aspectRatio: t.asset.aspectRatio || '16:9',
            });
          }}
          onOpenArtStudio={() => {
            setCgLightbox(null);
            void runCgAction({ action: 'open_art_studio' });
          }}
          onDelete={() => {
            const t = cgLightbox;
            setCgLightbox(null);
            void runCgAction({
              action: 'delete_cg',
              floor: t.floor,
              assetId: t.asset.id,
            });
          }}
          onCopyPrompt={(p) => void copyText(p, '已复制生图 Prompt')}
        />
      )}

      {cgGalleryOpen && camp && (
        <CgGalleryModal
          campaignId={camp.id}
          campaignName={camp.name}
          gallery={state?.cgGallery || []}
          campaignCg={state?.campaignCg}
          useDirectHttp={useDirectHttpMedia}
          cgMediaCache={cgMediaCache}
          onRequestLazyMedia={requestLazyCgMedia}
          canSwitchConversation={canSwitchConversation}
          isAgySidecar={isAgySidecar}
          busy={busy}
          onClose={() => setCgGalleryOpen(false)}
          onJumpFloor={(floor) => {
            setTab('reader');
            window.setTimeout(() => {
              const el = floorElsRef.current[`floor-${floor}`];
              el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 60);
          }}
          onOpenLightbox={(target) => {
            setCgGalleryOpen(false);
            setCgLightbox(target);
          }}
          onOpenArtStudio={() => {
            setCgGalleryOpen(false);
            void runCgAction({ action: 'open_art_studio' });
          }}
          onSaveVisualNotes={(notes) =>
            void runCgAction({ action: 'save_campaign_cg', visualNotes: notes })
          }
          onUnpinRef={() => void runCgAction({ action: 'unpin_ref' })}
        />
      )}

      {helpOpen && (
        <HelpModal
          onClose={() => setHelpOpen(false)}
          onCopy={(text, msg) => void copyText(text, msg)}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<AgyTavernApp />);
