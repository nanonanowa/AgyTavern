import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { TavernStore } from '../src/shared/storage.js';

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
});
