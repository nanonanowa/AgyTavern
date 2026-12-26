import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import {
  applyCssSearchHighlights,
  buildReaderSearchIndex,
  clearCssSearchHighlights,
  findIndexedMatches,
  scrollRangeIntoReaderView,
  updateActiveCssSearchHighlight,
  type CssHighlightWindow,
  type IndexedSearchMatch,
  type ReaderSearchHitInfo,
  type ReaderSearchIndex,
} from './reader-search';

export interface ReaderSearchBarHandle {
  stepHit: (delta: 1 | -1) => boolean;
  focusAndSelect: () => void;
}

export interface ReaderSearchBarProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  stickyDockRef: React.RefObject<HTMLDivElement | null>;
  /** Changes only when floor DOM content changes (branch/campaign/turn count/revisions/filter). */
  contentVersion: string;
  /** Changes when campaign switches so stale query resets cleanly. */
  campaignKey: string;
  starredOnly: boolean;
  starredInArcCount: number;
  filteredCount: number;
  totalTurnsCount: number;
  onToggleStarredOnly: () => void;
  onClose: () => void;
}

const SEARCH_DEBOUNCE_MS = 60;

export const ReaderSearchBar = React.memo(
  forwardRef<ReaderSearchBarHandle, ReaderSearchBarProps>(function ReaderSearchBar(
    {
      containerRef,
      stickyDockRef,
      contentVersion,
      campaignKey,
      starredOnly,
      starredInArcCount,
      filteredCount,
      totalTurnsCount,
      onToggleStarredOnly,
      onClose,
    },
    ref,
  ) {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const hitRowElsRef = useRef<Record<number, HTMLButtonElement | null>>({});
    const isComposingRef = useRef(false);
    const debounceTimerRef = useRef<number | undefined>(undefined);

    const indexRef = useRef<{ version: string; data: ReaderSearchIndex } | null>(null);
    const matchesRef = useRef<IndexedSearchMatch[]>([]);
    const passiveWindowRef = useRef<CssHighlightWindow>({ start: 0, end: 0 });
    const prevQueryRef = useRef('');

    const [draft, setDraft] = useState('');
    const [activeQuery, setActiveQuery] = useState('');
    const [activeHitIdx, setActiveHitIdx] = useState(0);
    const [hitListOpen, setHitListOpen] = useState(true);
    const [stats, setStats] = useState<{
      items: ReaderSearchHitInfo[];
      total: number;
      matchedFloorCount: number;
      truncatedCount: number;
    }>({ items: [], total: 0, matchedFloorCount: 0, truncatedCount: 0 });

    // Reset query when switching campaigns
    const prevCampRef = useRef(campaignKey);
    useEffect(() => {
      if (campaignKey !== prevCampRef.current) {
        prevCampRef.current = campaignKey;
        indexRef.current = null;
        matchesRef.current = [];
        prevQueryRef.current = '';
        setDraft('');
        setActiveQuery('');
        setActiveHitIdx(0);
        setStats({ items: [], total: 0, matchedFloorCount: 0, truncatedCount: 0 });
        clearCssSearchHighlights();
      }
    }, [campaignKey]);

    // Clear highlights cleanly when search bar unmounts
    useEffect(() => {
      return () => {
        if (debounceTimerRef.current !== undefined) {
          window.clearTimeout(debounceTimerRef.current);
        }
        clearCssSearchHighlights();
      };
    }, []);

    // Run CSS Custom Highlight search whenever activeQuery or floor DOM contentVersion changes
    useEffect(() => {
      const q = activeQuery.trim();
      const queryChanged = prevQueryRef.current !== q;
      prevQueryRef.current = q;

      const container = containerRef.current;
      if (!q || !container) {
        matchesRef.current = [];
        passiveWindowRef.current = { start: 0, end: 0 };
        clearCssSearchHighlights();
        setStats((prev) =>
          prev.total === 0 && prev.items.length === 0
            ? prev
            : { items: [], total: 0, matchedFloorCount: 0, truncatedCount: 0 },
        );
        setActiveHitIdx(0);
        return;
      }

      // Build or reuse cached block-segmented text index (zero DOM mutations!)
      let idxObj = indexRef.current;
      if (!idxObj || idxObj.version !== contentVersion) {
        idxObj = { version: contentVersion, data: buildReaderSearchIndex(container) };
        indexRef.current = idxObj;
      }

      const found = findIndexedMatches(idxObj.data, q, 150);
      matchesRef.current = found.matches;
      setStats({
        items: found.items,
        total: found.matches.length,
        matchedFloorCount: found.matchedFloorCount,
        truncatedCount: found.truncatedCount,
      });

      if (found.matches.length === 0) {
        passiveWindowRef.current = { start: 0, end: 0 };
        clearCssSearchHighlights();
        setActiveHitIdx(0);
        return;
      }

      const nextIdx = queryChanged
        ? 0
        : Math.min(activeHitIdx, found.matches.length - 1);
      setActiveHitIdx(nextIdx);

      const { activeRange, window: nextWin } = applyCssSearchHighlights(found.matches, nextIdx);
      passiveWindowRef.current = nextWin;

      if (queryChanged && activeRange) {
        scrollRangeIntoReaderView(activeRange, container, stickyDockRef.current);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeQuery, contentVersion, containerRef, stickyDockRef]);

    const jumpToHit = useCallback(
      (rawIndex: number) => {
        const matches = matchesRef.current;
        const total = matches.length;
        const container = containerRef.current;
        if (total === 0 || !container) return;

        const wrapped = ((rawIndex % total) + total) % total;
        setActiveHitIdx(wrapped);

        const { activeRange, window: nextWin } = updateActiveCssSearchHighlight(
          matches,
          wrapped,
          passiveWindowRef.current,
        );
        passiveWindowRef.current = nextWin;

        if (activeRange) {
          scrollRangeIntoReaderView(activeRange, container, stickyDockRef.current);
        }
        if (hitListOpen) {
          hitRowElsRef.current[wrapped]?.scrollIntoView({ block: 'nearest' });
        }
      },
      [containerRef, stickyDockRef, hitListOpen],
    );

    const stepHit = useCallback(
      (delta: 1 | -1): boolean => {
        if (matchesRef.current.length === 0) return false;
        jumpToHit(activeHitIdx + delta);
        return true;
      },
      [activeHitIdx, jumpToHit],
    );

    useImperativeHandle(
      ref,
      () => ({
        stepHit,
        focusAndSelect: () => {
          inputRef.current?.focus();
          inputRef.current?.select();
        },
      }),
      [stepHit],
    );

    const flushQuery = (val: string) => {
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      setActiveQuery(val);
    };

    const scheduleQuery = (val: string, delayMs = SEARCH_DEBOUNCE_MS) => {
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
      }
      if (!val.trim()) {
        flushQuery('');
        return;
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = undefined;
        setActiveQuery(val);
      }, delayMs);
    };

    const trimmedActive = activeQuery.trim();
    const isPending = draft.trim() !== trimmedActive;

    return (
      <div className="sticky-search-bar">
        <div className="reader-filter-bar">
          <div className="reader-search-wrap">
            <input
              ref={inputRef}
              type="text"
              className="reader-search-input"
              value={draft}
              onChange={(e) => {
                const val = e.target.value;
                setDraft(val);
                if (!isComposingRef.current) {
                  scheduleQuery(val);
                }
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
                if (debounceTimerRef.current !== undefined) {
                  window.clearTimeout(debounceTimerRef.current);
                  debounceTimerRef.current = undefined;
                }
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                const val = e.currentTarget.value;
                setDraft(val);
                scheduleQuery(val, 40);
              }}
              placeholder="搜索并定位到行… (Enter 下一处 / Shift+Enter 上一处)"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (draft.trim() !== trimmedActive) {
                    flushQuery(draft);
                  } else {
                    stepHit(e.shiftKey ? -1 : 1);
                  }
                } else if (e.key === 'ArrowDown' && stats.total > 0 && !isPending) {
                  e.preventDefault();
                  stepHit(1);
                } else if (e.key === 'ArrowUp' && stats.total > 0 && !isPending) {
                  e.preventDefault();
                  stepHit(-1);
                } else if (e.key === 'Escape') {
                  if (draft || trimmedActive) {
                    setDraft('');
                    flushQuery('');
                  } else {
                    onClose();
                    e.currentTarget.blur();
                  }
                }
              }}
            />
            {draft && (
              <button
                type="button"
                className="reader-search-clear"
                onClick={() => {
                  setDraft('');
                  flushQuery('');
                  inputRef.current?.focus();
                }}
                title="清除搜索"
                aria-label="清除搜索"
              >
                ×
              </button>
            )}
          </div>

          {(trimmedActive || isPending) && (
            <div className="search-nav-group">
              <span
                className={`search-hit-count ${!isPending && stats.total === 0 ? 'empty' : ''}`}
                title={
                  isPending
                    ? '正在匹配…'
                    : `共在 ${stats.matchedFloorCount} 个楼层中命中 ${stats.total} 处`
                }
              >
                {isPending
                  ? '…'
                  : stats.total > 0
                    ? `${activeHitIdx + 1} / ${stats.total} 处`
                    : '0 处'}
              </span>
              <button
                type="button"
                className="icon-btn search-step-btn"
                disabled={isPending || stats.total === 0}
                onClick={() => stepHit(-1)}
                title="定位到上一处命中行（Shift+Enter / ↑）"
                aria-label="上一处命中"
              >
                ↑
              </button>
              <button
                type="button"
                className="icon-btn search-step-btn"
                disabled={isPending || stats.total === 0}
                onClick={() => stepHit(1)}
                title="定位到下一处命中行（Enter / ↓）"
                aria-label="下一处命中"
              >
                ↓
              </button>
              {!isPending && stats.total > 0 && (
                <button
                  type="button"
                  className={`filter-chip ${hitListOpen ? 'active' : ''}`}
                  onClick={() => setHitListOpen((v) => !v)}
                  title="展开/收起命中行列表"
                >
                  ≣ 命中行 ({stats.total})
                </button>
              )}
            </div>
          )}

          <button
            type="button"
            className={`filter-chip ${starredOnly ? 'active' : ''}`}
            onClick={onToggleStarredOnly}
            title="仅显示本段已标星楼层（快捷键 Alt+S 跳至下一标星）"
          >
            ★ 仅看标星 ({starredInArcCount})
          </button>
          {starredOnly && !trimmedActive && (
            <span className="tag gold" style={{ flexShrink: 0 }}>
              {filteredCount}/{totalTurnsCount}
            </span>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title="收起搜索栏"
          >
            ×
          </button>
        </div>

        {trimmedActive && !isPending && hitListOpen && stats.items.length > 0 && (
          <div className="reader-hit-list" role="listbox" aria-label="搜索命中行列表">
            {stats.items.map((hit) => {
              const isAct = hit.index === activeHitIdx;
              return (
                <button
                  key={`${hit.floorKey}-${hit.index}`}
                  ref={(el) => {
                    hitRowElsRef.current[hit.index] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isAct}
                  className={`reader-hit-row ${isAct ? 'active' : ''}`}
                  onClick={() => jumpToHit(hit.index)}
                >
                  <span className="reader-hit-floor">{hit.floorLabel}</span>
                  {hit.sectionLabel !== '正文' && (
                    <span className="reader-hit-sec">{hit.sectionLabel}</span>
                  )}
                  <span className="reader-hit-snippet">
                    {hit.prefix}
                    <mark className="reader-hit-kw">{hit.matchText}</mark>
                    {hit.suffix}
                  </span>
                </button>
              );
            })}
            {stats.truncatedCount > 0 && (
              <div
                style={{
                  padding: '5px 8px',
                  fontSize: 11,
                  color: 'var(--text-muted)',
                  textAlign: 'center',
                }}
              >
                列表仅展示前 {stats.items.length} 处（另有 {stats.truncatedCount} 处可用 ↑ / ↓ 跳转，或输入更长关键词缩小范围）
              </div>
            )}
          </div>
        )}
      </div>
    );
  }),
);
