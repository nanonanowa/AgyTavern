export interface RailNavItem {
  key: string;
  label: string;
  badge?: string;
  preview: string;
  kind: 'opening' | 'theater' | 'ooc';
  arc: number;
  floor: number;
  timestamp?: string;
  starred?: boolean;
  folded?: boolean;
}

export interface RailSingleEntry {
  kind: 'single';
  id: string;
  item: RailNavItem;
}

export interface RailGroupEntry {
  kind: 'group';
  id: string;
  arc: number;
  title: string;
  subtitle: string;
  items: RailNavItem[];
  hasStarred: boolean;
  starCount: number;
}

export type RailEntry = RailSingleEntry | RailGroupEntry;

function formatShortClock(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatGroupTimeSpan(items: RailNavItem[]): string {
  const dated = items.filter((i) => i.timestamp && !Number.isNaN(Date.parse(i.timestamp)));
  if (dated.length === 0) return '';
  const first = new Date(dated[0].timestamp!);
  const last = new Date(dated[dated.length - 1].timestamp!);
  const sameDay =
    first.getFullYear() === last.getFullYear() &&
    first.getMonth() === last.getMonth() &&
    first.getDate() === last.getDate();
  const datePart = `${first.getMonth() + 1}月${first.getDate()}日`;
  const t1 = formatShortClock(dated[0].timestamp);
  const t2 = formatShortClock(dated[dated.length - 1].timestamp);
  if (dated.length === 1 || (sameDay && t1 === t2)) {
    return `${datePart} ${t1}`;
  }
  if (sameDay) {
    return `${datePart} ${t1}–${t2}`;
  }
  return `${datePart} – ${last.getMonth() + 1}月${last.getDate()}日`;
}

/**
 * Antigravity-style adaptive minimap grouping:
 * - Short threads (<= maxUngrouped): every floor stays an individual dot.
 * - Longer threads: keeps the latest `tailDots` floors as crisp individual dots at the bottom,
 *   and folds earlier floors into compact vertical capsules grouped cleanly by Arc + balanced chunk size.
 */
export function buildRailEntries(
  navItems: RailNavItem[],
  opts: {
    maxUngrouped?: number;
    tailDots?: number;
    targetMaxGroups?: number;
    minGroupSize?: number;
  } = {},
): RailEntry[] {
  const maxUngrouped = opts.maxUngrouped ?? 16;
  const tailDots = opts.tailDots ?? 12;
  const targetMaxGroups = opts.targetMaxGroups ?? 8;
  const minGroupSize = opts.minGroupSize ?? 8;

  if (navItems.length <= maxUngrouped) {
    return navItems.map((item) => ({
      kind: 'single',
      id: item.key,
      item,
    }));
  }

  const splitAt = Math.max(0, navItems.length - tailDots);
  const headItems = navItems.slice(0, splitAt);
  const tailItems = navItems.slice(splitAt);

  // Partition headItems into contiguous same-arc runs so capsules respect arc boundaries
  const arcRuns: Array<{ arc: number; items: RailNavItem[] }> = [];
  for (const item of headItems) {
    const lastRun = arcRuns[arcRuns.length - 1];
    if (lastRun && lastRun.arc === item.arc) {
      lastRun.items.push(item);
    } else {
      arcRuns.push({ arc: item.arc, items: [item] });
    }
  }

  const hasMultiArc =
    navItems.some((i) => i.arc > 1) || new Set(navItems.map((i) => i.arc)).size > 1;
  const chunkSize = Math.max(minGroupSize, Math.ceil(headItems.length / targetMaxGroups));
  const entries: RailEntry[] = [];
  let grpCounter = 0;

  for (const run of arcRuns) {
    if (run.items.length <= chunkSize) {
      entries.push(makeGroupEntry(grpCounter++, run.arc, run.items, hasMultiArc));
      continue;
    }
    const numChunks = Math.ceil(run.items.length / chunkSize);
    const balancedSize = Math.ceil(run.items.length / numChunks);
    for (let i = 0; i < run.items.length; i += balancedSize) {
      const slice = run.items.slice(i, i + balancedSize);
      if (slice.length > 0) {
        entries.push(makeGroupEntry(grpCounter++, run.arc, slice, hasMultiArc));
      }
    }
  }

  for (const item of tailItems) {
    entries.push({
      kind: 'single',
      id: item.key,
      item,
    });
  }

  return entries;
}

function makeGroupEntry(
  idx: number,
  arc: number,
  items: RailNavItem[],
  hasMultiArc: boolean,
): RailGroupEntry {
  const first = items[0];
  const last = items[items.length - 1];
  const span = first.label === last.label ? first.label : `${first.label} – ${last.label}`;
  const title = hasMultiArc ? `第 ${arc} 段 · ${span}` : span;
  const starCount = items.filter((i) => i.starred).length;
  const timeSpan = formatGroupTimeSpan(items);
  const subParts = [
    timeSpan,
    `${items.length} 楼`,
    starCount > 0 ? `★ ${starCount}` : '',
  ].filter(Boolean);

  return {
    kind: 'group',
    id: `rail-grp-${idx}-${first.key}`,
    arc,
    title,
    subtitle: subParts.join(' · '),
    items,
    hasStarred: starCount > 0,
    starCount,
  };
}

export function formatRailItemClock(iso?: string): string {
  return formatShortClock(iso);
}
