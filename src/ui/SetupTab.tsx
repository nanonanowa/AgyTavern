import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  base64ToUint8Array,
  formatShortTime,
  triggerBlobDownload,
  type CallToolFn,
  type CopyTextFn,
  type FullCardAsset,
  type FullPresetAsset,
  type FullWorldbookAsset,
  type InspectorState,
  type LorebookEntry,
  type PresetModule,
  type RequestConfirmFn,
  type SelectiveLogic,
  type SendToChatFn,
  type ShowToastFn,
  type StudioState,
  type TabKey,
  type UserPersonaProfile,
} from './ui-types';

type SetupSubTab = 'campaigns' | 'persona' | 'worldbooks' | 'presets' | 'io';

export interface SetupTabProps {
  state: StudioState;
  busy: boolean;
  confirmKey: string | null;
  inspector: InspectorState | null;
  setInspector: React.Dispatch<React.SetStateAction<InspectorState | null>>;
  inspectorLoading: boolean;
  inspectorSearch: string;
  setInspectorSearch: (val: string) => void;
  collapsedBlocks: Record<string, boolean>;
  setCollapsedBlocks: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  expandedModules: Record<string, boolean>;
  setExpandedModules: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  userNameDraft: string;
  setUserNameDraft: (val: string) => void;
  userPersonaDraft: string;
  setUserPersonaDraft: (val: string) => void;
  authorsNoteDraft: string;
  setAuthorsNoteDraft: (val: string) => void;
  keepTailDraft: number;
  setKeepTailDraft: (val: number) => void;
  warnKDraft: number;
  setWarnKDraft: (val: number) => void;
  canSendMessage: boolean;
  sendToChat: SendToChatFn;
  callTool: CallToolFn;
  openInspector: (kind: 'card' | 'worldbook' | 'preset', id?: string) => Promise<void>;
  toggleLoreEntry: (
    targetKind: 'card' | 'worldbook',
    targetId: string,
    uid: string,
    enabled: boolean,
  ) => Promise<void>;
  requestConfirm: RequestConfirmFn;
  copyText: CopyTextFn;
  showToast: ShowToastFn;
  setTab: (tab: TabKey) => void;
  readerWidthPx: number;
}

interface LoreFormDraft {
  uid?: string;
  comment: string;
  keysText: string;
  secondaryKeysText: string;
  content: string;
  constant: boolean;
  enabled: boolean;
  selective: boolean;
  selectiveLogic: SelectiveLogic;
  caseSensitive: boolean;
  matchWholeWords: boolean;
  scanDepthText: string;
  preventRecursion: boolean;
  excludeRecursion: boolean;
  order: number;
  position: 'before_char' | 'after_char' | 'in_chat';
  depth: number;
  useRegex: boolean;
}

interface CardFormDraft {
  id?: string;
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
  tagsText: string;
}

interface ModuleFormDraft {
  id?: string;
  name: string;
  category: string;
  placement: 'system' | 'tail';
  radioGroup: string;
  enabled: boolean;
  content: string;
}

interface ExportAssetPayload {
  kind?: 'campaign_markdown' | 'card_png';
  filename?: string;
  mimeType?: string;
  content?: string;
  base64Content?: string;
}

function splitCsv(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function makeEmptyLoreDraft(): LoreFormDraft {
  return {
    comment: '',
    keysText: '',
    secondaryKeysText: '',
    content: '',
    constant: false,
    enabled: true,
    selective: false,
    selectiveLogic: 'and_any',
    caseSensitive: false,
    matchWholeWords: false,
    scanDepthText: '',
    preventRecursion: false,
    excludeRecursion: false,
    order: 100,
    position: 'after_char',
    depth: 4,
    useRegex: false,
  };
}

function entryToLoreDraft(e: LorebookEntry): LoreFormDraft {
  const pos =
    e.position === 'before_char' || e.position === 'in_chat' ? e.position : 'after_char';
  return {
    uid: e.uid,
    comment: e.comment || '',
    keysText: (e.keys || []).join(', '),
    secondaryKeysText: (e.secondaryKeys || []).join(', '),
    content: e.content || '',
    constant: Boolean(e.constant),
    enabled: e.enabled !== false,
    selective: Boolean(e.selective),
    selectiveLogic: e.selectiveLogic || 'and_any',
    caseSensitive: Boolean(e.caseSensitive),
    matchWholeWords: Boolean(e.matchWholeWords),
    scanDepthText: typeof e.scanDepth === 'number' ? String(e.scanDepth) : '',
    preventRecursion: Boolean(e.preventRecursion),
    excludeRecursion: Boolean(e.excludeRecursion),
    order: typeof e.order === 'number' ? e.order : 100,
    position: pos,
    depth: typeof e.depth === 'number' ? e.depth : 4,
    useRegex: Boolean(e.useRegex),
  };
}

function makeEmptyCardDraft(): CardFormDraft {
  return {
    name: '',
    description: '',
    personality: '',
    scenario: '',
    firstMessage: '',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tagsText: '',
  };
}

function cardToDraft(c: FullCardAsset): CardFormDraft {
  return {
    id: c.id,
    name: c.name || '',
    description: c.description || '',
    personality: c.personality || '',
    scenario: c.scenario || '',
    firstMessage: c.firstMessage || '',
    alternateGreetings: [...(c.alternateGreetings || [])],
    messageExample: c.messageExample || '',
    systemPrompt: c.systemPrompt || '',
    postHistoryInstructions: c.postHistoryInstructions || '',
    creatorNotes: c.creatorNotes || '',
    tagsText: (c.tags || []).join(', '),
  };
}

function makeEmptyModuleDraft(): ModuleFormDraft {
  return {
    name: '',
    category: '通用规则',
    placement: 'system',
    radioGroup: '',
    enabled: true,
    content: '',
  };
}

function moduleToDraft(m: PresetModule): ModuleFormDraft {
  return {
    id: m.id,
    name: m.name || '',
    category: m.category || '通用规则',
    placement: m.placement === 'tail' ? 'tail' : 'system',
    radioGroup: m.radioGroup || '',
    enabled: Boolean(m.enabled),
    content: m.content || '',
  };
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

const AvatarThumb: React.FC<{
  src?: string | null;
  name: string;
  size?: 'sm' | 'md' | 'lg';
}> = ({ src, name, size = 'md' }) => {
  const cls = `avatar-thumb avatar-${size}`;
  if (src) {
    return <img className={cls} src={src} alt={name} />;
  }
  const initial = (name || '?').trim().slice(0, 1).toUpperCase();
  return (
    <span className={`${cls} avatar-fallback`} aria-hidden="true">
      {initial}
    </span>
  );
};

interface LoreEntryFormProps {
  draft: LoreFormDraft;
  onChange: (next: LoreFormDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  title: string;
}

const LoreEntryForm: React.FC<LoreEntryFormProps> = ({
  draft,
  onChange,
  onSave,
  onCancel,
  busy,
  title,
}) => (
  <div className="inline-editor-card">
    <div className="inline-editor-head">
      <strong>{title}</strong>
      <button type="button" className="icon-btn" onClick={onCancel}>
        ×
      </button>
    </div>

    <div className="form-grid">
      <label className="form-field">
        <span>词条标题 / 备注</span>
        <input
          type="text"
          value={draft.comment}
          onChange={(e) => onChange({ ...draft, comment: e.target.value })}
          placeholder="例如：世界观背景 / 某重要地点"
        />
      </label>

      <div className="form-row-2">
        <label className="form-field">
          <span>主关键词（逗号分隔）</span>
          <input
            type="text"
            value={draft.keysText}
            onChange={(e) => onChange({ ...draft, keysText: e.target.value })}
            placeholder="怀表, 钟楼, 密室"
          />
        </label>
        <label className="form-field">
          <span>次关键词（启用选择性过滤时生效）</span>
          <input
            type="text"
            value={draft.secondaryKeysText}
            onChange={(e) => onChange({ ...draft, secondaryKeysText: e.target.value })}
            placeholder="可选，逗号分隔"
          />
        </label>
      </div>

      <label className="form-field">
        <span>词条正文</span>
        <textarea
          rows={5}
          value={draft.content}
          onChange={(e) => onChange({ ...draft, content: e.target.value })}
          placeholder="触发后注入给导演的设定文本…"
        />
      </label>

      <div className="row" style={{ gap: 12 }}>
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
          />
          启用
        </label>
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.constant}
            onChange={(e) => onChange({ ...draft, constant: e.target.checked })}
          />
          常驻（静态注入）
        </label>
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.selective}
            onChange={(e) => onChange({ ...draft, selective: e.target.checked })}
          />
          选择性过滤（次关键词）
        </label>
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.useRegex}
            onChange={(e) => onChange({ ...draft, useRegex: e.target.checked })}
          />
          正则匹配
        </label>
      </div>

      <details className="advanced-fields">
        <summary>高级匹配、排序与递归设置</summary>
        <div className="form-grid" style={{ marginTop: 8 }}>
          <div className="form-row-2">
            <label className="form-field">
              <span>次关键词逻辑 (selectiveLogic)</span>
              <select
                value={draft.selectiveLogic}
                onChange={(e) =>
                  onChange({ ...draft, selectiveLogic: e.target.value as SelectiveLogic })
                }
              >
                <option value="and_any">AND ANY（命中任一次关键词）</option>
                <option value="and_all">AND ALL（命中全部次关键词）</option>
                <option value="not_any">NOT ANY（不得出现任一次关键词）</option>
                <option value="not_all">NOT ALL（不得同时出现全部）</option>
              </select>
            </label>
            <label className="form-field">
              <span>注入位置 (position)</span>
              <select
                value={draft.position}
                onChange={(e) =>
                  onChange({
                    ...draft,
                    position: e.target.value as 'before_char' | 'after_char' | 'in_chat',
                  })
                }
              >
                <option value="before_char">角色卡前 (before_char)</option>
                <option value="after_char">角色卡后 (after_char)</option>
                <option value="in_chat">对话内深度 (in_chat)</option>
              </select>
            </label>
          </div>

          <div className="form-row-3">
            <label className="form-field">
              <span>排序权重 (order)</span>
              <input
                type="number"
                value={draft.order}
                onChange={(e) => onChange({ ...draft, order: Number(e.target.value) || 0 })}
              />
            </label>
            <label className="form-field">
              <span>注入深度 (depth)</span>
              <input
                type="number"
                min={0}
                max={99}
                value={draft.depth}
                onChange={(e) => onChange({ ...draft, depth: Number(e.target.value) || 0 })}
              />
            </label>
            <label className="form-field">
              <span>单独扫描轮数（空=默认）</span>
              <input
                type="number"
                min={0}
                max={20}
                value={draft.scanDepthText}
                onChange={(e) => onChange({ ...draft, scanDepthText: e.target.value })}
                placeholder="默认"
              />
            </label>
          </div>

          <div className="row" style={{ gap: 12 }}>
            <label className="check-label">
              <input
                type="checkbox"
                checked={draft.caseSensitive}
                onChange={(e) => onChange({ ...draft, caseSensitive: e.target.checked })}
              />
              区分大小写
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={draft.matchWholeWords}
                onChange={(e) => onChange({ ...draft, matchWholeWords: e.target.checked })}
              />
              全词匹配
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={draft.preventRecursion}
                onChange={(e) => onChange({ ...draft, preventRecursion: e.target.checked })}
              />
              禁止引发递归
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={draft.excludeRecursion}
                onChange={(e) => onChange({ ...draft, excludeRecursion: e.target.checked })}
              />
              禁止被递归触发
            </label>
          </div>
        </div>
      </details>

      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
        <button type="button" className="btn sm" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="btn sm primary"
          disabled={busy || !draft.content.trim()}
          onClick={onSave}
        >
          保存词条
        </button>
      </div>
    </div>
  </div>
);

