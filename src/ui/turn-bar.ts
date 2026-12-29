import { LiteMcpApp as App } from './lite-mcp-app';
import { applyLayeredCustomCssToDocument, renderRichContentInto, syncHostThemeContext } from './html-panel';
import {
  base64ToUint8Array,
  formatBranchLabel,
  triggerBlobDownload,
  UI_CLIENT_VERSION,
  type StudioState,
  type TurnCgAsset,
  type TurnItem,
} from './ui-types';

interface ResolvedCustomCssPayload {
  themePreset: string;
  safeMode: boolean;
  presetCss: string;
  cardCss: string;
  globalCss: string;
  hasAnyCustomCss: boolean;
}

interface StoryPanel {
  key?: string;
  title: string;
  content: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  persist?: boolean;
}

interface TurnBarTurn {
  id: string;
  floor: number;
  arc: number;
  mode: 'theater' | 'chat';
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
  hud?: Record<string, string>;
  panels?: StoryPanel[];
  starred?: boolean;
  starNote?: string;
  branchId?: string;
  conversationId?: string;
  amendsTurnId?: string;
  amendMode?: 'replace' | 'splice';
  revisionNumber?: number;
  cgCue?: { brief: string; caption?: string; aspectRatio?: string };
  cgAssets?: TurnCgAsset[];
}

interface TurnBarPayload {
  turn: TurnBarTurn;
  campaignId?: string;
  campaignName: string;
  arcNumber: number;
  branchId?: string;
  branchLabel?: string;
  amendMode?: 'replace' | 'splice';
  revisionNumber?: number;
  outputMode: 'chat_inline' | 'side_panel';
  cgMode?: 'off' | 'suggest' | 'auto';
  estimatedArcTokens: number;
  warnTokenK: number;
  cacheHitRatePct: number | null;
  totalUserTurns: number;
  showCommentByDefault: boolean;
  showStatusBadge: boolean;
  commentLabel: string;
  resolvedCss?: ResolvedCustomCssPayload;
}

type DrawerTab = 'campaign' | 'preset' | 'lore' | 'vars' | 'io';

const root = document.getElementById('root')!;
const app = new App({ name: 'AgyTavern-TurnBar', version: UI_CLIENT_VERSION }, {});

let payload: TurnBarPayload | null = null;
let canSendMessage = false;
let busy = false;
let sendingOptIdx: number | null = null;

// Inline header action states
let editingNote = false;
let noteDraft = '';
let rewritingOpen = false;
let rewriteDraft = '';
let spliceOpen = false;
let spliceAnchorDraft = '';
let spliceDirDraft = '';

// Collapsible control drawer state (lazy-loaded via rp_app_dispatch('get_state'))
let drawerOpen = false;
let drawerTab: DrawerTab = 'campaign';
let drawerLoading = false;
let studioState: StudioState | null = null;
let authorsNoteDraft = '';
let authorsNoteDirty = false;
let varsDraft = '{}';
let varsDirty = false;
let varsErr = '';
let presetFilter = '';

// Search & CG inside drawer / card
let searchQuery = '';
let searchStarredOnly = false;
let searchLoading = false;
let searchHits: TurnItem[] | null = null;
let cgPromptDraft = '';
const cgMediaDataUrls = new Map<string, string>();
const cgMediaLoading = new Set<string>();

let toastText = '';
let toastErr = false;
let toastTimer: number | undefined;

function setToast(msg: string, isErr = false) {
  toastText = msg;
  toastErr = isErr;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  if (!isErr && msg) {
    toastTimer = window.setTimeout(() => {
      toastText = '';
      render();
    }, 3500);
  }
  render();
}

async function copyFallback(text: string, okMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    setToast(okMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      setToast(okMsg);
    } catch {
      setToast('复制失败，请手动选中复制', true);
    } finally {
      document.body.removeChild(ta);
    }
  }
}

function scopeArgs(): Record<string, unknown> {
  if (!payload) return {};
  return {
    ...(payload.campaignId ? { campaignId: payload.campaignId } : {}),
    ...(payload.branchId || payload.turn.branchId
      ? { branchId: payload.branchId || payload.turn.branchId }
      : {}),
  };
}

async function dispatchApp(
  action: string,
  extraPayload: Record<string, unknown> = {},
): Promise<{ isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> }> {
  return (await app.callServerTool({
    name: 'rp_app_dispatch',
    arguments: {
      action,
      payload: {
        ...scopeArgs(),
        ...extraPayload,
      },
    },
  })) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
}

function applyStudioStateFromSc(sc: Record<string, unknown> | undefined) {
  if (!sc || typeof sc !== 'object' || !('config' in sc) || !Array.isArray(sc.campaigns)) return;
  studioState = sc as unknown as StudioState;
  const camp = studioState.activeCampaign;
  if (camp && !authorsNoteDirty) {
    authorsNoteDraft = camp.authorsNote || '';
  }
  if (!varsDirty) {
    varsDraft = JSON.stringify(studioState.campaignVars || {}, null, 2);
    varsErr = '';
  }
  // Sync latest turn's cgAssets/starred if updated asynchronously (e.g. finished CG)
  if (payload) {
    const liveTurn =
      (studioState.currentArcTurns || []).find((t) => t.id === payload!.turn.id) ||
      (studioState.currentArcTurns || []).find((t) => t.floor === payload!.turn.floor);
    if (liveTurn) {
      payload.turn.cgAssets = liveTurn.cgAssets;
      payload.turn.starred = liveTurn.starred;
      payload.turn.starNote = liveTurn.starNote;
      ensureCgMediaLoaded();
    }
    if (studioState.campaignCg?.effectiveMode) {
      payload.cgMode = studioState.campaignCg.effectiveMode;
    }
  }
}

