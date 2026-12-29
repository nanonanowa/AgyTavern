import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const pluginSrc = path.join(repoRoot, 'plugin');
const pluginManifestPath = path.join(pluginSrc, 'plugin.json');
if (fs.existsSync(pluginManifestPath) && typeof pkg.version === 'string' && pkg.version.trim()) {
  const manifest = JSON.parse(fs.readFileSync(pluginManifestPath, 'utf8'));
  if (manifest.version !== pkg.version.trim()) {
    manifest.version = pkg.version.trim();
    fs.writeFileSync(pluginManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
}
if (process.argv.includes('--sync-version')) {
  process.exit(0);
}
const distSrc = path.join(repoRoot, 'dist');
const targetDir = path.join(repoRoot, '.plugin-dist', 'agy-tavern');
const legacyThemesTargetDir = path.join(repoRoot, '.plugin-dist', 'agy-tavern-themes');
const legacyWorkspaceDir = path.join(repoRoot, '.agents', 'plugins', 'agy-tavern');

function copyRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

if (!fs.existsSync(distSrc)) {
  console.error('ERROR: dist/ not found. Run `npm run build:server && npm run build:ui` first.');
  process.exit(1);
}

fs.rmSync(legacyWorkspaceDir, { recursive: true, force: true });
fs.rmSync(legacyThemesTargetDir, { recursive: true, force: true });
fs.rmSync(targetDir, { recursive: true, force: true });

// 1. Copy plugin manifests, agents, skills, director/editor scoped hooks, mcp_config.json, sidecars/, assets
copyRecursive(pluginSrc, targetDir);

// 2. Copy compiled UI single-file HTMLs + pure-Node hooks, core, and shared ESM modules
for (const sub of ['ui', 'hooks', 'shared', 'core']) {
  const s = path.join(distSrc, sub);
  if (fs.existsSync(s)) {
    copyRecursive(s, path.join(targetDir, 'dist', sub));
  }
}

// 2b. Bundle `scripts/studio-cli.mjs` inside the installed global plugin so `rp-studio-editor`
//     can always execute it from any user workspace (even outside the AgyTavern directory).
fs.mkdirSync(path.join(targetDir, 'scripts'), { recursive: true });
fs.copyFileSync(
  path.join(repoRoot, 'scripts', 'studio-cli.mjs'),
  path.join(targetDir, 'scripts', 'studio-cli.mjs'),
);

const commonBanner = [
  "import { createRequire as __agyCreateRequire } from 'node:module';",
  'const require = __agyCreateRequire(import.meta.url);',
].join('\n');

// 3. Bundle MCP Server into a standalone ESM file so `.plugin-dist/` needs ZERO node_modules
const bundledServerOut = path.join(targetDir, 'dist', 'server', 'index.js');
fs.mkdirSync(path.dirname(bundledServerOut), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(repoRoot, 'src', 'server', 'index.ts')],
  outfile: bundledServerOut,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: false,
  keepNames: true,
  define: { __AGY_TAVERN_VERSION__: JSON.stringify(pkg.version) },
  banner: { js: commonBanner },
  logLevel: 'warning',
});

// 4. Bundle Antigravity UI Sidecar into `sidecars/reader/main.mjs`
//    (`sidecar_sdk` is injected at runtime by the Antigravity Language Server loader)
const bundledSidecarOut = path.join(targetDir, 'sidecars', 'reader', 'main.mjs');
fs.mkdirSync(path.dirname(bundledSidecarOut), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(repoRoot, 'src', 'server', 'sidecar-reader.ts')],
  outfile: bundledSidecarOut,
  bundle: true,
  external: ['sidecar_sdk'],
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: false,
  keepNames: true,
  define: { __AGY_TAVERN_VERSION__: JSON.stringify(pkg.version) },
  banner: { js: commonBanner },
  logLevel: 'warning',
});

// 5. Write minimal ESM marker (intentionally omits "name" so storage.ts finds outer AgyTavern/package.json)
fs.writeFileSync(
  path.join(targetDir, 'dist', 'package.json'),
  JSON.stringify({ type: 'module' }, null, 2) + '\n',
  'utf8',
);

const serverSizeKb = Math.round(fs.statSync(bundledServerOut).size / 1024);
const sidecarSizeKb = Math.round(fs.statSync(bundledSidecarOut).size / 1024);
console.log(
  `Built self-contained AgyTavern plugin bundle -> ${targetDir} (MCP server: ${serverSizeKb} KB, UI sidecar: ${sidecarSizeKb} KB, zero runtime node_modules)`,
);
