import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const GITHUB_REPO = 'nanonanowa/AgyTavern';
export const GITHUB_RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases`;
const UPDATE_CHECK_TIMEOUT_MS = 3500;
const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_RELEASE_ZIP_BYTES = 25 * 1024 * 1024; // 25 MiB

export type InstallMode = 'git' | 'prebuilt';

export interface UpdateCheckResult {
  status: 'update_available' | 'up_to_date' | 'offline';
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseNotes: string;
  downloadZipUrl?: string;
  publishedAt?: string;
  checkedAt: string;
  installMode: InstallMode;
  error?: string;
}

export interface ApplyUpdateResult {
  ok: boolean;
  installMode: InstallMode;
  message: string;
  restartRequired?: boolean;
}

export function normalizeSemver(raw: string): [number, number, number, string] {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const [core, pre = ''] = cleaned.split('-', 2);
  const parts = core.split('.').map((n) => {
    const v = Number.parseInt(n, 10);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  });
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0, pre];
}

/**
 * Compare two semantic version strings (`a` vs `b`):
 * returns `1` if `a > b`, `-1` if `a < b`, `0` if equal.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const [aMaj, aMin, aPat, aPre] = normalizeSemver(a);
  const [bMaj, bMin, bPat, bPre] = normalizeSemver(b);
  if (aMaj !== bMaj) return aMaj > bMaj ? 1 : -1;
  if (aMin !== bMin) return aMin > bMin ? 1 : -1;
  if (aPat !== bPat) return aPat > bPat ? 1 : -1;
  if (aPre === bPre) return 0;
  if (!aPre && bPre) return 1; // stable > prerelease
  if (aPre && !bPre) return -1;
  return aPre > bPre ? 1 : -1;
}

export function detectInstallMode(rootDir: string): InstallMode {
  try {
    return fs.existsSync(path.join(rootDir, '.git')) ? 'git' : 'prebuilt';
  } catch {
    return 'prebuilt';
  }
}

export function isTrustedReleaseDownloadUrl(url: string): boolean {
  const u = String(url || '').trim();
  return (
    u.startsWith(`https://github.com/${GITHUB_REPO}/releases/download/`) ||
    u.startsWith('https://objects.githubusercontent.com/') ||
    u.startsWith('https://release-assets.githubusercontent.com/')
  );
}

let inMemoryCache: { at: number; result: UpdateCheckResult } | null = null;

function readDiskCache(cacheDir?: string): { at: number; result: UpdateCheckResult } | null {
  if (!cacheDir) return null;
  const fp = path.join(cacheDir, '.update-check.json');
  try {
    if (!fs.existsSync(fp)) return null;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as {
      at?: number;
      result?: UpdateCheckResult;
    };
    if (typeof raw.at === 'number' && raw.result && typeof raw.result.currentVersion === 'string') {
      return { at: raw.at, result: raw.result };
    }
  } catch {
    // ignore corrupted cache
  }
  return null;
}

