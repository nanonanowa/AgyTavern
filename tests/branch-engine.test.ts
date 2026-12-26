import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import {
  buildBranchTreeSummaries,
  formatBranchLabel,
  formatBranchTreeJumpMarkdown,
  getBranchAncestryTurns,
  parseTranscriptHeaderMeta,
  resolveBranchFromTurnBeacon,
  resolveOrRegisterConversationBranch,
} from '../src/shared/branch-engine.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';

function writeTranscript(
  brainRoot: string,
  convId: string,
  headerLine: string,
  turnIds: Array<{ floor: number; arc: number; id: string }>,
  userTurns = turnIds.length,
): string {
  const dir = path.join(brainRoot, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, 'transcript.jsonl');
  const lines: string[] = [
    JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 0, content: headerLine }),
  ];
  let step = 1;
  for (let i = 0; i < Math.max(userTurns, turnIds.length); i++) {
    lines.push(
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: step++,
        content: `<USER_REQUEST>\n行动 ${i + 1}\n</USER_REQUEST>`,
      }),
    );
    const ref = turnIds[i];
    if (ref) {
      lines.push(
        JSON.stringify({
          type: 'GENERIC',
          step_index: step++,
          content: `✦ 第 #${ref.floor} 楼已归档（第 ${ref.arc} 段） [id:${ref.id}]`,
        }),
      );
    }
  }
  fs.writeFileSync(fp, lines.join('\n') + '\n', 'utf8');
  return fp;
}

