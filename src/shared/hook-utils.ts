import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Cross-platform CLI entrypoint check that works reliably on Windows drive paths,
 * symlinks (/var -> /private/var), spaces, and CJK characters.
 */
export function isCliEntrypoint(metaUrl: string, argv1 = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    const resolved = path.resolve(argv1);
    const candidates = new Set<string>([pathToFileURL(resolved).href]);
    try {
      candidates.add(pathToFileURL(fs.realpathSync(resolved)).href);
    } catch {
      // ignore realpath errors
    }
    if (candidates.has(metaUrl)) return true;
    // Windows drive-letter casing normalization fallback
    if (process.platform === 'win32') {
      const lowerMeta = metaUrl.toLowerCase();
      for (const c of candidates) {
        if (c.toLowerCase() === lowerMeta) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Read stdin with strict byte and timeout caps so a malformed or stalled hook host
 * can never hang the Antigravity executor loop.
 */
export async function readBoundedStdin(
  maxBytes = 4 * 1024 * 1024,
  timeoutMs = 5000,
): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onErr);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (total + buf.length > maxBytes) {
        const remain = Math.max(0, maxBytes - total);
        if (remain > 0) chunks.push(buf.subarray(0, remain));
        total = maxBytes;
        finish();
        return;
      }
      chunks.push(buf);
      total += buf.length;
    };

    const onEnd = () => finish();
    const onErr = () => finish();

    const timer = setTimeout(() => finish(), timeoutMs);
    timer.unref?.();

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onErr);
    process.stdin.resume();
  });
}

export function logHookError(hookName: string, err: unknown): void {
  try {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    process.stderr.write(`[AgyTavern ${hookName}] ${msg}\n`);
  } catch {
    // ignore stderr failures
  }
}
