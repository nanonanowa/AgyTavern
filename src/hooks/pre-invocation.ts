import { TavernStore } from '../shared/storage.js';
import {
  buildNativeCompactionPreGuide,
  buildPostCheckpointRehydrationSections,
  buildPreInvocationTail,
  estimateArcContextTokens,
  splitIntoHookChunks,
} from '../shared/prompt-engine.js';
import {
  inspectTranscriptForStartEligibility,
  inspectUncommittedTurnForContinue,
  isSessionStartLostAfterRewind,
  readLatestUserStepInfo,
  readTranscriptTelemetry,
  sanitizeHostUserMessage,
  stripLeadingMentionsForCommand,
} from '../shared/telemetry.js';
import {
  buildBranchTreeSummaries,
  formatBranchTreeJumpMarkdown,
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  resolveOrRegisterConversationBranch,
} from '../shared/branch-engine.js';
import {
  bindConversationAndBuildSessionStart,
  checkCampaignBindEligibility,
  type HookInjectStep,
} from '../shared/session-binder.js';
import { runPreTurnProcessor, runSessionStartProcessor } from '../shared/processor.js';
import { runExtensionsSlashCommand } from '../shared/extensions.js';
import { resolveCampaignCgPolicy, shouldAutoTriggerCg } from '../shared/cg-engine.js';
import {
  executeRpSubcommand,
  isRpSubcommandInput,
  wrapRpSubcommandStep,
} from '../shared/rp-commands.js';
import {
  drainPendingConversationTitleUpdates,
  formatCampaignConversationTitle,
  requestConversationTitleSync,
} from '../shared/conversation-title.js';
import {
  clearRecentTurnCommit,
  readRecentTurnCommit,
} from '../shared/turn-commit-marker.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface PreInvocationPayload {
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  transcriptPath?: string;
}

const SILENT_HOOK_USER_MARKDOWN = '<!-- -->';

function applyHideHookNotices(steps: HookInjectStep[], hide: boolean): HookInjectStep[] {
  if (!hide) return steps;
  return steps.map((step) => {
    const sm = step.systemMessage;
    if (!sm || !sm.systemMessage.trim()) return step;
    const existingMd = sm.metadata?.user_markdown;
    if (typeof existingMd === 'string' && existingMd.trim().length > 0) {
      return step;
    }
    return {
      systemMessage: {
        ...sm,
        metadata: {
          ...(sm.metadata || {}),
          user_markdown: SILENT_HOOK_USER_MARKDOWN,
        },
      },
    };
  });
}

function parseRpStartArgs(
  rawRest: string,
  store: TavernStore,
): { campaignId?: string; firstAction: string } {
  const trimmed = rawRest.trim();
  if (!trimmed) return { firstAction: '' };

  const campaigns = store.listCampaigns();
  const campIds = new Set(campaigns.map((c) => c.id));
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (match) {
    const firstTok = match[1].trim();
    const rest = (match[2] || '').trim();
    if (campIds.has(firstTok)) {
      return { campaignId: firstTok, firstAction: rest };
    }
    const byName = campaigns.find((c) => c.name === firstTok);
    if (byName) {
      return { campaignId: byName.id, firstAction: rest };
    }
  }
  return { firstAction: trimmed };
}

