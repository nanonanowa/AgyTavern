// Print a project-local TOML fragment. Never modify a live Codex installation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [role, workspace] = process.argv.slice(2);
if (!['director', 'editor'].includes(role) || !workspace || !fs.statSync(workspace).isDirectory()) {
  throw new Error('Usage: node scripts/codex-config.mjs director|editor <workspace containing data/>');
}
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const root = fs.realpathSync(workspace);
const hook = path.join(dist, 'hooks', 'codex-' + role + '.js');
const server = path.join(dist, 'server', 'index.js');
if (!fs.existsSync(hook) || !fs.existsSync(server)) throw new Error('Run npm run build:server first.');

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const command =
  (role === 'director' ? 'AGY_TAVERN_READER=1 ' : '') + 'AGY_TAVERN_WORKSPACE=' + quote(root) + ' ' + quote(process.execPath) + ' ' + quote(hook);
const toml = JSON.stringify;
const director = role === 'director';
if (director) {
  const {SIX_DIM_ARCHIVE_TEMPLATE} = await import('../dist/shared/prompt-engine.js');
  console.log(`compact_prompt = ${toml('为当前互动故事做压缩，优先保留动态事实、玩家协商和未决伏笔，标注楼号。请结合预设压缩要求，按以下六维记录，静态角色资料与近期原文会单独恢复。\n'+SIX_DIM_ARCHIVE_TEMPLATE)}

`);
}
console.log(`[mcp_servers.tavern]
command = ${toml(process.execPath)}
args = [${toml(server)}]
env = { AGY_TAVERN_HOST = "${director ? 'codex' : 'codex-editor'}", AGY_TAVERN_WORKSPACE = ${toml(root)} }
required = true
`);
for (const event of director
  ? ['SessionStart', 'PostCompact', 'UserPromptSubmit', 'Stop', 'Interrupt']
  : ['SessionStart', 'UserPromptSubmit']) {
  console.log(`[[hooks.${event}]]
[[hooks.${event}.hooks]]
type = "command"
command = ${toml(command)}`);
  if (event === 'SessionStart' || event === 'UserPromptSubmit')
    console.log('additionalContextLimit = 0');
  console.log();
}
