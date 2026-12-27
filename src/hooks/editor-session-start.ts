import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TavernStore } from '../shared/storage.js';
import { buildEditorPresetBundle } from '../shared/prompt-engine.js';
import type { PresetProfile } from '../shared/types.js';
import type { HookInjectStep } from '../shared/session-binder.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveStudioCliPath(store: TavernStore): string {
  const candidates = [
    path.join(store.rootDir, 'scripts', 'studio-cli.mjs'),
    path.resolve(__dirname, '..', '..', 'scripts', 'studio-cli.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export interface EditorSessionStartPayload {
  host?: 'agy' | 'codex';
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  cwd?: string;
}

/**
 * Resolve the default writing preset for `rp-studio-editor`:
 * 1. Host-specific default preset (`config.codexActivePresetId` on Codex, `config.activePresetId` on AGY)
 * 2. Active campaign's `presetId` (AGY only, or fallback when unset)
 * 3. First available preset in `data/presets/`
 */
export function resolveDefaultEditorPreset(
  store: TavernStore,
  host: 'agy' | 'codex' = 'agy',
): PresetProfile | null {
  const cfg = store.getConfig();
  const preferredId = store.getDefaultPresetId(host);
  if (preferredId) {
    const active = store.getPreset(preferredId);
    if (active) return active;
  }
  if (cfg.activeCampaignId) {
    const camp = store.getCampaign(cfg.activeCampaignId);
    if (camp?.presetId) {
      const fromCamp = store.getPreset(camp.presetId);
      if (fromCamp) return fromCamp;
    }
  }
  const all = store.listPresets();
  return all.length > 0 ? all[0] : null;
}

/**
 * Dedicated `SessionStart` hook attached ONLY to `rp-studio-editor` via agent frontmatter
 * (`hooks: [../editor/hooks.json]`). Injects the active writing preset verbatim + global
 * Taste Anchors once at session start so creative writing/editing inherits full preset style
 * with 100% prefix caching and zero pollution of coding chats or `rp-director`.
 */
export async function runEditorSessionStart(
  payload: EditorSessionStartPayload,
  workspaceRoot?: string,
): Promise<{
  injectSteps?: HookInjectStep[];
}> {
  const store = new TavernStore(workspaceRoot);
  const preset = resolveDefaultEditorPreset(store, payload.host === 'codex' ? 'codex' : 'agy');
  const tasteAnchors = store.getGlobalTasteAnchors().trim();

  const bundle = buildEditorPresetBundle({
    host: payload.host,
    preset,
    tasteAnchors,
  });

  const studioCliPath = resolveStudioCliPath(store);
  const envStep: HookInjectStep = {
    systemMessage: {
      systemMessage: [
        '## [AgyTavern 工坊运行环境]',
        `- **Studio CLI 命令**：\`node ${JSON.stringify(studioCliPath)}\``,
        `- **资产数据根目录 (dataDir)**：\`${store.dataDir}\``,
        `- **安装根目录 (workspaceRoot)**：\`${store.rootDir}\``,
        '- 当前对话的工作目录可能不是 AgyTavern 目录；调用 Studio CLI、修改资产文件或执行 Git 操作时，请一律使用上述绝对路径（或 `list` / `save` 输出中的 `absDir`），避免写入错误的相对 `data/` 目录。',
      ].join('\n'),
    },
  };

  if (bundle.chunks.length === 0) {
    return { injectSteps: [envStep] };
  }

  const label = preset
    ? `**${preset.name}**（${bundle.enabledModuleCount} 个启用模块${
        tasteAnchors ? ' + 全局 Taste 锚点' : ''
      }）`
    : '**全局 Taste 锚点**';

  const injectSteps: HookInjectStep[] = [
    envStep,
    ...bundle.chunks.map((chunk) => ({
      systemMessage: { systemMessage: chunk },
    })),
    {
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown: `> 🎨 *已为工坊自动载入写作预设：${label} · 发送 \`/rp-preset\` 查看或切换*`,
        },
      },
    },
  ];

  return { injectSteps };
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as EditorSessionStartPayload) : {};
      const out = await runEditorSessionStart(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('EditorSessionStart', err);
      process.stdout.write('{}');
    });
}