async function loadDrawerState(force = false) {
  if (!payload || drawerLoading) return;
  if (studioState && !force) return;
  drawerLoading = true;
  render();
  try {
    const res = await dispatchApp('get_state', {
      omitCardListAvatars: true,
      forceRefresh: force,
    });
    if (res?.isError) {
      setToast(res.content?.[0]?.text || '加载剧目状态失败', true);
    } else {
      applyStudioStateFromSc(res?.structuredContent);
    }
  } catch (err) {
    setToast(`加载失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    drawerLoading = false;
    render();
  }
}

async function runCampaignMutation(
  actionPayload: Record<string, unknown>,
  okMsg?: string,
) {
  if (!payload || busy) return;
  busy = true;
  render();
  try {
    const res = await dispatchApp('update_campaign', actionPayload);
    if (res?.isError) {
      setToast((res.content?.[0]?.text || '操作失败').replace(/^Error:\s*/i, ''), true);
    } else {
      applyStudioStateFromSc(res?.structuredContent);
      const serverToast =
        typeof res?.structuredContent?.toast === 'string' ? res.structuredContent.toast : '';
      if (okMsg || serverToast) setToast(serverToast || okMsg || '已保存');
    }
  } catch (err) {
    setToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    busy = false;
    render();
  }
}

function ensureCgMediaLoaded() {
  if (!payload?.campaignId) return;
  const assets = payload.turn.cgAssets || [];
  for (const a of assets) {
    if (a.status !== 'ready' || !a.file) continue;
    if (cgMediaDataUrls.has(a.file) || cgMediaLoading.has(a.file)) continue;
    cgMediaLoading.add(a.file);
    void dispatchApp('get_cg_media', { file: a.file })
      .then((res) => {
        const dataUrl =
          typeof res?.structuredContent?.dataUrl === 'string' ? res.structuredContent.dataUrl : '';
        if (dataUrl) {
          cgMediaDataUrls.set(a.file, dataUrl);
          render();
        }
      })
      .catch(() => {
        // ignore missing media
      })
      .finally(() => {
        cgMediaLoading.delete(a.file);
      });
  }
}

async function runCgOp(cgPayload: Record<string, unknown>, okFallback?: string) {
  if (!payload || busy) return;
  busy = true;
  render();
  try {
    const res = await dispatchApp('cg_action', cgPayload);
    if (res?.isError) {
      setToast((res.content?.[0]?.text || 'CG 操作失败').replace(/^Error:\s*/i, ''), true);
    } else {
      applyStudioStateFromSc(res?.structuredContent);
      const copyPrompt =
        typeof res?.structuredContent?.copyPrompt === 'string'
          ? res.structuredContent.copyPrompt
          : '';
      const serverToast =
        typeof res?.structuredContent?.toast === 'string' ? res.structuredContent.toast : '';
      if (copyPrompt) {
        await copyFallback(
          copyPrompt,
          serverToast || '已复制美术室绘图指令，粘贴到美术室对话即可生成',
        );
      } else if (serverToast || okFallback) {
        setToast(serverToast || okFallback || '已完成');
      }
    }
  } catch (err) {
    setToast(`CG 操作失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    busy = false;
    render();
  }
}

async function runExport(kind: string, extra: Record<string, unknown> = {}) {
  if (!payload || busy) return;
  busy = true;
  render();
  try {
    const res = await dispatchApp('export_asset', { kind, ...extra });
    if (res?.isError) {
      setToast((res.content?.[0]?.text || '导出失败').replace(/^Error:\s*/i, ''), true);
      return;
    }
    const sc = res?.structuredContent || {};
    const filename = typeof sc.filename === 'string' && sc.filename ? sc.filename : `export_${kind}.txt`;
    const mimeType = typeof sc.mimeType === 'string' ? sc.mimeType : 'text/plain;charset=utf-8';
    let content = typeof sc.content === 'string' ? sc.content : '';
    if (!content && typeof sc.base64Content === 'string') {
      const bytes = base64ToUint8Array(sc.base64Content);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
      const ok = triggerBlobDownload(blob, filename);
      setToast(ok ? `已开始下载：${filename}` : '当前视图拦截了二进制下载', !ok);
      return;
    }
    if (!content) {
      setToast('导出内容为空', true);
      return;
    }
    const blob = new Blob([content], { type: mimeType });
    const ok = triggerBlobDownload(blob, filename);
    if (ok) {
      setToast(`已触发下载：${filename}`);
    } else {
      await copyFallback(content, `当前视图拦截了下载，已复制 ${filename} 到剪贴板`);
    }
  } catch (err) {
    setToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    busy = false;
    render();
  }
}

async function runFloorSearch() {
  if (!payload || searchLoading) return;
  searchLoading = true;
  render();
  try {
    const res = await dispatchApp('search_floors', {
      query: searchQuery.trim(),
      starredOnly: searchStarredOnly,
      includeCurrentArc: true,
      limit: 20,
    });
    if (res?.isError) {
      setToast((res.content?.[0]?.text || '检索失败').replace(/^Error:\s*/i, ''), true);
    } else {
      searchHits = Array.isArray(res?.structuredContent?.turns)
        ? (res.structuredContent.turns as TurnItem[])
        : [];
    }
  } catch (err) {
    setToast(`检索失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    searchLoading = false;
    render();
  }
}

async function sendText(text: string, optIdx?: number) {
  if (!canSendMessage) {
    await copyFallback(text, '当前视图不支持直发，已复制到剪贴板');
    return;
  }
  if (sendingOptIdx !== null) return;
  sendingOptIdx = optIdx ?? -1;
  render();
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    setToast('已发送');
  } catch (err) {
    setToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    window.setTimeout(() => {
      sendingOptIdx = null;
      render();
    }, 700);
  }
}

async function toggleMeta(patch: { starred?: boolean; starNote?: string }) {
  if (!payload || busy) return;
  busy = true;
  render();
  try {
    const res = await dispatchApp('toggle_floor_meta', {
      floor: payload.turn.floor,
      turnId: payload.turn.id,
      ...patch,
    });
    if (res?.isError) {
      setToast('更新标星状态失败', true);
    } else {
      if (typeof patch.starred === 'boolean') {
        payload.turn.starred = patch.starred;
        if (!patch.starred) {
          payload.turn.starNote = undefined;
          editingNote = false;
        }
      }
      if (typeof patch.starNote === 'string') {
        payload.turn.starNote = patch.starNote;
        editingNote = false;
        setToast('已保存标星批注');
      }
    }
  } catch (err) {
    setToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    busy = false;
    render();
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderCgBlock(): HTMLElement | null {
  if (!payload) return null;
  const { turn } = payload;
  const assets = (turn.cgAssets || []).filter((a) => a.status !== 'failed');
  const showSuggest =
    assets.length === 0 &&
    Boolean(turn.cgCue?.brief) &&
    payload.cgMode === 'suggest';

  if (assets.length === 0 && !showSuggest) return null;

  const strip = el('div', 'tb-cg-strip');
  for (const asset of assets) {
    const card = el('div', 'tb-cg-card');
    if (asset.status === 'ready' && asset.file) {
      const dataUrl = cgMediaDataUrls.get(asset.file);
      if (dataUrl) {
        const img = el('img', 'tb-cg-img');
        img.src = dataUrl;
        img.alt = asset.caption || `第 #${turn.floor} 楼 CG`;
        card.appendChild(img);
      } else {
        card.appendChild(el('div', 'tb-muted', '🎨 正在加载场景 CG…'));
      }
      const foot = el('div', 'tb-row');
      foot.appendChild(el('span', 'tb-note-text', asset.caption || `第 #${turn.floor} 楼场景 CG`));
      const pinBtn = el('button', 'tb-btn', '📌 设为参考');
      pinBtn.type = 'button';
      pinBtn.disabled = busy;
      pinBtn.addEventListener('click', () => {
        void runCgOp({
          action: 'pin_ref',
          file: asset.file,
          caption: asset.caption || '',
          floor: turn.floor,
        });
      });
      const delBtn = el('button', 'tb-btn', '删除');
      delBtn.type = 'button';
      delBtn.disabled = busy;
      delBtn.addEventListener('click', () => {
        void runCgOp({
          action: 'delete_cg',
          floor: turn.floor,
          assetId: asset.id,
        });
      });
      foot.append(pinBtn, delBtn);
      card.appendChild(foot);
    } else {
      const row = el('div', 'tb-row');
      row.appendChild(
        el(
          'span',
          'tb-note-text',
          `🎨 场景 CG 绘制中${asset.caption ? `（${asset.caption}）` : ''}…`,
        ),
      );
      const refreshBtn = el('button', 'tb-btn', '↻ 检查');
      refreshBtn.type = 'button';
      refreshBtn.disabled = drawerLoading;
      refreshBtn.addEventListener('click', () => {
        void loadDrawerState(true);
      });
      row.appendChild(refreshBtn);
      card.appendChild(row);
    }
    strip.appendChild(card);
  }

  if (showSuggest && turn.cgCue) {
    const box = el('div', 'tb-cg-card');
    const row = el('div', 'tb-row');
    row.appendChild(
      el(
        'span',
        'tb-note-text',
        `🎨 建议绘制场景 CG：${turn.cgCue.caption || turn.cgCue.brief.slice(0, 60)}`,
      ),
    );
    const genBtn = el('button', 'tb-btn primary', '生成 CG');
    genBtn.type = 'button';
    genBtn.disabled = busy;
    genBtn.addEventListener('click', () => {
      void runCgOp({
        action: 'generate',
        floor: turn.floor,
        prompt: turn.cgCue!.brief,
        caption: turn.cgCue!.caption || '',
        aspectRatio: turn.cgCue!.aspectRatio || '16:9',
      });
    });
    row.appendChild(genBtn);
    box.appendChild(row);
    strip.appendChild(box);
  }

  return strip;
}

