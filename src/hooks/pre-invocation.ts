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
  type HookInjectStep,
} from '../shared/session-binder.js';
import { runPreTurnProcessor, runSessionStartProcessor } from '../shared/processor.js';
import { runExtensionsSlashCommand } from '../shared/extensions.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface PreInvocationPayload {
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  transcriptPath?: string;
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
  // Strictly gate on invocationNum === 0 so follow-up calls after tool results are never duplicated
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return {};
  }

  const store = new TavernStore(workspaceRoot);
  const cfg = store.getConfig();
  const state = store.getHookState();

  const rawInput = String(payload.lastUserInput || '');
  const input = sanitizeHostUserMessage(rawInput);
  // Strip leading host quote/mention chips (e.g. `@[Quote]/ooc ...`) when matching slash commands
  const cmdInput = stripLeadingMentionsForCommand(input);

  // 1. Local zero-model workspace lazy-load wakeup command: /rp or /rp-open
  if (/^\/(rp|rp-open)$/i.test(cmdInput)) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown:
                '✦ **AgyTavern 插件已唤醒** — 现在可以点击右侧 `+ → Plugins → AgyTavern` 选好角色卡并点 **「▶ 在当前对话启动本剧目」**，或直接发送 `/rp-start` 立刻开演。',
            },
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  // 2. Explicit session start command: /rp-start [campaignId] [optional first action]
  // Strictly allowed ONLY in brand-new empty conversations (or 1-turn rp-director standby wakeups).
  let startupInjectSteps: HookInjectStep[] = [];
  let effectiveStartAction: string | null = null;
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
                  '⚠️ **仅支持在全新空白对话中启动剧目** — 检测到当前对话已有聊天记录，为防止串台或污染日常对话，请先点击左侧 **New Conversation** 新建空白对话，切到 `rp-director` 后再点 **「▶ 在当前对话启动本剧目」** 或发送 `/rp-start`。',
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
                  '⚠️ **尚未创建任何剧目** — 请先打开右侧 **AgyTavern → 设定 & 导入** 导入或新建一张角色卡并创建剧目，再点击 **「▶ 在当前对话启动本剧目」**。',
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
        injectSteps: bound.injectSteps,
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

  // Record active turn routing context IMMEDIATELY so subsequent model tool calls
  // (rp_commit_turn, rp_recall_floors, etc.) accurately target THIS conversation's exact branch.
  if (payload.conversationId) {
    store.saveActiveTurnContext({
      conversationId: payload.conversationId,
      campaignId: campaign.id,
      branchId: branch.id,
      arcNumber: branch.arcNumber,
      transcriptPath: payload.transcriptPath || branch.transcriptPath,
      updatedAt: new Date().toISOString(),
    });
    if (cfg.activeCampaignId !== campaign.id) {
      store.saveConfig({ activeCampaignId: campaign.id });
    }
    if (campaign.activeBranchId !== branch.id) {
      campaign = store.saveCampaign({ ...campaign, activeBranchId: branch.id });
    }
  }

  const effectiveRawCmdInput =
    effectiveStartAction !== null ? effectiveStartAction : cmdInput;
  const effectiveInput =
    effectiveStartAction !== null ? effectiveStartAction : input;
  const hasOocSlashChip =
    effectiveStartAction === null && /\/ooc\s+is a \[Slash Command\]:/i.test(rawInput);

  const forkNoticeStep = resolved.isNewlyForked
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
                  '💬 **已切换为持久 OOC 模式**（后续消息均为场外讨论，正常按关键词触发世界书以便核对设定、不推进楼层；发送 `/ooc off` 或 `/theater` 随时切回剧场）。',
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
                user_markdown: `当前模式：**${modeText}**\n- \`/ooc 你的话\`：单轮场外讨论（下一轮自动恢复剧场）\n- \`/ooc on\`：持久进入 OOC 模式\n- \`/ooc off\` 或 \`/theater\`：切回剧场模式`,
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
    if (payload.transcriptPath) {
      convState.transcriptPath = payload.transcriptPath;
    }
    freshState.conversations[convId] = convState;
    store.saveHookState(freshState);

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
      injectSteps,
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

  const liveTelemetry = readTranscriptTelemetry(
    payload.transcriptPath || branch.transcriptPath || convState.transcriptPath,
    payload.conversationId,
  );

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
      convState.turnCounter = Math.max(0, currentTurnNum - 1);
    }
  }

  // Automatic post-CHECKPOINT rehydration (protects both manual `/compact` and native auto-compaction!):
  const rehydrationSteps: HookInjectStep[] = [];
  let rehydratedTailCount = 0;
  if (liveTelemetry?.needsCheckpointRehydration) {
    const campaignVars = store.getCampaignVars(campaign.id, branch.id);
    const tasteAnchors =
      campaign.injectTasteAnchors === false
        ? ''
        : store.getEffectiveTasteAnchors(campaign.id);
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
      checkpointStepIndex: liveTelemetry.latestCheckpointStepIndex,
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

    const resetLoreUids: Record<string, number> = {};
    for (const k of rehydration.constantKeys) resetLoreUids[k] = 0;
    convState.injectedLoreUids = resetLoreUids;
    convState.triggeredLoreLog = rehydration.constantRecords;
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
        store.saveHookState(freshState);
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
  const tail = buildPreInvocationTail({
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput: effectiveUserInput,
    recentTurns: arcTurns,
    alreadyInjectedKeys: alreadyInjected,
    estimatedArcTokens: estimatedTokens,
    extraPreBlocks: preProc.extraBlocks,
    turnNum: nextTurnNum,
    outputMode: 'chat_inline',
    effectiveMode,
    isSingleTurnOoc,
    suggestAmendHint:
      effectiveMode === 'theater' && arcTurns.length > 0 && (wasPrevOoc || mentionsRewrite),
  });

  convState.campaignId = campaign.id;
  convState.arcNumber = branch.arcNumber;
  convState.turnCounter += 1;
  convState.lastInjectedAt = new Date().toISOString();
  convState.lastTurnExpectCommit = effectiveMode === 'theater' && !isSingleTurnOoc;
  convState.lastTurnWasOoc = effectiveMode === 'chat' || isSingleTurnOoc;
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
  store.saveHookState(freshState);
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
    injectSteps.push({ systemMessage: { systemMessage: tail.text } });
  }

  if (forkNoticeStep) {
    injectSteps.push(forkNoticeStep);
  }

  if (rehydrationSteps.length > 0) {
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: {
          user_markdown: `> 🗜️ *检测到原生上下文压缩，已自动一次性重注完整角色卡、预设规则、常驻世界书、当前变量${
            rehydratedTailCount > 0 ? `与最近 ${rehydratedTailCount} 轮原文` : ''
          }，可无缝继续游玩*`,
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
    injectSteps,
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
