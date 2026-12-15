import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import './styles.css';

type TabKey = 'reader' | 'archive' | 'setup' | 'logs';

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
  status?: {
    location?: string;
    timeOfDay?: string;
    mood?: string;
    outfit?: string;
    summary?: string;
  };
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
}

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
    arcNumber: number;
    mode: 'theater' | 'chat';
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
  } | null;
  cards: Array<{ id: string; name: string; embeddedLoreCount: number; greetingsCount: number }>;
  worldbooks: Array<{ id: string; name: string; entryCount: number }>;
  presets: Array<{ id: string; name: string; modules: PresetModule[] }>;
  arcNumbers: number[];
  currentArcTurns: TurnItem[];
  totalFloorCount: number;
  archivedTurnsPreview: TurnItem[];
  archive: string;
  archiveDraft: string;
  handoffTail: Array<{ floor: number; arc: number; userMessage: string; game: string }>;
  estimatedArcTokens: number;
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
  const readerEndRef = useRef<HTMLDivElement | null>(null);
  const [connected, setConnected] = useState(false);
  const [loadPhase, setLoadPhase] = useState<'connecting' | 'syncing' | 'ready' | 'error'>('connecting');
  const [canSendMessage, setCanSendMessage] = useState(false);
  const [state, setState] = useState<StudioState | null>(null);
  const [tab, setTab] = useState<TabKey>('reader');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [archiveEditor, setArchiveEditor] = useState('');
  const [userNameDraft, setUserNameDraft] = useState('User');
  const [userPersonaDraft, setUserPersonaDraft] = useState('');
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState('');
  const [keepTailDraft, setKeepTailDraft] = useState(15);
  const [warnKDraft, setWarnKDraft] = useState(110);
  const [unfoldedFloors, setUnfoldedFloors] = useState<Record<number, boolean>>({});
  const [logSearch, setLogSearch] = useState('');
  const syncSigRef = useRef('');
  const prevDraftLenRef = useRef(0);
  const hasStateRef = useRef(false);

  const applyIncomingState = useCallback((next: StudioState | undefined, isPoll = false) => {
    if (!next || typeof next !== 'object') return;
    hasStateRef.current = true;
    setLoadPhase('ready');
    const sig = JSON.stringify({
      camp: next.activeCampaign?.id,
      arc: next.activeCampaign?.arcNumber,
      mode: next.activeCampaign?.mode,
      greeting: next.activeCampaign?.greetingIndex,
      wbIds: next.activeCampaign?.activeWorldbookIds,
      floors: next.totalFloorCount,
      lastId: next.currentArcTurns?.[next.currentArcTurns.length - 1]?.id,
      draftLen: next.archiveDraft?.length || 0,
      archLen: next.archive?.length || 0,
      cards: next.cards?.length || 0,
      wbs: next.worldbooks?.length || 0,
      presets: next.presets?.length || 0,
    });
    if (isPoll && sig === syncSigRef.current) return;
    const prevDraftLen = prevDraftLenRef.current;
    prevDraftLenRef.current = next.archiveDraft?.length || 0;
    syncSigRef.current = sig;
    setState(next);
    if (!isPoll) {
      if (next.focusTab) setTab(next.focusTab);
      if (next.toast) setToast(next.toast);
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
  }, []);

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
        setToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [applyIncomingState],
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
              setToast(`读取状态失败：${err instanceof Error ? err.message : String(err)}`);
            }
          }, 120);
        }
      })
      .catch((err) => {
        setLoadPhase('error');
        setToast(`连接宿主失败：${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    };
  }, [applyIncomingState]);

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
    if (tab === 'reader' && state?.currentArcTurns?.length) {
      readerEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [tab, state?.currentArcTurns?.length]);

  const sendToChat = async (text: string) => {
    const app = appRef.current;
    if (!app || !canSendMessage) {
      setToast('当前全屏视图不支持直接发消息，请在对话右侧边栏中使用此按钮。');
      return;
    }
    try {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
    } catch (err) {
      setToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const camp = state?.activeCampaign || null;
  const estK = Math.round((state?.estimatedArcTokens || 0) / 1000);
  const warnK = camp?.warnTokenK || 110;
  const meterPct = Math.min(100, Math.round(((state?.estimatedArcTokens || 0) / Math.max(1, warnK * 1000)) * 100));
  const meterClass = meterPct >= 100 ? 'danger' : meterPct >= 75 ? 'warn' : '';
  const fontSize = state?.config?.fontSizePx || 15;
  const lineHeight = state?.config?.lineHeight || 1.8;

  const greetingText =
    state?.activeCard && camp
      ? camp.greetingIndex > 0 && state.activeCard.alternateGreetings[camp.greetingIndex - 1]
        ? state.activeCard.alternateGreetings[camp.greetingIndex - 1]
        : state.activeCard.firstMessage
      : '';

  return (
    <div className="app-shell">
      <div className="topbar">
        <div className="brand">
          <span className="brand-title">✦ AgyTavern</span>
          <span className="camp-badge">
            {camp
              ? `${camp.name} · ${camp.compactionCount > 0 ? `已压缩 ${camp.compactionCount} 次` : '第 1 段'}`
              : connected
                ? '未选择剧目'
                : '连接中…'}
          </span>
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
        <div className="toast-bar">
          <span>{toast}</span>
          <button className="icon-btn" onClick={() => setToast('')}>
            ×
          </button>
        </div>
      )}

      <div className="main-scroll">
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
          <div className="reader-column">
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
                      当前上下文：<strong>~{estK}k</strong> / {warnK}k tok（{state?.currentArcTurns.length || 0} 轮）
                    </span>
                    <div className="ctx-bar-track">
                      <div className={`ctx-bar-fill ${meterClass}`} style={{ width: `${meterPct}%` }} />
                    </div>
                  </div>
                  <div className="row">
                    <button
                      className="btn"
                      disabled={busy}
                      onClick={() =>
                        callTool('rp_app_update_campaign', {
                          action: 'update_ui_config',
                          fontSizePx: Math.max(12, fontSize - 1),
                        })
                      }
                    >
                      A-
                    </button>
                    <button
                      className="btn"
                      disabled={busy}
                      onClick={() =>
                        callTool('rp_app_update_campaign', {
                          action: 'update_ui_config',
                          fontSizePx: Math.min(22, fontSize + 1),
                        })
                      }
                    >
                      A+
                    </button>
                    {canSendMessage && (
                      <button
                        className={`btn ${meterPct >= 85 ? 'primary' : ''}`}
                        onClick={() => sendToChat('/rp-compact 请按 6 维活态导演档案模板压缩当前上下文，生成草案并提交至侧边栏。')}
                        title="上下文变长时，随时在当前热缓存会话中发起 RP 压缩（支持场景中途无痕断点）"
                      >
                        压缩
                      </button>
                    )}
                  </div>
                </div>

                {greetingText && (
                  <div className="floor-card opening">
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
                    <div className="prose" style={{ fontSize, lineHeight }}>
                      {greetingText}
                    </div>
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
                  <div className="floor-card opening">
                    <div className="floor-header">
                      <span className="tag">已自动衔接上次压缩保留的最近 {state.handoffTail.length} 轮原文（可在「归档日志」查看）</span>
                    </div>
                  </div>
                )}

                {state?.currentArcTurns.map((turn, idx) => {
                  const isLast = idx === (state.currentArcTurns.length - 1);
                  const isFolded = Boolean(turn.folded && !unfoldedFloors[turn.floor]);
                  return (
                    <div key={turn.id} className="floor-card">
                      <div className="floor-header">
                        <div className="floor-meta">
                          <span className="tag gold">#{turn.floor}</span>
                          <span className="tag">第 {turn.arc} 段</span>
                          {turn.mode === 'chat' && <span className="tag">OOC</span>}
                          {turn.status?.location && <span className="tag">📍 {turn.status.location}</span>}
                          {turn.status?.mood && <span className="tag">💭 {turn.status.mood}</span>}
                        </div>
                        <div className="floor-actions">
                          <button
                            className={`icon-btn ${turn.starred ? 'on' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              callTool('rp_app_toggle_floor_meta', {
                                floor: turn.floor,
                                starred: !turn.starred,
                              })
                            }
                            title="⭐ 标记此楼给改卡助手重点看"
                          >
                            {turn.starred ? '★ 已标星' : '☆ 标星'}
                          </button>
                          <button
                            className={`icon-btn ${turn.folded ? 'on' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              callTool('rp_app_toggle_floor_meta', {
                                floor: turn.floor,
                                folded: !turn.folded,
                              })
                            }
                            title="视觉折叠本楼（保留上下文缓存）"
                          >
                            {turn.folded ? '已折叠' : '折叠'}
                          </button>
                        </div>
                      </div>

                      {isFolded ? (
                        <button
                          className="option-btn"
                          style={{ width: '100%' }}
                          onClick={() =>
                            setUnfoldedFloors((prev) => ({ ...prev, [turn.floor]: true }))
                          }
                        >
                          ▸ 已视觉折叠第 #{turn.floor} 楼（{turn.status?.summary || turn.userMessage.slice(0, 48) || '点击展开'}）
                        </button>
                      ) : (
                        <>
                          {turn.userMessage && <div className="user-quote">{turn.userMessage}</div>}
                          <div className="prose" style={{ fontSize, lineHeight }}>
                            {turn.game}
                          </div>
                          {turn.comment && (
                            <div className="comment-box">
                              <div className="comment-label">🐾 导演 / 猫猫留言</div>
                              <div>{turn.comment}</div>
                            </div>
                          )}
                          {isLast && turn.options.length > 0 && (
                            <div className="options-list">
                              {turn.options.map((opt, oi) => (
                                <button
                                  key={oi}
                                  className="option-btn"
                                  onClick={() => sendToChat(opt)}
                                  title={canSendMessage ? '点击直接发送此选项到对话' : '复制/参考此选项'}
                                >
                                  {opt}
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
                    })
                  }
                >
                  2. 确认压缩并归档（准备新对话续接）
                </button>
              </div>
            </div>
          </div>
        )}

        {state && tab === 'setup' && (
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
                  <div>
                    <strong>角色卡：</strong>
                    {state?.activeCard?.name || camp.cardId}{' '}
                    {state?.activeCard && (
                      <span className="tag">
                        共 {1 + state.activeCard.alternateGreetings.length} 个开场白
                      </span>
                    )}
                  </div>
                  <div>
                    <strong>当前预设：</strong>
                    {state?.activePreset?.name || '默认'}{' '}
                    {state?.activePreset && (
                      <span className="tag">
                        已启用 {state.activePreset.modules.filter((m) => m.enabled).length}/
                        {state.activePreset.modules.length} 模块
                      </span>
                    )}
                  </div>
                  <div style={{ marginTop: 4 }}>
                    <strong>已挂载世界书（{camp.activeWorldbookIds.length} 本）：</strong>
                    {state?.worldbooks && state.worldbooks.length > 0 ? (
                      <div className="module-grid" style={{ marginTop: 6 }}>
                        {state.worldbooks.map((w) => {
                          const attached = camp.activeWorldbookIds.includes(w.id);
                          return (
                            <label key={w.id} className="module-item">
                              <span>
                                <strong>{w.name}</strong>
                                <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>
                                  {w.entryCount} 条词条 · {attached ? '已挂载到本剧目' : '未挂载'}
                                </span>
                              </span>
                              <input
                                type="checkbox"
                                checked={attached}
                                disabled={busy}
                                onChange={(e) => {
                                  const nextIds = e.target.checked
                                    ? Array.from(new Set([...camp.activeWorldbookIds, w.id]))
                                    : camp.activeWorldbookIds.filter((id) => id !== w.id);
                                  callTool('rp_app_update_campaign', {
                                    action: 'update',
                                    activeWorldbookIds: nextIds,
                                  });
                                }}
                              />
                            </label>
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
              <h3>剧目与玩家设定</h3>
              <div className="row" style={{ marginBottom: 10 }}>
                <select
                  value={camp?.id || ''}
                  onChange={(e) =>
                    callTool('rp_app_update_campaign', { action: 'switch', campaignId: e.target.value })
                  }
                >
                  <option value="">-- 选择剧目 --</option>
                  {state?.campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}（第 {c.arcNumber} 段）
                    </option>
                  ))}
                </select>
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
                  保存剧目设置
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
                <h3>当前预设模块：{state.activePreset.name}</h3>
                <div className="module-grid">
                  {state.activePreset.modules.map((m) => (
                    <label key={m.id} className="module-item">
                      <span>
                        <strong>{m.name}</strong>
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>
                          {m.category} · {m.placement === 'tail' ? '尾注' : '常驻'}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        checked={m.enabled}
                        disabled={busy}
                        onChange={(e) =>
                          callTool('rp_app_update_campaign', {
                            action: 'toggle_module',
                            presetId: state.activePreset?.id,
                            moduleId: m.id,
                            moduleEnabled: e.target.checked,
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              </div>
            )}

            <div className="panel-section">
              <h3>从 SillyTavern 一键只读导入（{state?.stCatalog?.stRoot || '未挂载'}）</h3>
              {state?.stCatalog?.stRoot ? (
                <>
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                    预设（OpenAI Settings）：自动清理 SPreset/catgodml 宏，保留全部写作/人设模块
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
                          <button
                            className="btn"
                            disabled={busy}
                            onClick={() =>
                              callTool('rp_app_import_st', { kind: 'worldbook', relPath: w.relPath })
                            }
                          >
                            {isMounted ? '重新导入' : '导入挂载'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  未检测到只读 SillyTavern 目录（容器内默认挂载 `/mnt/st-data`）。
                </p>
              )}
            </div>
          </div>
        )}

        {state && tab === 'logs' && (
          <div className="reader-column">
            <div className="panel-section">
              <h3>历史压缩归档日志（共 {state?.totalFloorCount || 0} 楼，支持模型原生 `rp_recall_floors` 闪回）</h3>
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
                    `${t.userMessage}\n${t.game}\n${t.comment}`
                      .toLowerCase()
                      .includes(logSearch.trim().toLowerCase()),
                )
                .map((t) => (
                  <div key={t.id} className="floor-card" style={{ marginBottom: 10 }}>
                    <div className="floor-header">
                      <span className="tag gold">
                        第 {t.arc} 段 · #{t.floor} {t.starred ? '★' : ''}
                      </span>
                      <span>{t.timestamp.slice(0, 16)}</span>
                    </div>
                    {t.userMessage && <div className="user-quote">{t.userMessage}</div>}
                    <div className="prose" style={{ fontSize: 13, lineHeight: 1.65 }}>
                      {t.game}
                    </div>
                  </div>
                ))}
              {(!state?.archivedTurnsPreview || state.archivedTurnsPreview.length === 0) && (
                <div className="empty-state">尚未执行过压缩归档，暂无已归档的历史楼层。</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<AgyTavernApp />);
