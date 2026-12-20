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
  stripTrailingCommitTransitionNote,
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
});
