import { App } from '@modelcontextprotocol/ext-apps';
import { applyLayeredCustomCssToDocument, renderRichContentInto, syncHostThemeContext } from './html-panel';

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
  panels?: StoryPanel[];
  starred?: boolean;
  starNote?: string;
  branchId?: string;
  conversationId?: string;
  amendsTurnId?: string;
  amendMode?: 'replace' | 'splice';
  revisionNumber?: number;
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
  estimatedArcTokens: number;
  warnTokenK: number;
  cacheHitRatePct: number | null;
  totalUserTurns: number;
  showCommentByDefault: boolean;
  showStatusBadge: boolean;
  commentLabel: string;
  resolvedCss?: ResolvedCustomCssPayload;
}

const root = document.getElementById('root')!;
const app = new App({ name: 'AgyTavern-TurnBar', version: '0.2.0' }, {});

let payload: TurnBarPayload | null = null;
let connected = false;
let canSendMessage = false;
let lastBeaconAt = 0;
let pendingInitialBeacon = false;
let resizeBeaconTimer: number | undefined;
let busy = false;
let sendingOptIdx: number | null = null;
let editingNote = false;
let noteDraft = '';
let rewritingOpen = false;
let rewriteDraft = '';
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
    }, 3000);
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
    const res = await app.callServerTool({
      name: 'rp_app_dispatch',
      arguments: {
        action: 'toggle_floor_meta',
        payload: {
          ...(payload.campaignId ? { campaignId: payload.campaignId } : {}),
          ...(payload.branchId || payload.turn.branchId
            ? { branchId: payload.branchId || payload.turn.branchId }
            : {}),
          floor: payload.turn.floor,
          turnId: payload.turn.id,
          ...patch,
        },
      },
    });
    if ((res as { isError?: boolean })?.isError) {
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

function render() {
  root.replaceChildren();
  if (!payload) {
    root.appendChild(el('div', 'tb-loading', '✦ 等待楼层数据…'));
    return;
  }

  const { turn } = payload;
  const wrap = el('div', 'tb-wrap');

  // 1. Header row: floor + status tags on left; ctx meter + compact + star on right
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
  meta.appendChild(el('span', 'tb-tag', `第 ${turn.arc} 段`));
  if (payload.branchLabel && payload.branchLabel.includes('分支')) {
    meta.appendChild(el('span', 'tb-tag gold', payload.branchLabel));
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
  const warnK = payload.warnTokenK || 110;
  const estK = est >= 100000 ? String(Math.round(est / 1000)) : (est / 1000).toFixed(1);
  const pct = Math.round((est / Math.max(1, warnK * 1000)) * 100);
  const ctxCls = pct >= 100 ? 'tb-tag danger' : pct >= 75 ? 'tb-tag warn' : 'tb-tag';
  const cachePart =
    payload.cacheHitRatePct !== null ? ` · 缓存 ${payload.cacheHitRatePct}%` : '';
  actions.appendChild(el('span', ctxCls, `${estK}k / ${warnK}k${cachePart}`));

  const rewriteBtn = el(
    'button',
    rewritingOpen ? 'tb-btn on' : 'tb-btn',
    '↻ 重写',
  );
  rewriteBtn.type = 'button';
  rewriteBtn.disabled = busy || sendingOptIdx !== null;
  rewriteBtn.title = '原地重写本楼正文（保留 v1/v2 历史）；完整回退/删楼请在对话气泡点 Fork / Revert';
  rewriteBtn.addEventListener('click', () => {
    rewritingOpen = !rewritingOpen;
    render();
  });
  actions.appendChild(rewriteBtn);

  const starBtn = el(
    'button',
    turn.starred ? 'tb-btn on' : 'tb-btn',
    turn.starred ? '★ 已标星' : '☆ 标星',
  );
  starBtn.type = 'button';
  starBtn.disabled = busy;
  starBtn.title = '标记此楼供压缩锚点与改卡助手重点审阅';
  starBtn.addEventListener('click', () => {
    void toggleMeta({ starred: !turn.starred });
  });
  actions.appendChild(starBtn);
  head.appendChild(actions);
  wrap.appendChild(head);

  if (rewritingOpen) {
    const rwRow = el('div', 'tb-note-row');
    const inp = el('input', 'tb-note-input');
    inp.type = 'text';
    inp.value = rewriteDraft;
    inp.placeholder = '重写要求（留空则直接换写法重写本楼，Enter 发送）…';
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
          turn.starNote ? `★ 批注：${turn.starNote}` : '★ 已标星（可加批注，压缩时会自动保留此锚点）',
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
        ? '点击直接发送到所属对话（若刚 Fork 完首轮，建议点右侧「复制」粘贴到新分支输入框）'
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
        copyBtn.title = '复制此选项到剪贴板（Fork 后首轮可直接粘贴到新分支发送）';
        copyBtn.addEventListener('click', () => {
          void copyFallback(opt, '已复制选项文本');
        });
        row.appendChild(copyBtn);
      }
      list.appendChild(row);
    });
    wrap.appendChild(list);
  }

  if (toastText) {
    wrap.appendChild(el('div', toastErr ? 'tb-toast err' : 'tb-toast', toastText));
  }

  root.appendChild(wrap);
}

