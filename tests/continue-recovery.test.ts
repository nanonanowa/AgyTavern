import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';
import {
  extractLatestTurnFromTranscript,
  inspectUncommittedTurnForContinue,
  stripLeakedCotBlocks,
  stripTrailingCommitTransitionNote,
  stripTrailingToolSwitchAnchor,
} from '../src/shared/telemetry.js';

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-continue-test-'));
  const store = new TavernStore(root);
  const card = store.saveCard({
    id: 'test-card',
    name: '林晓星',
    description: '练习生主角',
    personality: '认真',
    scenario: '舞台选秀',
    firstMessage: '开场白',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
  });
  const camp = store.createCampaign({ name: '舞台企划', cardId: card.id });
  const convId = 'conv_continue_test_01';
  const logsDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');

  // Bind conversation explicitly
  const branch = store.getActiveBranch(camp.id)!;
  store.saveBranch(camp.id, { ...branch, conversationId: convId, transcriptPath });
  const hs = store.getHookState();
  hs.conversations[convId] = {
    campaignId: camp.id,
    arcNumber: branch.arcNumber,
    injectedLoreUids: {},
    turnCounter: 1,
    lastInjectedAt: new Date().toISOString(),
    transcriptPath,
    lastTurnExpectCommit: true,
    lastTurnWasOoc: false,
  };
  store.saveHookState(hs);

  return { root, store, camp, convId, transcriptPath, fullPath };
}

