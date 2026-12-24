import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FOREGROUND_LEASE_TTL_MS,
  ForegroundLeaseTracker,
} from '../src/shared/foreground-lease.js';
import { TavernStore } from '../src/shared/storage.js';
import { preBindConversationToCampaign } from '../src/shared/session-binder.js';
import { resolveBranchFromTurnBeacon } from '../src/shared/branch-engine.js';
import { inspectTranscriptForStartEligibility } from '../src/shared/telemetry.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';

describe('ForegroundLeaseTracker (RP auto-detection vs + New Conversation standby)', () => {
  it('keeps an open RP conversation alive for 20+ minutes via heartbeats without churning beacon updatedAt', () => {
    const tracker = new ForegroundLeaseTracker();
    const t0 = 1_700_000_000_000;

    const { leader, highestFloor } = tracker.upsertBeacon({
      turnId: 'turn-24',
      campaignId: 'camp-alpha',
      branchId: 'main',
      floor: 24,
      nowMs: t0,
    });
    expect(highestFloor).toBe(24);
    expect(leader.campaignId).toBe('camp-alpha');
    const initialUpdatedAt = leader.updatedAt;

    // Simulate 20 minutes of 2.0s heartbeats while the user reads or leaves the window open
    let now = t0;
    for (let i = 0; i < 600; i++) {
      now += 2_000;
      const hb = tracker.refreshHeartbeat({ turnId: 'turn-24', floor: 24, nowMs: now });
      expect(hb.hit).toBe(true);
      expect(hb.highestFloor).toBe(24);
    }

    const stillActive = tracker.getActiveLeader(now);
    expect(stillActive).not.toBeNull();
    expect(stillActive?.campaignId).toBe('camp-alpha');
    expect(stillActive?.branchId).toBe('main');
    // Beacon timestamp stays stable so stateVersion does not churn on every 2s heartbeat
    expect(stillActive?.updatedAt).toBe(initialUpdatedAt);
  });

  it('survives single-floor blur (Revert / collapse / virtualized scroll) without false Standby drop', () => {
    const tracker = new ForegroundLeaseTracker();
    const t0 = 1_700_000_000_000;

    // Both #23 and #24 mount in the same RP thread
    tracker.upsertBeacon({
      turnId: 'turn-24',
      campaignId: 'camp-alpha',
      branchId: 'fork-1',
      floor: 24,
      nowMs: t0,
    });
    tracker.upsertBeacon({
      turnId: 'turn-23',
      campaignId: 'camp-alpha',
      branchId: 'fork-1',
      floor: 23,
      nowMs: t0 + 120,
    });

    // User reverts or collapses #24 while #23 remains visible in the RP conversation
    const afterSingleBlur = tracker.blurTurn({
      turnId: 'turn-24',
      campaignId: 'camp-alpha',
      branchId: 'fork-1',
      nowMs: t0 + 1_500,
    });
    expect(afterSingleBlur.remainingLeader?.turnId).toBe('turn-23');
    expect(afterSingleBlur.remainingLeader?.campaignId).toBe('camp-alpha');
    expect(afterSingleBlur.blurEvent).toBeNull();

    // Now user clicks `+ New Conversation`, blurring the remaining visible turn-bar (#23)
    const afterAllBlur = tracker.blurTurn({
      turnId: 'turn-23',
      campaignId: 'camp-alpha',
      branchId: 'fork-1',
      nowMs: t0 + 2_000,
    });
    expect(afterAllBlur.remainingLeader).toBeNull();
    expect(afterAllBlur.blurEvent?.campaignId).toBe('camp-alpha');
    expect(tracker.getActiveLeader(t0 + 2_050)).toBeNull();
  });

  it('expires automatically to Standby within TTL if iframes are unmounted without delivering blur', () => {
    const tracker = new ForegroundLeaseTracker();
    const t0 = 1_700_000_000_000;

    tracker.upsertBeacon({
      turnId: 'turn-10',
      campaignId: 'camp-alpha',
      branchId: 'main',
      floor: 10,
      nowMs: t0,
    });
    expect(tracker.getActiveLeader(t0 + 2_000)?.campaignId).toBe('camp-alpha');

    // User clicks `+ New Conversation` and host hard-destroys iframes without blur postMessage
    expect(tracker.getActiveLeader(t0 + FOREGROUND_LEASE_TTL_MS + 50)).toBeNull();
    expect(tracker.size).toBe(0);
  });

  it('returns hit=false on unknown turnId after MCP server restart so caller re-registers seamlessly', () => {
    const freshServerTracker = new ForegroundLeaseTracker();
    const hb = freshServerTracker.refreshHeartbeat({
      turnId: 'already-open-turn-8',
      floor: 8,
      nowMs: 1_700_000_050_000,
    });
    expect(hb.hit).toBe(false);
  });

  it('immediately switches leader when navigating from one RP conversation to another', () => {
    const tracker = new ForegroundLeaseTracker();
    const t0 = 1_700_000_000_000;

    tracker.upsertBeacon({
      turnId: 'campA-24',
      campaignId: 'camp-a',
      branchId: 'main',
      floor: 24,
      nowMs: t0,
    });
    // User clicks another RP conversation with fewer floors (floor 3) before camp-a's lease expires
    tracker.upsertBeacon({
      turnId: 'campB-3',
      campaignId: 'camp-b',
      branchId: 'branch-2',
      floor: 3,
      nowMs: t0 + 1_200,
    });

    const leader = tracker.getActiveLeader(t0 + 1_300);
    expect(leader?.campaignId).toBe('camp-b');
    expect(leader?.branchId).toBe('branch-2');
    expect(leader?.floor).toBe(3);
  });

  it('tracks unbound /rp #0 anchors and updates them in-place on silent sidebar binding', () => {
    const tracker = new ForegroundLeaseTracker();
    const t0 = 1_700_000_000_000;

    // Previous RP conversation was open
    tracker.upsertBeacon({
      turnId: 'campA-24',
      campaignId: 'camp-a',
      branchId: 'main',
      floor: 24,
      nowMs: t0,
    });

    // User opens a brand-new conversation and runs `/rp`, mounting an unbound `#0` anchor
    tracker.upsertBeacon({
      turnId: '__anchor__:conv-new',
      campaignId: '',
      branchId: '',
      floor: 0,
      conversationId: 'conv-new',
      isAnchor: true,
      bindable: true,
      nowMs: t0 + 500,
    });

    // Unbound anchor wins foreground immediately -> Standby Lobby (campaignId === '')
    const unboundLeader = tracker.getActiveLeader(t0 + 600);
    expect(unboundLeader?.campaignId).toBe('');
    expect(unboundLeader?.conversationId).toBe('conv-new');
    expect(unboundLeader?.bindable).toBe(true);

    // User picks a card in the right sidebar -> server silently binds conv-new in-place
    const updated = tracker.rebindConversationLeases({
      conversationId: 'conv-new',
      campaignId: 'camp-b',
      branchId: 'main_arc1',
      label: '主线 · 第 1 段',
      nowMs: t0 + 1_000,
    });
    expect(updated).toBe(true);

    const boundLeader = tracker.getActiveLeader(t0 + 1_100);
    expect(boundLeader?.campaignId).toBe('camp-b');
    expect(boundLeader?.branchId).toBe('main_arc1');
    expect(boundLeader?.conversationId).toBe('conv-new');
  });

  it('supports /rp -> silent pre-bind -> pre-Turn-1 re-bind -> lazy static injection on Turn 1 OOC/Theater', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-rp-anchor-'));
    try {
      const store = new TavernStore(tmpRoot);
      const cardA = store.saveCard({
        id: 'card_harbor',
        name: '雾港灯塔',
        description: '海雾弥漫的旧灯塔。',
        personality: '沉稳',
        scenario: '雨夜守望',
        firstMessage: '灯塔的铁门吱呀作响。',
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
      const campA = store.createCampaign({ name: '雾港灯塔 #1', cardId: cardA.id });
      const campB = store.createCampaign({ name: '星尘学院 #1', cardId: cardB.id });

      const convId = 'conv-rp-flow-1';
      const transcriptFp = path.join(tmpRoot, 'transcript.jsonl');
      // Transcript after `/rp` executed rp_open_reader + rp_session_anchor and replied `✦`
      fs.writeFileSync(
        transcriptFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp' }),
          JSON.stringify({ step_index: 1, type: 'GENERIC', content: '已打开 AgyTavern（未绑定待机）' }),
          JSON.stringify({ step_index: 2, type: 'GENERIC', content: '已挂载 AgyTavern 会话锚点（未绑定）' }),
          JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: '✦' }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(inspectTranscriptForStartEligibility(transcriptFp, convId).eligible).toBe(true);

      // 1. Dynamically unresolved while still unbound
      expect(
        resolveBranchFromTurnBeacon({
          store,
          turnId: `__anchor__:${convId}`,
          conversationId: convId,
        }),
      ).toBeNull();

      // 2. Silently bind to campA from right sidebar (0 messages spammed)
      const b1 = preBindConversationToCampaign({
        store,
        conversationId: convId,
        transcriptPath: transcriptFp,
        campaignId: campA.id,
      });
      expect(b1.ok).toBe(true);
      expect(store.getHookState().conversations[convId]?.sessionInjected).toBe(false);

      // Dynamic `#0` anchor lookup immediately resolves to campA!
      const resolvedA = resolveBranchFromTurnBeacon({
        store,
        turnId: `__anchor__:${convId}`,
        conversationId: convId,
      });
      expect(resolvedA?.campaign.id).toBe(campA.id);

      // 3. Before Turn 1 is sent, user changes mind and picks campB (OOC prep mode)!
      store.saveCampaign({ ...campB, mode: 'chat' });
      const b2 = preBindConversationToCampaign({
        store,
        conversationId: convId,
        transcriptPath: transcriptFp,
        campaignId: campB.id,
      });
      expect(b2.ok).toBe(true);
      if (b2.ok) expect(b2.reboundFromCampaignId).toBe(campA.id);
      // campA's unused branch was cleanly detached
      expect(store.findBranchByConversation(campA.id, convId)).toBeNull();
      // Dynamic `#0` anchor now resolves to campB!
      const resolvedB = resolveBranchFromTurnBeacon({
        store,
        turnId: `__anchor__:${convId}`,
        conversationId: convId,
      });
      expect(resolvedB?.campaign.id).toBe(campB.id);

      // 4. User sends first OOC discussion message -> lazy static bundle injects campB once!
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

      // 5. After Turn 1 injected, trying to re-bind convId to campA is rejected so cards never mix!
      const blockedRebind = preBindConversationToCampaign({
        store,
        conversationId: convId,
        campaignId: campA.id,
      });
      expect(blockedRebind.ok).toBe(false);
      if (!blockedRebind.ok) expect(blockedRebind.reason).toBe('already_injected');

      // 5b. Trying to bind an ALREADY-BOUND campaign (campB, bound to convId) into a NEW conversation is rejected!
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

      // 5c. Switching cards BEFORE Turn 1 with cleanupEphemeralPrev removes the unused 0-floor shell
      const ephemeralA = store.createCampaign({ name: '雾港灯塔 #2', cardId: cardA.id });
      const ephemeralB = store.createCampaign({ name: '星尘学院 #2', cardId: cardB.id });
      const pre1 = preBindConversationToCampaign({
        store,
        conversationId: 'conv-switch-card',
        campaignId: ephemeralA.id,
      });
      expect(pre1.ok).toBe(true);
      const pre2 = preBindConversationToCampaign({
        store,
        conversationId: 'conv-switch-card',
        campaignId: ephemeralB.id,
        cleanupEphemeralPrev: true,
      });
      expect(pre2.ok).toBe(true);
      expect(store.getCampaign(ephemeralA.id)).toBeNull();
      expect(store.getCampaign(ephemeralB.id)).not.toBeNull();

      // 5d. An unbound imported archive (turns > 0, 0 bound conversations) CAN bind once, then blocks a 2nd chat
      const importedCamp = store.createCampaign({ name: '导入的酒馆旧档', cardId: cardA.id });
      store.appendTurn(importedCamp.id, {
        mode: 'theater',
        userMessage: '旧存档第一轮',
        game: '旧存档正文',
        options: [],
        comment: '',
      });
      const firstBindImported = preBindConversationToCampaign({
        store,
        conversationId: 'conv-imported-resume',
        campaignId: importedCamp.id,
      });
      expect(firstBindImported.ok).toBe(true);
      const secondBindImported = preBindConversationToCampaign({
        store,
        conversationId: 'conv-imported-dup',
        campaignId: importedCamp.id,
      });
      expect(secondBindImported.ok).toBe(false);
      if (!secondBindImported.ok) {
        expect(secondBindImported.reason).toBe('campaign_already_bound');
        expect(secondBindImported.boundConversationId).toBe('conv-imported-resume');
      }

      // 6. Running `/rp` inside an existing coding chat only opens reader (no anchor injected!)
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
      expect(codingRp.terminationBehavior).toBe('');
      const codingSys = String(codingRp.injectSteps?.[0]?.systemMessage.systemMessage || '');
      expect(codingSys).toContain('rp_open_reader');
      expect(codingSys).toContain('不要调用 rp_session_anchor');

      // 7. Regression (Turn-1 rewind desync): if Turn 1 injects SessionStart and user interrupts/rewinds
      // step_index back to Turn 1 (e.g. switching to OOC before resending), PreInvocation MUST re-inject
      // the full SessionStart static bundle instead of running naked with sessionInjected=true!
      const rewindCamp = store.createCampaign({
        name: '星尘学院 #3',
        cardId: cardB.id,
        userName: '林晚',
        userPersona: '冷静细致的新任剧目策划。',
      });
      const rewindConvId = 'conv-turn1-rewind';
      const rewindTp = path.join(tmpRoot, 'rewind-turn1.jsonl');
      const baseRpLines = [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp' }),
        JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: '[AgyTavern · /rp 唤起指令]' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', content: '已打开 AgyTavern' }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', content: '已挂载 AgyTavern 会话锚点' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', content: '✦' }),
      ];
      fs.writeFileSync(rewindTp, baseRpLines.join('\n') + '\n', 'utf8');
      const preRewind = preBindConversationToCampaign({
        store,
        conversationId: rewindConvId,
        transcriptPath: rewindTp,
        campaignId: rewindCamp.id,
      });
      expect(preRewind.ok).toBe(true);

      // Attempt 1 (Theater mode): Antigravity flushes step_index=6 USER_INPUT, then calls PreInvocation
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 6, type: 'USER_INPUT', content: '开始今天的新企划吧' }) + '\n',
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
      expect(store.getHookState().conversations[rewindConvId]?.sessionInjected).toBe(true);

      // Host writes injected SYSTEM_MESSAGE steps (7..) + partial response, then user cancels/rewinds back to step_index=6 in OOC mode!
      attempt1Sys.forEach((msg, idx) => {
        fs.appendFileSync(
          rewindTp,
          JSON.stringify({ step_index: 7 + idx, type: 'SYSTEM_MESSAGE', content: msg }) + '\n',
          'utf8',
        );
      });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 7 + attempt1Sys.length, type: 'PLANNER_RESPONSE', content: '半截被中断的草稿' }) + '\n',
        'utf8',
      );

      // User toggles OOC mode in sidebar and retries step_index=6
      store.saveCampaign({ ...store.getCampaign(rewindCamp.id)!, mode: 'chat' });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 6, type: 'USER_INPUT', content: '开始今天的新企划吧' }) + '\n',
        'utf8',
      );
      const attempt2AfterRewind = await runPreInvocation(
        {
          conversationId: rewindConvId,
          invocationNum: 0,
          lastUserInput: '开始今天的新企划吧',
          transcriptPath: rewindTp,
        },
        tmpRoot,
      );
      const attempt2Sys = (attempt2AfterRewind.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .filter(Boolean);
      expect(attempt2Sys.join('\n')).toContain('[AgyTavern · 当前剧目：星尘学院 #3');
      expect(attempt2Sys.join('\n')).toContain('冷静细致的新任剧目策划');

      // Once attempt2's SYSTEM_MESSAGE steps survive on active trajectory, Turn 2 does NOT duplicate SessionStart
      attempt2Sys.forEach((msg, idx) => {
        fs.appendFileSync(
          rewindTp,
          JSON.stringify({ step_index: 7 + idx, type: 'SYSTEM_MESSAGE', content: msg }) + '\n',
          'utf8',
        );
      });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 7 + attempt2Sys.length, type: 'PLANNER_RESPONSE', content: 'OOC 筹备讨论完毕' }) + '\n',
        'utf8',
      );
      store.saveCampaign({ ...store.getCampaign(rewindCamp.id)!, mode: 'theater' });
      fs.appendFileSync(
        rewindTp,
        JSON.stringify({ step_index: 8 + attempt2Sys.length, type: 'USER_INPUT', content: '开始' }) + '\n',
        'utf8',
      );
      const turn2Start = await runPreInvocation(
        {
          conversationId: rewindConvId,
          invocationNum: 0,
          lastUserInput: '开始',
          transcriptPath: rewindTp,
        },
        tmpRoot,
      );
      const turn2Joined = (turn2Start.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(turn2Joined).not.toContain('[AgyTavern · 当前剧目：星尘学院 #3');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
