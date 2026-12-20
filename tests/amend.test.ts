import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  foldAmendedTurns,
  mergeAmendProse,
  spliceAmendedProse,
} from '../src/shared/amend.js';
import { TavernStore } from '../src/shared/storage.js';
import { projectArcTurnsForTimeline } from '../src/shared/telemetry.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';
import { buildRailEntries, type RailNavItem } from '../src/ui/rail-groups.js';
import type { StoryTurn } from '../src/shared/types.js';

describe('Non-destructive Floor Amend (Full Replace & Mid-Floor Splice)', () => {
  it('splices prose accurately across paragraph breaks, mid-paragraph boundaries, quote drift, and dedups repeated anchors', () => {
    const orig =
      '雨点敲在拱形窗上，她合上手中那本泛黄的线装笔记。\n\n她冷冷地吐出一句不符合人设的台词，随即转身离开。';

    // 1. Exact paragraph-boundary splice
    const res1 = spliceAmendedProse(
      orig,
      '她合上手中那本泛黄的线装笔记。',
      '她把茶杯轻轻推到桌沿，眉眼间仍是克制的笑意。',
    );
    expect(res1.matched).toBe(true);
    expect(res1.joiner).toBe('\n\n');
    expect(res1.mergedProse).toBe(
      '雨点敲在拱形窗上，她合上手中那本泛黄的线装笔记。\n\n她把茶杯轻轻推到桌沿，眉眼间仍是克制的笑意。',
    );

    // 2. Duplicate leading anchor in newly streamed suffix is automatically stripped
    const resDedup = spliceAmendedProse(
      orig,
      '她合上手中那本泛黄的线装笔记。',
      '她合上手中那本泛黄的线装笔记。\n\n她改口轻声问道：“要加一块方糖吗？”',
    );
    expect(resDedup.matched).toBe(true);
    expect(resDedup.mergedProse).toBe(
      '雨点敲在拱形窗上，她合上手中那本泛黄的线装笔记。\n\n她改口轻声问道：“要加一块方糖吗？”',
    );

    // 3. Mid-paragraph splice preserves inline flow without forcing a paragraph break
    const midOrig = '门铃轻响了一声，她抬起眼帘。“欢迎光临。”接着她突然大笑起来。';
    const resMid = spliceAmendedProse(
      midOrig,
      '"欢迎光临。"', // ASCII quotes vs Chinese smart quotes!
      '她只是微微颔首，指尖仍搭在书页上。',
    );
    expect(resMid.matched).toBe(true);
    expect(resMid.joiner).toBe('');
    expect(resMid.mergedProse).toBe(
      '门铃轻响了一声，她抬起眼帘。“欢迎光临。”她只是微微颔首，指尖仍搭在书页上。',
    );

    // 4. Non-existent anchor safely returns matched=false
    const resMiss = spliceAmendedProse(orig, '完全不存在的一句话', '新后半段');
    expect(resMiss.matched).toBe(false);
  });

  it('folds chained amends in place while keeping sibling Fork branches and Revert rollbacks 100% isolated', () => {
    const t1: StoryTurn = {
      id: 'turn_f1',
      floor: 1,
      arc: 1,
      timestamp: '2026-12-18T10:00:00.000Z',
      mode: 'theater',
      userMessage: '推开书馆的木门',
      game: '初稿正文 v1',
      options: ['旧选项'],
      comment: '旧备注',
    };
    const t2: StoryTurn = {
      id: 'turn_f1_v2',
      floor: 1,
      arc: 1,
      timestamp: '2026-12-18T10:02:00.000Z',
      mode: 'theater',
      userMessage: '推开书馆的木门',
      game: '局部修订正文 v2',
      options: ['新选项2'],
      comment: '新备注2',
      amendsTurnId: 'turn_f1',
      amendMode: 'splice',
      amendAnchor: '推开门',
      amendInstruction: '后半段语气柔和一点',
      revisionNumber: 2,
    };
    const t3: StoryTurn = {
      id: 'turn_f1_v3',
      floor: 1,
      arc: 1,
      timestamp: '2026-12-18T10:05:00.000Z',
      mode: 'theater',
      userMessage: '推开书馆的木门',
      game: '最终定稿 v3',
      options: ['最终选项'],
      comment: '最终备注',
      amendsTurnId: 'turn_f1_v2',
      amendMode: 'replace',
      amendInstruction: '整段再润色一次',
      revisionNumber: 3,
    };
    const tNext: StoryTurn = {
      id: 'turn_f2',
      floor: 2,
      arc: 1,
      timestamp: '2026-12-18T10:08:00.000Z',
      mode: 'theater',
      userMessage: '走到柜台前',
      game: '第二楼正文',
      options: ['继续'],
      comment: '',
    };

    const stored = [t1, t2, t3, tNext];

    // Main timeline has t1 -> t2 -> t3 -> tNext => folds to 2 clean floors (#1 at v3, #2 at v1)
    const mainProjected = projectArcTurnsForTimeline(stored, [
      { turnId: t1.id, stepIndex: 2 },
      { turnId: t2.id, stepIndex: 6 },
      { turnId: t3.id, stepIndex: 10 },
      { turnId: tNext.id, stepIndex: 14 },
    ]);
    expect(mainProjected).toHaveLength(2);
    expect(mainProjected[0].id).toBe('turn_f1_v3');
    expect(mainProjected[0].floor).toBe(1);
    expect(mainProjected[0].game).toBe('最终定稿 v3');
    expect(mainProjected[0].revisionNumber).toBe(3);
    expect(mainProjected[0].previousRevisions?.map((r) => r.id)).toEqual(['turn_f1', 'turn_f1_v2']);
    expect(mainProjected[1].floor).toBe(2);

    // Sibling Fork branch forked before amend only has [t1] => sees original v1 untouched!
    const forkProjected = projectArcTurnsForTimeline(stored, [{ turnId: t1.id, stepIndex: 2 }]);
    expect(forkProjected).toHaveLength(1);
    expect(forkProjected[0].id).toBe('turn_f1');
    expect(forkProjected[0].game).toBe('初稿正文 v1');
    expect(forkProjected[0].previousRevisions).toBeUndefined();

    // Reverting t3 immediately snaps floor #1 back to v2 with [v1] in history
    const reverted = foldAmendedTurns([t1, t2]);
    expect(reverted).toHaveLength(1);
    expect(reverted[0].id).toBe('turn_f1_v2');
    expect(reverted[0].revisionNumber).toBe(2);
    expect(reverted[0].previousRevisions?.map((r) => r.id)).toEqual(['turn_f1']);
  });

  it('preserves amendPrefix & original userMessage during Stop backfill and conditionally nudges amend after /ooc', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-amend-e2e-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_am',
        name: '林雾',
        description: '冷面图书管理员',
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
      const camp = store.createCampaign({ name: '书馆修订测试', cardId: card.id });
      const convId = 'conv-amend-1';
      const logDir = path.join(tmpRoot, 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const compactFp = path.join(logDir, 'transcript.jsonl');
      const fullFp = path.join(logDir, 'transcript_full.jsonl');

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start', transcriptPath: compactFp },
        tmpRoot,
      );
      const branch = store.getActiveBranch(camp.id)!;

      // Seed Floor #1
      const origTurn = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '我推开旧书馆的木门',
          game: '前半段原样保留。\n\n旧的后半段不太满意。',
          options: ['旧选项'],
          comment: '',
          branchId: branch.id,
          conversationId: convId,
        },
        1,
        1,
      );
      fs.writeFileSync(
        compactFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '我推开旧书馆的木门' }),
          JSON.stringify({ step_index: 1, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${origTurn.id}]` }),
        ].join('\n') + '\n',
        'utf8',
      );

      // 1. Ordinary theater turn -> NO amend hint injected (zero bloat!)
      const normalPre = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '我走近书架翻看目录', transcriptPath: compactFp },
        tmpRoot,
      );
      const normalText = (normalPre.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(normalText).not.toContain('[修订提示]');

      // 2. Single-turn /ooc followed by next theater turn -> amend hint IS injected!
      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/ooc 后半段语气太硬了', transcriptPath: compactFp },
        tmpRoot,
      );
      const afterOocPre = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '行，按刚商量的来吧', transcriptPath: compactFp },
        tmpRoot,
      );
      const afterOocText = (afterOocPre.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(afterOocText).toContain('[修订提示]');
      expect(afterOocText).toContain('amendAfterAnchor');

      // 3. Simulate splice amend committed BEFORE transcript_full flushed -> game starts as prefix only,
      //    then Stop hook backfills the full streamed suffix seamlessly without losing prefix or original userMessage!
      const splicedStub = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: origTurn.userMessage,
          game: '前半段原样保留。',
          options: ['新选项'],
          comment: '',
          branchId: branch.id,
          conversationId: convId,
          amendsTurnId: origTurn.id,
          amendMode: 'splice',
          amendAnchor: '前半段原样保留。',
          amendPrefix: '前半段原样保留。',
          amendJoiner: '\n\n',
          revisionNumber: 2,
        },
        1,
        1,
      );

      fs.writeFileSync(
        fullFp,
        [
          JSON.stringify({
            step_index: 4,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n前半段保留，后面按刚商量的重写\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            content: '前半段原样保留。\n\n全新的后半段温柔且细腻，茶香在暖黄色台灯下缓缓散开。',
          }),
          JSON.stringify({
            step_index: 6,
            type: 'GENERIC',
            content: `✦ 第 #1 楼已局部修订 v2 [id:${splicedStub.id}]`,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      await runStop(
        { conversationId: convId, transcriptPath: compactFp, terminationReason: 'NO_TOOL_CALL' },
        tmpRoot,
      );

      const updated = store.readArcTurns(camp.id, 1).find((t) => t.id === splicedStub.id)!;
      expect(updated.userMessage).toBe('我推开旧书馆的木门');
      expect(updated.amendInstruction).toBe('前半段保留，后面按刚商量的重写');
      expect(updated.game).toBe(
        mergeAmendProse(
          '前半段原样保留。',
          '\n\n',
          '全新的后半段温柔且细腻，茶香在暖黄色台灯下缓缓散开。',
          '前半段原样保留。',
        ),
      );
      expect(updated.game).toBe(
        '前半段原样保留。\n\n全新的后半段温柔且细腻，茶香在暖黄色台灯下缓缓散开。',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('folds older floors into arc-aware capsules while keeping the latest tail floors as individual dots', () => {
    const makeItems = (count: number, arcSplit = 999): RailNavItem[] =>
      Array.from({ length: count }, (_, idx) => {
        const floor = idx + 1;
        return {
          key: `floor-${floor}`,
          label: `#${floor}`,
          preview: `第 ${floor} 楼剧情`,
          kind: 'theater',
          arc: floor <= arcSplit ? 1 : 2,
          floor,
          timestamp: new Date(Date.UTC(2026, 11, 18, 10, idx)).toISOString(),
          starred: floor === 5,
        };
      });

    // Short story (<= 16): all individual dots, no capsules
    const shortEntries = buildRailEntries(makeItems(14));
    expect(shortEntries).toHaveLength(14);
    expect(shortEntries.every((e) => e.kind === 'single')).toBe(true);

    // Long story (60 floors across Arc 1 [1..32] & Arc 2 [33..60]):
    // latest 12 floors stay individual dots; earlier 48 floors fold cleanly into arc-respecting capsules!
    const longEntries = buildRailEntries(makeItems(60, 32));
    const groups = longEntries.filter((e) => e.kind === 'group');
    const singles = longEntries.filter((e) => e.kind === 'single');
    expect(singles).toHaveLength(12);
    expect(singles[0].kind === 'single' && singles[0].item.floor).toBe(49);
    expect(singles[11].kind === 'single' && singles[11].item.floor).toBe(60);
    expect(groups.length).toBeGreaterThanOrEqual(4);
    expect(groups.length).toBeLessThanOrEqual(10);
    // Every capsule stays strictly within a single Arc, and total items match 48 + 12 = 60
    let groupedTotal = 0;
    for (const g of groups) {
      if (g.kind !== 'group') continue;
      expect(g.items.every((i) => i.arc === g.arc)).toBe(true);
      groupedTotal += g.items.length;
    }
    expect(groupedTotal).toBe(48);
    expect(groups.some((g) => g.kind === 'group' && g.hasStarred && g.starCount === 1)).toBe(true);
    expect(groups.some((g) => g.kind === 'group' && g.title.includes('第 1 段'))).toBe(true);
    expect(groups.some((g) => g.kind === 'group' && g.title.includes('第 2 段'))).toBe(true);

    // Single-arc story (40 floors all in Arc 1): capsule titles stay clean (`#1 – #10`) without legacy `第 1 段`
    const singleArcEntries = buildRailEntries(makeItems(40, 999));
    const singleArcGroups = singleArcEntries.filter((e) => e.kind === 'group');
    expect(singleArcGroups.length).toBeGreaterThanOrEqual(2);
    expect(singleArcGroups.every((g) => g.kind === 'group' && !g.title.includes('第 1 段'))).toBe(
      true,
    );
  });
});
