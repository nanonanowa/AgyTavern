import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RpMarkdown } from './markdown';
import {
  formatShortTime,
  type CallToolFn,
  type CopyTextFn,
  type StudioState,
  type TurnItem,
} from './ui-types';

export interface LogsTabProps {
  state: StudioState;
  busy: boolean;
  callTool: CallToolFn;
  copyText: CopyTextFn;
  readerWidthPx: number;
}

interface SearchFloorsPayload {
  turns?: TurnItem[];
  total?: number;
  hasMore?: boolean;
  usedQuery?: string;
}

const PAGE_SIZE = 50;

export const LogsTab: React.FC<LogsTabProps> = ({
  state,
  busy,
  callTool,
  copyText,
  readerWidthPx,
}) => {
  const camp = state.activeCampaign;
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [selectedArc, setSelectedArc] = useState<number | undefined>(undefined);
  const [includeCurrentArc, setIncludeCurrentArc] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);

  const [turns, setTurns] = useState<TurnItem[]>(state.archivedTurnsPreview || []);
  const [total, setTotal] = useState<number>(
    state.archivedTotalCount ?? state.archivedTurnsPreview?.length ?? 0,
  );
  const [hasMore, setHasMore] = useState(false);
  const [usedQuery, setUsedQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasLoadedServer, setHasLoadedServer] = useState(false);

  const reqSeqRef = useRef(0);

  const sortedArcs = useMemo(() => {
    const set = new Set<number>(state.arcNumbers || []);
    if (camp?.arcNumber) set.add(camp.arcNumber);
    return Array.from(set).sort((a, b) => a - b);
  }, [state.arcNumbers, camp?.arcNumber]);

  const effectiveIncludeCurrent =
    includeCurrentArc || (selectedArc !== undefined && selectedArc === camp?.arcNumber);

  const runSearch = useCallback(
    async (opts: {
      query: string;
      arc?: number;
      starredOnly: boolean;
      includeCurrentArc: boolean;
      offset: number;
      append: boolean;
    }) => {
      if (!camp) {
        setTurns([]);
        setTotal(0);
        setHasMore(false);
        return;
      }
      const seq = ++reqSeqRef.current;
      if (opts.append) setLoadingMore(true);
      else setSearching(true);

      try {
        const args: Record<string, unknown> = {
          limit: PAGE_SIZE,
          offset: opts.offset,
          starredOnly: opts.starredOnly,
          includeCurrentArc: opts.includeCurrentArc,
        };
        if (opts.query.trim()) args.query = opts.query.trim();
        if (typeof opts.arc === 'number') args.arc = opts.arc;

        const res = await callTool('rp_app_search_floors', args);
        if (seq !== reqSeqRef.current) return;

        const sc = res?.structuredContent as SearchFloorsPayload | undefined;
        if (sc && Array.isArray(sc.turns)) {
          setHasLoadedServer(true);
          setTotal(typeof sc.total === 'number' ? sc.total : sc.turns.length);
          setHasMore(Boolean(sc.hasMore));
          setUsedQuery(typeof sc.usedQuery === 'string' ? sc.usedQuery : opts.query.trim());
          if (opts.append) {
            setTurns((prev) => {
              const seen = new Set(prev.map((x) => x.id));
              const merged = [...prev];
              for (const item of sc.turns!) {
                if (!seen.has(item.id)) {
                  seen.add(item.id);
                  merged.push(item);
                }
              }
              return merged;
            });
          } else {
            setTurns(sc.turns);
          }
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setSearching(false);
          setLoadingMore(false);
        }
      }
    },
    [camp, callTool],
  );

  // Reset filters when campaign changes
  useEffect(() => {
    setSelectedArc(undefined);
    setIncludeCurrentArc(false);
    setStarredOnly(false);
    setQueryInput('');
    setAppliedQuery('');
    setUsedQuery('');
    setHasLoadedServer(false);
  }, [camp?.id]);

  // Fetch whenever campaign, filter chips, appliedQuery, or totalFloorCount changes
  useEffect(() => {
    if (!camp) {
      setTurns([]);
      setTotal(0);
      setHasMore(false);
      return;
    }
    runSearch({
      query: appliedQuery,
      arc: selectedArc,
      starredOnly,
      includeCurrentArc: effectiveIncludeCurrent,
      offset: 0,
      append: false,
    });
  }, [
    camp?.id,
    state.totalFloorCount,
    selectedArc,
    starredOnly,
    effectiveIncludeCurrent,
    appliedQuery,
    runSearch,
  ]);

  const handleSubmitSearch = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = queryInput.trim();
    if (trimmed === appliedQuery) {
      runSearch({
        query: trimmed,
        arc: selectedArc,
        starredOnly,
        includeCurrentArc: effectiveIncludeCurrent,
        offset: 0,
        append: false,
      });
    } else {
      setAppliedQuery(trimmed);
    }
  };

  const handleClearSearch = () => {
    setQueryInput('');
    setAppliedQuery('');
    setSelectedArc(undefined);
    setStarredOnly(false);
    setIncludeCurrentArc(false);
  };

  const handleLoadMore = () => {
    if (loadingMore || !hasMore) return;
    runSearch({
      query: appliedQuery,
      arc: selectedArc,
      starredOnly,
      includeCurrentArc: effectiveIncludeCurrent,
      offset: turns.length,
      append: true,
    });
  };

  const displayedTurns = hasLoadedServer ? turns : state.archivedTurnsPreview || [];
  const totalLabel = hasLoadedServer
    ? total
    : state.archivedTotalCount ?? displayedTurns.length;

  return (
    <div className="reader-column" style={{ maxWidth: readerWidthPx }}>
      <div className="panel-section">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>
            历史压缩归档日志{' '}
            <span className="tag gold">全剧共 {state.totalFloorCount || 0} 楼</span>
          </h3>
          <span className="tag">
            {searching ? '检索中…' : `共 ${totalLabel} 条结果`}
          </span>
        </div>

        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 10px' }}>
          支持 BM25 关键词检索（如 <code>银怀表 密室</code>）与楼层坐标直查（如{' '}
          <code>1-5, 12</code>），也支持模型通过 <code>rp_recall_floors</code> 按需闪回。
        </p>

        {/* Search Bar */}
        <form className="logs-search-row" onSubmit={handleSubmitSearch}>
          <input
            type="text"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            placeholder="搜索关键词（银怀表 密室）或楼层坐标（1-5, 12）…"
            style={{ flex: 1, minWidth: 160 }}
          />
          <button type="submit" className="btn primary sm" disabled={searching || !camp}>
            {searching ? '搜索中…' : '搜索'}
          </button>
          {(queryInput || appliedQuery || selectedArc !== undefined || starredOnly || includeCurrentArc) && (
            <button
              type="button"
              className="btn sm"
              disabled={searching}
              onClick={handleClearSearch}
              title="重置所有筛选条件"
            >
              清空
            </button>
          )}
        </form>

        {/* Per-Arc Filter Chips & Toggles */}
        <div className="arc-chips-bar">
          <button
            type="button"
            className={`filter-chip ${selectedArc === undefined ? 'active' : ''}`}
            disabled={searching}
            onClick={() => setSelectedArc(undefined)}
          >
            全部历史
          </button>
          {sortedArcs.map((arcNum) => {
            const isCur = camp?.arcNumber === arcNum;
            return (
              <button
                key={arcNum}
                type="button"
                className={`filter-chip ${selectedArc === arcNum ? 'active' : ''}`}
                disabled={searching}
                onClick={() => setSelectedArc(arcNum)}
              >
                第 {arcNum} 段{isCur ? '（本段）' : ''}
              </button>
            );
          })}
          <span className="arc-chips-sep" aria-hidden="true" />
          <button
            type="button"
            className={`filter-chip ${effectiveIncludeCurrent ? 'active' : ''}`}
            disabled={searching || (selectedArc !== undefined && selectedArc === camp?.arcNumber)}
            title="搜索与浏览范围是否包含当前正在进行的段落"
            onClick={() => setIncludeCurrentArc((v) => !v)}
          >
            包含本段
          </button>
          <button
            type="button"
            className={`filter-chip ${starredOnly ? 'active' : ''}`}
            disabled={searching}
            title="仅显示已标星（★）的高光或批注楼层"
            onClick={() => setStarredOnly((v) => !v)}
          >
            ★ 仅看标星
          </button>
        </div>

        {usedQuery && (
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 10 }}>
            当前检索词：<span className="tag gold">{usedQuery}</span> · 命中{' '}
            <strong>{totalLabel}</strong> 条（当前已载入 {displayedTurns.length} 条）
          </div>
        )}

        {/* Floors List */}
        {displayedTurns.map((t) => (
          <div
            key={t.id}
            className={`floor-card ${t.mode === 'chat' ? 'ooc-floor' : ''} ${
              t.starred ? 'starred-floor' : ''
            }`}
            style={{ marginBottom: 10 }}
          >
            <div className="floor-header">
              <div className="floor-meta">
                <span className="tag gold">
                  第 {t.arc} 段 · #{t.floor} {t.starred ? '★' : ''}
                </span>
                {t.mode === 'chat' && <span className="tag">OOC</span>}
                {t.status?.location && <span className="tag">📍 {t.status.location}</span>}
                {t.status?.mood && <span className="tag">💭 {t.status.mood}</span>}
                <span style={{ fontSize: 11 }}>{formatShortTime(t.timestamp)}</span>
              </div>
              <div className="floor-actions">
                <button
                  className="icon-btn"
                  disabled={busy}
                  onClick={() => copyText(t.game, `已复制第 #${t.floor} 楼正文`)}
                  title="一键复制本楼正文"
                >
                  复制
                </button>
              </div>
            </div>
            {t.starNote && (
              <div className="star-note-row">
                <span>★ 批注：{t.starNote}</span>
              </div>
            )}
            {t.userMessage && <div className="user-quote">{t.userMessage}</div>}
            <RpMarkdown
              className="prose"
              style={{ fontSize: 13.5, lineHeight: 1.7 }}
              text={t.game}
            />
            {t.panels && t.panels.length > 0 && (
              <div className="turn-panels">
                {t.panels.map((panel, pi) => (
                  <details key={panel.key || pi} className="turn-panel">
                    <summary className="turn-panel-summary">{panel.title}</summary>
                    <RpMarkdown className="turn-panel-body" text={panel.content} />
                  </details>
                ))}
              </div>
            )}
            {t.comment && (
              <div className="comment-box">
                <div className="comment-label">
                  {t.commentLabel || state.activePreset?.commentLabel || '💬 导演备注'}
                </div>
                <RpMarkdown text={t.comment} />
              </div>
            )}
          </div>
        ))}

        {!searching && displayedTurns.length === 0 && (
          <div className="empty-state">
            {appliedQuery || starredOnly || selectedArc !== undefined || includeCurrentArc
              ? '当前筛选条件下没有找到匹配的楼层，可调整搜索词或切换「包含本段」。'
              : '尚未执行过压缩归档，暂无已归档的历史楼层（可勾选「包含本段」检索当前段落）。'}
          </div>
        )}

        {hasMore && (
          <div className="row" style={{ justifyContent: 'center', marginTop: 12 }}>
            <button
              type="button"
              className="btn"
              disabled={loadingMore || searching}
              onClick={handleLoadMore}
            >
              {loadingMore
                ? '加载中…'
                : `加载更多（已显示 ${displayedTurns.length} / ${totalLabel}）`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
