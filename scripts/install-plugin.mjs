import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginSrc = path.join(repoRoot, 'plugin');
const distSrc = path.join(repoRoot, 'dist');

// Build self-contained plugin bundle inside .plugin-dist/agy-tavern/.
// Inside the isolated Docker container (agy-tavern-rp), /home/rp/.gemini/config/plugins.json
// registers /workspace/AgyTavern/.plugin-dist as a Global plugin — so it loads immediately
// on connect (including the left sidebar "Plugins" full-page entry) while keeping the host
// ~/.gemini/config/ and host coding windows 100% untouched.
const targetDir = path.join(repoRoot, '.plugin-dist', 'agy-tavern');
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
fs.rmSync(targetDir, { recursive: true, force: true });
copyRecursive(pluginSrc, targetDir);
copyRecursive(distSrc, path.join(targetDir, 'dist'));

console.log(`Built AgyTavern plugin bundle -> ${targetDir}`);
