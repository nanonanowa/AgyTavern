export interface DiffLine {
  type: 'same' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface LineDiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  unchanged: number;
}

const MAX_LCS_CELLS = 400_000;
const GREEDY_WINDOW = 80;

function splitLines(text: string): string[] {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length === 0) return [];
  const trimmedTrailing = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmedTrailing.split('\n');
}

function computeExactLcsDiff(
  midOld: string[],
  midNew: string[],
  oldBaseLine: number,
  newBaseLine: number,
): DiffLine[] {
  const m = midOld.length;
  const n = midNew.length;
  const cols = n + 1;
  const dp = new Uint32Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * cols;
    const nextRowOffset = (i + 1) * cols;
    const oldVal = midOld[i];
    for (let j = n - 1; j >= 0; j--) {
      if (oldVal === midNew[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (midOld[i] === midNew[j]) {
      out.push({
        type: 'same',
        text: midOld[i],
        oldLine: oldBaseLine + i,
        newLine: newBaseLine + j,
      });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      out.push({
        type: 'del',
        text: midOld[i],
        oldLine: oldBaseLine + i,
      });
      i++;
    } else {
      out.push({
        type: 'add',
        text: midNew[j],
        newLine: newBaseLine + j,
      });
      j++;
    }
  }

  while (i < m) {
    out.push({ type: 'del', text: midOld[i], oldLine: oldBaseLine + i });
    i++;
  }
  while (j < n) {
    out.push({ type: 'add', text: midNew[j], newLine: newBaseLine + j });
    j++;
  }

  return out;
}

function computeGreedyWindowDiff(
  midOld: string[],
  midNew: string[],
  oldBaseLine: number,
  newBaseLine: number,
): DiffLine[] {
  const m = midOld.length;
  const n = midNew.length;
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (midOld[i] === midNew[j]) {
      out.push({
        type: 'same',
        text: midOld[i],
        oldLine: oldBaseLine + i,
        newLine: newBaseLine + j,
      });
      i++;
      j++;
      continue;
    }

    let matchInOld = -1;
    let matchInNew = -1;
    const maxOldStep = Math.min(GREEDY_WINDOW, m - i - 1);
    const maxNewStep = Math.min(GREEDY_WINDOW, n - j - 1);

    for (let d = 1; d <= maxOldStep; d++) {
      if (midOld[i + d] === midNew[j]) {
        matchInOld = d;
        break;
      }
    }
    for (let d = 1; d <= maxNewStep; d++) {
      if (midOld[i] === midNew[j + d]) {
        matchInNew = d;
        break;
      }
    }

    if (matchInOld !== -1 && (matchInNew === -1 || matchInOld <= matchInNew)) {
      for (let k = 0; k < matchInOld; k++) {
        out.push({ type: 'del', text: midOld[i], oldLine: oldBaseLine + i });
        i++;
      }
    } else if (matchInNew !== -1) {
      for (let k = 0; k < matchInNew; k++) {
        out.push({ type: 'add', text: midNew[j], newLine: newBaseLine + j });
        j++;
      }
    } else {
      out.push({ type: 'del', text: midOld[i], oldLine: oldBaseLine + i });
      out.push({ type: 'add', text: midNew[j], newLine: newBaseLine + j });
      i++;
      j++;
    }
  }

  while (i < m) {
    out.push({ type: 'del', text: midOld[i], oldLine: oldBaseLine + i });
    i++;
  }
  while (j < n) {
    out.push({ type: 'add', text: midNew[j], newLine: newBaseLine + j });
    j++;
  }

  return out;
}

/**
 * Zero-dependency line-level diff using exact LCS DP for normal files,
 * falling back to common-prefix/suffix trimming + greedy window diff
 * when `oldLines.length * newLines.length > 400_000`.
 */
export function computeLineDiff(oldText: string, newText: string): LineDiffResult {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  // Common prefix & suffix trimming
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldLines[oldLines.length - 1 - suffixLen] ===
      newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const lines: DiffLine[] = [];

  for (let i = 0; i < prefixLen; i++) {
    lines.push({
      type: 'same',
      text: oldLines[i],
      oldLine: i + 1,
      newLine: i + 1,
    });
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (midOld.length > 0 || midNew.length > 0) {
    const useGreedyFallback =
      oldLines.length * newLines.length > MAX_LCS_CELLS &&
      midOld.length * midNew.length > MAX_LCS_CELLS;

    const midDiff = useGreedyFallback
      ? computeGreedyWindowDiff(midOld, midNew, prefixLen + 1, prefixLen + 1)
      : computeExactLcsDiff(midOld, midNew, prefixLen + 1, prefixLen + 1);

    for (const item of midDiff) {
      lines.push(item);
    }
  }

  const oldSuffixStart = oldLines.length - suffixLen;
  const newSuffixStart = newLines.length - suffixLen;
  for (let k = 0; k < suffixLen; k++) {
    lines.push({
      type: 'same',
      text: oldLines[oldSuffixStart + k],
      oldLine: oldSuffixStart + k + 1,
      newLine: newSuffixStart + k + 1,
    });
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const l of lines) {
    if (l.type === 'add') added++;
    else if (l.type === 'del') removed++;
    else unchanged++;
  }

  return { lines, added, removed, unchanged };
}