interface CardEditorFormProps {
  draft: CardFormDraft;
  onChange: (next: CardFormDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  title: string;
}

const CardEditorForm: React.FC<CardEditorFormProps> = ({
  draft,
  onChange,
  onSave,
  onCancel,
  busy,
  title,
}) => (
  <div className="inline-editor-card">
    <div className="inline-editor-head">
      <strong>{title}</strong>
      <button type="button" className="icon-btn" onClick={onCancel}>
        ×
      </button>
    </div>
    <div className="form-grid">
      <div className="form-row-2">
        <label className="form-field">
          <span>角色名称 *</span>
          <input
            type="text"
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
            placeholder="输入角色名"
          />
        </label>
        <label className="form-field">
          <span>标签（逗号分隔）</span>
          <input
            type="text"
            value={draft.tagsText}
            onChange={(e) => onChange({ ...draft, tagsText: e.target.value })}
            placeholder="悬疑, 奇幻, 现代"
          />
        </label>
      </div>

      <label className="form-field">
        <span>角色描述 (Description)</span>
        <textarea
          rows={5}
          value={draft.description}
          onChange={(e) => onChange({ ...draft, description: e.target.value })}
          placeholder="角色外貌、背景、人设细节…"
        />
      </label>

      <div className="form-row-2">
        <label className="form-field">
          <span>性格特征 (Personality)</span>
          <textarea
            rows={3}
            value={draft.personality}
            onChange={(e) => onChange({ ...draft, personality: e.target.value })}
            placeholder="性格关键词与行为习惯"
          />
        </label>
        <label className="form-field">
          <span>背景与场景 (Scenario)</span>
          <textarea
            rows={3}
            value={draft.scenario}
            onChange={(e) => onChange({ ...draft, scenario: e.target.value })}
            placeholder="当前故事舞台与初始关系"
          />
        </label>
      </div>

      <label className="form-field">
        <span>开场白 #1（First Message）</span>
        <textarea
          rows={5}
          value={draft.firstMessage}
          onChange={(e) => onChange({ ...draft, firstMessage: e.target.value })}
          placeholder="支持 {{char}} 与 {{user}} 宏替换…"
        />
      </label>

      <div className="form-field">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span>备选开场白（{draft.alternateGreetings.length} 个）</span>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              onChange({
                ...draft,
                alternateGreetings: [...draft.alternateGreetings, ''],
              })
            }
          >
            + 添加备选开场白
          </button>
        </div>
        {draft.alternateGreetings.map((g, idx) => (
          <div key={idx} style={{ marginTop: 6 }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>开场白 #{idx + 2}</span>
              <button
                type="button"
                className="btn sm danger"
                onClick={() =>
                  onChange({
                    ...draft,
                    alternateGreetings: draft.alternateGreetings.filter((_, i) => i !== idx),
                  })
                }
              >
                移除
              </button>
            </div>
            <textarea
              rows={3}
              value={g}
              onChange={(e) =>
                onChange({
                  ...draft,
                  alternateGreetings: draft.alternateGreetings.map((item, i) =>
                    i === idx ? e.target.value : item,
                  ),
                })
              }
            />
          </div>
        ))}
      </div>

      <details className="advanced-fields">
        <summary>进阶字段（对话范例 / 系统说明 / 尾注 / 作者备注）</summary>
        <div className="form-grid" style={{ marginTop: 8 }}>
          <label className="form-field">
            <span>对话范例 (Message Example)</span>
            <textarea
              rows={3}
              value={draft.messageExample}
              onChange={(e) => onChange({ ...draft, messageExample: e.target.value })}
            />
          </label>
          <label className="form-field">
            <span>卡片系统说明 (System Prompt)</span>
            <textarea
              rows={3}
              value={draft.systemPrompt}
              onChange={(e) => onChange({ ...draft, systemPrompt: e.target.value })}
            />
          </label>
          <label className="form-field">
            <span>卡片尾注 (Post-History Instructions)</span>
            <textarea
              rows={2}
              value={draft.postHistoryInstructions}
              onChange={(e) => onChange({ ...draft, postHistoryInstructions: e.target.value })}
            />
          </label>
          <label className="form-field">
            <span>作者备注 (Creator Notes)</span>
            <textarea
              rows={2}
              value={draft.creatorNotes}
              onChange={(e) => onChange({ ...draft, creatorNotes: e.target.value })}
            />
          </label>
        </div>
      </details>

      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
        <button type="button" className="btn sm" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="btn sm primary"
          disabled={busy || !draft.name.trim()}
          onClick={onSave}
        >
          保存角色卡
        </button>
      </div>
    </div>
  </div>
);

interface ModuleEditorFormProps {
  draft: ModuleFormDraft;
  onChange: (next: ModuleFormDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  title: string;
}

const ModuleEditorForm: React.FC<ModuleEditorFormProps> = ({
  draft,
  onChange,
  onSave,
  onCancel,
  busy,
  title,
}) => (
  <div className="inline-editor-card">
    <div className="inline-editor-head">
      <strong>{title}</strong>
      <button type="button" className="icon-btn" onClick={onCancel}>
        ×
      </button>
    </div>
    <div className="form-grid">
      <div className="form-row-2">
        <label className="form-field">
          <span>模块名称 *</span>
          <input
            type="text"
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
            placeholder="例如：镜头感与感官细节"
          />
        </label>
        <label className="form-field">
          <span>分类 (category)</span>
          <input
            type="text"
            value={draft.category}
            onChange={(e) => onChange({ ...draft, category: e.target.value })}
            placeholder="例如：文风与叙事"
          />
        </label>
      </div>
      <div className="form-row-2">
        <label className="form-field">
          <span>注入位置</span>
          <select
            value={draft.placement}
            onChange={(e) =>
              onChange({ ...draft, placement: e.target.value === 'tail' ? 'tail' : 'system' })
            }
          >
            <option value="system">常驻系统段 (system)</option>
            <option value="tail">每轮尾注 (tail)</option>
          </select>
        </label>
        <label className="form-field">
          <span>单选互斥组 (radioGroup，可选)</span>
          <input
            type="text"
            value={draft.radioGroup}
            onChange={(e) => onChange({ ...draft, radioGroup: e.target.value })}
            placeholder="留空则独立开关"
          />
        </label>
      </div>
      <label className="form-field">
        <span>模块内容 *</span>
        <textarea
          rows={5}
          value={draft.content}
          onChange={(e) => onChange({ ...draft, content: e.target.value })}
          placeholder="填写该提示词模块的规则或风格要求…"
        />
      </label>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
          />
          启用此模块
        </label>
        <div className="row">
          <button type="button" className="btn sm" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="btn sm primary"
            disabled={busy || !draft.name.trim() || !draft.content.trim()}
            onClick={onSave}
          >
            保存模块
          </button>
        </div>
      </div>
    </div>
  </div>
);

export const SetupTab: React.FC<SetupTabProps> = ({
  state,
  busy,
  confirmKey,
  inspector,
  setInspector,
  inspectorLoading,
  inspectorSearch,
  setInspectorSearch,
  collapsedBlocks,
  setCollapsedBlocks,
  expandedModules,
  setExpandedModules,
  userNameDraft,
  setUserNameDraft,
  userPersonaDraft,
  setUserPersonaDraft,
  authorsNoteDraft,
  setAuthorsNoteDraft,
  keepTailDraft,
  setKeepTailDraft,
  warnKDraft,
  setWarnKDraft,
  canSendMessage,
  sendToChat,
  callTool,
  openInspector,
  toggleLoreEntry,
  requestConfirm,
  copyText,
  showToast,
  setTab,
  readerWidthPx,
}) => {
  const camp = state.activeCampaign;
  const [subTab, setSubTab] = useState<SetupSubTab>('campaigns');

  // Inline create/edit form states
  const [creatingCard, setCreatingCard] = useState<CardFormDraft | null>(null);
  const [editingCard, setEditingCard] = useState<CardFormDraft | null>(null);
  const [editingLore, setEditingLore] = useState<{
    targetKind: 'card' | 'worldbook';
    targetId: string;
    isNew: boolean;
    draft: LoreFormDraft;
  } | null>(null);
  const [editingModule, setEditingModule] = useState<{
    presetId: string;
    isNew: boolean;
    draft: ModuleFormDraft;
  } | null>(null);

  // Worldbook create + lore scan settings
  const [creatingWbName, setCreatingWbName] = useState<string | null>(null);
  const [loreScanDepthDraft, setLoreScanDepthDraft] = useState<number>(camp?.loreScanDepth ?? 3);
  const [loreMaxRecDraft, setLoreMaxRecDraft] = useState<number>(camp?.loreMaxRecursion ?? 2);

  // Preset create + search + category fold state
  const [creatingPreset, setCreatingPreset] = useState<{
    name: string;
    personaRolePrompt: string;
    commentLabel: string;
  } | null>(null);
  const [moduleSearch, setModuleSearch] = useState('');
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({});

  // Persona create/edit + Taste Anchors state
  const [personaForm, setPersonaForm] = useState<{
    id?: string;
    name: string;
    description: string;
  } | null>(null);
  const [tasteScope, setTasteScope] = useState<'campaign' | 'global'>('campaign');
  const [campaignTasteDraft, setCampaignTasteDraft] = useState(state.tasteAnchors?.campaign || '');
  const [globalTasteDraft, setGlobalTasteDraft] = useState(state.tasteAnchors?.global || '');

  // Compact list fold & expand states (branches + character cards + per-card runs)
  const [branchesFolded, setBranchesFolded] = useState(false);
  const [showAllBranches, setShowAllBranches] = useState(false);
  const [cardExpandOverrides, setCardExpandOverrides] = useState<Record<string, boolean>>({});
  const [expandedRunsByCard, setExpandedRunsByCard] = useState<Record<string, boolean>>({});

  // Context rehydration tail & warning threshold inputs (used by native /compact + meter)
  const [keepTailInput, setKeepTailInput] = useState(String(keepTailDraft));
  const [warnKInput, setWarnKInput] = useState(String(warnKDraft));
  const [legacyArchiveDraft, setLegacyArchiveDraft] = useState(
    state.archiveDraft || state.archive || '',
  );

  useEffect(() => {
    setLegacyArchiveDraft(state.archiveDraft || state.archive || '');
  }, [camp?.id, state.activeBranch?.id, state.archiveDraft, state.archive]);

  useEffect(() => {
    setKeepTailInput(String(keepTailDraft));
  }, [keepTailDraft]);

  useEffect(() => {
    setWarnKInput(String(warnKDraft));
  }, [warnKDraft]);

  useEffect(() => {
    setCampaignTasteDraft(state.tasteAnchors?.campaign || '');
  }, [camp?.id, state.tasteAnchors?.campaign]);

  useEffect(() => {
    setGlobalTasteDraft(state.tasteAnchors?.global || '');
  }, [state.tasteAnchors?.global]);

  // Reset per-campaign branch expand state when switching campaigns
  useEffect(() => {
    setShowAllBranches(false);
    setCardExpandOverrides({});
  }, [camp?.id]);

  const parsedKeepTail = (() => {
    const n = Number(keepTailInput);
    return Number.isFinite(n) ? Math.max(0, Math.min(50, Math.round(n))) : keepTailDraft;
  })();
  const parsedWarnK = (() => {
    const n = Number(warnKInput);
    return Number.isFinite(n) ? Math.max(10, Math.min(2000, Math.round(n))) : warnKDraft;
  })();
  const contextParamsDirty = Boolean(
    camp &&
      (parsedKeepTail !== (camp.keepTailTurns ?? 15) ||
        parsedWarnK !== (camp.warnTokenK ?? 110)),
  );

  const commitContextParams = async (nextKeepTail = parsedKeepTail, nextWarnK = parsedWarnK) => {
    setKeepTailDraft(nextKeepTail);
    setWarnKDraft(nextWarnK);
    setKeepTailInput(String(nextKeepTail));
    setWarnKInput(String(nextWarnK));
    if (!camp) return;
    if (
      nextKeepTail === (camp.keepTailTurns ?? 15) &&
      nextWarnK === (camp.warnTokenK ?? 110)
    ) {
      return;
    }
    const res = await callTool('rp_app_update_campaign', {
      action: 'update',
      keepTailTurns: nextKeepTail,
      warnTokenK: nextWarnK,
    });
    if (res && !res.isError) {
      showToast(`已保存参数：压缩后重注最近 ${nextKeepTail} 轮 · 提醒阈值 ${nextWarnK}k`, 'ok');
    }
  };

  const activeTasteDraft = tasteScope === 'campaign' ? campaignTasteDraft : globalTasteDraft;
  const setActiveTasteDraft = (val: string) => {
    if (tasteScope === 'campaign') setCampaignTasteDraft(val);
    else setGlobalTasteDraft(val);
  };

  // Upload & Export state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploadHintKind, setUploadHintKind] = useState<'auto' | 'card' | 'worldbook' | 'preset'>('auto');
  const [uploadCreateCamp, setUploadCreateCamp] = useState(true);
  const [uploadingName, setUploadingName] = useState<string | null>(null);

  const [exportComments, setExportComments] = useState(true);
  const [exportOoc, setExportOoc] = useState(false);
  const [exportArchive, setExportArchive] = useState(true);
  const [exportCardId, setExportCardId] = useState<string>(camp?.cardId || state.cards[0]?.id || '');
  const [exporting, setExporting] = useState(false);
  const [lastExportedMd, setLastExportedMd] = useState<{ filename: string; content: string } | null>(null);

  // Sync campaign-scoped drafts
  useEffect(() => {
    setLoreScanDepthDraft(camp?.loreScanDepth ?? 3);
    setLoreMaxRecDraft(camp?.loreMaxRecursion ?? 2);
    if (camp?.cardId) {
      setExportCardId(camp.cardId);
    } else if ((!exportCardId || !state.cards.some((c) => c.id === exportCardId)) && state.cards[0]?.id) {
      setExportCardId(state.cards[0].id);
    }
  }, [camp?.id, camp?.loreScanDepth, camp?.loreMaxRecursion, camp?.cardId, state.cards, exportCardId]);

  // Clear inline inspector edit modals when switching inspector target
  useEffect(() => {
    setEditingCard(null);
    setEditingLore(null);
    setEditingModule(null);
  }, [inspector?.kind, inspector?.data.id]);

  const branchSortOrder = state.config.branchSortOrder || 'recent';
  const cardSortOrder = state.config.cardSortOrder || 'recent';

  const sortedBranches = useMemo(() => {
    const raw = [...(state.branches || [])];
    if (branchSortOrder === 'tree') return raw;
    if (branchSortOrder === 'floors') {
      return raw.sort(
        (a, b) =>
          (b.lastFloor ?? 0) - (a.lastFloor ?? 0) ||
          b.turnCount - a.turnCount ||
          (b.lastActiveAt || '').localeCompare(a.lastActiveAt || ''),
      );
    }
    // Default: 'recent' — most recently played branches float to the top!
    return raw.sort(
      (a, b) =>
        (b.lastActiveAt || '').localeCompare(a.lastActiveAt || '') ||
        (b.lastFloor ?? 0) - (a.lastFloor ?? 0),
    );
  }, [state.branches, branchSortOrder]);

  const displayedBranches = useMemo(() => {
    if (showAllBranches || sortedBranches.length <= 3) return sortedBranches;
    const top = sortedBranches.slice(0, 3);
    if (!top.some((b) => b.isActive)) {
      const active = sortedBranches.find((b) => b.isActive);
      if (active) return [...top, active];
    }
    return top;
  }, [sortedBranches, showAllBranches]);

  const campaignsByCard = useMemo(() => {
    const cardMap = new Map<
      string,
      {
        cardId: string;
        cardName: string;
        avatarDataUrl?: string | null;
        greetingsCount?: number;
        embeddedLoreCount?: number;
        importedAt: string;
        lastActiveAt: string;
        runs: StudioState['campaigns'];
      }
    >();
    for (const c of state.cards || []) {
      cardMap.set(c.id, {
        cardId: c.id,
        cardName: c.name,
        avatarDataUrl: c.avatarDataUrl,
        greetingsCount: c.greetingsCount,
        embeddedLoreCount: c.embeddedLoreCount,
        importedAt: c.importedAt || '',
        lastActiveAt: '',
        runs: [],
      });
    }
    for (const run of state.campaigns || []) {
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
    groups.sort((a, b) => {
      if (cardSortOrder === 'name') {
        return a.cardName.localeCompare(b.cardName, 'zh-CN');
      }
      if (cardSortOrder === 'imported') {
        return (b.importedAt || '').localeCompare(a.importedAt || '');
      }
      const aTs = a.lastActiveAt || a.importedAt || '';
      const bTs = b.lastActiveAt || b.importedAt || '';
      return bTs.localeCompare(aTs) || a.cardName.localeCompare(b.cardName, 'zh-CN');
    });
    return groups;
  }, [state.cards, state.campaigns, cardSortOrder]);

  // Group activePreset modules by category while preserving encounter order
  const groupedPresetModules = useMemo(() => {
    const mods = state.activePreset?.modules || [];
    const q = moduleSearch.trim().toLowerCase();
    const groups: Array<{
      category: string;
      totalCount: number;
      enabledCount: number;
      items: PresetModule[];
    }> = [];
    const map = new Map<string, number>();

    for (const m of mods) {
      const cat = (m.category || '未分类').trim() || '未分类';
      let gi = map.get(cat);
      if (gi === undefined) {
        gi = groups.length;
        map.set(cat, gi);
        groups.push({ category: cat, totalCount: 0, enabledCount: 0, items: [] });
      }
      groups[gi].totalCount += 1;
      if (m.enabled) groups[gi].enabledCount += 1;
      if (!q || `${m.name}\n${cat}\n${m.content}`.toLowerCase().includes(q)) {
        groups[gi].items.push(m);
      }
    }
    return groups.filter((g) => g.items.length > 0);
  }, [state.activePreset?.modules, moduleSearch]);

  // --- CRUD Handlers ---
  const saveCardDraft = async (draft: CardFormDraft, refreshInspectorAfter: boolean) => {
    const payload: Record<string, unknown> = {
      name: draft.name.trim(),
      description: draft.description,
      personality: draft.personality,
      scenario: draft.scenario,
      firstMessage: draft.firstMessage,
      alternateGreetings: draft.alternateGreetings.map((s) => s.trim()).filter(Boolean),
      messageExample: draft.messageExample,
      systemPrompt: draft.systemPrompt,
      postHistoryInstructions: draft.postHistoryInstructions,
      creatorNotes: draft.creatorNotes,
      tags: splitCsv(draft.tagsText),
    };
    const res = await callTool('rp_app_manage_asset', {
      kind: 'card',
      op: 'save',
      ...(draft.id ? { id: draft.id } : {}),
      data: payload,
    });
    if (res && !res.isError) {
      setCreatingCard(null);
      setEditingCard(null);
      if (refreshInspectorAfter && draft.id) {
        await openInspector('card', draft.id);
      }
    }
  };

  const saveLoreDraft = async () => {
    if (!editingLore) return;
    const { targetKind, targetId, draft } = editingLore;
    const scanDepthNum = draft.scanDepthText.trim() !== '' ? Number(draft.scanDepthText) : undefined;
    const data: Record<string, unknown> = {
      ...(draft.uid ? { uid: draft.uid } : {}),
      comment: draft.comment.trim() || '未命名词条',
      content: draft.content,
      keys: splitCsv(draft.keysText),
      secondaryKeys: splitCsv(draft.secondaryKeysText),
      constant: draft.constant,
      enabled: draft.enabled,
      selective: draft.selective,
      selectiveLogic: draft.selectiveLogic,
      caseSensitive: draft.caseSensitive,
      matchWholeWords: draft.matchWholeWords,
      scanDepth:
        scanDepthNum !== undefined && Number.isFinite(scanDepthNum) ? scanDepthNum : null,
      preventRecursion: draft.preventRecursion,
      excludeRecursion: draft.excludeRecursion,
      order: draft.order,
      position: draft.position,
      depth: draft.depth,
      useRegex: draft.useRegex,
    };
    const res = await callTool('rp_app_manage_asset', {
      kind: 'lore_entry',
      op: 'save',
      targetKind,
      targetId,
      ...(draft.uid ? { id: draft.uid } : {}),
      data,
    });
    if (res && !res.isError) {
      setEditingLore(null);
      await openInspector(targetKind, targetId);
    }
  };

  const deleteLoreEntry = async (
    targetKind: 'card' | 'worldbook',
    targetId: string,
    uid: string,
  ) => {
    const res = await callTool('rp_app_manage_asset', {
      kind: 'lore_entry',
      op: 'delete',
      targetKind,
      targetId,
      id: uid,
    });
    if (res && !res.isError) {
      await openInspector(targetKind, targetId);
    }
  };

  const saveModuleDraft = async () => {
    if (!editingModule) return;
    const { presetId, draft } = editingModule;
    const data: Record<string, unknown> = {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      category: draft.category.trim() || '通用规则',
      placement: draft.placement,
      radioGroup: draft.radioGroup.trim(),
      enabled: draft.enabled,
      content: draft.content,
    };
    const res = await callTool('rp_app_manage_asset', {
      kind: 'preset_module',
      op: 'save',
      targetId: presetId,
      ...(draft.id ? { id: draft.id } : {}),
      data,
    });
    if (res && !res.isError) {
      setEditingModule(null);
      await openInspector('preset', presetId);
    }
  };

  const deletePresetModule = async (presetId: string, moduleId: string) => {
    const res = await callTool('rp_app_manage_asset', {
      kind: 'preset_module',
      op: 'delete',
      targetId: presetId,
      id: moduleId,
    });
    if (res && !res.isError) {
      await openInspector('preset', presetId);
    }
  };

  // --- Upload & Export Handlers ---
  const handleUploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => /\.(png|json)$/i.test(f.name));
    if (list.length === 0) {
      showToast('仅支持上传 .png（角色卡）或 .json（角色卡 / 世界书 / 预设）文件', 'error');
      return;
    }
    for (const file of list) {
      setUploadingName(file.name);
      try {
        const base64Content = await readFileAsBase64(file);
        await callTool('rp_app_upload_asset', {
          filename: file.name,
          base64Content,
          hintKind: uploadHintKind,
          createCampaignIfCard: uploadCreateCamp,
        });
      } catch (err) {
        showToast(
          `上传 ${file.name} 失败：${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      } finally {
        setUploadingName(null);
      }
    }
  };

  const handleExportMarkdown = async (copyOnly = false) => {
    if (!camp) return;
    setExporting(true);
    try {
      const res = await callTool('rp_app_export_asset', {
        kind: 'campaign_markdown',
        includeComments: exportComments,
        includeOoc: exportOoc,
        includeArchive: exportArchive,
      });
      const sc = res?.structuredContent as ExportAssetPayload | undefined;
      if (!sc) return;
      let md = sc.content || '';
      if (!md && sc.base64Content) {
        md = new TextDecoder().decode(base64ToUint8Array(sc.base64Content));
      }
      if (!md) {
        showToast('导出的 Markdown 内容为空', 'error');
        return;
      }
      const filename = sc.filename || `${camp.name || 'campaign'}.md`;
      setLastExportedMd({ filename, content: md });
      if (copyOnly) {
        await copyText(md, `已导出并复制整局 Markdown（${md.length} 字）`);
      } else {
        const blob = new Blob([md], { type: sc.mimeType || 'text/markdown;charset=utf-8' });
        const ok = triggerBlobDownload(blob, filename);
        if (ok) {
          showToast(`已触发下载：${filename}（若环境限制下载，可点下方「一键复制」）`, 'ok');
        } else {
          await copyText(md, '浏览器拦截了下载，已自动复制 Markdown 到剪贴板');
        }
      }
    } finally {
      setExporting(false);
    }
  };

  const handleExportCardPng = async (cardId?: string) => {
    const targetId = cardId || exportCardId || camp?.cardId;
    if (!targetId) {
      showToast('请先选择要导出的角色卡', 'error');
      return;
    }
    setExporting(true);
    try {
      const res = await callTool('rp_app_export_asset', {
        kind: 'card_png',
        cardId: targetId,
      });
      const sc = res?.structuredContent as ExportAssetPayload | undefined;
      if (!sc || !sc.base64Content) {
        if (!res?.isError) showToast('未能获取导出的 PNG 数据', 'error');
        return;
      }
      const bytes = base64ToUint8Array(sc.base64Content);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: sc.mimeType || 'image/png' });
      const filename = sc.filename || `${targetId}.png`;
      const ok = triggerBlobDownload(blob, filename);
      if (ok) {
        showToast(`已导出 SillyTavern 角色卡：${filename}`, 'ok');
      } else {
        showToast('当前视图拦截了文件下载，请尝试在全屏模式或桌面端导出', 'error');
      }
    } finally {
      setExporting(false);
    }
  };

  const warnings = state.dataWarnings || [];

  const renderWarningsBanner = () =>
    warnings.length > 0 ? (
      <div className="data-warning-banner" role="alert">
        <div className="data-warning-title">
          ⚠ 检测到 {warnings.length} 条数据目录校验告警（损坏或异常的 JSON/JSONL 文件）
        </div>
        <ul className="data-warning-list">
          {warnings.map((w, idx) => (
            <li key={`${w.file}-${idx}`}>
              <span className={`tag ${w.severity === 'error' ? 'tag-danger' : 'gold'}`}>
                {w.severity === 'error' ? '错误' : '警告'}
              </span>{' '}
              <code>{w.file}</code>：{w.message}
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  // ==========================================
  // INSPECTOR VIEW (Card / Worldbook / Preset)
  // ==========================================
  if (inspector) {
    return (
      <div className="reader-column" style={{ maxWidth: readerWidthPx }}>
        {renderWarningsBanner()}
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
              style={{ width: 165 }}
            />
          </div>

          {/* CARD INSPECTOR */}
          {inspector.kind === 'card' && (() => {
            const c = inspector.data;
            const avatarUrl =
              c.avatarDataUrl ||
              state.cards.find((x) => x.id === c.id)?.avatarDataUrl ||
              (state.activeCard?.id === c.id ? state.activeCard.avatarDataUrl : null);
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
              ...(c.alternateGreetings || []).map((g, i) => ({
                key: `g${i + 1}`,
                label: `开场白 #${i + 2}`,
                text: g,
              })),
            ].filter((f) => f.text?.trim() && (!q || `${f.label}\n${f.text}`.toLowerCase().includes(q)));