export async function runPreInvocation(
  payload: PreInvocationPayload,
  workspaceRoot?: string,
): Promise<{
  injectSteps?: HookInjectStep[];
  terminationBehavior?: string;
}> {
  const store = new TavernStore(workspaceRoot);
  // Dedicated Art Studio conversations never trigger RP director story hooks
  if (payload.conversationId && store.findCampaignByArtConversation(payload.conversationId)) {
    return {};
  }
  const latestUserInfo = readLatestUserStepInfo(payload.transcriptPath, payload.conversationId);
  const latestUserStepIndex = latestUserInfo?.stepIndex;

  // Normally gate on invocationNum === 0 so follow-up calls after tool results are never duplicated.
  // However, if a queued next USER_INPUT was dequeued into a still-winding-down executor loop
  // (e.g. right after a Stop-hook auto-commit continuation), Antigravity passes invocationNum > 0
  // for the brand-new user turn — detect that via the latest USER_INPUT step_index so we still
  // inject lore & the per-turn anchor!
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    const existingConv = payload.conversationId
      ? store.getConversationHookState(payload.conversationId)
      : undefined;
    const isNewQueuedUserTurn =
      latestUserInfo !== null &&
      (existingConv?.lastHandledUserStepIndex !== undefined
        ? latestUserInfo.stepIndex > existingConv.lastHandledUserStepIndex
        : !latestUserInfo.hasStepsAfter);
    if (!isNewQueuedUserTurn) {
      // Post-commit zero-token termination: once `rp_commit_turn` has committed this user turn,
      // terminate the executor loop immediately instead of burning a full-context API round-trip
      // just to emit a single `✦`.
      if (payload.conversationId) {
        const recentCommit = readRecentTurnCommit(store.dataDir, payload.conversationId);
        if (recentCommit) {
          return { terminationBehavior: 'terminate' };
        }
      }
      return {};
    }
  }

  if (payload.conversationId) {
    clearRecentTurnCommit(store.dataDir, payload.conversationId);
  }

  const cfg = store.getConfig();
  const hideHookNotices = cfg.hideHookNotices !== false;
  const state = store.getHookState();

  const rawInput = String(payload.lastUserInput || '');
  const input = sanitizeHostUserMessage(rawInput);
  // Strip leading host quote/mention chips (e.g. `@[Quote]/ooc ...`) when matching slash commands
  const cmdInput = stripLeadingMentionsForCommand(input);

  // 1. Unified `/rp` entrypoint: zero-token local handler that opens/aligns the AgyTavern UI Sidecar
  // via clickable `sidecar://agy-tavern/reader/` pill (no model wakeup or `#0` anchor card needed!).
  let startupInjectSteps: HookInjectStep[] = [];
  let effectiveStartAction: string | null = null;
  const rpCmdMatch = cmdInput.match(/^\/(rp|rp-open)(?:\s+([\s\S]*))?$/i);
  const hasRpSlashChip = /\/rp\s+is a \[Slash Command\]:/i.test(rawInput);
  if (rpCmdMatch || hasRpSlashChip) {
    const rpArgRaw = (
      rpCmdMatch ? rpCmdMatch[2] || '' : cmdInput.replace(/^\/(rp|rp-open)\b\s*/i, '')
    ).trim();
    const existingBound = resolveOrRegisterConversationBranch({
      store,
      conversationId: payload.conversationId,
      transcriptPath: payload.transcriptPath,
      hookState: state,
      allowFallback: false,
    });
    const eligibility = inspectTranscriptForStartEligibility(
      payload.transcriptPath,
      payload.conversationId,
    );

    if (rpArgRaw && isRpSubcommandInput(rpArgRaw)) {
      const subRes = executeRpSubcommand(rpArgRaw, {
        store,
        conversationId: payload.conversationId,
        transcriptPath: payload.transcriptPath,
        eligibility,
        existingBound,
      });
      if (subRes.handled) {
        const convId = payload.conversationId || 'default';
        const prevConv = store.getConversationHookState(convId) || state.conversations[convId];
        if (prevConv) {
          prevConv.lastTurnExpectCommit = false;
          prevConv.lastTurnWasOoc = true;
          prevConv.lastInjectedAt = new Date().toISOString();
          if (latestUserStepIndex !== undefined) {
            prevConv.lastHandledUserStepIndex = latestUserStepIndex;
          }
          store.saveConversationHookState(convId, prevConv);
        }
        await drainPendingConversationTitleUpdates(store);
        return wrapRpSubcommandStep(subRes);
      }
    }

    if (existingBound) {
      const nowIso = new Date().toISOString();
      const convId = payload.conversationId || 'default';
      if (payload.conversationId) {
        store.saveActiveTurnContext({
          conversationId: payload.conversationId,
          campaignId: existingBound.campaign.id,
          branchId: existingBound.branch.id,
          arcNumber: existingBound.branch.arcNumber,
          transcriptPath: payload.transcriptPath || existingBound.branch.transcriptPath,
          updatedAt: nowIso,
          inFlight: false,
        });
      }
      const prevConv = store.getConversationHookState(convId) || state.conversations[convId];
      if (prevConv) {
        prevConv.lastTurnExpectCommit = false;
        prevConv.lastTurnWasOoc = true;
        prevConv.lastInjectedAt = nowIso;
        if (latestUserStepIndex !== undefined) {
          prevConv.lastHandledUserStepIndex = latestUserStepIndex;
        }
        store.saveConversationHookState(convId, prevConv);
      }
      const modeLabel = existingBound.campaign.mode === 'chat' ? '💬 OOC 模式' : '🎭 剧场模式';
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: `✦ **AgyTavern 已对齐** — 剧目：**${existingBound.campaign.name}**（${existingBound.branch.label} · ${modeLabel}）\n\n[AgyTavern](sidecar://agy-tavern/reader/)\n\n> 网页端无侧栏时可直接用 \`/rp status\`、\`/rp preset\`、\`/rp wb\`、\`/rp help\` 等命令，或点对话后卡片的 **⚙** 控制面板。`,
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }

    if (rpArgRaw) {
      const parsed = parseRpStartArgs(rpArgRaw, store);
      if (parsed.campaignId) {
        if (!eligibility.eligible) {
          return {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: '',
                  metadata: {
                    user_markdown:
                      '⚠️ **仅支持在全新空白对话中绑定剧目** — 当前对话已有聊天记录，请先点击左侧 **+ New Conversation** 新建空白对话，发送 `/rp` 后在右侧侧边栏选卡启动。',
                  },
                },
              },
            ],
            terminationBehavior: 'terminate',
          };
        }
        const targetCamp = store.getCampaign(parsed.campaignId);
        if (targetCamp) {
          const campElig = checkCampaignBindEligibility(store, targetCamp, payload.conversationId);
          if (!campElig.allowed) {
            return {
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: '',
                    metadata: {
                      user_markdown: `⚠️ **剧目「${targetCamp.name}」已绑定到原有对话** — 不能在新对话中重新启动旧局。\n\n- 继续游玩旧局：点击 **[前往原对话（${campElig.boundBranchLabel}）](conversation://${campElig.boundConversationId})**\n- 开启新局：直接发送 \`/rp\` 并在右侧选择角色卡点 **「▶ 新开并启动」** 或 **「💬 筹备」**`,
                    },
                  },
                },
              ],
              terminationBehavior: 'terminate',
            };
          }
        }
        const bound = await bindConversationAndBuildSessionStart({
          store,
          conversationId: payload.conversationId,
          transcriptPath: payload.transcriptPath,
          campaignId: parsed.campaignId,
        });
        if (bound) {
          if (!parsed.firstAction) {
            const cKey = payload.conversationId || 'default';
            const convAfter = store.getConversationHookState(cKey);
            if (convAfter) {
              convAfter.lastTurnExpectCommit = false;
              convAfter.lastTurnWasOoc = true;
              store.saveConversationHookState(cKey, convAfter);
            }
            return {
              injectSteps: applyHideHookNotices(
                [
                  ...bound.injectSteps,
                  {
                    systemMessage: {
                      systemMessage: '',
                      metadata: {
                        user_markdown: '[AgyTavern](sidecar://agy-tavern/reader/)',
                      },
                    },
                  },
                ],
                hideHookNotices,
              ),
              terminationBehavior: 'terminate',
            };
          }
          startupInjectSteps = bound.injectSteps;
          effectiveStartAction = parsed.firstAction;
        }
      }
    }

    if (startupInjectSteps.length === 0) {
      if (payload.conversationId) {
        store.saveActiveTurnContext({
          conversationId: payload.conversationId,
          campaignId: '',
          branchId: '',
          arcNumber: 1,
          transcriptPath: payload.transcriptPath,
          updatedAt: new Date().toISOString(),
          inFlight: false,
          eligibleForBind: eligibility.eligible,
        });
      }
      const md = eligibility.eligible
        ? '✦ **AgyTavern 会话已就绪** — 右侧面板已同步当前对话，点击下方按钮在侧栏选卡启动（可直接开演或先 OOC 筹备）：\n\n[AgyTavern](sidecar://agy-tavern/reader/)\n\n> 网页端无侧栏时可用 `/rp cards` 查看角色卡、`/rp new <编号或卡名>` 开新局，或 `/rp help` 查看全部命令。'
        : '✦ **AgyTavern 仅浏览模式** — 当前对话已有其他聊天记录，不会绑定剧目。点击下方按钮浏览历史存档或管理资产；要开新局请先新建空白对话并发送 `/rp`：\n\n[AgyTavern](sidecar://agy-tavern/reader/)\n\n> 发送 `/rp help` 查看全部本地命令。';
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: { user_markdown: md },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }
  }

  // 2. Legacy backward-compatible alias: /rp-start [campaignId] [optional first action]
  // Strictly allowed ONLY in brand-new empty conversations (or 1-turn rp-director standby wakeups).
  const rpStartMatch = cmdInput.match(/^\/rp-start(?:\s+([\s\S]*))?$/i);
  if (rpStartMatch) {
    const existingBound = resolveOrRegisterConversationBranch({
      store,
      conversationId: payload.conversationId,
      transcriptPath: payload.transcriptPath,
      hookState: state,
      allowFallback: false,
    });
    if (existingBound) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: `⚠️ **当前对话已绑定剧目「${existingBound.campaign.name}」**（${existingBound.branch.label}）。如需开玩新剧目或新角色卡，请先点击左侧 **New Conversation** 新建一条空白对话。`,
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }

    const eligibility = inspectTranscriptForStartEligibility(
      payload.transcriptPath,
      payload.conversationId,
    );
    if (!eligibility.eligible) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown:
                  '⚠️ **仅支持在全新空白对话中启动剧目** — 当前对话已有聊天记录，请先点击左侧 **New Conversation** 新建空白对话，切到 `rp-director` 后发送 `/rp` 并在右侧选卡启动。',
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }

    const { campaignId: reqCampId, firstAction } = parseRpStartArgs(
      rpStartMatch[1] || '',
      store,
    );
    const startTargetCamp = store.getCampaign(reqCampId || cfg.activeCampaignId || '');
    if (startTargetCamp) {
      const campElig = checkCampaignBindEligibility(store, startTargetCamp, payload.conversationId);
      if (!campElig.allowed) {
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: '',
                metadata: {
                  user_markdown: `⚠️ **剧目「${startTargetCamp.name}」已绑定到原有对话** — 不能在新对话中重新启动旧局。\n\n- 继续游玩旧局：点击 **[前往原对话（${campElig.boundBranchLabel}）](conversation://${campElig.boundConversationId})**\n- 开启新局：直接发送 \`/rp\` 并在右侧选择角色卡点 **「▶ 新开并启动」** 或 **「💬 筹备」**`,
                },
              },
            },
          ],
          terminationBehavior: 'terminate',
        };
      }
    }
    const bound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: payload.conversationId,
      transcriptPath: payload.transcriptPath,
      campaignId: reqCampId,
    });
    if (!bound) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown:
                  '⚠️ **尚未创建任何剧目** — 请先打开右侧 **AgyTavern → 设置** 导入或新建一张角色卡，再发送 `/rp` 并在右侧选卡启动。',
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }

    // Bare `/rp-start` or sidebar button click: 0 model tokens, immediately show #0 greeting!
    if (!firstAction) {
      return {
        injectSteps: applyHideHookNotices(bound.injectSteps, hideHookNotices),
        terminationBehavior: 'terminate',
      };
    }

    // `/rp-start <first action>`: persist static bundle + immediately run Turn 1!
    startupInjectSteps = bound.injectSteps;
    effectiveStartAction = firstAction;
  }

  // Reload hookState in case `/rp-start` just bound this conversation
  const freshState = startupInjectSteps.length > 0 ? store.getHookState() : state;

  // Resolve exact campaign + branch for THIS conversation (strictly NO fallback onto unrelated chats!)
  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: payload.conversationId,
    transcriptPath: payload.transcriptPath,
    fallbackCampaignId: cfg.activeCampaignId,
    hookState: freshState,
    allowFallback: false,
  });
  if (!resolved) return {};

  let { campaign, branch } = resolved;

  // Record per-conversation active turn context WITHOUT mutating global activeCampaignId/activeBranchId
  // so concurrent conversations or sibling Fork branches NEVER clobber each other!
  if (payload.conversationId) {
    store.saveActiveTurnContext({
      conversationId: payload.conversationId,
      campaignId: campaign.id,
      branchId: branch.id,
      arcNumber: branch.arcNumber,
      transcriptPath: payload.transcriptPath || branch.transcriptPath,
      updatedAt: new Date().toISOString(),
      inFlight: true,
    });
  }

  const effectiveRawCmdInput =
    effectiveStartAction !== null ? effectiveStartAction : cmdInput;
  const effectiveInput =
    effectiveStartAction !== null ? effectiveStartAction : input;
  const hasOocSlashChip =
    effectiveStartAction === null && /\/ooc\s+is a \[Slash Command\]:/i.test(rawInput);

  if (resolved.isNewlyForked && payload.conversationId) {
    await requestConversationTitleSync(
      store,
      payload.conversationId,
      formatCampaignConversationTitle(campaign, branch),
    );
  }

  const forkNoticeStep =
    resolved.isNewlyForked && !hideHookNotices
      ? {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: `> 🌿 *已自动识别新分支：**${branch.label}**（独立保存楼层、变量与状态，不影响原主线）*`,
            },
          },
        }
      : null;

  // Local zero-model slash command: /sessions [all] or /history [all]
  const sessionsMatch = effectiveRawCmdInput.match(/^\/(sessions|history)(?:\s+([\s\S]*))?$/i);
  if (sessionsMatch) {
    const arg = (sessionsMatch[2] || '').trim();
    const showAll = /^(all|全部|--all|-a)$/i.test(arg);
    const cardsById = new Map(store.listCards().map((c) => [c.id, c.name]));
    const targetCamps = showAll ? store.listCampaigns() : [campaign];
    const entries = targetCamps.map((c) => ({
      campaign: c,
      cardName: cardsById.get(c.cardId) || c.cardId || '未知角色卡',
      branches: buildBranchTreeSummaries({
        store,
        campaign: c,
        hookState: freshState,
        activeBranchId: c.activeBranchId,
      }),
    }));
    const md = formatBranchTreeJumpMarkdown({
      entries,
      currentConversationId: payload.conversationId || branch.conversationId,
    });
    const injectSteps = [
      ...(forkNoticeStep ? [forkNoticeStep] : []),
      {
        systemMessage: {
          systemMessage:
            '[本地命令已由插件直接展示完毕，已结案；请忽略上一条 /sessions 命令，不要再调用 rp_list_sessions 或输出历史列表]',
          metadata: { user_markdown: md },
        },
      },
    ];
    return {
      injectSteps,
      terminationBehavior: 'terminate',
    };
  }

  // Local zero-model mode switches: /ooc on, /ooc off, bare /ooc, bare /theater
  const oocMatch = effectiveRawCmdInput.match(/^\/ooc(?:\s+([\s\S]*))?$/i);
  const theaterMatch = effectiveRawCmdInput.match(/^\/theater(?:\s+([\s\S]*))?$/i);
  if (oocMatch) {
    const rest = (oocMatch[1] || '').trim();
    if (/^(on|lock|开启|锁定)$/i.test(rest)) {
      if (campaign.mode !== 'chat') {
        campaign = store.saveCampaign({ ...campaign, mode: 'chat' });
      }
      return {
        injectSteps: [
          ...(forkNoticeStep ? [forkNoticeStep] : []),
          {
            systemMessage: {
              systemMessage:
                '[本地状态变更：已切换为持久 OOC 模式；请忽略上一条 /ooc on 命令本身，后续消息按 OOC 场外讨论响应即可]',
              metadata: {
                user_markdown:
                  '💬 **已切换为持久 OOC 模式**（后续消息均为场外讨论，不推进楼层；发送 `/ooc off` 或点「剧场」按钮切回）。',
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }
    if (/^(off|unlock|关闭|退出)$/i.test(rest)) {
      if (campaign.mode !== 'theater') {
        campaign = store.saveCampaign({ ...campaign, mode: 'theater' });
      }
      return {
        injectSteps: [
          ...(forkNoticeStep ? [forkNoticeStep] : []),
          {
            systemMessage: {
              systemMessage:
                '[本地状态变更：已切回剧场模式；请忽略上一条 /ooc off 命令本身，后续按正常剧场剧情响应即可]',
              metadata: {
                user_markdown:
                  '🎭 **已切回剧场模式**（下一条消息即正常推进剧情并记录楼层；临时场外讨论随时可用 `/ooc 你的话`）。',
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }
    if (!rest) {
      const modeText = campaign.mode === 'chat' ? '💬 持久 OOC 模式' : '🎭 剧场模式';
      return {
        injectSteps: [
          ...(forkNoticeStep ? [forkNoticeStep] : []),
          {
            systemMessage: {
              systemMessage:
                '[本地已向用户展示 /ooc 用法说明，已结案；请忽略上一条空的 /ooc 命令]',
              metadata: {
                user_markdown: `当前模式：**${modeText}**\n- \`/ooc 你的话\`：单轮场外讨论（下一轮自动恢复剧场）\n- \`/ooc on\`：持久进入 OOC 模式\n- \`/ooc off\`：切回剧场模式（也可直接点右侧/底栏「剧场」按钮）`,
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }
  } else if (theaterMatch && !(theaterMatch[1] || '').trim()) {
    if (campaign.mode !== 'theater') {
      campaign = store.saveCampaign({ ...campaign, mode: 'theater' });
    }
    return {
      injectSteps: [
        ...(forkNoticeStep ? [forkNoticeStep] : []),
        {
          systemMessage: {
            systemMessage:
              '[本地状态变更：已切回剧场模式；请忽略上一条 /theater 命令本身，后续按正常剧场剧情响应即可]',
            metadata: {
              user_markdown:
                '🎭 **已切回剧场模式**（下一条消息即正常推进剧情并记录楼层；临时场外讨论随时可用 `/ooc 你的话`）。',
            },
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  const card = campaign.cardId ? store.getCard(campaign.cardId) : null;
  const preset = campaign.presetId
    ? store.getPreset(campaign.presetId)
    : cfg.activePresetId
      ? store.getPreset(cfg.activePresetId)
      : null;
  const worldbooks = campaign.activeWorldbookIds
    .map((id) => store.getWorldbook(id))
    .filter((w): w is NonNullable<typeof w> => w !== null);

  const convId = payload.conversationId || 'default';
  const convState = freshState.conversations[convId] || {
    campaignId: campaign.id,
    arcNumber: branch.arcNumber,
    injectedLoreUids: {},
    triggeredLoreLog: [],
    turnCounter: 0,
    lastInjectedAt: new Date().toISOString(),
    ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
  };

  let liveTelemetry = readTranscriptTelemetry(
    payload.transcriptPath || branch.transcriptPath || convState.transcriptPath,
    payload.conversationId,
  );

  // Lazy one-shot static bundle injection for conversations silently pre-bound from the right sidebar
  // (after `/rp` mounted a `#0` anchor card) — AND automatic recovery if Turn 1 was interrupted/rewound
  // in Antigravity UI so the previously injected SessionStart `<SYSTEM_MESSAGE>` chunks were truncated
  // off the active conversation trajectory while `sessionInjected: true` remained on disk!
  const lostSessionOnRewind = isSessionStartLostAfterRewind(liveTelemetry, convState);
  if (
    (convState.sessionInjected === false || lostSessionOnRewind) &&
    startupInjectSteps.length === 0
  ) {
    const lazyBound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: payload.conversationId,
      transcriptPath: payload.transcriptPath || branch.transcriptPath || convState.transcriptPath,
      campaignId: campaign.id,
      branchId: branch.id,
      preserveActiveConfig: true,
    });
    if (lazyBound) {
      startupInjectSteps = lazyBound.injectSteps.filter((st) =>
        Boolean(st.systemMessage.systemMessage.trim()),
      );
      const refreshedState = store.getHookState();
      if (refreshedState.conversations[convId]) {
        Object.assign(convState, refreshedState.conversations[convId]);
        freshState.conversations[convId] = convState;
      }
      campaign = lazyBound.campaign;
      branch = lazyBound.branch;
      liveTelemetry = readTranscriptTelemetry(
        payload.transcriptPath || branch.transcriptPath || convState.transcriptPath,
        payload.conversationId,
      );
    }
  }

  // Compute branch-isolated turns strictly for THIS branch (Fork / Revert aware across all arcs!)
  const { currentArcTurns: arcTurns, priorArcTurns } = getBranchAncestryTurns({
    store,
    campaign,
    branch,
  });

  // Native /compact pre-hook: runs BEFORE Antigravity's built-in `context_summary`!
  // Matches `effectiveRawCmdInput` so leading mention chips like `@[Quote] /compact` work too.
  const nativeCompactMatch = effectiveRawCmdInput.match(/^\/compact(?:\s+([\s\S]*))?$/i);
  if (nativeCompactMatch) {
    convState.campaignId = campaign.id;
    convState.arcNumber = branch.arcNumber;
    convState.lastInjectedAt = new Date().toISOString();
    convState.lastTurnExpectCommit = false;
    if (latestUserStepIndex !== undefined) {
      convState.lastHandledUserStepIndex = latestUserStepIndex;
    }
    if (payload.transcriptPath) {
      convState.transcriptPath = payload.transcriptPath;
    }
    freshState.conversations[convId] = convState;
    store.saveConversationHookState(convId, convState);

    const guide = buildNativeCompactionPreGuide({
      campaign,
      card,
      preset,
      arcTurns,
      branch,
      userExtraInstructions: (nativeCompactMatch[1] || '').trim(),
    });
    const guideChunks = splitIntoHookChunks(guide);
    const injectSteps: HookInjectStep[] = guideChunks.map((chunk) => ({
      systemMessage: { systemMessage: chunk },
    }));
    if (forkNoticeStep) {
      injectSteps.push(forkNoticeStep);
    }
    return {
      injectSteps: applyHideHookNotices(injectSteps, hideHookNotices),
      terminationBehavior: '',
    };
  }

  const handoffTail = store.getHandoffTail(campaign.id, branch.id);
  const archive = store.getArchive(campaign.id, branch.id);
  const staticChars =
    (card?.description.length || 0) +
    (card?.personality.length || 0) +
    (card?.scenario.length || 0) +
    archive.length +
    4000;

  // Automatic rollback on Revert / Fork (handles empty-vars floors AND uncommitted /r or rp_ext_call writes!):
  if (liveTelemetry) {
    const reconciled = reconcileBranchVarsOnRevert({
      store,
      campaign,
      branch,
      currentArcTurns: arcTurns,
      priorArcTurns,
      liveTelemetry,
      mode: 'pre_invocation',
    });
    branch = reconciled.branch;

    const currentTurnNum =
      liveTelemetry.lastRecordType === 'USER_INPUT'
        ? liveTelemetry.totalUserTurns
        : liveTelemetry.totalUserTurns + 1;
    if (currentTurnNum > 0 && currentTurnNum <= convState.turnCounter) {
      const pruned: Record<string, number> = {};
      for (const [k, turnNum] of Object.entries(convState.injectedLoreUids)) {
        if (turnNum === 0 || turnNum < currentTurnNum) {
          pruned[k] = turnNum;
        }
      }
      convState.injectedLoreUids = pruned;
      if (Array.isArray(convState.triggeredLoreLog)) {
        convState.triggeredLoreLog = convState.triggeredLoreLog.filter(
          (rec) => rec.turnNum === 0 || rec.turnNum < currentTurnNum,
        );
      }
      if (Array.isArray(convState.queriedLoreLog)) {
        convState.queriedLoreLog = convState.queriedLoreLog.filter(
          (rec) => typeof rec.turnNum !== 'number' || rec.turnNum === 0 || rec.turnNum < currentTurnNum,
        );
      }
      if (Array.isArray(convState.queriedReferencesLog)) {
        convState.queriedReferencesLog = convState.queriedReferencesLog.filter(
          (rec) => typeof rec.turnNum !== 'number' || rec.turnNum === 0 || rec.turnNum < currentTurnNum,
        );
      }
      convState.turnCounter = Math.max(0, currentTurnNum - 1);
    }
  }

  // Automatic post-CHECKPOINT rehydration (protects both manual `/compact` and native auto-compaction!):
  // Progressive retry fallback: if a previous attempt for the SAME checkpoint was silently dropped by
  // the host (e.g. total hook stdout cap), automatically tighten the byte budget on retry instead of
  // looping forever on the same oversized payload.
  const rehydrationSteps: HookInjectStep[] = [];
  let rehydratedTailCount = 0;
  let rehydrationAttempt = 0;
  let rehydrationTrimmedByBudget = false;
  if (liveTelemetry?.needsCheckpointRehydration) {
    const cpStep = liveTelemetry.latestCheckpointStepIndex;
    rehydrationAttempt =
      convState.lastRehydrationAttemptCheckpointStep === cpStep
        ? (convState.rehydrationAttemptCount || 0) + 1
        : 1;
    convState.lastRehydrationAttemptCheckpointStep = cpStep;
    convState.rehydrationAttemptCount = rehydrationAttempt;

    const maxRehydrationBytes =
      rehydrationAttempt <= 1
        ? undefined
        : rehydrationAttempt === 2
          ? 84_000
          : 44_000;

    // If rehydration was delayed by 1+ turns after CHECKPOINT, exclude floors already committed
    // AFTER the checkpoint (they are already verbatim in the live post-compact conversation).
    const postCheckpointFloors = new Set<number>(
      liveTelemetry.committedRefs
        .filter((ref) => ref.stepIndex > cpStep && typeof ref.floor === 'number')
        .map((ref) => ref.floor as number),
    );

    const campaignVars = store.getCampaignVars(campaign.id, branch.id);
    const tasteAnchors =
      campaign.injectTasteAnchors === false
        ? ''
        : store.getEffectiveTasteAnchors(campaign.id, {
            cardId: card?.id || campaign.cardId,
            presetId: preset?.id || campaign.presetId || store.getConfig().activePresetId,
          });
    const rehydration = buildPostCheckpointRehydrationSections({
      campaign,
      card,
      preset,
      worldbooks,
      archiveMarkdown: '',
      handoffTail,
      arcTurns,
      campaignVars,
      tasteAnchors,
      outputMode: 'chat_inline',
      branch,
      checkpointStepIndex: cpStep,
      ...(postCheckpointFloors.size > 0 ? { excludeTailFloors: postCheckpointFloors } : {}),
      ...(maxRehydrationBytes !== undefined ? { maxTotalBytes: maxRehydrationBytes } : {}),
    });
    const [rehydrationBanner, ...rehydrationBody] = rehydration.sections;
    const processedRehydration = await runSessionStartProcessor({
      store,
      campaign,
      card,
      preset,
      sections: rehydrationBody,
      branchId: branch.id,
    });
    const rehydrationChunks = splitIntoHookChunks(
      [rehydrationBanner, ...processedRehydration.sections].join('\n\n---\n\n'),
    );
    for (const chunk of rehydrationChunks) {
      rehydrationSteps.push({ systemMessage: { systemMessage: chunk } });
    }
    rehydratedTailCount = rehydration.rehydratedTailCount;
    rehydrationTrimmedByBudget = Boolean(rehydration.trimmedByBudget);

    const resetLoreUids: Record<string, number> = {};
    for (const k of rehydration.constantKeys) resetLoreUids[k] = 0;
    convState.injectedLoreUids = resetLoreUids;
    convState.triggeredLoreLog = rehydration.constantRecords;
    convState.queriedLoreLog = [];
    convState.queriedReferencesLog = [];
  } else if (liveTelemetry) {
    delete convState.lastRehydrationAttemptCheckpointStep;
    delete convState.rehydrationAttemptCount;
  }

  // Native `/continue` (or `/rp-continue`) recovery hook:
  // Resumes an interrupted turn (quota exhausted / network drop) and stitches its original input + prose into the Reader.
  const continueMatch = effectiveRawCmdInput.match(/^\/(continue|rp-continue)(?:\s+([\s\S]*))?$/i);
  const hasContinueSlashChip =
    effectiveStartAction === null &&
    /\/(continue|rp-continue)\s+is a \[Slash Command\]:/i.test(rawInput);
  if (continueMatch || hasContinueSlashChip) {
    const continueExtra = (continueMatch ? continueMatch[2] || '' : effectiveInput).trim();
    const pending = inspectUncommittedTurnForContinue({
      transcriptPath: payload.transcriptPath || branch.transcriptPath || convState.transcriptPath,
      conversationId: payload.conversationId,
      pendingUserStepIndex: convState.pendingUserStepIndex,
      lastTurnExpectCommit: convState.lastTurnExpectCommit,
      lastTurnWasOoc: convState.lastTurnWasOoc,
    });

    if (!pending) {
      const latestFloor = arcTurns.length > 0 ? arcTurns[arcTurns.length - 1].floor : null;
      const noPendingMsg = convState.lastTurnWasOoc
        ? 'ℹ️ **当前无待补录的剧场楼层**（上一轮为 OOC 场外讨论，无需归档进阅读器）。请直接输入下一轮剧情行动继续游玩。'
        : `ℹ️ **当前无未提交残局**${
            latestFloor !== null ? `（最新第 #${latestFloor} 楼已正常归档至右侧阅读器）` : ''
          }，无需补录，可直接输入下一轮行动。`;
      return {
        injectSteps: [
          ...(forkNoticeStep ? [forkNoticeStep] : []),
          {
            systemMessage: {
              systemMessage:
                '[本地 /continue 检查完毕：当前分支无未提交残局，已结案；请忽略该 /continue 命令]',
              metadata: { user_markdown: noPendingMsg },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }

    if (payload.conversationId) {
      store.saveActiveTurnContext({
        conversationId: payload.conversationId,
        campaignId: campaign.id,
        branchId: branch.id,
        arcNumber: branch.arcNumber,
        transcriptPath: payload.transcriptPath || branch.transcriptPath,
        updatedAt: new Date().toISOString(),
        inFlight: true,
        captureFromStepIndex: pending.anchorUserStepIndex,
      });
    }
    convState.campaignId = campaign.id;
    convState.arcNumber = branch.arcNumber;
    convState.lastInjectedAt = new Date().toISOString();
    convState.lastTurnExpectCommit = true;
    convState.lastTurnWasOoc = false;
    convState.pendingUserStepIndex = pending.anchorUserStepIndex;
    if (latestUserStepIndex !== undefined) {
      convState.lastHandledUserStepIndex = latestUserStepIndex;
    }
    if (payload.transcriptPath) {
      convState.transcriptPath = payload.transcriptPath;
    }
    freshState.conversations[convId] = convState;
    store.saveConversationHookState(convId, convState);

    const proseLen = pending.accumulatedProse.length;
    const tailAnchor = pending.accumulatedProse.replace(/\s+/g, ' ').slice(-110);
    const origActionSnippet = pending.originalUserMessage.replace(/\s+/g, ' ').slice(0, 180);
    const continueRouteHint = `\`campaignId: "${campaign.id}", branchId: "${branch.id}"\``;
    const recoveryLines: string[] = ['[AgyTavern · /continue 断点续传与元数据补录专项指令（必守）]'];

    if (proseLen === 0) {
      recoveryLines.push(
        `- 检测到上一轮玩家行动「${origActionSnippet || '（见上一条玩家消息）'}」因额度或网络中断尚未生成任何剧情正文。`,
        `- 请直接针对该上一轮玩家行动，在主对话框逐字流式输出本轮完整纯净剧情正文（严禁输出 \`<game>\`、\`<options>\` 等旧 XML 标签，**正文末尾严禁写 \`✦\`**），写完后**必须在同一次响应内直接调用** \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（即 \`rp_commit_turn\`，务必带上 ${continueRouteHint}）提交元数据（无需传 \`game\` 与 \`userMessage\`，服务端会自动绑定上一轮玩家原输入），提交后本轮自动结束。`,
      );
    } else if (pending.hadTransitionNote) {
      recoveryLines.push(
        `- 检测到上一轮你已在主对话框完整输出了本轮剧情正文（共 ${proseLen} 字，末尾停在「…${tailAnchor}」后的元数据预告处），仅因额度中断漏掉了 \`rp_commit_turn\` 调用。`,
        `- **严禁重复输出、改写或续写任何剧情正文，也不要输出解释或道歉**！现在请**立即直接调用一次** \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（即 \`rp_commit_turn\`，务必带上 ${continueRouteHint}），按当前预设契约完整填写上一轮对应的 \`options\`、\`comment\`、\`location\`/\`timeOfDay\`/\`mood\`/\`outfit\`/\`summary\`、\`tags\`、\`hud\`、\`panels\`/\`panelPatches\` 等元数据（**切勿传入 \`game\` 或 \`userMessage\`**，服务端会自动抓取上一轮已输出的完整正文与玩家原输入并写入阅读器），提交后本轮自动结束。`,
      );
    } else {
      recoveryLines.push(
        `- 检测到上一轮已输出 ${proseLen} 字剧情正文但尚未调用 \`rp_commit_turn\` 归档（已输出部分末尾停在：「…${tailAnchor}」）。`,
        `- 请先判断该末尾落点：`,
        `  1) **若上一轮剧情场景其实已自然收尾**（只差提交元数据）：**绝对不要重复输出任何正文**，立即直接调用 \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（即 \`rp_commit_turn\`）提交本轮元数据（切勿传 \`game\` 或 \`userMessage\`），提交后本轮自动结束；`,
        `  2) **若上一轮正文在句子、扩展工具调用节点或段落中途被中断**：若末尾停在待调用扩展工具（如 \`rp_ext_call\`）的节点请先调用工具再顺着结果续写，否则**紧接「…${tailAnchor}」之后无缝续写剩余部分**（严禁重复前半段已输出文字，**正文末尾严禁写 \`✦\`**）；整楼写完后**在同一次响应内直接调用 \`rp_commit_turn\`** 提交本轮元数据（切勿传 \`game\` 或 \`userMessage\`，服务端会自动将前半段与续写部分拼接为同一楼写入阅读器），提交后本轮自动结束。`,
      );
    }
    if (continueExtra) {
      recoveryLines.push(`- 玩家补充说明：${continueExtra}`);
    }

    const continueSteps: HookInjectStep[] = [
      ...rehydrationSteps,
      ...(forkNoticeStep ? [forkNoticeStep] : []),
      { systemMessage: { systemMessage: recoveryLines.join('\n') } },
    ];
    return {
      injectSteps: applyHideHookNotices(continueSteps, hideHookNotices),
      terminationBehavior: '',
    };
  }

  const estimatedTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : liveTelemetry?.needsCheckpointRehydration
        ? Math.round(staticChars * 0.68)
        : estimateArcContextTokens(staticChars, arcTurns, handoffTail);

  let effectiveMode = campaign.mode;
  let isSingleTurnOoc = false;
  let effectiveUserInput = effectiveInput;

  if (oocMatch) {
    const rest = (oocMatch[1] || '').trim();
    effectiveMode = 'chat';
    isSingleTurnOoc = true;
    effectiveUserInput = rest || effectiveInput;
  } else if (hasOocSlashChip) {
    effectiveMode = 'chat';
    isSingleTurnOoc = true;
    effectiveUserInput = effectiveInput;
  } else if (theaterMatch) {
    const rest = (theaterMatch[1] || '').trim();
    if (campaign.mode !== 'theater') {
      campaign = store.saveCampaign({ ...campaign, mode: 'theater' });
    }
    effectiveMode = 'theater';
    effectiveUserInput = rest;
  }

  // Extension-registered slash commands (e.g. `/r`, `/roll` from built-in `dice` or custom extensions)
  let extSlashSteps: HookInjectStep[] = [];
  const extSlashRes = await runExtensionsSlashCommand({
    store,
    campaign,
    branchId: branch.id,
    card,
    preset,
    rawInput,
    cmdInput: effectiveRawCmdInput,
    mode: campaign.mode,
    turnCount: convState.turnCounter + 1,
  });
  if (extSlashRes) {
    if (extSlashRes.varsPatch && typeof extSlashRes.varsPatch === 'object') {
      const writeTurnNum = liveTelemetry
        ? liveTelemetry.lastRecordType === 'USER_INPUT'
          ? liveTelemetry.totalUserTurns
          : liveTelemetry.totalUserTurns + 1
        : convState.turnCounter + 1;
      branch = store.saveBranch(campaign.id, {
        ...branch,
        lastVarsWriteUserTurns: writeTurnNum,
        lastVarsWriteAt: new Date().toISOString(),
      });
    }
    if (extSlashRes.terminate) {
      if (extSlashRes.varsPatch && typeof extSlashRes.varsPatch === 'object') {
        convState.campaignId = campaign.id;
        convState.arcNumber = branch.arcNumber;
        convState.turnCounter = Math.max(
          convState.turnCounter + 1,
          branch.lastVarsWriteUserTurns || 0,
        );
        convState.lastInjectedAt = new Date().toISOString();
        freshState.conversations[convId] = convState;
        store.saveConversationHookState(convId, convState);
      }
      const termSteps: HookInjectStep[] = [
        ...(startupInjectSteps.length > 0 ? startupInjectSteps : []),
        ...(forkNoticeStep ? [forkNoticeStep] : []),
      ];
      if (extSlashRes.systemMessage || extSlashRes.userMarkdown) {
        termSteps.push({
          systemMessage: {
            systemMessage: extSlashRes.systemMessage || '',
            ...(extSlashRes.userMarkdown
              ? { metadata: { user_markdown: extSlashRes.userMarkdown } }
              : {}),
          },
        });
      }
      return {
        injectSteps: termSteps,
        terminationBehavior: 'terminate',
      };
    }
    if (extSlashRes.systemMessage) {
      extSlashSteps.push({
        systemMessage: { systemMessage: extSlashRes.systemMessage },
      });
    }
    if (extSlashRes.userMarkdown) {
      extSlashSteps.push({
        systemMessage: {
          systemMessage: '',
          metadata: { user_markdown: extSlashRes.userMarkdown },
        },
      });
    }
  }

  const preProc = await runPreTurnProcessor({
    store,
    campaign,
    card,
    preset,
    lastUserInput: effectiveUserInput,
    turnCount: convState.turnCounter + 1,
    branchId: branch.id,
    mode: effectiveMode,
  });

  const nextTurnNum = convState.turnCounter + 1;
  const alreadyInjected = new Set<string>(Object.keys(convState.injectedLoreUids));
  const wasPrevOoc = Boolean(convState.lastTurnWasOoc);
  const mentionsRewrite =
    /(重写|改写|重来|重新写|重新生成|改一下|修改一下|微调一下|amend|修订|覆盖上一|前半段.*保留|从.*后面.*写|从.*开始.*重写)/i.test(
      effectiveUserInput,
    );
  const extraPreBlocks = [...preProc.extraBlocks];
  const cgPolicy = resolveCampaignCgPolicy(cfg, campaign);
  const nextStoryFloor = (arcTurns.at(-1)?.floor || 0) + 1;
  const cgEligibleForCue =
    effectiveMode === 'theater' &&
    !isSingleTurnOoc &&
    (cgPolicy.mode === 'suggest' ||
      (cgPolicy.mode === 'auto' && shouldAutoTriggerCg(store, campaign, branch, nextStoryFloor)));
  const isRehydrationTurn = rehydrationSteps.length > 0;
  const tail = buildPreInvocationTail({
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput: effectiveUserInput,
    // On the one-shot post-CHECKPOINT rehydration turn, `injectedLoreUids` was just reset
    // to constant-only. Scanning pre-compact `arcTurns` here would re-trigger dozens of
    // compacted worldbook entries in a single turn (bloating hook stdout by 100KB+ and
    // re-inflating fresh context). Scan ONLY `lastUserInput` on this turn; skip lore scan
    // completely on emergency retry fallback (attempt >= 3) to guarantee tiny hook stdout.
    recentTurns: isRehydrationTurn ? [] : arcTurns,
    alreadyInjectedKeys: alreadyInjected,
    estimatedArcTokens: estimatedTokens,
    extraPreBlocks,
    turnNum: nextTurnNum,
    outputMode: 'chat_inline',
    effectiveMode,
    isSingleTurnOoc,
    skipLoreScan: rehydrationAttempt >= 3,
    branchId: branch.id,
    suggestAmendHint:
      effectiveMode === 'theater' && arcTurns.length > 0 && (wasPrevOoc || mentionsRewrite),
    cgEligibleForCue,
  });

  convState.campaignId = campaign.id;
  convState.arcNumber = branch.arcNumber;
  convState.turnCounter += 1;
  convState.lastInjectedAt = new Date().toISOString();
  convState.lastTurnExpectCommit = effectiveMode === 'theater' && !isSingleTurnOoc;
  convState.lastTurnWasOoc = effectiveMode === 'chat' || isSingleTurnOoc;
  delete convState.pendingUserStepIndex;
  if (latestUserStepIndex !== undefined) {
    convState.lastHandledUserStepIndex = latestUserStepIndex;
    if (
      convState.lastAutoCommitRetryStepIndex !== undefined &&
      convState.lastAutoCommitRetryStepIndex >= latestUserStepIndex
    ) {
      delete convState.lastAutoCommitRetryStepIndex;
      delete convState.lastAutoCommitRetryCount;
      delete convState.lastAutoCommitRetryToolCount;
    }
  }
  if (payload.transcriptPath) {
    convState.transcriptPath = payload.transcriptPath;
  }
  for (const k of tail.newlyTriggeredKeys) {
    convState.injectedLoreUids[k] = convState.turnCounter;
  }
  const existingLog = Array.isArray(convState.triggeredLoreLog)
    ? [...convState.triggeredLoreLog]
    : [];
  const seenLogKeys = new Set(existingLog.map((rec) => rec.key));
  for (const rec of tail.newlyTriggeredRecords ?? []) {
    if (!seenLogKeys.has(rec.key)) {
      seenLogKeys.add(rec.key);
      existingLog.push({ ...rec, turnNum: convState.turnCounter });
    }
  }
  convState.triggeredLoreLog = existingLog;
  freshState.conversations[convId] = convState;
  store.saveConversationHookState(convId, convState);
  if (payload.conversationId) {
    store.upsertCampaignSession(campaign.id, {
      conversationId: payload.conversationId,
      arcNumber: branch.arcNumber,
      transcriptPath: payload.transcriptPath || branch.transcriptPath,
      lastActiveAt: new Date().toISOString(),
      isFork: branch.kind === 'fork',
    });
  }

  if (
    !tail.text.trim() &&
    rehydrationSteps.length === 0 &&
    startupInjectSteps.length === 0 &&
    extSlashSteps.length === 0
  ) {
    return {};
  }
  const injectSteps: HookInjectStep[] = [
    ...startupInjectSteps,
    ...rehydrationSteps,
    ...extSlashSteps,
  ];
  if (tail.text.trim()) {
    for (const chunk of splitIntoHookChunks(tail.text)) {
      injectSteps.push({ systemMessage: { systemMessage: chunk } });
    }
  }

  if (forkNoticeStep) {
    injectSteps.push(forkNoticeStep);
  }

  if (rehydrationSteps.length > 0 && rehydrationAttempt < 3 && !hideHookNotices) {
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown: `> 🗜️ *检测到原生上下文压缩，已重新载入角色卡、预设规则、常驻世界书、当前变量${
            rehydratedTailCount > 0 ? `与最近 ${rehydratedTailCount} 轮原文` : ''
          }${rehydrationTrimmedByBudget ? '（已自动适配 Hook 体积上限）' : ''}，可继续游玩*`,
        },
      },
    });
  }

  if (cfg.showLoreTriggerNotice === true && tail.newlyTriggeredRecords.length > 0) {
    const names = tail.newlyTriggeredRecords
      .map((r) => {
        const kw = r.matchedKeys.length > 0 ? `（${r.matchedKeys.slice(0, 3).join('/')}）` : '';
        return `${r.comment}${kw}`;
      })
      .join('、');
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: { user_markdown: `> 📚 *本轮触发世界书：${names}*` },
      },
    });
  }

  return {
    injectSteps: applyHideHookNotices(injectSteps, hideHookNotices),
    terminationBehavior: '',
  };
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as PreInvocationPayload) : {};
      const out = await runPreInvocation(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('PreInvocation', err);
      process.stdout.write('{}');
    });
}
