import React, { useEffect, useState } from 'react';
import type { CgMode, CgProviderKind, McpToolResult, StudioState } from './ui-types';

const CG_MODE_SHORT_LABEL: Record<CgMode, string> = {
  off: '关闭',
  suggest: '推荐',
  auto: '自动',
};

const CG_PROVIDER_SHORT_LABEL: Record<CgProviderKind, string> = {
  'host-native': '宿主原生',
  'openai-compat': 'OpenAI 兼容',
  'gemini-api': 'Gemini API',
};

export const CgSettingsTab: React.FC<{
  state: StudioState;
  busy: boolean;
  isSidecarMode: boolean;
  canSwitchConversation: boolean;
  openConversation: (conversationId: string) => void;
  runCgAction: (payload: Record<string, unknown>) => Promise<McpToolResult | null>;
}> = ({
  state,
  busy,
  isSidecarMode,
  canSwitchConversation,
  openConversation,
  runCgAction,
}) => {
  const camp = state.activeCampaign;
  const cgStatus = state.cgStatus;
  const campaignCg = state.campaignCg;

  // Per-campaign drafts
  const [campMode, setCampMode] = useState<CgMode | ''>(campaignCg?.modeOverride || '');
  const [campProvider, setCampProvider] = useState<CgProviderKind | ''>(
    campaignCg?.providerOverride || '',
  );
  const [campCooldown, setCampCooldown] = useState<number>(campaignCg?.cooldownFloors ?? 4);
  const [campStyle, setCampStyle] = useState<string>(campaignCg?.styleNote || '');
  const [campUseAvatar, setCampUseAvatar] = useState<boolean>(
    Boolean(campaignCg?.useCardAvatarRef),
  );
  const [visualNotes, setVisualNotes] = useState<string>(campaignCg?.visualNotes || '');

  // Global drafts
  const [defaultMode, setDefaultMode] = useState<CgMode>(cgStatus?.defaultMode || 'off');
  const [defaultProvider, setDefaultProvider] = useState<CgProviderKind>(
    cgStatus?.defaultProvider || 'host-native',
  );
  const [defaultCooldown, setDefaultCooldown] = useState<number>(cgStatus?.cooldownFloors ?? 4);
  const [defaultStyle, setDefaultStyle] = useState<string>(cgStatus?.styleNote || '');
  const [artModel, setArtModel] = useState<string>(cgStatus?.artModel || 'flash');
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState<string>(cgStatus?.openaiBaseUrl || '');
  const [openaiModel, setOpenaiModel] = useState<string>(cgStatus?.openaiModel || '');
  const [openaiKeyDraft, setOpenaiKeyDraft] = useState<string>('');
  const [geminiBaseUrl, setGeminiBaseUrl] = useState<string>(cgStatus?.geminiBaseUrl || '');
  const [geminiModel, setGeminiModel] = useState<string>(cgStatus?.geminiModel || '');
  const [geminiKeyDraft, setGeminiKeyDraft] = useState<string>('');

  useEffect(() => {
    setCampMode(campaignCg?.modeOverride || '');
    setCampProvider(campaignCg?.providerOverride || '');
    setCampCooldown(campaignCg?.cooldownFloors ?? cgStatus?.cooldownFloors ?? 4);
    setCampStyle(campaignCg?.styleNote || '');
    setCampUseAvatar(Boolean(campaignCg?.useCardAvatarRef));
    setVisualNotes(campaignCg?.visualNotes || '');
  }, [
    camp?.id,
    campaignCg?.modeOverride,
    campaignCg?.providerOverride,
    campaignCg?.cooldownFloors,
    campaignCg?.styleNote,
    campaignCg?.useCardAvatarRef,
    campaignCg?.visualNotes,
    cgStatus?.cooldownFloors,
  ]);

  useEffect(() => {
    if (!cgStatus) return;
    setDefaultMode(cgStatus.defaultMode || 'off');
    setDefaultProvider(cgStatus.defaultProvider || 'host-native');
    setDefaultCooldown(cgStatus.cooldownFloors ?? 4);
    setDefaultStyle(cgStatus.styleNote || '');
    setArtModel(cgStatus.artModel || 'flash');
    setOpenaiBaseUrl(cgStatus.openaiBaseUrl || '');
    setOpenaiModel(cgStatus.openaiModel || '');
    setGeminiBaseUrl(cgStatus.geminiBaseUrl || '');
    setGeminiModel(cgStatus.geminiModel || '');
  }, [cgStatus]);

  return (
    <>
      {camp && campaignCg && (
        <div className="panel-section">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>🎨 本局场景 CG 与专属美术室</h3>
            <div className="row" style={{ gap: 6 }}>
              {campaignCg.artConversationId && canSwitchConversation ? (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => openConversation(campaignCg.artConversationId)}
                >
                  ↗ 进入本局美术室
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => void runCgAction({ action: 'open_art_studio' })}
                >
                  {isSidecarMode && canSwitchConversation
                    ? '🎨 创建并进入美术室'
                    : '📋 复制美术室开场指令'}
                </button>
              )}
              {campaignCg.artConversationId && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  title="解绑后下次生成将创建新的美术室副对话"
                  onClick={() =>
                    void runCgAction({ action: 'save_campaign_cg', unbindArtStudio: true })
                  }
                >
                  解绑美术室
                </button>
              )}
            </div>
          </div>

          <p className="hint-text" style={{ marginTop: 0, marginBottom: 10 }}>
            出图和讨论人设、服装都在<strong>独立美术室</strong>（或外部绘图接口）里进行，不打扰主线剧情。在阅读器中<strong>选中一段文字</strong>，点「🎨 画这一段」即可出图。
          </p>

          <div className="form-grid">
            <div className="form-row-2">
              <label className="form-field">
                <span>本局 CG 触发模式</span>
                <select
                  value={campMode}
                  onChange={(e) => setCampMode(e.target.value as CgMode | '')}
                >
                  <option value="">
                    跟随全局默认（当前：{CG_MODE_SHORT_LABEL[cgStatus?.defaultMode || 'off']}）
                  </option>
                  <option value="off">关闭（仍可手动选中文字画图）</option>
                  <option value="suggest">推荐（名场面出现按钮，点击后才画）</option>
                  <option value="auto">自动（名场面自动出图）</option>
                </select>
              </label>

              <label className="form-field">
                <span>本局绘图引擎</span>
                <select
                  value={campProvider}
                  onChange={(e) => setCampProvider(e.target.value as CgProviderKind | '')}
                >
                  <option value="">
                    跟随全局默认（当前：{CG_PROVIDER_SHORT_LABEL[cgStatus?.defaultProvider || 'host-native']}）
                  </option>
                  <option value="host-native">宿主原生 · 独立美术室（AGY Nano Banana / Codex GPT Image 2）</option>
                  <option value="openai-compat">外部接口 · OpenAI Images 兼容</option>
                  <option value="gemini-api">外部接口 · Gemini Nano Banana API</option>
                </select>
              </label>
            </div>

            <div className="form-row-2">
              <label className="form-field">
                <span>自动触发最小间隔（楼）</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={campCooldown}
                  onChange={(e) => setCampCooldown(Math.max(1, Number(e.target.value) || 4))}
                />
              </label>

              <label className="form-field">
                <span>本局画风偏好（可选）</span>
                <input
                  type="text"
                  value={campStyle}
                  onChange={(e) => setCampStyle(e.target.value)}
                  placeholder="例如：电影剧照感厚涂插画，暖色胶片颗粒…"
                />
              </label>
            </div>

            <label className="check-label">
              <input
                type="checkbox"
                checked={campUseAvatar}
                onChange={(e) => setCampUseAvatar(e.target.checked)}
              />
              使用角色卡立绘作为参考图（适合需要严格还原卡面外貌时）
            </label>

            <label className="form-field">
              <span>本局视觉备忘（人物外貌、服装与画风约定）</span>
              <textarea
                rows={4}
                value={visualNotes}
                onChange={(e) => setVisualNotes(e.target.value)}
                placeholder="例如：主角黑长直、左眼角泪痣、平时穿深灰风衣；整体色调偏冷蓝与暖黄路灯对比…"
              />
            </label>

            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn sm primary"
                disabled={busy}
                onClick={() =>
                  void runCgAction({
                    action: 'save_campaign_cg',
                    modeOverride: campMode,
                    providerOverride: campProvider,
                    cooldownFloors: campCooldown,
                    styleNote: campStyle,
                    useCardAvatarRef: campUseAvatar,
                    visualNotes,
                  })
                }
              >
                保存本局 CG 设置
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="panel-section">
        <h3>⚙️ 全局 CG 默认策略与外部绘图接口</h3>
        <p className="hint-text" style={{ marginTop: 0, marginBottom: 10 }}>
          默认使用宿主自带的绘图能力，无需 API Key。需要特定画风或其他模型时，可配置外部接口，并随时切换或单楼重画。API Key 支持填写 <code>{'${ENV_VAR}'}</code>，不会随导出包带出。
        </p>

        <div className="form-grid">
          <div className="form-row-2">
            <label className="form-field">
              <span>全局默认触发模式</span>
              <select
                value={defaultMode}
                onChange={(e) => setDefaultMode(e.target.value as CgMode)}
              >
                <option value="off">关闭（默认，仅手动生成）</option>
                <option value="suggest">推荐（名场面出现按钮，点击后才画）</option>
                <option value="auto">自动（名场面自动出图）</option>
              </select>
            </label>

            <label className="form-field">
              <span>全局默认绘图引擎</span>
              <select
                value={defaultProvider}
                onChange={(e) => setDefaultProvider(e.target.value as CgProviderKind)}
              >
                <option value="host-native">宿主原生 · 独立美术室（免 API Key）</option>
                <option value="openai-compat">外部接口 · OpenAI Images 兼容</option>
                <option value="gemini-api">外部接口 · Gemini Nano Banana API</option>
              </select>
            </label>
          </div>

          <div className="form-row-2">
            <label className="form-field">
              <span>默认冷却间隔（楼）</span>
              <input
                type="number"
                min={1}
                max={50}
                value={defaultCooldown}
                onChange={(e) => setDefaultCooldown(Math.max(1, Number(e.target.value) || 4))}
              />
            </label>

            <label className="form-field">
              <span>Antigravity 美术室对话模型档位</span>
              <select value={artModel} onChange={(e) => setArtModel(e.target.value)}>
                <option value="flash">flash（快速，推荐）</option>
                <option value="pro">pro（构图与人设更好）</option>
                <option value="flash_lite">flash_lite（最快）</option>
              </select>
            </label>
          </div>

          <label className="form-field">
            <span>全局默认画风偏好（可选）</span>
            <input
              type="text"
              value={defaultStyle}
              onChange={(e) => setDefaultStyle(e.target.value)}
              placeholder="留空则由各局自行决定"
            />
          </label>

          <hr style={{ border: 'none', borderTop: '1px solid var(--border-main)', margin: '4px 0' }} />

          <div style={{ fontWeight: 600, fontSize: 12.5 }}>
            外部接口 1：OpenAI Images 兼容（OpenAI / 中转站 / Flux / Grok / 硅基流动等）
          </div>
          <div className="form-row-2">
            <label className="form-field">
              <span>Base URL</span>
              <input
                type="text"
                value={openaiBaseUrl}
                onChange={(e) => setOpenaiBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
              />
            </label>
            <label className="form-field">
              <span>Model</span>
              <input
                type="text"
                value={openaiModel}
                onChange={(e) => setOpenaiModel(e.target.value)}
                placeholder="gpt-image-1"
              />
            </label>
          </div>
          <div className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
            <label className="form-field" style={{ flex: 1 }}>
              <span>
                API Key（{cgStatus?.hasOpenAiKey ? '已保存，留空不修改' : '未配置；可填 sk-... 或 ${OPENAI_API_KEY}'}）
              </span>
              <input
                type="password"
                value={openaiKeyDraft}
                onChange={(e) => setOpenaiKeyDraft(e.target.value)}
                placeholder={cgStatus?.hasOpenAiKey ? '••••••••（输入新 Key 覆盖）' : 'sk-... 或 ${OPENAI_API_KEY}'}
              />
            </label>
            {cgStatus?.hasOpenAiKey && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => void runCgAction({ action: 'save_config', clearOpenAiKey: true })}
              >
                清除 Key
              </button>
            )}
          </div>

          <hr style={{ border: 'none', borderTop: '1px solid var(--border-main)', margin: '4px 0' }} />

          <div style={{ fontWeight: 600, fontSize: 12.5 }}>
            外部接口 2：Gemini Nano Banana API（支持自定义 Base URL）
          </div>
          <div className="form-row-2">
            <label className="form-field">
              <span>Base URL</span>
              <input
                type="text"
                value={geminiBaseUrl}
                onChange={(e) => setGeminiBaseUrl(e.target.value)}
                placeholder="https://generativelanguage.googleapis.com"
              />
            </label>
            <label className="form-field">
              <span>Model</span>
              <input
                type="text"
                value={geminiModel}
                onChange={(e) => setGeminiModel(e.target.value)}
                placeholder="gemini-2.5-flash-image"
              />
            </label>
          </div>
          <div className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
            <label className="form-field" style={{ flex: 1 }}>
              <span>
                API Key（{cgStatus?.hasGeminiKey ? '已保存，留空不修改' : '未配置；可填 AIza... 或 ${GEMINI_API_KEY}'}）
              </span>
              <input
                type="password"
                value={geminiKeyDraft}
                onChange={(e) => setGeminiKeyDraft(e.target.value)}
                placeholder={cgStatus?.hasGeminiKey ? '••••••••（输入新 Key 覆盖）' : 'AIza... 或 ${GEMINI_API_KEY}'}
              />
            </label>
            {cgStatus?.hasGeminiKey && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => void runCgAction({ action: 'save_config', clearGeminiKey: true })}
              >
                清除 Key
              </button>
            )}
          </div>

          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy}
              onClick={() => {
                const payload: Record<string, unknown> = {
                  action: 'save_config',
                  defaultMode,
                  defaultProvider,
                  cooldownFloors: defaultCooldown,
                  styleNote: defaultStyle,
                  artModel,
                  openaiBaseUrl,
                  openaiModel,
                  geminiBaseUrl,
                  geminiModel,
                };
                if (openaiKeyDraft.trim()) payload.openaiApiKey = openaiKeyDraft.trim();
                if (geminiKeyDraft.trim()) payload.geminiApiKey = geminiKeyDraft.trim();
                setOpenaiKeyDraft('');
                setGeminiKeyDraft('');
                void runCgAction(payload);
              }}
            >
              保存全局 CG 配置
            </button>
          </div>
        </div>
      </div>
    </>
  );
};