describe('Branch DAG, Infinite Forking & Per-Branch Compaction', () => {
  it('lazily migrates legacy linear multi-arc campaigns without losing top-level archives or snapshots', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-branch-mig-'));
    const store = new TavernStore(tmpRoot);
    const card = store.saveCard({
      id: 'card_clockwork',
      name: '钟楼守望者',
      description: 'desc',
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
    const camp = store.createCampaign({ name: '钟楼奇案', cardId: card.id });

    // Simulate legacy pre-branch-DAG disk layout: arc-1 + arc-2 + top-level archive/tail/vars/snapshots
    const t1 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u1', game: 'g1', options: [], comment: '' },
      1,
      1,
    );
    const t2 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u2', game: 'g2', options: [], comment: '' },
      2,
      1,
    );
    store.saveCampaign({ ...camp, arcNumber: 2, compactionCount: 1 });
    const t3 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u3', game: 'g3', options: [], comment: '' },
      3,
      2,
    );

    const campDir = path.join(store.dataDir, 'campaigns', camp.id);
    fs.writeFileSync(path.join(campDir, 'archive.md'), '# Legacy Arc 2 Archive\n', 'utf8');
    fs.writeFileSync(
      path.join(campDir, 'handoff-tail.json'),
      JSON.stringify([{ floor: 2, arc: 1, mode: 'theater', userMessage: 'u2', game: 'g2' }]),
      'utf8',
    );
    fs.writeFileSync(path.join(campDir, 'vars.json'), JSON.stringify({ clues: 3 }), 'utf8');
    fs.mkdirSync(path.join(campDir, 'archive-snapshots'), { recursive: true });
    fs.writeFileSync(
      path.join(campDir, 'archive-snapshots', 'arc-1_old.md'),
      '# Old Snap\n',
      'utf8',
    );

    const branches = store.ensureBranches(camp.id);
    expect(branches.map((b) => b.id)).toEqual(['main_arc1', 'main_arc2']);
    expect(branches[1].parentBranchId).toBe('main_arc1');
    expect(branches[1].forkedFromTurnId).toBe(t2.id);

    // Migrated cleanly into main_arc2 while leaving legacy files untouched
    expect(store.getArchive(camp.id, 'main_arc2').trim()).toBe('# Legacy Arc 2 Archive');
    expect(store.getArchive(camp.id, 'main_arc1')).toBe('');
    expect(store.getCampaignVars(camp.id, 'main_arc2')).toEqual({ clues: 3 });
    expect(store.getHandoffTail(camp.id, 'main_arc2')).toHaveLength(1);
    expect(store.listArchiveSnapshots(camp.id, 'main_arc2').map((s) => s.filename)).toContain(
      'arc-1_old.md',
    );
    expect(fs.existsSync(path.join(campDir, 'archive.md'))).toBe(true);

    // Ancestry on main_arc2 cleanly separates Arc 1 prior turns & Arc 2 current turns
    const refreshed = store.getCampaign(camp.id)!;
    const ancestry = getBranchAncestryTurns({
      store,
      campaign: refreshed,
      branch: branches[1],
    });
    expect(ancestry.priorArcTurns.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect(ancestry.currentArcTurns.map((t) => t.id)).toEqual([t3.id]);
  });

  it('supports forking Arc 1 AFTER Arc 2 exists, nested Fork-of-Fork, and independent per-branch compaction', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-branch-dag-'));
    const brainRoot = path.join(tmpRoot, 'mock-brain');
    const store = new TavernStore(tmpRoot);

    const card = store.saveCard({
      id: 'card_harbor',
      name: '雾港灯塔',
      description: '灯塔设定',
      personality: '',
      scenario: '',
      firstMessage: '雾气笼罩港口。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '雾港夜巡', cardId: card.id });

    // 1. Arc 1 plays 3 floors on conv-arc1 with evolving varsSnapshots
    const s1 = await runPreInvocation(
      { conversationId: 'conv-arc1', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );
    const s1Text = (s1.injectSteps || []).map((x) => x.systemMessage.systemMessage).join('\n');
    expect(s1Text).toContain(`id:${camp.id}`);
    expect(s1Text).toContain('分支:main_arc1');

    const t1 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '登塔',
        game: '一楼大厅',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        conversationId: 'conv-arc1',
        varsSnapshot: { trust: 10 },
      },
      1,
      1,
    );
    const t2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '检查日志',
        game: '二楼密室（关键分叉点）',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        parentTurnId: t1.id,
        conversationId: 'conv-arc1',
        varsSnapshot: { trust: 20, keyFound: true },
      },
      2,
      1,
    );
    const t3 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '走正门',
        game: '主线三楼剧情',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        parentTurnId: t2.id,
        conversationId: 'conv-arc1',
        varsSnapshot: { trust: 30, route: 'main' },
      },
      3,
      1,
    );
    const arc1Header = `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:main_arc1]`;
    const convArc1Path = writeTranscript(brainRoot, 'conv-arc1', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
      { floor: 3, arc: 1, id: t3.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc1')!,
      conversationId: 'conv-arc1',
      transcriptPath: convArc1Path,
      lastSyncedHeadTurnId: t3.id,
    });
    store.saveCampaignVars(camp.id, { trust: 30, route: 'main' }, 'main_arc1');

    // 2. Compact main_arc1 -> main_arc2 and play floor #4 on main_arc2
    const compMain = store.commitArchiveAndAdvanceArc(camp.id, '# MAIN_ARC2_ARCHIVE\n主线档案', {
      advanceArc: true,
      keepTailTurns: 2,
      branchId: 'main_arc1',
      turnsOverride: [t1, t2, t3],
    });
    expect(compMain.branch.id).toBe('main_arc2');
    expect(compMain.meta.pendingNextBranchId).toBe('main_arc2');

    const s2 = await runPreInvocation(
      { conversationId: 'conv-arc2', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );
    const s2Text = (s2.injectSteps || []).map((x) => x.systemMessage.systemMessage).join('\n');
    expect(s2Text).toContain('MAIN_ARC2_ARCHIVE');
    expect(s2Text).toContain('分支:main_arc2');

    const t4 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '主线继续',
        game: '主线第二段第四楼',
        options: [],
        comment: '',
        branchId: 'main_arc2',
        parentTurnId: t3.id,
        conversationId: 'conv-arc2',
        varsSnapshot: { trust: 50, route: 'main_arc2' },
      },
      4,
      2,
    );
    const arc2Header = `[AgyTavern · 当前剧目：${camp.name} | 第 2 段 | id:${camp.id} | 分支:main_arc2]`;
    const convArc2Path = writeTranscript(brainRoot, 'conv-arc2', arc2Header, [
      { floor: 4, arc: 2, id: t4.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc2')!,
      conversationId: 'conv-arc2',
      transcriptPath: convArc2Path,
      lastSyncedHeadTurnId: t4.id,
    });

    // 3. Go BACK to Arc 1 and Fork at floor #2 (while main_arc2 already exists!)
    const convFork1Path = writeTranscript(
      brainRoot,
      'conv-fork1',
      arc1Header,
      [
        { floor: 1, arc: 1, id: t1.id },
        { floor: 2, arc: 1, id: t2.id },
      ],
      3, // user just sent the 3rd prompt on the forked tab
    );
    expect(parseTranscriptHeaderMeta(convFork1Path)?.arcNumber).toBe(1);

    // Enable visible hook notices to verify Fork auto-detection banner when debug banners are shown
    store.saveConfig({ hideHookNotices: false });
    const preFork1 = await runPreInvocation(
      {
        conversationId: 'conv-fork1',
        invocationNum: 0,
        lastUserInput: '我选择砸开暗门走秘道',
        transcriptPath: convFork1Path,
      },
      tmpRoot,
    );
    // Should emit subtle zero-token Fork auto-detection banner
    const forkNotice = (preFork1.injectSteps || []).find(
      (s) => typeof s.systemMessage.metadata?.user_markdown === 'string',
    );
    expect(String(forkNotice?.systemMessage.metadata?.user_markdown)).toContain('已自动识别新分支');

    const fork1 = store.findBranchByConversation(camp.id, 'conv-fork1')!;
    expect(fork1).toBeTruthy();
    expect(fork1.kind).toBe('fork');
    expect(fork1.arcNumber).toBe(1);
    expect(fork1.parentBranchId).toBe('main_arc1');
    expect(fork1.forkedFromTurnId).toBe(t2.id);
    expect(fork1.forkedFromFloor).toBe(2);

    // Fork 1 MUST have empty archive (Arc 1 start) and #2's exact varsSnapshot, NOT main_arc2's!
    expect(store.getArchive(camp.id, fork1.id)).toBe('');
    expect(store.getCampaignVars(camp.id, fork1.id)).toEqual({ trust: 20, keyFound: true });
    // Main Arc 2 MUST remain 100% intact!
    expect(store.getArchive(camp.id, 'main_arc2')).toContain('MAIN_ARC2_ARCHIVE');

    // Commit turn #3' on fork1 (written to arc-1.jsonl!)
    const t3Fork = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '我选择砸开暗门走秘道',
        game: '分支1秘道剧情',
        options: [],
        comment: '',
        branchId: fork1.id,
        parentTurnId: t2.id,
        conversationId: 'conv-fork1',
        varsSnapshot: { trust: 25, route: 'secret_tunnel' },
      },
      3,
      1,
    );
    writeTranscript(brainRoot, 'conv-fork1', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
      { floor: 3, arc: 1, id: t3Fork.id },
    ]);

    // 4. Nested Fork-of-Fork: Fork inside conv-fork1 AFTER #3'
    const convFork2Path = writeTranscript(
      brainRoot,
      'conv-fork2',
      arc1Header,
      [
        { floor: 1, arc: 1, id: t1.id },
        { floor: 2, arc: 1, id: t2.id },
        { floor: 3, arc: 1, id: t3Fork.id },
      ],
      4,
    );
    const resolvedFork2 = resolveOrRegisterConversationBranch({
      store,
      conversationId: 'conv-fork2',
      transcriptPath: convFork2Path,
      fallbackCampaignId: camp.id,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    })!;
    expect(resolvedFork2.isNewlyForked).toBe(true);
    const fork2 = resolvedFork2.branch;
    expect(fork2.parentBranchId).toBe(fork1.id);
    expect(fork2.forkedFromTurnId).toBe(t3Fork.id);
    expect(store.getCampaignVars(camp.id, fork2.id)).toEqual({
      trust: 25,
      route: 'secret_tunnel',
    });

    const t4Fork2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '继续深入地底',
        game: '分支2地底剧情',
        options: [],
        comment: '',
        branchId: fork2.id,
        parentTurnId: t3Fork.id,
        conversationId: 'conv-fork2',
        varsSnapshot: { trust: 28, route: 'deep_cave' },
      },
      4,
      1,
    );
    writeTranscript(brainRoot, 'conv-fork2', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
      { floor: 3, arc: 1, id: t3Fork.id },
      { floor: 4, arc: 1, id: t4Fork2.id },
    ]);

    // Verify ZERO cross-branch spoiler leakage on fork2!
    const fork2Ancestry = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: fork2,
    });
    expect(fork2Ancestry.allAncestryTurns.map((t) => t.id)).toEqual([
      t1.id,
      t2.id,
      t3Fork.id,
      t4Fork2.id,
    ]);
    expect(fork2Ancestry.allAncestryTurns.some((t) => t.id === t3.id || t.id === t4.id)).toBe(false);

    // 5. Independent Per-Branch Compaction on fork1!
    const fork1Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: fork1,
    });
    const compFork1 = store.commitArchiveAndAdvanceArc(camp.id, '# FORK1_ARC2_ARCHIVE\n秘道专属档案', {
      advanceArc: true,
      keepTailTurns: 2,
      branchId: fork1.id,
      turnsOverride: fork1Anc.currentArcTurns,
    });
    const fork1Arc2 = compFork1.branch;
    expect(fork1Arc2.parentBranchId).toBe(fork1.id);
    expect(fork1Arc2.arcNumber).toBe(2);
    expect(fork1Arc2.id).not.toBe('main_arc2');

    // Main Arc 2 archive MUST STILL BE UNTOUCHED!
    expect(store.getArchive(camp.id, 'main_arc2')).toContain('MAIN_ARC2_ARCHIVE');
    expect(store.getArchive(camp.id, fork1Arc2.id)).toContain('FORK1_ARC2_ARCHIVE');

    // Opening a brand-new conversation via /rp-start claims fork1Arc2 and injects FORK1_ARC2_ARCHIVE (not main_arc2!)
    const sFork1Arc2 = await runPreInvocation(
      { conversationId: 'conv-fork1-arc2', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );
    const sFork1Arc2Text = (sFork1Arc2.injectSteps || [])
      .map((x) => x.systemMessage.systemMessage)
      .join('\n');
    expect(sFork1Arc2Text).toContain('FORK1_ARC2_ARCHIVE');
    expect(sFork1Arc2Text).not.toContain('MAIN_ARC2_ARCHIVE');
    expect(store.getCampaign(camp.id)!.pendingNextBranchId).toBeUndefined();

    // Ancestry of fork1Arc2 sees strictly [t1, t2, t3Fork] as priorArcTurns (ZERO t3 or t4!)
    const fork1Arc2Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: store.getBranch(camp.id, fork1Arc2.id)!,
    });
    expect(fork1Arc2Anc.priorArcTurns.map((t) => t.id)).toEqual([t1.id, t2.id, t3Fork.id]);
    expect(fork1Arc2Anc.currentArcTurns).toEqual([]);

    // 6. Forking Arc 2 inherits MAIN_ARC2_ARCHIVE!
    const convForkArc2Path = writeTranscript(
      brainRoot,
      'conv-fork-arc2',
      arc2Header,
      [{ floor: 4, arc: 2, id: t4.id }],
      2,
    );
    const resolvedForkArc2 = resolveOrRegisterConversationBranch({
      store,
      conversationId: 'conv-fork-arc2',
      transcriptPath: convForkArc2Path,
      fallbackCampaignId: camp.id,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    })!;
    expect(resolvedForkArc2.isNewlyForked).toBe(true);
    expect(resolvedForkArc2.branch.parentBranchId).toBe('main_arc2');
    expect(store.getArchive(camp.id, resolvedForkArc2.branch.id)).toContain('MAIN_ARC2_ARCHIVE');
    const forkArc2Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: resolvedForkArc2.branch,
    });
    expect(forkArc2Anc.priorArcTurns.map((t) => t.id)).toEqual([t1.id, t2.id, t3.id]);
    expect(forkArc2Anc.currentArcTurns.map((t) => t.id)).toEqual([t4.id]);

    // 7. DFS Branch Tree summary & jump markdown includes all branches with proper depths
    const tree = buildBranchTreeSummaries({
      store,
      campaign: store.getCampaign(camp.id)!,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    });
    expect(tree.length).toBeGreaterThanOrEqual(6);
    const fork2Node = tree.find((b) => b.id === fork2.id)!;
    const fork1Node = tree.find((b) => b.id === fork1.id)!;
    expect(fork2Node.depth).toBe(fork1Node.depth + 1);
    const jumpMd = formatBranchTreeJumpMarkdown({
      entries: [{ campaign: store.getCampaign(camp.id)!, cardName: card.name, branches: tree }],
      currentConversationId: 'conv-fork2',
    });
    expect(jumpMd).toContain('conversation://conv-arc1');
    expect(jumpMd).toContain('conversation://conv-arc2');
    expect(jumpMd).toContain('conversation://conv-fork1');
    expect(jumpMd).toContain('conversation://conv-fork2');
    expect(jumpMd).toContain('当前对话');
  });

  it('intercepts /sessions, /ooc on|off, bare /ooc, and bare /theater locally with terminate + sealing systemMessage', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-local-slash-'));
    const store = new TavernStore(tmpRoot);
    const card = store.saveCard({
      id: 'card_local',
      name: '茶馆掌柜',
      description: 'desc',
      personality: '',
      scenario: '',
      firstMessage: '请进。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '茶馆闲谈', cardId: card.id });
    await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );

    // 1. /sessions -> local terminate + user_markdown jump link + short sealing systemMessage
    const resSessions = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/sessions' },
      tmpRoot,
    );
    expect(resSessions.terminationBehavior).toBe('terminate');
    expect(resSessions.injectSteps).toHaveLength(1);
    const sessStep = resSessions.injectSteps![0].systemMessage;
    expect(String(sessStep.metadata?.user_markdown)).toContain('conversation://conv-local-1');
    expect(sessStep.systemMessage).toContain('已结案');
    expect(sessStep.systemMessage).not.toContain('conversation://conv-local-1');

    // 2. /ooc on -> switches campaign.mode to chat & terminates locally
    const resOocOn = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/ooc on' },
      tmpRoot,
    );
    expect(resOocOn.terminationBehavior).toBe('terminate');
    expect(store.getCampaign(camp.id)!.mode).toBe('chat');
    expect(String(resOocOn.injectSteps![0].systemMessage.metadata?.user_markdown)).toContain(
      '持久 OOC 模式',
    );
    expect(resOocOn.injectSteps![0].systemMessage.systemMessage).toContain('持久 OOC 模式');

    // 3. /ooc off -> switches back to theater & terminates locally
    const resOocOff = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/ooc off' },
      tmpRoot,
    );
    expect(resOocOff.terminationBehavior).toBe('terminate');
    expect(store.getCampaign(camp.id)!.mode).toBe('theater');
    expect(String(resOocOff.injectSteps![0].systemMessage.metadata?.user_markdown)).toContain(
      '剧场模式',
    );

    // 4. Bare /theater -> terminates locally
    const resTheaterBare = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/theater' },
      tmpRoot,
    );
    expect(resTheaterBare.terminationBehavior).toBe('terminate');

    // 5. /ooc <msg> -> proceeds to model in single-turn OOC without flipping campaign.mode
    const resOocOnce = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/ooc 下一段节奏慢一点' },
      tmpRoot,
    );
    expect(resOocOnce.terminationBehavior).toBe('');
    expect(store.getCampaign(camp.id)!.mode).toBe('theater');

    // 6. /theater <action> -> switches to theater and proceeds to model
    store.saveCampaign({ ...store.getCampaign(camp.id)!, mode: 'chat' });
    const resTheaterAct = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/theater 推开木门走进去' },
      tmpRoot,
    );
    expect(resTheaterAct.terminationBehavior).toBe('');
    expect(store.getCampaign(camp.id)!.mode).toBe('theater');
  });

  it('resolves turn-bar beacons for new/legacy turns and distinguishes scroll-up vs cross-arc switching', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-beacon-'));
    const brainRoot = path.join(tmpRoot, 'mock-brain');
    const store = new TavernStore(tmpRoot);
    const card = store.saveCard({
      id: 'card_beacon',
      name: '信标测试卡',
      description: 'desc',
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
    const camp = store.createCampaign({ name: '信标测试局', cardId: card.id });

    // Arc 1: t1, t2 (legacy style without branchId, only conversationId)
    await runSessionStart({ conversationId: 'conv-b1' }, tmpRoot);
    const t1 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u1', game: 'g1', options: [], comment: '', conversationId: 'conv-b1' },
      1,
      1,
    );
    const t2 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u2', game: 'g2', options: [], comment: '', conversationId: 'conv-b1' },
      2,
      1,
    );
    const arc1Header = `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:main_arc1]`;
    const convB1Path = writeTranscript(brainRoot, 'conv-b1', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc1')!,
      conversationId: 'conv-b1',
      transcriptPath: convB1Path,
    });

    // Compact to Arc 2 and add t3
    store.commitArchiveAndAdvanceArc(camp.id, '# Arc 2 Archive', {
      advanceArc: true,
      branchId: 'main_arc1',
      turnsOverride: [t1, t2],
    });
    await runSessionStart({ conversationId: 'conv-b2' }, tmpRoot);
    const t3 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: 'u3',
        game: 'g3',
        options: [],
        comment: '',
        branchId: 'main_arc2',
        conversationId: 'conv-b2',
      },
      3,
      2,
    );
    const arc2Header = `[AgyTavern · 当前剧目：${camp.name} | 第 2 段 | id:${camp.id} | 分支:main_arc2]`;
    const convB2Path = writeTranscript(brainRoot, 'conv-b2', arc2Header, [
      { floor: 3, arc: 2, id: t3.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc2')!,
      conversationId: 'conv-b2',
      transcriptPath: convB2Path,
    });

    // Fork Arc 1 at t1 and add t2Fork
    const convForkPath = writeTranscript(brainRoot, 'conv-bfork', arc1Header, [{ floor: 1, arc: 1, id: t1.id }], 2);
    const forkReg = resolveOrRegisterConversationBranch({
      store,
      conversationId: 'conv-bfork',
      transcriptPath: convForkPath,
      fallbackCampaignId: camp.id,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    })!;
    const t2Fork = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: 'u2f',
        game: 'g2f',
        options: [],
        comment: '',
        branchId: forkReg.branch.id,
        conversationId: 'conv-bfork',
      },
      2,
      1,
    );
    writeTranscript(brainRoot, 'conv-bfork', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2Fork.id },
    ]);

    // 1. Legacy beacon without campaignId/branchId resolves via turnId + conversationId -> main_arc1
    const r1 = resolveBranchFromTurnBeacon({
      store,
      turnId: t2.id,
      brainRootOverride: brainRoot,
    });
    expect(r1?.branch.id).toBe('main_arc1');
    expect(r1?.floor).toBe(2);

    // 2. Beacon from Arc 2 turn resolves to main_arc2
    const r2 = resolveBranchFromTurnBeacon({
      store,
      turnId: t3.id,
      campaignId: camp.id,
      branchId: 'main_arc2',
      brainRootOverride: brainRoot,
    });
    expect(r2?.branch.id).toBe('main_arc2');

    // 3. Beacon from Fork turn resolves to fork branch
    const rFork = resolveBranchFromTurnBeacon({
      store,
      turnId: t2Fork.id,
      brainRootOverride: brainRoot,
    });
    expect(rFork?.branch.id).toBe(forkReg.branch.id);

    // 4. Scroll-up guard vs cross-arc switch invariant
    const forkAnc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: forkReg.branch,
    });
    expect(forkAnc.currentArcTurns.some((t) => t.id === t1.id)).toBe(true);
    const arc2Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: store.getBranch(camp.id, 'main_arc2')!,
    });
    expect(arc2Anc.currentArcTurns.some((t) => t.id === t2.id)).toBe(false);
    expect(arc2Anc.priorArcTurns.some((t) => t.id === t2.id)).toBe(true);
  });

  it('resolves turn-bar beacons accurately across multiple character cards & persists UI sort preferences', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-multicard-'));
    try {
      const store = new TavernStore(tmpRoot);
      const brainRoot = path.join(tmpRoot, 'brain-multi-card');
      fs.mkdirSync(brainRoot, { recursive: true });

    const cardA = store.saveCard({
      id: 'card_alpha',
      name: 'Alpha',
      description: 'Card A',
      personality: '',
      scenario: '',
      firstMessage: 'Hi A',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-12-01T00:00:00.000Z',
    });
    const cardB = store.saveCard({
      id: 'card_beta',
      name: 'Beta',
      description: 'Card B',
      personality: '',
      scenario: '',
      firstMessage: 'Hi B',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-12-02T00:00:00.000Z',
    });

    const campA = store.createCampaign({ name: 'Alpha #1', cardId: cardA.id });
    const campB = store.createCampaign({ name: 'Beta #1', cardId: cardB.id });
    const brA = store.ensureBranches(campA.id)[0];
    const brB = store.ensureBranches(campB.id)[0];
    store.saveBranch(campA.id, { ...brA, conversationId: 'conv-card-a' });
    store.saveBranch(campB.id, { ...brB, conversationId: 'conv-card-b' });

    const turnA = store.appendTurn(
      campA.id,
      {
        mode: 'theater',
        userMessage: 'hello A',
        game: 'prose A',
        options: ['opt A'],
        comment: '',
        branchId: brA.id,
        conversationId: 'conv-card-a',
      },
      1,
      1,
    );
    const turnB = store.appendTurn(
      campB.id,
      {
        mode: 'theater',
        userMessage: 'hello B',
        game: 'prose B',
        options: ['opt B'],
        comment: '',
        branchId: brB.id,
        conversationId: 'conv-card-b',
      },
      1,
      1,
    );

    const resA = resolveBranchFromTurnBeacon({
      store,
      turnId: turnA.id,
      brainRootOverride: brainRoot,
    });
    expect(resA?.campaign.id).toBe(campA.id);
    expect(resA?.campaign.cardId).toBe(cardA.id);
    expect(resA?.branch.id).toBe(brA.id);

    const resB = resolveBranchFromTurnBeacon({
      store,
      turnId: turnB.id,
      campaignId: campB.id,
      branchId: brB.id,
      brainRootOverride: brainRoot,
    });
    expect(resB?.campaign.id).toBe(campB.id);
    expect(resB?.campaign.cardId).toBe(cardB.id);
    expect(resB?.branch.id).toBe(brB.id);

    // Sort preferences default to 'recent' and persist cleanly
    expect(store.getConfig().branchSortOrder).toBe('recent');
    expect(store.getConfig().cardSortOrder).toBe('recent');
    store.saveConfig({ branchSortOrder: 'floors', cardSortOrder: 'name' });
    expect(store.getConfig().branchSortOrder).toBe('floors');
    expect(store.getConfig().cardSortOrder).toBe('name');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes legacy single-arc `第 1 段` branch labels while preserving multi-arc & custom names', () => {
    expect(formatBranchLabel('主线 · 第 1 段', 1, false)).toBe('主线');
    expect(formatBranchLabel('主线', 1, false)).toBe('主线');
    expect(formatBranchLabel('🌿 分支 1（自 #5 分叉 · 第 1 段）', 1, false)).toBe(
      '🌿 分支 1（自 #5 分叉）',
    );
    expect(formatBranchLabel('🌿 分支 2（第 1 段新开）', 1, false)).toBe('🌿 分支 2');
    expect(formatBranchLabel('甜线分支', 1, false)).toBe('甜线分支');
    expect(formatBranchLabel('主线 · 第 1 段', 1, true)).toBe('主线 · 第 1 段');
    expect(formatBranchLabel('主线 · 第 2 段', 2, true)).toBe('主线 · 第 2 段');
    expect(formatBranchLabel('🌿 分支 1（自 #30 分叉 · 第 2 段）', 2, true)).toBe(
      '🌿 分支 1（自 #30 分叉 · 第 2 段）',
    );
  });
});
