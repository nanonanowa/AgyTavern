import React, { useEffect, useState } from 'react';
import type {
  CampaignCgInfo,
  CgGalleryItem,
  CgGlobalStatus,
  CgProviderKind,
  TurnCgAsset,
  TurnCgCue,
} from './ui-types';

export interface CgComposerDraft {
  floor: number;
  prompt: string;
  sourceSnippet?: string;
  caption?: string;
  aspectRatio?: string;
  provider?: CgProviderKind;
  useCardAvatarRef?: boolean;
  usePinnedRef?: boolean;
}

export interface CgLightboxTarget {
  floor: number;
  asset: TurnCgAsset;
}

export function canUseDirectHttpMedia(hostMode: 'agy-sidecar' | 'mcp-app'): boolean {
  if (hostMode === 'agy-sidecar') return true;
  if (typeof window !== 'undefined') {
    const proto = window.location?.protocol || '';
    const pathname = window.location?.pathname || '';
    if ((proto === 'http:' || proto === 'https:') && pathname === '/reader') {
      return true;
    }
  }
  return false;
}

export function buildHttpCgMediaUrl(campaignId: string, file: string): string {
  const q = new URLSearchParams({ campaignId, file });
  return `/api/media?${q.toString()}`;
}

export const CgImage: React.FC<{
  campaignId: string;
  file: string;
  alt: string;
  className?: string;
  useDirectHttp: boolean;
  cachedDataUrl?: string;
  onRequestLazyMedia: (campaignId: string, file: string) => void;
}> = ({
  campaignId,
  file,
  alt,
  className,
  useDirectHttp,
  cachedDataUrl,
  onRequestLazyMedia,
}) => {
  useEffect(() => {
    if (!useDirectHttp && campaignId && file && !cachedDataUrl) {
      onRequestLazyMedia(campaignId, file);
    }
  }, [useDirectHttp, campaignId, file, cachedDataUrl, onRequestLazyMedia]);

  if (!file) return null;
  const src = useDirectHttp ? buildHttpCgMediaUrl(campaignId, file) : cachedDataUrl || '';
  if (!src) {
    return (
      <div className="cg-placeholder-shimmer" style={{ minHeight: 160 }}>
        <span>正在加载 CG…</span>
      </div>
    );
  }
  return <img className={className} src={src} alt={alt} loading="lazy" />;
};

