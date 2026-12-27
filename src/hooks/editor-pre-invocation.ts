import { TavernStore } from '../shared/storage.js';
import { buildEditorPresetBundle } from '../shared/prompt-engine.js';
import { sanitizeHostUserMessage, stripLeadingMentionsForCommand } from '../shared/telemetry.js';
import type { CampaignMeta, PresetProfile } from '../shared/types.js';
import type { HookInjectStep } from '../shared/session-binder.js';
import { resolveDefaultEditorPreset } from './editor-session-start.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface EditorPreInvocationPayload {
  host?: 'agy' | 'codex';
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  transcriptPath?: string;
}

function findCampaignByQuery(campaigns: CampaignMeta[], query: string): CampaignMeta | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const exactId = campaigns.find((c) => c.id.toLowerCase() === q);
  if (exactId) return exactId;
  const exactName = campaigns.find((c) => c.name.toLowerCase() === q);
  if (exactName) return exactName;
  const partial = campaigns.filter(
    (c) => c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q),
  );
  return partial.length === 1 ? partial[0] : null;
}

function findPresetByQuery(presets: PresetProfile[], query: string): PresetProfile | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const exactId = presets.find((p) => p.id.toLowerCase() === q);
  if (exactId) return exactId;
  const exactName = presets.find((p) => p.name.toLowerCase() === q);
  if (exactName) return exactName;
  const partial = presets.filter(
    (p) => p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q),
  );
  return partial.length === 1 ? partial[0] : null;
}

function formatPresetListMarkdown(store: TavernStore, host: 'agy' | 'codex' = 'agy'): string {
  const presets = store.listPresets();
  const defaultPreset = resolveDefaultEditorPreset(store, host);
  const lines: string[] = ['### 🎨 工坊可用写作预设（`/rp-preset`）', ''];
  if (presets.length === 0) {
    lines.push('_当前工作区尚未导入任何预设。_');
  } else {
    for (const p of presets) {
      const enabledCount = p.modules.filter((m) => m.enabled && m.content.trim()).length;
      const isDef = defaultPreset?.id === p.id;
      lines.push(
        `- ${isDef ? '**✦ 默认** ' : ''}**${p.name}**（ID: \`${p.id}\` · 已启用 ${enabledCount}/${p.modules.length} 个模块）`,
      );
    }
  }
  lines.push(
    '',
    '**用法**：',
    '- `/rp-preset <预设名或ID>`：在当前工坊对话即时切换预设（可后接任务一句话直接开写）',
    '- `/rp-preset reload`：按最新修改重载默认预设',
    '- `/rp-preset --campaign <剧目名或ID>`：载入指定剧目绑定的预设 + 该剧目专属 Taste 锚点',
    '- `/rp-preset off`：停用当前对话的创作预设，切回纯技术助手风格',
  );
  return lines.join('\n');
}

/**
 * Dedicated `PreInvocation` hook attached ONLY to `rp-studio-editor` via agent frontmatter
 * (`hooks: [../editor/hooks.json]`). Handles `/rp-preset` for listing, switching, reloading,
 * or disabling the writing preset mid-conversation. Completely silent on all other inputs.
 */
