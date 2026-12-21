import React, { useEffect, useRef, useState } from 'react';
import {
  UI_CLIENT_VERSION,
  type BuiltinThemeId,
  type CallToolFn,
  type CopyTextFn,
  type CustomCssBundle,
  type ShowToastFn,
  type StudioState,
  type UpdateCheckInfo,
} from './ui-types';

type CssScope = 'global' | 'preset' | 'card';
type CssTarget = 'shared' | 'sidebar' | 'turnBar';

const THEME_CHOICES: Array<{
  id: BuiltinThemeId;
  label: string;
  desc: string;
  swatches: [string, string, string];
}> = [
  {
    id: 'auto',
    label: '跟随宿主',
    desc: '自动联动宿主任意主题色板与壁纸',
    swatches: ['#2b2622', '#f6f2ea', '#d9a86c'],
  },
  {
    id: 'dark-ink',
    label: '墨夜暗调',
    desc: '暖黑底 + 香槟金点缀',
    swatches: ['#171513', '#211e1b', '#d9a86c'],
  },
  {
    id: 'warm-paper',
    label: '暖纸书页',
    desc: '米白宣纸护眼长文阅读',
    swatches: ['#f4ede1', '#fbf7ef', '#9a6220'],
  },
  {
    id: 'clean-light',
    label: '极简浅白',
    desc: '清爽白底 + 蔚蓝强调色',
    swatches: ['#f5f7fa', '#ffffff', '#3466cc'],
  },
];

const DEFAULT_BUILTINS = [
  'https://*.r2.dev',
  'https://*.r2.cloudflarestorage.com',
  'https://files.catbox.moe',
  'https://cdn.jsdelivr.net',
  'https://raw.githubusercontent.com',
];

function emptyBundle(): { shared: string; sidebar: string; turnBar: string } {
  return { shared: '', sidebar: '', turnBar: '' };
}

function toEditableBundle(b?: CustomCssBundle): { shared: string; sidebar: string; turnBar: string } {
  return {
    shared: b?.shared || '',
    sidebar: b?.sidebar || '',
    turnBar: b?.turnBar || '',
  };
}

export interface AppearanceTabProps {
  state: StudioState;
  busy: boolean;
  callTool: CallToolFn;
  copyText: CopyTextFn;
  showToast: ShowToastFn;
  updateInfo: UpdateCheckInfo | null;
  checkingUpdate: boolean;
  applyingUpdate: boolean;
  onCheckUpdate: () => void;
  onApplyUpdate: () => void;
}

