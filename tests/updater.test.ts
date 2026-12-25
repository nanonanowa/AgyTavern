import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applySafeUpdate,
  checkForUpdates,
  compareSemver,
  detectInstallMode,
  isTrustedReleaseDownloadUrl,
  resetUpdateCacheForTest,
} from '../src/shared/updater.js';

describe('Phase 4: Non-Blocking Auto-Update Checker', () => {
  beforeEach(() => {
    resetUpdateCacheForTest();
  });

  it('compares semantic versions accurately', () => {
    expect(compareSemver('0.2.1', '0.2.0')).toBe(1);
    expect(compareSemver('v1.0.0', '0.9.9')).toBe(1);
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0);
    expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBe(-1);
    expect(compareSemver('0.1.9', '0.2.0')).toBe(-1);
  });

  it('validates only trusted official GitHub release download URLs', () => {
    expect(
      isTrustedReleaseDownloadUrl(
        'https://github.com/nanonanowa/AgyTavern/releases/download/v0.2.1/AgyTavern-v0.2.1.zip',
      ),
    ).toBe(true);
    expect(isTrustedReleaseDownloadUrl('https://evil.example.com/AgyTavern.zip')).toBe(false);
    expect(
      isTrustedReleaseDownloadUrl(
        'https://github.com/otheruser/AgyTavern/releases/download/v0.2.1/fake.zip',
      ),
    ).toBe(false);
  });

  it('detects available updates, caches result, and degrades silently on network failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-upd-'));
    try {
      expect(detectInstallMode(tmpDir)).toBe('prebuilt');
      fs.mkdirSync(path.join(tmpDir, '.git'));
      expect(detectInstallMode(tmpDir)).toBe('git');

      let fetchCalls = 0;
      const mockFetch = (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            tag_name: 'v0.3.0',
            html_url: 'https://github.com/nanonanowa/AgyTavern/releases/tag/v0.3.0',
            body: '## Highlights\n- New features',
            published_at: '2026-12-20T00:00:00Z',
            assets: [
              {
                name: 'AgyTavern-v0.3.0.zip',
                browser_download_url:
                  'https://github.com/nanonanowa/AgyTavern/releases/download/v0.3.0/AgyTavern-v0.3.0.zip',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const res1 = await checkForUpdates({
        currentVersion: '0.2.0',
        rootDir: tmpDir,
        cacheDir: tmpDir,
        fetchImpl: mockFetch,
      });
      expect(res1.status).toBe('update_available');
      expect(res1.hasUpdate).toBe(true);
      expect(res1.latestVersion).toBe('0.3.0');
      expect(res1.downloadZipUrl).toContain('AgyTavern-v0.3.0.zip');
      expect(fetchCalls).toBe(1);

      // Second non-forced check hits cache without hitting network
      const res2 = await checkForUpdates({
        currentVersion: '0.2.0',
        rootDir: tmpDir,
        cacheDir: tmpDir,
        fetchImpl: mockFetch,
      });
      expect(res2.latestVersion).toBe('0.3.0');
      expect(fetchCalls).toBe(1);

      // Offline / network failure degrades silently without throwing
      const offlineFetch = (async () => {
        throw new Error('ENOTFOUND api.github.com');
      }) as typeof fetch;
      const resOffline = await checkForUpdates({
        currentVersion: '0.2.0',
        rootDir: tmpDir,
        cacheDir: tmpDir,
        force: true,
        fetchImpl: offlineFetch,
      });
      expect(resOffline.status).toBe('offline');
      expect(resOffline.hasUpdate).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves data/ and resyncs global plugin directory on prebuilt zip update', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-apply-upd-'));
    const prevGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;
    try {
      const appDir = path.join(tmpRoot, 'app');
      const stageDir = path.join(tmpRoot, 'stage');
      const geminiDir = path.join(tmpRoot, 'gemini');
      process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;

      // Seed existing prebuilt install with user data/ and a copied global plugin directory
      fs.mkdirSync(path.join(appDir, 'data', 'cards', 'my_card'), { recursive: true });
      fs.writeFileSync(path.join(appDir, 'data', 'cards', 'my_card', 'meta.json'), '{"name":"KeepMe"}');
      const globalPluginDir = path.join(geminiDir, 'config', 'plugins', 'agy-tavern');
      fs.mkdirSync(globalPluginDir, { recursive: true });
      fs.writeFileSync(path.join(globalPluginDir, 'plugin.json'), '{"name":"agy-tavern","version":"0.2.0"}');

      // Build a minimal valid release zip payload
      const nextBundle = path.join(stageDir, 'AgyTavern');
      fs.mkdirSync(path.join(nextBundle, '.plugin-dist', 'agy-tavern', 'sidecars', 'reader'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(nextBundle, 'scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(nextBundle, '.plugin-dist', 'agy-tavern', 'plugin.json'),
        '{"name":"agy-tavern","version":"0.3.0"}\n',
      );
      fs.writeFileSync(
        path.join(nextBundle, '.plugin-dist', 'agy-tavern', 'sidecars', 'reader', 'sidecar.json'),
        '{"display_name":"AgyTavern"}\n',
      );
      fs.writeFileSync(path.join(nextBundle, 'package.json'), '{"name":"agy-tavern","version":"0.3.0","type":"module"}\n');
      fs.copyFileSync(
        path.resolve('scripts/setup.mjs'),
        path.join(nextBundle, 'scripts', 'setup.mjs'),
      );

      const zipPath = path.join(tmpRoot, 'release.zip');
      execFileSync('zip', ['-r', '-q', zipPath, 'AgyTavern'], { cwd: stageDir });
      const zipBuf = fs.readFileSync(zipPath);

      const res = await applySafeUpdate({
        rootDir: appDir,
        releaseZipUrl: 'https://github.com/nanonanowa/AgyTavern/releases/download/v0.3.0/AgyTavern-v0.3.0.zip',
        fetchImpl: (async () => new Response(zipBuf, { status: 200 })) as typeof fetch,
      });

      expect(res.ok).toBe(true);
      expect(
        fs.readFileSync(path.join(appDir, 'data', 'cards', 'my_card', 'meta.json'), 'utf8'),
      ).toBe('{"name":"KeepMe"}');
      const syncedManifest = JSON.parse(
        fs.readFileSync(path.join(globalPluginDir, 'plugin.json'), 'utf8'),
      ) as { version?: string };
      expect(syncedManifest.version).toBe('0.3.0');
    } finally {
      if (prevGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
      else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiDir;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('derives AGY_TAVERN_VERSION, UI_CLIENT_VERSION, and plugin.json strictly from package.json with zero hardcoded version strings in src/ or scripts/', async () => {
    const { AGY_TAVERN_VERSION } = await import('../src/shared/types.js');
    const { UI_CLIENT_VERSION } = await import('../src/ui/ui-types.js');
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as {
      version: string;
    };
    const pluginManifest = JSON.parse(
      fs.readFileSync(path.resolve('plugin/plugin.json'), 'utf8'),
    ) as { version: string };

    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(AGY_TAVERN_VERSION).toBe(pkg.version);
    expect(UI_CLIENT_VERSION).toBe(pkg.version);
    expect(pluginManifest.version).toBe(pkg.version);

    const walkFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) out.push(full);
      }
      return out;
    };

    for (const fp of [...walkFiles(path.resolve('src')), ...walkFiles(path.resolve('scripts'))]) {
      const content = fs.readFileSync(fp, 'utf8');
      expect(content, `${path.relative(process.cwd(), fp)} should not hardcode ${pkg.version}`).not.toContain(
        `'${pkg.version}'`,
      );
      expect(content, `${path.relative(process.cwd(), fp)} should not hardcode "${pkg.version}"`).not.toContain(
        `"${pkg.version}"`,
      );
    }
  });
});
