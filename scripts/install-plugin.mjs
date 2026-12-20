import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginSrc = path.join(repoRoot, 'plugin');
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

// 1. Copy plugin manifests, agents, skills, hooks.json, mcp_config.json, assets
copyRecursive(pluginSrc, targetDir);

// 2. Copy compiled UI single-file HTMLs + pure-Node hooks & shared ESM modules
for (const sub of ['ui', 'hooks', 'shared']) {
  const s = path.join(distSrc, sub);
  if (fs.existsSync(s)) {
    copyRecursive(s, path.join(targetDir, 'dist', sub));
  }
}

// 3. Bundle MCP Server (the ONLY entry with npm deps: @modelcontextprotocol/sdk + zod)
//    into a readable, unobfuscated standalone ESM file so `.plugin-dist/` needs ZERO node_modules!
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
  banner: {
    js: [
      "import { createRequire as __agyCreateRequire } from 'node:module';",
      'const require = __agyCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'warning',
});

// 4. Write minimal ESM marker (intentionally omits "name" so storage.ts finds outer AgyTavern/package.json)
fs.writeFileSync(
  path.join(targetDir, 'dist', 'package.json'),
  JSON.stringify({ type: 'module' }, null, 2) + '\n',
  'utf8',
);

const serverSizeKb = Math.round(fs.statSync(bundledServerOut).size / 1024);
console.log(
  `Built self-contained AgyTavern plugin bundle -> ${targetDir} (server bundle: ${serverSizeKb} KB, zero runtime node_modules)`,
);
