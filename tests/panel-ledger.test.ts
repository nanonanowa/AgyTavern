import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyPanelPatchToContent,
  applyPanelPatchWithDiagnostics,
  DIRECTOR_NOTES_VAR_KEY,
  formatDirectorNotesForRehydration,
  formatPersistedPanelsForRehydration,
  normalizePanelPatchesInput,
  PERSISTED_PANELS_VAR_KEY,
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
  resolveCommitPanelsAndPersistedState,
  resolveDirectorNotesUpdate,
} from '../src/shared/panel-ledger.js';
import {
  applyHudPatch,
  formatLiveHudForRehydration,
  interpolatePanelsWithHud,
  LIVE_HUD_VAR_KEY,
  MAX_LIVE_HUD_KEYS,
  normalizeHudPatchInput,
  readLiveHudFromVars,
} from '../src/shared/hud-state.js';
import {
  buildPostCheckpointRehydrationSections,
  buildSessionStartSections,
  filterPromptVisibleCampaignVars,
} from '../src/shared/prompt-engine.js';
import { reconcileBranchVarsOnRevert } from '../src/shared/branch-engine.js';
import { TavernStore } from '../src/shared/storage.js';
import type { CampaignMeta, CharacterCardData, StoryTurn } from '../src/shared/types.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tavern-panel-ledger-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const SAMPLE_LEDGER_TEMPLATE = [
  '### 🪪 主角建卡档案：林澈（20岁 · 雾钟学徒）',
  '- **基础硬属性**：',
  '  - 外貌气质：**82**',
  '  - 钟表亲和出力：**{{hud.出力|稳定 96%}}**',
  '  - 经济账本：**{{hud.现金|仅剩 3 天口粮钱}}**',
  '- **武器状态**：黄铜试作护手甲',
  '',
  '### 🤝 人物关系网（防通胀好感基准：50）',
  '- **守钟人**：`{{hud.守钟人好感|50}}`（初遇好奇与关切）',
  '- **医官**：`50`（职业警觉与学术审视）',
  '- **信使**：`50`（在旁关切观察中）',
  '',
  '### 📺 街区风闻与论坛口碑追踪',
  '- **当前版本进度**：第一卷·潮汐钟塔开篇',
  '- **街坊初印象**：抠门但靠谱的修表学徒',
].join('\n');

