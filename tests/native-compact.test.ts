import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TavernStore } from '../src/shared/storage.js';
import {
  CHECKPOINT_REHYDRATION_MARKER,
  readTranscriptTelemetry,
} from '../src/shared/telemetry.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';

describe('Native /compact pre-hook & automatic post-CHECKPOINT rehydration', () => {
  it('detects CHECKPOINT state, suppresses stale pre-compaction tokens, and handles step_index retries', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-cp-tel-'));
    try {
      const fp = path.join(tmpRoot, 'transcript.jsonl');

      // 1. Pre-compaction turn (165k tokens) + completed native CHECKPOINT at step 5
      fs.writeFileSync(
        fp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '行动1' }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 15000,
            cache_read_tokens: 148000,
            output_tokens: 2000,
            model: 'test-model',
          }),
          JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', content: '/compact' }),
          JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'pre-guide' }),
          JSON.stringify({
            step_index: 4,
            type: 'CHECKPOINT',
            status: 'CANCELED',
            output_tokens: 0,
          }),
          JSON.stringify({
            step_index: 5,
            type: 'CHECKPOINT',
            status: 'DONE',
            input_tokens: 3000,
            cache_read_tokens: 140000,
            output_tokens: 1800,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const telAfterCp = readTranscriptTelemetry(fp, 'conv-cp-1')!;
      expect(telAfterCp.checkpointCount).toBe(1);
      expect(telAfterCp.latestCheckpointStepIndex).toBe(5);
      expect(telAfterCp.needsCheckpointRehydration).toBe(true);
      // Stale 165k pre-checkpoint token count must NOT leak past checkpoint!
      expect(telAfterCp.realContextTokens).toBe(1800);

      // 2. Append rehydration SYSTEM_MESSAGE at step 7 (> 5) + fresh PLANNER_RESPONSE at step 8
      fs.appendFileSync(
        fp,
        [
          JSON.stringify({ step_index: 6, type: 'USER_INPUT', status: 'DONE', content: '继续行动' }),
          JSON.stringify({
            step_index: 7,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `${CHECKPOINT_REHYDRATION_MARKER}\n静态设定已重注`,
          }),
          JSON.stringify({
            step_index: 8,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 9000,
            cache_read_tokens: 3000,
            output_tokens: 500,
            model: 'test-model',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const telRehydrated = readTranscriptTelemetry(fp, 'conv-cp-1')!;
      expect(telRehydrated.checkpointCount).toBe(1);
      expect(telRehydrated.needsCheckpointRehydration).toBe(false);
      expect(telRehydrated.realContextTokens).toBe(12500);

      // 3. Simulate Antigravity in-place rollback/retry of step 6 (rewinds step 6..8 including rehydration!)
      fs.appendFileSync(
        fp,
        [
          JSON.stringify({ step_index: 6, type: 'USER_INPUT', status: 'DONE', content: '重试后的行动' }),
        ].join('\n') + '\n',
        'utf8',
      );

      const telAfterRetry = readTranscriptTelemetry(fp, 'conv-cp-1')!;
      expect(telAfterRetry.checkpointCount).toBe(1);
      expect(telAfterRetry.needsCheckpointRehydration).toBe(true);

      // 4. Rehydrate at step 7 again, then a 2nd CHECKPOINT at step 12 triggers rehydration anew
      fs.appendFileSync(
        fp,
        [
          JSON.stringify({
            step_index: 7,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `${CHECKPOINT_REHYDRATION_MARKER}\n再次重注`,
          }),
          JSON.stringify({ step_index: 12, type: 'CHECKPOINT', status: 'DONE', output_tokens: 2100 }),
        ].join('\n') + '\n',
        'utf8',
      );

      const telSecondCp = readTranscriptTelemetry(fp, 'conv-cp-1')!;
      expect(telSecondCp.checkpointCount).toBe(2);
      expect(telSecondCp.latestCheckpointStepIndex).toBe(12);
      expect(telSecondCp.needsCheckpointRehydration).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('injects RP compaction directives before /compact and auto-rehydrates full static pack + tail + dynamic lore once after CHECKPOINT', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-cp-e2e-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_cp',
        name: '林雾',
        description: '白发冷面图书管理员，左手佩戴银环。',
        personality: '克制而细腻',
        scenario: '雨夜旧书馆',
        firstMessage: '雨点敲在彩绘窗上。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: 'c1',
            comment: '常驻书馆铁律',
            content: '旧书馆午夜后禁止点火。',
            keys: [],
            secondaryKeys: [],
            constant: true,
            enabled: true,
            selective: false,
            order: 10,
            position: 'before_char',
            depth: 0,
            useRegex: false,
          },
          {
            uid: 'd1',
            comment: '银环秘密',
            content: '银环内侧刻着密室坐标。',
            keys: ['银环'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 20,
            position: 'after_char',
            depth: 0,
            useRegex: false,
          },
        ],
        importedAt: new Date().toISOString(),
      });
      const preset = store.savePreset({
        id: 'preset_cp',
        name: '测试叙事预设',
        importedAt: new Date().toISOString(),
        personaRolePrompt: '你是细腻的中文叙事导演。',
        modules: [
          {
            id: 'm_style',
            name: '文风铁律',
            category: 'style',
            content: '坚持电影感长镜头描写。',
            enabled: true,
            placement: 'system',
          },
        ],
        outputContractTheater: '',
        outputContractChat: '',
        compactionTemplate: '【专属压缩清单】保留银环状态、人物信息差与全部未决悬念。',
      });
      const camp = store.saveCampaign({
        id: 'camp_cp',
        name: '雨夜旧书馆',
        cardId: card.id,
        presetId: preset.id,
        activeWorldbookIds: [],
        greetingIndex: 0,
        userName: '旅人',
        userPersona: '背着皮箱的旧书修复师',
        mode: 'theater',
        arcNumber: 1,
        keepTailTurns: 2,
        warnTokenK: 100,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        compactionCount: 0,
      });
      store.saveConfig({ activeCampaignId: camp.id, activePresetId: preset.id });

      const convId = 'conv-native-cp';
      const transcriptDir = path.join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(transcriptDir, { recursive: true });
      const transcriptFp = path.join(transcriptDir, 'transcript.jsonl');

      // 1. /rp-start binds the conversation and injects static bundle
      const ss = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start', transcriptPath: transcriptFp },
        tmpRoot,
      );
      expect(ss.terminationBehavior).toBe('terminate');
      expect(ss.injectSteps?.length).toBeGreaterThan(0);
      const branch = store.getActiveBranch(camp.id)!;
      store.saveCampaignVars(camp.id, { trust: 82, keyFound: true }, branch.id);

      // Seed 3 committed turns (1 starred, 1 OOC, 1 latest theater) so we verify tail slicing + anchors
      const t1 = store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '检查银环',
        game: '第一楼正文：银环在烛光下泛出冷色。',
        options: ['追问'],
        comment: '',
        starred: true,
        starNote: '首次发现银环刻字',
        conversationId: convId,
        branchId: branch.id,
      });
      const t2 = store.appendTurn(camp.id, {
        mode: 'chat',
        userMessage: '/ooc 接下来保持悬疑慢热节奏',
        game: '收到，保持悬疑慢热。',
        options: [],
        comment: '',
        conversationId: convId,
        branchId: branch.id,
      });
      const t3 = store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '推开暗门',
        game: '第三楼正文：暗门后是一排密封玻璃罐。',
        options: ['查看玻璃罐'],
        comment: '',
        status: { location: '书馆暗室', outfit: '深灰风衣', summary: '发现暗室玻璃罐' },
        conversationId: convId,
        branchId: branch.id,
      });

      // Write transcript reflecting SessionStart + Turn 1 triggering dynamic lore "银环"
      fs.writeFileSync(
        transcriptFp,
        [
          JSON.stringify({
            step_index: 0,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]`,
          }),
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: '检查银环' }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            status: 'DONE',
            content: `✦ 第 #1 楼已归档（第 1 段） [id:${t1.id}]`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'GENERIC',
            status: 'DONE',
            content: `✦ 第 #2 楼已归档（第 1 段） [id:${t2.id}]`,
          }),
          JSON.stringify({
            step_index: 4,
            type: 'GENERIC',
            status: 'DONE',
            content: `✦ 第 #3 楼已归档（第 1 段） [id:${t3.id}]`,
          }),
          JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 15000,
            cache_read_tokens: 100000,
            output_tokens: 1200,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      // Trigger dynamic lore "银环" BEFORE compaction so it gets recorded in injectedLoreUids
      const beforeCpTurn = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '再次端详银环',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const beforeText = (beforeCpTurn.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(beforeText).toContain('银环内侧刻着密室坐标');

      // 2. Bare `/compact` (Mode 1) -> PreInvocation feeds RP 6-dim guide + starred anchors, NO theater anchor, NO terminate
      const mode1Res = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '/compact ',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      expect(mode1Res.terminationBehavior).toBe('');
      const mode1Text = (mode1Res.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(mode1Text).toContain('[AgyTavern · 原生 /compact RP 压缩专项指令');
      expect(mode1Text).toContain('【专属压缩清单】保留银环状态');
      expect(mode1Text).toContain('首次发现银环刻字');
      expect(mode1Text).toContain('书馆暗室');
      expect(mode1Text).not.toContain('本段已留档的 OOC 讨论楼层');
      expect(mode1Text).not.toContain('模式 2 专项衔接说明');
      expect(mode1Text).not.toContain('[本轮锚点 · 正文流式模式（必守）]');

      // 3. Mode 2 `/compact <extra>` includes Mode 2 guard AND Stop hook never forces rp_commit_turn on Mode 2!
      const mode2Res = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '/compact 保留玻璃罐线索，忽略试错',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      expect(mode2Res.terminationBehavior).toBe('');
      const mode2Text = (mode2Res.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(mode2Text).toContain('模式 2 专项衔接说明');

      const fullFp = path.join(transcriptDir, 'transcript_full.jsonl');
      fs.writeFileSync(
        fullFp,
        [
          JSON.stringify({
            step_index: 6,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n/compact 保留玻璃罐线索，忽略试错\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 8,
            type: 'PLANNER_RESPONSE',
            content: '已按要求完成压缩并保留了所有指定的关键线索与设定边界，请直接输入下一步行动以继续推进当前暗室场景。'.repeat(2),
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const stopOnMode2 = await runStop(
        {
          conversationId: convId,
          transcriptPath: transcriptFp,
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
        },
        tmpRoot,
      );
      expect(stopOnMode2.decision).toBeUndefined();

      // 4. Native CHECKPOINT completes in transcript.jsonl at step 9
      fs.appendFileSync(
        transcriptFp,
        [
          JSON.stringify({ step_index: 6, type: 'USER_INPUT', status: 'DONE', content: '/compact' }),
          JSON.stringify({
            step_index: 9,
            type: 'CHECKPOINT',
            status: 'DONE',
            input_tokens: 4000,
            cache_read_tokens: 90000,
            output_tokens: 1600,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      // 5. Next normal turn triggers ONE-SHOT automatic post-CHECKPOINT rehydration!
      const postCpTurn = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '靠近那枚银环并打开玻璃罐',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const allMsgs = (postCpTurn.injectSteps || []).map((s) => s.systemMessage.systemMessage);
      const allJoined = allMsgs.join('\n\n');
      const notices = (postCpTurn.injectSteps || [])
        .map((s) => String(s.systemMessage.metadata?.user_markdown || ''))
        .filter(Boolean);

      // Chunk 0 MUST start with CHECKPOINT_REHYDRATION_MARKER at offset 0 (never truncated)
      expect(allMsgs[0].startsWith(CHECKPOINT_REHYDRATION_MARKER)).toBe(true);
      // Full static pack restored: Character Card + Preset + Constant Worldbook + Live Vars
      expect(allJoined).toContain('白发冷面图书管理员');
      expect(allJoined).toContain('坚持电影感长镜头描写');
      expect(allJoined).toContain('旧书馆午夜后禁止点火');
      expect(allJoined).toContain('"trust": 82');
      // Last keepTailTurns (2) verbatim turns (#2 and #3) restored, while #1 is NOT duplicated in tail
      expect(allJoined).toContain('第三楼正文：暗门后是一排密封玻璃罐');
      expect(allJoined).toContain('收到，保持悬疑慢热');
      expect(allJoined).not.toContain('第一楼正文：银环在烛光下泛出冷色');
      // Opening #0 greeting is omitted when verbatim tail exists
      expect(allJoined).not.toContain('#0 开场白');
      // Dynamic lore dedup was reset so "银环" triggers cleanly again post-checkpoint!
      expect(allJoined).toContain('银环内侧刻着密室坐标');
      // Theater streaming anchor is still present at the tail
      expect(allJoined).toContain('[本轮锚点 · 正文流式模式（必守）]');
      // No false pre-compaction context warning immediately after compaction!
      expect(allJoined).not.toContain('[上下文提示]');
      // User-visible notice emitted
      expect(notices.some((n) => n.includes('检测到原生上下文压缩'))).toBe(true);

      // 6. Simulate host recording that rehydration SYSTEM_MESSAGE at step 11 -> next turn must NOT rehydrate again!
      fs.appendFileSync(
        transcriptFp,
        [
          JSON.stringify({ step_index: 10, type: 'USER_INPUT', status: 'DONE', content: '靠近银环' }),
          JSON.stringify({
            step_index: 11,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: allMsgs[0].slice(0, 200),
          }),
          JSON.stringify({
            step_index: 12,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 6000,
            cache_read_tokens: 8000,
            output_tokens: 900,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const secondPostCpTurn = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '继续走向深处',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const secondJoined = (secondPostCpTurn.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(secondJoined).not.toContain(CHECKPOINT_REHYDRATION_MARKER);
      expect(secondJoined).not.toContain('白发冷面图书管理员');
      expect(secondJoined).toContain('[本轮锚点 · 正文流式模式（必守）]');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