function writeJsonl(fp: string, rows: Array<Record<string, unknown>>) {
  fs.writeFileSync(fp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('/continue quota & network interruption recovery', () => {
  it('strips trailing commit transition announcements without touching story dialogue', () => {
    const raw =
      '前辈别过视线：“来我的队，我带你赢回来。”\n\n*(本轮正文已完成，以下提交元数据)*';
    const res = stripTrailingCommitTransitionNote(raw);
    expect(res.hadTransitionNote).toBe(true);
    expect(res.cleaned).toBe('前辈别过视线：“来我的队，我带你赢回来。”');

    const normal = stripTrailingCommitTransitionNote('她合上笔记本（上面写着舞台元数据这个词？并不是）。');
    expect(normal.hadTransitionNote).toBe(false);
  });

  it('recovers post-prose Stop-hook quota crash (metadata-only backfill without losing prose or userMessage)', async () => {
    const { root, store, camp, convId, transcriptPath, fullPath } = makeTempEnv();
    try {
      const fullChapter =
        '林晓星走到走廊拐角的饮水机旁接温水，红衣前辈从外套兜里摸出两颗牛奶糖拍在小台面上：“来我的队，我带你赢回来。”';
      const rows = [
        {
          step_index: 10,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n去走廊饮水机接温水\n</USER_REQUEST>',
        },
        {
          step_index: 11,
          type: 'PLANNER_RESPONSE',
          content: `${fullChapter}\n\n*(本轮正文已完成，以下提交元数据)*`,
        },
      ];
      writeJsonl(transcriptPath, rows);
      writeJsonl(fullPath, rows);

      const pre = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '<USER_REQUEST>\n/continue\n</USER_REQUEST>',
          transcriptPath,
        },
        root,
      );
      expect(pre.terminationBehavior).toBe('');
      const sysMsg = pre.injectSteps?.map((s) => s.systemMessage?.systemMessage || '').join('\n') || '';
      expect(sysMsg).toContain('/continue 断点续传与元数据补录专项指令');
      expect(sysMsg).toContain('严禁重复输出、改写或续写任何剧情正文');

      const activeCtx = store.getActiveTurnContext();
      expect(activeCtx?.captureFromStepIndex).toBe(10);

      // Now simulate `/continue` turn appended to transcript + rp_commit_turn + `✦`
      const afterContinueRows = [
        ...rows,
        {
          step_index: 12,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n/continue\n</USER_REQUEST>',
        },
        {
          step_index: 13,
          type: 'GENERIC',
          content: '✦ 第 #1 楼已归档 [id:turn_recovered_1]',
        },
        {
          step_index: 14,
          type: 'PLANNER_RESPONSE',
          content: '✦',
        },
      ];
      writeJsonl(transcriptPath, afterContinueRows);
      writeJsonl(fullPath, afterContinueRows);

      const captured = extractLatestTurnFromTranscript(transcriptPath, convId, {
        fromUserStepIndex: activeCtx?.captureFromStepIndex,
      });
      expect(captured?.userMessage).toBe('去走廊饮水机接温水');
      expect(captured?.streamedProse).toBe(fullChapter);
      expect(captured?.latestCommittedTurnId).toBe('turn_recovered_1');

      // Also verify Stop hook backfills empty turn.game using pendingUserStepIndex and then clears anchor
      const branch = store.getActiveBranch(camp.id)!;
      const appended = store.appendTurn(
        camp.id,
        {
          id: 'turn_recovered_1',
          mode: 'theater',
          userMessage: '',
          game: '',
          options: ['收下牛奶糖'],
          comment: '大小姐傲娇邀约',
          branchId: branch.id,
          conversationId: convId,
        },
        1,
      );
      expect(appended.game).toBe('');

      await runStop({ conversationId: convId, transcriptPath }, root);
      const updated = store.readArcTurns(camp.id, branch.arcNumber)[0];
      expect(updated.userMessage).toBe('去走廊饮水机接温水');
      expect(updated.game).toBe(fullChapter);
      expect(store.getHookState().conversations[convId]?.pendingUserStepIndex).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stitches Part 1 + Part 2 seamlessly when quota cut off mid-prose', async () => {
    const { root, store, convId, transcriptPath, fullPath } = makeTempEnv();
    try {
      const part1 = '走廊另一头，隔壁组休息室的门恰好在这时轻轻推开了一条缝，';
      const part2 = '换回常服的队长手里拿着落在化妆台上的水杯盖走了出来。';
      const rowsBefore = [
        {
          step_index: 20,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n看向走廊另一头\n</USER_REQUEST>',
        },
        {
          step_index: 21,
          type: 'PLANNER_RESPONSE',
          content: part1,
        },
        {
          step_index: 22,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n/continue\n</USER_REQUEST>',
        },
      ];
      writeJsonl(transcriptPath, rowsBefore);
      writeJsonl(fullPath, rowsBefore);

      const pre = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '<USER_REQUEST>\n/continue\n</USER_REQUEST>',
          transcriptPath,
        },
        root,
      );
      expect(pre.terminationBehavior).toBe('');
      const sysMsg = pre.injectSteps?.map((s) => s.systemMessage?.systemMessage || '').join('\n') || '';
      expect(sysMsg).toContain('无缝续写剩余部分');
      expect(store.getActiveTurnContext()?.captureFromStepIndex).toBe(20);

      const rowsAfter = [
        ...rowsBefore,
        {
          step_index: 23,
          type: 'PLANNER_RESPONSE',
          content: part2,
        },
        {
          step_index: 24,
          type: 'GENERIC',
          content: '✦ 第 #1 楼已归档 [id:turn_stitched_1]',
        },
      ];
      writeJsonl(transcriptPath, rowsAfter);
      writeJsonl(fullPath, rowsAfter);

      const captured = extractLatestTurnFromTranscript(transcriptPath, convId, {
        fromUserStepIndex: 20,
      });
      expect(captured?.userMessage).toBe('看向走廊另一头');
      expect(captured?.streamedProse).toBe(`${part1}\n\n${part2}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('terminates with 0 model tokens when last turn was already committed or was an OOC turn', async () => {
    const { root, store, convId, transcriptPath, fullPath } = makeTempEnv();
    try {
      // Case A: Already committed turn
      const committedRows = [
        {
          step_index: 1,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n第一轮行动\n</USER_REQUEST>',
        },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content: '第一轮完整剧情正文内容已经超过八十个字符并且成功提交归档。',
        },
        {
          step_index: 3,
          type: 'GENERIC',
          content: '✦ 第 #1 楼已归档 [id:turn_done_1]',
        },
      ];
      writeJsonl(transcriptPath, committedRows);
      writeJsonl(fullPath, committedRows);

      const resCommitted = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '<USER_REQUEST>\n/continue\n</USER_REQUEST>',
          transcriptPath,
        },
        root,
      );
      expect(resCommitted.terminationBehavior).toBe('terminate');

      // Case B: Persistent OOC turn (no rp_commit_turn, but lastTurnWasOoc === true)
      const hs = store.getHookState();
      hs.conversations[convId].lastTurnExpectCommit = false;
      hs.conversations[convId].lastTurnWasOoc = true;
      store.saveHookState(hs);

      const oocRows = [
        ...committedRows,
        {
          step_index: 4,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n我们商量一下二公选曲的安排吧\n</USER_REQUEST>',
        },
        {
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          content: '好的！从目前导师的评价和队伍配置来看，二公选曲有三个很有戏剧张力的方向……',
        },
      ];
      writeJsonl(transcriptPath, oocRows);
      writeJsonl(fullPath, oocRows);

      expect(
        inspectUncommittedTurnForContinue({
          transcriptPath,
          conversationId: convId,
          lastTurnExpectCommit: false,
          lastTurnWasOoc: true,
        }),
      ).toBeNull();

      const resOoc = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '<USER_REQUEST>\n/continue\n</USER_REQUEST>',
          transcriptPath,
        },
        root,
      );
      expect(resOoc.terminationBehavior).toBe('terminate');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles a queued next USER_INPUT dequeued right after a Stop auto-commit continuation (invocationNum > 0 & stale continuationActive)', async () => {
    const { root, convId, transcriptPath, fullPath } = makeTempEnv();
    try {
      // Turn 1 (step 10): model wrote prose without committing -> Stop triggered `[系统自动补录]` -> model committed (step 14)
      const turn1BeforeStop = [
        { step_index: 10, type: 'USER_INPUT', content: '<USER_REQUEST>\n推开铁门走进去\n</USER_REQUEST>' },
        {
          step_index: 11,
          type: 'PLANNER_RESPONSE',
          content: '湿冷的海风从门缝倒灌进来，走廊尽头的油灯在阴影里摇晃着，照亮了满墙发黄的航海图与潮湿的木质楼梯。'.repeat(2),
        },
      ];
      writeJsonl(transcriptPath, turn1BeforeStop);
      writeJsonl(fullPath, turn1BeforeStop);

      const pre1 = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '推开铁门走进去', transcriptPath },
        root,
      );
      expect((pre1.injectSteps || []).length).toBeGreaterThan(0);

      // Follow-up invocation on the SAME turn (step 10) must still be skipped!
      const pre1Followup = await runPreInvocation(
        { conversationId: convId, invocationNum: 1, lastUserInput: '推开铁门走进去', transcriptPath },
        root,
      );
      expect(pre1Followup.injectSteps).toBeUndefined();

      // Stop on Turn 1 triggers auto-commit retry and records lastAutoCommitRetryStepIndex = 10
      const stop1 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        root,
      );
      expect(stop1.decision).toBe('continue');
      expect(stop1.reason).toContain('[系统自动补录]');

      // Model obeys Turn 1 retry, commits Turn 1, then user immediately queues Turn 2 (step 20) inside the SAME loop!
      const turn2Queued = [
        ...turn1BeforeStop,
        { step_index: 12, type: 'SYSTEM_MESSAGE', content: stop1.reason! },
        { step_index: 13, type: 'GENERIC', content: '✦ 第 #1 楼已归档（第 1 段） [id:turn_prev_1]' },
        { step_index: 14, type: 'PLANNER_RESPONSE', content: '✦' },
        { step_index: 20, type: 'USER_INPUT', content: '<USER_REQUEST>\n继续往楼上走去\n</USER_REQUEST>' },
      ];
      writeJsonl(transcriptPath, turn2Queued);
      writeJsonl(fullPath, turn2Queued);

      // Even though Antigravity passes invocationNum = 3 for the dequeued message, PreInvocation MUST run!
      const pre2 = await runPreInvocation(
        { conversationId: convId, invocationNum: 3, lastUserInput: '继续往楼上走去', transcriptPath },
        root,
      );
      const pre2Text = (pre2.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(pre2Text).toContain('[本轮锚点 · 正文流式模式（必守）]');

      // Subsequent tool follow-up on Turn 2 (step 20) is once again skipped!
      const pre2Followup = await runPreInvocation(
        { conversationId: convId, invocationNum: 4, lastUserInput: '继续往楼上走去', transcriptPath },
        root,
      );
      expect(pre2Followup.injectSteps).toBeUndefined();

      // Model writes Turn 2 prose (step 21) and forgets rp_commit_turn again;
      // host calls Stop with STALE continuationActive: true from Turn 1!
      const turn2Uncommitted = [
        ...turn2Queued,
        {
          step_index: 21,
          type: 'PLANNER_RESPONSE',
          content: '踏上二楼的木梯发出细碎的吱呀声，阁楼窗外的暴雨拍打着玻璃，桌面上摊开着一本没有署名的旧值班日志。'.repeat(2),
        },
      ];
      writeJsonl(transcriptPath, turn2Uncommitted);
      writeJsonl(fullPath, turn2Uncommitted);

      const stop2 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        root,
      );
      expect(stop2.decision).toBe('continue');
      expect(stop2.reason).toContain('[系统自动补录]');

      // If Turn 2 STILL fails after its own retry, Stop MUST stop (no infinite loop!)
      const turn2StillUncommitted = [
        ...turn2Uncommitted,
        { step_index: 22, type: 'SYSTEM_MESSAGE', content: stop2.reason! },
        { step_index: 23, type: 'PLANNER_RESPONSE', content: '她合上日志。' },
      ];
      writeJsonl(transcriptPath, turn2StillUncommitted);
      writeJsonl(fullPath, turn2StillUncommitted);

      const stop2Second = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        root,
      );
      expect(stop2Second.decision).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('filters leaked pre-tool CoT scratchpad blocks without hurting legitimate split prose or dice blockquotes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-cot-filter-'));
    try {
      const transcriptPath = path.join(root, 'transcript.jsonl');
      const fullPath = path.join(root, 'transcript_full.jsonl');

      const records = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n开门迎客！\n</USER_REQUEST>' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content:
            '>[!NOTE]\n> WHOA!! `第四个雨夜新客人` rolled **10** (大成功/大失败)!!\nLet\'s IMMEDIATELY roll `1d2` right now!\n\nLet\'s call `dice.roll`!',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: {} }],
        },
        {
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          content:
            '>[!note] Wait: `1d2` = 2 大失败!\n1-2. 芙宁娜\n3-4. 优香\n\nLet\'s roll this spicy `1d10` right now!',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: {} }],
        },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          content:
            '第四天傍晚，正式开门营业前的半个小时。\n\n> **🎲 艾琳娜的体力 15 检定** `1d100<=15` → **45 · ❌ 失败**\n\n椅子纹丝不动。',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_commit_turn', args: {} }],
        },
      ];
      writeJsonl(transcriptPath, records);
      writeJsonl(fullPath, records);

      const captured = extractLatestTurnFromTranscript(transcriptPath, 'conv-cot-1');
      expect(captured?.streamedProse).toBe(
        '第四天傍晚，正式开门营业前的半个小时。\n\n> **🎲 艾琳娜的体力 15 检定** `1d100<=15` → **45 · ❌ 失败**\n\n椅子纹丝不动。',
      );

      // Legitimate split narrative prose written BEFORE a mid-turn dice roll MUST be preserved
      const splitRecords = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n推门\n</USER_REQUEST>' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content: '我深吸了一口气，伸出微微发抖的右手按在了湿冷的橡木门把上。',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: {} }],
        },
        {
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          content: '> **🎲 推门检定** `1d100<=50` → **22 · ✅ 成功**\n\n厚重的木门应声而开。',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_commit_turn', args: {} }],
        },
      ];
      writeJsonl(transcriptPath, splitRecords);
      writeJsonl(fullPath, splitRecords);
      const splitCaptured = extractLatestTurnFromTranscript(transcriptPath, 'conv-cot-2');
      expect(splitCaptured?.streamedProse).toContain('我深吸了一口气');
      expect(splitCaptured?.streamedProse).toContain('厚重的木门应声而开');

      // Direct stripper also cleans already-saved polluted floors & explicit <thought> tags
      const pollutedSaved =
        '<thought>secret</thought>\n>[!note] HOLY COW!! Look at `dice.roll`!\n\nLet\'s do the 4-step pre-writing check:\n1. Pure Web Japanese LN\n\n……噗。\n\n正文开始。';
      expect(stripLeakedCotBlocks(pollutedSaved)).toBe('……噗。\n\n正文开始。');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips host-blocked/errored PLANNER_RESPONSE drafts while keeping manual-canceled partial prose for /continue', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-safety-retry-'));
    try {
      const transcriptPath = path.join(root, 'transcript.jsonl');
      const fullPath = path.join(root, 'transcript_full.jsonl');

      const retryRecords = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n开局建卡\n</USER_REQUEST>' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'ERROR',
          error: 'response was blocked by content safety filters: prohibited content',
          content: '【被外审中断的废稿】这段文字在流式输出一半时被安全过滤器拦截并抹除。',
        },
        {
          step_index: 3,
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          error: 'A response attempt was blocked by content safety filters',
          content: 'Error: A response attempt was blocked by content safety filters',
        },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '【重试后的成稿】这是模型自动更换措辞后顺利输出的完整正文。',
        },
      ];
      writeJsonl(transcriptPath, retryRecords);
      writeJsonl(fullPath, retryRecords);

      const captured = extractLatestTurnFromTranscript(transcriptPath, 'conv-safety-1');
      expect(captured?.streamedProse).toBe('【重试后的成稿】这是模型自动更换措辞后顺利输出的完整正文。');
      expect(captured?.streamedProse).not.toContain('被外审中断的废稿');

      // Manual stop (CANCELED without error) must still be captured by inspectUncommittedTurnForContinue
      const manualCancelRecords = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n推门进入\n</USER_REQUEST>' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'CANCELED',
          content: '门轴发出低沉的吱呀声，走廊里的油灯还在摇晃。',
        },
      ];
      writeJsonl(transcriptPath, manualCancelRecords);
      writeJsonl(fullPath, manualCancelRecords);

      const inspected = inspectUncommittedTurnForContinue({
        transcriptPath,
        conversationId: 'conv-cancel-1',
        lastTurnExpectCommit: true,
      });
      expect(inspected?.accumulatedProse).toBe('门轴发出低沉的吱呀声，走廊里的油灯还在摇晃。');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('strips universal trailing tool-switch anchor (✦) per segment without coupling to extension emojis', () => {
    expect(stripTrailingToolSwitchAnchor('10. 大成功 / 大失败\n\n✦')).toBe('10. 大成功 / 大失败');
    expect(stripTrailingToolSwitchAnchor('她推开木门。✦')).toBe('她推开木门。');
    expect(
      stripTrailingToolSwitchAnchor('她推开木门。✦Relevant tool call follows.'),
    ).toBe('她推开木门。');
    expect(
      stripTrailingToolSwitchAnchor(
        '她推开木门。\n\n✦ जोडिएकाहरू (Calling `rp_commit_turn` now) — wait, no text!',
      ),
    ).toBe('她推开木门。');
    expect(
      stripTrailingToolSwitchAnchor('> **🎲 推门检定** `1d100<=50` → **22 · ✅ 成功**'),
    ).toBe('> **🎲 推门检定** `1d100<=50` → **22 · ✅ 成功**');
    // Extension-specific emojis are never stripped by core telemetry
    expect(stripTrailingToolSwitchAnchor('她随手抛起一颗骰子 🎲')).toBe('她随手抛起一颗骰子 🎲');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-anchor-strip-'));
    try {
      const transcriptPath = path.join(root, 'transcript.jsonl');
      const fullPath = path.join(root, 'transcript_full.jsonl');
      const records = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n去律师协会拿卷宗\n</USER_REQUEST>' },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content: '第一段正文。\n\n**【传闻是什么？】**\n1-9. 普通\n10. 大成功 / 大失败\n✦',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: {} }],
        },
        {
          step_index: 3,
          type: 'GENERIC',
          content: '🎲 **掷骰结果（1 项）**：\n导游【传闻】 `1d10` → [9] = **9**',
        },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          content: '> **🎲 传闻** `1d10` → **9**\n\n第二段正文收尾。\n✦',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_commit_turn', args: {} }],
        },
        {
          step_index: 5,
          type: 'GENERIC',
          content: '✦ 第 #1 楼已归档 [id:turn_anchor_1]',
        },
        { step_index: 6, type: 'PLANNER_RESPONSE', content: '✦' },
      ];
      writeJsonl(transcriptPath, records);
      writeJsonl(fullPath, records);

      const cap = extractLatestTurnFromTranscript(transcriptPath, 'conv-anchor-1');
      expect(cap?.streamedProse).toBe(
        '第一段正文。\n\n**【传闻是什么？】**\n1-9. 普通\n10. 大成功 / 大失败\n\n> **🎲 传闻** `1d10` → **9**\n\n第二段正文收尾。',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows multi-step Stop continuations when mid-turn extension calls make real tool progress, and halts immediately when stalled', async () => {
    const { root, store, camp, convId, transcriptPath, fullPath } = makeTempEnv();
    try {
      // Works for ANY mounted extension (not hardcoded to dice)
      store.saveCampaign({ ...camp, activeExtensionIds: ['custom-ext'] });

      // PreInvocation anchor forbids premature ✦ and notes automatic post-commit termination
      const pre = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '先去第一东京律师协会', transcriptPath },
        root,
      );
      const preText = (pre.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      expect(preText).toContain('中途需调用扩展工具（`rp_ext_call`）');
      expect(preText).toContain('正文段末与末尾严禁写 `✦`');
      expect(preText).toContain('提交后本轮自动结束');

      // Step 1: Part 1 ends at an unrolled 1d10 table with tcs=[]
      const part1 = [
        { step_index: 35, type: 'USER_INPUT', content: '<USER_REQUEST>\n先去第一东京律师协会\n</USER_REQUEST>' },
        {
          step_index: 37,
          type: 'PLANNER_RESPONSE',
          content:
            '从帝国法务大厦走出去七分钟就到了律师协会窗口，职员压低声音说起了九条凛音的传闻。\n\n**【传闻是什么？】**\n1-8. 庭审狠辣\n9. 正主撞上\n10. 大成功 / 大失败',
        },
      ];
      writeJsonl(transcriptPath, part1);
      writeJsonl(fullPath, part1);

      const stop1 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        root,
      );
      expect(stop1.decision).toBe('continue');
      expect(stop1.reason).toContain('[系统自动补录]');
      expect(stop1.reason).toContain('mcp_agy-tavern_agy-tavern_rp_ext_call');

      // Step 2: Model rolls dice (pure tool_call without content) + writes Part 2 ending at another table (tcs=[])
      const part2 = [
        ...part1,
        { step_index: 38, type: 'SYSTEM_MESSAGE', content: stop1.reason! },
        {
          step_index: 39,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: { extension: 'dice', action: 'roll' } }],
        },
        { step_index: 40, type: 'GENERIC', content: '🎲 **掷骰结果（1 项）**：\n导游【传闻】 `1d10` → [9] = **9**' },
        {
          step_index: 41,
          type: 'PLANNER_RESPONSE',
          content:
            '> **🎲 传闻** `1d10` → **9**\n\n一道清冷平稳的女声毫无征兆地从身后的大理石廊柱旁传了过来。\n\n**【九条凛音的反应？】**\n1-9. 冷淡警告\n10. 大成功 / 大失败',
        },
      ];
      writeJsonl(transcriptPath, part2);
      writeJsonl(fullPath, part2);

      // Even though continuationActive=true, real tool progress happened -> Stop #2 MUST continue!
      const stop2 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        root,
      );
      expect(stop2.decision).toBe('continue');
      expect(stop2.reason).toContain('mcp_agy-tavern_agy-tavern_rp_ext_call');

      // Step 3: Model rolls second dice + writes final prose, forgets rp_commit_turn
      const part3 = [
        ...part2,
        { step_index: 42, type: 'SYSTEM_MESSAGE', content: stop2.reason! },
        {
          step_index: 43,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: { extension: 'dice', action: 'roll' } }],
        },
        { step_index: 44, type: 'GENERIC', content: '🎲 **掷骰结果（1 项）**：\n导游【反应】 `1d10` → [4] = **4**' },
        {
          step_index: 45,
          type: 'PLANNER_RESPONSE',
          content: '> **🎲 九条凛音的反应** `1d10` → **4**\n\n她指尖微僵半秒，随即冷淡地合上文件夹，转身步入法庭侧廊。',
        },
      ];
      writeJsonl(transcriptPath, part3);
      writeJsonl(fullPath, part3);

      const stop3 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        root,
      );
      expect(stop3.decision).toBe('continue');
      expect(stop3.reason).toContain('mcp_agy-tavern_agy-tavern_rp_commit_turn');

      // Step 4: If model ignores Stop #3 and emits plain text with NO tool call -> Stop MUST halt (zero infinite loop!)
      const stalled = [
        ...part3,
        { step_index: 46, type: 'SYSTEM_MESSAGE', content: stop3.reason! },
        { step_index: 47, type: 'PLANNER_RESPONSE', content: '走廊重新安静了下来。' },
      ];
      writeJsonl(transcriptPath, stalled);
      writeJsonl(fullPath, stalled);

      const stop4 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        root,
      );
      expect(stop4.decision).toBeUndefined();

      // Configurable stopContinuationLimit: setting 0 disables Stop auto-continuation completely
      store.saveConfig({ stopContinuationLimit: 0 });
      const freshTurn = [
        { step_index: 60, type: 'USER_INPUT', content: '<USER_REQUEST>\n下一轮测试关闭续跑\n</USER_REQUEST>' },
        {
          step_index: 61,
          type: 'PLANNER_RESPONSE',
          content: '这段正文超过八十个字符且故意不调用任何提交工具，用来验证当 stopContinuationLimit 为零时 Stop 钩子不会拉起续跑。'.repeat(2),
        },
      ];
      writeJsonl(transcriptPath, freshTurn);
      writeJsonl(fullPath, freshTurn);
      const stopDisabled = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        root,
      );
      expect(stopDisabled.decision).toBeUndefined();

      // Setting stopContinuationLimit: 1 caps even tool-progress turns at exactly 1 continuation
      store.saveConfig({ stopContinuationLimit: 1 });
      const stopCap1 = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        root,
      );
      expect(stopCap1.decision).toBe('continue');

      const afterOneTool = [
        ...freshTurn,
        { step_index: 62, type: 'SYSTEM_MESSAGE', content: stopCap1.reason! },
        { step_index: 63, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_ext_call', args: {} }] },
        { step_index: 64, type: 'GENERIC', content: '🎲 ok' },
        { step_index: 65, type: 'PLANNER_RESPONSE', content: '继续写了一段超过八十字符的正文但又停下来没有提交工具，验证上限为 1 时不再继续拉起。'.repeat(2) },
      ];
      writeJsonl(transcriptPath, afterOneTool);
      writeJsonl(fullPath, afterOneTool);
      const stopCap1Second = await runStop(
        { conversationId: convId, transcriptPath, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        root,
      );
      expect(stopCap1Second.decision).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