export const AppearanceTab: React.FC<AppearanceTabProps> = ({
  state,
  busy,
  callTool,
  copyText,
  showToast,
  updateInfo,
  checkingUpdate,
  applyingUpdate,
  onCheckUpdate,
  onApplyUpdate,
}) => {
  const [scope, setScope] = useState<CssScope>('global');
  const [target, setTarget] = useState<CssTarget>('shared');
  const [cssDraft, setCssDraft] = useState<{ shared: string; sidebar: string; turnBar: string }>(
    () => toEditableBundle(state.config.customCss),
  );
  const [loadingAssetCss, setLoadingAssetCss] = useState(false);

  // 10-second safe preview auto-revert guard
  const [revertState, setRevertState] = useState<{
    scope: CssScope;
    assetId?: string;
    previous: CustomCssBundle | undefined;
    secondsLeft: number;
  } | null>(null);
  const revertTimerRef = useRef<number | undefined>(undefined);

  // Allowed image domains draft (custom user domains only)
  const [domainsText, setDomainsText] = useState<string>(() =>
    (state.config.allowedImageDomains || []).join('\n'),
  );

  useEffect(() => {
    setDomainsText((state.config.allowedImageDomains || []).join('\n'));
  }, [state.config.allowedImageDomains]);

  // Load CSS draft when scope or active preset/card changes
  useEffect(() => {
    let cancelled = false;
    if (scope === 'global') {
      setCssDraft(toEditableBundle(state.config.customCss));
      return;
    }
    const targetId = scope === 'preset' ? state.activePreset?.id : state.activeCard?.id;
    if (!targetId) {
      setCssDraft(emptyBundle());
      return;
    }
    setLoadingAssetCss(true);
    callTool('rp_app_inspect_asset', { kind: scope, id: targetId })
      .then((res) => {
        if (cancelled) return;
        const sc = res?.structuredContent as { asset?: { customCss?: CustomCssBundle } } | undefined;
        setCssDraft(toEditableBundle(sc?.asset?.customCss));
      })
      .finally(() => {
        if (!cancelled) setLoadingAssetCss(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, state.config.customCss, state.activePreset?.id, state.activeCard?.id, callTool]);

  const persistCssForScope = async (
    targetScope: CssScope,
    bundle: CustomCssBundle | undefined,
    assetId?: string,
  ) => {
    if (targetScope === 'global') {
      return callTool('rp_app_update_campaign', {
        action: 'update_ui_config',
        customCss: bundle || {},
      });
    }
    const id = assetId || (targetScope === 'preset' ? state.activePreset?.id : state.activeCard?.id);
    if (!id) {
      showToast(targetScope === 'preset' ? '当前没有激活的预设' : '当前没有激活的角色卡', 'error');
      return null;
    }
    return callTool('rp_app_manage_asset', {
      kind: targetScope,
      op: 'save',
      id,
      data: { customCss: bundle || {} },
    });
  };

  // Countdown tick for 10s safe preview
  useEffect(() => {
    if (!revertState) return;
    revertTimerRef.current = window.setInterval(() => {
      setRevertState((prev) => {
        if (!prev) return null;
        if (prev.secondsLeft <= 1) {
          // Auto-revert!
          window.clearInterval(revertTimerRef.current);
          void persistCssForScope(prev.scope, prev.previous, prev.assetId).then(() => {
            showToast('10 秒内未确认，已自动回滚到之前的自定义 CSS 样式', 'info');
          });
          return null;
        }
        return { ...prev, secondsLeft: prev.secondsLeft - 1 };
      });
    }, 1000);
    return () => {
      if (revertTimerRef.current !== undefined) window.clearInterval(revertTimerRef.current);
    };
  }, [Boolean(revertState)]);

  const handleSaveWithPreview = async () => {
    // Capture previous CSS for safe rollback
    let previous: CustomCssBundle | undefined;
    const assetId = scope === 'preset' ? state.activePreset?.id : scope === 'card' ? state.activeCard?.id : undefined;
    if (scope === 'global') {
      previous = state.config.customCss;
    } else if (assetId) {
      const inspectRes = await callTool('rp_app_inspect_asset', { kind: scope, id: assetId });
      const sc = inspectRes?.structuredContent as { asset?: { customCss?: CustomCssBundle } } | undefined;
      previous = sc?.asset?.customCss;
    }

    const nextBundle: CustomCssBundle = {
      ...(cssDraft.shared.trim() ? { shared: cssDraft.shared } : {}),
      ...(cssDraft.sidebar.trim() ? { sidebar: cssDraft.sidebar } : {}),
      ...(cssDraft.turnBar.trim() ? { turnBar: cssDraft.turnBar } : {}),
    };
    const res = await persistCssForScope(scope, nextBundle, assetId);
    if (res && !res.isError) {
      const hasContent = Boolean(nextBundle.shared || nextBundle.sidebar || nextBundle.turnBar);
      if (hasContent) {
        setRevertState({ scope, assetId, previous, secondsLeft: 10 });
      } else {
        setRevertState(null);
        showToast('已清空该层自定义 CSS', 'ok');
      }
    }
  };

  const handleManualRevert = async () => {
    if (!revertState) return;
    const snap = revertState;
    setRevertState(null);
    await persistCssForScope(snap.scope, snap.previous, snap.assetId);
    setCssDraft(toEditableBundle(snap.previous));
    showToast('已回滚自定义 CSS', 'info');
  };

  const handleSaveDomains = async () => {
    const list = domainsText
      .split(/[\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await callTool('rp_app_update_campaign', {
      action: 'update_ui_config',
      allowedImageDomains: list,
    });
    if (res && !res.isError) {
      showToast('已保存外链图片域名白名单（重开侧边栏或刷新页面后对新加载图片生效）', 'ok');
    }
  };

  const currentTheme: BuiltinThemeId = state.config.themePreset || 'auto';
  const safeMode = Boolean(state.config.customCssSafeMode);
  const hostTheme = state.hostThemePlugin;

  const handleSyncHostThemes = async (followHost: boolean) => {
    const res = await callTool('rp_app_update_campaign', {
      action: 'sync_host_themes',
      op: 'install',
      followHost,
    });
    if (res && !res.isError) {
      showToast(
        followHost
          ? '已同步宿主主题包并切换为「跟随宿主」！可在 Settings > Appearance > Preset 选用 AgyTavern'
          : '已更新 Antigravity 宿主主题包（agy-tavern-themes）',
        'ok',
      );
    }
  };

  const handleRemoveHostThemes = async () => {
    const res = await callTool('rp_app_update_campaign', {
      action: 'sync_host_themes',
      op: 'uninstall',
    });
    if (res && !res.isError) {
      showToast('已移除全局配套主题包 agy-tavern-themes', 'info');
    }
  };

  const canEditScope =
    scope === 'global' ||
    (scope === 'preset' && Boolean(state.activePreset)) ||
    (scope === 'card' && Boolean(state.activeCard));

  return (
    <>
      {/* 1. Built-in Reading Themes */}
      <div className="panel-section">
        <h3>🎨 内置阅读主题</h3>
        <div className="theme-card-grid">
          {THEME_CHOICES.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={busy}
              className={`theme-choice-card ${currentTheme === t.id ? 'active' : ''}`}
              onClick={() =>
                callTool('rp_app_update_campaign', {
                  action: 'update_ui_config',
                  themePreset: t.id,
                })
              }
            >
              <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
                <strong style={{ fontSize: 12.5 }}>{t.label}</strong>
                <div className="theme-swatch-row">
                  {t.swatches.map((hex, idx) => (
                    <span key={idx} className="theme-swatch" style={{ background: hex }} />
                  ))}
                </div>
              </div>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t.desc}</span>
            </button>
          ))}
        </div>

        {!state.codexReader && (
          <div
            style={{
              marginTop: 10,
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--bg-soft)',
              border: '1px solid var(--border-main)',
              fontSize: 12,
            }}
          >
            <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
              <strong style={{ fontSize: 12.5 }}>🖥 Antigravity 宿主联动主题包</strong>
              {hostTheme?.installed ? (
                <span className={`tag ${hostTheme.upToDate ? 'gold' : ''}`}>
                  {hostTheme.upToDate
                    ? `已安装 v${hostTheme.installedVersion || hostTheme.bundleVersion}`
                    : `可更新 v${hostTheme.installedVersion || '?'} → v${hostTheme.bundleVersion}`}
                </span>
              ) : (
                <span className="tag">尚未安装到宿主</span>
              )}
            </div>
            <p style={{ margin: '4px 0 8px', color: 'var(--text-muted)', lineHeight: 1.55 }}>
              将墨夜酒馆（Dark）与暖纸书卷（Light）注册到 Antigravity 桌面端主题列表（含带低干扰书页暗纹壁纸的{' '}
              <code>AgyTavern</code> 与纯色版 <code>AgyTavern Pure</code>），让左侧主对话区与右侧阅读器完全同色沉浸阅读。
            </p>
            <div className="row" style={{ justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => handleSyncHostThemes(true)}
                >
                  {hostTheme?.installed
                    ? currentTheme === 'auto'
                      ? '↻ 重新同步宿主主题包'
                      : '✓ 同步并切换为「跟随宿主」'
                    : '✨ 一键安装宿主主题并设为「跟随宿主」'}
                </button>
                {hostTheme?.installed && currentTheme !== 'auto' && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => handleSyncHostThemes(false)}
                  >
                    仅更新主题文件
                  </button>
                )}
                {hostTheme?.installed && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={handleRemoveHostThemes}
                  >
                    移除宿主主题包
                  </button>
                )}
              </div>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                启用位置：Settings &gt; Appearance &gt; Preset
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 2. 3-Layer Custom CSS Studio */}
      <div className="panel-section">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>✨ 自定义 CSS 美化（侧边栏 + 楼层控制栏）</h3>
          <button
            type="button"
            className={`btn sm ${safeMode ? 'primary' : ''}`}
            disabled={busy}
            onClick={() =>
              callTool('rp_app_update_campaign', {
                action: 'update_ui_config',
                customCssSafeMode: !safeMode,
              })
            }
            title="紧急快捷键：Ctrl+Shift+Alt+0"
          >
            {safeMode ? '🛡 安全模式已开启（点此恢复）' : '🛡 安全模式'}
          </button>
        </div>

        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
          支持按 <strong>预设 &lt; 角色卡 &lt; 全局个人样式</strong> 三层叠加覆盖。误写坏样式时可按{' '}
          <code>Ctrl+Shift+Alt+0</code> 或点左下角安全盾牌一键恢复；保存时会自动开启 10 秒试运行防误锁。
        </p>

        <div className="row" style={{ gap: 14, marginBottom: 10, flexWrap: 'wrap' }}>
          <label className="check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={state.config.allowPresetCss !== false}
              onChange={(e) =>
                callTool('rp_app_update_campaign', {
                  action: 'update_ui_config',
                  allowPresetCss: e.target.checked,
                })
              }
            />
            允许预设附带 CSS
          </label>
          <label className="check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={state.config.allowCardCss !== false}
              onChange={(e) =>
                callTool('rp_app_update_campaign', {
                  action: 'update_ui_config',
                  allowCardCss: e.target.checked,
                })
              }
            />
            允许角色卡附带 CSS
          </label>
        </div>

        {revertState && (
          <div className="css-revert-banner" role="alert">
            <span>
              ⏱ 新样式已生效试运行中（<strong>{revertState.secondsLeft}s</strong> 后自动回滚）—— 画面显示正常吗？
            </span>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn sm primary"
                onClick={() => {
                  setRevertState(null);
                  showToast('已确认保留自定义 CSS', 'ok');
                }}
              >
                ✓ 正常，保留样式
              </button>
              <button type="button" className="btn sm danger" onClick={handleManualRevert}>
                ↩ 立即回滚
              </button>
            </div>
          </div>
        )}

        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
          <div className="mode-pill">
            <button
              type="button"
              className={scope === 'global' ? 'active' : ''}
              onClick={() => setScope('global')}
            >
              全局个人 CSS
            </button>
            <button
              type="button"
              className={scope === 'preset' ? 'active' : ''}
              onClick={() => setScope('preset')}
            >
              当前预设{state.activePreset ? ` (${state.activePreset.name.slice(0, 8)})` : ''}
            </button>
            <button
              type="button"
              className={scope === 'card' ? 'active' : ''}
              onClick={() => setScope('card')}
            >
              当前角色卡{state.activeCard ? ` (${state.activeCard.name.slice(0, 8)})` : ''}
            </button>
          </div>

          <div className="mode-pill">
            {(
              [
                ['shared', '通用变量'],
                ['sidebar', '侧边阅读器'],
                ['turnBar', '每轮底栏'],
              ] as Array<[CssTarget, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={target === k ? 'active' : ''}
                onClick={() => setTarget(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {!canEditScope ? (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '10px 0' }}>
            {scope === 'preset' ? '当前尚未激活预设，请先选择一个预设。' : '当前尚未激活角色卡，请先选择剧目。'}
          </div>
        ) : (
          <>
            <textarea
              className="css-code-input"
              rows={8}
              disabled={loadingAssetCss}
              value={cssDraft[target]}
              onChange={(e) => setCssDraft((prev) => ({ ...prev, [target]: e.target.value }))}
              placeholder={
                target === 'shared'
                  ? '/* 通用变量同时作用于侧边栏与每轮底栏，例如：*/\n:root {\n  --accent: #c98a5b;\n  --border-main: rgba(201, 138, 91, 0.28);\n}'
                  : target === 'sidebar'
                    ? '/* 仅作用于右侧阅读器，例如：*/\n.floor-card { border-radius: 16px; }\n.prose { font-family: var(--font-serif); }'
                    : '/* 仅作用于对话流每轮下方控制栏，例如：*/\n.tb-wrap { border-radius: 14px; }\n.tb-opt { border-style: dashed; }'
              }
            />
            <div className="row" style={{ marginTop: 8, justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <button
                type="button"
                className="btn sm"
                onClick={() =>
                  copyText(
                    '请帮我为 AgyTavern 写一套阅读器自定义 CSS（我想要的风格是：___）。可用变量：--bg-main / --bg-card / --bg-soft / --text-main / --text-muted / --accent / --dialogue-color / --border-main；侧边栏常用类名：.floor-card / .prose / .turn-panel / .option-btn；每轮底栏常用类名：.tb-wrap / .tb-tag / .tb-opt / .tb-comment。',
                    '已复制主题定制提示词，粘贴给任意 AI 即可帮你写 CSS！',
                  )
                }
              >
                ✨ 不会写 CSS？复制 AI 定制提示词
              </button>
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy || loadingAssetCss}
                  onClick={() => setCssDraft((prev) => ({ ...prev, [target]: '' }))}
                >
                  清空当前框
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy || loadingAssetCss}
                  onClick={handleSaveWithPreview}
                >
                  保存并试运行 (10s)
                </button>
              </div>
            </div>
          </>
        )}

        <details className="advanced-fields" style={{ marginTop: 10 }}>
          <summary>常用 CSS 变量与类名速查</summary>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.7, marginTop: 6 }}>
            <div>
              <strong>核心色彩变量</strong>（推荐优先改变量，侧边栏和底栏一起换肤）：
              <code>--bg-main</code>、<code>--bg-card</code>、<code>--bg-soft</code>、
              <code>--text-main</code>、<code>--text-muted</code>、<code>--accent</code>、
              <code>--dialogue-color</code>、<code>--border-main</code>
            </div>
            <div>
              <strong>侧边栏主要区域</strong>：<code>.floor-card</code>（楼层卡片）、
              <code>.prose</code>（正文段落）、<code>.rp-dialogue</code>（中文对话高亮）、
              <code>.turn-panel</code>（折叠面板）、<code>.comment-box</code>（导演备注）、
              <code>.option-btn</code>（快捷选项）
            </div>
            <div>
              <strong>对话流每轮底栏</strong>：<code>.tb-wrap</code>（外框）、
              <code>.tb-tag</code>（楼层/状态标签）、<code>.tb-panel</code>（状态栏面板）、
              <code>.tb-comment</code>（备注）、<code>.tb-opt</code>（选项按钮）
            </div>
          </div>
        </details>
      </div>

      {/* 3. External Image CDN CSP Allowlist */}
      <div className="panel-section">
        <h3>🖼 状态栏与卡面外链图床白名单</h3>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
          角色卡的 HTML 状态栏、立绘或 Markdown 里的外链图片需命中白名单才能在沙盒内加载（本地头像与内嵌图片无需配置）。
        </p>
        <div className="row" style={{ gap: 5, flexWrap: 'wrap', marginBottom: 8 }}>
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>已内置常见图床：</span>
          {DEFAULT_BUILTINS.map((d) => (
            <span key={d} className="tag">
              {d.replace(/^https:\/\//, '')}
            </span>
          ))}
        </div>
        <label className="form-field">
          <span>额外放行的图片域名（每行一个，支持 <code>*.example.com</code> 通配子域）</span>
          <textarea
            className="css-code-input"
            rows={3}
            value={domainsText}
            onChange={(e) => setDomainsText(e.target.value)}
            placeholder={'https://i.imgur.com\nhttps://*.your-img-cdn.com'}
          />
        </label>
        <div className="row" style={{ marginTop: 8, justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            仅放行静态资源（图片/字体），绝不开放脚本跨域请求。
          </span>
          <button type="button" className="btn sm primary" disabled={busy} onClick={handleSaveDomains}>
            保存图床白名单
          </button>
        </div>
      </div>

      {/* 4. Version & Non-Blocking Update Check */}
      <div className="panel-section">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>🔄 版本与更新</h3>
          <span className="tag gold">v{state.serverVersion || UI_CLIENT_VERSION}</span>
        </div>
        {state.codexReader ? (
          <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>
            当前运行在 Codex 本地阅读器模式；请在 AgyTavern 源码目录通过 Git 更新并重新运行{' '}
            <code>npm run build:server &amp;&amp; npm run build:ui</code>。
          </p>
        ) : (
        <>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <label className="check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={state.config.autoCheckUpdates !== false}
              onChange={(e) =>
                callTool('rp_app_update_campaign', {
                  action: 'update_ui_config',
                  autoCheckUpdates: e.target.checked,
                })
              }
            />
            打开侧边栏时后台检查新版本（超时 3.5 秒自动静默，不卡启动）
          </label>
          <button
            type="button"
            className="btn sm"
            disabled={checkingUpdate || applyingUpdate}
            onClick={onCheckUpdate}
          >
            {checkingUpdate ? '检查中…' : '立即检查更新'}
          </button>
        </div>

        {updateInfo && (
          <div
            style={{
              marginTop: 8,
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--bg-soft)',
              border: '1px solid var(--border-main)',
              fontSize: 12,
            }}
          >
            <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span>
                {updateInfo.hasUpdate ? (
                  <>
                    发现新版本 <strong>v{updateInfo.latestVersion}</strong>（当前 v
                    {updateInfo.currentVersion} · 安装方式：
                    {updateInfo.installMode === 'git' ? 'Git 源码' : '预编译包'}）
                  </>
                ) : updateInfo.status === 'offline' ? (
                  '当前无法连接 GitHub（不影响本地离线使用）'
                ) : (
                  `已是最新版本 v${updateInfo.currentVersion}`
                )}
              </span>
              {updateInfo.hasUpdate && (
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={applyingUpdate}
                    onClick={onApplyUpdate}
                  >
                    {applyingUpdate ? '正在更新…' : '一键安全更新（保留存档）'}
                  </button>
                  <a
                    className="btn sm"
                    href={updateInfo.releaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ textDecoration: 'none' }}
                  >
                    GitHub 发布页
                  </a>
                </div>
              )}
            </div>
            {updateInfo.hasUpdate && updateInfo.releaseNotes && (
              <pre
                className="inspector-pre"
                style={{ marginTop: 8, maxHeight: 150, fontSize: 11.5 }}
              >
                {updateInfo.releaseNotes}
              </pre>
            )}
          </div>
        )}
        </>
        )}
      </div>
    </>
  );
};
