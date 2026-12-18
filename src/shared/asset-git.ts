import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface AssetGitFileChange {
  status: string;
  path: string;
}

export interface AssetGitStatus {
  gitAvailable: boolean;
  initialized: boolean;
  dirty: boolean;
  headHash: string | null;
  headShortHash: string | null;
  headSubject: string | null;
  files: AssetGitFileChange[];
}

export interface AssetGitCommitResult {
  gitAvailable: boolean;
  committed: boolean;
  hash?: string;
  shortHash?: string;
  message?: string;
  reason?: string;
}

export interface AssetGitLogEntry {
  hash: string;
  shortHash: string;
  date: string;
  message: string;
}

export interface AssetGitDiffResult {
  gitAvailable: boolean;
  initialized: boolean;
  dirty: boolean;
  diff: string;
  untrackedFiles: string[];
}

export interface AssetGitRollbackResult {
  gitAvailable: boolean;
  ok: boolean;
  mode: 'discard_working_tree' | 'restore_revision' | 'noop';
  restoredTo?: string;
  commitHash?: string;
  message: string;
}

let cachedGitAvailable: boolean | null = null;

export function isGitAvailable(): boolean {
  if (cachedGitAvailable !== null) return cachedGitAvailable;
  try {
    execFileSync('git', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    cachedGitAvailable = true;
  } catch {
    cachedGitAvailable = false;
  }
  return cachedGitAvailable;
}

/**
 * Execute a git command strictly jailed to `repoDir` via GIT_CEILING_DIRECTORIES
 * so Git can NEVER walk upward into AgyTavern/.git or any parent repo.
 */
export function runAssetGit(repoDir: string, args: string[]): string {
  const absDir = path.resolve(repoDir);
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: absDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_CEILING_DIRECTORIES: path.dirname(absDir),
      // Prevent inherited parent GIT_DIR / GIT_WORK_TREE from leaking in
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    },
  });
}