export const FloorCgStrip: React.FC<{
  campaignId: string;
  floor: number;
  assets: TurnCgAsset[];
  cgCue?: TurnCgCue;
  campaignCg?: CampaignCgInfo | null;
  useDirectHttp: boolean;
  cgMediaCache: Record<string, string>;
  onRequestLazyMedia: (campaignId: string, file: string) => void;
  dismissedCue: boolean;
  onDismissCue: () => void;
  canSwitchConversation: boolean;
  onOpenArtStudio: () => void;
  onOpenComposer: (draft: CgComposerDraft) => void;
  onQuickGenerateFromCue: (cue: TurnCgCue) => void;
  onOpenLightbox: (target: CgLightboxTarget) => void;
  onPinRef: (asset: TurnCgAsset) => void;
  onDeleteCg: (assetId: string) => void;
  busy: boolean;
}> = ({
  campaignId,
  floor,
  assets,
  cgCue,
  campaignCg,
  useDirectHttp,
  cgMediaCache,
  onRequestLazyMedia,
  dismissedCue,
  onDismissCue,
  canSwitchConversation,
  onOpenArtStudio,
  onOpenComposer,
  onQuickGenerateFromCue,
  onOpenLightbox,
  onPinRef,
  onDeleteCg,
  busy,
}) => {
  const readyAssets = assets.filter((a) => a.status === 'ready' && a.file);
  const pendingAssets = assets.filter((a) => a.status === 'pending' || a.status === 'queued');
  const failedAssets = assets.filter((a) => a.status === 'failed');
  const pinnedFile = campaignCg?.pinnedRefAsset?.file || '';

  const showSuggestBanner =
    Boolean(cgCue?.brief) &&
    campaignCg?.effectiveMode === 'suggest' &&
    readyAssets.length === 0 &&
    pendingAssets.length === 0 &&
    !dismissedCue;

  if (
    readyAssets.length === 0 &&
    pendingAssets.length === 0 &&
    failedAssets.length === 0 &&
    !showSuggestBanner
  ) {
    return null;
  }

  return (
    <div className="cg-floor-strip" data-search-section="CG">
      {showSuggestBanner && cgCue && (
        <div className="cg-suggest-banner">
          <div className="cg-suggest-text">
            <span className="cg-suggest-badge">✨ 推荐 CG</span>
            <span>{cgCue.caption || cgCue.brief.slice(0, 72)}</span>
          </div>
          <div className="row" style={{ gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy}
              onClick={() => onQuickGenerateFromCue(cgCue)}
            >
              🎨 生成
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() =>
                onOpenComposer({
                  floor,
                  prompt: cgCue.brief,
                  caption: cgCue.caption || '',
                  aspectRatio: cgCue.aspectRatio || '16:9',
                })
              }
            >
              编辑
            </button>
            <button type="button" className="icon-btn" onClick={onDismissCue} title="本次忽略">
              ×
            </button>
          </div>
        </div>
      )}

      {pendingAssets.map((a) => (
        <div key={a.id} className="cg-pending-card">
          <div className="cg-pending-dot" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 12.5 }}>
              {a.provider === 'host-native'
                ? '🎨 独立美术室正在绘制本楼 CG…'
                : `🎨 外部引擎（${a.provider}）正在后台生成 CG…`}
            </div>
            {(a.caption || a.prompt) && (
              <div className="cg-pending-sub">{(a.caption || a.prompt || '').slice(0, 90)}</div>
            )}
          </div>
          {a.provider === 'host-native' && canSwitchConversation && campaignCg?.artConversationId && (
            <button type="button" className="btn sm" onClick={onOpenArtStudio}>
              ↗ 查看美术室
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="取消/移除此记录"
            onClick={() => onDeleteCg(a.id)}
          >
            ×
          </button>
        </div>
      ))}

      {failedAssets.map((a) => (
        <div key={a.id} className="cg-failed-card">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 12 }}>⚠️ CG 生成未完成</div>
            <div className="cg-pending-sub">{a.error || '请重试或切换外部绘图接口'}</div>
          </div>
          <div className="row" style={{ gap: 5 }}>
            <button
              type="button"
              className="btn sm primary"
              onClick={() =>
                onOpenComposer({
                  floor,
                  prompt: a.prompt || a.sourceSnippet || '',
                  sourceSnippet: a.sourceSnippet,
                  caption: a.caption || '',
                  aspectRatio: a.aspectRatio || '16:9',
                })
              }
            >
              ↻ 重试 / 切引擎
            </button>
            <button type="button" className="icon-btn" onClick={() => onDeleteCg(a.id)}>
              ×
            </button>
          </div>
        </div>
      ))}

      {readyAssets.length > 0 && (
        <div className={`cg-card-grid ${readyAssets.length === 1 ? 'single' : 'multi'}`}>
          {readyAssets.map((asset) => {
            const isPinned = Boolean(pinnedFile && pinnedFile === asset.file);
            return (
              <figure key={asset.id} className="cg-figure">
                <div
                  className="cg-img-wrap"
                  onClick={() => onOpenLightbox({ floor, asset })}
                  title="点击全屏灯箱查看"
                >
                  <CgImage
                    campaignId={campaignId}
                    file={asset.file}
                    alt={asset.caption || `第 #${floor} 楼 CG`}
                    className="cg-img"
                    useDirectHttp={useDirectHttp}
                    cachedDataUrl={cgMediaCache[`${campaignId}:${asset.file}`]}
                    onRequestLazyMedia={onRequestLazyMedia}
                  />
                  {isPinned && <span className="cg-pin-badge">📌 参考图</span>}
                </div>
                <figcaption className="cg-figcaption">
                  <span className="cg-caption-text">
                    {asset.caption || `第 #${floor} 楼场景 CG`}
                  </span>
                  <div className="cg-card-actions">
                    <button
                      type="button"
                      className={`icon-btn ${isPinned ? 'on' : ''}`}
                      title={isPinned ? '当前为本局参考图（可在画廊取消）' : '设为本局视觉参考图'}
                      disabled={busy}
                      onClick={() => onPinRef(asset)}
                    >
                      📌
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="改词重画 / 换引擎"
                      disabled={busy}
                      onClick={() =>
                        onOpenComposer({
                          floor,
                          prompt: asset.prompt || asset.sourceSnippet || '',
                          sourceSnippet: asset.sourceSnippet,
                          caption: asset.caption || '',
                          aspectRatio: asset.aspectRatio || '16:9',
                        })
                      }
                    >
                      ↻
                    </button>
                    {canSwitchConversation && (
                      <button
                        type="button"
                        className="icon-btn"
                        title="进入本局美术室讨论人设/精修"
                        disabled={busy}
                        onClick={onOpenArtStudio}
                      >
                        🎨
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn"
                      title="删除这张 CG"
                      disabled={busy}
                      onClick={() => onDeleteCg(asset.id)}
                    >
                      🗑
                    </button>
                  </div>
                </figcaption>
              </figure>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const CgComposerModal: React.FC<{
  draft: CgComposerDraft;
  campaignCg?: CampaignCgInfo | null;
  cgStatus?: CgGlobalStatus;
  isAgySidecar: boolean;
  canSwitchConversation: boolean;
  busy: boolean;
  onClose: () => void;
  onSubmit: (opts: {
    floor: number;
    prompt: string;
    sourceSnippet?: string;
    caption: string;
    aspectRatio: string;
    provider: CgProviderKind;
    useCardAvatarRef: boolean;
    usePinnedRef: boolean;
    openArtStudio: boolean;
  }) => void;
}> = ({
  draft,
  campaignCg,
  cgStatus,
  isAgySidecar,
  canSwitchConversation,
  busy,
  onClose,
  onSubmit,
}) => {
  const defaultProvider: CgProviderKind =
    draft.provider || campaignCg?.effectiveProvider || cgStatus?.defaultProvider || 'host-native';
  const [prompt, setPrompt] = useState(draft.prompt || '');
  const [caption, setCaption] = useState(draft.caption || '');
  const [aspectRatio, setAspectRatio] = useState(draft.aspectRatio || '16:9');
  const [provider, setProvider] = useState<CgProviderKind>(defaultProvider);
  const [useCardAvatarRef, setUseCardAvatarRef] = useState(
    draft.useCardAvatarRef ?? Boolean(campaignCg?.useCardAvatarRef),
  );
  const [usePinnedRef, setUsePinnedRef] = useState(
    draft.usePinnedRef ?? Boolean(campaignCg?.pinnedRefAsset?.file),
  );

  const isHostNative = provider === 'host-native';
  const hasOpenAiKey = Boolean(cgStatus?.hasOpenAiKey);
  const hasGeminiKey = Boolean(cgStatus?.hasGeminiKey);
  const externalKeyMissing =
    (provider === 'openai-compat' && !hasOpenAiKey) ||
    (provider === 'gemini-api' && !hasGeminiKey);

  const canSubmit = Boolean(
    !busy &&
      !externalKeyMissing &&
      (prompt.trim() || draft.sourceSnippet?.trim() || isHostNative),
  );

  const doSubmit = (openArtStudio: boolean) => {
    if (!canSubmit) return;
    onSubmit({
      floor: draft.floor,
      prompt: prompt.trim(),
      sourceSnippet: draft.sourceSnippet?.trim() || undefined,
      caption: caption.trim(),
      aspectRatio,
      provider,
      useCardAvatarRef,
      usePinnedRef,
      openArtStudio,
    });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card cg-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>🎨 为第 #{draft.floor} 楼生成场景 CG</div>
            <div className="hint-text" style={{ marginTop: 2 }}>
              Prompt 完全由你或美术室自由发挥，不会污染主剧情对话
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {draft.sourceSnippet && (
            <div className="cg-snippet-quote">
              <div className="cg-snippet-label">已划选剧情片段（仅画此瞬间）</div>
              <div className="cg-snippet-body">{draft.sourceSnippet}</div>
            </div>
          )}

          <label className="form-field">
            <span>
              {isHostNative
                ? '画面构想 / 补充要求（可自由填写，留空则由美术室结合本楼与历史人设自由构图）'
                : '自由生图 Prompt（将直接发往外部绘图接口，不经过主对话）'}
            </span>
            <textarea
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={
                isHostNative
                  ? '例如：雨夜落地窗前的半身特写，冷暖对比光影，氛围克制而温柔…（留空也可直接让美术室发挥）'
                  : '输入完整的英文或中文生图描述（可自由修改细节、画风、镜头与服饰）…'
              }
              autoFocus
            />
          </label>

          <div className="cg-form-row">
            <label className="form-field" style={{ flex: 1 }}>
              <span>图题（可选）</span>
              <input
                type="text"
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
                placeholder="例如：雨夜窗边"
              />
            </label>
            <div className="form-field">
              <span>画幅</span>
              <div className="row" style={{ gap: 4 }}>
                {(['16:9', '4:3', '3:4', '1:1'] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    className={`btn sm ${aspectRatio === r ? 'primary' : ''}`}
                    onClick={() => setAspectRatio(r)}
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <label className="form-field">
            <span>绘图引擎</span>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as CgProviderKind)}
            >
              <option value="host-native">
                {isAgySidecar
                  ? '宿主原生 · 独立美术室（Nano Banana，免 API Key）'
                  : '宿主原生 · 独立美术室（Codex GPT Image 2 / Nano Banana）'}
              </option>
              <option value="openai-compat">
                外部接口 · OpenAI Images 兼容{hasOpenAiKey ? '（已配置 Key）' : '（未配 Key）'}
              </option>
              <option value="gemini-api">
                外部接口 · Gemini Nano Banana API{hasGeminiKey ? '（已配置 Key）' : '（未配 Key）'}
              </option>
            </select>
          </label>

          {externalKeyMissing && (
            <div className="fork-safe-tip">
              当前所选外部接口尚未配置 API Key，请先到「设定 & 导入 → 场景 CG 与美术室」填写，或切回「宿主原生 · 独立美术室」。
            </div>
          )}

          {(campaignCg?.hasCardAvatar || campaignCg?.pinnedRefAsset) && (
            <div className="cg-ref-checks">
              {campaignCg?.pinnedRefAsset && (
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={usePinnedRef}
                    onChange={(e) => setUsePinnedRef(e.target.checked)}
                  />
                  <span>
                    参考本局已钉选 CG（
                    {campaignCg.pinnedRefAsset.caption ||
                      (campaignCg.pinnedRefAsset.floor
                        ? `#${campaignCg.pinnedRefAsset.floor} 楼`
                        : campaignCg.pinnedRefAsset.file)}
                    ）
                  </span>
                </label>
              )}
              {campaignCg?.hasCardAvatar && (
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={useCardAvatarRef}
                    onChange={(e) => setUseCardAvatarRef(e.target.checked)}
                  />
                  <span>参考角色卡立绘 avatar.png（默认关闭；若本局按卡面玩可勾选）</span>
                </label>
              )}
            </div>
          )}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn sm" onClick={onClose}>
            取消
          </button>
          {isHostNative && isAgySidecar ? (
            <>
              {canSwitchConversation && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={!canSubmit}
                  onClick={() => doSubmit(true)}
                  title="把任务发给本局独立美术室并立即跳过去，可在副对话里反复讨论人设和精修"
                >
                  💬 跳转美术室聊着画
                </button>
              )}
              <button
                type="button"
                className="btn sm primary"
                disabled={!canSubmit}
                onClick={() => doSubmit(false)}
                title="后台派给本局独立美术室绘制，主剧情对话完全不受干扰，完成后自动淡入"
              >
                🎨 后台派给美术室
              </button>
            </>
          ) : isHostNative ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={!canSubmit}
              onClick={() => doSubmit(false)}
            >
              📋 复制任务给独立美术室
            </button>
          ) : (
            <button
              type="button"
              className="btn sm primary"
              disabled={!canSubmit}
              onClick={() => doSubmit(false)}
            >
              🎨 立即后台生成
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export const CgLightboxModal: React.FC<{
  campaignId: string;
  target: CgLightboxTarget;
  pinnedFile?: string;
  useDirectHttp: boolean;
  cgMediaCache: Record<string, string>;
  onRequestLazyMedia: (campaignId: string, file: string) => void;
  canSwitchConversation: boolean;
  onClose: () => void;
  onPinToggle: () => void;
  onRedraw: () => void;
  onOpenArtStudio: () => void;
  onDelete: () => void;
  onCopyPrompt: (prompt: string) => void;
}> = ({
  campaignId,
  target,
  pinnedFile,
  useDirectHttp,
  cgMediaCache,
  onRequestLazyMedia,
  canSwitchConversation,
  onClose,
  onPinToggle,
  onRedraw,
  onOpenArtStudio,
  onDelete,
  onCopyPrompt,
}) => {
  const { floor, asset } = target;
  const isPinned = Boolean(pinnedFile && pinnedFile === asset.file);
  const [showPrompt, setShowPrompt] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop cg-lightbox-backdrop" onClick={onClose}>
      <div className="cg-lightbox-card" onClick={(e) => e.stopPropagation()}>
        <div className="cg-lightbox-head">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 14 }}>
              {asset.caption || `第 #${floor} 楼场景 CG`}
            </div>
            <div className="hint-text">
              #{floor} 楼 · {asset.provider} · {asset.aspectRatio || '16:9'}
            </div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className={`btn sm ${isPinned ? 'primary' : ''}`}
              onClick={onPinToggle}
            >
              {isPinned ? '📌 已设为本局参考' : '📌 设为本局参考'}
            </button>
            <button type="button" className="btn sm" onClick={onRedraw}>
              ↻ 改词重画
            </button>
            {canSwitchConversation && (
              <button type="button" className="btn sm" onClick={onOpenArtStudio}>
                🎨 去美术室精修
              </button>
            )}
            <button type="button" className="btn sm danger" onClick={onDelete}>
              删除
            </button>
            <button type="button" className="icon-btn" onClick={onClose}>
              ×
            </button>
          </div>
        </div>

        <div className="cg-lightbox-body">
          <CgImage
            campaignId={campaignId}
            file={asset.file}
            alt={asset.caption || `第 #${floor} 楼 CG`}
            className="cg-lightbox-img"
            useDirectHttp={useDirectHttp}
            cachedDataUrl={cgMediaCache[`${campaignId}:${asset.file}`]}
            onRequestLazyMedia={onRequestLazyMedia}
          />
        </div>

        {asset.prompt && (
          <div className="cg-lightbox-foot">
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowPrompt((v) => !v)}
            >
              {showPrompt ? '收起 Prompt' : '查看 Prompt'}
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => onCopyPrompt(asset.prompt || '')}
            >
              📋 复制 Prompt
            </button>
            {showPrompt && <pre className="cg-prompt-pre">{asset.prompt}</pre>}
          </div>
        )}
      </div>
    </div>
  );
};

export const CgGalleryModal: React.FC<{
  campaignId: string;
  campaignName: string;
  gallery: CgGalleryItem[];
  campaignCg?: CampaignCgInfo | null;
  useDirectHttp: boolean;
  cgMediaCache: Record<string, string>;
  onRequestLazyMedia: (campaignId: string, file: string) => void;
  canSwitchConversation: boolean;
  isAgySidecar: boolean;
  busy: boolean;
  onClose: () => void;
  onJumpFloor: (floor: number) => void;
  onOpenLightbox: (target: CgLightboxTarget) => void;
  onOpenArtStudio: () => void;
  onSaveVisualNotes: (notes: string) => void;
  onUnpinRef: () => void;
}> = ({
  campaignId,
  campaignName,
  gallery,
  campaignCg,
  useDirectHttp,
  cgMediaCache,
  onRequestLazyMedia,
  canSwitchConversation,
  isAgySidecar,
  busy,
  onClose,
  onJumpFloor,
  onOpenLightbox,
  onOpenArtStudio,
  onSaveVisualNotes,
  onUnpinRef,
}) => {
  const [notesDraft, setNotesDraft] = useState(campaignCg?.visualNotes || '');
  const [notesExpanded, setNotesExpanded] = useState(false);

  useEffect(() => {
    setNotesDraft(campaignCg?.visualNotes || '');
  }, [campaignCg?.visualNotes]);

  const readyItems = gallery.filter((g) => g.status === 'ready' && g.file);
  const pendingCount = gallery.filter((g) => g.status === 'pending' || g.status === 'queued').length;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card cg-gallery-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>
              🖼 《{campaignName}》CG 画廊与美术室
            </div>
            <div className="hint-text" style={{ marginTop: 2 }}>
              已解锁 {readyItems.length} 张场景 CG
              {pendingCount > 0 ? ` · ${pendingCount} 张绘制中…` : ''}
            </div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy}
              onClick={onOpenArtStudio}
            >
              {isAgySidecar && canSwitchConversation
                ? campaignCg?.artConversationId
                  ? '↗ 进入本局美术室'
                  : '🎨 创建并进入美术室'
                : '📋 复制美术室开场指令'}
            </button>
            <button type="button" className="icon-btn" onClick={onClose}>
              ×
            </button>
          </div>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {campaignCg?.pinnedRefAsset && (
            <div className="cg-pinned-bar">
              <span>
                📌 当前本局参考图：
                <strong>
                  {campaignCg.pinnedRefAsset.caption ||
                    (campaignCg.pinnedRefAsset.floor
                      ? `#${campaignCg.pinnedRefAsset.floor} 楼 CG`
                      : campaignCg.pinnedRefAsset.file)}
                </strong>
              </span>
              <button type="button" className="btn sm" disabled={busy} onClick={onUnpinRef}>
                取消钉选
              </button>
            </div>
          )}

          <div className="cg-visual-notes-box">
            <div
              className="row"
              style={{ justifyContent: 'space-between', cursor: 'pointer' }}
              onClick={() => setNotesExpanded((v) => !v)}
            >
              <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                📝 本局视觉备忘（visual-notes.md）
                {campaignCg?.visualNotes ? ' · 已记录' : ' · 暂无'}
              </span>
              <span className="hint-text">{notesExpanded ? '收起 ▲' : '展开编辑 ▼'}</span>
            </div>
            {notesExpanded && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <textarea
                  rows={4}
                  value={notesDraft}
                  onChange={(e) => setNotesDraft(e.target.value)}
                  placeholder="记录本局当场定下的人物外貌、服装习惯或画风共识（在美术室里讨论时画师也会自动帮你维护此文件）…"
                />
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy}
                    onClick={() => onSaveVisualNotes(notesDraft)}
                  >
                    保存视觉备忘
                  </button>
                </div>
              </div>
            )}
          </div>

          {readyItems.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>
              <div style={{ fontSize: 22, marginBottom: 6 }}>🎨</div>
              <div>本分支还没有解锁场景 CG</div>
              <div className="hint-text" style={{ marginTop: 4 }}>
                在阅读正文时<strong>直接划选任意一小段文字</strong>点「🎨 画这一段」，或点楼层右上角的 🎨 图标，也可以在「设定」里开启推荐/自动 CG。
              </div>
            </div>
          ) : (
            <div className="cg-gallery-grid">
              {readyItems.map((item) => (
                <div key={item.id} className="cg-gallery-tile">
                  <div
                    className="cg-gallery-thumb"
                    onClick={() =>
                      onOpenLightbox({
                        floor: item.floor,
                        asset: {
                          id: item.id,
                          file: item.file,
                          mimeType: item.mimeType,
                          caption: item.caption,
                          prompt: item.prompt,
                          provider: item.provider,
                          aspectRatio: item.aspectRatio,
                          status: item.status,
                          branchId: item.branchId,
                          createdAt: item.createdAt,
                        },
                      })
                    }
                  >
                    <CgImage
                      campaignId={campaignId}
                      file={item.file}
                      alt={item.caption || `#${item.floor}`}
                      className="cg-img"
                      useDirectHttp={useDirectHttp}
                      cachedDataUrl={cgMediaCache[`${campaignId}:${item.file}`]}
                      onRequestLazyMedia={onRequestLazyMedia}
                    />
                    {item.isPinnedRef && <span className="cg-pin-badge">📌</span>}
                  </div>
                  <div className="cg-gallery-meta">
                    <span className="cg-caption-text">
                      #{item.floor} · {item.caption || '场景 CG'}
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        onClose();
                        onJumpFloor(item.floor);
                      }}
                    >
                      跳至楼层
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
