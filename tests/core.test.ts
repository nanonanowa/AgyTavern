import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { cleanStPresetText, parseStPresetFile } from '../src/shared/st-importer.js';
import {
  buildPreInvocationTail,
  buildSessionStartBundle,
  collectAllLoreEntries,
  SIX_DIM_ARCHIVE_TEMPLATE,
} from '../src/shared/prompt-engine.js';
import {
  discoverAllCampaignSessions,
  discoverCampaignTimelines,
  extractLatestTurnFromTranscript,
  formatSessionsJumpMarkdown,
  parseCommittedRefFromText,
  projectArcTurnsForTimeline,
  readTranscriptTelemetry,
} from '../src/shared/telemetry.js';
import {
  applyPostExtractTagRules,
  applyPostRegexRules,
  evaluateDeclarativePreRules,
  runPostCommitProcessor,
} from '../src/shared/processor.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';

describe('AgyTavern Core & Hooks', () => {
  it('cleans ST comments, catgodml macros, and legacy adversarial markers', () => {
    const raw = `{{// 注释内容}}\n{{trim}}<|sep|><|merge|><<<|catgodml|menu:测试>>>\n[Reset Role]\n保持活人感与真实情绪`;
    const cleaned = cleanStPresetText(raw);
    expect(cleaned).toBe('保持活人感与真实情绪');
  });

  it('parses a SillyTavern OpenAI preset JSON into toggleable system modules', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-preset-'));
    try {
      const fp = path.join(tmpRoot, 'sample-preset.json');
      fs.writeFileSync(
        fp,
        JSON.stringify({
          prompts: [
            {
              identifier: 'style_vivid',
              name: '活人感与真实情绪',
              role: 'system',
              content:
                '{{// comment}}<<<|catgodml|menu:角色控制:活人感>>>保持人物真实呼吸感与自然对话节奏。',
            },
            {
              identifier: 'think_steps',
              name: '🧠大思考步骤（可改）',
              role: 'system',
              content:
                '<<<|catgodml|registerThinkingStep:30:推演角色微表情>>>\n<<<|catgodml|registerThinkingStep:10:复盘前情伏笔>>>',
            },
            {
              identifier: 'disabled_mod',
              name: '未启用可选模块',
              role: 'system',
              content: '<<<|catgodml|radio:额外风格:备用>>>可选风格正文。',
            },
          ],
          prompt_order: [
            {
              character_id: 100001,
              order: [
                { identifier: 'style_vivid', enabled: true },
                { identifier: 'think_steps', enabled: true },
                { identifier: 'disabled_mod', enabled: false },
              ],
            },
          ],
        }),
        'utf8',
      );
      const preset = parseStPresetFile(fp);
      expect(preset.modules.length).toBe(3);
      expect(preset.modules.every((m) => m.placement === 'system')).toBe(true);
      expect(preset.modules.find((m) => m.name.includes('活人感'))?.category).toBe('角色控制');
      const thinkMod = preset.modules.find((m) => m.name.includes('大思考步骤'));
      expect(thinkMod?.enabled).toBe(true);
      expect(thinkMod?.content).toContain('#10');
      expect(thinkMod?.content.indexOf('#10')).toBeLessThan(thinkMod!.content.indexOf('#30'));
      expect(preset.modules.find((m) => m.name === '未启用可选模块')?.enabled).toBe(false);
      expect(preset.modules.find((m) => m.name === '未启用可选模块')?.radioGroup).toBe('额外风格');
      expect(preset.modules.every((m) => !m.content.includes('<<<|catgodml|'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps SessionStart static and gates PreInvocation strictly on invocationNum === 0', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-test-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'test_char',
        name: '林晚',
        description: '冷静克制的图书管理员。',
        personality: '外冷内热',
        scenario: '雨夜旧书馆',
        firstMessage: '雨滴敲打着窗棂。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: '1',
            comment: '常驻书馆设定',
            content: '旧书馆地下室藏着禁忌手稿。',
            keys: [],
            secondaryKeys: [],
            constant: true,
            enabled: true,
            selective: false,
            order: 10,
            position: 'before_char',
            depth: 4,
            useRegex: false,
          },
          {
            uid: '2',
            comment: '银怀表',
            content: '银怀表指针会逆向走动。',
            keys: ['怀表'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 20,
            position: 'in_chat',
            depth: 1,
            useRegex: false,
          },
        ],
        importedAt: new Date().toISOString(),
      });

      const camp = store.createCampaign({ name: '雨夜书馆', cardId: card.id, userName: '陈墨' });

      // 1. SessionStart stays silent (Option B), while /rp-start binds and injects static card + constant lore
      const silentStart = await runSessionStart({ conversationId: 'conv-1' }, tmpRoot);
      expect(silentStart.injectSteps).toBeUndefined();
      const startOut = await runPreInvocation(
        { conversationId: 'conv-1', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      expect(startOut.terminationBehavior).toBe('terminate');
      expect(startOut.injectSteps?.length).toBeGreaterThan(0);
      const startJoined = startOut.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(startJoined).toContain('旧书馆地下室藏着禁忌手稿');
      expect(startJoined).not.toContain('银怀表指针会逆向走动');

      // 2. PreInvocation invocationNum=0 triggers dynamic lore ONCE
      const pre0 = await runPreInvocation(
        { conversationId: 'conv-1', invocationNum: 0, lastUserInput: '我掏出了那块银怀表。' },
        tmpRoot,
      );
      expect(pre0.injectSteps?.[0].systemMessage.systemMessage).toContain('银怀表指针会逆向走动');

      // 3. Follow-up invocationNum=1 MUST return empty object (debounced)
      const pre1 = await runPreInvocation(
        { conversationId: 'conv-1', invocationNum: 1, lastUserInput: '我掏出了那块银怀表。' },
        tmpRoot,
      );
      expect(pre1.injectSteps).toBeUndefined();

      // 4. Subsequent turn does not re-inject already-injected lore entry
      const preNext = await runPreInvocation(
        { conversationId: 'conv-1', invocationNum: 0, lastUserInput: '再次看了一眼怀表。' },
        tmpRoot,
      );
      expect(preNext.injectSteps?.[0].systemMessage.systemMessage).not.toContain('银怀表指针会逆向走动');

      // 5. Commit turns & advance Arc with 6-dim archive + handoff tail
      store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '推开门',
        game: '门轴发出低沉的吱呀声。',
        options: ['😏 凑近看看', '🥺 轻声打招呼', '😂 开个玩笑'],
        comment: '氛围不错喵',
      });
      expect(camp.keepTailTurns).toBe(5);
      expect(camp.warnTokenK).toBe(300);
      store.saveArchiveDraft(camp.id, SIX_DIM_ARCHIVE_TEMPLATE);
      const committed = store.commitArchiveAndAdvanceArc(camp.id, SIX_DIM_ARCHIVE_TEMPLATE, {
        advanceArc: true,
        keepTailTurns: 5,
      });
      expect(committed.meta.arcNumber).toBe(2);
      expect(committed.tailCount).toBe(1);

      // 6. Next Arc SessionStart automatically carries archive + tail turns
      const nextStart = buildSessionStartBundle({
        campaign: committed.meta,
        card,
        preset: null,
        worldbooks: [],
        archiveMarkdown: store.getArchive(camp.id),
        handoffTail: store.getHandoffTail(camp.id),
      });
      const nextText = nextStart.chunks.join('\n');
      expect(nextText).toContain('活态导演压缩档案');
      expect(nextText).toContain('门轴发出低沉的吱呀声');

      // 7. Tail builder sanity check (always recommends /compact, never legacy /rp-compact)
      const tail = buildPreInvocationTail({
        campaign: committed.meta,
        card,
        preset: null,
        worldbooks: [],
        lastUserInput: '继续探索',
        recentTurns: [],
        alreadyInjectedKeys: new Set(),
        estimatedArcTokens: 320000,
      });
      expect(tail.text).toContain('/compact');
      expect(tail.text).not.toContain('/rp-compact');

      // 8. Deduplicates identical entries shared between card embedded lorebook and external worldbook
      const deduped = collectAllLoreEntries(
        {
          ...card,
          embeddedLorebook: [
            {
              uid: '1',
              comment: '共享设定',
              content: '同一段世界观正文',
              keys: ['暗号'],
              secondaryKeys: [],
              constant: true,
              enabled: true,
              selective: false,
              order: 100,
              position: 'after_char',
              depth: 4,
              useRegex: false,
            },
          ],
        },
        [
          {
            id: 'wb_dup',
            name: '外挂同名世界书',
            importedAt: new Date().toISOString(),
            entries: [
              {
                uid: '1',
                comment: '共享设定',
                content: '同一段世界观正文\r\n',
                keys: ['暗号'],
                secondaryKeys: [],
                constant: true,
                enabled: true,
                selective: false,
                order: 100,
                position: 'after_char',
                depth: 4,
                useRegex: false,
              },
            ],
          },
        ],
      );
      expect(deduped.length).toBe(1);

      // 9. Reads exact real tokens & prefix-cache hit rate from Antigravity transcript.jsonl (incl. OOC turns)
      const transcriptFp = path.join(tmpRoot, 'transcript.jsonl');
      fs.writeFileSync(
        transcriptFp,
        [
          JSON.stringify({ type: 'USER_INPUT', content: 'OOC discuss 1' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-low', input_tokens: 11000, cache_read_tokens: 0, output_tokens: 1000 }),
          JSON.stringify({ type: 'USER_INPUT', content: 'Theater turn 1' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-low', input_tokens: 2000, cache_read_tokens: 12000, output_tokens: 1500 }),
        ].join('\n'),
        'utf8',
      );
      const tel = readTranscriptTelemetry(transcriptFp);
      expect(tel).not.toBeNull();
      expect(tel!.totalUserTurns).toBe(2);
      expect(tel!.realContextTokens).toBe(15500);
      expect(tel!.cacheHitRatePct).toBe(86);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('runs declarative pre/post rules and companion .processor.mjs with persistent campaign vars', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-proc-'));
    try {
      const store = new TavernStore(tmpRoot);
      const procDir = store.presetDir('demo_preset');
      fs.mkdirSync(procDir, { recursive: true });
      const procPath = path.join(procDir, 'demo_preset.processor.mjs');
      fs.writeFileSync(
        procPath,
        `export default {
          beforeSessionStart({ vars }) {
            return {
              extraSections: ['## 动态预处理段\\n初始好感=' + (vars.affection ?? 10)],
              varsPatch: { affection: vars.affection ?? 10 },
            };
          },
          beforeTurn({ vars, turnCount }) {
            return { extraTail: '当前好感度变量=' + vars.affection + ' (turn ' + turnCount + ')' };
          },
          afterCommitTurn(turn, { vars }) {
            const nextAff = Number(vars.affection || 0) + 5;
            return {
              tags: { ...turn.tags, 好感: String(nextAff) },
              varsPatch: { affection: nextAff },
            };
          },
        };\n`,
        'utf8',
      );

      const preset = store.savePreset({
        id: 'demo_preset',
        name: '通用测试预设',
        importedAt: new Date().toISOString(),
        personaRolePrompt: '通用叙事导演',
        modules: [],
        outputContractTheater: '仅填 game 与可选 panels',
        outputContractChat: 'OOC',
        compactionTemplate: '【自定义档案模板】\n- 关键状态',
        preRules: [
          {
            id: 'r1',
            name: '关键词触发预处理',
            enabled: true,
            trigger: 'keyword',
            keywords: ['好感'],
            mode: 'theater',
            content: '请在内部思考中核对好感阶段。',
          },
        ],
        postRegex: [
          { name: 'strip_think', pattern: '<think>[\\s\\S]*?</think>', flags: 'gi', replacement: '', target: 'game' },
        ],
        postExtractTags: [
          { tag: 'details', title: '折叠详情', collapsible: true, defaultCollapsed: true, stripFromGame: true },
          { tag: 'summary', title: '场记卡', collapsible: true, defaultCollapsed: true, stripFromGame: true },
        ],
        processorFile: 'demo_preset.processor.mjs',
      });

      const card = store.saveCard({
        id: 'demo_card',
        name: '测试角色',
        description: '测试描述',
        personality: '',
        scenario: '',
        firstMessage: '开场白',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({ name: '解耦测试局', cardId: card.id, presetId: preset.id });

      // 1. /rp-start executes beforeSessionStart + custom compactionTemplate + varsPatch
      const startRes = await runPreInvocation(
        { conversationId: 'conv-proc', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const startText = startRes.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(startText).toContain('初始好感=10');
      expect(startText).toContain('【自定义档案模板】');
      expect(store.getCampaignVars(camp.id)).toEqual({ affection: 10 });

      // 2. PreInvocation evaluates declarative preRules + beforeTurn
      const preRes = await runPreInvocation(
        { conversationId: 'conv-proc', invocationNum: 0, lastUserInput: '我试探她的好感' },
        tmpRoot,
      );
      const preText = preRes.injectSteps![0].systemMessage.systemMessage;
      expect(preText).toContain('请在内部思考中核对好感阶段');
      expect(preText).toContain('当前好感度变量=10');

      // 3. PostCommit runs postRegex + postExtractTags + afterCommitTurn + persists varsPatch
      const postRes = await runPostCommitProcessor({
        store,
        campaign: camp,
        card,
        preset,
        draft: {
          mode: 'theater',
          userMessage: '打招呼',
          game: '<think>泄露思考</think>她抬眼看你。<details><summary>内心-角色</summary>其实有点紧张。</details><summary>本轮场记：初次对视</summary>',
          options: [],
          comment: '',
          tags: { 地点: '书房' },
          panels: [],
        },
      });
      expect(postRes.draft.game).toBe('她抬眼看你。');
      expect(postRes.draft.panels.length).toBe(2);
      expect(postRes.draft.panels[0].title).toBe('内心-角色');
      expect(postRes.draft.panels[1].title).toBe('场记卡');
      expect(postRes.draft.tags).toEqual({ 地点: '书房', 好感: '15' });
      expect(store.getCampaignVars(camp.id)).toEqual({ affection: 15 });

      // 4. Declarative helper sanity checks
      const preEval = evaluateDeclarativePreRules(preset.preRules, {
        mode: 'theater',
        turnCount: 1,
        lastUserInput: '好感测试',
      });
      expect(preEval.length).toBe(1);
      const regexDraft = applyPostRegexRules(
        { mode: 'theater', userMessage: '', game: '<think>x</think>OK', options: [], comment: '', tags: {}, panels: [] },
        preset.postRegex,
      );
      expect(regexDraft.game).toBe('OK');
      const tagDraft = applyPostExtractTagRules(
        { mode: 'theater', userMessage: '', game: '正文<summary>小结</summary>', options: [], comment: '', tags: {}, panels: [] },
        preset.postExtractTags,
      );
      expect(tagDraft.game).toBe('正文');
      expect(tagDraft.panels[0].content).toBe('小结');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('auto-aligns Fork/Revert timelines via transcript.jsonl, rolls back varsSnapshot, and prunes reverted lore dedup', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-fork-'));
    const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-brain-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'fork_card',
        name: '测试主角',
        description: '主角设定',
        personality: '',
        scenario: '',
        firstMessage: '开场白',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: 'lore_t1',
            comment: '一楼触发词条',
            content: '第一楼的秘密线索。',
            keys: ['铜钥匙'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 10,
            position: 'in_chat',
            depth: 1,
            useRegex: false,
          },
          {
            uid: 'lore_t2',
            comment: '二楼触发词条',
            content: '第二楼的秘密机关。',
            keys: ['红宝石'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 20,
            position: 'in_chat',
            depth: 1,
            useRegex: false,
          },
        ],
        importedAt: new Date().toISOString(),
      });

      const camp = store.createCampaign({ name: '分支测试局', cardId: card.id });

      // 1. parseCommittedRefFromText supports both [id:...] and legacy floor-only text
      expect(
        parseCommittedRefFromText('✦ 第 #2 楼已落笔至侧边栏（第 1 段，正文模式）。 [id:turn_abc123]', 12),
      ).toEqual({ turnId: 'turn_abc123', floor: 2, stepIndex: 12 });
      expect(
        parseCommittedRefFromText('✦ 第 #3 楼已落笔至侧边栏（第 1 幕，正文模式）。', 18),
      ).toEqual({ floor: 3, stepIndex: 18 });

      // 2. Append two original turns and a forked alternate #2 turn into append-only JSONL
      const t1 = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '拿起铜钥匙',
          game: '铜钥匙冰凉。',
          options: [],
          comment: '',
          conversationId: 'conv-orig-1111',
          varsSnapshot: { hp: 100, clue: 'key' },
        },
        1,
      );
      const t2Orig = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '触碰红宝石',
          game: '原分支：红宝石触发了陷阱！',
          options: [],
          comment: '',
          conversationId: 'conv-orig-1111',
          varsSnapshot: { hp: 60, clue: 'trap' },
        },
        2,
      );
      const t2Fork = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '绕开红宝石',
          game: '分支线：你安全穿过暗门。',
          options: [],
          comment: '',
          conversationId: 'conv-fork-2222',
          varsSnapshot: { hp: 100, clue: 'door' },
        },
        2,
      );

      // Simulate latest committed vars on disk being t2Orig (hp: 60)
      store.saveCampaignVars(camp.id, { hp: 60, clue: 'trap' });
      store.saveCampaign({ ...camp, lastSyncedHeadTurnId: t2Orig.id });

      // Write two conversations into brainRoot: original (has t1 + t2Orig) and fork (has t1 + t2Fork)
      const origDir = path.join(brainRoot, 'conv-orig-1111', '.system_generated', 'logs');
      const forkDir = path.join(brainRoot, 'conv-fork-2222', '.system_generated', 'logs');
      fs.mkdirSync(origDir, { recursive: true });
      fs.mkdirSync(forkDir, { recursive: true });

      const headerLine = JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段]`,
      });
      const origTranscript = path.join(origDir, 'transcript.jsonl');
      fs.writeFileSync(
        origTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '拿起铜钥匙' }),
          headerLine,
          JSON.stringify({ step_index: 2, type: 'GENERIC', content: `✦ 第 #1 楼已落笔至侧边栏 [id:${t1.id}]` }),
          JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '触碰红宝石' }),
          JSON.stringify({ step_index: 4, type: 'GENERIC', content: `✦ 第 #2 楼已落笔至侧边栏 [id:${t2Orig.id}]` }),
        ].join('\n'),
        'utf8',
      );
      const forkTranscript = path.join(forkDir, 'transcript.jsonl');
      fs.writeFileSync(
        forkTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '拿起铜钥匙' }),
          headerLine,
          JSON.stringify({ step_index: 2, type: 'GENERIC', content: `✦ 第 #1 楼已落笔至侧边栏 [id:${t1.id}]` }),
          JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '绕开红宝石' }),
          JSON.stringify({ step_index: 4, type: 'GENERIC', content: `✦ 第 #2 楼已落笔至侧边栏 [id:${t2Fork.id}]` }),
        ].join('\n'),
        'utf8',
      );

      // 3. Auto-discover both timelines even when hook-state only knows about orig
      const timelines = discoverCampaignTimelines(
        camp,
        {
          conversations: {
            'conv-orig-1111': {
              campaignId: camp.id,
              arcNumber: 1,
              injectedLoreUids: {},
              turnCounter: 2,
              lastInjectedAt: new Date().toISOString(),
              transcriptPath: origTranscript,
            },
          },
        },
        brainRoot,
      );
      expect(timelines.map((t) => t.conversationId).sort()).toEqual([
        'conv-fork-2222',
        'conv-orig-1111',
      ]);

      // 4. Projection cleanly separates orig vs fork and honors pendingTurnIds
      const stored = store.readArcTurns(camp.id, 1);
      expect(stored.length).toBe(3);
      const origTel = timelines.find((t) => t.conversationId === 'conv-orig-1111')!;
      const forkTel = timelines.find((t) => t.conversationId === 'conv-fork-2222')!;
      expect(projectArcTurnsForTimeline(stored, origTel.committedRefs).map((t) => t.id)).toEqual([
        t1.id,
        t2Orig.id,
      ]);
      expect(projectArcTurnsForTimeline(stored, forkTel.committedRefs).map((t) => t.id)).toEqual([
        t1.id,
        t2Fork.id,
      ]);
      // Revert projection (only t1 survives) + pendingTurnId flush-race guard
      expect(
        projectArcTurnsForTimeline(stored, [{ turnId: t1.id, floor: 1, stepIndex: 2 }], [t2Fork.id]).map(
          (t) => t.id,
        ),
      ).toEqual([t1.id, t2Fork.id]);

      // 5. Simulate Revert on origTranscript back to after t1, then user sends new Turn 2 mentioning 铜钥匙 + 红宝石:
      // Pre-seed hook-state as if Turn 1 injected lore_t1 and Turn 2 injected lore_t2
      store.saveHookState({
        conversations: {
          'conv-orig-1111': {
            campaignId: camp.id,
            arcNumber: 1,
            injectedLoreUids: {
              [`card:${card.id}:lore_t1`]: 1,
              [`card:${card.id}:lore_t2`]: 2,
            },
            turnCounter: 2,
            lastInjectedAt: new Date().toISOString(),
            transcriptPath: origTranscript,
          },
        },
      });
      // Truncate origTranscript to t1 + new USER_INPUT #2 (reverted t2Orig!)
      fs.writeFileSync(
        origTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '拿起铜钥匙' }),
          headerLine,
          JSON.stringify({ step_index: 2, type: 'GENERIC', content: `✦ 第 #1 楼已落笔至侧边栏 [id:${t1.id}]` }),
          JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '再次检查铜钥匙和红宝石' }),
        ].join('\n'),
        'utf8',
      );

      const preAfterRevert = await runPreInvocation(
        {
          conversationId: 'conv-orig-1111',
          invocationNum: 0,
          lastUserInput: '再次检查铜钥匙和红宝石',
          transcriptPath: origTranscript,
        },
        tmpRoot,
      );
      const tailText = preAfterRevert.injectSteps?.[0]?.systemMessage.systemMessage || '';
      // vars.json MUST have automatically rolled back from t2Orig (hp: 60) to t1 (hp: 100)!
      expect(store.getCampaignVars(camp.id)).toEqual({ hp: 100, clue: 'key' });
      // lore_t1 (from surviving Turn 1) MUST remain deduplicated; lore_t2 (from reverted Turn 2) MUST re-trigger!
      expect(tailText).not.toContain('第一楼的秘密线索');
      expect(tailText).toContain('第二楼的秘密机关');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(brainRoot, { recursive: true, force: true });
    }
  });

  it('supports chat-first streaming mode, /ooc slash commands, toggleable lore notice, and Stop hook prose backfill', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-chatfirst-'));
    try {
      const store = new TavernStore(tmpRoot);
      const preset = store.savePreset({
        id: 'stream_preset',
        name: '流式测试预设',
        importedAt: new Date().toISOString(),
        personaRolePrompt: '叙事导演',
        modules: [],
        outputContractTheater: '输出正文',
        outputContractChat: 'OOC 自由交流',
        postRegex: [
          { name: 'clean_tag', pattern: '<think>[\\s\\S]*?</think>', flags: 'gi', replacement: '', target: 'game' },
        ],
        postExtractTags: [
          { tag: 'summary', title: '场记卡', collapsible: true, defaultCollapsed: true, stripFromGame: true },
        ],
      });
      const card = store.saveCard({
        id: 'stream_card',
        name: '林晚',
        description: '旧书馆馆员',
        personality: '',
        scenario: '',
        firstMessage: '你好，{{user}}，雨停了。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: 'l1',
            comment: '银怀表设定',
            content: '怀表会在午夜停摆。',
            keys: ['怀表'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 10,
            position: 'in_chat',
            depth: 1,
            useRegex: false,
          },
          {
            uid: 'l2',
            comment: '铜钥匙设定',
            content: '铜钥匙可以打开地下室暗门。',
            keys: ['铜钥匙'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 20,
            position: 'in_chat',
            depth: 1,
            useRegex: false,
          },
        ],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({
        name: '雨夜流式局',
        cardId: card.id,
        presetId: preset.id,
        userName: '陈墨',
      });

      // 1. /rp-start emits user_markdown opening card and records session in sessions.json
      expect(store.getConfig().outputMode).toBe('chat_inline');
      expect(store.getConfig().showLoreTriggerNotice).toBe(false);
      const startChat = await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const userCardStep = startChat.injectSteps?.find(
        (s) => !s.systemMessage.systemMessage && s.systemMessage.metadata?.user_markdown,
      );
      expect(userCardStep).toBeDefined();
      expect(String(userCardStep!.systemMessage.metadata!.user_markdown)).toContain('你好，陈墨，雨停了。');
      expect(store.getCampaignSessions(camp.id).map((s) => s.conversationId)).toContain('conv-stream');

      // Starting a second session (e.g. Arc 2) includes clickable conversation:// link to Arc 1
      store.saveCampaign({ ...camp, arcNumber: 2, compactionCount: 1 });
      const startArc2 = await runPreInvocation(
        { conversationId: 'conv-stream-arc2', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const arc2Card = startArc2.injectSteps?.find(
        (s) => !s.systemMessage.systemMessage && s.systemMessage.metadata?.user_markdown,
      );
      expect(String(arc2Card?.systemMessage.metadata?.user_markdown || '')).toContain(
        'conversation://conv-stream',
      );
      store.saveCampaign({ ...camp, arcNumber: 1, compactionCount: 0 });

      // Cross-arc session discovery & jump Markdown formatting
      const allDiscovered = discoverAllCampaignSessions(
        store.getCampaign(camp.id)!,
        store,
        store.getHookState(),
        path.join(tmpRoot, 'empty-brain'),
      );
      expect(allDiscovered.length).toBe(2);
      expect(allDiscovered.map((s) => s.arcNumber)).toEqual([1, 2]);
      const jumpMd = formatSessionsJumpMarkdown({
        entries: [{ campaign: store.getCampaign(camp.id)!, cardName: card.name, sessions: allDiscovered }],
        currentConversationId: 'conv-stream-arc2',
      });
      expect(jumpMd).toContain('conversation://conv-stream');
      expect(jumpMd).toContain('conversation://conv-stream-arc2');
      expect(jumpMd).toContain('当前对话');

      // 2. Single-turn `/ooc <msg>` switches ONLY that turn to OOC and DOES trigger dynamic lore so AI can discuss canon accurately
      const preOocSingle = await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '/ooc 先聊一下怀表这个伏笔怎么埋' },
        tmpRoot,
      );
      expect(preOocSingle.injectSteps?.length).toBe(1);
      expect(preOocSingle.injectSteps?.[0].systemMessage.systemMessage).toContain('单轮 OOC 讨论');
      expect(preOocSingle.injectSteps?.[0].systemMessage.systemMessage).toContain('怀表会在午夜停摆');
      expect(store.getCampaign(camp.id)?.mode).toBe('theater');

      // 3. Next normal turn automatically returns to Theater and does NOT re-inject lore already triggered in OOC
      const preTheater = await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '我拿出银怀表。' },
        tmpRoot,
      );
      expect(preTheater.injectSteps?.length).toBe(1);
      expect(preTheater.injectSteps?.[0].systemMessage.systemMessage).toContain('正文流式模式');
      expect(preTheater.injectSteps?.[0].systemMessage.systemMessage).not.toContain('怀表会在午夜停摆');

      // Enabling showLoreTriggerNotice adds the user_markdown notice when lore triggers
      store.saveConfig({ showLoreTriggerNotice: true });
      const campNotice = store.createCampaign({
        name: '雨夜流式局 · 提示测试',
        cardId: card.id,
        presetId: preset.id,
        userName: '陈墨',
      });
      await runPreInvocation(
        { conversationId: 'conv-notice', invocationNum: 0, lastUserInput: `/rp-start ${campNotice.id}` },
        tmpRoot,
      );
      const preWithNotice = await runPreInvocation(
        { conversationId: 'conv-notice', invocationNum: 0, lastUserInput: '我看着怀表。' },
        tmpRoot,
      );
      expect(preWithNotice.injectSteps?.length).toBe(2);
      expect(String(preWithNotice.injectSteps?.[1].systemMessage.metadata?.user_markdown)).toContain('银怀表设定');
      store.saveConfig({ activeCampaignId: camp.id });

      // 4. `/ooc on` and `/ooc off` toggle persistent campaign mode, and persistent OOC also triggers dynamic lore
      await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '/ooc on' },
        tmpRoot,
      );
      expect(store.getCampaign(camp.id)?.mode).toBe('chat');
      const preOocPersistent = await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '铜钥匙的设定后面要怎么衔接？' },
        tmpRoot,
      );
      expect(preOocPersistent.injectSteps?.[0].systemMessage.systemMessage).toContain('持久 OOC 模式');
      expect(preOocPersistent.injectSteps?.[0].systemMessage.systemMessage).toContain('铜钥匙可以打开地下室暗门');
      await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '/ooc off' },
        tmpRoot,
      );
      expect(store.getCampaign(camp.id)?.mode).toBe('theater');

      // 5. Stop hook captures full untruncated prose from transcript_full.jsonl and backfills empty `game`
      const committed = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '',
          game: '',
          options: ['推门进去', '在窗外观察'],
          comment: '节奏稳住了',
          conversationId: 'conv-stream',
        },
        1,
      );
      const logsDir = path.join(tmpRoot, 'conv-logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const compactFp = path.join(logsDir, 'transcript.jsonl');
      const fullFp = path.join(logsDir, 'transcript_full.jsonl');
      fs.writeFileSync(compactFp, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'short' }) + '\n', 'utf8');
      fs.writeFileSync(
        fullFp,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content:
              '<USER_REQUEST>\n我推开旧书馆的木门\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-17T20:30:56+08:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting Model Selection.\n</USER_SETTINGS_CHANGE>',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            content: '<game>\n<think>内部草稿</think>门铃轻响了一声，暖黄色的台灯光落在新擦过的红木柜台上。<summary>初入旧书馆</summary>\n</game>',
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: `✦ 第 #1 楼已归档（第 1 段） [id:${committed.id}]`,
          }),
          JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: '✦' }),
        ].join('\n'),
        'utf8',
      );

      const cap = extractLatestTurnFromTranscript(compactFp);
      expect(cap?.userMessage).toBe('我推开旧书馆的木门');
      expect(cap?.latestCommittedTurnId).toBe(committed.id);
      expect(cap?.streamedProse).toContain('门铃轻响了一声');

      await runStop(
        {
          conversationId: 'conv-stream',
          transcriptPath: compactFp,
          terminationReason: 'NO_TOOL_CALL',
        },
        tmpRoot,
      );
      const backfilled = store.readArcTurns(camp.id, 1).find((t) => t.id === committed.id)!;
      expect(backfilled.userMessage).toBe('我推开旧书馆的木门');
      expect(backfilled.game).toBe('门铃轻响了一声，暖黄色的台灯光落在新擦过的红木柜台上。');
      expect(backfilled.panels?.[0]?.title).toBe('场记卡');
      expect(backfilled.panels?.[0]?.content).toBe('初入旧书馆');

      // 6. Stop hook auto-recovery: if model streams a Theater turn but forgets rp_commit_turn,
      //    Stop returns decision='continue' ONCE (zero infinite loops when continuationActive=true, silent on /ooc)
      const missedDir = path.join(tmpRoot, 'conv-missed');
      fs.mkdirSync(missedDir, { recursive: true });
      const missedCompact = path.join(missedDir, 'transcript.jsonl');
      const missedFull = path.join(missedDir, 'transcript_full.jsonl');
      const longProse =
        '雨点拍打在书馆的拱形玻璃窗上，老旧的铜钟在壁炉上方缓缓摆动，发出低沉而规律的滴答声。空气里弥漫着旧纸页与松木炭火交织的温热气味，她合上手中那本泛黄的线装笔记，抬起眼帘望向门廊处尚带着寒意的来客。';
      fs.writeFileSync(missedCompact, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }) + '\n', 'utf8');
      fs.writeFileSync(
        missedFull,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n我走近柜台\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: longProse }),
        ].join('\n'),
        'utf8',
      );

      // Theater turn -> Stop nudges once with decision='continue'
      await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '我走近柜台' },
        tmpRoot,
      );
      const stopNudge = await runStop(
        {
          conversationId: 'conv-stream',
          transcriptPath: missedCompact,
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
        },
        tmpRoot,
      );
      expect(stopNudge.decision).toBe('continue');
      expect(stopNudge.reason).toContain('mcp_agy-tavern_agy-tavern_rp_commit_turn');

      // When continuationActive is already true -> Stop must NOT loop
      const stopNoLoop = await runStop(
        {
          conversationId: 'conv-stream',
          transcriptPath: missedCompact,
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: true,
        },
        tmpRoot,
      );
      expect(stopNoLoop.decision).toBeUndefined();

      // Single-turn /ooc -> Stop must NOT force rp_commit_turn
      await runPreInvocation(
        { conversationId: 'conv-stream', invocationNum: 0, lastUserInput: '/ooc 讨论一下走向' },
        tmpRoot,
      );
      const stopOoc = await runStop(
        {
          conversationId: 'conv-stream',
          transcriptPath: missedCompact,
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
        },
        tmpRoot,
      );
      expect(stopOoc.decision).toBeUndefined();

      // Quoted single-turn `@[Quote]/ooc ...` -> PreInvocation MUST detect OOC and Stop MUST NOT force rp_commit_turn!
      const quotedOocPre = await runPreInvocation(
        {
          conversationId: 'conv-stream',
          invocationNum: 0,
          lastUserInput: '<USER_REQUEST>\n@[Quote]/ooc 这个设定细节需要微调一下\n</USER_REQUEST>',
        },
        tmpRoot,
      );
      const quotedOocText = (quotedOocPre.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(quotedOocText).toContain('[本轮锚点 · 单轮 OOC 讨论]');
      expect(quotedOocText).not.toContain('[本轮锚点 · 正文流式模式（必守）]');

      fs.writeFileSync(
        missedFull,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n@[Quote]/ooc 这个设定细节需要微调一下\n</USER_REQUEST>',
          }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: longProse }),
        ].join('\n'),
        'utf8',
      );
      const stopQuotedOoc = await runStop(
        {
          conversationId: 'conv-stream',
          transcriptPath: missedCompact,
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
        },
        tmpRoot,
      );
      expect(stopQuotedOoc.decision).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