function emitTurnBeacon(reason: 'mount' | 'visible' | 'reveal' | 'resize', force = false) {
  if (!connected || !payload?.turn?.id) {
    pendingInitialBeacon = true;
    return;
  }
  if (document.visibilityState !== 'visible') {
    pendingInitialBeacon = true;
    return;
  }
  const rect = root.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) {
    pendingInitialBeacon = true;
    return;
  }
  const now = Date.now();
  const minGapMs = force ? 220 : 1200;
  if (now - lastBeaconAt < minGapMs) return;
  pendingInitialBeacon = false;
  lastBeaconAt = now;
  const branchId = payload.branchId || payload.turn.branchId;
  void app
    .callServerTool({
      name: 'rp_app_dispatch',
      arguments: {
        action: 'focus_from_turn',
        payload: {
          turnId: payload.turn.id,
          floor: payload.turn.floor,
          arc: payload.turn.arc,
          ...(payload.campaignId ? { campaignId: payload.campaignId } : {}),
          ...(branchId ? { branchId } : {}),
          ...(payload.turn.conversationId ? { conversationId: payload.turn.conversationId } : {}),
          reason,
        },
      },
    })
    .then((res) => {
      const sc = (res as { structuredContent?: { resolvedCss?: ResolvedCustomCssPayload } })
        ?.structuredContent;
      if (sc?.resolvedCss) {
        applyLayeredCustomCssToDocument(document, sc.resolvedCss);
      }
    })
    .catch(() => {
      // ignore beacon errors silently
    });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    emitTurnBeacon('visible', pendingInitialBeacon);
  }
});

// Detect cached-conversation tab switches (CSS display:none -> visible: 0 -> >0) AND
// side-pane open/reopen horizontal resizes (e.g. clicking `+ -> AgyTavern` narrows the visible chat column!)
let lastLaidOutWidth = Math.round(root.getBoundingClientRect().width);
let wasLaidOut = lastLaidOutWidth > 0;
if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver((entries) => {
    const w = Math.round(entries[0]?.contentRect?.width ?? root.getBoundingClientRect().width);
    const isNowLaidOut = w > 0;
    if (isNowLaidOut && (!wasLaidOut || pendingInitialBeacon)) {
      lastLaidOutWidth = w;
      emitTurnBeacon('reveal', true);
    } else if (isNowLaidOut && wasLaidOut && lastLaidOutWidth > 0 && Math.abs(w - lastLaidOutWidth) >= 12) {
      lastLaidOutWidth = w;
      if (resizeBeaconTimer !== undefined) window.clearTimeout(resizeBeaconTimer);
      resizeBeaconTimer = window.setTimeout(() => {
        emitTurnBeacon('resize', true);
      }, 90);
    } else if (isNowLaidOut) {
      lastLaidOutWidth = w;
    }
    wasLaidOut = isNowLaidOut;
  });
  ro.observe(root);
}
if (typeof IntersectionObserver !== 'undefined') {
  let wasIntersecting = false;
  const io = new IntersectionObserver((entries) => {
    const nowInt = Boolean(entries[0]?.isIntersecting);
    if (nowInt && !wasIntersecting) {
      emitTurnBeacon('reveal');
    }
    wasIntersecting = nowInt;
  });
  io.observe(root);
}

// Register handlers BEFORE connect()
app.ontoolresult = (result) => {
  const sc = (result as { structuredContent?: { turnBar?: TurnBarPayload } })?.structuredContent;
  if (sc?.turnBar) {
    payload = sc.turnBar;
    if (sc.turnBar.resolvedCss) {
      applyLayeredCustomCssToDocument(document, sc.turnBar.resolvedCss);
    }
    render();
    emitTurnBeacon('mount');
  }
};

app.onhostcontextchanged = (ctx) => {
  syncHostThemeContext(document, ctx);
};

app
  .connect()
  .then(() => {
    connected = true;
    syncHostThemeContext(document, app.getHostContext());
    const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
    canSendMessage = Boolean(caps?.message);
    render();
    emitTurnBeacon('mount');
  })
  .catch((err) => {
    setToast(`初始化失败：${err instanceof Error ? err.message : String(err)}`, true);
  });