export async function runEditorPreInvocation(
  payload: EditorPreInvocationPayload,
  workspaceRoot?: string,
): Promise<{
  injectSteps?: HookInjectStep[];
  terminationBehavior?: string;
}> {
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return {};
  }

  const rawInput = String(payload.lastUserInput || '');
  const cleanInput = sanitizeHostUserMessage(rawInput);
  const cmdInput = stripLeadingMentionsForCommand(cleanInput);

  const match = cmdInput.match(/^\/rp-preset(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return {};
  }

  const store = new TavernStore(workspaceRoot);
  const editorHost: 'agy' | 'codex' = payload.host === 'codex' ? 'codex' : 'agy';
  let rest = (match[1] || '').trim();

  // 1. Bare `/rp-preset` or `/rp-preset list`
  if (!rest || /^(list|ls|help|列表)$/i.test(rest)) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              '[本地命令已向用户展示工坊写作预设清单，已结案；请忽略上一条 /rp-preset 命令]',
            metadata: { user_markdown: formatPresetListMarkdown(store, editorHost) },
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  // 2. `/rp-preset off` -> disable writing preset for subsequent turns in this editor chat
  if (/^(off|disable|clear|none|关闭|停用)$/i.test(rest)) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              '[AgyTavern · 工坊写作预设已停用] 请忽略本对话此前注入的创作预设、文风模块与 Taste 锚点，后续任务完全按标准技术与资产工坊助手风格客观处理；同时忽略上一条 /rp-preset off 命令本身。',
            metadata: {
              user_markdown:
                '> 🧹 *已停用当前工坊对话的创作预设（切回纯技术助手风格，随时可发 `/rp-preset reload` 或 `/rp-preset <预设名>` 重新载入）。*',
            },
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  // 3. Extract optional `--campaign <nameOrId>` / `-c <nameOrId>`
  let targetCampaign: CampaignMeta | null = null;
  const campFlagMatch = rest.match(/(?:^|\s)(?:--campaign|-c)(?:=|\s+)(\S+)/i);
  if (campFlagMatch) {
    const campQuery = campFlagMatch[1].trim();
    const campaigns = store.listCampaigns();
    targetCampaign = findCampaignByQuery(campaigns, campQuery);
    if (!targetCampaign) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: `⚠️ **未找到匹配的剧目「${campQuery}」**。可用剧目：${
                  campaigns.length > 0
                    ? campaigns.map((c) => `\`${c.name}\`（\`${c.id}\`）`).join('、')
                    : '暂无'
                }`,
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }
    rest = rest.replace(campFlagMatch[0], ' ').trim();
  }

  const presets = store.listPresets();
  let targetPreset: PresetProfile | null = null;
  let trailingTask = '';

  if (!rest) {
    // `/rp-preset --campaign <camp>` with no explicit preset token -> use campaign's bound preset
    targetPreset =
      (targetCampaign?.presetId ? store.getPreset(targetCampaign.presetId) : null) ||
      resolveDefaultEditorPreset(store, editorHost);
  } else {
    // Try full rest first so preset names containing spaces work seamlessly when sent alone
    const wholeMatch = findPresetByQuery(presets, rest);
    if (wholeMatch) {
      targetPreset = wholeMatch;
    } else {
      const tokMatch = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const firstTok = (tokMatch?.[1] || '').trim();
      const afterFirst = (tokMatch?.[2] || '').trim();
      if (/^(reload|default|默认)$/i.test(firstTok)) {
        targetPreset =
          (targetCampaign?.presetId ? store.getPreset(targetCampaign.presetId) : null) ||
          resolveDefaultEditorPreset(store, editorHost);
        trailingTask = afterFirst;
      } else {
        const tokPreset = findPresetByQuery(presets, firstTok);
        if (tokPreset) {
          targetPreset = tokPreset;
          trailingTask = afterFirst;
        }
      }
    }
  }

  if (!targetPreset) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: `⚠️ **未找到匹配的写作预设「${rest}」**。\n\n${formatPresetListMarkdown(store, editorHost)}`,
            },
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  const resolvedTaste = targetCampaign
    ? store.resolveEffectiveTasteAnchors({
        campaignId: targetCampaign.id,
        cardId: targetCampaign.cardId,
        presetId: targetPreset.id,
      })
    : null;
  const tasteAnchors = resolvedTaste
    ? resolvedTaste.merged.trim()
    : store.getGlobalTasteAnchors().trim();

  const bundle = buildEditorPresetBundle({
    host: payload.host,
    preset: targetPreset,
    tasteAnchors,
    campaignName: targetCampaign?.name,
    isOverride: true,
  });

  const summaryBits = [`**${targetPreset.name}**（${bundle.enabledModuleCount} 个启用模块`];
  if (targetCampaign && resolvedTaste && tasteAnchors) {
    const layerNames: string[] = [];
    if (resolvedTaste.global) layerNames.push('全局');
    if (resolvedTaste.card) layerNames.push('角色卡');
    if (resolvedTaste.cardPreset) layerNames.push('卡×预设');
    if (resolvedTaste.campaign) layerNames.push(`剧目「${targetCampaign.name}」`);
    summaryBits.push(` + ${layerNames.join('/')} Taste 锚点`);
  } else if (tasteAnchors) {
    summaryBits.push(' + 全局 Taste 锚点');
  }
  summaryBits.push('）');

  const injectSteps: HookInjectStep[] = bundle.chunks.map((chunk) => ({
    systemMessage: { systemMessage: chunk },
  }));

  if (trailingTask) {
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown: `> 🎨 *已切换工坊写作预设为：${summaryBits.join('')}，立即按新预设执行本轮请求*`,
        },
      },
    });
    return {
      injectSteps,
      terminationBehavior: '',
    };
  }

  injectSteps.push({
    systemMessage: {
      systemMessage: `[本地命令已结案：工坊写作预设已切换为「${targetPreset.name}」；请忽略上一条 /rp-preset 命令本身，后续创作与润色直接遵循上述最新预设]`,
      metadata: {
        user_markdown: `> 🎨 *已载入工坊写作预设：${summaryBits.join('')}（后续创作与润色即刻生效）*`,
      },
    },
  });
  return {
    injectSteps,
    terminationBehavior: 'terminate',
  };
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as EditorPreInvocationPayload) : {};
      const out = await runEditorPreInvocation(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('EditorPreInvocation', err);
      process.stdout.write('{}');
    });
}
