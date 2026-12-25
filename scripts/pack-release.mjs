#!/usr/bin/env node
/**
 * Package a zero-build, zero-node_modules release archive:
 *   release-out/AgyTavern-vX.Y.Z.zip
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const version = pkg.version || '0.3.3';

const pluginDist = path.join(repoRoot, '.plugin-dist', 'agy-tavern');
if (!fs.existsSync(path.join(pluginDist, 'plugin.json'))) {
  console.error('ERROR: .plugin-dist/agy-tavern not found. Run `npm run build` first.');
  process.exit(1);
}

const outDir = path.join(repoRoot, 'release-out');
const stageRoot = path.join(outDir, 'stage');
const stageApp = path.join(stageRoot, 'AgyTavern');
const zipName = `AgyTavern-v${version}.zip`;
const zipPath = path.join(outDir, zipName);

fs.rmSync(stageRoot, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(stageApp, { recursive: true });

function copyRec(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyRec(s, d);
    else fs.copyFileSync(s, d);
  }
}

// Copy self-contained .plugin-dist and user docs (excluding README showcase images to keep ZIP lean)
copyRec(path.join(repoRoot, '.plugin-dist'), path.join(stageApp, '.plugin-dist'));
if (fs.existsSync(path.join(repoRoot, 'docs'))) {
  fs.mkdirSync(path.join(stageApp, 'docs'), { recursive: true });
  for (const entry of fs.readdirSync(path.join(repoRoot, 'docs'), { withFileTypes: true })) {
    if (entry.name === 'assets') continue;
    const s = path.join(repoRoot, 'docs', entry.name);
    const d = path.join(stageApp, 'docs', entry.name);
    if (entry.isDirectory()) copyRec(s, d);
    else fs.copyFileSync(s, d);
  }
}

// Copy runtime scripts & double-click installers
fs.mkdirSync(path.join(stageApp, 'scripts'), { recursive: true });
for (const s of ['setup.mjs', 'studio-cli.mjs']) {
  const fp = path.join(repoRoot, 'scripts', s);
  if (fs.existsSync(fp)) fs.copyFileSync(fp, path.join(stageApp, 'scripts', s));
}

for (const f of ['install.bat', 'install.command', 'README.md', 'LICENSE']) {
  const fp = path.join(repoRoot, f);
  if (fs.existsSync(fp)) {
    fs.copyFileSync(fp, path.join(stageApp, f));
    if (f === 'install.command') {
      try {
        fs.chmodSync(path.join(stageApp, f), 0o755);
      } catch {
        // ignore on win32
      }
    }
  }
}

// Write minimal runtime package.json (needed for ESM + storage.ts root discovery)
fs.writeFileSync(
  path.join(stageApp, 'package.json'),
  JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      type: 'module',
      license: 'MIT',
      scripts: {
        setup: 'node scripts/setup.mjs install',
        'uninstall:plugin': 'node scripts/setup.mjs uninstall',
      },
    },
    null,
    2,
  ) + '\n',
  'utf8',
);

// Create zip archive
if (process.platform === 'win32') {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Compress-Archive -Path '${stageApp.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' },
  );
} else {
  execFileSync('zip', ['-r', '-q', zipPath, 'AgyTavern'], { cwd: stageRoot, stdio: 'inherit' });
}

const zipBytes = fs.readFileSync(zipPath);
const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');
const sizeMb = (zipBytes.length / (1024 * 1024)).toFixed(2);
fs.rmSync(stageRoot, { recursive: true, force: true });

console.log(`✅ Packed zero-build release archive: ${zipPath}`);
console.log(`   Size: ${sizeMb} MB | SHA256: ${sha256}`);
