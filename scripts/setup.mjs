#!/usr/bin/env node
/**
 * AgyTavern Cross-Platform One-Click Installer / Uninstaller (Zero External Dependencies)
 *
 * Usage:
 *   node scripts/setup.mjs install              # Global plugin + UI Sidecar + companion host themes (recommended)
 *   node scripts/setup.mjs install --no-themes  # Global registration without companion host themes
 *   node scripts/setup.mjs install --workspace  # Workspace-only registration (MCP/Hooks only; Sidecar requires global)
 *   node scripts/setup.mjs install-themes       # Install/update companion Antigravity UI themes only
 *   node scripts/setup.mjs uninstall            # Unregister plugin & themes without deleting data/
 *   node scripts/setup.mjs status               # Inspect current registration state
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginDistDir = path.join(repoRoot, '.plugin-dist');
const mainPluginDir = path.join(pluginDistDir, 'agy-tavern');
const pluginJsonPath = path.join(mainPluginDir, 'plugin.json');
const sidecarJsonPath = path.join(mainPluginDir, 'sidecars', 'reader', 'sidecar.json');
const hostThemeModulePath = path.join(mainPluginDir, 'dist', 'shared', 'host-theme-plugin.js');

const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith('--')) || 'install';
const workspaceOnly = args.includes('--workspace');
const skipThemes = args.includes('--no-themes');

function normalizeSlash(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function checkNodeVersion() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (!Number.isFinite(major) || major < 20) {
    console.error(
      `❌ 需要 Node.js 20 或以上版本（当前：v${process.versions.node}）。\n   请前往 https://nodejs.org 下载 LTS 版本后重试。`,
    );
    process.exit(1);
  }
}

function getConfigBaseDir() {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_GEMINI_DIR.trim())
    : path.join(os.homedir(), '.gemini');
  const configRel = process.env.ANTIGRAVITY_CONFIG_REL_DIR?.trim() || 'config';
  return path.join(geminiDir, configRel);
}

function getGlobalPluginsJsonPath() {
  return path.join(getConfigBaseDir(), 'plugins.json');
}

function getGlobalPluginTargetDir() {
  return path.join(getConfigBaseDir(), 'plugins', 'agy-tavern');
}

function getGlobalThemePluginTargetDir() {
  return path.join(getConfigBaseDir(), 'plugins', 'agy-tavern-themes');
}

function getBundleVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallback to plugin.json
  }
  try {
    const pj = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
    if (typeof pj?.version === 'string' && pj.version.trim()) return pj.version.trim();
  } catch {
    // ignore
  }
  return '0.3.4';
}

async function loadHostThemeHelper() {
  if (!fs.existsSync(hostThemeModulePath)) return null;
  return import(pathToFileURL(hostThemeModulePath).href);
}

async function syncCompanionThemesToGlobal() {
  const helper = await loadHostThemeHelper();
  if (!helper?.installOrSyncHostThemePlugin) return null;
  const status = helper.installOrSyncHostThemePlugin({ bundleVersion: getBundleVersion() });
  return status.targetDir;
}

function getWorkspacePluginsJsonPath() {
  return path.join(repoRoot, '.agents', 'plugins.json');
}

function isAgyTavernEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const p = String(entry.path || '').replace(/\\/g, '/').toLowerCase();
  const normDist = normalizeSlash(pluginDistDir).toLowerCase();
  const normMain = normalizeSlash(mainPluginDir).toLowerCase();
  return (
    p === normDist ||
    p === normMain ||
    p === '.plugin-dist' ||
    p === '.plugin-dist/agy-tavern' ||
    p.endsWith('/agytavern/.plugin-dist') ||
    p.endsWith('/agytavern/.plugin-dist/agy-tavern')
  );
}

function readPluginsJsonSafe(fp) {
  if (!fs.existsSync(fp)) {
    return { existed: false, data: { entries: [] } };
  }
  const raw = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return { existed: true, data: { entries: [] } };
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${fp} 不是有效的 JSON 对象，为安全起见已停止修改，请先手动检查该文件。`);
  }
  if (!Array.isArray(parsed.entries)) {
    parsed.entries = [];
  }
  return { existed: true, data: parsed };
}

function writePluginsJsonAtomic(fp, data, createBackup) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  if (createBackup && fs.existsSync(fp)) {
    fs.copyFileSync(fp, `${fp}.bak`);
  }
  const tmp = `${fp}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, fp);
}

function copyRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function removePathSafe(targetPath) {
  try {
    const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink() || st.isFile()) {
      fs.unlinkSync(targetPath);
    } else {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}

function installGlobalPluginDirectory() {
  const targetDir = getGlobalPluginTargetDir();
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  removePathSafe(targetDir);

  try {
    fs.symlinkSync(mainPluginDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');
    return { targetDir, mode: 'symlink' };
  } catch {
    copyRecursive(mainPluginDir, targetDir);
    fs.writeFileSync(path.join(targetDir, '.agy-tavern-workspace'), `${repoRoot}\n`, 'utf8');
    return { targetDir, mode: 'copy' };
  }
}

function ensurePluginBundleBuilt() {
  if (fs.existsSync(pluginJsonPath) && fs.existsSync(sidecarJsonPath)) return;
  const hasSrc = fs.existsSync(path.join(repoRoot, 'src', 'server', 'index.ts'));
  if (!hasSrc) {
    console.error(
      `❌ 未找到预编译插件包：${pluginJsonPath}\n   请下载官方 Release 压缩包，或确保解压完整。`,
    );
    process.exit(1);
  }
  console.log('⏳ 检测到源码仓库且尚未构建 .plugin-dist，正在自动执行构建…');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (!fs.existsSync(path.join(repoRoot, 'node_modules'))) {
    execFileSync(npmBin, ['install'], { cwd: repoRoot, stdio: 'inherit' });
  }
  execFileSync(npmBin, ['run', 'build'], { cwd: repoRoot, stdio: 'inherit' });
  if (!fs.existsSync(pluginJsonPath)) {
    console.error('❌ 构建后仍未找到 plugin.json，请检查上方构建日志。');
    process.exit(1);
  }
}

checkNodeVersion();

if (cmd === 'status') {
  const globalFp = getGlobalPluginsJsonPath();
  const globalPluginDir = getGlobalPluginTargetDir();
  const wsFp = getWorkspacePluginsJsonPath();
  const themeTarget = getGlobalThemePluginTargetDir();
  const globalCfg = fs.existsSync(globalFp) ? readPluginsJsonSafe(globalFp).data : null;
  const wsCfg = fs.existsSync(wsFp) ? readPluginsJsonSafe(wsFp).data : null;
  const installedInGlobalDir = fs.existsSync(path.join(globalPluginDir, 'plugin.json'));
  const sidecarReady = fs.existsSync(path.join(globalPluginDir, 'sidecars', 'reader', 'sidecar.json'));
  console.log(
    JSON.stringify(
      {
        nodeVersion: process.versions.node,
        repoRoot: normalizeSlash(repoRoot),
        bundleReady: fs.existsSync(pluginJsonPath),
        globalPluginDir: normalizeSlash(globalPluginDir),
        installedInGlobalDir,
        sidecarReady,
        globalConfigPath: normalizeSlash(globalFp),
        registeredGloballyLegacy: Boolean(globalCfg?.entries?.some(isAgyTavernEntry)),
        workspaceConfigPath: normalizeSlash(wsFp),
        registeredInWorkspace: Boolean(wsCfg?.entries?.some(isAgyTavernEntry)),
        themesPluginPath: normalizeSlash(themeTarget),
        themesInstalledGlobally: fs.existsSync(path.join(themeTarget, 'plugin.json')),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (cmd === 'install-themes') {
  ensurePluginBundleBuilt();
  const synced = await syncCompanionThemesToGlobal();
  if (!synced) {
    console.error('❌ 未找到宿主主题模块，请先运行 npm run build。');
    process.exit(1);
  }
  console.log(`✅ 已同步 AgyTavern 配套宿主主题包到：${normalizeSlash(synced)}`);
  console.log('🎨 可前往 Antigravity Settings > Appearance > Preset 选用「AgyTavern」或「AgyTavern Pure」。');
  process.exit(0);
}

if (cmd === 'uninstall') {
  let removedAny = false;
  if (removePathSafe(getGlobalPluginTargetDir())) {
    console.log(`✅ 已移除全局插件目录：${normalizeSlash(getGlobalPluginTargetDir())}`);
    removedAny = true;
  }
  for (const fp of [getGlobalPluginsJsonPath(), getWorkspacePluginsJsonPath()]) {
    if (!fs.existsSync(fp)) continue;
    const { data } = readPluginsJsonSafe(fp);
    const before = data.entries.length;
    data.entries = data.entries.filter((e) => !isAgyTavernEntry(e));
    if (data.entries.length !== before) {
      writePluginsJsonAtomic(fp, data, true);
      console.log(`✅ 已从 ${fp} 移除旧版 AgyTavern 注册项（原文件已备份为 .bak）`);
      removedAny = true;
    }
  }
  const themeTarget = getGlobalThemePluginTargetDir();
  if (fs.existsSync(themeTarget)) {
    fs.rmSync(themeTarget, { recursive: true, force: true });
    console.log(`✅ 已移除配套宿主主题包：${normalizeSlash(themeTarget)}`);
    removedAny = true;
  }
  if (!removedAny) {
    console.log('ℹ️ 当前未检测到已注册的 AgyTavern 插件项。');
  }
  console.log('💾 你的 data/ 目录（角色卡、预设、存档）完好保留，未被删除。');
  process.exit(0);
}

if (cmd === 'install') {
  ensurePluginBundleBuilt();

  if (workspaceOnly) {
    const targetFp = getWorkspacePluginsJsonPath();
    const { existed, data } = readPluginsJsonSafe(targetFp);
    const filtered = data.entries.filter((e) => !isAgyTavernEntry(e));
    filtered.push({ path: '.plugin-dist' });
    data.entries = filtered;
    writePluginsJsonAtomic(targetFp, data, existed);

    console.log('\n============================================================');
    console.log('✅ AgyTavern 工作区注册成功！（注：UI Sidecar 侧边栏需全局安装）');
    console.log('============================================================');
    console.log(`📁 插件目录：${normalizeSlash(pluginDistDir)}`);
    console.log(`📝 注册文件：${normalizeSlash(targetFp)}`);
    console.log(`💾 存档位置：${normalizeSlash(path.join(repoRoot, 'data'))}\n`);
    process.exit(0);
  }

  // Install directly into ~/.gemini/config/plugins/agy-tavern so Antigravity discovers and
  // hot-starts the bundled UI Sidecar (`sidecars/reader/sidecar.json`) automatically!
  const installed = installGlobalPluginDirectory();

  // Remove any legacy plugins.json entry to prevent duplicate registration
  const legacyFp = getGlobalPluginsJsonPath();
  if (fs.existsSync(legacyFp)) {
    const { data } = readPluginsJsonSafe(legacyFp);
    const before = data.entries.length;
    data.entries = data.entries.filter((e) => !isAgyTavernEntry(e));
    if (data.entries.length !== before) {
      writePluginsJsonAtomic(legacyFp, data, true);
    }
  }

  let syncedThemesDir = null;
  if (!skipThemes) {
    syncedThemesDir = await syncCompanionThemesToGlobal();
  }

  console.log('\n============================================================');
  console.log('✅ AgyTavern 安装成功（已启用原生 UI Sidecar 会话同步）！');
  console.log('============================================================');
  console.log(`📁 全局插件：${normalizeSlash(installed.targetDir)} (${installed.mode === 'symlink' ? '软链至 .plugin-dist' : '已同步并写入工作区指针'})`);
  console.log(`🧩 UI Sidecar：sidecars/reader/sidecar.json（免审批热启）`);
  if (syncedThemesDir) {
    console.log(`🎨 宿主主题：${normalizeSlash(syncedThemesDir)}（可在 Settings > Appearance > Preset 选用 AgyTavern）`);
  }
  console.log(`💾 存档位置：${normalizeSlash(path.join(repoRoot, 'data'))}`);
  console.log('\n👉 接下来只需 3 步即可开玩：');
  console.log('   1. 如已在运行 Antigravity，侧边栏 + 菜单会自动发现 AgyTavern（未出现则重启一次 Antigravity）');
  console.log('   2. 新建空白对话，左下角把 Agent 切为 rp-director，发送 /rp（零消耗）并点击打开 AgyTavern 侧边栏');
  console.log('   3. 在右侧拖入或选择角色卡，点击「▶ 新开并启动」或「💬 筹备」即可静音绑定开演！');
  console.log('');
  process.exit(0);
}

console.error(
  `未知子命令：${cmd}\n用法：node scripts/setup.mjs [install|install-themes|uninstall|status] [--workspace] [--no-themes]`,
);
process.exit(1);