function hasHeadCommit(repoDir: string): boolean {
  try {
    runAssetGit(repoDir, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

function ensureGitIgnore(repoDir: string): void {
  const giPath = path.join(repoDir, '.gitignore');
  if (!fs.existsSync(giPath)) {
    fs.writeFileSync(giPath, '*.tmp\n', 'utf8');
  }
}

function ensureLocalIdentity(repoDir: string): void {
  try {
    const name = runAssetGit(repoDir, ['config', '--local', '--get', 'user.name']).trim();
    if (!name) {
      runAssetGit(repoDir, ['config', '--local', 'user.name', 'AgyTavern']);
    }
  } catch {
    try {
      runAssetGit(repoDir, ['config', '--local', 'user.name', 'AgyTavern']);
    } catch {
      // ignore
    }
  }
  try {
    const email = runAssetGit(repoDir, ['config', '--local', '--get', 'user.email']).trim();
    if (!email) {
      runAssetGit(repoDir, ['config', '--local', 'user.email', 'agytavern@local']);
    }
  } catch {
    try {
      runAssetGit(repoDir, ['config', '--local', 'user.email', 'agytavern@local']);
    } catch {
      // ignore
    }
  }
}

function parsePorcelainStatus(raw: string): AssetGitFileChange[] {
  const files: AssetGitFileChange[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2).trim() || '?';
    let filePath = line.slice(3).trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    files.push({ status, path: filePath });
  }
  return files;
}

/**
 * Ensure `repoDir` has its own standalone `.git` repository (never touching parent repos).
 * If freshly initialized (or has no commits yet), creates an initial baseline commit.
 */
export function ensureAssetGitRepo(
  repoDir: string,
  initialMessage = 'init: asset snapshot',
): AssetGitCommitResult {
  if (!isGitAvailable()) {
    return { gitAvailable: false, committed: false, reason: 'git_unavailable' };
  }
  const absDir = path.resolve(repoDir);
  if (!fs.existsSync(absDir)) {
    return { gitAvailable: true, committed: false, reason: 'missing_dir' };
  }
  try {
    ensureGitIgnore(absDir);
    const gitDir = path.join(absDir, '.git');
    if (!fs.existsSync(gitDir)) {
      runAssetGit(absDir, ['init']);
    }
    ensureLocalIdentity(absDir);
    if (!hasHeadCommit(absDir)) {
      runAssetGit(absDir, ['add', '-A']);
      const status = runAssetGit(absDir, ['status', '--porcelain']).trim();
      if (!status) {
        return { gitAvailable: true, committed: false, reason: 'empty' };
      }
      runAssetGit(absDir, ['commit', '-m', initialMessage]);
      const hash = runAssetGit(absDir, ['rev-parse', 'HEAD']).trim();
      return {
        gitAvailable: true,
        committed: true,
        hash,
        shortHash: hash.slice(0, 7),
        message: initialMessage,
      };
    }
    return { gitAvailable: true, committed: false, reason: 'already_initialized' };
  } catch (err) {
    return {
      gitAvailable: true,
      committed: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Stage all changes inside `repoDir` and create a commit if anything changed.
 */
export function commitAssetRepo(repoDir: string, message: string): AssetGitCommitResult {
  if (!isGitAvailable()) {
    return { gitAvailable: false, committed: false, reason: 'git_unavailable' };
  }
  const absDir = path.resolve(repoDir);
  if (!fs.existsSync(absDir)) {
    return { gitAvailable: true, committed: false, reason: 'missing_dir' };
  }
  try {
    ensureGitIgnore(absDir);
    if (!fs.existsSync(path.join(absDir, '.git'))) {
      runAssetGit(absDir, ['init']);
    }
    ensureLocalIdentity(absDir);
    runAssetGit(absDir, ['add', '-A']);
    const status = runAssetGit(absDir, ['status', '--porcelain']).trim();
    if (!status) {
      return { gitAvailable: true, committed: false, reason: 'clean' };
    }
    const cleanMsg = String(message || 'chore: update asset').trim() || 'chore: update asset';
    runAssetGit(absDir, ['commit', '-m', cleanMsg]);
    const hash = runAssetGit(absDir, ['rev-parse', 'HEAD']).trim();
    return {
      gitAvailable: true,
      committed: true,
      hash,
      shortHash: hash.slice(0, 7),
      message: cleanMsg,
    };
  } catch (err) {
    return {
      gitAvailable: true,
      committed: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getAssetGitStatus(repoDir: string): AssetGitStatus {
  if (!isGitAvailable()) {
    return {
      gitAvailable: false,
      initialized: false,
      dirty: false,
      headHash: null,
      headShortHash: null,
      headSubject: null,
      files: [],
    };
  }
  const absDir = path.resolve(repoDir);
  if (!fs.existsSync(path.join(absDir, '.git'))) {
    return {
      gitAvailable: true,
      initialized: false,
      dirty: false,
      headHash: null,
      headShortHash: null,
      headSubject: null,
      files: [],
    };
  }
  try {
    const raw = runAssetGit(absDir, ['status', '--porcelain', '-uall']);
    const files = parsePorcelainStatus(raw);
    let headHash: string | null = null;
    let headShortHash: string | null = null;
    let headSubject: string | null = null;
    if (hasHeadCommit(absDir)) {
      headHash = runAssetGit(absDir, ['rev-parse', 'HEAD']).trim();
      headShortHash = headHash.slice(0, 7);
      headSubject = runAssetGit(absDir, ['log', '-1', '--pretty=format:%s']).trim();
    }
    return {
      gitAvailable: true,
      initialized: true,
      dirty: files.length > 0,
      headHash,
      headShortHash,
      headSubject,
      files,
    };
  } catch {
    return {
      gitAvailable: true,
      initialized: false,
      dirty: false,
      headHash: null,
      headShortHash: null,
      headSubject: null,
      files: [],
    };
  }
}

export function getAssetGitLog(repoDir: string, limit = 20): AssetGitLogEntry[] {
  if (!isGitAvailable()) return [];
  const absDir = path.resolve(repoDir);
  if (!fs.existsSync(path.join(absDir, '.git')) || !hasHeadCommit(absDir)) {
    return [];
  }
  try {
    const n = Math.max(1, Math.min(200, Math.floor(limit || 20)));
    const raw = runAssetGit(absDir, [
      'log',
      `-n`,
      String(n),
      '--pretty=format:%H%x1f%h%x1f%aI%x1f%s',
    ]);
    if (!raw.trim()) return [];
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash = '', shortHash = '', date = '', message = ''] = line.split('\x1f');
        return { hash, shortHash, date, message };
      });
  } catch {
    return [];
  }
}

export function getAssetGitDiff(repoDir: string, rev?: string): AssetGitDiffResult {
  if (!isGitAvailable()) {
    return { gitAvailable: false, initialized: false, dirty: false, diff: '', untrackedFiles: [] };
  }
  const absDir = path.resolve(repoDir);
  if (!fs.existsSync(path.join(absDir, '.git'))) {
    return { gitAvailable: true, initialized: false, dirty: false, diff: '', untrackedFiles: [] };
  }

  try {
    const status = getAssetGitStatus(absDir);
    if (rev && rev.trim()) {
      const target = rev.trim();
      const diff = runAssetGit(absDir, ['show', '--stat', '--patch', target]).trim();
      return {
        gitAvailable: true,
        initialized: true,
        dirty: status.dirty,
        diff,
        untrackedFiles: [],
      };
    }

    const parts: string[] = [];
    if (hasHeadCommit(absDir)) {
      const trackedDiff = runAssetGit(absDir, ['diff', 'HEAD']).trim();
      if (trackedDiff) parts.push(trackedDiff);
    } else {
      const stagedDiff = runAssetGit(absDir, ['diff', '--cached']).trim();
      if (stagedDiff) parts.push(stagedDiff);
    }

    const untrackedFiles = status.files
      .filter((f) => f.status === '??')
      .map((f) => f.path);

    for (const rel of untrackedFiles) {
      const full = path.join(absDir, rel);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (/\.(png|jpe?g|webp|gif|bin)$/i.test(rel) || stat.size > 64 * 1024) {
          parts.push(`diff --git a/${rel} b/${rel}\nnew file (${stat.size} bytes)`);
        } else {
          const content = fs.readFileSync(full, 'utf8');
          const addedLines = content
            .split(/\r?\n/)
            .map((l) => `+${l}`)
            .join('\n');
          parts.push(`diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${addedLines}`);
        }
      } catch {
        // skip unreadable untracked file
      }
    }

    return {
      gitAvailable: true,
      initialized: true,
      dirty: status.dirty,
      diff: parts.join('\n\n'),
      untrackedFiles,
    };
  } catch (err) {
    return {
      gitAvailable: true,
      initialized: true,
      dirty: false,
      diff: `Error reading git diff: ${err instanceof Error ? err.message : String(err)}`,
      untrackedFiles: [],
    };
  }
}

/**
 * Rollback either uncommitted working-tree changes back to HEAD (when `rev` is omitted or "HEAD"),
 * OR restore the working tree cleanly to any historical commit `rev` (by default creating a
 * non-destructive restore commit so history is never lost; pass `commit: false` to leave dirty for review).
 */
export function rollbackAssetRepo(
  repoDir: string,
  options?: { rev?: string; commit?: boolean },
): AssetGitRollbackResult {
  if (!isGitAvailable()) {
    return {
      gitAvailable: false,
      ok: false,
      mode: 'noop',
      message: '当前系统未检测到 git，无法执行回滚。',
    };
  }
  const absDir = path.resolve(repoDir);
  if (!fs.existsSync(path.join(absDir, '.git')) || !hasHeadCommit(absDir)) {
    return {
      gitAvailable: true,
      ok: false,
      mode: 'noop',
      message: '该资产尚未初始化 Git 基线提交，无法回滚。',
    };
  }

  const rev = (options?.rev || '').trim();
  const shouldCommit = options?.commit !== false;

  try {
    if (!rev || rev === 'HEAD') {
      const st = getAssetGitStatus(absDir);
      if (!st.dirty) {
        return {
          gitAvailable: true,
          ok: true,
          mode: 'noop',
          restoredTo: st.headShortHash || 'HEAD',
          message: '工作区已是干净状态，无需回滚。',
        };
      }
      runAssetGit(absDir, ['reset', '--hard', 'HEAD']);
      runAssetGit(absDir, ['clean', '-fd']);
      return {
        gitAvailable: true,
        ok: true,
        mode: 'discard_working_tree',
        restoredTo: st.headShortHash || 'HEAD',
        message: `已丢弃所有未提交改动，恢复到最新提交 ${st.headShortHash || 'HEAD'}。`,
      };
    }

    // Verify target commit exists
    const targetHash = runAssetGit(absDir, ['rev-parse', '--verify', `${rev}^{commit}`]).trim();
    const targetShort = targetHash.slice(0, 7);

    // Clear dirty files first, then remove all tracked files & restore exact tree from targetHash
    runAssetGit(absDir, ['reset', '--hard', 'HEAD']);
    runAssetGit(absDir, ['clean', '-fd']);
    runAssetGit(absDir, ['rm', '-rf', '--ignore-unmatch', '.']);
    runAssetGit(absDir, ['checkout', targetHash, '--', '.']);
    ensureGitIgnore(absDir);

    if (!shouldCommit) {
      return {
        gitAvailable: true,
        ok: true,
        mode: 'restore_revision',
        restoredTo: targetShort,
        message: `已将工作区恢复到版本 ${targetShort}（未提交，可先审阅 diff 后决定是否 commit）。`,
      };
    }

    const res = commitAssetRepo(absDir, `rollback: restore to ${targetShort}`);
    return {
      gitAvailable: true,
      ok: true,
      mode: 'restore_revision',
      restoredTo: targetShort,
      commitHash: res.shortHash,
      message: res.committed
        ? `已恢复到版本 ${targetShort} 并创建新提交 ${res.shortHash}（历史完整保留）。`
        : `当前内容与版本 ${targetShort} 完全一致，无需新建提交。`,
    };
  } catch (err) {
    return {
      gitAvailable: true,
      ok: false,
      mode: 'noop',
      message: `回滚失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