function renderControlDrawer(): HTMLElement {
  const drawer = el('div', 'tb-drawer');

  // Top tab strip + refresh + close
  const head = el('div', 'tb-drawer-head');
  const tabs = el('div', 'tb-tabs');
  const tabDefs: Array<[DrawerTab, string]> = [
    ['campaign', '剧目'],
    ['preset', '预设'],
    ['lore', '世界书 & 扩展'],
    ['vars', '变量'],
    ['io', '检索 & 导出'],
  ];
  for (const [key, label] of tabDefs) {
    const tBtn = el('button', drawerTab === key ? 'tb-tab active' : 'tb-tab', label);
    tBtn.type = 'button';
    tBtn.addEventListener('click', () => {
      drawerTab = key;
      render();
    });
    tabs.appendChild(tBtn);
  }

  const headRight = el('div', 'tb-row');
  const refBtn = el('button', 'tb-btn', drawerLoading ? '…' : '↻');
  refBtn.type = 'button';
  refBtn.title = '刷新状态';
  refBtn.disabled = drawerLoading;
  refBtn.addEventListener('click', () => {
    authorsNoteDirty = false;
    varsDirty = false;
    void loadDrawerState(true);
  });
  const closeBtn = el('button', 'tb-btn', '✕');
  closeBtn.type = 'button';
  closeBtn.title = '收起控制面板';
  closeBtn.addEventListener('click', () => {
    drawerOpen = false;
    render();
  });
  headRight.append(refBtn, closeBtn);
  head.append(tabs, headRight);
  drawer.appendChild(head);

  const body = el('div', 'tb-drawer-body');
  if (drawerLoading && !studioState) {
    body.appendChild(el('div', 'tb-loading', '✦ 正在同步剧目配置…'));
    drawer.appendChild(body);
    return drawer;
  }

  if (!studioState) {
    const errRow = el('div', 'tb-row');
    errRow.appendChild(el('span', 'tb-muted', '未能读取剧目配置。'));
    const retry = el('button', 'tb-btn', '重试');
    retry.type = 'button';
    retry.addEventListener('click', () => void loadDrawerState(true));
    errRow.appendChild(retry);
    body.appendChild(errRow);
    drawer.appendChild(body);
    return drawer;
  }

  const camp = studioState.activeCampaign;

  // TAB 1: Campaign (Mode, Persona, Author's Note, Branches)
  if (drawerTab === 'campaign') {
    const modeSec = el('div', 'tb-section');
    modeSec.appendChild(el('div', 'tb-section-title', '对话模式'));
    const modeRow = el('div', 'tb-row');
    const isChat = camp?.mode === 'chat';
    const theaterBtn = el('button', !isChat ? 'tb-btn on' : 'tb-btn', '🎭 剧场模式');
    theaterBtn.type = 'button';
    theaterBtn.disabled = busy || !camp;
    theaterBtn.addEventListener('click', () => {
      void runCampaignMutation({ mode: 'theater' }, '已切回剧场模式');
    });
    const oocBtn = el('button', isChat ? 'tb-btn on' : 'tb-btn', '💬 持久 OOC');
    oocBtn.type = 'button';
    oocBtn.disabled = busy || !camp;
    oocBtn.addEventListener('click', () => {
      void runCampaignMutation({ mode: 'chat' }, '已切至持久 OOC 模式');
    });
    modeRow.append(theaterBtn, oocBtn);
    modeSec.appendChild(modeRow);
    body.appendChild(modeSec);

    if (studioState.personas && studioState.personas.length > 0 && camp) {
      const pSec = el('div', 'tb-section');
      pSec.appendChild(el('div', 'tb-section-title', `玩家人设（当前：${camp.userName}）`));
      const sel = el('select', 'tb-select');
      const placeholder = el('option', '', '— 选择人设快速应用 —');
      placeholder.value = '';
      sel.appendChild(placeholder);
      for (const p of studioState.personas) {
        const opt = el('option', '', p.name);
        opt.value = p.id;
        if (camp.personaId === p.id) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.disabled = busy;
      sel.addEventListener('change', () => {
        if (sel.value) {
          void runCampaignMutation({ action: 'apply_persona', personaId: sel.value });
        }
      });
      pSec.appendChild(sel);
      body.appendChild(pSec);
    }

    if (camp) {
      const noteSec = el('div', 'tb-section');
      noteSec.appendChild(el('div', 'tb-section-title', '导演注释（Author\'s Note）'));
      const ta = el('textarea', 'tb-textarea');
      ta.value = authorsNoteDraft;
      ta.placeholder = '每轮附加给导演，用于微调气氛、走向或禁忌…';
      ta.addEventListener('input', () => {
        authorsNoteDraft = ta.value;
        authorsNoteDirty = true;
      });
      const nRow = el('div', 'tb-row tb-row-end');
      const clearBtn = el('button', 'tb-btn', '清空');
      clearBtn.type = 'button';
      clearBtn.disabled = busy;
      clearBtn.addEventListener('click', () => {
        authorsNoteDraft = '';
        authorsNoteDirty = false;
        void runCampaignMutation({ authorsNote: '' }, '已清空导演注释');
      });
      const saveBtn = el('button', 'tb-btn primary', '保存注释');
      saveBtn.type = 'button';
      saveBtn.disabled = busy;
      saveBtn.addEventListener('click', () => {
        authorsNoteDirty = false;
        void runCampaignMutation({ authorsNote: authorsNoteDraft }, '已保存导演注释');
      });
      nRow.append(clearBtn, saveBtn);
      noteSec.append(ta, nRow);
      body.appendChild(noteSec);
    }

    if (studioState.branches && studioState.branches.length > 0) {
      const bSec = el('div', 'tb-section');
      bSec.appendChild(el('div', 'tb-section-title', `分支概览（共 ${studioState.branches.length} 条）`));
      const bRow = el('div', 'tb-row');
      const hasMultiArc =
        (studioState.arcNumbers?.length || 0) > 1 ||
        (camp?.arcNumber || 1) > 1 ||
        studioState.branches.some((b) => (b.arcNumber || 1) > 1);
      for (const br of studioState.branches.slice(0, 8)) {
        const cls = br.id === studioState.activeBranch?.id ? 'tb-tag gold' : 'tb-tag';
        const brLabel = formatBranchLabel(br.label, br.arcNumber, hasMultiArc);
        const floorText =
          br.firstFloor && br.lastFloor && br.firstFloor > 1
            ? br.firstFloor === br.lastFloor
              ? `#${br.firstFloor}`
              : `#${br.firstFloor}–#${br.lastFloor}`
            : `${br.turnCount ?? 0} 楼`;
        bRow.appendChild(el('span', cls, `${brLabel} · ${floorText}`));
      }
      const sessBtn = el('button', 'tb-btn', '发 /sessions 跳转分支');
      sessBtn.type = 'button';
      sessBtn.disabled = sendingOptIdx !== null;
      sessBtn.addEventListener('click', () => {
        void sendText('/sessions');
      });
      bRow.appendChild(sessBtn);
      bSec.appendChild(bRow);
      body.appendChild(bSec);
    }
  }

  // TAB 2: Preset & Module toggles
  if (drawerTab === 'preset') {
    const pSec = el('div', 'tb-section');
    pSec.appendChild(el('div', 'tb-section-title', '当前预设'));
    const sel = el('select', 'tb-select');
    const activePresetId = studioState.activePreset?.id || camp?.presetId || '';
    for (const p of studioState.presets || []) {
      const mods = Array.isArray(p.modules) ? p.modules : [];
      const enabledCount = mods.filter((m) => m.enabled).length;
      const opt = el('option', '', `${p.name}（${enabledCount}/${mods.length} 模块）`);
      opt.value = p.id;
      if (p.id === activePresetId) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.disabled = busy;
    sel.addEventListener('change', () => {
      if (sel.value) {
        void runCampaignMutation({ action: 'switch_preset', presetId: sel.value }, '已切换预设');
      }
    });
    pSec.appendChild(sel);
    body.appendChild(pSec);

    const activePreset = studioState.activePreset;
    if (activePreset && activePreset.modules.length > 0) {
      const mSec = el('div', 'tb-section');
      const mHead = el('div', 'tb-row');
      mHead.appendChild(
        el(
          'span',
          'tb-section-title',
          `模块开关（${activePreset.modules.filter((m) => m.enabled).length}/${activePreset.modules.length}）`,
        ),
      );
      const list = el('div', 'tb-check-list');
      const renderModuleList = () => {
        list.replaceChildren();
        const q = presetFilter.trim().toLowerCase();
        for (const m of activePreset.modules) {
          if (q && !`${m.name} ${m.category} ${m.radioGroup || ''}`.toLowerCase().includes(q)) {
            continue;
          }
          const label = el('label', 'tb-check-item');
          const cb = el('input');
          cb.type = 'checkbox';
          cb.checked = m.enabled;
          cb.disabled = busy;
          cb.addEventListener('change', () => {
            void runCampaignMutation({
              action: 'toggle_module',
              presetId: activePreset.id,
              moduleId: m.id,
              moduleEnabled: cb.checked,
            });
          });
          label.append(cb, el('span', '', m.name));
          const metaTxt = m.radioGroup ? `${m.category} · 互斥:${m.radioGroup}` : m.category;
          label.appendChild(el('span', 'tb-check-meta', metaTxt));
          list.appendChild(label);
        }
      };

      if (activePreset.modules.length > 6) {
        const filterInp = el('input', 'tb-note-input');
        filterInp.type = 'text';
        filterInp.value = presetFilter;
        filterInp.placeholder = '筛选模块…';
        filterInp.addEventListener('input', () => {
          presetFilter = filterInp.value;
          renderModuleList();
        });
        mHead.appendChild(filterInp);
      }
      mSec.appendChild(mHead);
      renderModuleList();
      mSec.appendChild(list);
      body.appendChild(mSec);
    }
  }

  // TAB 3: Worldbooks & Extensions
  if (drawerTab === 'lore') {
    const wbSec = el('div', 'tb-section');
    const attachedWbs = new Set(camp?.activeWorldbookIds || []);
    wbSec.appendChild(
      el(
        'div',
        'tb-section-title',
        `世界书（已挂 ${attachedWbs.size}/${(studioState.worldbooks || []).length}）`,
      ),
    );
    if ((studioState.worldbooks || []).length === 0) {
      wbSec.appendChild(el('div', 'tb-muted', '暂无世界书'));
    } else {
      const list = el('div', 'tb-check-list');
      for (const wb of studioState.worldbooks) {
        const label = el('label', 'tb-check-item');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = attachedWbs.has(wb.id);
        cb.disabled = busy || !camp;
        cb.addEventListener('change', () => {
          void runCampaignMutation({
            action: 'toggle_worldbook',
            worldbookId: wb.id,
            attached: cb.checked,
          });
        });
        label.append(cb, el('span', '', wb.name), el('span', 'tb-check-meta', `${wb.entryCount} 条`));
        list.appendChild(label);
      }
      wbSec.appendChild(list);
    }
    body.appendChild(wbSec);

    const extSec = el('div', 'tb-section');
    const attachedExts = new Set(camp?.activeExtensionIds || []);
    extSec.appendChild(
      el(
        'div',
        'tb-section-title',
        `扩展（已挂 ${attachedExts.size}/${(studioState.extensions || []).length}）`,
      ),
    );
    const extList = el('div', 'tb-check-list');
    for (const ext of studioState.extensions || []) {
      const label = el('label', 'tb-check-item');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = attachedExts.has(ext.id);
      cb.disabled = busy || !camp;
      cb.addEventListener('change', () => {
        void runCampaignMutation({
          action: 'toggle_extension',
          extensionId: ext.id,
          attached: cb.checked,
        });
      });
      const cmds = (ext.slashCommands || []).map((c) => `/${c.name}`).join(' ');
      label.append(
        cb,
        el('span', '', `${ext.icon || '🧩'} ${ext.name}`),
        el('span', 'tb-check-meta', cmds || ext.id),
      );
      extList.appendChild(label);
    }
    extSec.appendChild(extList);
    body.appendChild(extSec);
  }

  // TAB 4: Branch Variables
  if (drawerTab === 'vars') {
    const vSec = el('div', 'tb-section');
    vSec.appendChild(el('div', 'tb-section-title', '当前分支变量（JSON）'));
    const ta = el('textarea', 'tb-textarea mono');
    ta.value = varsDraft;
    ta.placeholder = '{ "好感": 60 }';
    ta.addEventListener('input', () => {
      varsDraft = ta.value;
      varsDirty = true;
      varsErr = '';
    });
    vSec.appendChild(ta);
    if (varsErr) {
      vSec.appendChild(el('div', 'tb-toast err', varsErr));
    }
    const vRow = el('div', 'tb-row tb-row-end');
    const fmtBtn = el('button', 'tb-btn', '格式化');
    fmtBtn.type = 'button';
    fmtBtn.addEventListener('click', () => {
      try {
        const parsed = JSON.parse(varsDraft.trim() || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          varsErr = '顶层必须是 JSON 对象（{ ... }）';
        } else {
          varsDraft = JSON.stringify(parsed, null, 2);
          varsErr = '';
        }
      } catch (e) {
        varsErr = `JSON 语法错误：${e instanceof Error ? e.message : String(e)}`;
      }
      render();
    });
    const saveBtn = el('button', 'tb-btn primary', '保存变量');
    saveBtn.type = 'button';
    saveBtn.disabled = busy || !camp;
    saveBtn.addEventListener('click', () => {
      try {
        const parsed = JSON.parse(varsDraft.trim() || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          varsErr = '顶层必须是 JSON 对象（{ ... }）';
          render();
          return;
        }
        varsErr = '';
        varsDirty = false;
        void runCampaignMutation({ action: 'update_vars', vars: parsed }, '已保存状态变量');
      } catch (e) {
        varsErr = `JSON 语法错误：${e instanceof Error ? e.message : String(e)}`;
        render();
      }
    });
    vRow.append(fmtBtn, saveBtn);
    vSec.appendChild(vRow);
    body.appendChild(vSec);
  }

  // TAB 5: Floor Search, CG, & Export
  if (drawerTab === 'io') {
    // 1. Floor search
    const sSec = el('div', 'tb-section');
    sSec.appendChild(el('div', 'tb-section-title', '检索历史楼层'));
    const sRow = el('div', 'tb-row');
    const sInp = el('input', 'tb-note-input');
    sInp.type = 'text';
    sInp.value = searchQuery;
    sInp.placeholder = '关键词或楼层范围（如 1-5）…';
    sInp.addEventListener('input', () => {
      searchQuery = sInp.value;
    });
    sInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void runFloorSearch();
    });
    const starLabel = el('label', 'tb-row');
    starLabel.style.fontSize = '11.5px';
    starLabel.style.cursor = 'pointer';
    const starCb = el('input');
    starCb.type = 'checkbox';
    starCb.checked = searchStarredOnly;
    starCb.addEventListener('change', () => {
      searchStarredOnly = starCb.checked;
      void runFloorSearch();
    });
    starLabel.append(starCb, el('span', '', '仅标星'));
    const sBtn = el('button', 'tb-btn primary', searchLoading ? '…' : '检索');
    sBtn.type = 'button';
    sBtn.disabled = searchLoading;
    sBtn.addEventListener('click', () => void runFloorSearch());
    sRow.append(sInp, starLabel, sBtn);
    sSec.appendChild(sRow);

    if (searchHits !== null) {
      if (searchHits.length === 0) {
        sSec.appendChild(el('div', 'tb-muted', '未检索到匹配楼层。'));
      } else {
        for (const h of searchHits.slice(0, 12)) {
          const det = el('details', 'tb-search-hit');
          const sum = el(
            'summary',
            '',
            `#${h.floor}${h.starred ? ' ★' : ''}${h.starNote ? `（${h.starNote}）` : ''} — ${(h.game || '').replace(/\s+/g, ' ').slice(0, 48)}`,
          );
          const hitBody = el('div', 'tb-search-hit-body', h.game || '（空）');
          det.append(sum, hitBody);
          sSec.appendChild(det);
        }
      }
    }
    body.appendChild(sSec);

    // 2. Manual CG generation for this floor
    if (payload) {
      const cgSec = el('div', 'tb-section');
      cgSec.appendChild(el('div', 'tb-section-title', `为第 #${payload.turn.floor} 楼生成场景 CG`));
      const cgRow = el('div', 'tb-row');
      const cgInp = el('input', 'tb-note-input');
      cgInp.type = 'text';
      cgInp.value = cgPromptDraft;
      cgInp.placeholder = '可选：补充画面构想或片段描述…';
      cgInp.addEventListener('input', () => {
        cgPromptDraft = cgInp.value;
      });
      const cgBtn = el('button', 'tb-btn', '🎨 生成 CG');
      cgBtn.type = 'button';
      cgBtn.disabled = busy;
      cgBtn.addEventListener('click', () => {
        void runCgOp({
          action: 'generate',
          floor: payload!.turn.floor,
          prompt: cgPromptDraft.trim() || payload!.turn.cgCue?.brief || '',
          caption: payload!.turn.cgCue?.caption || '',
        });
      });
      cgRow.append(cgInp, cgBtn);
      cgSec.appendChild(cgRow);
      body.appendChild(cgSec);
    }

    // 3. Direct exports (downloads in Web browser or copies)
    const expSec = el('div', 'tb-section');
    expSec.appendChild(el('div', 'tb-section-title', '快捷导出（网页端直接下载）'));
    const expRow = el('div', 'tb-row');
    const expDefs: Array<[string, string, Record<string, unknown>?]> = [
      ['campaign_markdown', '完整对话 (.md)'],
      ['novel_html', '电子书 (.html)'],
      ['novel_md', '纯小说 (.md)'],
      ['campaign_bundle', '整局备份 (.json)'],
      ['preset_native_json', '当前预设 (.json)'],
    ];
    for (const [kind, label, extra] of expDefs) {
      const b = el('button', 'tb-btn', label);
      b.type = 'button';
      b.disabled = busy;
      b.addEventListener('click', () => void runExport(kind, extra || {}));
      expRow.appendChild(b);
    }
    expSec.appendChild(expRow);
    body.appendChild(expSec);
  }

  drawer.appendChild(body);
  return drawer;
}

