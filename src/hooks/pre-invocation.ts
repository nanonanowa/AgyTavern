import { TavernStore } from '../shared/storage.js';
import {
  buildPreInvocationTail,
  estimateArcContextTokens,
} from '../shared/prompt-engine.js';
import { readTranscriptTelemetry, sanitizeHostUserMessage } from '../shared/telemetry.js';
import {
  buildBranchTreeSummaries,
  formatBranchTreeJumpMarkdown,
  getBranchAncestryTurns,
  resolveOrRegisterConversationBranch,
} from '../shared/branch-engine.js';
import { runPreTurnProcessor } from '../shared/processor.js';

interface PreInvocationPayload {
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  transcriptPath?: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runPreInvocation(
  payload: PreInvocationPayload,
  workspaceRoot?: string,
): Promise<{
  injectSteps?: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }>;
  terminationBehavior?: string;
}> {
  // Strictly gate on invocationNum === 0 so follow-up calls after tool results are never duplicated
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return {};
  }

  const store = new TavernStore(workspaceRoot);
  const cfg = store.getConfig();
  const state = store.getHookState();

  // Resolve exact campaign + branch for THIS conversation (auto-detects Forks across ANY historical arc!)
  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: payload.conversationId,
    transcriptPath: payload.transcriptPath,
    fallbackCampaignId: cfg.activeCampaignId,
    hookState: state,
  });
  if (!resolved) return {};

  let { campaign, branch } = resolved;

  // Record active turn routing context IMMEDIATELY (even on /rp-compact or /sessions!)
  // so subsequent model tool calls (rp_commit_turn, rp_recall_floors, rp_save_archive_draft, etc.)
  // 100% accurately target THIS conversation's exact branch!
  if (payload.conversationId) {
    store.saveActiveTurnContext({
      conversationId: payload.conversationId,
      campaignId: campaign.id,
      branchId: branch.id,
      arcNumber: branch.arcNumber,
      transcriptPath: payload.transcriptPath || branch.transcriptPath,
      updatedAt: new Date().toISOString(),
    });
    // Sync UI active focus to the conversation the user is actively chatting in
    if (cfg.activeCampaignId !== campaign.id) {
      store.saveConfig({ activeCampaignId: campaign.id });
    }
    if (campaign.activeBranchId !== branch.id) {
      campaign = store.saveCampaign({ ...campaign, activeBranchId: branch.id });
    }
  }

  const input = sanitizeHostUserMessage(String(payload.lastUserInput || ''));
  const forkNoticeStep = resolved.isNewlyForked
    ? {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: `> 🌿 *已自动识别新分支：**${branch.label}**（独立保存楼层、变量与未来压缩档案，不影响原主线）*`,
          },
        },
      }
    : null;

  // Local zero-model slash command: /sessions [all] or /history [all]
  const sessionsMatch = input.match(/^\/(sessions|history)(?:\s+([\s\S]*))?$/i);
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
        hookState: state,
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
  const oocMatch = input.match(/^\/ooc(?:\s+([\s\S]*))?$/i);
  const theaterMatch = input.match(/^\/theater(?:\s+([\s\S]*))?$/i);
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
                  '💬 **已切换为持久 OOC 模式**（后续消息均为场外讨论，不触发世界书、不推进楼层；发送 `/ooc off` 或 `/theater` 随时切回剧场）。',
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

  // Do not inject story tail rules when the user is explicitly running /rp-compact
  if (/^\/(rp-compact|arc-compact)\b/i.test(input)) {
    if (payload.conversationId && state.conversations[payload.conversationId]) {
      state.conversations[payload.conversationId].lastTurnExpectCommit = false;
      store.saveHookState(state);
    }
    return {};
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
  const convState = state.conversations[convId] || {
    campaignId: campaign.id,
    arcNumber: branch.arcNumber,
    injectedLoreUids: {},
    triggeredLoreLog: [],
    turnCounter: 0,
    lastInjectedAt: new Date().toISOString(),
    ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
  };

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
  // Compute branch-isolated turns strictly for THIS branch (Fork / Revert aware across all arcs!)
  const { currentArcTurns: arcTurns } = getBranchAncestryTurns({
    store,
    campaign,
    branch,
  });

  // Automatic rollback on Revert / Fork:
  // 1) Restore THIS branch's vars.json to the surviving head turn's varsSnapshot
  if (liveTelemetry) {
    const headTurn = arcTurns[arcTurns.length - 1];
    const headId = headTurn?.id || '__root__';
    const syncedHead = branch.lastSyncedHeadTurnId || campaign.lastSyncedHeadTurnId;
    if (syncedHead && syncedHead !== headId) {
      if (headTurn?.varsSnapshot) {
        store.saveCampaignVars(campaign.id, headTurn.varsSnapshot, branch.id);
      } else if (!headTurn) {
        store.saveCampaignVars(campaign.id, {}, branch.id);
      }
      branch = store.saveBranch(campaign.id, { ...branch, lastSyncedHeadTurnId: headId });
    }
    // 2) Prune dynamic lore entries that were ONLY triggered in reverted future turns.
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

  const estimatedTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : estimateArcContextTokens(staticChars, arcTurns, handoffTail);

  const outputMode = cfg.outputMode || 'chat_inline';

  // Parse single-turn /ooc <msg> and /theater <action> (pure mode toggles already handled locally above)
  let effectiveMode = campaign.mode;
  let isSingleTurnOoc = false;
  let effectiveUserInput = input;

  if (oocMatch) {
    const rest = (oocMatch[1] || '').trim();
    effectiveMode = 'chat';
    isSingleTurnOoc = true;
    effectiveUserInput = rest || input;
  } else if (theaterMatch) {
    const rest = (theaterMatch[1] || '').trim();
    if (campaign.mode !== 'theater') {
      campaign = store.saveCampaign({ ...campaign, mode: 'theater' });
    }
    effectiveMode = 'theater';
    effectiveUserInput = rest;
  }

  const preProc =
    effectiveMode === 'theater'
      ? await runPreTurnProcessor({
          store,
          campaign,
          card,
          preset,
          lastUserInput: effectiveUserInput,
          turnCount: convState.turnCounter + 1,
          branchId: branch.id,
        })
      : { extraBlocks: [] as string[] };

  const nextTurnNum = convState.turnCounter + 1;
  const alreadyInjected = new Set<string>(Object.keys(convState.injectedLoreUids));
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
    outputMode,
    effectiveMode,
    isSingleTurnOoc,
    skipLoreScan: effectiveMode === 'chat',
  });

  convState.campaignId = campaign.id;
  convState.arcNumber = branch.arcNumber;
  convState.turnCounter += 1;
  convState.lastInjectedAt = new Date().toISOString();
  convState.lastTurnExpectCommit = effectiveMode === 'theater' && !isSingleTurnOoc;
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
  state.conversations[convId] = convState;
  store.saveHookState(state);
  if (payload.conversationId) {
    store.upsertCampaignSession(campaign.id, {
      conversationId: payload.conversationId,
      arcNumber: branch.arcNumber,
      transcriptPath: payload.transcriptPath || branch.transcriptPath,
      lastActiveAt: new Date().toISOString(),
      isFork: branch.kind === 'fork',
    });
  }

  if (!tail.text.trim()) return {};
  const injectSteps: Array<{
    systemMessage: { systemMessage: string; metadata?: Record<string, unknown> };
  }> = [{ systemMessage: { systemMessage: tail.text } }];

  // Notify user subtly when a brand-new Fork branch was auto-detected across arcs
  if (forkNoticeStep) {
    injectSteps.push(forkNoticeStep);
  }

  // Optional user-only lore trigger echo (OFF by default: cfg.showLoreTriggerNotice === false)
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

if (import.meta.url === `file://${process.argv[1]}`) {
  readStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as PreInvocationPayload) : {};
      const out = await runPreInvocation(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {
      process.stdout.write('{}');
    });
}
