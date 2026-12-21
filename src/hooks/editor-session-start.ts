import { TavernStore } from '../shared/storage.js';
import { buildEditorPresetBundle } from '../shared/prompt-engine.js';
import type { PresetProfile } from '../shared/types.js';
import type { HookInjectStep } from '../shared/session-binder.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface EditorSessionStartPayload {
  host?: 'agy' | 'codex';
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  cwd?: string;
}

/**
 * Resolve the default writing preset for `rp-studio-editor`:
 * 1. Global `config.activePresetId`
 * 2. Active campaign's `presetId` (if any)
 * 3. First available preset in `data/presets/`
 */
export function resolveDefaultEditorPreset(store: TavernStore): PresetProfile | null {
  const cfg = store.getConfig();
  if (cfg.activePresetId) {
    const active = store.getPreset(cfg.activePresetId);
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
  const preset = resolveDefaultEditorPreset(store);
  const tasteAnchors = store.getGlobalTasteAnchors().trim();

  const bundle = buildEditorPresetBundle({
    host: payload.host,
    preset,
    tasteAnchors,
  });

  if (bundle.chunks.length === 0) {
    return {};
  }

  const label = preset
    ? `**${preset.name}**（${bundle.enabledModuleCount} 个启用模块${
        tasteAnchors ? ' + 全局 Taste 锚点' : ''
      }）`
    : '**全局 Taste 锚点**';

  const injectSteps: HookInjectStep[] = [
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
