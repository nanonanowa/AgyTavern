import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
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
});