function render() {
  root.replaceChildren();
  if (!payload) {
    root.appendChild(el('div', 'tb-loading', '✦ 等待楼层数据…'));
    return;
  }

  const { turn } = payload;
  const wrap = el('div', 'tb-wrap');

  // 1. Header row: floor + status tags on left; ctx meter + rewrite + splice + star + drawer on right
  const head = el('div', 'tb-head');
  const meta = el('div', 'tb-meta');
  meta.appendChild(el('span', 'tb-tag gold', `#${turn.floor}`));
  const revNum = payload.revisionNumber || turn.revisionNumber || 1;
  const revMode = payload.amendMode || turn.amendMode;
  if (revNum > 1 || turn.amendsTurnId) {
    meta.appendChild(
      el('span', 'tb-tag gold', revMode === 'splice' ? `局部修订 v${revNum}` : `修订 v${revNum}`),
    );
  }
  if (turn.arc > 1) {
    meta.appendChild(el('span', 'tb-tag', `第 ${turn.arc} 段`));
  }
  const cleanBranchLabel = formatBranchLabel(
    payload.branchLabel,
    payload.arcNumber || turn.arc,
    (payload.arcNumber || turn.arc) > 1,
  );
  if (
    cleanBranchLabel &&
    cleanBranchLabel !== '主线' &&
    cleanBranchLabel !== `主线 · 第 ${turn.arc} 段`
  ) {
    meta.appendChild(el('span', 'tb-tag gold', cleanBranchLabel));
  }
  if (turn.mode === 'chat') {
    meta.appendChild(el('span', 'tb-tag', 'OOC'));
  }
  if (payload.outputMode === 'side_panel') {
    meta.appendChild(el('span', 'tb-tag', '已落笔至右侧 AgyTavern'));
  }
  if (payload.showStatusBadge !== false) {
    if (turn.status?.timeOfDay) meta.appendChild(el('span', 'tb-tag', `🕒 ${turn.status.timeOfDay}`));
    if (turn.status?.location) meta.appendChild(el('span', 'tb-tag', `📍 ${turn.status.location}`));
    if (turn.status?.mood) meta.appendChild(el('span', 'tb-tag', `💭 ${turn.status.mood}`));
    if (turn.status?.outfit) meta.appendChild(el('span', 'tb-tag', `👔 ${turn.status.outfit}`));
    if (turn.tags) {
      for (const [k, v] of Object.entries(turn.tags)) {
        meta.appendChild(el('span', 'tb-tag', `${k}：${v}`));
      }
    }
  }
  head.appendChild(meta);

  const actions = el('div', 'tb-actions');
  const est = payload.estimatedArcTokens || 0;
  const warnK = payload.warnTokenK || 300;
  const estK = est >= 100000 ? String(Math.round(est / 1000)) : (est / 1000).toFixed(1);
  const pct = Math.round((est / Math.max(1, warnK * 1000)) * 100);
  const ctxCls = pct >= 100 ? 'tb-tag danger' : pct >= 75 ? 'tb-tag warn' : 'tb-tag';
  const cachePart =
    payload.cacheHitRatePct !== null ? ` · 缓存 ${payload.cacheHitRatePct}%` : '';
  actions.appendChild(el('span', ctxCls, `${estK}k / ${warnK}k${cachePart}`));

  const rewriteBtn = el('button', rewritingOpen ? 'tb-btn on' : 'tb-btn', '↻ 重写');
  rewriteBtn.type = 'button';
  rewriteBtn.disabled = busy || sendingOptIdx !== null;
  rewriteBtn.title = '重写本楼正文，保留历史版本；回退或删楼请在对话气泡上点 Fork / Revert';
  rewriteBtn.addEventListener('click', () => {
    rewritingOpen = !rewritingOpen;
    if (rewritingOpen) spliceOpen = false;
    render();
  });
  actions.appendChild(rewriteBtn);

  const spliceBtn = el('button', spliceOpen ? 'tb-btn on' : 'tb-btn', '✂ 局部');
  spliceBtn.type = 'button';
  spliceBtn.disabled = busy || sendingOptIdx !== null;
  spliceBtn.title = '局部改写：保留前半段原句，仅重写之后内容';
  spliceBtn.addEventListener('click', () => {
    spliceOpen = !spliceOpen;
    if (spliceOpen) rewritingOpen = false;
    render();
  });
  actions.appendChild(spliceBtn);

  const starBtn = el(
    'button',
    turn.starred ? 'tb-btn on' : 'tb-btn',
    turn.starred ? '★ 已标星' : '☆ 标星',
  );
  starBtn.type = 'button';
  starBtn.disabled = busy;
  starBtn.title = '标记此楼：压缩时保留，改卡时重点参考';
  starBtn.addEventListener('click', () => {
    void toggleMeta({ starred: !turn.starred });
  });
  actions.appendChild(starBtn);

  const drawerBtn = el('button', drawerOpen ? 'tb-btn on' : 'tb-btn', '⚙');
  drawerBtn.type = 'button';
  drawerBtn.title = '展开剧目控制面板（模式、预设、世界书、扩展、变量、检索与导出）';
  drawerBtn.addEventListener('click', () => {
    drawerOpen = !drawerOpen;
    render();
    if (drawerOpen) {
      void loadDrawerState(false);
    }
  });
  actions.appendChild(drawerBtn);

  head.appendChild(actions);
  wrap.appendChild(head);

  // Full-floor rewrite bar
  if (rewritingOpen) {
    const rwRow = el('div', 'tb-note-row');
    const inp = el('input', 'tb-note-input');
    inp.type = 'text';
    inp.value = rewriteDraft;
    inp.placeholder = '重写要求（可留空，Enter 发送）…';
    const submitRewrite = () => {
      const dir = rewriteDraft.trim();
      rewritingOpen = false;
      rewriteDraft = '';
      const prompt = `[修订请求 · 整楼重写 #${turn.floor}] 请原地重写上一楼（#${turn.floor}）的正文${
        dir ? `，具体要求：${dir}` : '，换一种更具画面感的写法重新演绎'
      }。完成后务必调用 rp_commit_turn(amend: true, amendMode: "replace") 原地更新本楼，不要新增楼层。`;
      void sendText(prompt);
    };
    inp.addEventListener('input', () => {
      rewriteDraft = inp.value;
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitRewrite();
      else if (e.key === 'Escape') {
        rewritingOpen = false;
        render();
      }
    });
    const sendBtn = el('button', 'tb-btn primary', canSendMessage ? '重写本楼' : '复制指令');
    sendBtn.type = 'button';
    sendBtn.addEventListener('click', submitRewrite);
    const cancelBtn = el('button', 'tb-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      rewritingOpen = false;
      render();
    });
    rwRow.append(inp, sendBtn, cancelBtn);
    wrap.appendChild(rwRow);
    window.setTimeout(() => inp.focus(), 0);
  }

  // Partial splice amend bar
  if (spliceOpen) {
    const box = el('div', 'tb-splice-box');
    const l1 = el('div', 'tb-field-label', '保留到哪里（复制保留部分末尾的一句，之后的内容将重写）');
    const anchorInp = el('input', 'tb-note-input');
    anchorInp.type = 'text';
    anchorInp.value = spliceAnchorDraft;
    anchorInp.placeholder = '粘贴保留部分末尾的原句…';
    anchorInp.addEventListener('input', () => {
      spliceAnchorDraft = anchorInp.value;
    });

    const l2 = el('div', 'tb-field-label', '想改成什么样（必填）');
    const dirInp = el('input', 'tb-note-input');
    dirInp.type = 'text';
    dirInp.value = spliceDirDraft;
    dirInp.placeholder = '例如：改成她没有立刻答应，而是先反问了一句…';
    dirInp.addEventListener('input', () => {
      spliceDirDraft = dirInp.value;
    });

    const submitSplice = () => {
      const anchor = spliceAnchorDraft.trim();
      const dir = spliceDirDraft.trim();
      if (!anchor) {
        setToast('请先粘贴要保留部分的末尾原句', true);
        return;
      }
      if (!dir) {
        setToast('请填写希望改写成的方向', true);
        return;
      }
      spliceOpen = false;
      spliceAnchorDraft = '';
      spliceDirDraft = '';
      const prompt = `[修订请求 · 局部改写 #${turn.floor}] 请保留第 #${turn.floor} 楼中「${anchor}」及之前的全部正文不动，**只从该句之后开始续写重写**，具体要求：${dir}。完成后务必调用 rp_commit_turn(amend: true, amendFloor: ${turn.floor}, amendAfterAnchor: ${JSON.stringify(anchor)}) 原地拼接更新本楼，严禁重复输出该句之前的内容。`;
      void sendText(prompt);
    };

    dirInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitSplice();
      else if (e.key === 'Escape') {
        spliceOpen = false;
        render();
      }
    });

    const btnRow = el('div', 'tb-row tb-row-end');
    const cancelBtn = el('button', 'tb-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      spliceOpen = false;
      render();
    });
    const sendBtn = el('button', 'tb-btn primary', canSendMessage ? '发送改写' : '复制修订指令');
    sendBtn.type = 'button';
    sendBtn.addEventListener('click', submitSplice);
    btnRow.append(cancelBtn, sendBtn);
    box.append(l1, anchorInp, l2, dirInp, btnRow);
    wrap.appendChild(box);
    window.setTimeout(() => anchorInp.focus(), 0);
  }

  // 2. Inline starNote row when starred
  if (turn.starred) {
    const noteRow = el('div', 'tb-note-row');
    if (editingNote) {
      const inp = el('input', 'tb-note-input');
      inp.type = 'text';
      inp.value = noteDraft;
      inp.placeholder = '输入标星批注（例如：这里人设很棒 / OOC 需修正）…';
      inp.addEventListener('input', () => {
        noteDraft = inp.value;
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          void toggleMeta({ starred: true, starNote: noteDraft.trim() });
        } else if (e.key === 'Escape') {
          editingNote = false;
          render();
        }
      });
      const saveBtn = el('button', 'tb-btn primary', '保存');
      saveBtn.type = 'button';
      saveBtn.disabled = busy;
      saveBtn.addEventListener('click', () => {
        void toggleMeta({ starred: true, starNote: noteDraft.trim() });
      });
      const cancelBtn = el('button', 'tb-btn', '取消');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        editingNote = false;
        render();
      });
      noteRow.append(inp, saveBtn, cancelBtn);
      window.setTimeout(() => inp.focus(), 0);
    } else {
      noteRow.appendChild(
        el(
          'span',
          'tb-note-text',
          turn.starNote ? `★ 批注：${turn.starNote}` : '★ 已标星（压缩时保留）',
        ),
      );
      const editBtn = el('button', 'tb-btn', turn.starNote ? '编辑批注' : '+ 批注');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => {
        noteDraft = turn.starNote || '';
        editingNote = true;
        render();
      });
      noteRow.appendChild(editBtn);
    }
    wrap.appendChild(noteRow);
  }

  // 2b. Optional inline Scene CG strip
  const cgEl = renderCgBlock();
  if (cgEl) wrap.appendChild(cgEl);

  // 3. Optional panels (supports Shadow DOM rich HTML status bars + Markdown)
  if (turn.panels && turn.panels.length > 0) {
    const panelsBox = el('div', 'tb-panels');
    for (const p of turn.panels) {
      const bodyEl = el('div', 'tb-panel-body');
      renderRichContentInto(bodyEl, p.content);
      if (p.collapsible === false) {
        const box = el('div', 'tb-panel');
        const h = el('div', 'tb-panel-head', p.title);
        h.style.cursor = 'default';
        box.append(h, bodyEl);
        panelsBox.appendChild(box);
      } else {
        const det = el('details', 'tb-panel');
        if (!p.defaultCollapsed) det.open = true;
        det.append(el('summary', 'tb-panel-head', p.title), bodyEl);
        panelsBox.appendChild(det);
      }
    }
    wrap.appendChild(panelsBox);
  }

  // 4. Optional director comment
  if (turn.comment) {
    const label = turn.commentLabel || payload.commentLabel || '💬 导演备注';
    if (payload.showCommentByDefault === false) {
      const det = el('details', 'tb-panel');
      const bodyEl = el('div', 'tb-panel-body');
      renderRichContentInto(bodyEl, turn.comment);
      det.append(el('summary', 'tb-panel-head', label), bodyEl);
      wrap.appendChild(det);
    } else {
      const box = el('div', 'tb-comment');
      const bodyEl = el('div', '');
      renderRichContentInto(bodyEl, turn.comment);
      box.append(el('div', 'tb-comment-label', label), bodyEl);
      wrap.appendChild(box);
    }
  }

  // 5. Direct-send Action Option buttons (+ 1-click Copy for Forked turn-bars)
  if (turn.options && turn.options.length > 0) {
    const list = el('div', 'tb-options');
    turn.options.forEach((opt, idx) => {
      const row = el('div', 'tb-opt-row');
      const btn = el('button', 'tb-opt');
      btn.type = 'button';
      btn.disabled = sendingOptIdx !== null;
      btn.title = canSendMessage
        ? '点击发送（刚 Fork 完时，建议复制后粘贴到新分支）'
        : '点击复制此选项';
      btn.append(
        el('span', '', opt),
        el('span', 'tb-opt-arrow', sendingOptIdx === idx ? '发送中…' : canSendMessage ? '→' : '复制'),
      );
      btn.addEventListener('click', () => {
        void sendText(opt, idx);
      });
      row.appendChild(btn);

      if (canSendMessage) {
        const copyBtn = el('button', 'tb-opt-copy', '复制');
        copyBtn.type = 'button';
        copyBtn.title = '复制此选项';
        copyBtn.addEventListener('click', () => {
          void copyFallback(opt, '已复制选项文本');
        });
        row.appendChild(copyBtn);
      }
      list.appendChild(row);
    });
    wrap.appendChild(list);
  }

  // 6. Collapsible inline control drawer (Web-friendly replacement for Sidecar controls)
  if (drawerOpen) {
    wrap.appendChild(renderControlDrawer());
  }

  if (toastText) {
    wrap.appendChild(el('div', toastErr ? 'tb-toast err' : 'tb-toast', toastText));
  }

  root.appendChild(wrap);
}

// Register handlers BEFORE connect()
app.ontoolresult = (result) => {
  const sc = (result as { structuredContent?: { turnBar?: TurnBarPayload } })?.structuredContent;
  if (sc?.turnBar) {
    payload = sc.turnBar;
    if (sc.turnBar.resolvedCss) {
      applyLayeredCustomCssToDocument(document, sc.turnBar.resolvedCss);
    }
    ensureCgMediaLoaded();
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  syncHostThemeContext(document, ctx);
};

app
  .connect()
  .then(() => {
    syncHostThemeContext(document, app.getHostContext());
    const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
    canSendMessage = Boolean(caps?.message);
    render();
  })
  .catch((err) => {
    setToast(`初始化失败：${err instanceof Error ? err.message : String(err)}`, true);
  });
