import React, { useEffect, useMemo, useState } from 'react';
import { computeLineDiff } from '../shared/diff.js';
import { RpMarkdown } from './markdown';
import {
  formatBytes,
  formatShortTime,
  type CallToolFn,
  type CopyTextFn,
  type RequestConfirmFn,
  type SendToChatFn,
  type ShowToastFn,
  type StudioState,
} from './ui-types';

type ArchiveViewMode = 'edit' | 'preview' | 'diff';
type TasteScope = 'campaign' | 'global';

export interface ArchiveTabProps {
  state: StudioState;
  busy: boolean;
  canSendMessage: boolean;
  confirmKey: string | null;
  archiveEditor: string;
  setArchiveEditor: (val: string) => void;
  keepTailDraft: number;
  setKeepTailDraft: (val: number) => void;
  warnKDraft: number;
  setWarnKDraft: (val: number) => void;
  callTool: CallToolFn;
  requestConfirm: RequestConfirmFn;
  copyText: CopyTextFn;
  sendToChat: SendToChatFn;
  showToast: ShowToastFn;
  readerWidthPx: number;
}

export const ArchiveTab: React.FC<ArchiveTabProps> = ({
  state,
  busy,
  canSendMessage,
  confirmKey,
  archiveEditor,
  setArchiveEditor,
  keepTailDraft,
  setKeepTailDraft,
  warnKDraft,
  setWarnKDraft,
  callTool,
  requestConfirm,
  copyText,
  sendToChat,
  showToast,
  readerWidthPx,
}) => {
  const camp = state.activeCampaign;
  const [viewMode, setViewMode] = useState<ArchiveViewMode>('edit');
  const [diffChangesOnly, setDiffChangesOnly] = useState(false);
  const [keepTailInput, setKeepTailInput] = useState(String(keepTailDraft));
  const [warnKInput, setWarnKInput] = useState(String(warnKDraft));

  useEffect(() => {
    setKeepTailInput(String(keepTailDraft));
  }, [keepTailDraft]);

  useEffect(() => {
    setWarnKInput(String(warnKDraft));
  }, [warnKDraft]);

  const parsedKeepTail = (() => {
    const n = Number(keepTailInput);
    return Number.isFinite(n) ? Math.max(0, Math.min(50, Math.round(n))) : keepTailDraft;
  })();
  const parsedWarnK = (() => {
    const n = Number(warnKInput);
    return Number.isFinite(n) ? Math.max(10, Math.min(2000, Math.round(n))) : warnKDraft;
  })();
  const paramsDirty = Boolean(
    camp &&
      (parsedKeepTail !== (camp.keepTailTurns ?? 15) ||
        parsedWarnK !== (camp.warnTokenK ?? 110)),
  );

  const commitArchiveParams = async (nextKeepTail = parsedKeepTail, nextWarnK = parsedWarnK) => {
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
      showToast(`已保存参数：保留尾部 ${nextKeepTail} 轮 · 提醒阈值 ${nextWarnK}k（立即生效）`, 'ok');
    }
  };

  // Snapshot preview state
  const [loadingSnap, setLoadingSnap] = useState<string | null>(null);
  const [previewedSnap, setPreviewedSnap] = useState<{
    filename: string;
    content: string;
  } | null>(null);

  // Taste anchors state
  const [tasteScope, setTasteScope] = useState<TasteScope>('campaign');
  const [campaignTasteDraft, setCampaignTasteDraft] = useState(state.tasteAnchors?.campaign || '');
  const [globalTasteDraft, setGlobalTasteDraft] = useState(state.tasteAnchors?.global || '');

  // Keep taste drafts synced when campaign switches or server updates tasteAnchors
  useEffect(() => {
    setCampaignTasteDraft(state.tasteAnchors?.campaign || '');
  }, [camp?.id, state.tasteAnchors?.campaign]);

  useEffect(() => {
    setGlobalTasteDraft(state.tasteAnchors?.global || '');
  }, [state.tasteAnchors?.global]);

  // Reset snapshot preview when campaign or branch switches
  useEffect(() => {
    setPreviewedSnap(null);
  }, [camp?.id, state.activeBranch?.id]);

  const diffResult = useMemo(
    () => computeLineDiff(state.archive || '', archiveEditor),
    [state.archive, archiveEditor],
  );

  const displayedDiffLines = useMemo(() => {
    if (!diffChangesOnly) return diffResult.lines;
    return diffResult.lines.filter((l) => l.type !== 'same');
  }, [diffResult.lines, diffChangesOnly]);

  const normalizedEditor = archiveEditor.trim();
  const normalizedActive = (state.archive || '').trim();
  const hasPendingDraft = Boolean(state.archiveDraft?.trim());
  const hasArchiveChanges =
    Boolean(normalizedEditor) &&
    (hasPendingDraft || normalizedEditor !== normalizedActive);

  const snapshots = state.archiveSnapshots || [];
  const activeTasteDraft = tasteScope === 'campaign' ? campaignTasteDraft : globalTasteDraft;
  const setActiveTasteDraft = (val: string) => {
    if (tasteScope === 'campaign') setCampaignTasteDraft(val);
    else setGlobalTasteDraft(val);
  };

  const handleReadSnapshot = async (filename: string) => {
    if (previewedSnap?.filename === filename) {
      setPreviewedSnap(null);
      return;
    }
    setLoadingSnap(filename);
    try {
      const res = await callTool('rp_app_archive_ops', {
        action: 'read_snapshot',
        filename,
      });
      const sc = res?.structuredContent as
        | { snapshotFilename?: string; snapshotContent?: string }
        | undefined;
      if (sc && typeof sc.snapshotContent === 'string') {
        setPreviewedSnap({
          filename: sc.snapshotFilename || filename,
          content: sc.snapshotContent,
        });
      } else if (!res?.isError) {
        showToast('未能读取到快照正文', 'error');
      }
    } finally {
      setLoadingSnap(null);
    }
  };

  return (
    <div className="reader-column" style={{ maxWidth: readerWidthPx }}>
      {/* Main 6-Dim Live Director Archive Editor */}
      <div className="panel-section">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>
            6 维活态导演档案{' '}
            {state.activeBranch && <span className="tag">{state.activeBranch.label}</span>}{' '}
            {state.archiveDraft ? (
              <span className="tag gold">有待审阅的新草案</span>
            ) : state.archive ? (
              <span className="tag">当前生效版本</span>
            ) : (
              <span className="tag">尚无归档</span>
            )}
          </h3>
          <div className="mode-pill" role="tablist" aria-label="档案视图模式">
            <button
              type="button"
              className={viewMode === 'edit' ? 'active' : ''}
              onClick={() => setViewMode('edit')}
            >
              编辑
            </button>
            <button
              type="button"
              className={viewMode === 'preview' ? 'active' : ''}
              onClick={() => setViewMode('preview')}
            >
              预览
            </button>
            <button
              type="button"
              className={viewMode === 'diff' ? 'active' : ''}
              onClick={() => setViewMode('diff')}
            >
              与当前档 Diff
            </button>
          </div>
        </div>

        {state.branches && state.branches.length >= 2 && (
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8, fontSize: 12 }}>
            <span style={{ color: 'var(--text-muted)' }}>
              🌳 档案与压缩按分支完全隔离，切换可检视或回滚任意支线档案：
            </span>
            <select
              disabled={busy}
              value={state.activeBranch?.id || ''}
              style={{ padding: '3px 8px', fontSize: 11.5, maxWidth: 260 }}
              onChange={(e) => {
                if (e.target.value) {
                  callTool('rp_app_update_campaign', {
                    action: 'switch_branch',
                    branchId: e.target.value,
                  });
                }
              }}
            >
              {state.branches.map((b) => {
                const prefix = '　'.repeat(Math.min(4, b.depth)) + (b.depth > 0 ? '└ ' : '');
                return (
                  <option key={b.id} value={b.id}>
                    {prefix}
                    {b.label}
                    {b.hasDraft ? ' · 📝草案' : b.hasArchive ? ' · 已归档' : ''}
                  </option>
                );
              })}
            </select>
          </div>
        )}

        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
          绝不使用 AGY 内置通用压缩。上下文变长时在左侧对话发送 <code>/rp-compact</code> 生成草案（支持场景中途无痕断点）→ 在此审改或对照 Diff → 点击「确认压缩并归档」后新开对话即可无缝续写（自动携带新版档案 + 最近 {keepTailDraft} 轮原文）。
        </p>

        <div className="row" style={{ marginBottom: 10 }}>
          {canSendMessage && (
            <button
              className="btn"
              disabled={busy || !camp}
              onClick={() =>
                sendToChat(
                  '/rp-compact 请按 6 维活态导演档案模板压缩当前上下文，生成草案并提交至侧边栏。',
                )
              }
            >
              生成压缩档案草案
            </button>
          )}
          <label style={{ fontSize: 12 }}>
            保留尾部轮数：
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
              onBlur={() => {
                void commitArchiveParams();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                }
              }}
              style={{ width: 64, marginLeft: 4 }}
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
              onBlur={() => {
                void commitArchiveParams();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                }
              }}
              style={{ width: 76, marginLeft: 4 }}
            />
          </label>
          {camp && (
            <button
              className={`btn sm ${paramsDirty ? 'primary' : ''}`}
              disabled={busy || !paramsDirty}
              onClick={() => void commitArchiveParams()}
              title="保存保留尾部轮数与提醒阈值（立即在当前对话与进度条生效）"
            >
              {paramsDirty ? '保存参数' : '已生效'}
            </button>
          )}
          {state.archiveDraft && camp && (
            <button
              className={`btn sm ${confirmKey === 'archive:discard' ? 'danger' : ''}`}
              disabled={busy}
              title="丢弃待审阅的草案并恢复当前生效档案"
              onClick={() =>
                requestConfirm('archive:discard', async () => {
                  await callTool('rp_app_archive_ops', { action: 'discard_draft' });
                  setArchiveEditor(state.archive || '');
                })
              }
            >
              {confirmKey === 'archive:discard' ? '确认放弃草案？' : '放弃草案'}
            </button>
          )}
        </div>

        {viewMode === 'edit' && (
          <textarea
            rows={18}
            value={archiveEditor}
            onChange={(e) => setArchiveEditor(e.target.value)}
            placeholder={
              state.sixDimTemplate
                ? `尚无压缩档案。上下文变长时在左侧对话发送 /rp-compact 自动生成草案，或参考以下默认 6 维结构手动编写：\n\n${state.sixDimTemplate}`
                : '尚无压缩档案。在左侧对话发送 /rp-compact 自动生成草案，或在此手动编写…'
            }
          />
        )}

        {viewMode === 'preview' && (
          <div className="archive-preview-box">
            {archiveEditor.trim() ? (
              <RpMarkdown className="prose" style={{ fontSize: 13.5, lineHeight: 1.75 }} text={archiveEditor} />
            ) : (
              <div className="empty-state" style={{ padding: '18px 0' }}>
                尚无压缩档案内容（可在左侧对话发送 <code>/rp-compact</code> 自动生成草案）。
              </div>
            )}
          </div>
        )}

        {viewMode === 'diff' && (
          <div className="diff-container">
            <div className="diff-summary-bar">
              <div className="row">
                <span className="diff-badge add">+{diffResult.added}</span>
                <span className="diff-badge del">-{diffResult.removed}</span>
                <span className="tag">未变 {diffResult.unchanged} 行</span>
              </div>
              <label className="row" style={{ fontSize: 11.5, color: 'var(--text-muted)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={diffChangesOnly}
                  onChange={(e) => setDiffChangesOnly(e.target.checked)}
                />
                仅看变更行
              </label>
            </div>
            {diffResult.added === 0 && diffResult.removed === 0 ? (
              <div className="empty-state" style={{ padding: '18px 12px', fontSize: 12.5 }}>
                当前编辑区与已生效档案完全一致，无差异。
              </div>
            ) : (
              <div className="diff-lines">
                {displayedDiffLines.map((line, idx) => (
                  <div key={idx} className={`diff-line ${line.type}`}>
                    <span className="diff-lno">
                      {line.type === 'add' ? '' : line.oldLine ?? ''}
                    </span>
                    <span className="diff-lno">
                      {line.type === 'del' ? '' : line.newLine ?? ''}
                    </span>
                    <span className="diff-sign">
                      {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                    </span>
                    <span className="diff-text">{line.text || ' '}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="row" style={{ marginTop: 10, justifyContent: 'space-between' }}>
          <button
            className="btn"
            disabled={busy || !camp || !hasArchiveChanges}
            title={hasArchiveChanges ? '保存修改后的档案并继续留在当前对话' : '档案内容与当前生效版本一致，暂无变动'}
            onClick={() =>
              callTool('rp_app_commit_archive', {
                archiveMarkdown: archiveEditor,
                advanceArc: false,
                keepTailTurns: keepTailDraft,
                warnTokenK: warnKDraft,
              })
            }
          >
            仅保存档案（继续当前对话）
          </button>
          <button
            className="btn primary"
            disabled={busy || !camp || !hasArchiveChanges}
            title={hasArchiveChanges ? '归档新版档案、截取尾部原文并推进至下一段' : '档案内容与当前生效版本一致，暂无变动'}
            onClick={() =>
              callTool('rp_app_commit_archive', {
                archiveMarkdown: archiveEditor,
                advanceArc: true,
                keepTailTurns: keepTailDraft,
                warnTokenK: warnKDraft,
              })
            }
          >
            确认压缩并归档（准备新对话续接）
          </button>
        </div>
      </div>

      {/* Collapsible Historical Snapshots (archive-snapshots/) */}
      <details className="vars-drawer" open={Boolean(previewedSnap)}>
        <summary>
          <span className="vars-drawer-title">
            🕰 历史压缩快照（archive-snapshots/ · {snapshots.length} 份）
          </span>
          <span className="tag">{snapshots.length > 0 ? '可预览 / 回滚' : '暂无备份'}</span>
        </summary>
        <div className="drawer-body">
          {snapshots.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 2px' }}>
              尚未产生压缩快照；每次执行「保存/压缩归档」时，系统会自动把上一版档案备份到 <code>archive-snapshots/</code>。
            </div>
          ) : (
            <div className="module-stack">
              {snapshots.map((snap) => {
                const isOpen = previewedSnap?.filename === snap.filename;
                const cKey = `snap:restore:${snap.filename}`;
                return (
                  <div key={snap.filename} className="module-card">
                    <div className="module-card-head">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ gap: 6 }}>
                          <strong style={{ fontSize: 12 }}>{snap.filename}</strong>
                          <span className="tag">{formatShortTime(snap.createdAt)}</span>
                          <span className="tag">{formatBytes(snap.sizeBytes)}</span>
                        </div>
                        {snap.preview && (
                          <div className="snap-preview-snippet">{snap.preview}</div>
                        )}
                      </div>
                      <div className="row">
                        <button
                          className={`btn sm ${isOpen ? 'primary' : ''}`}
                          disabled={busy || loadingSnap === snap.filename}
                          onClick={() => handleReadSnapshot(snap.filename)}
                        >
                          {loadingSnap === snap.filename ? '读取中…' : isOpen ? '收起预览' : '预览'}
                        </button>
                        <button
                          className={`btn sm ${confirmKey === cKey ? 'danger' : ''}`}
                          disabled={busy || !camp}
                          title="将当前档案回滚为该快照版本（会先自动备份当前版）"
                          onClick={() =>
                            requestConfirm(cKey, async () => {
                              await callTool('rp_app_archive_ops', {
                                action: 'restore_snapshot',
                                filename: snap.filename,
                              });
                              setPreviewedSnap(null);
                            })
                          }
                        >
                          {confirmKey === cKey ? '确认回滚？' : '回滚到此版'}
                        </button>
                      </div>
                    </div>
                    {isOpen && previewedSnap && (
                      <div className="snap-content-box">
                        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 6 }}>
                          <button
                            className="btn sm"
                            onClick={() =>
                              copyText(previewedSnap.content, `已复制快照 ${snap.filename}`)
                            }
                          >
                            复制正文
                          </button>
                          <button
                            className="btn sm"
                            onClick={() => {
                              setArchiveEditor(previewedSnap.content);
                              setViewMode('diff');
                              showToast('已载入编辑区并切至 Diff 对照（尚未保存）', 'info');
                            }}
                          >
                            载入并 Diff 对照
                          </button>
                        </div>
                        <pre className="inspector-pre" style={{ borderRadius: 6 }}>
                          {previewedSnap.content}
                        </pre>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>

      {/* Player Taste Anchors (taste-anchors.md) */}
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
          <span>开局自动注入到 SessionStart（静态前缀缓存）</span>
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
    </div>
  );
};