describe('panel-ledger & hud-state: live HUD interpolation, exact edits, and directorNotes', () => {
  it('applies exact `{ target, replacement }` edits (replace, delete, append) on Markdown & HTML panels and preserves content on unmatched targets', () => {
    const diag = applyPanelPatchWithDiagnostics(SAMPLE_LEDGER_TEMPLATE, {
      key: 'character_ledger',
      edits: [
        {
          target: '- **武器状态**：黄铜试作护手甲',
          replacement: '- **武器状态**：护手甲已崩裂（待重配黑铁臂铠）',
        },
        {
          target: '- **守钟人**：`{{hud.守钟人好感|50}}`（初遇好奇与关切）',
          replacement:
            '- **守钟人**：`{{hud.守钟人好感|50}}` *(终章并肩质变)* —— 守夜两天修好怀表簧片\n- **机械猫头鹰**：`68` *(初见救场绑定)* —— 承担钟楼巡夜预警',
        },
        {
          target: '- **信使**：`50`（在旁关切观察中）',
          replacement: '',
        },
        {
          target: '',
          replacement: '- **街坊名场面**：钟塔夜鸣、茶馆澄清流言',
        },
        {
          target: '不存在的旧段落文本',
          replacement: '不应覆盖任何内容',
        },
      ],
    });

    expect(diag.unmatchedTargets).toEqual(['不存在的旧段落文本']);
    const patched = diag.content;
    expect(patched).toContain('  - 外貌气质：**82**');
    expect(patched).toContain('- **医官**：`50`（职业警觉与学术审视）');
    expect(patched).toContain('- **武器状态**：护手甲已崩裂（待重配黑铁臂铠）');
    expect(patched).toContain('- **机械猫头鹰**：`68` *(初见救场绑定)* —— 承担钟楼巡夜预警');
    expect(patched).not.toContain('信使');
    expect(patched).toContain('- **街坊名场面**：钟塔夜鸣、茶馆澄清流言');

    // Works identically on Shadow DOM HTML status bars
    const htmlCard = '<style>.bar{color:gold}</style><div class="bar">HP {{hud.hp|100/100}} | 装备：旧短剑</div>';
    const patchedHtml = applyPanelPatchToContent(htmlCard, {
      key: 'html_hud',
      edits: [{ target: '装备：旧短剑', replacement: '装备：黑铁臂铠' }],
    });
    expect(patchedHtml).toContain('装备：黑铁臂铠');
    const interpolatedHtml = interpolatePanelsWithHud(
      [{ key: 'html_hud', title: '状态 · {{hud.态势|日常}}', content: patchedHtml }],
      { hp: '78/100', 态势: '交战中' },
    );
    expect(interpolatedHtml[0].title).toBe('状态 · 交战中');
    expect(interpolatedHtml[0].content).toContain('HP 78/100 | 装备：黑铁臂铠');
  });

  it('merges incremental HUD patches, deletes null/empty keys, falls back cleanly, and evicts oldest untouched keys past 24', () => {
    const p1 = normalizeHudPatchInput({ 现金: '12,760 银克朗', 守钟人好感: 81, 临时护盾: '15' });
    const r1 = applyHudPatch({}, p1.patch);
    expect(r1.nextHud).toEqual({
      现金: '12,760 银克朗',
      守钟人好感: '81',
      临时护盾: '15',
    });

    // Turn 2: omit 现金 (carried forward), delete 临时护盾 via null
    const p2 = normalizeHudPatchInput({ 守钟人好感: '85', 临时护盾: null });
    const r2 = applyHudPatch(r1.nextHud, p2.patch);
    expect(r2.nextHud).toEqual({
      现金: '12,760 银克朗',
      守钟人好感: '85',
    });

    const rendered = interpolatePanelsWithHud(
      [{ key: 'character_ledger', title: '档案', content: SAMPLE_LEDGER_TEMPLATE }],
      r2.nextHud,
    );
    expect(rendered[0].content).toContain('**稳定 96%**'); // default fallback
    expect(rendered[0].content).toContain('**12,760 银克朗**');
    expect(rendered[0].content).toContain('`85`');
    // Raw template itself was not mutated
    expect(SAMPLE_LEDGER_TEMPLATE).toContain('{{hud.现金|仅剩 3 天口粮钱}}');

    // Cap enforcement (> MAX_LIVE_HUD_KEYS evicts oldest untouched first)
    const bigSeed: Record<string, string> = {};
    for (let i = 1; i <= MAX_LIVE_HUD_KEYS; i++) {
      bigSeed[`k${i}`] = `v${i}`;
    }
    const over = applyHudPatch(bigSeed, { k1: 'updated', extraKey: 'fresh' });
    expect(Object.keys(over.nextHud)).toHaveLength(MAX_LIVE_HUD_KEYS);
    expect(over.nextHud.k1).toBe('updated');
    expect(over.nextHud.extraKey).toBe('fresh');
    expect(over.nextHud.k2).toBeUndefined(); // oldest untouched evicted
  });

  it('carries forward unchanged persisted panels across turns, auto-promotes ancestor panels on edit, and supports removal', () => {
    const t1 = resolveCommitPanelsAndPersistedState({
      basePersisted: [],
      ancestryTurns: [],
      submittedPanels: [
        {
          key: 'character_ledger',
          title: '📋 主角档案与关系/安价账本',
          content: SAMPLE_LEDGER_TEMPLATE,
          collapsible: true,
          defaultCollapsed: true,
          persist: true,
        },
        {
          key: 'one_off_note',
          title: '📌 本楼临时注记',
          content: '只在本楼展示一次',
          collapsible: true,
          defaultCollapsed: true,
        },
      ],
      panelPatches: [],
      commitFloor: 1,
    });
    expect(t1.persistedChanged).toBe(true);
    expect(t1.nextPersisted).toHaveLength(1);
    expect(t1.mergedPanels.map((p) => p.key)).toEqual(['character_ledger', 'one_off_note']);

    const t2 = resolveCommitPanelsAndPersistedState({
      basePersisted: t1.nextPersisted,
      ancestryTurns: [],
      submittedPanels: [],
      panelPatches: [],
      commitFloor: 2,
    });
    expect(t2.persistedChanged).toBe(false);
    expect(t2.mergedPanels).toHaveLength(1);
    expect(t2.mergedPanels[0].content).toBe(SAMPLE_LEDGER_TEMPLATE);

    const legacyTurn1 = {
      id: 't_legacy_1',
      floor: 1,
      arc: 1,
      timestamp: new Date().toISOString(),
      mode: 'theater',
      userMessage: '开局',
      game: '正文',
      options: [],
      comment: '',
      panels: [
        {
          key: 'legacy_card',
          title: '📋 旧账本',
          content: '### 关系\n- **甲**：`50`',
          collapsible: true,
          defaultCollapsed: true,
        },
      ],
    } satisfies StoryTurn;

    const promoted = resolveCommitPanelsAndPersistedState({
      basePersisted: [],
      ancestryTurns: [legacyTurn1],
      submittedPanels: [],
      panelPatches: normalizePanelPatchesInput([
        {
          key: 'legacy_card',
          edits: [
            { target: '- **甲**：`50`', replacement: '- **甲**：`60`\n- **乙**：`55`' },
          ],
        },
      ]),
      commitFloor: 2,
    });
    expect(promoted.persistedChanged).toBe(true);
    expect(promoted.nextPersisted[0].content).toContain('- **甲**：`60`');
    expect(promoted.nextPersisted[0].content).toContain('- **乙**：`55`');

    const removed = resolveCommitPanelsAndPersistedState({
      basePersisted: promoted.nextPersisted,
      ancestryTurns: [],
      submittedPanels: [],
      panelPatches: [{ key: 'legacy_card', remove: true }],
      commitFloor: 3,
    });
    expect(removed.nextPersisted).toHaveLength(0);
    expect(removed.mergedPanels).toHaveLength(0);
  });

  it('excludes _liveHud, _persistedPanels, and _directorNotes from raw vars dump, rehydrates all three after /compact, and rolls back on Revert', () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    const card: CharacterCardData = {
      id: 'card_anko',
      name: '安科导游',
      description: '故事向导',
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
    };
    store.saveCard(card);
    const camp: CampaignMeta = store.createCampaign({
      name: '安科测试',
      cardId: card.id,
      userName: '玩家',
    });
    const branch = store.getActiveBranch(camp.id)!;

    // Floor 1 commits initial persisted template + HUD + directorNotes
    const t1Panels = resolveCommitPanelsAndPersistedState({
      basePersisted: [],
      ancestryTurns: [],
      submittedPanels: [
        {
          key: 'character_ledger',
          title: '📋 主角档案',
          content: SAMPLE_LEDGER_TEMPLATE,
          collapsible: true,
          defaultCollapsed: true,
          persist: true,
        },
      ],
      panelPatches: [],
      commitFloor: 1,
    });
    const hud1 = applyHudPatch({}, { 现金: '500 银克朗', 守钟人好感: '55' }).nextHud;
    const notes1 = resolveDirectorNotesUpdate({
      baseNotes: '',
      rawDirectorNotes: '- 暗线1：钟塔地下藏着旧时代发条核心（预计第10楼揭晓）',
      rawDirectorNoteEdits: undefined,
    }).nextNotes;
    const vars1 = store.mergeCampaignVars(
      camp.id,
      {
        gold: 500,
        [PERSISTED_PANELS_VAR_KEY]: t1Panels.nextPersisted,
        [LIVE_HUD_VAR_KEY]: hud1,
        [DIRECTOR_NOTES_VAR_KEY]: notes1,
      },
      branch.id,
    );
    const turn1 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '建卡',
        game: '第一楼正文',
        options: [],
        comment: '',
        hud: hud1,
        panels: interpolatePanelsWithHud(t1Panels.mergedPanels, hud1),
        branchId: branch.id,
        varsSnapshot: { ...vars1 },
      },
      1,
      1,
    );

    // Floor 2 updates HUD + patches panel + edits directorNotes
    const t2Panels = resolveCommitPanelsAndPersistedState({
      basePersisted: readPersistedPanelsFromVars(vars1),
      ancestryTurns: [turn1],
      submittedPanels: [],
      panelPatches: [
        {
          key: 'character_ledger',
          edits: [
            {
              target: '- **医官**：`50`（职业警觉与学术审视）',
              replacement:
                '- **医官**：`50`（职业警觉与学术审视）\n- **机械猫头鹰**：`68`（巡夜搭档）',
            },
          ],
        },
      ],
      commitFloor: 2,
    });
    const hud2 = applyHudPatch(readLiveHudFromVars(vars1), {
      现金: '12,760 银克朗',
      守钟人好感: '81',
    }).nextHud;
    const notes2 = resolveDirectorNotesUpdate({
      baseNotes: readDirectorNotesFromVars(vars1),
      rawDirectorNotes: undefined,
      rawDirectorNoteEdits: [
        { target: '', replacement: '- 暗线2：医官其实认识林澈的师父' },
      ],
    }).nextNotes;
    const vars2 = store.mergeCampaignVars(
      camp.id,
      {
        gold: 12760,
        [PERSISTED_PANELS_VAR_KEY]: t2Panels.nextPersisted,
        [LIVE_HUD_VAR_KEY]: hud2,
        [DIRECTOR_NOTES_VAR_KEY]: notes2,
      },
      branch.id,
    );
    const turn2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '打完终章',
        game: '第二楼正文',
        options: [],
        comment: '',
        hud: hud2,
        panels: interpolatePanelsWithHud(t2Panels.mergedPanels, hud2),
        branchId: branch.id,
        parentTurnId: turn1.id,
        varsSnapshot: { ...vars2 },
      },
      2,
      1,
    );
    const syncedBranch = store.saveBranch(camp.id, {
      ...branch,
      lastSyncedHeadTurnId: turn2.id,
    });

    // 1. All internal `_`-prefixed keys are excluded from raw JSON vars dump
    expect(filterPromptVisibleCampaignVars(vars2)).toEqual({ gold: 12760 });

    // 2. Post-`/compact` rehydration renders Live HUD + raw Panel Templates + Director Notes cleanly
    const rehydration = buildPostCheckpointRehydrationSections({
      campaign: camp,
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      arcTurns: [turn1, turn2],
      campaignVars: vars2,
      branch: syncedBranch,
      checkpointStepIndex: 10,
    });
    const rehydratedText = rehydration.sections.join('\n\n');
    expect(rehydratedText).toContain(formatLiveHudForRehydration(hud2));
    expect(rehydratedText).toContain(formatPersistedPanelsForRehydration(t2Panels.nextPersisted));
    expect(rehydratedText).toContain(formatDirectorNotesForRehydration(notes2));
    expect(rehydratedText).not.toContain('"_persistedPanels"');
    expect(rehydratedText).not.toContain('"_liveHud"');
    expect(rehydratedText).not.toContain('"_directorNotes"');

    const startOnly = buildSessionStartSections({
      campaign: camp,
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      campaignVars: vars2,
      branch: syncedBranch,
    });
    const startJoined = startOnly.sections.join('\n');
    expect(startJoined).toContain('## 当前实时热状态（Live HUD');
    expect(startJoined).toContain('## 导演幕后手记（仅导演可见');

    // 3. Revert back to Floor 1 rolls back HUD, persisted panels, and directorNotes atomically!
    const rollback = reconcileBranchVarsOnRevert({
      store,
      campaign: camp,
      branch: syncedBranch,
      currentArcTurns: [turn1],
      priorArcTurns: [],
      liveTelemetry: {
        conversationId: 'conv-revert',
        transcriptPath: '/tmp/fake.jsonl',
        mtimeMs: Date.now(),
        totalUserTurns: 1,
        committedRefs: [{ turnId: turn1.id, floor: 1, stepIndex: 2 }],
        realContextTokens: 1000,
        promptTokens: 900,
        lastInputTokens: 100,
        lastCacheReadTokens: 800,
        lastOutputTokens: 100,
        cacheHitRatePct: 89,
        lastRecordType: 'PLANNER_RESPONSE',
        model: 'test',
        checkpointCount: 0,
        latestCheckpointStepIndex: -1,
        needsCheckpointRehydration: false,
        highestStepIndex: 2,
        hadStepRewind: true,
        everHadSessionStart: true,
        hasActiveSessionStart: true,
      },
      mode: 'pre_invocation',
    });
    expect(rollback.rolledBack).toBe(true);
    const rolledVars = store.getCampaignVars(camp.id, syncedBranch.id);
    expect(readLiveHudFromVars(rolledVars)).toEqual({
      现金: '500 银克朗',
      守钟人好感: '55',
    });
    expect(readPersistedPanelsFromVars(rolledVars)[0].content).not.toContain('机械猫头鹰');
    expect(readDirectorNotesFromVars(rolledVars)).not.toContain('暗线2');
  });
});