function writeDiskCache(cacheDir: string | undefined, entry: { at: number; result: UpdateCheckResult }): void {
  if (!cacheDir) return;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, '.update-check.json'), JSON.stringify(entry, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

/**
 * Non-blocking GitHub Release update check with 3.5s timeout and 6h cache.
 * Never throws: network failures / offline environments silently return `status: 'offline'`.
 */
export async function checkForUpdates(params: {
  currentVersion: string;
  rootDir: string;
  cacheDir?: string;
  force?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<UpdateCheckResult> {
  const { currentVersion, rootDir, cacheDir, force = false } = params;
  const installMode = detectInstallMode(rootDir);
  const now = Date.now();

  if (!force) {
    if (
      inMemoryCache &&
      inMemoryCache.result.currentVersion === currentVersion &&
      now - inMemoryCache.at < UPDATE_CACHE_TTL_MS
    ) {
      return { ...inMemoryCache.result, installMode };
    }
    const disk = readDiskCache(cacheDir);
    if (
      disk &&
      disk.result.currentVersion === currentVersion &&
      now - disk.at < UPDATE_CACHE_TTL_MS
    ) {
      inMemoryCache = disk;
      return { ...disk.result, installMode };
    }
  }

  const doFetch = params.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);

  try {
    const resp = await doFetch(GITHUB_RELEASES_API, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `AgyTavern/${currentVersion}`,
      },
      signal: controller.signal,
    });

    if (resp.status === 404) {
      // Repository exists but no release published yet
      const res: UpdateCheckResult = {
        status: 'up_to_date',
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        releaseUrl: GITHUB_RELEASES_PAGE,
        releaseNotes: '',
        checkedAt: new Date(now).toISOString(),
        installMode,
      };
      inMemoryCache = { at: now, result: res };
      writeDiskCache(cacheDir, inMemoryCache);
      return res;
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const data = (await resp.json()) as {
      tag_name?: string;
      html_url?: string;
      body?: string;
      published_at?: string;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    };

    const latestVersion = String(data.tag_name || currentVersion).trim().replace(/^v/i, '');
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const zipAsset = (data.assets || []).find(
      (a) =>
        typeof a.name === 'string' &&
        /\.zip$/i.test(a.name) &&
        typeof a.browser_download_url === 'string' &&
        isTrustedReleaseDownloadUrl(a.browser_download_url),
    );

    const res: UpdateCheckResult = {
      status: hasUpdate ? 'update_available' : 'up_to_date',
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl:
        typeof data.html_url === 'string' && data.html_url.startsWith('https://github.com/')
          ? data.html_url
          : GITHUB_RELEASES_PAGE,
      releaseNotes: String(data.body || '').trim().slice(0, 1500),
      ...(zipAsset?.browser_download_url ? { downloadZipUrl: zipAsset.browser_download_url } : {}),
      ...(data.published_at ? { publishedAt: data.published_at } : {}),
      checkedAt: new Date(now).toISOString(),
      installMode,
    };

    inMemoryCache = { at: now, result: res };
    writeDiskCache(cacheDir, inMemoryCache);
    return res;
  } catch (err) {
    return {
      status: 'offline',
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      releaseUrl: GITHUB_RELEASES_PAGE,
      releaseNotes: '',
      checkedAt: new Date(now).toISOString(),
      installMode,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

const SAFE_UPDATE_ENTRIES = [
  '.plugin-dist',
  'scripts',
  'docs',
  'install.bat',
  'install.command',
  'README.md',
  'LICENSE',
  'package.json',
];

function copyDirClean(src: string, dst: string): void {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'data' || entry.name === '.git' || entry.name === 'rp-home') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirClean(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function resolveGlobalPluginsDir(): string {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_GEMINI_DIR.trim())
    : path.join(os.homedir(), '.gemini');
  const configRel = process.env.ANTIGRAVITY_CONFIG_REL_DIR?.trim() || 'config';
  return path.join(geminiDir, configRel, 'plugins');
}

async function resyncGlobalInstallIfPresent(rootDir: string): Promise<void> {
  const setupScript = path.join(rootDir, 'scripts', 'setup.mjs');
  if (!fs.existsSync(setupScript)) return;
  const pluginsDir = resolveGlobalPluginsDir();
  const globalMainDir = path.join(pluginsDir, 'agy-tavern');
  const st = fs.lstatSync(globalMainDir, { throwIfNoEntry: false });
  if (!st) return;
  const hasThemes = fs.existsSync(path.join(pluginsDir, 'agy-tavern-themes', 'plugin.json'));
  const args = [setupScript, 'install', ...(hasThemes ? [] : ['--no-themes'])];
  try {
    await execFileAsync(process.execPath, args, { cwd: rootDir, timeout: 30_000 });
  } catch {
    // non-fatal: updated files are already in rootDir/.plugin-dist
  }
}

/**
 * Safely update AgyTavern while strictly preserving `data/` (cards, campaigns, branches, archives).
 */
export async function applySafeUpdate(params: {
  rootDir: string;
  releaseZipUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<ApplyUpdateResult> {
  const { rootDir, releaseZipUrl } = params;
  const installMode = detectInstallMode(rootDir);

  if (installMode === 'git') {
    try {
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=no'], {
        cwd: rootDir,
        timeout: 15_000,
      });
      if (statusOut.trim().length > 0) {
        return {
          ok: false,
          installMode,
          message:
            '检测到本地源码有未提交修改，为保护你的改动已跳过自动拉取。请手动执行 git pull && npm run build。',
        };
      }
      await execFileAsync('git', ['pull', '--ff-only'], { cwd: rootDir, timeout: 60_000 });
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      await execFileAsync(npmBin, ['run', 'build'], { cwd: rootDir, timeout: 120_000 });
      await resyncGlobalInstallIfPresent(rootDir);
      inMemoryCache = null;
      return {
        ok: true,
        installMode,
        restartRequired: true,
        message:
          '已完成更新并重新构建（data/ 存档完好保留）。请重启 Antigravity（或在 Plugins 页面重载 agy-tavern）使新版侧边栏与服务生效！',
      };
    } catch (err) {
      return {
        ok: false,
        installMode,
        message: `Git 自动更新失败：${err instanceof Error ? err.message : String(err)}（你可手动执行 git pull && npm run build）`,
      };
    }
  }

  // Prebuilt zip update mode
  if (!releaseZipUrl || !isTrustedReleaseDownloadUrl(releaseZipUrl)) {
    return {
      ok: false,
      installMode,
      message: `未找到官方预编译包下载链接，请前往 ${GITHUB_RELEASES_PAGE} 手动下载最新压缩包覆盖解压（保留 data/ 文件夹即可）。`,
    };
  }

  const doFetch = params.fetchImpl || globalThis.fetch;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-update-'));
  try {
    const resp = await doFetch(releaseZipUrl, {
      headers: { 'User-Agent': 'AgyTavern-Updater' },
    });
    if (!resp.ok) {
      throw new Error(`下载更新包失败（HTTP ${resp.status}）`);
    }
    const arrBuf = await resp.arrayBuffer();
    if (arrBuf.byteLength === 0 || arrBuf.byteLength > MAX_RELEASE_ZIP_BYTES) {
      throw new Error('更新包体积异常，已中止安装');
    }
    const zipPath = path.join(tmpDir, 'release.zip');
    const extractDir = path.join(tmpDir, 'extracted');
    fs.writeFileSync(zipPath, Buffer.from(arrBuf));
    fs.mkdirSync(extractDir, { recursive: true });

    if (process.platform === 'win32') {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { timeout: 60_000 },
      );
    } else {
      await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', extractDir], { timeout: 60_000 });
    }

    // Locate extracted root (either extractDir directly or single nested AgyTavern/ folder)
    let payloadRoot = extractDir;
    if (!fs.existsSync(path.join(payloadRoot, '.plugin-dist'))) {
      const subs = fs
        .readdirSync(extractDir, { withFileTypes: true })
        .filter((d) => d.isDirectory());
      if (subs.length === 1 && fs.existsSync(path.join(extractDir, subs[0].name, '.plugin-dist'))) {
        payloadRoot = path.join(extractDir, subs[0].name);
      }
    }
    if (!fs.existsSync(path.join(payloadRoot, '.plugin-dist', 'agy-tavern', 'plugin.json'))) {
      throw new Error('压缩包结构不完整（缺少 .plugin-dist/agy-tavern/plugin.json），已中止更新');
    }

    // Copy ONLY whitelisted runtime paths — data/ is strictly untouched!
    for (const rel of SAFE_UPDATE_ENTRIES) {
      const src = path.join(payloadRoot, rel);
      const dst = path.join(rootDir, rel);
      if (!fs.existsSync(src)) continue;
      const st = fs.statSync(src);
      if (st.isDirectory()) {
        copyDirClean(src, dst);
      } else if (st.isFile()) {
        fs.copyFileSync(src, dst);
      }
    }

    await resyncGlobalInstallIfPresent(rootDir);
    inMemoryCache = null;
    return {
      ok: true,
      installMode,
      restartRequired: true,
      message:
        '已完成新版本更新（data/ 内所有角色卡、存档与分支均完好保留）。请重启 Antigravity（或在 Plugins 页面重载 agy-tavern）生效！',
    };
  } catch (err) {
    return {
      ok: false,
      installMode,
      message: `自动更新失败：${err instanceof Error ? err.message : String(err)}（你可前往 GitHub Releases 手动下载覆盖解压，保留 data/ 即可）`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function resetUpdateCacheForTest(): void {
  inMemoryCache = null;
}
