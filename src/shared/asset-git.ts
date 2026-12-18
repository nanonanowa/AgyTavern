import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface AssetGitCommitResult {
  gitAvailable: boolean;
  committed: boolean;
  hash?: string;
  shortHash?: string;
  message?: string;
  reason?: string;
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
  for (const [key, fallback] of [
    ['user.name', 'AgyTavern'],
    ['user.email', 'agytavern@local'],
  ] as const) {
    try {
      const current = runAssetGit(repoDir, ['config', '--local', '--get', key]).trim();
      if (!current) runAssetGit(repoDir, ['config', '--local', key, fallback]);
    } catch {
      try {
        runAssetGit(repoDir, ['config', '--local', key, fallback]);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Ensure `repoDir` has its own standalone `.git` repository (never touching parent repos).
 * If freshly initialized (or unborn HEAD), creates an initial baseline commit.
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
    if (!fs.existsSync(path.join(absDir, '.git'))) {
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
