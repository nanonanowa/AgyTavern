import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AppearanceTab } from './AppearanceTab';
import { CgSettingsTab } from './CgSettingsTab';
import {
  base64ToUint8Array,
  formatBranchLabel,
  formatShortTime,
  triggerBlobDownload,
  type CallToolFn,
  type CopyTextFn,
  type FullCardAsset,
  type FullPresetAsset,
  type FullWorldbookAsset,
  type InspectorState,
  type LorebookEntry,
  type McpToolResult,
  type PresetModule,
  type RequestConfirmFn,
  type SelectiveLogic,
  type SendToChatFn,
  type SettingsSubTab,
  type ShowToastFn,
  type StudioState,
  type TabKey,
  type UpdateCheckInfo,
  type UserPersonaProfile,
} from './ui-types';

export interface SetupTabProps {
  state: StudioState;
  activeTab: Exclude<TabKey, 'reader'>;
  settingsSubTab: SettingsSubTab;
  setSettingsSubTab: (val: SettingsSubTab) => void;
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
  canBindCurrentChat: boolean;
  canSwitchConversation: boolean;
  canOpenFile: boolean;
  isSidecarMode: boolean;
  openConversation: (conversationId: string) => void;
  openFile: (fileUri: string) => void;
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
  updateInfo: UpdateCheckInfo | null;
  checkingUpdate: boolean;
  applyingUpdate: boolean;
  onCheckUpdate: () => void;
  onApplyUpdate: () => void;
  runCgAction: (payload: Record<string, unknown>) => Promise<McpToolResult | null>;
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
  createCampaign?: boolean;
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
  kind?:
    | 'campaign_markdown'
    | 'novel_txt'
    | 'novel_md'
    | 'novel_html'
    | 'st_chat_jsonl'
    | 'campaign_bundle'
    | 'card_png'
    | 'card_json'
    | 'worldbook_json'
    | 'preset_native_json'
    | 'preset_st_json';
  filename?: string;
  mimeType?: string;
  content?: string;
  base64Content?: string;
  savedPath?: string;
  savedFileUri?: string;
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
          常驻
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
              <span>次关键词条件</span>
              <select
                value={draft.selectiveLogic}
                onChange={(e) =>
                  onChange({ ...draft, selectiveLogic: e.target.value as SelectiveLogic })
                }
              >
                <option value="and_any">命中任一次关键词</option>
                <option value="and_all">同时命中全部次关键词</option>
                <option value="not_any">不能出现任一次关键词</option>
                <option value="not_all">不能同时出现全部次关键词</option>
              </select>
            </label>
            <label className="form-field">
              <span>注入位置</span>
              <select
                value={draft.position}
                onChange={(e) =>
                  onChange({
                    ...draft,
                    position: e.target.value as 'before_char' | 'after_char' | 'in_chat',
                  })
                }
              >
                <option value="before_char">角色设定之前</option>
                <option value="after_char">角色设定之后</option>
                <option value="in_chat">穿插在近期对话内</option>
              </select>
            </label>
          </div>