            const lore = (c.embeddedLorebook || []).filter(
              (e) =>
                !q ||
                `${e.comment}\n${(e.keys || []).join(' ')}\n${e.content}`.toLowerCase().includes(q),
            );

            return (
              <>
                <div className="card-inspector-hero">
                  <AvatarThumb src={avatarUrl} name={c.name} size="lg" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row" style={{ marginBottom: 6, justifyContent: 'space-between' }}>
                      <div className="row">
                        <span className="tag">文本段落 {fields.length}</span>
                        <span className="tag">内嵌世界书 {(c.embeddedLorebook || []).length} 条</span>
                      </div>
                      <div className="row">
                        <button
                          className="btn sm primary"
                          disabled={busy}
                          onClick={() => setEditingCard(editingCard ? null : cardToDraft(c))}
                        >
                          {editingCard ? '关闭编辑' : '编辑角色卡'}
                        </button>
                        <button
                          className="btn sm"
                          disabled={busy || exporting}
                          onClick={() => handleExportCardPng(c.id)}
                          title="导出为 SillyTavern V2/V3 兼容 PNG 角色卡"
                        >
                          导出 ST PNG 卡
                        </button>
                      </div>
                    </div>
                    {c.tags?.length > 0 && (
                      <div className="row" style={{ gap: 4 }}>
                        {c.tags.map((tg, i) => (
                          <span key={i} className="tag gold">
                            {tg}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {editingCard && (
                  <CardEditorForm
                    title={`编辑角色卡：${c.name}`}
                    draft={editingCard}
                    onChange={setEditingCard}
                    onSave={() => saveCardDraft(editingCard, true)}
                    onCancel={() => setEditingCard(null)}
                    busy={busy}
                  />
                )}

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
                          <span>
                            {isCollapsed ? '▸' : '▾'} {f.label}
                          </span>
                        </button>
                        <span className="tag">{f.text.length} 字</span>
                      </div>
                      {!isCollapsed && <pre className="inspector-pre">{f.text}</pre>}
                    </div>
                  );
                })}

                <div className="row" style={{ justifyContent: 'space-between', margin: '14px 0 8px' }}>
                  <h3 style={{ margin: 0 }}>角色卡内嵌世界书（{lore.length} 条）</h3>
                  <button
                    className="btn sm primary"
                    disabled={busy}
                    onClick={() =>
                      setEditingLore({
                        targetKind: 'card',
                        targetId: c.id,
                        isNew: true,
                        draft: makeEmptyLoreDraft(),
                      })
                    }
                  >
                    + 新增内嵌词条
                  </button>
                </div>

                {editingLore &&
                  editingLore.targetKind === 'card' &&
                  editingLore.targetId === c.id && (
                    <LoreEntryForm
                      title={editingLore.isNew ? '新增内嵌词条' : `编辑词条：${editingLore.draft.comment || editingLore.draft.uid}`}
                      draft={editingLore.draft}
                      onChange={(next) => setEditingLore({ ...editingLore, draft: next })}
                      onSave={saveLoreDraft}
                      onCancel={() => setEditingLore(null)}
                      busy={busy}
                    />
                  )}

                {lore.map((entry) => {
                  const bk = `cardlore:${entry.uid}`;
                  const isCollapsed = Boolean(collapsedBlocks[bk]);
                  const delKey = `del:cardlore:${c.id}:${entry.uid}`;
                  return (
                    <div key={entry.uid} className="inspector-section">
                      <div className="inspector-section-head">
                        <button
                          className="module-card-toggle"
                          onClick={() =>
                            setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                          }
                        >
                          <span>
                            {isCollapsed ? '▸' : '▾'} {entry.comment || `词条 #${entry.uid}`}
                          </span>
                        </button>
                        <div className="row">
                          <span className={`tag ${entry.constant ? 'gold' : ''}`}>
                            {entry.constant ? '常驻' : '触发'}
                          </span>
                          {entry.useRegex && <span className="tag">Regex</span>}
                          {entry.selective && (
                            <span className="tag">{entry.selectiveLogic || 'and_any'}</span>
                          )}
                          <span className="tag">{entry.content.length} 字</span>
                          <button
                            className="btn sm"
                            disabled={busy}
                            onClick={() =>
                              setEditingLore({
                                targetKind: 'card',
                                targetId: c.id,
                                isNew: false,
                                draft: entryToLoreDraft(entry),
                              })
                            }
                          >
                            编辑
                          </button>
                          <button
                            className={`btn sm ${confirmKey === delKey ? 'danger' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              requestConfirm(delKey, () => deleteLoreEntry('card', c.id, entry.uid))
                            }
                          >
                            {confirmKey === delKey ? '确认删？' : '删除'}
                          </button>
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
                            <span key={idx} className="key-chip">
                              {k}
                            </span>
                          ))}
                          {(entry.secondaryKeys || []).map((sk, idx) => (
                            <span key={`s-${idx}`} className="key-chip secondary">
                              +{sk}
                            </span>
                          ))}
                        </div>
                      )}
                      {!isCollapsed && <pre className="inspector-pre">{entry.content}</pre>}
                    </div>
                  );
                })}
                {lore.length === 0 && (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
                    {q ? `没有匹配「${inspectorSearch}」的内嵌词条。` : '暂无内嵌世界书词条，可点击右上角「+ 新增内嵌词条」添加。'}
                  </div>
                )}
              </>
            );
          })()}

          {/* WORLDBOOK INSPECTOR */}
          {inspector.kind === 'worldbook' && (() => {
            const wb = inspector.data;
            const q = inspectorSearch.trim().toLowerCase();
            const constantCount = wb.entries.filter((e) => e.constant).length;
            const enabledCount = wb.entries.filter((e) => e.enabled).length;
            const filtered = wb.entries.filter(
              (e) =>
                !q ||
                `${e.comment}\n${(e.keys || []).join(' ')}\n${(e.secondaryKeys || []).join(' ')}\n${e.content}`
                  .toLowerCase()
                  .includes(q),
            );
            return (
              <>
                <div className="row" style={{ marginBottom: 10, justifyContent: 'space-between' }}>
                  <div className="row" style={{ fontSize: 12 }}>
                    <span className="tag">共 {wb.entries.length} 条</span>
                    <span className="tag gold">常驻 {constantCount}</span>
                    <span className="tag">触发 {wb.entries.length - constantCount}</span>
                    <span className="tag">已启用 {enabledCount}</span>
                  </div>
                  <div className="row">
                    <button
                      className="btn sm primary"
                      disabled={busy}
                      onClick={() =>
                        setEditingLore({
                          targetKind: 'worldbook',
                          targetId: wb.id,
                          isNew: true,
                          draft: makeEmptyLoreDraft(),
                        })
                      }
                    >
                      + 新增词条
                    </button>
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

                {editingLore &&
                  editingLore.targetKind === 'worldbook' &&
                  editingLore.targetId === wb.id && (
                    <LoreEntryForm
                      title={editingLore.isNew ? '新增世界书词条' : `编辑词条：${editingLore.draft.comment || editingLore.draft.uid}`}
                      draft={editingLore.draft}
                      onChange={(next) => setEditingLore({ ...editingLore, draft: next })}
                      onSave={saveLoreDraft}
                      onCancel={() => setEditingLore(null)}
                      busy={busy}
                    />
                  )}

                {filtered.map((entry) => {
                  const bk = `wb:${entry.uid}`;
                  const isCollapsed = Boolean(collapsedBlocks[bk]);
                  const delKey = `del:wb:${wb.id}:${entry.uid}`;
                  return (
                    <div key={entry.uid} className="inspector-section">
                      <div className="inspector-section-head">
                        <button
                          className="module-card-toggle"
                          onClick={() =>
                            setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                          }
                        >
                          <span>
                            {isCollapsed ? '▸' : '▾'} {entry.comment || `词条 #${entry.uid}`}
                          </span>
                        </button>
                        <div className="row">
                          <span className={`tag ${entry.constant ? 'gold' : ''}`}>
                            {entry.constant ? '常驻' : '触发'}
                          </span>
                          <span className="tag">
                            {entry.position} · #{entry.order}
                          </span>
                          {entry.useRegex && <span className="tag">Regex</span>}
                          {entry.selective && (
                            <span className="tag">{entry.selectiveLogic || 'and_any'}</span>
                          )}
                          <span className="tag">{entry.content.length} 字</span>
                          <button
                            className="btn sm"
                            disabled={busy}
                            onClick={() =>
                              setEditingLore({
                                targetKind: 'worldbook',
                                targetId: wb.id,
                                isNew: false,
                                draft: entryToLoreDraft(entry),
                              })
                            }
                          >
                            编辑
                          </button>
                          <button
                            className={`btn sm ${confirmKey === delKey ? 'danger' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              requestConfirm(delKey, () => deleteLoreEntry('worldbook', wb.id, entry.uid))
                            }
                          >
                            {confirmKey === delKey ? '确认删？' : '删除'}
                          </button>
                          <input
                            type="checkbox"
                            checked={entry.enabled}
                            disabled={busy}
                            title="启用/停用此词条"
                            onChange={(e) => toggleLoreEntry('worldbook', wb.id, entry.uid, e.target.checked)}
                          />
                        </div>
                      </div>
                      {((entry.keys && entry.keys.length > 0) ||
                        (entry.secondaryKeys && entry.secondaryKeys.length > 0)) && (
                        <div className="key-chips">
                          {entry.keys.map((k, idx) => (
                            <span key={idx} className="key-chip">
                              {k}
                            </span>
                          ))}
                          {(entry.secondaryKeys || []).map((sk, idx) => (
                            <span key={`s-${idx}`} className="key-chip secondary">
                              +{sk}
                            </span>
                          ))}
                        </div>
                      )}
                      {!isCollapsed && <pre className="inspector-pre">{entry.content}</pre>}
                    </div>
                  );
                })}
                {filtered.length === 0 && (
                  <div className="empty-state">
                    {q ? `没有匹配「${inspectorSearch}」的词条。` : '世界书暂无词条，可点击「+ 新增词条」添加。'}
                  </div>
                )}
              </>
            );
          })()}

          {/* PRESET INSPECTOR */}
          {inspector.kind === 'preset' && (() => {
            const livePreset =
              state.presets.find((p) => p.id === inspector.data.id) || state.activePreset;
            const p = inspector.data;
            const modules = livePreset && livePreset.id === p.id ? livePreset.modules : p.modules;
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
                        p.postRegex?.length ? `后处理正则：${p.postRegex.length} 条` : '',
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
                      已启用 {modules.filter((m) => m.enabled).reduce((s, m) => s + m.content.length, 0)} 字
                    </span>
                  </div>
                  <div className="row">
                    <button
                      className="btn sm primary"
                      disabled={busy}
                      onClick={() =>
                        setEditingModule({
                          presetId: p.id,
                          isNew: true,
                          draft: makeEmptyModuleDraft(),
                        })
                      }
                    >
                      + 新增模块
                    </button>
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

                {editingModule && editingModule.presetId === p.id && (
                  <ModuleEditorForm
                    title={editingModule.isNew ? '新增预设模块' : `编辑模块：${editingModule.draft.name}`}
                    draft={editingModule.draft}
                    onChange={(next) => setEditingModule({ ...editingModule, draft: next })}
                    onSave={saveModuleDraft}
                    onCancel={() => setEditingModule(null)}
                    busy={busy}
                  />
                )}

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
                          <span>
                            {isCollapsed ? '▸' : '▾'} {b.label}
                          </span>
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
                  const delKey = `del:pmod:${p.id}:${m.id}`;
                  return (
                    <div key={m.id} className="inspector-section">
                      <div className="inspector-section-head">
                        <button
                          className="module-card-toggle"
                          onClick={() =>
                            setCollapsedBlocks((prev) => ({ ...prev, [bk]: !prev[bk] }))
                          }
                        >
                          <span>
                            {isCollapsed ? '▸' : '▾'} {m.name}
                          </span>
                        </button>
                        <div className="row">
                          <span className="tag">
                            {m.category} · {m.placement === 'tail' ? '尾注' : '常驻'}
                          </span>
                          <span className="tag">{m.content.length} 字</span>
                          <button
                            className="btn sm"
                            disabled={busy}
                            onClick={() =>
                              setEditingModule({
                                presetId: p.id,
                                isNew: false,
                                draft: moduleToDraft(m),
                              })
                            }
                          >
                            编辑
                          </button>
                          <button
                            className={`btn sm ${confirmKey === delKey ? 'danger' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              requestConfirm(delKey, () => deletePresetModule(p.id, m.id))
                            }
                          >
                            {confirmKey === delKey ? '确认删？' : '删除'}
                          </button>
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
    );
  }

  // ==========================================
  // SUB-TABBED STUDIO VIEW
  // ==========================================
  const personas: UserPersonaProfile[] = state.personas || [];

  return (
    <div className="reader-column" style={{ maxWidth: readerWidthPx }}>
      {renderWarningsBanner()}

      {/* Crisp Sub-tab Pills */}
      <div className="subtab-pills" role="tablist" aria-label="设定分类">
        {(
          [
            ['campaigns', '剧目与卡'],
            ['persona', '玩家与口味'],
            ['worldbooks', '世界书'],
            ['presets', '预设模块'],
            ['io', '导入与导出'],
          ] as Array<[SetupSubTab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={subTab === key}
            className={`subtab-pill ${subTab === key ? 'active' : ''}`}
            onClick={() => setSubTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* SUB-TAB 1: 剧目与卡 */}
      {subTab === 'campaigns' && (
        <>
          {camp && (
            <div className="panel-section">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                <h3 style={{ margin: 0 }}>当前激活剧目</h3>
                <button className="btn primary sm" onClick={() => setTab('reader')}>
                  前往「阅读」→
                </button>
              </div>
              <div className="active-camp-summary">
                <AvatarThumb
                  src={state.activeCard?.avatarDataUrl}
                  name={state.activeCard?.name || camp.name}
                  size="lg"
                />
                <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, lineHeight: 1.75 }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <strong>{camp.name}</strong>
                    <button
                      className="btn sm"
                      disabled={inspectorLoading}
                      onClick={() => openInspector('card', camp.cardId)}
                    >
                      查看/编辑角色卡
                    </button>
                  </div>
                  <div className="row" style={{ gap: 5, marginTop: 4 }}>
                    <span className="tag gold">卡：{state.activeCard?.name || camp.cardId}</span>
                    {state.activeCard && (
                      <span className="tag">
                        {1 + state.activeCard.alternateGreetings.length} 个开场白
                      </span>
                    )}
                    <span className="tag">预设：{state.activePreset?.name || '未选'}</span>
                    <span className="tag">世界书 {camp.activeWorldbookIds.length} 本</span>
                    <span className="tag">玩家：{camp.userName || 'User'}</span>
                  </div>
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      主对话框逐字流式输出并自动同步右侧阅读器 · 临时 OOC 发 <code>/ooc 你的话</code> · 历史直跳发 <code>/sessions</code>
                    </span>
                  </div>
                </div>
              </div>

              {sortedBranches.length > 0 && (
                <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-main)' }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6, gap: 6 }}>
                    <button
                      type="button"
                      className="module-card-toggle"
                      style={{ flex: '0 1 auto' }}
                      onClick={() => setBranchesFolded((v) => !v)}
                    >
                      <strong style={{ fontSize: 12.5, color: 'var(--accent)' }}>
                        {branchesFolded ? '▸' : '▾'} 🌳 分支列表（{sortedBranches.length} 条）
                      </strong>
                    </button>
                    <div className="row" style={{ gap: 5 }}>
                      <div className="mode-pill" title="分支排序方式">
                        {(
                          [
                            ['recent', '最近游玩'],
                            ['tree', '树形'],
                            ['floors', '楼层'],
                          ] as const
                        ).map(([order, lbl]) => (
                          <button
                            key={order}
                            type="button"
                            disabled={busy}
                            className={branchSortOrder === order ? 'active' : ''}
                            onClick={() =>
                              callTool('rp_app_update_campaign', {
                                action: 'update_ui_config',
                                branchSortOrder: order,
                              })
                            }
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <button
                        className="btn sm"
                        disabled={busy}
                        title="本地零模型调用，直接在主对话框输出带 conversation:// 链接的分支清单"
                        onClick={() =>
                          canSendMessage
                            ? sendToChat('/sessions')
                            : copyText('/sessions', '已复制 /sessions，粘贴到左侧对话发送即可一键点击跳转')
                        }
                      >
                        {canSendMessage ? '直跳清单' : '/sessions'}
                      </button>
                    </div>
                  </div>
                  {!branchesFolded && (
                    <>
                      <div className="module-stack">
                        {displayedBranches.map((b) => {
                          const floorSpan =
                            b.firstFloor && b.lastFloor
                              ? b.firstFloor === b.lastFloor
                                ? `#${b.firstFloor}`
                                : `#${b.firstFloor}–#${b.lastFloor}`
                              : '0 楼';
                          const indentPx =
                            branchSortOrder === 'tree' ? Math.min(4, b.depth) * 14 : 0;
                          return (
                            <div
                              key={b.id}
                              className={`branch-tree-row ${b.isActive ? 'active' : ''}`}
                              style={{ marginLeft: indentPx }}
                            >
                              <div style={{ flex: 1, minWidth: 140 }}>
                                <div className="row" style={{ gap: 5 }}>
                                  {branchSortOrder === 'tree' && b.depth > 0 && (
                                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>└</span>
                                  )}
                                  <strong style={{ fontSize: 12 }}>{b.label}</strong>
                                  <span className="tag">{floorSpan}</span>
                                  {b.totalUserTurns > 0 && (
                                    <span className="tag">{b.totalUserTurns} 轮</span>
                                  )}
                                  {b.isActive && <span className="tag gold">当前视图</span>}
                                  {state.liveTurnEvent?.branchId === b.id && (
                                    <span className="tag" style={{ color: 'var(--ok, #4ade80)' }}>
                                      ● 最近发言
                                    </span>
                                  )}
                                  {branchSortOrder !== 'tree' && b.forkedFromFloor ? (
                                    <span className="tag">自 #{b.forkedFromFloor} 分叉</span>
                                  ) : null}
                                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                    {formatShortTime(b.lastActiveAt)}
                                  </span>
                                </div>
                                {b.lastSummary && (
                                  <div className="snap-preview-snippet">{b.lastSummary}</div>
                                )}
                              </div>
                              <div className="row" style={{ gap: 4 }}>
                                {!b.isActive && (
                                  <button
                                    className="btn sm"
                                    disabled={busy}
                                    title="在侧边栏切换查看此分支的剧情"
                                    onClick={() =>
                                      callTool('rp_app_update_campaign', {
                                        action: 'switch_branch',
                                        branchId: b.id,
                                      })
                                    }
                                  >
                                    切换查看
                                  </button>
                                )}
                                {b.conversationId && (
                                  <button
                                    className="btn sm"
                                    title={`复制直跳链接：conversation://${b.conversationId}`}
                                    onClick={() =>
                                      copyText(
                                        `[${camp.name} · ${b.label} (${floorSpan})](conversation://${b.conversationId})`,
                                        '已复制直跳链接，粘贴到对话即可点击跳转',
                                      )
                                    }
                                  >
                                    复制链接
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      {sortedBranches.length > 3 && (
                        <button
                          type="button"
                          className="list-expand-btn"
                          onClick={() => setShowAllBranches((v) => !v)}
                        >
                          {showAllBranches
                            ? '收起分支列表（仅看前 3 条）▴'
                            : `展开全部 ${sortedBranches.length} 条分支（还有 ${sortedBranches.length - displayedBranches.length} 条）▾`}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10, gap: 6 }}>
              <h3 style={{ margin: 0 }}>角色卡与存档剧目（{campaignsByCard.length} 张卡）</h3>
              <div className="row" style={{ gap: 6 }}>
                <div className="mode-pill" title="角色卡排序方式">
                  {(
                    [
                      ['recent', '最近游玩'],
                      ['name', '名称'],
                      ['imported', '最新导入'],
                    ] as const
                  ).map(([order, lbl]) => (
                    <button
                      key={order}
                      type="button"
                      disabled={busy}
                      className={cardSortOrder === order ? 'active' : ''}
                      onClick={() =>
                        callTool('rp_app_update_campaign', {
                          action: 'update_ui_config',
                          cardSortOrder: order,
                        })
                      }
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => setCreatingCard(creatingCard ? null : makeEmptyCardDraft())}
                >
                  {creatingCard ? '收起表单' : '+ 新建角色卡'}
                </button>
              </div>
            </div>

            {creatingCard && (
              <CardEditorForm
                title="新建原生角色卡"
                draft={creatingCard}
                onChange={setCreatingCard}
                onSave={() => saveCardDraft(creatingCard, false)}
                onCancel={() => setCreatingCard(null)}
                busy={busy}
              />
            )}

            {campaignsByCard.length > 0 ? (
              campaignsByCard.map((group) => {
                const isActiveCard = camp?.cardId === group.cardId;
                const isExpanded =
                  group.cardId in cardExpandOverrides
                    ? cardExpandOverrides[group.cardId]
                    : isActiveCard;
                const showAllRuns = Boolean(expandedRunsByCard[group.cardId]);
                const visibleRuns =
                  showAllRuns || group.runs.length <= 3
                    ? group.runs
                    : (() => {
                        const top = group.runs.slice(0, 3);
                        if (camp && !top.some((r) => r.id === camp.id)) {
                          const cur = group.runs.find((r) => r.id === camp.id);
                          if (cur) return [...top, cur];
                        }
                        return top;
                      })();

                return (
                  <div
                    key={group.cardId}
                    className={`card-group-box ${isExpanded ? '' : 'collapsed'} ${isActiveCard ? 'active-card' : ''}`}
                  >
                    <div className="card-group-head">
                      <button
                        type="button"
                        className="card-group-toggle"
                        onClick={() =>
                          setCardExpandOverrides((prev) => ({
                            ...prev,
                            [group.cardId]: !isExpanded,
                          }))
                        }
                        title={isExpanded ? '收起该角色卡的剧目列表' : '展开该角色卡的剧目列表'}
                      >
                        <span className="card-caret">{isExpanded ? '▾' : '▸'}</span>
                        <AvatarThumb src={group.avatarDataUrl} name={group.cardName} size="sm" />
                        <div className="card-group-meta">
                          <div className="row" style={{ gap: 5 }}>
                            <strong className="card-group-name">{group.cardName}</strong>
                            {isActiveCard && <span className="tag gold">当前卡</span>}
                            <span className="tag">{group.runs.length} 局</span>
                            {typeof group.greetingsCount === 'number' && group.greetingsCount > 1 && (
                              <span className="tag">{group.greetingsCount} 开场白</span>
                            )}
                            {typeof group.embeddedLoreCount === 'number' && group.embeddedLoreCount > 0 && (
                              <span className="tag">内嵌词条 {group.embeddedLoreCount}</span>
                            )}
                            {group.lastActiveAt && (
                              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                {formatShortTime(group.lastActiveAt)}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                      <div className="row" style={{ gap: 4 }}>
                        {group.cardId !== '__unknown__' && (
                          <button
                            className="btn sm"
                            disabled={inspectorLoading}
                            onClick={() => openInspector('card', group.cardId)}
                          >
                            查看卡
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
                    {isExpanded && (
                      <div className="card-run-list">
                        {visibleRuns.length > 0 ? (
                          <>
                            {visibleRuns.map((run) => {
                              const isCurrent = camp?.id === run.id;
                              return (
                                <div
                                  key={run.id}
                                  className={`card-run-row ${isCurrent ? 'active' : ''}`}
                                >
                                  <div className="row" style={{ minWidth: 0, flex: 1, gap: 6 }}>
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
                                        ? `已归档 ${run.compactionCount} 次`
                                        : `第 ${run.arcNumber} 段`}
                                    </span>
                                    {isCurrent && <span className="tag gold">当前</span>}
                                    {(run.lastActiveAt || run.updatedAt) && (
                                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                        {formatShortTime(run.lastActiveAt || run.updatedAt)}
                                      </span>
                                    )}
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
                                    {state.campaigns.length > 1 && (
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
                            })}
                            {group.runs.length > 3 && (
                              <button
                                type="button"
                                className="list-expand-btn"
                                onClick={() =>
                                  setExpandedRunsByCard((prev) => ({
                                    ...prev,
                                    [group.cardId]: !showAllRuns,
                                  }))
                                }
                              >
                                {showAllRuns
                                  ? '收起其余局数 ▴'
                                  : `展开全部 ${group.runs.length} 局（还有 ${group.runs.length - visibleRuns.length} 局）▾`}
                              </button>
                            )}
                          </>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '4px 6px' }}>
                            暂无存档，点右上角「+ 新开一局」创建。
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="empty-state" style={{ padding: '16px 0' }}>
                暂无角色卡，可点右上角「+ 新建角色卡」或前往「导入与导出」上传/导入。
              </div>
            )}
          </div>

          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>上下文压缩参数 & 导演注释</h3>
              <button
                className="btn sm primary"
                disabled={busy || !camp}
                onClick={() =>
                  callTool('rp_app_update_campaign', {
                    action: 'update',
                    authorsNote: authorsNoteDraft,
                    keepTailTurns: parsedKeepTail,
                    warnTokenK: parsedWarnK,
                  })
                }
              >
                保存注释与参数
              </button>
            </div>
            <div className="row" style={{ marginBottom: 10, gap: 10 }}>
              <label style={{ fontSize: 12 }}>
                压缩后重注最近轮数：
                <input
                  type="number"
                  min={0}
                  max={50}
                  value={keepTailInput}
                  onChange={(e) => {
                    setKeepTailInput(e.target.value);
                    const n = Number(e.target.value);
                    if (e.target.value.trim() !== '' && Number.isFinite(n)) {
                      setKeepTailDraft(Math.max(0, Math.min(50, Math.round(n))));
                    }
                  }}
                  onBlur={() => void commitContextParams()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  style={{ width: 62, marginLeft: 4 }}
                />
              </label>
              <label style={{ fontSize: 12 }}>
                提醒阈值(k)：
                <input
                  type="number"
                  min={10}
                  max={2000}
                  value={warnKInput}
                  onChange={(e) => {
                    setWarnKInput(e.target.value);
                    const n = Number(e.target.value);
                    if (e.target.value.trim() !== '' && Number.isFinite(n)) {
                      setWarnKDraft(Math.max(10, Math.min(2000, Math.round(n))));
                    }
                  }}
                  onBlur={() => void commitContextParams()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  style={{ width: 72, marginLeft: 4 }}
                />
              </label>
              {camp && (
                <button
                  type="button"
                  className={`btn sm ${contextParamsDirty ? 'primary' : ''}`}
                  disabled={busy || !contextParamsDirty}
                  onClick={() => void commitContextParams()}
                >
                  {contextParamsDirty ? '保存参数' : '已生效'}
                </button>
              )}
            </div>
            <p style={{ fontSize: 11.5, color: 'var(--text-muted)', margin: '0 0 8px' }}>
              从 <code>/</code> 菜单发送 <code>/compact</code> 压缩后，插件会自动无损重注完整角色卡、预设、常驻世界书与最近 {parsedKeepTail} 轮原文。
            </p>
            <textarea
              rows={3}
              value={authorsNoteDraft}
              onChange={(e) => setAuthorsNoteDraft(e.target.value)}
              placeholder="导演注释（Author's Note）：挂在每轮动态尾注中，用于临时微调气氛、推进方向或禁忌，不会破坏静态前缀缓存…"
            />
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-main)' }}>
              <label className="check-label" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={Boolean(state.config.enableLegacyManualCompact)}
                  onChange={(e) =>
                    callTool('rp_app_update_campaign', {
                      action: 'update_ui_config',
                      enableLegacyManualCompact: e.target.checked,
                    })
                  }
                />
                <span>启用旧版手动压缩模式（显示 <code>/rp-compact</code> 提示、按钮与手动归档区）</span>
              </label>

              {Boolean(state.config.enableLegacyManualCompact) && (
                <div style={{ marginTop: 10 }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                    <strong style={{ fontSize: 12 }}>
                      旧版手动压缩档案（<code>/rp-compact</code> 备用）
                      {state.archiveDraft && <span className="tag gold" style={{ marginLeft: 6 }}>有新草案</span>}
                    </strong>
                    {canSendMessage && camp && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy}
                        onClick={() =>
                          sendToChat(
                            '/rp-compact 请按当前预设或默认 6 维活态导演档案模板压缩当前上下文，生成草案并提交至侧边栏。',
                          )
                        }
                      >
                        生成草案
                      </button>
                    )}
                  </div>
                  <textarea
                    rows={8}
                    value={legacyArchiveDraft}
                    onChange={(e) => setLegacyArchiveDraft(e.target.value)}
                    placeholder="运行 /rp-compact 生成草案后可在此审改并归档…"
                  />
                  <div className="row" style={{ marginTop: 6, justifyContent: 'space-between' }}>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy || !camp || !legacyArchiveDraft.trim()}
                      onClick={() =>
                        callTool('rp_app_commit_archive', {
                          archiveMarkdown: legacyArchiveDraft,
                          advanceArc: false,
                          keepTailTurns: parsedKeepTail,
                          warnTokenK: parsedWarnK,
                        })
                      }
                    >
                      仅保存档案
                    </button>
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={busy || !camp || !legacyArchiveDraft.trim()}
                      onClick={() =>
                        callTool('rp_app_commit_archive', {
                          archiveMarkdown: legacyArchiveDraft,
                          advanceArc: true,
                          keepTailTurns: parsedKeepTail,
                          warnTokenK: parsedWarnK,
                        })
                      }
                    >
                      确认压缩并归档（准备新对话续接）
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* SUB-TAB 2: 玩家 Persona */}
      {subTab === 'persona' && (
        <>
          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>多 Persona 人设库（{personas.length} 个）</h3>
              <button
                className="btn sm primary"
                disabled={busy}
                onClick={() => setPersonaForm({ name: '', description: '' })}
              >
                + 新建人设
              </button>
            </div>

            {personaForm && (
              <div className="inline-editor-card">
                <div className="inline-editor-head">
                  <strong>{personaForm.id ? '编辑人设' : '新建玩家人设'}</strong>
                  <button type="button" className="icon-btn" onClick={() => setPersonaForm(null)}>
                    ×
                  </button>
                </div>
                <div className="form-grid">
                  <label className="form-field">
                    <span>人设称呼（将填充 &#123;&#123;user&#125;&#125;）*</span>
                    <input
                      type="text"
                      value={personaForm.name}
                      onChange={(e) => setPersonaForm({ ...personaForm, name: e.target.value })}
                      placeholder="例如：调查员林澈"
                    />
                  </label>
                  <label className="form-field">
                    <span>人设描述</span>
                    <textarea
                      rows={4}
                      value={personaForm.description}
                      onChange={(e) =>
                        setPersonaForm({ ...personaForm, description: e.target.value })
                      }
                      placeholder="外貌、身份、性格特点与随身物品…"
                    />
                  </label>
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setPersonaForm(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={busy || !personaForm.name.trim()}
                      onClick={async () => {
                        const res = await callTool('rp_app_manage_asset', {
                          kind: 'persona',
                          op: 'save',
                          ...(personaForm.id ? { id: personaForm.id } : {}),
                          data: {
                            ...(personaForm.id ? { id: personaForm.id } : {}),
                            name: personaForm.name.trim(),
                            description: personaForm.description,
                          },
                        });
                        if (res && !res.isError) setPersonaForm(null);
                      }}
                    >
                      保存人设
                    </button>
                  </div>
                </div>
              </div>
            )}

            {personas.length > 0 ? (
              <div className="module-stack">
                {personas.map((p) => {
                  const isApplied = camp?.personaId === p.id;
                  const delKey = `del:persona:${p.id}`;
                  return (
                    <div key={p.id} className="module-card">
                      <div className="module-card-head">
                        <div style={{ flex: 1, minWidth: 140 }}>
                          <div className="row" style={{ gap: 6 }}>
                            <strong>{p.name}</strong>
                            {isApplied && <span className="tag gold">当前剧目使用中</span>}
                            {p.updatedAt && (
                              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                {formatShortTime(p.updatedAt)}
                              </span>
                            )}
                          </div>
                          {p.description && (
                            <div className="persona-desc-preview">{p.description}</div>
                          )}
                        </div>
                        <div className="row">
                          <button
                            className={`btn sm ${isApplied ? '' : 'primary'}`}
                            disabled={busy || !camp}
                            onClick={() =>
                              callTool('rp_app_update_campaign', {
                                action: 'apply_persona',
                                personaId: p.id,
                              })
                            }
                          >
                            {isApplied ? '重新应用' : '应用到当前剧目'}
                          </button>
                          <button
                            className="btn sm"
                            disabled={busy}
                            onClick={() =>
                              setPersonaForm({
                                id: p.id,
                                name: p.name,
                                description: p.description,
                              })
                            }
                          >
                            编辑
                          </button>
                          <button
                            className={`btn sm ${confirmKey === delKey ? 'danger' : ''}`}
                            disabled={busy}
                            onClick={() =>
                              requestConfirm(delKey, () =>
                                callTool('rp_app_manage_asset', {
                                  kind: 'persona',
                                  op: 'delete',
                                  id: p.id,
                                }),
                              )
                            }
                          >
                            {confirmKey === delKey ? '确认删？' : '删除'}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
                暂无已保存的人设档案，点右上角「+ 新建人设」创建后可在不同剧目间一键切换复用。
              </div>
            )}
          </div>

          <div className="panel-section">
            <h3>当前剧目直改（&#123;&#123;user&#125;&#125; 与人设描述）</h3>
            <div className="row" style={{ marginBottom: 10 }}>
              <input
                type="text"
                value={userNameDraft}
                onChange={(e) => setUserNameDraft(e.target.value)}
                placeholder="玩家称呼 {{user}}"
                style={{ width: 170 }}
              />
              <button
                className="btn sm primary"
                disabled={busy || !camp}
                onClick={() =>
                  callTool('rp_app_update_campaign', {
                    action: 'update',
                    userName: userNameDraft,
                    userPersona: userPersonaDraft,
                  })
                }
              >
                保存到当前剧目
              </button>
              <button
                className="btn sm"
                disabled={busy || !userNameDraft.trim()}
                title="将当前填写的称呼与描述存为可复用的人设库条目"
                onClick={() =>
                  callTool('rp_app_manage_asset', {
                    kind: 'persona',
                    op: 'save',
                    data: {
                      name: userNameDraft.trim(),
                      description: userPersonaDraft,
                    },
                  })
                }
              >
                另存到人设库
              </button>
            </div>
            <textarea
              rows={4}
              value={userPersonaDraft}
              onChange={(e) => setUserPersonaDraft(e.target.value)}
              placeholder="玩家人设描述（写入 SessionStart 静态段）"
            />
          </div>

          {/* Player Taste Anchors (moved here from retired manual ArchiveTab) */}
          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>🎯 玩家口味锚点（taste-anchors.md）</h3>
              <div className="mode-pill" role="tablist" aria-label="口味锚点作用域">
                <button
                  type="button"
                  className={tasteScope === 'campaign' ? 'active' : ''}
                  onClick={() => setTasteScope('campaign')}
                >
                  本剧目专属
                </button>
                <button
                  type="button"
                  className={tasteScope === 'global' ? 'active' : ''}
                  onClick={() => setTasteScope('global')}
                >
                  全局共用
                </button>
              </div>
            </div>

            <label
              className="row"
              style={{ fontSize: 12.5, marginBottom: 10, cursor: camp ? 'pointer' : 'default' }}
            >
              <input
                type="checkbox"
                disabled={busy || !camp}
                checked={camp ? camp.injectTasteAnchors !== false : true}
                onChange={(e) =>
                  callTool('rp_app_update_campaign', {
                    action: 'update',
                    injectTasteAnchors: e.target.checked,
                  })
                }
              />
              <span>开局及压缩重注时自动注入（静态前缀缓存）</span>
            </label>

            <textarea
              rows={6}
              value={activeTasteDraft}
              onChange={(e) => setActiveTasteDraft(e.target.value)}
              placeholder={
                tasteScope === 'campaign'
                  ? '记录本剧目的专属文风偏好、节奏要求、人物性格锚点与避雷项…'
                  : '记录跨所有剧目通用的写作风格偏好、视角要求与全局禁忌…'
              }
            />

            <div className="row" style={{ marginTop: 8, justifyContent: 'space-between' }}>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                提示：也可切到 <code>rp-studio-editor</code> 基于标星楼层提炼偏好。
              </span>
              <div className="row">
                {canSendMessage && camp && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    title="让当前或编辑助手根据标星楼层提炼口味锚点"
                    onClick={() =>
                      sendToChat(
                        '/extract-taste 请结合当前剧目里已标星（★）的楼层与我的近期反馈，提炼玩家口味锚点草案（文风偏好、互动节奏、人物红线），方便我审阅后保存到 taste-anchors.md。',
                      )
                    }
                  >
                    ✦ 提炼口味锚点
                  </button>
                )}
                <button
                  className="btn primary sm"
                  disabled={busy || (tasteScope === 'campaign' && !camp)}
                  onClick={() =>
                    callTool('rp_app_archive_ops', {
                      action: 'save_taste',
                      scope: tasteScope,
                      markdown: activeTasteDraft,
                    })
                  }
                >
                  保存锚点
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* SUB-TAB 3: 世界书 */}
      {subTab === 'worldbooks' && (
        <>
          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>
                世界书管理{' '}
                {camp && <span className="tag gold">已挂载 {camp.activeWorldbookIds.length} 本</span>}
              </h3>
              <button
                className="btn sm primary"
                disabled={busy}
                onClick={() => setCreatingWbName(creatingWbName !== null ? null : '')}
              >
                {creatingWbName !== null ? '取消' : '+ 新建世界书'}
              </button>
            </div>

            {creatingWbName !== null && (
              <div className="inline-editor-card">
                <div className="row">
                  <input
                    type="text"
                    value={creatingWbName}
                    onChange={(e) => setCreatingWbName(e.target.value)}
                    placeholder="输入新世界书名称…"
                    style={{ flex: 1, minWidth: 160 }}
                  />
                  <button
                    className="btn sm primary"
                    disabled={busy || !creatingWbName.trim()}
                    onClick={async () => {
                      const res = await callTool('rp_app_manage_asset', {
                        kind: 'worldbook',
                        op: 'save',
                        data: { name: creatingWbName.trim(), entries: [] },
                      });
                      if (res && !res.isError) setCreatingWbName(null);
                    }}
                  >
                    创建
                  </button>
                </div>
              </div>
            )}

            {state.worldbooks.length > 0 ? (
              <div className="module-stack">
                {state.worldbooks.map((w) => {
                  const attached = Boolean(camp && camp.activeWorldbookIds.includes(w.id));
                  return (
                    <div key={w.id} className="module-card">
                      <div className="module-card-head">
                        <span style={{ minWidth: 0, flex: 1 }}>
                          <strong>{w.name}</strong>
                          <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>
                            {w.entryCount} 条词条 · {attached ? '已挂载到当前剧目' : '未挂载'}
                          </span>
                        </span>
                        <div className="row">
                          <button
                            className="btn sm"
                            disabled={inspectorLoading}
                            onClick={() => openInspector('worldbook', w.id)}
                          >
                            查看/编辑词条
                          </button>
                          <button
                            className={`btn sm ${confirmKey === `wb:${w.id}` ? 'danger' : ''}`}
                            disabled={busy}
                            title="仅删除 AgyTavern 内副本，不影响 SillyTavern 原文件"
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
                          {camp && (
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
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
                暂无外挂世界书（角色卡内嵌词条会自动生效）。可点「+ 新建世界书」或前往「导入与导出」导入。
              </div>
            )}
          </div>

          <div className="panel-section">
            <h3>当前剧目世界书扫描与递归设置</h3>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
              控制动态关键词触发的回溯窗口与递归触发层数（支持 SillyTavern 4 路次关键词逻辑与正则词条）。
            </p>
            <div className="form-row-2" style={{ marginBottom: 10 }}>
              <label className="form-field">
                <span>扫描深度 loreScanDepth（0–20，默认 3）</span>
                <input
                  type="number"
                  min={0}
                  max={20}
                  value={loreScanDepthDraft}
                  onChange={(e) =>
                    setLoreScanDepthDraft(Math.max(0, Math.min(20, Number(e.target.value) || 0)))
                  }
                />
              </label>
              <label className="form-field">
                <span>最大递归层数 loreMaxRecursion（0–5，默认 2）</span>
                <input
                  type="number"
                  min={0}
                  max={5}
                  value={loreMaxRecDraft}
                  onChange={(e) =>
                    setLoreMaxRecDraft(Math.max(0, Math.min(5, Number(e.target.value) || 0)))
                  }
                />
              </label>
            </div>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <button
                className="btn sm primary"
                disabled={busy || !camp}
                onClick={() =>
                  callTool('rp_app_update_campaign', {
                    action: 'update',
                    loreScanDepth: loreScanDepthDraft,
                    loreMaxRecursion: loreMaxRecDraft,
                  })
                }
              >
                保存扫描设置
              </button>
              <label className="check-label" style={{ fontSize: 12 }}>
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
                <span>在主对话框回显每轮触发的世界书词条（默认关闭）</span>
              </label>
            </div>
          </div>
        </>
      )}

      {/* SUB-TAB 4: 预设模块 */}
      {subTab === 'presets' && (
        <div className="panel-section">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>预设与可开关模块</h3>
            <button
              className="btn sm primary"
              disabled={busy}
              onClick={() =>
                setCreatingPreset(
                  creatingPreset ? null : { name: '', personaRolePrompt: '', commentLabel: '' },
                )
              }
            >
              {creatingPreset ? '取消' : '+ 新建预设'}
            </button>
          </div>

          {creatingPreset && (
            <div className="inline-editor-card">
              <div className="inline-editor-head">
                <strong>新建原生预设</strong>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setCreatingPreset(null)}
                >
                  ×
                </button>
              </div>
              <div className="form-grid">
                <div className="form-row-2">
                  <label className="form-field">
                    <span>预设名称 *</span>
                    <input
                      type="text"
                      value={creatingPreset.name}
                      onChange={(e) =>
                        setCreatingPreset({ ...creatingPreset, name: e.target.value })
                      }
                      placeholder="例如：冷峻推理剧场预设"
                    />
                  </label>
                  <label className="form-field">
                    <span>备注框标题（可选）</span>
                    <input
                      type="text"
                      value={creatingPreset.commentLabel}
                      onChange={(e) =>
                        setCreatingPreset({ ...creatingPreset, commentLabel: e.target.value })
                      }
                      placeholder="默认：💬 导演备注"
                    />
                  </label>
                </div>
                <label className="form-field">
                  <span>导演总纲 (personaRolePrompt)</span>
                  <textarea
                    rows={3}
                    value={creatingPreset.personaRolePrompt}
                    onChange={(e) =>
                      setCreatingPreset({
                        ...creatingPreset,
                        personaRolePrompt: e.target.value,
                      })
                    }
                    placeholder="填写核心叙事身份与总规则…"
                  />
                </label>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setCreatingPreset(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy || !creatingPreset.name.trim()}
                    onClick={async () => {
                      const res = await callTool('rp_app_manage_asset', {
                        kind: 'preset',
                        op: 'save',
                        data: {
                          name: creatingPreset.name.trim(),
                          ...(creatingPreset.personaRolePrompt.trim()
                            ? { personaRolePrompt: creatingPreset.personaRolePrompt.trim() }
                            : {}),
                          ...(creatingPreset.commentLabel.trim()
                            ? { commentLabel: creatingPreset.commentLabel.trim() }
                            : {}),
                          modules: [],
                        },
                      });
                      if (res && !res.isError) setCreatingPreset(null);
                    }}
                  >
                    创建预设
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Preset selector bar */}
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
            <div className="row" style={{ flex: 1, minWidth: 160 }}>
              {state.presets.length > 0 ? (
                <select
                  disabled={busy}
                  value={state.activePreset?.id || ''}
                  style={{ flex: 1, minWidth: 150, maxWidth: 280 }}
                  onChange={(e) => {
                    if (e.target.value) {
                      callTool('rp_app_update_campaign', {
                        action: 'switch_preset',
                        presetId: e.target.value,
                      });
                    }
                  }}
                >
                  {state.presets.map((pr) => (
                    <option key={pr.id} value={pr.id}>
                      {pr.name}（{pr.modules.filter((m) => m.enabled).length}/{pr.modules.length}）
                    </option>
                  ))}
                </select>
              ) : (
                <span style={{ color: 'var(--text-muted)' }}>暂无预设</span>
              )}
              {state.activePreset?.processorFile && (
                <span className="tag gold" title={`伴生脚本：${state.activePreset.processorFile}`}>
                  ⚙ 含处理器
                </span>
              )}
            </div>
            {state.activePreset && (
              <div className="row">
                <button
                  className="btn sm"
                  disabled={inspectorLoading}
                  onClick={() => openInspector('preset', state.activePreset?.id)}
                >
                  全文 / 增改模块
                </button>
                {state.presets.length > 1 && (
                  <button
                    className={`btn sm ${confirmKey === `preset:${state.activePreset.id}` ? 'danger' : ''}`}
                    disabled={busy}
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

          {state.activePreset && (
            <>
              <div className="row" style={{ marginBottom: 10 }}>
                <input
                  type="text"
                  value={moduleSearch}
                  onChange={(e) => setModuleSearch(e.target.value)}
                  placeholder="搜索模块名称、分类或正文关键词…"
                  style={{ flex: 1 }}
                />
                {moduleSearch && (
                  <button className="btn sm" onClick={() => setModuleSearch('')}>
                    清空
                  </button>
                )}
              </div>

              {groupedPresetModules.length > 0 ? (
                <div className="module-stack">
                  {groupedPresetModules.map((group) => {
                    const isCatCollapsed = Boolean(collapsedCategories[group.category]);
                    return (
                      <div key={group.category} className="cat-group-box">
                        <button
                          type="button"
                          className="cat-group-head"
                          onClick={() =>
                            setCollapsedCategories((prev) => ({
                              ...prev,
                              [group.category]: !prev[group.category],
                            }))
                          }
                        >
                          <span>
                            {isCatCollapsed ? '▸' : '▾'} <strong>{group.category}</strong>
                          </span>
                          <span className="tag gold">
                            {group.category} ({group.enabledCount}/{group.totalCount})
                          </span>
                        </button>
                        {!isCatCollapsed && (
                          <div className="cat-group-body">
                            {group.items.map((m) => {
                              const isOpen = Boolean(expandedModules[m.id]);
                              return (
                                <div key={m.id} className="module-card">
                                  <div className="module-card-head">
                                    <button
                                      className="module-card-toggle"
                                      onClick={() =>
                                        setExpandedModules((prev) => ({
                                          ...prev,
                                          [m.id]: !prev[m.id],
                                        }))
                                      }
                                      title="点击展开/收起模块完整内容"
                                    >
                                      <span>{isOpen ? '▾' : '▸'}</span>
                                      <span>
                                        <strong>{m.name}</strong>
                                        <span
                                          style={{
                                            display: 'block',
                                            fontSize: 11,
                                            color: 'var(--text-muted)',
                                          }}
                                        >
                                          {m.radioGroup ? `单选互斥(${m.radioGroup}) · ` : ''}
                                          {m.placement === 'tail' ? '尾注' : '常驻'} ·{' '}
                                          {m.content.length} 字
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
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="empty-state" style={{ padding: '16px 0' }}>
                  {moduleSearch
                    ? `没有匹配「${moduleSearch}」的预设模块。`
                    : '该预设暂无可开关模块，可点右上角「全文 / 增改模块」添加。'}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* SUB-TAB 5: 导入与导出 */}
      {subTab === 'io' && (
        <>
          {/* Browser Drag-and-Drop Upload Zone */}
          <div className="panel-section">
            <h3>📤 本地文件拖拽上传（.png / .json）</h3>
            <div className="row" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
              <label className="row" style={{ fontSize: 12 }}>
                类型识别：
                <select
                  value={uploadHintKind}
                  onChange={(e) =>
                    setUploadHintKind(
                      e.target.value as 'auto' | 'card' | 'worldbook' | 'preset',
                    )
                  }
                  style={{ padding: '3px 7px', fontSize: 12 }}
                >
                  <option value="auto">自动识别</option>
                  <option value="card">角色卡 (PNG/JSON)</option>
                  <option value="worldbook">世界书 (JSON)</option>
                  <option value="preset">预设 (JSON)</option>
                </select>
              </label>
              <label className="check-label" style={{ fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={uploadCreateCamp}
                  onChange={(e) => setUploadCreateCamp(e.target.checked)}
                />
                上传角色卡时自动开新局
              </label>
            </div>

            <div
              className={`upload-dropzone ${dragOver ? 'drag-over' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragOver(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                  handleUploadFiles(e.dataTransfer.files);
                }
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".png,.json"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    handleUploadFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
              <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--accent)' }}>
                {uploadingName ? `正在上传解析：${uploadingName}…` : '拖拽 .png / .json 到此处，或点击选择文件'}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                支持 SillyTavern V2/V3 PNG 角色卡（自动保留立绘与内嵌世界书）、JSON 角色卡、世界书与预设
              </div>
            </div>
          </div>

          {/* Export Panel */}
          <div className="panel-section">
            <h3>📦 导出小说与角色卡</h3>

            <div className="export-block">
              <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 6 }}>
                1. 导出整局 Markdown 小说
              </div>
              <div className="row" style={{ gap: 12, marginBottom: 8 }}>
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={exportComments}
                    onChange={(e) => setExportComments(e.target.checked)}
                  />
                  包含导演备注
                </label>
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={exportOoc}
                    onChange={(e) => setExportOoc(e.target.checked)}
                  />
                  包含 OOC 楼层
                </label>
                {(Boolean(state.archive?.trim()) || Boolean(state.config.enableLegacyManualCompact)) && (
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={exportArchive}
                      onChange={(e) => setExportArchive(e.target.checked)}
                    />
                    附带归档档案
                  </label>
                )}
              </div>
              <div className="row">
                <button
                  className="btn sm primary"
                  disabled={busy || exporting || !camp}
                  onClick={() => handleExportMarkdown(false)}
                >
                  {exporting ? '生成中…' : '导出整局 Markdown 小说 (.md)'}
                </button>
                <button
                  className="btn sm"
                  disabled={busy || exporting || !camp}
                  onClick={() => handleExportMarkdown(true)}
                  title="导出全文并直接复制到剪贴板（适合 iframe 限制下载时使用）"
                >
                  导出并复制全文
                </button>
              </div>
              {lastExportedMd && (
                <div className="row" style={{ marginTop: 8, fontSize: 11.5, color: 'var(--text-muted)' }}>
                  <span>
                    已就绪：<code>{lastExportedMd.filename}</code>（{lastExportedMd.content.length} 字）
                  </span>
                  <button
                    className="btn sm"
                    onClick={() => copyText(lastExportedMd.content, '已复制 Markdown 全文')}
                  >
                    一键复制备份
                  </button>
                </div>
              )}
            </div>

            <div className="export-block" style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 6 }}>
                2. 导出 SillyTavern 角色卡（V2/V3 兼容 PNG）
              </div>
              <div className="row">
                <select
                  value={exportCardId}
                  onChange={(e) => setExportCardId(e.target.value)}
                  disabled={state.cards.length === 0}
                  style={{ flex: 1, minWidth: 140, maxWidth: 260 }}
                >
                  {state.cards.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <button
                  className="btn sm primary"
                  disabled={busy || exporting || !exportCardId}
                  onClick={() => handleExportCardPng(exportCardId)}
                >
                  导出当前角色卡 (.png)
                </button>
              </div>
            </div>
          </div>

          {/* Read-only SillyTavern Catalog */}
          <div className="panel-section">
            <h3>从 SillyTavern 一键只读导入（{state.stCatalog?.stRoot || '未挂载'}）</h3>
            {state.stCatalog?.stRoot ? (
              <>
                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                  预设（OpenAI Settings）：简单预设可一键导入；含 EJS / 复杂脚本的预设建议切到{' '}
                  <code>rp-studio-editor</code> 运行 <code>/port-preset</code> 精译移植
                </p>
                <div className="import-list" style={{ marginBottom: 12 }}>
                  {state.stCatalog.presets.map((p) => (
                    <div key={p.relPath} className="import-row">
                      <span>{p.name}</span>
                      <button
                        className="btn sm"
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
                          {c.name} {isActive && <span className="tag gold">✓ 当前激活</span>}
                        </span>
                        <button
                          className="btn sm"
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
                          {w.name} {isMounted && <span className="tag gold">✓ 已挂载</span>}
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
        </>
      )}
    </div>
  );
};
