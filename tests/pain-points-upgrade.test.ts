import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runPreToolUse } from '../src/hooks/pre-tool-use.js';
import { runStop } from '../src/hooks/stop.js';
import {
  readRecentTurnCommit,
  recordRecentTurnCommit,
} from '../src/shared/turn-commit-marker.js';
import {
  parseTranscriptHeaderMeta,
  resolveOrRegisterConversationBranch,
} from '../src/shared/branch-engine.js';
import { stripLeakedCotBlocks } from '../src/shared/telemetry.js';
import { invokeExtensionAction, runExtensionsAfterCommit } from '../src/shared/extensions.js';
import { formatFrontmatterMarkdown } from '../src/shared/asset-codec.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tavern-upgrade-'));
  tmpDirs.push(dir);
  return dir;
}

function writeJsonl(fp: string, records: Array<Record<string, unknown>>): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Pain Points Upgrade: zero-token stop, read-only director sandbox, local Fork fixes, and dice.draw', () => {
  it('terminates PreInvocation(invocationNum > 0) at 0 tokens after rp_commit_turn and backfills prose on Stop(TERMINAL_CUSTOM_HOOK)', async () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    store.saveCard({
      id: 'card_1',
      name: '艾琳娜',
      description: '律师',
      personality: '',
      scenario: '',
      firstMessage: '开场',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '零Token收尾局', cardId: 'card_1', userName: '玩家' });
    const branch = store.getActiveBranch(camp.id)!;
    const convId = 'conv_zero_tok_1';
    const transcriptDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
    const fullPath = path.join(transcriptDir, 'transcript_full.jsonl');

    store.saveBranch(camp.id, { ...branch, conversationId: convId, transcriptPath });

    // Start of Turn 1 (invocationNum: 0)
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${branch.id}]`,
      },
      { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n推开事务所大门\n</USER_REQUEST>' },
    ]);
    await runPreInvocation(
      { conversationId: convId, invocationNum: 0, lastUserInput: '推开事务所大门', transcriptPath },
      root,
    );

    // Model streams prose and calls rp_commit_turn (without `game`)
    const turn1 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '',
        game: '',
        options: ['上前打招呼'],
        comment: '',
        hud: { 好感: '55' },
        branchId: branch.id,
        conversationId: convId,
        varsSnapshot: { _liveHud: { 好感: '55' } },
      },
      1,
      1,
    );
    recordRecentTurnCommit(store.dataDir, {
      conversationId: convId,
      campaignId: camp.id,
      branchId: branch.id,
      turnId: turn1.id,
      floor: 1,
      arcNumber: 1,
    });

    const recordsAfterCommit = [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${branch.id}]`,
      },
      { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n推开事务所大门\n</USER_REQUEST>' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        content: '午后的阳光洒在橡木办公桌上，艾琳娜抬起头推了推眼镜。',
        tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_commit_turn', args: {} }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        content: `✦ 第 #1 楼已归档（第 1 段） [id:${turn1.id}]`,
      },
    ];
    writeJsonl(transcriptPath, recordsAfterCommit);
    writeJsonl(fullPath, recordsAfterCommit);

    // Host invokes PreInvocation(invocationNum: 1) -> terminates immediately without calling LLM!
    const postToolPre = await runPreInvocation(
      { conversationId: convId, invocationNum: 1, lastUserInput: '推开事务所大门', transcriptPath },
      root,
    );
    expect(postToolPre.terminationBehavior).toBe('terminate');

    // Host invokes Stop with TERMINAL_CUSTOM_HOOK -> backfills streamed prose & clears marker
    const stopOut = await runStop(
      { conversationId: convId, transcriptPath, terminationReason: 'TERMINAL_CUSTOM_HOOK' },
      root,
    );
    expect(stopOut.decision).toBeUndefined();
    expect(readRecentTurnCommit(store.dataDir, convId)).toBeNull();

    const updatedTurn = store.readArcTurns(camp.id, 1)[0];
    expect(updatedTurn.game).toBe('午后的阳光洒在橡木办公桌上，艾琳娜抬起头推了推眼镜。');
    expect(updatedTurn.hud).toEqual({ 好感: '55' });
  });

  it('enforces read-only director sandbox in PreToolUse and deduplicates directly-read lore entries with PreInvocation', async () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    store.saveCard({
      id: 'card_a',
      name: '卡A',
      description: 'desc',
      personality: '',
      scenario: '',
      firstMessage: 'hi',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    store.saveWorldbook({
      id: 'wb_mounted',
      name: '挂载世界书',
      importedAt: new Date().toISOString(),
      entries: [
        {
          uid: 'lore_tower',
          comment: '潮汐钟塔构造',
          content: '潮汐钟塔内部由三层青铜齿轮驱动。',
          keys: ['潮汐钟塔'],
          secondaryKeys: [],
          constant: false,
          enabled: true,
          selective: false,
          order: 100,
          position: 'after_char',
          depth: 4,
          useRegex: false,
        },
      ],
    });
    store.saveWorldbook({
      id: 'wb_unmounted',
      name: '未挂载世界书',
      importedAt: new Date().toISOString(),
      entries: [],
    });

    const camp = store.createCampaign({
      name: '沙盒测试局',
      cardId: 'card_a',
      activeWorldbookIds: ['wb_mounted'],
    });
    const otherCamp = store.createCampaign({ name: '另一局', cardId: 'card_a' });
    const branch = store.getActiveBranch(camp.id)!;
    const convId = 'conv_sandbox_1';
    const brainRoot = path.join(root, 'brain');
    const transcriptPath = path.join(brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
    const ownStepOutput = path.join(brainRoot, convId, '.system_generated', 'steps', '42', 'output.txt');
    const otherStepOutput = path.join(
      brainRoot,
      'conv_other_999',
      '.system_generated',
      'steps',
      '1',
      'output.txt',
    );
    fs.mkdirSync(path.dirname(ownStepOutput), { recursive: true });
    fs.writeFileSync(ownStepOutput, 'truncated mcp output', 'utf8');
    fs.mkdirSync(path.dirname(otherStepOutput), { recursive: true });
    fs.writeFileSync(otherStepOutput, 'secret other chat', 'utf8');

    const refFile = path.join(store.dataDir, 'references', 'setting.md');
    fs.mkdirSync(path.dirname(refFile), { recursive: true });
    fs.writeFileSync(refFile, '# 参考设定', 'utf8');

    const mountedEntryFiles = fs.readdirSync(path.join(store.worldbookDir('wb_mounted'), 'entries'));
    const mountedEntryPath = path.join(
      store.worldbookDir('wb_mounted'),
      'entries',
      mountedEntryFiles.find((f) => f.endsWith('.md'))!,
    );
    const unmountedEntryPath = path.join(store.worldbookDir('wb_unmounted'), 'entries', 'secret.md');
    fs.mkdirSync(path.dirname(unmountedEntryPath), { recursive: true });
    fs.writeFileSync(
      unmountedEntryPath,
      formatFrontmatterMarkdown({ uid: 'secret', comment: 'secret' }, 'hidden'),
      'utf8',
    );

    store.saveBranch(camp.id, { ...branch, conversationId: convId, transcriptPath });
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${branch.id}]`,
      },
      { step_index: 1, type: 'USER_INPUT', content: '开局' },
    ]);
    store.saveConversationHookState(convId, {
      campaignId: camp.id,
      arcNumber: 1,
      injectedLoreUids: {},
      turnCounter: 1,
      lastInjectedAt: new Date().toISOString(),
      transcriptPath,
    });

    // 1. Allowed reads: own step output, data/references, mounted worldbook entry
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'read_file', args: { Path: ownStepOutput } } },
          root,
        )
      ).decision,
    ).toBe('allow');
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'read_file', args: { Path: refFile } } },
          root,
        )
      ).decision,
    ).toBe('allow');
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'read_file', args: { Path: mountedEntryPath } } },
          root,
        )
      ).decision,
    ).toBe('allow');

    // Reading mountedEntryPath recorded `wb:wb_mounted:lore_tower` into `injectedLoreUids` -> next PreInvocation will NOT re-inject it!
    const afterReadState = store.getConversationHookState(convId)!;
    expect(afterReadState.injectedLoreUids['wb:wb_mounted:lore_tower']).toBe(1);
    expect(afterReadState.queriedReferencesLog?.[0]?.relPath).toBe('setting.md');

    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${branch.id}]`,
      },
      { step_index: 1, type: 'USER_INPUT', content: '开局' },
      { step_index: 2, type: 'MODEL_RESPONSE', content: '好的，我们已查阅设定。' },
      { step_index: 3, type: 'USER_INPUT', content: '我们去潮汐钟塔看看' },
    ]);
    const pre2 = await runPreInvocation(
      { conversationId: convId, invocationNum: 0, lastUserInput: '我们去潮汐钟塔看看', transcriptPath },
      root,
    );
    const pre2Joined = (pre2.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
    expect(pre2Joined).not.toContain('潮汐钟塔内部由三层青铜齿轮驱动');

    // 2. Denied calls: write_file, other chat's step output, own transcript.jsonl, unmounted worldbook, other campaign, workshop MCP tool
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'write_file', args: { Path: refFile } } },
          root,
        )
      ).decision,
    ).toBe('deny');
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'read_file', args: { Path: otherStepOutput } } },
          root,
        )
      ).decision,
    ).toBe('deny');
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'read_file', args: { Path: transcriptPath } } },
          root,
        )
      ).decision,
    ).toBe('deny');
    expect(
      (
        await runPreToolUse(
          { conversationId: convId, transcriptPath, toolCall: { name: 'read_file', args: { Path: unmountedEntryPath } } },
          root,
        )
      ).decision,
    ).toBe('deny');
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath,
            toolCall: { name: 'read_file', args: { Path: store.campaignVisualNotesPath(otherCamp.id) } },
          },
          root,
        )
      ).decision,
    ).toBe('deny');
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath,
            toolCall: { name: 'mcp_agy-tavern_agy-tavern_rp_validate_data', args: {} },
          },
          root,
        )
      ).decision,
    ).toBe('deny');
  });

  it('applies all 3 pure-local Fork fixes (strict SYSTEM_MESSAGE header, 0-floor Session-0 live vars inheritance, and lore dedup inheritance)', () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    store.saveCard({
      id: 'c_fork',
      name: '卡',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '开场',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '分叉测试局', cardId: 'c_fork' });
    const mainBranch = store.getActiveBranch(camp.id)!;
    const parentConv = 'conv_parent_0';
    const parentTranscript = path.join(root, 'brain', parentConv, '.system_generated', 'logs', 'transcript.jsonl');

    // Fix 1: Coding conversation whose USER_INPUT / GENERIC tool output quotes an AgyTavern banner must NOT match!
    const codingTranscript = path.join(root, 'brain', 'conv_coding', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(codingTranscript, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: `帮我排查这段日志：[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]`,
      },
      {
        step_index: 1,
        type: 'GENERIC',
        content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]`,
      },
    ]);
    expect(parseTranscriptHeaderMeta(codingTranscript)).toBeNull();
    expect(
      resolveOrRegisterConversationBranch({
        store,
        conversationId: 'conv_coding',
        transcriptPath: codingTranscript,
        hookState: store.getHookState(),
        allowFallback: false,
      }),
    ).toBeNull();

    // Fix 2 & 3: Parent is at 0 committed floors (`initialVars: {}`), user set vars + triggered lore during Session 0 OOC prep, then Forked!
    writeJsonl(parentTranscript, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 1, type: 'USER_INPUT', content: '/ooc 先车卡设好属性' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: '好的，已设定初始属性。' },
    ]);
    store.saveBranch(camp.id, {
      ...mainBranch,
      conversationId: parentConv,
      transcriptPath: parentTranscript,
      initialVars: {}, // already initialized to empty `{}` on bind!
    });
    store.mergeCampaignVars(camp.id, { buildClass: '雾钟学者', agility: 75 }, mainBranch.id);
    store.saveConversationHookState(parentConv, {
      campaignId: camp.id,
      arcNumber: 1,
      injectedLoreUids: { 'wb:test:origin': 1, 'wb:test:future': 3 },
      triggeredLoreLog: [],
      turnCounter: 1,
      lastInjectedAt: new Date().toISOString(),
      transcriptPath: parentTranscript,
    });

    const childConv = 'conv_fork_session0';
    const childTranscript = path.join(root, 'brain', childConv, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(childTranscript, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 1, type: 'USER_INPUT', content: '/ooc 先车卡设好属性' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: '好的，已设定初始属性。' },
      { step_index: 3, type: 'USER_INPUT', content: '从这里分叉正式开演' },
    ]);

    const forkResolved = resolveOrRegisterConversationBranch({
      store,
      conversationId: childConv,
      transcriptPath: childTranscript,
      hookState: store.getHookState(),
      allowFallback: false,
      brainRootOverride: path.join(root, 'brain'),
    });
    expect(forkResolved).not.toBeNull();
    expect(forkResolved!.branch.kind).toBe('fork');
    // Inherited Session 0 live vars instead of being wiped by `initialVars: {}`!
    expect(store.getCampaignVars(camp.id, forkResolved!.branch.id)).toEqual({
      buildClass: '雾钟学者',
      agility: 75,
    });
    // Inherited lore dedup entries up to cutoff turn 1 (excluding future turn 3)
    const childHookState = store.getConversationHookState(childConv);
    expect(childHookState?.injectedLoreUids).toEqual({ 'wb:test:origin': 1 });

    // Also verify inline trailing commit meta-leak stripping preserves final story paragraph
    expect(
      stripLeakedCotBlocks('第一段描写。\n\n她轻轻合上怀表盖。 [+commit now] Let\'s call rp_commit_turn now!'),
    ).toBe('第一段描写。\n\n她轻轻合上怀表盖。');
  });

  it('supports dice.draw without-replacement pools, branch-isolated named decks with reshuffle, silent rolls, and action: "help"', async () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    const camp = store.createCampaign({
      name: '抽牌测试局',
      cardId: '',
      activeExtensionIds: ['dice'],
    });
    const branch = store.getActiveBranch(camp.id)!;

    // 1. Schema introspection (`action: "help"`)
    const helpRes = await invokeExtensionAction({
      store,
      campaign: camp,
      branchId: branch.id,
      card: null,
      preset: null,
      extensionId: 'dice',
      actionName: 'help',
      args: {},
    });
    expect(helpRes.isError).toBeFalsy();
    expect(helpRes.text).toContain('`draw`');

    // 2. Named deck without replacement across 2 turns + automatic reshuffle on 4th draw
    const pool = ['事件A', '事件B', '事件C'];
    const seenFirstCycle: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card: null,
        preset: null,
        extensionId: 'dice',
        actionName: 'draw',
        args: { pool, deck: 'daily_events', count: 1, reason: '日常遭遇' },
      });
      const data = r.data as { drawn: string[]; reshuffled: boolean };
      expect(data.reshuffled).toBe(false);
      seenFirstCycle.push(data.drawn[0]);
    }
    expect(new Set(seenFirstCycle).size).toBe(3);

    // 4th draw reshuffles automatically and avoids back-to-back collision with the 3rd card
    const r4 = await invokeExtensionAction({
      store,
      campaign: camp,
      branchId: branch.id,
      card: null,
      preset: null,
      extensionId: 'dice',
      actionName: 'draw',
      args: { pool, deck: 'daily_events', count: 1 },
    });
    const data4 = r4.data as { drawn: string[]; reshuffled: boolean };
    expect(data4.reshuffled).toBe(true);
    expect(data4.drawn[0]).not.toBe(seenFirstCycle[2]);

    // 3. `silent: true` rolls/draws are excluded from player-facing `ext_dice_rolls` panel
    await invokeExtensionAction({
      store,
      campaign: camp,
      branchId: branch.id,
      card: null,
      preset: null,
      extensionId: 'dice',
      actionName: 'clear_history',
      args: {},
    });
    await invokeExtensionAction({
      store,
      campaign: camp,
      branchId: branch.id,
      card: null,
      preset: null,
      extensionId: 'dice',
      actionName: 'roll',
      args: { expr: '1d20', reason: '纯幕后风味骰', silent: true },
    });
    const postSilentOnly = await runExtensionsAfterCommit({
      store,
      campaign: camp,
      branchId: branch.id,
      card: null,
      preset: null,
      draft: {
        mode: 'theater',
        userMessage: '走',
        game: '正文',
        options: [],
        comment: '',
        tags: {},
        panels: [],
      },
    });
    expect(postSilentOnly.draft.panels.find((p) => p.key === 'ext_dice_rolls')).toBeUndefined();
  });
});
