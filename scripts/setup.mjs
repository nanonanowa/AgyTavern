#!/usr/bin/env node
/**
 * AgyTavern Cross-Platform One-Click Installer / Uninstaller (Zero External Dependencies)
 *
 * Usage:
 *   node scripts/setup.mjs install              # Global registration + companion host themes (recommended)
 *   node scripts/setup.mjs install --no-themes  # Global registration without companion host themes
 *   node scripts/setup.mjs install --workspace  # Workspace-only lazy-load registration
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

function getGlobalPluginsJsonPath() {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_GEMINI_DIR.trim())
    : path.join(os.homedir(), '.gemini');
  const configRel = process.env.ANTIGRAVITY_CONFIG_REL_DIR?.trim() || 'config';
  return path.join(geminiDir, configRel, 'plugins.json');
}

function getGlobalThemePluginTargetDir() {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_GEMINI_DIR.trim())
    : path.join(os.homedir(), '.gemini');
  const configRel = process.env.ANTIGRAVITY_CONFIG_REL_DIR?.trim() || 'config';
  return path.join(geminiDir, configRel, 'plugins', 'agy-tavern-themes');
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
  return '0.2.0';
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

function ensurePluginBundleBuilt() {
  if (fs.existsSync(pluginJsonPath)) return;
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
  const wsFp = getWorkspacePluginsJsonPath();
  const themeTarget = getGlobalThemePluginTargetDir();
  const globalCfg = fs.existsSync(globalFp) ? readPluginsJsonSafe(globalFp).data : null;
  const wsCfg = fs.existsSync(wsFp) ? readPluginsJsonSafe(wsFp).data : null;
  console.log(
    JSON.stringify(
      {
        nodeVersion: process.versions.node,
        repoRoot: normalizeSlash(repoRoot),
        bundleReady: fs.existsSync(pluginJsonPath),
        globalConfigPath: normalizeSlash(globalFp),
        registeredGlobally: Boolean(globalCfg?.entries?.some(isAgyTavernEntry)),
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
  for (const fp of [getGlobalPluginsJsonPath(), getWorkspacePluginsJsonPath()]) {
    if (!fs.existsSync(fp)) continue;
    const { data } = readPluginsJsonSafe(fp);
    const before = data.entries.length;
    data.entries = data.entries.filter((e) => !isAgyTavernEntry(e));
    if (data.entries.length !== before) {
      writePluginsJsonAtomic(fp, data, true);
      console.log(`✅ 已从 ${fp} 移除 AgyTavern 注册项（原文件已备份为 .bak）`);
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
  console.log('💾 你的 data/ 目录（角色卡、预设、存档）完好保留，未被删除。重启 Antigravity 生效。');
  process.exit(0);
}

if (cmd === 'install') {
  ensurePluginBundleBuilt();
  const targetFp = workspaceOnly ? getWorkspacePluginsJsonPath() : getGlobalPluginsJsonPath();
  // plugins.json entries scan one level deep, so register .plugin-dist (containing agy-tavern/plugin.json)
  const entryPath = workspaceOnly ? '.plugin-dist' : normalizeSlash(pluginDistDir);
  const { existed, data } = readPluginsJsonSafe(targetFp);

  const filtered = data.entries.filter((e) => !isAgyTavernEntry(e));
  filtered.push({ path: entryPath });
  data.entries = filtered;
  writePluginsJsonAtomic(targetFp, data, existed);

  let syncedThemesDir = null;
  if (!workspaceOnly && !skipThemes) {
    syncedThemesDir = await syncCompanionThemesToGlobal();
  }

  console.log('\n============================================================');
  console.log('✅ AgyTavern 安装注册成功！');
  console.log('============================================================');
  console.log(`📁 插件目录：${normalizeSlash(pluginDistDir)}`);
  console.log(`📝 注册文件：${normalizeSlash(targetFp)}${existed ? '（已保留原有插件并备份 .bak）' : ''}`);
  if (syncedThemesDir) {
    console.log(`🎨 宿主主题：${normalizeSlash(syncedThemesDir)}（可在 Settings > Appearance > Preset 选用 AgyTavern）`);
  }
  console.log(`💾 存档位置：${normalizeSlash(path.join(repoRoot, 'data'))}`);
  console.log('\n👉 接下来只需 3 步即可开玩：');
  console.log('   1. 完全重启 Antigravity Desktop App');
  if (workspaceOnly) {
    console.log(`   2. 在 Antigravity 中 Open Folder 打开「${normalizeSlash(repoRoot)}」`);
    console.log('   3. 新建空白对话，选 rp-director，先发 /rp 唤醒插件（零消耗）或直接开侧边栏拖入角色卡，再点「▶ 在当前对话启动本剧目」！');
  } else {
    console.log('   2. 点击左侧边栏 Plugins → AgyTavern，直接拖入 SillyTavern 角色卡 (.png / .json)');
    console.log('   3. 新建空白对话，左下角把 Agent 切为 rp-director，点击「▶ 在当前对话启动本剧目」（日常编程对话 100% 静默无干扰）！');
  }
  console.log('');
  process.exit(0);
}

console.error(
  `未知子命令：${cmd}\n用法：node scripts/setup.mjs [install|install-themes|uninstall|status] [--workspace] [--no-themes]`,
);
process.exit(1);
