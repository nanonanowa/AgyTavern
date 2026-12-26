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
      store.saveConfig({ hideHookNotices: false });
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

  it('prevents post-compact pre-history lore avalanche, chunks oversized tail steps, excludes live post-checkpoint floors, and falls back progressively on repeated host drops', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-cp-guard-'));
    try {
      const store = new TavernStore(tmpRoot);
      // Create 12 heavy dynamic worldbook entries (~4KB each) whose keywords appear in pre-compact turns
      const wbEntries = Array.from({ length: 12 }, (_, idx) => ({
        uid: `dyn_${idx}`,
        comment: `大型动态设定条目_${idx}`,
        content: `条目${idx}详细设定：` + '这是一段非常详细的背景资料。'.repeat(130),
        keys: [`秘词${idx}`],
        secondaryKeys: [],
        constant: false,
        enabled: true,
        selective: false,
        order: 10 + idx,
        position: 'before_char' as const,
        depth: 4,
        useRegex: false,
      }));
      // Plus a large constant entry so Attempt 3 static compaction is exercised too
      wbEntries.push({
        uid: 'const_big',
        comment: '大型常驻世界书索引',
        content: '常驻世界索引：' + '包含大量星域与势力目录词条。'.repeat(700),
        keys: [],
        secondaryKeys: [],
        constant: true,
        enabled: true,
        selective: false,
        order: 1,
        position: 'before_char' as const,
        depth: 0,
        useRegex: false,
      });
      const wb = store.saveWorldbook({
        id: 'wb_heavy',
        name: '大型世界书',
        entries: wbEntries,
        importedAt: new Date().toISOString(),
      });
      const card = store.saveCard({
        id: 'card_heavy',
        name: '白川凛',
        description: '理工特待生。' + '角色背景设定详情。'.repeat(400),
        personality: '冷静理性',
        scenario: '见泷原',
        firstMessage: '开场白。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '保持严谨叙事。',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.saveCampaign({
        id: 'camp_heavy',
        name: '重型世界书测试',
        cardId: card.id,
        presetId: '',
        activeWorldbookIds: [wb.id],
        greetingIndex: 0,
        userName: '玩家',
        userPersona: '',
        mode: 'theater',
        arcNumber: 1,
        keepTailTurns: 10,
        warnTokenK: 256,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        compactionCount: 0,
      });
      store.saveConfig({ activeCampaignId: camp.id });

      const convId = 'conv-heavy-cp';
      const transcriptDir = path.join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(transcriptDir, { recursive: true });
      const transcriptFp = path.join(transcriptDir, 'transcript.jsonl');

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start', transcriptPath: transcriptFp },
        tmpRoot,
      );
      const branch = store.getActiveBranch(camp.id)!;

      // Seed 10 pre-compact heavy floors mentioning all 12 keywords, plus 1 post-checkpoint floor (#11)
      const committedLines: string[] = [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]`,
        }),
      ];
      for (let i = 1; i <= 10; i += 1) {
        const kwList = wbEntries.slice(0, 12).map((e) => e.keys[0]).join('、');
        const t = store.appendTurn(camp.id, {
          mode: 'theater',
          userMessage: `行动 ${i}`,
          game: `第${i}楼正文（含关键词：${kwList}）：` + '精细叙事段落内容展开。'.repeat(260),
          options: ['继续'],
          comment: '',
          conversationId: convId,
          branchId: branch.id,
        });
        committedLines.push(
          JSON.stringify({
            step_index: i * 2,
            type: 'GENERIC',
            status: 'DONE',
            content: `✦ 第 #${t.floor} 楼已归档（第 1 段） [id:${t.id}]`,
          }),
        );
      }
      committedLines.push(
        JSON.stringify({
          step_index: 30,
          type: 'CHECKPOINT',
          status: 'DONE',
          output_tokens: 3000,
        }),
      );
      // Floor #11 was committed AFTER step 30 CHECKPOINT (already verbatim in live chat)
      const t11 = store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '压缩后的行动',
        game: '第11楼已经存在于当前活跃对话窗口中，不应被重注重复塞入。',
        options: ['下一步'],
        comment: '',
        conversationId: convId,
        branchId: branch.id,
      });
      committedLines.push(
        JSON.stringify({
          step_index: 35,
          type: 'GENERIC',
          status: 'DONE',
          content: `✦ 第 #${t11.floor} 楼已归档（第 1 段） [id:${t11.id}]`,
        }),
      );
      fs.writeFileSync(transcriptFp, committedLines.join('\n') + '\n', 'utf8');

      // Attempt 1: user input ONLY mentions 秘词0 (not 秘词1..11 from pre-compact prose!)
      const att1 = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '调查秘词0的线索',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const att1Steps = att1.injectSteps || [];
      const att1Joined = att1Steps.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(att1Joined).toContain(CHECKPOINT_REHYDRATION_MARKER);
      // Only 秘词0 triggered from lastUserInput; 秘词1..11 from pre-compact prose did NOT avalanche!
      expect(att1Joined).toContain('条目0详细设定');
      expect(att1Joined).not.toContain('条目1详细设定');
      expect(att1Joined).not.toContain('条目11详细设定');
      // Floor #11 (post-checkpoint) was excluded so it is not duplicated, while Floor #10 is restored
      expect(att1Joined).toContain('第10楼正文');
      expect(att1Joined).not.toContain('第11楼已经存在于当前活跃对话窗口中');
      // Every single systemMessage step is strictly chunked below 20KB!
      for (const st of att1Steps) {
        expect(Buffer.byteLength(st.systemMessage.systemMessage, 'utf8')).toBeLessThan(20_000);
      }

      // Attempt 2: simulate host silently dropping Attempt 1 (marker never reached transcript)
      const att2 = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '再次尝试推进',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const att2Bytes = Buffer.byteLength(JSON.stringify(att2), 'utf8');
      expect(att2Bytes).toBeLessThan(96_000);
      expect(
        (att2.injectSteps || [])[0]?.systemMessage.systemMessage.startsWith(
          CHECKPOINT_REHYDRATION_MARKER,
        ),
      ).toBe(true);

      // Attempt 3: simulate host ALSO dropping Attempt 2 -> emergency compact fallback strictly < 56KB!
      const att3 = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '第三次推进，提到秘词2',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const att3Bytes = Buffer.byteLength(JSON.stringify(att3), 'utf8');
      expect(att3Bytes).toBeLessThan(56_000);
      const att3Joined = (att3.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(att3Joined).toContain(CHECKPOINT_REHYDRATION_MARKER);
      expect(att3Joined).toContain('白川凛');
      expect(att3Joined).toContain('[本轮锚点 · 正文流式模式（必守）]');

      // Also verify large dynamic lore on a NORMAL (non-rehydration) turn gets chunked <= 20KB per step!
      fs.appendFileSync(
        transcriptFp,
        JSON.stringify({
          step_index: 40,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `${CHECKPOINT_REHYDRATION_MARKER}\nok`,
        }) + '\n',
        'utf8',
      );
      const normalBurst = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: wbEntries.slice(0, 12).map((e) => e.keys[0]).join(' '),
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const normalSteps = normalBurst.injectSteps || [];
      expect(normalSteps.length).toBeGreaterThan(2);
      for (const st of normalSteps) {
        expect(Buffer.byteLength(st.systemMessage.systemMessage, 'utf8')).toBeLessThan(20_000);
      }
      // Retry counter cleared once rehydration marker landed!
      const savedConv = store.getConversationHookState(convId);
      expect(savedConv?.rehydrationAttemptCount).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('respects hideHookNotices toggle: defaults to true (silent), turning off restores debug Hook rows & 🗜️ notice', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-hide-hook-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_quiet',
        name: '白川凛',
        description: '测试角色',
        personality: '',
        scenario: '',
        firstMessage: '开场白',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
      });
      const camp = store.createCampaign({ name: '静音测试', cardId: card.id });
      const convId = 'conv-hide-hook-1';
      const transcriptFp = path.join(tmpRoot, 'transcript.jsonl');
      fs.writeFileSync(
        transcriptFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '开场' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '第一段' }),
          JSON.stringify({ step_index: 2, type: 'CHECKPOINT', content: '# Resuming from a compaction' }),
        ].join('\n') + '\n',
        'utf8',
      );
      const branch = store.getActiveBranch(camp.id)!;
      store.saveBranch(camp.id, { ...branch, conversationId: convId, transcriptPath: transcriptFp });
      store.saveConversationHookState(convId, {
        campaignId: camp.id,
        arcNumber: 1,
        injectedLoreUids: {},
        turnCounter: 1,
        lastInjectedAt: new Date().toISOString(),
        transcriptPath: transcriptFp,
        sessionInjected: true,
      });

      // Default (hideHookNotices: true): /compact & rehydration steps get `<!-- -->` and 🗜️ notice is omitted
      expect(store.getConfig().hideHookNotices).toBe(true);
      const compactHidden = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/compact', transcriptPath: transcriptFp },
        tmpRoot,
      );
      expect((compactHidden.injectSteps || []).length).toBeGreaterThan(0);
      for (const st of compactHidden.injectSteps || []) {
        expect(st.systemMessage.systemMessage.length).toBeGreaterThan(0);
        expect(st.systemMessage.metadata?.user_markdown).toBe('<!-- -->');
      }

      const rehydHidden = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '继续推进', transcriptPath: transcriptFp },
        tmpRoot,
      );
      const rehydHiddenSteps = rehydHidden.injectSteps || [];
      expect(rehydHiddenSteps.length).toBeGreaterThan(0);
      for (const st of rehydHiddenSteps) {
        expect(st.systemMessage.systemMessage.length).toBeGreaterThan(0);
        expect(st.systemMessage.metadata?.user_markdown).toBe('<!-- -->');
      }
      expect(
        rehydHiddenSteps.some((s) =>
          String(s.systemMessage.metadata?.user_markdown || '').includes('检测到原生上下文压缩'),
        ),
      ).toBe(false);

      // Disable hideHookNotices: false -> /compact has no silent user_markdown, and post-compact shows 🗜️ notice
      store.saveConfig({ hideHookNotices: false });

      const compactDebug = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/compact', transcriptPath: transcriptFp },
        tmpRoot,
      );
      expect((compactDebug.injectSteps || []).every((s) => !s.systemMessage.metadata?.user_markdown)).toBe(true);

      const rehydDebug = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '再次推进', transcriptPath: transcriptFp },
        tmpRoot,
      );
      const rehydDebugMds = (rehydDebug.injectSteps || [])
        .map((s) => String(s.systemMessage.metadata?.user_markdown || ''))
        .filter(Boolean);
      expect(rehydDebugMds.some((m) => m.includes('检测到原生上下文压缩'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
