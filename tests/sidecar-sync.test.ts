import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { preBindConversationToCampaign } from '../src/shared/session-binder.js';
import { inspectTranscriptForStartEligibility } from '../src/shared/telemetry.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { createAppEngineRuntime } from '../src/core/state-builder.js';
import {
  createSidecarApiHandlers,
  injectSidecarPreloadTag,
} from '../src/server/sidecar-reader.js';

function seedTwoCards(store: TavernStore) {
  const cardA = store.saveCard({
    id: 'card_lighthouse',
    name: '雾港灯塔',
    description: '雾气弥漫的旧灯塔。',
    personality: '克制',
    scenario: '雨夜来访',
    firstMessage: '灯塔的油灯忽明忽暗。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    embeddedLorebook: [],
  });
  const cardB = store.saveCard({
    id: 'card_academy',
    name: '星尘学院',
    description: '悬浮在云端的魔导学园。',
    personality: '活泼',
    scenario: '入学报道',
    firstMessage: '钟楼敲响了开学的钟声。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    embeddedLorebook: [],
  });
  return { cardA, cardB };
}

describe('Antigravity UI Sidecar Sync & Isolation', () => {
  it('injects /preload.js into single-file reader HTML idempotently', () => {
    const raw = '<!doctype html><html><head><meta charset="utf-8"><title>AgyTavern</title></head><body></body></html>';
    const injected = injectSidecarPreloadTag(raw);
    expect(injected).toContain('<script src="/preload.js"></script>');
    expect(injected.indexOf('/preload.js')).toBeLessThan(injected.indexOf('</head>'));
    expect(injectSidecarPreloadTag(injected)).toBe(injected);
  });

  it('handles blank drafts, bindable /rp conversations, concurrent isolation, and disk-based ETag invalidation', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-sidecar-sync-'));
    const brainRoot = path.join(tmpRoot, 'brain');
    fs.mkdirSync(brainRoot, { recursive: true });
    try {
      const store = new TavernStore(tmpRoot);
      const { cardA, cardB } = seedTwoCards(store);
      const rt = createAppEngineRuntime(store, { brainRootDir: brainRoot });
      const api = createSidecarApiHandlers(rt);

      // 1. Empty 0-message New Conversation draft (`conversationId = ""`) stays cleanly in Standby
      const blankRes = await api.handleStateGet({ conversationId: '', standby: '1' });
      expect(blankRes.isError).toBeUndefined();
      expect(blankRes.structuredContent).toMatchObject({
        agySidecar: true,
        activeCampaign: null,
        foregroundConversation: null,
      });

      // 2. Fresh conversation after zero-token `/rp` is immediately bindable
      const convA = 'conv-sidecar-a';
      const wakeA = await runPreInvocation(
        { conversationId: convA, invocationNum: 0, lastUserInput: '/rp' },
        tmpRoot,
      );
      expect(wakeA.terminationBehavior).toBe('terminate');
      expect(String(wakeA.injectSteps?.[0]?.systemMessage.metadata?.user_markdown)).toContain(
        'sidecar://agy-tavern/reader/',
      );

      const readyA = await api.handleStateGet({ conversationId: convA, standby: '1' });
      expect(readyA.structuredContent).toMatchObject({
        agySidecar: true,
        activeCampaign: null,
        foregroundConversation: {
          conversationId: convA,
          campaignId: '',
          bindable: true,
          sessionInjected: false,
        },
      });

      // 3. Create & silently bind cardA in convA via POST /api/dispatch
      const createA = await api.handleDispatchPost({
        conversationId: convA,
        action: 'update_campaign',
        payload: {
          action: 'create',
          cardId: cardA.id,
          name: '雾港灯塔 #1',
          initialMode: 'theater',
        },
      });
      expect(createA.isError).toBeUndefined();
      const campAId = (createA.structuredContent?.activeCampaign as { id: string }).id;
      expect(createA.structuredContent).toMatchObject({
        silentBound: true,
        foregroundConversation: {
          conversationId: convA,
          campaignId: campAId,
          bindable: true,
          sessionInjected: false,
        },
      });

      // 4. Concurrent fresh conversation convB binds cardB independently — ZERO cross-talk!
      const convB = 'conv-sidecar-b';
      const createB = await api.handleDispatchPost({
        conversationId: convB,
        action: 'update_campaign',
        payload: {
          action: 'create',
          cardId: cardB.id,
          name: '星尘学院 #1',
          initialMode: 'chat',
        },
      });
      expect(createB.isError).toBeUndefined();
      const campBId = (createB.structuredContent?.activeCampaign as { id: string }).id;

      // Polling convA returns campA, polling convB returns campB, polling blank draft returns null!
      const pollA = await api.handleStateGet({ conversationId: convA, standby: '1' });
      const pollB = await api.handleStateGet({ conversationId: convB, standby: '1' });
      const pollBlank = await api.handleStateGet({ conversationId: '', standby: '1' });
      expect((pollA.structuredContent?.activeCampaign as { id: string }).id).toBe(campAId);
      expect((pollB.structuredContent?.activeCampaign as { id: string }).id).toBe(campBId);
      expect(pollBlank.structuredContent?.activeCampaign).toBeNull();

      // 5. ETag (`sinceVersion`) returns unchanged when idle, and immediately busts on out-of-process disk write!
      const verA = String(pollA.structuredContent?.stateVersion || '');
      expect(verA.length).toBeGreaterThan(0);
      const unchangedA = await api.handleStateGet({
        conversationId: convA,
        campaignId: campAId,
        sinceVersion: verA,
      });
      expect(unchangedA.structuredContent).toMatchObject({ unchanged: true, stateVersion: verA });

      // Simulate a separate OS process (Hook / MCP Server) appending a story turn on disk
      const externalStore = new TavernStore(tmpRoot);
      externalStore.appendTurn(campAId, {
        mode: 'theater',
        userMessage: '我推开了灯塔铁门',
        game: '海风裹着盐味扑面而来。',
        options: ['上二楼看看', '先检查煤油灯'],
        comment: '',
      });
      const afterExternalWrite = await api.handleStateGet({
        conversationId: convA,
        campaignId: campAId,
        sinceVersion: verA,
      });
      expect(afterExternalWrite.structuredContent?.unchanged).toBeUndefined();
      expect(afterExternalWrite.structuredContent?.totalFloorCount).toBe(1);

      // 6. Export in AGY Sidecar mode writes directly to data/exports/ (bypasses sandbox allow-downloads block)
      const expMd = await api.handleDispatchPost({
        conversationId: convA,
        action: 'export_asset',
        payload: { kind: 'campaign_markdown', campaignId: campAId },
      });
      const savedPath = String(expMd.structuredContent?.savedPath || '');
      expect(savedPath).toContain(path.join(store.dataDir, 'exports'));
      expect(fs.existsSync(savedPath)).toBe(true);
      expect(String(expMd.structuredContent?.savedFileUri || '')).toMatch(/^file:\/\//);

      // copyOnly=true does not write a file
      const expCopy = await api.handleDispatchPost({
        conversationId: convA,
        action: 'export_asset',
        payload: { kind: 'card_json', cardId: cardA.id, copyOnly: true },
      });
      expect(expCopy.structuredContent?.savedPath).toBeUndefined();
      expect(String(expCopy.structuredContent?.content || '')).toContain('雾港灯塔');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('auto-detects freshly forked Antigravity conversations on first Sidecar state fetch', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-sidecar-fork-'));
    const brainRoot = path.join(tmpRoot, 'brain');
    try {
      const store = new TavernStore(tmpRoot);
      const { cardA } = seedTwoCards(store);
      const camp = store.createCampaign({ name: '雾港灯塔 #1', cardId: cardA.id });
      const mainBranch = store.getActiveBranch(camp.id)!;

      const rootConvId = '11111111-1111-4111-8111-111111111111';
      const forkConvId = '22222222-2222-4222-8222-222222222222';
      const makeLogDir = (cid: string) => {
        const dir = path.join(brainRoot, cid, '.system_generated', 'logs');
        fs.mkdirSync(dir, { recursive: true });
        return path.join(dir, 'transcript.jsonl');
      };
      const rootTp = makeLogDir(rootConvId);
      const forkTp = makeLogDir(forkConvId);

      const t1 = store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '开局探索',
        game: '第一楼正文',
        options: [],
        comment: '',
        branchId: mainBranch.id,
      });
      store.saveBranch(camp.id, {
        ...mainBranch,
        conversationId: rootConvId,
        transcriptPath: rootTp,
      });

      const sharedLines = [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]`,
        }),
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '开局探索' }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${t1.id}]` }),
      ];
      fs.writeFileSync(rootTp, sharedLines.join('\n') + '\n', 'utf8');
      fs.writeFileSync(forkTp, sharedLines.join('\n') + '\n', 'utf8');

      const rt = createAppEngineRuntime(store, { brainRootDir: brainRoot });
      const api = createSidecarApiHandlers(rt, {
        getConversationMetadata: (cid) =>
          cid === forkConvId
            ? { response: { conversationMetadata: { metadata: { parentConversationId: rootConvId } } } }
            : null,
      });

      const forkState = await api.handleStateGet({ conversationId: forkConvId, standby: '1' });
      expect((forkState.structuredContent?.activeCampaign as { id: string })?.id).toBe(camp.id);
      const forkBranch = forkState.structuredContent?.activeBranch as {
        kind?: string;
        conversationId?: string;
      };
      expect(forkBranch?.kind).toBe('fork');
      expect(forkBranch?.conversationId).toBe(forkConvId);
      expect(forkState.structuredContent?.foregroundConversation).toMatchObject({
        conversationId: forkConvId,
        campaignId: camp.id,
        bindable: false,
        sessionInjected: true,
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports silent pre-bind, pre-Turn-1 card switch, coding-chat protection, and Turn-1 rewind re-injection', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-prebind-'));
    try {
      const store = new TavernStore(tmpRoot);
      const { cardA, cardB } = seedTwoCards(store);
      const campA = store.createCampaign({ name: '雾港灯塔 #1', cardId: cardA.id });
      const campB = store.createCampaign({ name: '星尘学院 #1', cardId: cardB.id });

      const convId = 'conv-rp-flow-1';
      const transcriptFp = path.join(tmpRoot, 'transcript.jsonl');
      fs.writeFileSync(
        transcriptFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp' }),
          JSON.stringify({
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: '✦ AgyTavern 会话已就绪 [AgyTavern](sidecar://agy-tavern/reader/)',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(inspectTranscriptForStartEligibility(transcriptFp, convId).eligible).toBe(true);

      // 1. Silently bind to campA
      const b1 = preBindConversationToCampaign({
        store,
        conversationId: convId,
        transcriptPath: transcriptFp,
        campaignId: campA.id,
      });
      expect(b1.ok).toBe(true);
      expect(store.getHookState().conversations[convId]?.sessionInjected).toBe(false);

      // 2. Before Turn 1 is sent, switch to campB (OOC prep)
      store.saveCampaign({ ...campB, mode: 'chat' });
      const b2 = preBindConversationToCampaign({
        store,
        conversationId: convId,
        transcriptPath: transcriptFp,
        campaignId: campB.id,
      });
      expect(b2.ok).toBe(true);
      if (b2.ok) expect(b2.reboundFromCampaignId).toBe(campA.id);
      expect(store.findBranchByConversation(campA.id, convId)).toBeNull();

      // 3. First OOC message lazily injects campB once
      const turn1 = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '我们先商量一下主角的魔导属性和宿舍室友吧',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      expect(turn1.terminationBehavior).toBe('');
      const joined1 = (turn1.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(joined1).toContain('[AgyTavern · 当前剧目：星尘学院 #1');
      expect(joined1).toContain('悬浮在云端的魔导学园');
      expect(store.getHookState().conversations[convId]?.sessionInjected).toBe(true);

      // 4. After Turn 1 injected, re-binding to campA is blocked
      const blockedRebind = preBindConversationToCampaign({
        store,
        conversationId: convId,
        campaignId: campA.id,
      });
      expect(blockedRebind.ok).toBe(false);
      if (!blockedRebind.ok) expect(blockedRebind.reason).toBe('already_injected');

      // 5. Binding an already-bound campaign into another chat is blocked
      const blockedCrossConv = preBindConversationToCampaign({
        store,
        conversationId: 'conv-brand-new-2',
        campaignId: campB.id,
      });
      expect(blockedCrossConv.ok).toBe(false);
      if (!blockedCrossConv.ok) {
        expect(blockedCrossConv.reason).toBe('campaign_already_bound');
        expect(blockedCrossConv.boundConversationId).toBe(convId);
      }

      // 6. Switching cards before Turn 1 with cleanupEphemeralPrev cleans up 0-floor shell
      const ephemeralA = store.createCampaign({ name: '雾港灯塔 #2', cardId: cardA.id });
      const ephemeralB = store.createCampaign({ name: '星尘学院 #2', cardId: cardB.id });
      expect(
        preBindConversationToCampaign({
          store,
          conversationId: 'conv-switch-card',
          campaignId: ephemeralA.id,
        }).ok,
      ).toBe(true);
      expect(
        preBindConversationToCampaign({
          store,
          conversationId: 'conv-switch-card',
          campaignId: ephemeralB.id,
          cleanupEphemeralPrev: true,
        }).ok,
      ).toBe(true);
      expect(store.getCampaign(ephemeralA.id)).toBeNull();
      expect(store.getCampaign(ephemeralB.id)).not.toBeNull();

      // 7. Imported archive (turns > 0, 0 bound convs) binds once then locks
      const importedCamp = store.createCampaign({ name: '导入的酒馆旧档', cardId: cardA.id });
      store.appendTurn(importedCamp.id, {
        mode: 'theater',
        userMessage: '旧存档第一轮',
        game: '旧存档正文',
        options: [],
        comment: '',
      });
      expect(
        preBindConversationToCampaign({
          store,
          conversationId: 'conv-imported-resume',
          campaignId: importedCamp.id,
        }).ok,
      ).toBe(true);
      const dupImport = preBindConversationToCampaign({
        store,
        conversationId: 'conv-imported-dup',
        campaignId: importedCamp.id,
      });
      expect(dupImport.ok).toBe(false);
      if (!dupImport.ok) expect(dupImport.reason).toBe('campaign_already_bound');

      // 8. `/rp` inside an existing coding chat stays read-only & zero-token
      const codingFp = path.join(tmpRoot, 'coding.jsonl');
      fs.writeFileSync(
        codingFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Refactor the parser' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done refactoring.' }),
        ].join('\n') + '\n',
        'utf8',
      );
      const codingRp = await runPreInvocation(
        { conversationId: 'conv-coding', invocationNum: 0, lastUserInput: '/rp', transcriptPath: codingFp },
        tmpRoot,
      );
      expect(codingRp.terminationBehavior).toBe('terminate');
      const codingMd = String(codingRp.injectSteps?.[0]?.systemMessage.metadata?.user_markdown || '');
      expect(codingMd).toContain('仅浏览模式');
      expect(codingMd).toContain('sidecar://agy-tavern/reader/');

      // 9. Turn-1 rewind re-injection regression
      const rewindCamp = store.createCampaign({
        name: '星尘学院 #3',
        cardId: cardB.id,
        userName: '林晚',
        userPersona: '冷静细致的新任剧目策划。',
      });
      const rewindConvId = 'conv-turn1-rewind';
      const rewindTp = path.join(tmpRoot, 'rewind-turn1.jsonl');
      fs.writeFileSync(
        rewindTp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp' }),
          JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: '✦ AgyTavern 会话已就绪' }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(
        preBindConversationToCampaign({
          store,
          conversationId: rewindConvId,
          transcriptPath: rewindTp,
          campaignId: rewindCamp.id,
        }).ok,
      ).toBe(true);

      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '开始今天的新企划吧' }) + '\n',
        'utf8',
      );
      const attempt1 = await runPreInvocation(
        {
          conversationId: rewindConvId,
          invocationNum: 0,
          lastUserInput: '开始今天的新企划吧',
          transcriptPath: rewindTp,
        },
        tmpRoot,
      );
      const attempt1Sys = (attempt1.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .filter(Boolean);
      expect(attempt1Sys.join('\n')).toContain('[AgyTavern · 当前剧目：星尘学院 #3');
      expect(attempt1Sys.join('\n')).toContain('冷静细致的新任剧目策划');

      attempt1Sys.forEach((msg, idx) => {
        fs.appendFileSync(
          rewindTp,
          JSON.stringify({ step_index: 3 + idx, type: 'SYSTEM_MESSAGE', content: msg }) + '\n',
          'utf8',
        );
      });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 3 + attempt1Sys.length, type: 'PLANNER_RESPONSE', content: '半截草稿' }) + '\n',
        'utf8',
      );

      // Rewind back to step_index=2 in OOC mode -> must re-inject SessionStart!
      store.saveCampaign({ ...store.getCampaign(rewindCamp.id)!, mode: 'chat' });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '开始今天的新企划吧' }) + '\n',
        'utf8',
      );
      const attempt2 = await runPreInvocation(
        {
          conversationId: rewindConvId,
          invocationNum: 0,
          lastUserInput: '开始今天的新企划吧',
          transcriptPath: rewindTp,
        },
        tmpRoot,
      );
      const attempt2Sys = (attempt2.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .filter(Boolean);
      expect(attempt2Sys.join('\n')).toContain('[AgyTavern · 当前剧目：星尘学院 #3');
      expect(attempt2Sys.join('\n')).toContain('冷静细致的新任剧目策划');

      // Once Turn 1 survives, Turn 2 does not duplicate SessionStart
      attempt2Sys.forEach((msg, idx) => {
        fs.appendFileSync(
          rewindTp,
          JSON.stringify({ step_index: 3 + idx, type: 'SYSTEM_MESSAGE', content: msg }) + '\n',
          'utf8',
        );
      });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 3 + attempt2Sys.length, type: 'PLANNER_RESPONSE', content: 'OOC 筹备完毕' }) + '\n',
        'utf8',
      );
      store.saveCampaign({ ...store.getCampaign(rewindCamp.id)!, mode: 'theater' });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 4 + attempt2Sys.length, type: 'USER_INPUT', content: '开始' }) + '\n',
        'utf8',
      );
      const turn2 = await runPreInvocation(
        {
          conversationId: rewindConvId,
          invocationNum: 0,
          lastUserInput: '开始',
          transcriptPath: rewindTp,
        },
        tmpRoot,
      );
      expect(
        (turn2.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n'),
      ).not.toContain('[AgyTavern · 当前剧目：星尘学院 #3');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