          <div className="form-row-3">
            <label className="form-field">
              <span>排序权重（越大越靠后）</span>
              <input
                type="number"
                value={draft.order}
                onChange={(e) => onChange({ ...draft, order: Number(e.target.value) || 0 })}
              />
            </label>
            <label className="form-field">
              <span>插入深度</span>
              <input
                type="number"
                min={0}
                max={99}
                value={draft.depth}
                onChange={(e) => onChange({ ...draft, depth: Number(e.target.value) || 0 })}
              />
            </label>
            <label className="form-field">
              <span>单独扫描轮数</span>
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
        <span>开场白 #1</span>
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
        <div className="row">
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
          <span>分类</span>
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
            <option value="system">常驻系统段</option>
            <option value="tail">每轮尾注</option>
          </select>
        </label>
        <label className="form-field">
          <span>单选互斥组（可选）</span>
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
  activeTab,
  settingsSubTab,
  setSettingsSubTab,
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
  canBindCurrentChat,
  canSwitchConversation,
  canOpenFile,
  isSidecarMode,
  openConversation,
  openFile,
  sendToChat,
  callTool,
  openInspector,
  toggleLoreEntry,
  requestConfirm,
  copyText,
  showToast,
  setTab,
  readerWidthPx,
  updateInfo,
  checkingUpdate,
  applyingUpdate,
  onCheckUpdate,
  onApplyUpdate,
  runCgAction,
}) => {
  const camp = state.activeCampaign;
  const effectiveSection = activeTab === 'settings' ? settingsSubTab : activeTab;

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
  const [editingPresetMeta, setEditingPresetMeta] = useState<{
    id: string;
    name: string;
    commentLabel: string;
    personaRolePrompt: string;
    outputContractTheater: string;
    outputContractChat: string;
    compactionTemplate: string;
  } | null>(null);
  const [renamingCamp, setRenamingCamp] = useState<string | null>(null);
  const [renamingBranch, setRenamingBranch] = useState<{ id: string; label: string } | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  const inlineEditorScrollRef = useRef<HTMLDivElement | null>(null);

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
  const [tasteScope, setTasteScope] = useState<'campaign' | 'card_preset' | 'card' | 'global'>(
    'campaign',
  );
  const [campaignTasteDraft, setCampaignTasteDraft] = useState(state.tasteAnchors?.campaign || '');
  const [cardTasteDraft, setCardTasteDraft] = useState(state.tasteAnchors?.card || '');
  const [tastePresetTargetId, setTastePresetTargetId] = useState(
    state.tasteAnchors?.presetId || state.activePreset?.id || '',
  );
  const [cardPresetTasteDraft, setCardPresetTasteDraft] = useState(
    state.tasteAnchors?.cardPreset || '',
  );
  const [globalTasteDraft, setGlobalTasteDraft] = useState(state.tasteAnchors?.global || '');

  // Compact list fold & expand states (branches + character cards + per-card runs)
  const [branchesFolded, setBranchesFolded] = useState(false);
  const [showAllBranches, setShowAllBranches] = useState(false);
  const [cardExpandOverrides, setCardExpandOverrides] = useState<Record<string, boolean>>({});
  const [expandedRunsByCard, setExpandedRunsByCard] = useState<Record<string, boolean>>({});
  const [pendingCardDeleteId, setPendingCardDeleteId] = useState<string | null>(null);

  // Context rehydration tail & warning threshold inputs (used by native /compact + meter)
  const [keepTailInput, setKeepTailInput] = useState(String(keepTailDraft));
  const [warnKInput, setWarnKInput] = useState(String(warnKDraft));
  const savedStopLimit =
    typeof state.config.stopContinuationLimit === 'number' &&
    Number.isFinite(state.config.stopContinuationLimit)
      ? Math.max(0, Math.min(20, Math.round(state.config.stopContinuationLimit)))
      : 6;
  const [stopLimitInput, setStopLimitInput] = useState(String(savedStopLimit));

  useEffect(() => {
    setStopLimitInput(String(savedStopLimit));
  }, [savedStopLimit]);

  const commitStopLimit = () => {
    const raw = stopLimitInput.trim();
    const n = raw === '' ? savedStopLimit : Number(raw);
    const clamped = Number.isFinite(n) ? Math.max(0, Math.min(20, Math.round(n))) : savedStopLimit;
    setStopLimitInput(String(clamped));
    if (clamped !== savedStopLimit) {
      void callTool('rp_app_update_campaign', {
        action: 'update_ui_config',
        stopContinuationLimit: clamped,
      });
    }
  };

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
    setCardTasteDraft(state.tasteAnchors?.card || '');
  }, [state.tasteAnchors?.cardId, state.tasteAnchors?.card]);

  useEffect(() => {
    const nextPresetId = state.tasteAnchors?.presetId || state.activePreset?.id || '';
    setTastePresetTargetId(nextPresetId);
  }, [camp?.id, state.tasteAnchors?.cardId, state.tasteAnchors?.presetId, state.activePreset?.id]);

  const cardPresetServerContent = tastePresetTargetId
    ? state.tasteAnchors?.cardPresetMap?.[tastePresetTargetId] || ''
    : state.tasteAnchors?.cardPreset || '';

  useEffect(() => {
    setCardPresetTasteDraft(cardPresetServerContent);
  }, [state.tasteAnchors?.cardId, tastePresetTargetId, cardPresetServerContent]);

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
      (parsedKeepTail !== (camp.keepTailTurns ?? 5) ||
        parsedWarnK !== (camp.warnTokenK ?? 300)),
  );

  const commitContextParams = async (nextKeepTail = parsedKeepTail, nextWarnK = parsedWarnK) => {
    setKeepTailDraft(nextKeepTail);
    setWarnKDraft(nextWarnK);
    setKeepTailInput(String(nextKeepTail));
    setWarnKInput(String(nextWarnK));
    if (!camp) return;
    if (
      nextKeepTail === (camp.keepTailTurns ?? 5) &&
      nextWarnK === (camp.warnTokenK ?? 300)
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

  const activeTasteDraft =
    tasteScope === 'campaign'
      ? campaignTasteDraft
      : tasteScope === 'card'
        ? cardTasteDraft
        : tasteScope === 'card_preset'
          ? cardPresetTasteDraft
          : globalTasteDraft;
  const setActiveTasteDraft = (val: string) => {
    if (tasteScope === 'campaign') setCampaignTasteDraft(val);
    else if (tasteScope === 'card') setCardTasteDraft(val);
    else if (tasteScope === 'card_preset') setCardPresetTasteDraft(val);
    else setGlobalTasteDraft(val);
  };
  const tasteCardId = state.tasteAnchors?.cardId || camp?.cardId || '';
  const tasteCardName =
    state.tasteAnchors?.cardName || state.activeCard?.name || tasteCardId || '未绑定角色卡';
  const tastePresetTargetName =
    state.presets.find((p) => p.id === tastePresetTargetId)?.name ||
    state.tasteAnchors?.presetName ||
    tastePresetTargetId ||
    '未选择预设';
  const cardPresetMap = state.tasteAnchors?.cardPresetMap || {};
  const activeTasteLayersSummary = [
    state.tasteAnchors?.global?.trim() ? `全局(${state.tasteAnchors.global.trim().length}字)` : '',
    state.tasteAnchors?.card?.trim() ? `角色卡(${state.tasteAnchors.card.trim().length}字)` : '',
    state.tasteAnchors?.cardPreset?.trim()
      ? `卡×预设(${state.tasteAnchors.cardPreset.trim().length}字)`
      : '',
    state.tasteAnchors?.campaign?.trim()
      ? `本剧目(${state.tasteAnchors.campaign.trim().length}字)`
      : '',
  ].filter(Boolean);

  // Upload & Export state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploadHintKind, setUploadHintKind] = useState<
    'auto' | 'card' | 'worldbook' | 'preset' | 'chat' | 'bundle'
  >('auto');
  const [uploadingName, setUploadingName] = useState<string | null>(null);

  const [exportComments, setExportComments] = useState(true);
  const [exportOoc, setExportOoc] = useState(false);
  const [exportArchive, setExportArchive] = useState(true);
  const [novelIncludeUser, setNovelIncludeUser] = useState(false);
  const [novelChapterSize, setNovelChapterSize] = useState(8);
  const [exportCardId, setExportCardId] = useState<string>(camp?.cardId || state.cards[0]?.id || '');
  const [exportWbId, setExportWbId] = useState<string>(state.worldbooks[0]?.id || '');
  const [exportPresetId, setExportPresetId] = useState<string>(
    state.activePreset?.id || state.presets[0]?.id || '',
  );
  const [exporting, setExporting] = useState(false);
  const [lastExported, setLastExported] = useState<{
    filename: string;
    content?: string;
    savedPath?: string;
    savedFileUri?: string;
  } | null>(null);

  // Sync campaign-scoped drafts when switching campaigns (never clobber manual export dropdown choice!)
  useEffect(() => {
    setLoreScanDepthDraft(camp?.loreScanDepth ?? 3);
    setLoreMaxRecDraft(camp?.loreMaxRecursion ?? 2);
    if (camp?.cardId) {
      setExportCardId(camp.cardId);
    }
  }, [camp?.id, camp?.cardId, camp?.loreScanDepth, camp?.loreMaxRecursion]);

  // Fallback-fill export selectors only when empty or pointing to a deleted asset
  useEffect(() => {
    if ((!exportCardId || !state.cards.some((c) => c.id === exportCardId)) && state.cards[0]?.id) {
      setExportCardId(camp?.cardId || state.cards[0].id);
    }
    if ((!exportWbId || !state.worldbooks.some((w) => w.id === exportWbId)) && state.worldbooks[0]?.id) {
      setExportWbId(state.worldbooks[0].id);
    }
    if (
      (!exportPresetId || !state.presets.some((p) => p.id === exportPresetId)) &&
      (state.activePreset?.id || state.presets[0]?.id)
    ) {
      setExportPresetId(state.activePreset?.id || state.presets[0].id);
    }
  }, [
    camp?.cardId,
    state.cards,
    state.worldbooks,
    state.presets,
    state.activePreset?.id,
    exportCardId,
    exportWbId,
    exportPresetId,
  ]);

  // Clear inline inspector edit modals when switching inspector target
  useEffect(() => {
    setEditingCard(null);
    setEditingLore(null);
    setEditingModule(null);
    setEditingPresetMeta(null);
  }, [inspector?.kind, inspector?.data.id]);

  // Smoothly scroll inline lore/module editor into view when opened in long lists
  useEffect(() => {
    if (editingLore || editingModule || editingPresetMeta) {
      window.requestAnimationFrame(() => {
        inlineEditorScrollRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  }, [editingLore?.draft.uid, editingLore?.isNew, editingModule?.draft.id, editingModule?.isNew, editingPresetMeta?.id]);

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
        cardExists: boolean;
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
        cardExists: true,
        avatarDataUrl: c.avatarDataUrl,
        greetingsCount: c.greetingsCount,
        embeddedLoreCount: c.embeddedLoreCount,
        importedAt: c.importedAt || '',
        lastActiveAt: '',
        runs: [],
      });
    }
    for (const run of state.campaigns || []) {
      const cid = run.cardId && cardMap.has(run.cardId) ? run.cardId : '__orphan__';
      if (!cardMap.has(cid)) {
        cardMap.set(cid, {
          cardId: '__orphan__',
          cardName: '原卡已删的历史存档',
          cardExists: false,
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
      if (a.cardExists !== b.cardExists) return a.cardExists ? -1 : 1;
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
    const list = Array.from(files).filter((f) => /\.(png|json|jsonl|txt)$/i.test(f.name));
    if (list.length === 0) {
      showToast('仅支持 .png、.json 或 .jsonl 文件', 'error');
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
          createCampaignIfCard: false,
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

  const handleExportTextAsset = async (
    kind: NonNullable<ExportAssetPayload['kind']>,
    extraArgs: Record<string, unknown> = {},
    copyOnly = false,
  ) => {
    setExporting(true);
    try {
      const res = await callTool('rp_app_export_asset', { kind, ...extraArgs, copyOnly });
      const sc = res?.structuredContent as ExportAssetPayload | undefined;
      if (!sc) return;
      let content = sc.content || '';
      if (!content && sc.base64Content) {
        content = new TextDecoder().decode(base64ToUint8Array(sc.base64Content));
      }
      if (!content) {
        showToast('导出的内容为空', 'error');
        return;
      }
      const filename = sc.filename || `export_${kind}.txt`;
      setLastExported({
        filename,
        content,
        savedPath: sc.savedPath,
        savedFileUri: sc.savedFileUri,
      });
      if (copyOnly) {
        await copyText(content, `已导出并复制：${filename}（${content.length} 字）`);
      } else if (sc.savedPath) {
        showToast(`已导出至本地：${sc.savedPath}`, 'ok');
        if (sc.savedFileUri && canOpenFile) {
          openFile(sc.savedFileUri);
        }
      } else {
        const blob = new Blob([content], { type: sc.mimeType || 'text/plain;charset=utf-8' });
        const ok = triggerBlobDownload(blob, filename);
        if (ok) {
          showToast(`已开始下载：${filename}（未弹出下载可点下方「复制内容」）`, 'ok');
        } else {
          await copyText(content, `无法下载，已将 ${filename} 复制到剪贴板`);
        }
      }
    } finally {
      setExporting(false);
    }
  };

  const handleExportMarkdown = async (copyOnly = false) => {
    if (!camp) return;
    await handleExportTextAsset(
      'campaign_markdown',
      {
        includeComments: exportComments,
        includeOoc: exportOoc,
        includeArchive: exportArchive,
      },
      copyOnly,
    );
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
      if (!sc || (!sc.base64Content && !sc.savedPath)) {
        if (!res?.isError) showToast('未能获取导出的 PNG 数据', 'error');
        return;
      }
      if (sc.savedPath) {
        setLastExported({
          filename: sc.filename || `${targetId}.png`,
          savedPath: sc.savedPath,
          savedFileUri: sc.savedFileUri,
        });
        showToast(`已导出 SillyTavern 角色卡至本地：${sc.savedPath}`, 'ok');
        return;
      }
      const bytes = base64ToUint8Array(sc.base64Content!);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: sc.mimeType || 'image/png' });
      const filename = sc.filename || `${targetId}.png`;
      const ok = triggerBlobDownload(blob, filename);
      if (ok) {
        showToast(`已导出 SillyTavern 角色卡：${filename}`, 'ok');
      } else {
        showToast(
          isSidecarMode
            ? '下载被拦截'
            : '下载被拦截，请在全屏模式或桌面端重试',
          'error',
        );
      }
    } finally {
      setExporting(false);
    }
  };

  const warnings = state.dataWarnings || [];

  const renderWarningsBanner = () => {
    if (warnings.length === 0) return null;
    const hasErrors = warnings.some((w) => w.severity === 'error');
    return (
      <div className="data-warning-banner" role="alert">
        <div className="data-warning-title">
          {hasErrors
            ? `⚠ 发现 ${warnings.length} 个问题，部分数据文件损坏或格式异常`
            : `ℹ 有 ${warnings.length} 条数据引用提醒，可按需清理`}
        </div>
        <ul className="data-warning-list">
          {warnings.map((w, idx) => (
            <li key={`${w.file}-${idx}`}>
              <span className={`tag ${w.severity === 'error' ? 'tag-danger' : 'gold'}`}>
                {w.severity === 'error' ? '错误' : '提醒'}
              </span>{' '}
              <code>{w.file}</code>：{w.message}
            </li>
          ))}
        </ul>
      </div>
    );
  };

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
                        <input
                          ref={avatarFileInputRef}
                          type="file"
                          accept=".png,.jpg,.jpeg,.webp"
                          style={{ display: 'none' }}
                          onChange={async (e) => {
                            const f = e.target.files?.[0];
                            if (!f) return;
                            try {
                              const b64 = await readFileAsBase64(f);
                              const res = await callTool('rp_app_manage_asset', {
                                kind: 'card',
                                op: 'save',
                                id: c.id,
                                data: { avatarBase64: b64 },
                              });
                              if (res && !res.isError) {
                                showToast('已更新角色卡立绘头像', 'ok');
                                await openInspector('card', c.id);
                              }
                            } finally {
                              e.target.value = '';
                            }
                          }}
                        />
                        <button
                          className="btn sm primary"
                          disabled={busy}
                          onClick={() => setEditingCard(editingCard ? null : cardToDraft(c))}
                        >
                          {editingCard ? '关闭编辑' : '编辑角色卡'}
                        </button>
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() => avatarFileInputRef.current?.click()}
                          title="更换头像或立绘"
                        >
                          更换头像
                        </button>
                        <button
                          className="btn sm"
                          disabled={busy || exporting}
                          onClick={() => handleExportCardPng(c.id)}
                          title="导出为 SillyTavern 兼容的 PNG 角色卡"
                        >
                          导出 PNG 卡
                        </button>
                        <button
                          className={`btn sm ${confirmKey === `del:card:${c.id}` ? 'danger' : ''}`}
                          disabled={busy}
                          onClick={() =>
                            requestConfirm(`del:card:${c.id}`, async () => {
                              const res = await callTool('rp_app_manage_asset', {
                                kind: 'card',
                                op: 'delete',
                                id: c.id,
                              });
                              if (res && !res.isError) setInspector(null);
                            })
                          }
                        >
                          {confirmKey === `del:card:${c.id}` ? '确认删卡？' : '删卡'}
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
                    <div ref={inlineEditorScrollRef}>
                      <LoreEntryForm
                        title={editingLore.isNew ? '新增内嵌词条' : `编辑词条：${editingLore.draft.comment || editingLore.draft.uid}`}
                        draft={editingLore.draft}
                        onChange={(next) => setEditingLore({ ...editingLore, draft: next })}
                        onSave={saveLoreDraft}
                        onCancel={() => setEditingLore(null)}
                        busy={busy}
                      />
                    </div>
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
              { key: 'role', label: '预设总纲 / 导演身份', text: p.personaRolePrompt },
              { key: 'theater', label: '正文模式输出契约', text: p.outputContractTheater },
              { key: 'chat', label: 'OOC 聊天输出契约', text: p.outputContractChat },
              ...(p.compactionTemplate
                ? [{ key: 'compact', label: '预设专属压缩模板', text: p.compactionTemplate }]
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
                        p.processorFile ? `伴生脚本：${p.processorFile}` : '',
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
                      className="btn sm"
                      disabled={busy}
                      onClick={() =>
                        setEditingPresetMeta(
                          editingPresetMeta
                            ? null
                            : {
                                id: p.id,
                                name: p.name || '',
                                commentLabel: p.commentLabel || '',
                                personaRolePrompt: p.personaRolePrompt || '',
                                outputContractTheater: p.outputContractTheater || '',
                                outputContractChat: p.outputContractChat || '',
                                compactionTemplate: p.compactionTemplate || '',
                              },
                        )
                      }
                    >
                      {editingPresetMeta ? '收起总纲编辑' : '编辑预设总纲'}
                    </button>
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

                {editingPresetMeta && editingPresetMeta.id === p.id && (
                  <div ref={inlineEditorScrollRef} className="inline-editor-card">
                    <div className="inline-editor-head">
                      <strong>编辑预设总纲与契约：{p.name}</strong>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => setEditingPresetMeta(null)}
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
                            value={editingPresetMeta.name}
                            onChange={(e) =>
                              setEditingPresetMeta({ ...editingPresetMeta, name: e.target.value })
                            }
                          />
                        </label>
                        <label className="form-field">
                          <span>备注框标题</span>
                          <input
                            type="text"
                            value={editingPresetMeta.commentLabel}
                            onChange={(e) =>
                              setEditingPresetMeta({
                                ...editingPresetMeta,
                                commentLabel: e.target.value,
                              })
                            }
                            placeholder="默认：💬 导演备注"
                          />
                        </label>
                      </div>
                      <label className="form-field">
                        <span>叙事总纲</span>
                        <textarea
                          rows={4}
                          value={editingPresetMeta.personaRolePrompt}
                          onChange={(e) =>
                            setEditingPresetMeta({
                              ...editingPresetMeta,
                              personaRolePrompt: e.target.value,
                            })
                          }
                        />
                      </label>
                      <details className="advanced-fields">
                        <summary>进阶：输出格式契约与自定义压缩模板</summary>
                        <div className="form-grid" style={{ marginTop: 8 }}>
                          <label className="form-field">
                            <span>剧场模式输出契约</span>
                            <textarea
                              rows={3}
                              value={editingPresetMeta.outputContractTheater}
                              onChange={(e) =>
                                setEditingPresetMeta({
                                  ...editingPresetMeta,
                                  outputContractTheater: e.target.value,
                                })
                              }
                            />
                          </label>
                          <label className="form-field">
                            <span>OOC 聊天模式输出契约</span>
                            <textarea
                              rows={2}
                              value={editingPresetMeta.outputContractChat}
                              onChange={(e) =>
                                setEditingPresetMeta({
                                  ...editingPresetMeta,
                                  outputContractChat: e.target.value,
                                })
                              }
                            />
                          </label>
                          <label className="form-field">
                            <span>自定义压缩模板（留空则用内置模板）</span>
                            <textarea
                              rows={4}
                              value={editingPresetMeta.compactionTemplate}
                              onChange={(e) =>
                                setEditingPresetMeta({
                                  ...editingPresetMeta,
                                  compactionTemplate: e.target.value,
                                })
                              }
                            />
                          </label>
                        </div>
                      </details>
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setEditingPresetMeta(null)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={busy || !editingPresetMeta.name.trim()}
                          onClick={async () => {
                            const res = await callTool('rp_app_manage_asset', {
                              kind: 'preset',
                              op: 'save',
                              id: p.id,
                              data: {
                                name: editingPresetMeta.name.trim(),
                                commentLabel: editingPresetMeta.commentLabel.trim(),
                                personaRolePrompt: editingPresetMeta.personaRolePrompt,
                                outputContractTheater: editingPresetMeta.outputContractTheater,
                                outputContractChat: editingPresetMeta.outputContractChat,
                                compactionTemplate: editingPresetMeta.compactionTemplate,
                              },
                            });
                            if (res && !res.isError) {
                              setEditingPresetMeta(null);
                              await openInspector('preset', p.id);
                            }
                          }}
                        >
                          保存预设总纲
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {editingModule && editingModule.presetId === p.id && (
                  <div ref={inlineEditorScrollRef}>
                    <ModuleEditorForm
                      title={editingModule.isNew ? '新增预设模块' : `编辑模块：${editingModule.draft.name}`}
                      draft={editingModule.draft}
                      onChange={(next) => setEditingModule({ ...editingModule, draft: next })}
                      onSave={saveModuleDraft}
                      onCancel={() => setEditingModule(null)}
                      busy={busy}
                    />
                  </div>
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

      {/* Compact secondary pills ONLY inside the "设置" tab */}
      {activeTab === 'settings' && (
        <div className="subtab-pills" role="tablist" aria-label="设置分类">
          {(
            [
              ['general', '常规与压缩'],
              ['extensions', '扩展与变量'],
              ['cg', '🎨 CG 美术室'],
              ['appearance', '外观与 CSS'],
              ['io', '导入与导出'],
            ] as Array<[SettingsSubTab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={settingsSubTab === key}
              className={`subtab-pill ${settingsSubTab === key ? 'active' : ''}`}
              onClick={() => setSettingsSubTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {/* SECTION 1: 剧目与卡 */}
      {effectiveSection === 'campaigns' && (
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
                  <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                    {renamingCamp !== null ? (
                      <div className="row" style={{ flex: 1, gap: 4 }}>
                        <input
                          type="text"
                          value={renamingCamp}
                          onChange={(e) => setRenamingCamp(e.target.value)}
                          style={{ flex: 1, minWidth: 110, padding: '2px 7px', fontSize: 12.5 }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && renamingCamp.trim()) {
                              void callTool('rp_app_update_campaign', {
                                action: 'rename_campaign',
                                campaignId: camp.id,
                                name: renamingCamp.trim(),
                              }).then((r) => {
                                if (r && !r.isError) setRenamingCamp(null);
                              });
                            } else if (e.key === 'Escape') {
                              setRenamingCamp(null);
                            }
                          }}
                          autoFocus
                        />
                        <button
                          className="btn sm primary"
                          disabled={busy || !renamingCamp.trim()}
                          onClick={async () => {
                            const r = await callTool('rp_app_update_campaign', {
                              action: 'rename_campaign',
                              campaignId: camp.id,
                              name: renamingCamp.trim(),
                            });
                            if (r && !r.isError) setRenamingCamp(null);
                          }}
                        >
                          保存
                        </button>
                        <button className="btn sm" onClick={() => setRenamingCamp(null)}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <div className="row" style={{ gap: 6 }}>
                        <strong>{camp.name}</strong>
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() => setRenamingCamp(camp.name)}
                          title="重命名当前剧目"
                        >
                          改名
                        </button>
                      </div>
                    )}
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
                    {(camp.activeExtensionIds?.length || 0) > 0 && (
                      <span className="tag gold">扩展 {camp.activeExtensionIds!.length} 个</span>
                    )}
                    <span className="tag">玩家：{camp.userName || 'User'}</span>
                  </div>
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      场外聊天发 <code>/ooc 你的话</code> · 跳转历史分支发 <code>/sessions</code>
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
                        title={
                          state.codexReader
                            ? '列出所有分支及跳转链接'
                            : '在主对话框列出所有分支及跳转链接'
                        }
                        onClick={() =>
                          canSendMessage
                            ? sendToChat('/sessions')
                            : copyText('/sessions', '已复制 /sessions，粘贴到对话中发送即可')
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
                          const hasMultiArc =
                            (state.arcNumbers?.length || 0) > 1 ||
                            (camp?.arcNumber || 1) > 1 ||
                            sortedBranches.some((br) => (br.arcNumber || 1) > 1);
                          const displayBranchLabel = formatBranchLabel(
                            b.label,
                            b.arcNumber,
                            hasMultiArc,
                          );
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
                                  {renamingBranch && renamingBranch.id === b.id ? (
                                    <div className="row" style={{ gap: 4 }}>
                                      <input
                                        type="text"
                                        value={renamingBranch.label}
                                        onChange={(e) =>
                                          setRenamingBranch({ id: b.id, label: e.target.value })
                                        }
                                        style={{ width: 140, padding: '1px 6px', fontSize: 12 }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter' && renamingBranch.label.trim()) {
                                            void callTool('rp_app_update_campaign', {
                                              action: 'rename_branch',
                                              branchId: b.id,
                                              label: renamingBranch.label.trim(),
                                            }).then((r) => {
                                              if (r && !r.isError) setRenamingBranch(null);
                                            });
                                          } else if (e.key === 'Escape') {
                                            setRenamingBranch(null);
                                          }
                                        }}
                                        autoFocus
                                      />
                                      <button
                                        className="btn sm primary"
                                        disabled={busy || !renamingBranch.label.trim()}
                                        onClick={async () => {
                                          const r = await callTool('rp_app_update_campaign', {
                                            action: 'rename_branch',
                                            branchId: b.id,
                                            label: renamingBranch.label.trim(),
                                          });
                                          if (r && !r.isError) setRenamingBranch(null);
                                        }}
                                      >
                                        保存
                                      </button>
                                      <button
                                        className="btn sm"
                                        onClick={() => setRenamingBranch(null)}
                                      >
                                        ×
                                      </button>
                                    </div>
                                  ) : (
                                    <strong style={{ fontSize: 12 }}>{displayBranchLabel}</strong>
                                  )}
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
                                <button
                                  className="btn sm"
                                  disabled={busy}
                                  title="给这条分支起一个好记的名字"
                                  onClick={() =>
                                    setRenamingBranch(
                                      renamingBranch?.id === b.id
                                        ? null
                                        : { id: b.id, label: displayBranchLabel },
                                    )
                                  }
                                >
                                  改名
                                </button>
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
                                {canSwitchConversation &&
                                  b.conversationId &&
                                  !b.conversationId.startsWith('codex:') &&
                                  b.conversationId !== state.foregroundConversation?.conversationId && (
                                    <button
                                      className="btn sm primary"
                                      title="直接切换到此分支对应的 Antigravity 对话"
                                      onClick={() => openConversation(b.conversationId!)}
                                    >
                                      ↗ 跳转对话
                                    </button>
                                  )}
                                {b.conversationId && (
                                  <button
                                    className="btn sm"
                                    title={`复制直跳链接：${b.conversationId?.startsWith('codex:') ? 'codex://threads/' + b.conversationId.slice(6) : 'conversation://' + b.conversationId}`}
                                    onClick={() =>
                                      copyText(
                                        `[${camp.name} · ${b.label} (${floorSpan})](${b.conversationId?.startsWith('codex:') ? 'codex://threads/' + b.conversationId.slice(6) : 'conversation://' + b.conversationId})`,
                                        '已复制跳转链接',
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
                            ? '收起 ▴'
                            : `展开其余 ${sortedBranches.length - displayedBranches.length} 条分支 ▾`}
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
              <h3 style={{ margin: 0 }}>角色卡与存档剧目（{(state.cards || []).length} 张卡）</h3>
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
                const isActiveCard = group.cardExists && camp?.cardId === group.cardId;
                const isExpanded =
                  group.cardId in cardExpandOverrides
                    ? cardExpandOverrides[group.cardId]
                    : isActiveCard || !group.cardExists;
                const playedRunsCount = group.runs.filter((r) => (r.turnCount || 0) > 0).length;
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
                            {!group.cardExists && <span className="tag">原卡已删</span>}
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
                        {group.cardExists && (
                          <button
                            className="btn sm"
                            disabled={inspectorLoading}
                            onClick={() => openInspector('card', group.cardId)}
                          >
                            查看卡
                          </button>
                        )}
                        {group.cardExists && canBindCurrentChat && (
                          <button
                            className="btn sm primary"
                            disabled={busy}
                            title="用此角色卡在当前对话开新局"
                            onClick={() => {
                              callTool('rp_app_update_campaign', {
                                action: 'create',
                                cardId: group.cardId,
                                name:
                                  group.runs.length > 0
                                    ? `${group.cardName} #${group.runs.length + 1}`
                                    : group.cardName,
                                initialMode: 'theater',
                                bindToForeground: true,
                              });
                            }}
                          >
                            ▶ 选此卡开局
                          </button>
                        )}
                        {group.cardExists && (
                          pendingCardDeleteId === group.cardId ? (
                            <>
                              <button
                                className="btn sm danger"
                                disabled={busy}
                                title="删除角色卡，保留有剧情的存档"
                                onClick={async () => {
                                  setPendingCardDeleteId(null);
                                  await callTool('rp_app_manage_asset', {
                                    kind: 'card',
                                    op: 'delete',
                                    id: group.cardId,
                                    data: { cascadeCampaigns: 'empty' },
                                  });
                                }}
                              >
                                仅删卡（留 {playedRunsCount} 存档）
                              </button>
                              <button
                                className="btn sm danger"
                                disabled={busy}
                                title="彻底删除角色卡及其名下全部剧目存档（不可恢复）"
                                onClick={async () => {
                                  setPendingCardDeleteId(null);
                                  await callTool('rp_app_manage_asset', {
                                    kind: 'card',
                                    op: 'delete',
                                    id: group.cardId,
                                    data: { cascadeCampaigns: 'all' },
                                  });
                                }}
                              >
                                连同存档全删
                              </button>
                              <button
                                className="btn sm"
                                disabled={busy}
                                onClick={() => setPendingCardDeleteId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              className={`btn sm ${confirmKey === `del:card:${group.cardId}` ? 'danger' : ''}`}
                              disabled={busy}
                              title={
                                playedRunsCount > 0
                                  ? `该卡有 ${playedRunsCount} 个存档，点击选择删除方式`
                                  : '删除此角色卡'
                              }
                              onClick={() => {
                                if (playedRunsCount > 0) {
                                  setPendingCardDeleteId(group.cardId);
                                } else {
                                  requestConfirm(`del:card:${group.cardId}`, () =>
                                    callTool('rp_app_manage_asset', {
                                      kind: 'card',
                                      op: 'delete',
                                      id: group.cardId,
                                      data: { cascadeCampaigns: 'empty' },
                                    }),
                                  );
                                }
                              }}
                            >
                              {confirmKey === `del:card:${group.cardId}` ? '确认删卡？' : '删卡'}
                            </button>
                          )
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
                                      {(run.turnCount || 0) === 0
                                        ? '0 楼'
                                        : (run.compactionCount || 0) > 0
                                          ? `${run.turnCount} 楼 · 已压缩 ${run.compactionCount} 次`
                                          : `${run.turnCount} 楼`}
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
                                  ? '收起 ▴'
                                  : `展开其余 ${group.runs.length - visibleRuns.length} 局 ▾`}
                              </button>
                            )}
                          </>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '4px 6px' }}>
                            暂无存档。新建对话并发送 <code>/rp</code> 即可用此卡开局。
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
        </>
      )}

      {/* SUB-TAB 2: 玩家 Persona */}
      {effectiveSection === 'persona' && (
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
                暂无人设。点右上角「+ 新建人设」创建后，可在多个剧目间复用。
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
              placeholder="玩家人设描述"
            />
          </div>

          {/* Player Taste Anchors (4 layers: global -> card -> card×preset -> campaign) */}
          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8, gap: 6 }}>
              <h3 style={{ margin: 0 }}>🎯 玩家口味锚点</h3>
              <div className="mode-pill" role="tablist" aria-label="口味锚点作用域">
                <button
                  type="button"
                  className={tasteScope === 'campaign' ? 'active' : ''}
                  onClick={() => setTasteScope('campaign')}
                >
                  本剧目{state.tasteAnchors?.campaign?.trim() ? ' ●' : ''}
                </button>
                <button
                  type="button"
                  className={tasteScope === 'card_preset' ? 'active' : ''}
                  onClick={() => setTasteScope('card_preset')}
                >
                  卡×预设{Object.keys(cardPresetMap).length > 0 ? ' ●' : ''}
                </button>
                <button
                  type="button"
                  className={tasteScope === 'card' ? 'active' : ''}
                  onClick={() => setTasteScope('card')}
                >
                  角色卡{state.tasteAnchors?.card?.trim() ? ' ●' : ''}
                </button>
                <button
                  type="button"
                  className={tasteScope === 'global' ? 'active' : ''}
                  onClick={() => setTasteScope('global')}
                >
                  全局{state.tasteAnchors?.global?.trim() ? ' ●' : ''}
                </button>
              </div>
            </div>

            <label
              className="row"
              style={{ fontSize: 12.5, marginBottom: 6, cursor: camp ? 'pointer' : 'default' }}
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
              <span>开局和压缩后自动生效，按「全局 → 角色卡 → 卡×预设 → 本剧目」依次合并</span>
            </label>

            <div
              style={{
                fontSize: 11.5,
                color: 'var(--text-muted)',
                marginBottom: 8,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <span>
                当前局生效层：
                {activeTasteLayersSummary.length > 0
                  ? activeTasteLayersSummary.join(' → ')
                  : '暂无已填写层'}
              </span>
            </div>

            {(tasteScope === 'card' || tasteScope === 'card_preset') && (
              <div
                className="row"
                style={{
                  fontSize: 12,
                  marginBottom: 8,
                  padding: '6px 8px',
                  borderRadius: 6,
                  background: 'var(--surface-2, rgba(127,127,127,0.08))',
                  justifyContent: 'space-between',
                }}
              >
                <span>
                  {tasteCardId ? (
                    <>
                      角色卡：<strong>{tasteCardName}</strong>
                      {tasteScope === 'card' && (
                        <span style={{ color: 'var(--text-muted)', marginLeft: 6 }}>
                          （新开同卡自动带上）
                        </span>
                      )}
                    </>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>
                      当前剧目尚未绑定角色卡，请先选卡后再编辑卡级锚点。
                    </span>
                  )}
                </span>
                {tasteScope === 'card_preset' && tasteCardId && (
                  <label className="row" style={{ gap: 6 }}>
                    <span style={{ color: 'var(--text-muted)' }}>× 预设</span>
                    <select
                      value={tastePresetTargetId}
                      disabled={busy || state.presets.length === 0}
                      onChange={(e) => setTastePresetTargetId(e.target.value)}
                      style={{ maxWidth: 220 }}
                    >
                      {state.presets.map((p) => {
                        const hasSaved = Boolean(cardPresetMap[p.id]?.trim());
                        const isCurrent = p.id === (state.tasteAnchors?.presetId || state.activePreset?.id);
                        return (
                          <option key={p.id} value={p.id}>
                            {hasSaved ? '● ' : ''}
                            {p.name}
                            {isCurrent ? '（当前）' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                )}
              </div>
            )}

            <textarea
              rows={6}
              disabled={
                (tasteScope === 'campaign' && !camp) ||
                ((tasteScope === 'card' || tasteScope === 'card_preset') && !tasteCardId) ||
                (tasteScope === 'card_preset' && !tastePresetTargetId)
              }
              value={activeTasteDraft}
              onChange={(e) => setActiveTasteDraft(e.target.value)}
              placeholder={
                tasteScope === 'campaign'
                  ? '仅本剧目生效的文风、节奏与剧情雷点…'
                  : tasteScope === 'card_preset'
                    ? `仅在「${tasteCardName} × ${tastePresetTargetName}」组合下生效的微调，冲突时优先于角色卡与全局层…`
                    : tasteScope === 'card'
                      ? `角色卡「${tasteCardName}」通用的文风基调与人物边界，新开同卡自动生效…`
                      : '对所有角色卡和预设生效的写作底线与雷区…'
              }
            />

            <div className="row" style={{ marginTop: 8, justifyContent: 'space-between' }}>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                清空并保存即可移除该层；也可让 <code>rp-studio-editor</code> 帮你提炼。
              </span>
              <div className="row">
                {canSendMessage && camp && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    title="根据标星楼层提炼口味锚点"
                    onClick={() => {
                      const scopeHint =
                        tasteScope === 'card_preset'
                          ? `角色卡「${tasteCardName}」× 预设「${tastePresetTargetName}」组合层（data/cards/${tasteCardId}/taste-by-preset/${tastePresetTargetId}.md）`
                          : tasteScope === 'card'
                            ? `角色卡「${tasteCardName}」卡级层（data/cards/${tasteCardId}/taste-anchors.md）`
                            : tasteScope === 'global'
                              ? '全局通用层（data/taste-anchors.md）'
                              : `本剧目专属层（data/campaigns/${camp.id}/taste-anchors.md）`;
                      sendToChat(
                        `/extract-taste 请结合剧目「${camp.name}」(ID: ${camp.id}) 里已标星（★）的楼层与我的近期 OOC 反馈，提炼玩家口味锚点草案（文风偏好、互动节奏、人物红线），目标写入：${scopeHint}，方便我审阅后保存。`,
                      );
                    }}
                  >
                    ✦ 提炼口味锚点
                  </button>
                )}
                <button
                  className="btn primary sm"
                  disabled={
                    busy ||
                    (tasteScope === 'campaign' && !camp) ||
                    ((tasteScope === 'card' || tasteScope === 'card_preset') && !tasteCardId) ||
                    (tasteScope === 'card_preset' && !tastePresetTargetId)
                  }
                  onClick={() =>
                    callTool('rp_app_save_taste', {
                      scope: tasteScope,
                      markdown: activeTasteDraft,
                      ...(tasteScope === 'card' || tasteScope === 'card_preset'
                        ? { cardId: tasteCardId }
                        : {}),
                      ...(tasteScope === 'card_preset' ? { presetId: tastePresetTargetId } : {}),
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
      {effectiveSection === 'worldbooks' && (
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
                            title="仅删除本地副本，不影响 SillyTavern 原文件"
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
              控制关键词回溯范围和词条联动层数。
            </p>
            <div className="form-row-2" style={{ marginBottom: 10 }}>
              <label className="form-field">
                <span>关键词回溯轮数（0–20，默认 3）</span>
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
                <span>词条联动触发层数（0–5，默认 2）</span>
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
                <span>在主对话框显示每轮触发的世界书词条</span>
              </label>
            </div>
          </div>
        </>
      )}

      {/* SUB-TAB 3.4: 常规与压缩 */}
      {effectiveSection === 'general' && (
        <div className="panel-section">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>上下文压缩参数 &amp; 导演注释</h3>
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
          {!camp && (
            <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
              以下参数按剧目保存（新开剧目默认重注最近 5 轮、提醒阈值 300k）；激活或开启一局剧目后即可针对该局单独修改。
            </p>
          )}
          <div className="row" style={{ marginBottom: 10, gap: 10 }}>
            <label style={{ fontSize: 12 }}>
              压缩后重注最近轮数：
              <input
                type="number"
                min={0}
                max={50}
                disabled={!camp}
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
                disabled={!camp}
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
            发送 <code>/compact</code> 压缩后，会自动重新载入角色卡、预设、常驻世界书与最近 {parsedKeepTail} 轮原文。
          </p>
          {!state.codexReader && (
            <div className="row" style={{ gap: 14, flexWrap: 'wrap', marginBottom: 10 }}>
              <label className="check-label" style={{ fontSize: 12 }}>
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
              <label style={{ fontSize: 12 }}>
                Stop 自动续跑上限：
                <input
                  type="number"
                  min={0}
                  max={20}
                  disabled={busy}
                  value={stopLimitInput}
                  onChange={(e) => setStopLimitInput(e.target.value)}
                  onBlur={commitStopLimit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  style={{ width: 58, marginLeft: 4 }}
                />
                <span style={{ color: 'var(--text-muted)', marginLeft: 4 }}>轮（0=关闭）</span>
              </label>
            </div>
          )}
          <textarea
            rows={3}
            disabled={!camp}
            value={authorsNoteDraft}
            onChange={(e) => setAuthorsNoteDraft(e.target.value)}
            placeholder="导演注释（Author's Note）：每轮附加，用于临时调整气氛、走向或禁忌…"
          />
        </div>
      )}

      {/* SUB-TAB 3.5: 扩展与变量 */}
      {effectiveSection === 'extensions' && (
        <>
          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>
                剧目扩展（Extensions）{' '}
                {camp && (
                  <span className="tag gold">
                    已挂载 {camp.activeExtensionIds?.length || 0} 个
                  </span>
                )}
              </h3>
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => callTool('rp_app_get_state', { forceRefresh: true })}
                title="重新扫描扩展"
              >
                ↻ 重新扫描
              </button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0, marginBottom: 10 }}>
              每个剧目可单独开关扩展；点「☆ 设为默认」后，新开剧目会自动启用。自定义扩展放在{' '}
              <code>data/extensions/&lt;id&gt;/</code> 下。
            </p>

            {(state.extensions || []).length > 0 ? (
              <div className="module-stack">
                {(state.extensions || []).map((ext) => {
                  const attached = Boolean(camp && (camp.activeExtensionIds || []).includes(ext.id));
                  const isDefault = Boolean(
                    Array.isArray(state.config.defaultExtensionIds) &&
                      state.config.defaultExtensionIds.includes(ext.id),
                  );
                  return (
                    <div key={ext.id} className="module-card">
                      <div className="module-card-head">
                        <span style={{ minWidth: 0, flex: 1 }}>
                          <span className="row" style={{ gap: 6 }}>
                            <strong>
                              {ext.icon || '🧩'} {ext.name}
                            </strong>
                            <span className={`tag ${ext.builtin ? 'gold' : ''}`}>
                              {ext.builtin ? '内置' : '自定义'}
                            </span>
                            {ext.version && <span className="tag">v{ext.version}</span>}
                            <span className="tag">{ext.id}</span>
                          </span>
                          <span
                            style={{
                              display: 'block',
                              fontSize: 11.5,
                              color: 'var(--text-muted)',
                              marginTop: 4,
                              lineHeight: 1.5,
                            }}
                          >
                            {ext.description || '无简介'}
                          </span>
                          {((ext.slashCommands && ext.slashCommands.length > 0) ||
                            (ext.actions && ext.actions.length > 0)) && (
                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 3,
                                marginTop: 6,
                                fontSize: 11,
                                color: 'var(--text-muted)',
                              }}
                            >
                              {(ext.slashCommands || []).map((sc) => (
                                <div key={sc.name}>
                                  <span className="tag">/{sc.name}</span>{' '}
                                  <code>{sc.usage}</code> — {sc.description}
                                </div>
                              ))}
                              {(ext.actions || []).length > 0 && (
                                <div>
                                  <span className="tag">AI 动作</span>{' '}
                                  {(ext.actions || []).map((a) => (
                                    <code key={a.name} style={{ marginRight: 6 }}>
                                      {ext.id}.{a.name}
                                    </code>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </span>
                        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className={`btn sm ${isDefault ? 'primary' : ''}`}
                            disabled={busy}
                            title={
                              isDefault
                                ? '新剧目默认启用，点击取消'
                                : '设为新剧目默认启用'
                            }
                            onClick={() =>
                              callTool('rp_app_update_campaign', {
                                action: 'toggle_default_extension',
                                extensionId: ext.id,
                                enabled: !isDefault,
                              })
                            }
                          >
                            {isDefault ? '★ 新局默认' : '☆ 设为默认'}
                          </button>
                          {camp && (
                            <input
                              type="checkbox"
                              checked={attached}
                              disabled={busy}
                              title="挂载/取消挂载到当前剧目"
                              onChange={(e) =>
                                callTool('rp_app_update_campaign', {
                                  action: 'toggle_extension',
                                  extensionId: ext.id,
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
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>暂无可用扩展。</div>
            )}
          </div>

          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>
                当前分支状态变量（<code>vars.json</code>）
              </h3>
              {camp && (
                <div className="row" style={{ gap: 5 }}>
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() =>
                      copyText(
                        JSON.stringify(state.campaignVars || {}, null, 2),
                        '已复制当前分支 vars.json',
                      )
                    }
                  >
                    复制 JSON
                  </button>
                  <button
                    className={`btn sm ${confirmKey === 'setup:vars:clear' ? 'danger' : ''}`}
                    disabled={busy || Object.keys(state.campaignVars || {}).length === 0}
                    onClick={() =>
                      requestConfirm('setup:vars:clear', () =>
                        callTool('rp_app_update_campaign', {
                          action: 'update_vars',
                          vars: {},
                        }),
                      )
                    }
                  >
                    {confirmKey === 'setup:vars:clear' ? '确认清空？' : '清空变量'}
                  </button>
                </div>
              )}
            </div>
            <p style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 0, marginBottom: 8, lineHeight: 1.55 }}>
              每个分支独立保存变量，回退或分叉时自动恢复到对应楼层；
              也可在下方直接修改数值（如 HP、SAN、金币）。
            </p>
            {camp ? (
              <VarsInlineEditor
                vars={state.campaignVars || {}}
                busy={busy}
                onSave={async (nextVars) => {
                  await callTool('rp_app_update_campaign', {
                    action: 'update_vars',
                    vars: nextVars,
                  });
                }}
              />
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>请先激活一个剧目。</div>
            )}
          </div>

          <div className="panel-section">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <h3 style={{ margin: 0 }}>编写自定义扩展</h3>
              <button
                className="btn sm"
                onClick={() =>
                  copyText(
                    '请帮我在 data/extensions/ 下编写一个新的 AgyTavern 扩展（包含 extension.json、prompt.md 和 index.mjs），实现以下玩法功能：',
                    '已复制扩展创作指令，请切到 rp-studio-editor 粘贴发送',
                  )
                }
              >
                复制给 rp-studio-editor 编写扩展
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.6 }}>
              在 <code>data/extensions/&lt;你的扩展ID&gt;/</code> 放入 <code>extension.json</code>、可选{' '}
              <code>prompt.md</code> 与 <code>index.mjs</code>（导出 <code>beforeSessionStart</code> /{' '}
              <code>onSlashCommand</code> / <code>beforeTurn</code> / <code>actions</code> /{' '}
              <code>afterCommitTurn</code>），点上方「↻ 重新扫描」即可挂载。
            </div>
          </div>
        </>
      )}

      {/* SUB-TAB 4: 预设模块 */}
      {effectiveSection === 'presets' && (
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
                  <span>叙事总纲</span>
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

      {/* SUB-TAB 5: CG 与独立美术室 */}
      {effectiveSection === 'cg' && (
        <CgSettingsTab
          state={state}
          busy={busy}
          isSidecarMode={isSidecarMode}
          canSwitchConversation={canSwitchConversation}
          openConversation={openConversation}
          runCgAction={runCgAction}
        />
      )}

      {/* SUB-TAB 6: 外观与自定义 CSS */}
      {effectiveSection === 'appearance' && (
        <AppearanceTab
          state={state}
          busy={busy}
          callTool={callTool}
          copyText={copyText}
          showToast={showToast}
          updateInfo={updateInfo}
          checkingUpdate={checkingUpdate}
          applyingUpdate={applyingUpdate}
          onCheckUpdate={onCheckUpdate}
          onApplyUpdate={onApplyUpdate}
        />
      )}

      {/* SUB-TAB 6: 导入与导出 */}
      {effectiveSection === 'io' && (
        <>
          {/* Browser Drag-and-Drop Upload Zone */}
          <div className="panel-section">
            <h3>📤 上传本地文件</h3>
            <div className="row" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
              <label className="row" style={{ fontSize: 12 }}>
                类型识别：
                <select
                  value={uploadHintKind}
                  onChange={(e) =>
                    setUploadHintKind(
                      e.target.value as
                        | 'auto'
                        | 'card'
                        | 'worldbook'
                        | 'preset'
                        | 'chat'
                        | 'bundle',
                    )
                  }
                  style={{ padding: '3px 7px', fontSize: 12 }}
                >
                  <option value="auto">自动识别</option>
                  <option value="card">角色卡 (PNG/JSON)</option>
                  <option value="worldbook">世界书 (JSON)</option>
                  <option value="preset">预设 (JSON)</option>
                  <option value="chat">酒馆聊天记录 (.jsonl)</option>
                  <option value="bundle">剧目全量备份包 (.json)</option>
                </select>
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
                accept=".png,.json,.jsonl,.txt"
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
                {uploadingName
                  ? `正在导入：${uploadingName}…`
                  : '拖拽 .png / .json / .jsonl 到此处，或点击选择文件'}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                支持 SillyTavern 角色卡、世界书、预设、聊天记录及剧目备份包
              </div>
            </div>

            <div
              className="row"
              style={{
                marginTop: 8,
                justifyContent: 'space-between',
                fontSize: 11.5,
                color: 'var(--text-muted)',
              }}
            >
              <span>含 EJS、MVU 变量或复杂正则的资产，可交给 Studio 助手精译：</span>
              <div className="row" style={{ gap: 6 }}>
                <button
                  className="btn sm"
                  onClick={() =>
                    copyText(
                      '/port-preset 请帮我检查并精译导入一个 SillyTavern 预设（我稍后提供文件路径）。',
                      '已复制 /port-preset 指令，请切到 rp-studio-editor 粘贴发送',
                    )
                  }
                >
                  复制 /port-preset
                </button>
                <button
                  className="btn sm"
                  onClick={() =>
                    copyText(
                      '/port-card 请帮我深度解析并导入一张带脚本/正则/HTML状态栏的 SillyTavern 角色卡（我稍后提供文件路径）。',
                      '已复制 /port-card 指令，请切到 rp-studio-editor 粘贴发送',
                    )
                  }
                >
                  复制 /port-card
                </button>
                <button
                  className="btn sm"
                  onClick={() =>
                    copyText(
                      '/migrate-chat 请帮我迁移一份 SillyTavern .jsonl 聊天记录并生成前情提要（我稍后提供文件路径）。',
                      '已复制 /migrate-chat 指令，请切到 rp-studio-editor 粘贴发送',
                    )
                  }
                >
                  复制 /migrate-chat
                </button>
              </div>
            </div>
          </div>

          {/* Export Panel */}
          <div className="panel-section">
            <h3>📦 导出小说、聊天记录与资产</h3>

            {/* 1. Clean Novel Export */}
            <div className="export-block">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                  1. 纯小说导出（去除状态栏，可分章）
                </div>
                {camp && (
                  <button
                    className="btn sm"
                    title="让 rp-studio-editor 为本剧目进行文学润色与定制分章"
                    onClick={() =>
                      copyText(
                        `/export-novel 请将剧目「${camp.name}」(ID: ${camp.id}) 润色并整理导出为高质量小说成稿。`,
                        '已复制 /export-novel 指令，请切到 rp-studio-editor 粘贴发送',
                      )
                    }
                  >
                    ✨ Studio 精修成书
                  </button>
                )}
              </div>
              <div className="row" style={{ gap: 12, marginBottom: 8 }}>
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={novelIncludeUser}
                    onChange={(e) => setNovelIncludeUser(e.target.checked)}
                  />
                  保留玩家行动线
                </label>
                <label className="row" style={{ fontSize: 12, gap: 4 }}>
                  每章楼层数：
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={novelChapterSize}
                    onChange={(e) =>
                      setNovelChapterSize(Math.max(1, Math.min(50, Number(e.target.value) || 8)))
                    }
                    style={{ width: 54, padding: '2px 6px', fontSize: 12 }}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <button
                  className="btn sm primary"
                  disabled={busy || exporting || !camp}
                  onClick={() =>
                    handleExportTextAsset('novel_html', {
                      includeUserActions: novelIncludeUser,
                      chapterSize: novelChapterSize,
                    })
                  }
                >
                  单文件电子书 (.html)
                </button>
                <button
                  className="btn sm"
                  disabled={busy || exporting || !camp}
                  onClick={() =>
                    handleExportTextAsset('novel_md', {
                      includeUserActions: novelIncludeUser,
                      chapterSize: novelChapterSize,
                    })
                  }
                >
                  纯净小说 (.md)
                </button>
                <button
                  className="btn sm"
                  disabled={busy || exporting || !camp}
                  onClick={() =>
                    handleExportTextAsset('novel_txt', {
                      includeUserActions: novelIncludeUser,
                      chapterSize: novelChapterSize,
                    })
                  }
                >
                  纯文本小说 (.txt)
                </button>
              </div>
            </div>

            {/* 2. Full Campaign Archive / SillyTavern Chat / Bundle */}
            <div className="export-block" style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 6 }}>
                2. 完整对话归档、酒馆互通与整局备份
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
                {Boolean(state.archive?.trim()) && (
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
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <button
                  className="btn sm primary"
                  disabled={busy || exporting || !camp}
                  onClick={() => handleExportMarkdown(false)}
                >
                  {exporting ? '生成中…' : '完整对话 (.md)'}
                </button>
                <button
                  className="btn sm"
                  disabled={busy || exporting || !camp}
                  onClick={() => handleExportMarkdown(true)}
                  title="导出全文并直接复制到剪贴板"
                >
                  复制完整 Markdown
                </button>
                <button
                  className="btn sm"
                  disabled={busy || exporting || !camp}
                  onClick={() =>
                    handleExportTextAsset('st_chat_jsonl', { includeOoc: exportOoc })
                  }
                  title="导出为 SillyTavern 原生 .jsonl 聊天记录，可直接导入酒馆继续玩"
                >
                  导出酒馆聊天 (.jsonl)
                </button>
                <button
                  className="btn sm"
                  disabled={busy || exporting || !camp}
                  onClick={() => handleExportTextAsset('campaign_bundle')}
                  title="包含全部分支、变量及关联的角色卡、预设和世界书，可用于换机迁移"
                >
                  整局全量备份 (.json)
                </button>
              </div>
            </div>

            {/* 3. Single Asset Exporters (Card / Worldbook / Preset) */}
            <div className="export-block" style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 6 }}>
                3. 导出角色卡、世界书与预设
              </div>
              <div className="form-grid" style={{ gap: 8 }}>
                <div className="row" style={{ gap: 6 }}>
                  <select
                    value={exportCardId}
                    onChange={(e) => setExportCardId(e.target.value)}
                    disabled={state.cards.length === 0}
                    style={{ flex: 1, minWidth: 120 }}
                  >
                    {state.cards.map((c) => (
                      <option key={c.id} value={c.id}>
                        角色卡：{c.name}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn sm primary"
                    disabled={busy || exporting || !exportCardId}
                    onClick={() => handleExportCardPng(exportCardId)}
                  >
                    导出 PNG
                  </button>
                  <button
                    className="btn sm"
                    disabled={busy || exporting || !exportCardId}
                    onClick={() => handleExportTextAsset('card_json', { cardId: exportCardId })}
                  >
                    导出 JSON
                  </button>
                </div>

                {state.worldbooks.length > 0 && (
                  <div className="row" style={{ gap: 6 }}>
                    <select
                      value={exportWbId}
                      onChange={(e) => setExportWbId(e.target.value)}
                      style={{ flex: 1, minWidth: 120 }}
                    >
                      {state.worldbooks.map((w) => (
                        <option key={w.id} value={w.id}>
                          世界书：{w.name}（{w.entryCount} 条）
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn sm"
                      disabled={busy || exporting || !exportWbId}
                      onClick={() =>
                        handleExportTextAsset('worldbook_json', { worldbookId: exportWbId })
                      }
                    >
                      导出 ST 世界书 (.json)
                    </button>
                  </div>
                )}

                {state.presets.length > 0 && (
                  <div className="row" style={{ gap: 6 }}>
                    <select
                      value={exportPresetId}
                      onChange={(e) => setExportPresetId(e.target.value)}
                      style={{ flex: 1, minWidth: 120 }}
                    >
                      {state.presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          预设：{p.name}
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn sm"
                      disabled={busy || exporting || !exportPresetId}
                      onClick={() =>
                        handleExportTextAsset('preset_native_json', { presetId: exportPresetId })
                      }
                      title="完整保留 AgyTavern 模块、伴生脚本、快捷指令与自定义样式"
                    >
                      导出原生 JSON
                    </button>
                    <button
                      className="btn sm"
                      disabled={busy || exporting || !exportPresetId}
                      onClick={() =>
                        handleExportTextAsset('preset_st_json', { presetId: exportPresetId })
                      }
                      title="转换为 SillyTavern OpenAI 预设格式"
                    >
                      导出 ST JSON
                    </button>
                  </div>
                )}
              </div>
            </div>

            {lastExported && (
              <div
                className="row"
                style={{
                  marginTop: 10,
                  paddingTop: 8,
                  borderTop: '1px solid var(--border-subtle)',
                  fontSize: 11.5,
                  color: 'var(--text-muted)',
                  gap: 6,
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  最近导出：<code>{lastExported.savedPath || lastExported.filename}</code>
                  {lastExported.content ? `（${lastExported.content.length} 字）` : ''}
                </span>
                {lastExported.savedPath && (
                  <button
                    className="btn sm"
                    onClick={() =>
                      copyText(lastExported.savedPath!, `已复制导出文件路径`)
                    }
                  >
                    复制路径
                  </button>
                )}
                {lastExported.savedFileUri && canOpenFile && (
                  <button
                    className="btn sm"
                    onClick={() => openFile(lastExported.savedFileUri!)}
                  >
                    打开文件
                  </button>
                )}
                {lastExported.content && (
                  <button
                    className="btn sm"
                    onClick={() =>
                      copyText(lastExported.content!, `已复制 ${lastExported.filename}`)
                    }
                  >
                    复制内容
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Read-only SillyTavern Catalog */}
          <div className="panel-section">
            <h3>从本地 SillyTavern 导入（{state.stCatalog?.stRoot || '未配置'}）</h3>
            {state.stCatalog?.stRoot ? (
              <>
                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                  预设：简单预设可直接导入；含 EJS 或复杂脚本的建议到{' '}
                  <code>rp-studio-editor</code> 运行 <code>/port-preset</code> 精译
                </p>
                <div className="import-list" style={{ marginBottom: 12 }}>
                  {state.stCatalog.presets.map((p) => (
                    <div key={p.relPath} className="import-row">
                      <span>{p.name}</span>
                      <div className="row" style={{ gap: 4 }}>
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() =>
                            callTool('rp_app_import_st', { kind: 'preset', relPath: p.relPath })
                          }
                        >
                          导入并激活
                        </button>
                        <button
                          className="btn sm"
                          title="复制给 rp-studio-editor 精译此预设"
                          onClick={() =>
                            copyText(
                              `/port-preset ${state.stCatalog.stRoot}/${p.relPath}`,
                              `已复制精译指令（${p.name}），请到 rp-studio-editor 粘贴发送`,
                            )
                          }
                        >
                          精译
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                  角色卡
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
                              createCampaignIfCard: false,
                            })
                          }
                        >
                          {isActive ? '重新导入' : '导入角色卡'}
                        </button>
                      </div>
                    );
                  })}
                </div>

                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                  世界书：导入后自动挂载到当前剧目
                </p>
                <div className="import-list" style={{ marginBottom: 12 }}>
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

                {Array.isArray(state.stCatalog.chats) && state.stCatalog.chats.length > 0 && (
                  <>
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                      聊天记录：导入为新剧目，可接着续写
                    </p>
                    <div className="import-list">
                      {state.stCatalog.chats.slice(0, 40).map((ch) => (
                        <div key={ch.relPath} className="import-row">
                          <span>
                            <span className="tag">{ch.characterDir}</span> {ch.name}
                          </span>
                          <button
                            className="btn sm"
                            disabled={busy}
                            onClick={() =>
                              callTool('rp_app_import_st', { kind: 'chat', relPath: ch.relPath })
                            }
                          >
                            导入续写
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </>
            ) : (
              <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                未配置本地 SillyTavern 目录。可用上方上传区导入文件，或设置环境变量 <code>AGY_TAVERN_ST_DATA</code> 指向酒馆的 <code>data/default-user</code> 目录。
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
};

const VarsInlineEditor: React.FC<{
  vars: Record<string, unknown>;
  busy: boolean;
  onSave: (nextVars: Record<string, unknown>) => Promise<void>;
}> = ({ vars, busy, onSave }) => {
  const serialized = useMemo(() => JSON.stringify(vars || {}, null, 2), [vars]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(serialized);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!editing) {
      setDraft(serialized);
      setErr('');
    }
  }, [serialized, editing]);

  const count = Object.keys(vars || {}).length;

  if (!editing) {
    return (
      <div>
        {count > 0 ? (
          <pre className="popover-vars-pre" style={{ maxHeight: 220, marginBottom: 8 }}>
            {serialized}
          </pre>
        ) : (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
            当前分支 <code>vars.json</code> 为空（<code>{'{}'}</code>）。
          </div>
        )}
        <button
          type="button"
          className="btn sm"
          disabled={busy}
          onClick={() => {
            setDraft(serialized);
            setErr('');
            setEditing(true);
          }}
        >
          编辑 vars.json
        </button>
      </div>
    );
  }

  return (
    <div>
      <textarea
        rows={8}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        style={{
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: 11.5,
          lineHeight: 1.5,
        }}
      />
      {err && <div style={{ color: 'var(--danger)', fontSize: 11.5, marginTop: 4 }}>{err}</div>}
      <div className="row" style={{ gap: 6, marginTop: 8 }}>
        <button
          type="button"
          className="btn sm primary"
          disabled={busy}
          onClick={async () => {
            try {
              const parsed = JSON.parse(draft);
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                setErr('vars.json 顶层必须是 JSON 对象');
                return;
              }
              setErr('');
              await onSave(parsed as Record<string, unknown>);
              setEditing(false);
            } catch (e) {
              setErr(`JSON 语法错误：${e instanceof Error ? e.message : String(e)}`);
            }
          }}
        >
          保存 vars.json
        </button>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setEditing(false);
            setErr('');
          }}
        >
          取消
        </button>
      </div>
    </div>
  );
};
