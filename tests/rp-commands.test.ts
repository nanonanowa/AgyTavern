import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { TavernStore } from '../src/shared/storage.js';
import { createAppEngineRuntime } from '../src/core/state-builder.js';
import { handleUiDispatch } from '../src/core/ui-dispatcher.js';
import {
  drainPendingConversationTitleUpdates,
  enqueueConversationTitleUpdate,
  formatCampaignConversationTitle,
  listPendingConversationTitleUpdates,
} from '../src/shared/conversation-title.js';

function mdOf(out: Awaited<ReturnType<typeof runPreInvocation>>): string {
  return (out.injectSteps || [])
    .map((s) => String(s.systemMessage.metadata?.user_markdown || ''))
    .filter(Boolean)
    .join('\n\n');
}

describe('Web/CLI-friendly /rp zero-token subcommand suite', () => {
  it('supports card listing, /rp new (theater & ooc), greeting, preset/module toggles, worldbook/ext, note, persona, vars, star, find, and export', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-rp-cmds-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card1 = store.saveCard({
        id: 'lantern_keeper',
        name: '雾港守灯人',
        description: '守望旧港口灯塔的孤僻青年。',
        personality: '寡言、警惕',
        scenario: '暴雨夜灯塔门口。',
        firstMessage: '「{{user}}，外面的风浪可不适合赶路。」{{char}}拎起煤油灯。',
        alternateGreetings: ['备选开场：{{user}}在雾中捡到{{char}}遗落的黄铜怀表。'],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: ['悬疑', '海港'],
        importedAt: '2026-01-01T00:00:00.000Z',
      });
      const card2 = store.saveCard({
        id: 'clock_maker',
        name: '钟表匠学徒',
        description: '热衷拆装机械表的学徒。',
        personality: '话多、好奇',
        scenario: '钟表铺阁楼。',
        firstMessage: '你好，{{user}}！',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: ['日常'],
        importedAt: '2026-01-01T00:00:00.000Z',
      });
      const wb1 = store.saveWorldbook({
        id: 'wb_harbor',
        name: '旧港志',
        importedAt: '2026-01-01T00:00:00.000Z',
        entries: [
          {
            uid: 'e1',
            comment: '雾笛',
            content: '三短一长表示禁航。',
            keys: ['雾笛'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 10,
            position: 'after_char',
            depth: 4,
            useRegex: false,
          },
        ],
      });
      const presetA = store.savePreset({
        id: 'preset_a',
        name: '写实冷硬预设',
        importedAt: '2026-01-01T00:00:00.000Z',
        personaRolePrompt: '克制白描。',
        modules: [
          {
            id: 'style_cold',
            name: '冷峻风格',
            category: '文风',
            content: '冷峻白描',
            enabled: true,
            placement: 'system',
            radioGroup: 'tone',
          },
          {
            id: 'style_warm',
            name: '温情风格',
            category: '文风',
            content: '温和细腻',
            enabled: false,
            placement: 'system',
            radioGroup: 'tone',
          },
        ],
        outputContractTheater: '输出纯净正文。',
        outputContractChat: '自由 OOC。',
      });
      const presetB = store.savePreset({
        id: 'preset_b',
        name: '轻小说预设',
        importedAt: '2026-01-01T00:00:00.000Z',
        personaRolePrompt: '轻快第一人称。',
        modules: [],
        outputContractTheater: '输出纯净正文。',
        outputContractChat: '自由 OOC。',
      });
      store.saveConfig({ activePresetId: presetA.id });
      const persona = store.savePersona({
        name: '林远',
        description: '带着旧海图的测绘员',
      });

      const convId = 'conv-web-1';

      // 1. Bare /rp on blank conversation keeps sidecar pill + ready phrase + concise command hint (without dumping card list)
      const bareRp = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp' },
        tmpRoot,
      );
      expect(bareRp.terminationBehavior).toBe('terminate');
      const bareMd = mdOf(bareRp);
      expect(bareMd).toContain('AgyTavern 会话已就绪');
      expect(bareMd).toContain('sidecar://agy-tavern/reader/');
      expect(bareMd).toContain('/rp cards');
      expect(bareMd).toContain('/rp new');
      expect(bareMd).not.toContain('雾港守灯人');

      // 2. /rp help & /rp cards
      const helpOut = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp help' },
        tmpRoot,
      );
      expect(helpOut.terminationBehavior).toBe('terminate');
      expect(mdOf(helpOut)).toContain('/rp new');

      const cardsOut = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp cards' },
        tmpRoot,
      );
      expect(mdOf(cardsOut)).toContain(card1.name);
      expect(mdOf(cardsOut)).toContain(card2.name);

      // 3. /rp new 2 ooc creates & binds an OOC campaign with card #2 (alphabetically 钟表匠学徒 / 雾港守灯人)
      const sortedCards = store.listCards();
      const lanternIdx = sortedCards.findIndex((c) => c.id === card1.id) + 1;
      const newOoc = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: `/rp new ${lanternIdx} ooc 1` },
        tmpRoot,
      );
      expect(newOoc.terminationBehavior).toBe('terminate');
      const newMd = mdOf(newOoc);
      expect(newMd).toContain('已新开并绑定剧目');
      expect(newMd).toContain('OOC 筹备模式');
      expect(newMd).toContain('备选开场');
      expect(newMd).toContain('雾港守灯人');

      const boundCamp = store.listCampaigns().find((c) => c.cardId === card1.id)!;
      expect(boundCamp.mode).toBe('chat');
      expect(boundCamp.greetingIndex).toBe(1);

      // 4. Before Turn 1 (sessionInjected === false), /rp new can cleanly switch to another card and delete unused shell
      const clockIdx = sortedCards.findIndex((c) => c.id === card2.id) + 1;
      const switchedCard = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: `/rp new ${clockIdx}` },
        tmpRoot,
      );
      expect(mdOf(switchedCard)).toContain(card2.name);
      expect(store.getCampaign(boundCamp.id)).toBeNull();

      // Switch back to lantern_keeper for full command testing
      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: `/rp new ${card1.id}` },
        tmpRoot,
      );
      const activeCamp = store.listCampaigns().find((c) => c.cardId === card1.id)!;
      const activeBranch = store.getActiveBranch(activeCamp.id)!;

      // 5. /rp greeting & /rp greeting 1
      const gList = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp greeting' },
        tmpRoot,
      );
      expect(mdOf(gList)).toContain('#0');
      expect(mdOf(gList)).toContain('#1');

      const gSwitch = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp greeting 1' },
        tmpRoot,
      );
      expect(mdOf(gSwitch)).toContain('已切换开场白为 **#1**');
      expect(store.getCampaign(activeCamp.id)?.greetingIndex).toBe(1);

      // 6. /rp preset, toggle module with radioGroup mutual exclusion, and switch preset
      const presetList = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp preset' },
        tmpRoot,
      );
      expect(mdOf(presetList)).toContain(presetA.name);
      expect(mdOf(presetList)).toContain('冷峻风格');

      const modToggle = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp preset toggle 2' },
        tmpRoot,
      );
      expect(mdOf(modToggle)).toContain('已开启模块 **温情风格**');
      expect(mdOf(modToggle)).toContain('冷峻风格');
      const reloadedPresetA = store.getPreset(presetA.id)!;
      expect(reloadedPresetA.modules.find((m) => m.id === 'style_warm')?.enabled).toBe(true);
      expect(reloadedPresetA.modules.find((m) => m.id === 'style_cold')?.enabled).toBe(false);

      const presetSwitch = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: `/rp preset use ${presetB.id}` },
        tmpRoot,
      );
      expect(mdOf(presetSwitch)).toContain(presetB.name);
      expect(store.getCampaign(activeCamp.id)?.presetId).toBe(presetB.id);

      // 7. /rp wb on & off
      const wbOn = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp wb on 1' },
        tmpRoot,
      );
      expect(mdOf(wbOn)).toContain('已挂载世界书');
      expect(store.getCampaign(activeCamp.id)?.activeWorldbookIds).toContain(wb1.id);

      const wbOff = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: `/rp wb off ${wb1.name}` },
        tmpRoot,
      );
      expect(mdOf(wbOff)).toContain('已卸载世界书');
      expect(store.getCampaign(activeCamp.id)?.activeWorldbookIds).not.toContain(wb1.id);

      // 8. /rp ext on dice & off dice
      const extOn = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp ext on dice' },
        tmpRoot,
      );
      expect(mdOf(extOn)).toContain('已挂载扩展');
      expect(store.getCampaign(activeCamp.id)?.activeExtensionIds).toContain('dice');

      // 9. /rp note & /rp note clear
      const noteSet = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp note 保持雨夜悬疑基调' },
        tmpRoot,
      );
      expect(mdOf(noteSet)).toContain('保持雨夜悬疑基调');
      expect(store.getCampaign(activeCamp.id)?.authorsNote).toBe('保持雨夜悬疑基调');

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp note clear' },
        tmpRoot,
      );
      expect(store.getCampaign(activeCamp.id)?.authorsNote).toBe('');

      // 10. /rp persona use & set
      const pUse = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: `/rp persona use ${persona.name}` },
        tmpRoot,
      );
      expect(mdOf(pUse)).toContain('林远');
      expect(store.getCampaign(activeCamp.id)?.userName).toBe('林远');

      const pSet = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp persona set 旅人 | 来自北方的钟表匠' },
        tmpRoot,
      );
      expect(mdOf(pSet)).toContain('旅人');
      expect(store.getCampaign(activeCamp.id)?.userPersona).toBe('来自北方的钟表匠');

      // 11. /rp vars set & del
      const vSet = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp vars set 好感=72' },
        tmpRoot,
      );
      expect(mdOf(vSet)).toContain('72');
      expect(store.getCampaignVars(activeCamp.id, activeBranch.id)).toEqual({ 好感: 72 });

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp vars del 好感' },
        tmpRoot,
      );
      expect(store.getCampaignVars(activeCamp.id, activeBranch.id)).toEqual({});

      // Seed 2 turns so star, find, status, and export can be verified
      store.appendTurn(
        activeCamp.id,
        {
          mode: 'theater',
          userMessage: '推开灯塔铁门',
          game: '雨丝斜打在青铜门环上，守灯人递出一枚生锈的钥匙。',
          options: ['接过钥匙'],
          comment: '',
          branchId: activeBranch.id,
        },
        1,
        1,
      );
      store.appendTurn(
        activeCamp.id,
        {
          mode: 'theater',
          userMessage: '走上旋转楼梯',
          game: '塔顶透镜缓缓转动，穿透厚重海雾。',
          options: [],
          comment: '',
          branchId: activeBranch.id,
        },
        2,
        1,
      );

      // 12. /rp star, /rp find, /rp unstar
      const starOut = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp star #1 氛围很棒' },
        tmpRoot,
      );
      expect(mdOf(starOut)).toContain('已标星第 **#1** 楼');
      expect(store.readAllTurns(activeCamp.id)[0].starred).toBe(true);
      expect(store.readAllTurns(activeCamp.id)[0].starNote).toBe('氛围很棒');

      const findStarred = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp find starred' },
        tmpRoot,
      );
      expect(mdOf(findStarred)).toContain('氛围很棒');

      const findKw = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp find 钥匙' },
        tmpRoot,
      );
      expect(mdOf(findKw)).toContain('青铜门环');

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp unstar 1' },
        tmpRoot,
      );
      expect(store.readAllTurns(activeCamp.id)[0].starred).toBe(false);

      // 13. /rp status
      const statusOut = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp status' },
        tmpRoot,
      );
      expect(mdOf(statusOut)).toContain('共 2 楼');
      expect(mdOf(statusOut)).toContain(presetB.name);

      // 14. /rp export md & bundle
      const expMd = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp export md' },
        tmpRoot,
      );
      expect(mdOf(expMd)).toContain('已导出');
      expect(mdOf(expMd)).toContain('.md');

      const expBundle = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp export bundle' },
        tmpRoot,
      );
      expect(mdOf(expBundle)).toContain('.agytavern-bundle.json');
      const exportFiles = fs.readdirSync(path.join(store.dataDir, 'exports'));
      expect(exportFiles.some((f) => f.endsWith('.md'))).toBe(true);
      expect(exportFiles.some((f) => f.endsWith('.agytavern-bundle.json'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('syncs and queues Antigravity conversation titles on bind, rename_campaign, rename_branch, and /rp title', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-conv-title-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_anko',
        name: '骰娘殿堂',
        description: '安科工坊',
        personality: '',
        scenario: '',
        firstMessage: '欢迎来到骰娘殿堂',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
      });

      expect(
        formatCampaignConversationTitle({ name: '骰娘殿堂 #1' }, { kind: 'main', label: '主线' }),
      ).toBe('骰娘殿堂 #1');
      expect(
        formatCampaignConversationTitle(
          { name: '骰娘殿堂 #1' },
          { kind: 'fork', label: '分支 2' },
        ),
      ).toBe('骰娘殿堂 #1 · 分支 2');
      expect(
        formatCampaignConversationTitle(
          { name: '骰娘殿堂 #1' },
          { kind: 'fork', label: '骰娘殿堂 #1 · 支线' },
        ),
      ).toBe('骰娘殿堂 #1 · 支线');

      // Codex threads are always skipped
      expect(enqueueConversationTitleUpdate(store, 'codex:thread-1', '不应入队')).toBe(false);

      // 1. /rp new 1 automatically enqueues the new campaign title for this conversation
      const convMain = 'conv-title-main-1';
      const newRes = await runPreInvocation(
        { conversationId: convMain, invocationNum: 0, lastUserInput: '/rp new 1' },
        tmpRoot,
      );
      expect(mdOf(newRes)).toContain('已新开并绑定剧目');
      const queuedAfterBind = listPendingConversationTitleUpdates(store);
      expect(queuedAfterBind).toHaveLength(1);
      expect(queuedAfterBind[0].conversationId).toBe(convMain);
      expect(queuedAfterBind[0].title).toBe(card.name);

      // 2. /rp title shows current title when bare, and renames campaign + queues title when given args
      const bareTitle = await runPreInvocation(
        { conversationId: convMain, invocationNum: 0, lastUserInput: '/rp title' },
        tmpRoot,
      );
      expect(mdOf(bareTitle)).toContain(card.name);

      const renamedCmd = await runPreInvocation(
        { conversationId: convMain, invocationNum: 0, lastUserInput: '/rp title 逆转裁判安科 · 艾琳娜' },
        tmpRoot,
      );
      expect(mdOf(renamedCmd)).toContain('逆转裁判安科 · 艾琳娜');
      const camp = store.listCampaigns()[0];
      expect(camp.name).toBe('逆转裁判安科 · 艾琳娜');
      expect(listPendingConversationTitleUpdates(store)[0].title).toBe('逆转裁判安科 · 艾琳娜');

      // 3. Add a fork branch + a codex branch, then rename_campaign & rename_branch via UI dispatcher
      const convFork = 'conv-title-fork-2';
      const forkBr = store.saveBranch(camp.id, {
        id: 'br_fork_test',
        label: '分支 2',
        arcNumber: 1,
        kind: 'fork',
        conversationId: convFork,
        compactionCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      store.saveBranch(camp.id, {
        id: 'br_codex_test',
        label: 'Codex 分支',
        arcNumber: 1,
        kind: 'fork',
        conversationId: 'codex:ignored-thread',
        compactionCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const rt = createAppEngineRuntime(store);
      const sidecarCtx = { host: 'agy-sidecar' as const };
      await handleUiDispatch(rt, {
        action: 'update_campaign',
        payload: { action: 'rename_campaign', campaignId: camp.id, name: '霞关法庭物语' },
        sessionCtx: sidecarCtx,
      });
      const queuedMap1 = new Map(
        listPendingConversationTitleUpdates(store).map((e) => [e.conversationId, e.title]),
      );
      expect(queuedMap1.get(convMain)).toBe('霞关法庭物语');
      expect(queuedMap1.get(convFork)).toBe('霞关法庭物语 · 分支 2');
      expect(queuedMap1.has('codex:ignored-thread')).toBe(false);

      await handleUiDispatch(rt, {
        action: 'update_campaign',
        payload: {
          action: 'rename_branch',
          campaignId: camp.id,
          branchId: forkBr.id,
          label: '九条线',
        },
        sessionCtx: sidecarCtx,
      });
      const queuedMap2 = new Map(
        listPendingConversationTitleUpdates(store).map((e) => [e.conversationId, e.title]),
      );
      expect(queuedMap2.get(convFork)).toBe('霞关法庭物语 · 九条线');

      // 4. Drain pending queue against mock ConversationService/UpdateConversation
      const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
      enqueueConversationTitleUpdate(store, 'conv-gone-404', '已删对话');
      enqueueConversationTitleUpdate(store, 'conv-retry-503', '临时失败');

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        calls.push({
          url,
          headers: (init?.headers || {}) as Record<string, string>,
          body,
        });
        if (body.conversationId === 'conv-gone-404') {
          return new Response('{}', { status: 404 });
        }
        if (body.conversationId === 'conv-retry-503') {
          return new Response('{}', { status: 503 });
        }
        return new Response('{"conversation":{}}', { status: 200 });
      }) as typeof fetch;

      const drained = await drainPendingConversationTitleUpdates(store, {
        lsAddress: '127.0.0.1:43210',
        csrfToken: 'tok_test_123',
        fetchImpl: mockFetch,
      });
      expect(drained.processed).toBe(4);
      expect(drained.succeeded).toBe(2);
      expect(drained.remaining).toBe(1); // 404 dropped, 200 cleared, 503 retained for retry

      const mainCall = calls.find((c) => c.body.conversationId === convMain)!;
      expect(mainCall.url).toBe('http://127.0.0.1:43210/product.v1.ConversationService/UpdateConversation');
      expect(mainCall.headers['Connect-Protocol-Version']).toBe('1');
      expect(mainCall.headers['x-antigravity-csrf-token']).toBe('tok_test_123');
      expect(mainCall.body.annotations).toEqual({ title: '霞关法庭物语' });

      const remaining = listPendingConversationTitleUpdates(store);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].conversationId).toBe('conv-retry-503');
      expect(remaining[0].attempts).toBe(1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
