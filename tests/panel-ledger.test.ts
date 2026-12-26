import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyPanelPatchToContent,
  formatPersistedPanelsForRehydration,
  normalizePanelPatchesInput,
  PERSISTED_PANELS_VAR_KEY,
  readPersistedPanelsFromVars,
  resolveCommitPanelsAndPersistedState,
} from '../src/shared/panel-ledger.js';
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

const SAMPLE_LEDGER = [
  '### 🪪 主角建卡档案：林澈（20岁 · 雾钟学徒）',
  '- **基础硬属性**：',
  '  - 外貌气质：**82**',
  '  - 钟表亲和出力：**96**',
  '  - 初始经济状况：**仅剩 3 天口粮钱**',
  '- **武器状态**：黄铜试作护手甲',
  '',
  '### 🤝 人物关系网（防通胀好感基准：50）',
  '- **守钟人**：`50`（初遇好奇与关切）',
  '- **医官**：`50`（职业警觉与学术审视）',
  '- **信使**：`50`（在旁关切观察中）',
  '',
  '### 📺 街区风闻与论坛口碑追踪',
  '- **当前版本进度：** 第一卷·潮汐钟塔开篇',
  '- **街坊初印象**：抠门但靠谱的修表学徒',
].join('\n');

describe('panel-ledger: persisted panels and incremental panelPatches', () => {
  it('updates nested & bold items with fuzzy heading matching while preserving untouched sections/NPCs', () => {
    const patched = applyPanelPatchToContent(SAMPLE_LEDGER, {
      key: 'character_ledger',
      upsertItems: {
        // Fuzzy match: no emoji, no parenthetical suffix
        '人物关系网': {
          '守钟人': '`81` *(↑8 · 终章并肩质变)* —— 守夜两天修好怀表簧片',
          '机械猫头鹰': '`68` *(初见救场绑定)* —— 承担钟楼巡夜预警',
          '信使': null, // delete an item
        },
        // Fuzzy substring match on section + nested 2-space indented item + top-level item
        '主角建卡档案': {
          '初始经济状况': '**12,760 银克朗** + 餐补券 500',
          '武器状态': '护手甲已崩裂（待重配黑铁臂铠）',
        },
        // Colon inside bold (`**当前版本进度：**`)
        '街区风闻与论坛口碑追踪': {
          '当前版本进度': '**第一卷·潮汐钟塔圆满完结！**',
        },
      },
      appendToSections: {
        '街区风闻与论坛口碑追踪': '- **街坊名场面**：钟塔夜鸣、茶馆澄清流言',
      },
    });

    // Preserved untouched static attributes & NPCs
    expect(patched).toContain('  - 外貌气质：**82**');
    expect(patched).toContain('  - 钟表亲和出力：**96**');
    expect(patched).toContain('- **医官**：`50`（职业警觉与学术审视）');

    // Updated nested item kept exact 2-space indent
    expect(patched).toContain('  - 初始经济状况：**12,760 银克朗** + 餐补券 500');
    expect(patched).toContain('- **武器状态**：护手甲已崩裂（待重配黑铁臂铠）');

    // Updated, inserted, and deleted NPCs inside fuzzy-matched section
    expect(patched).toContain('### 🤝 人物关系网（防通胀好感基准：50）');
    expect(patched).toContain('- **守钟人**：`81` *(↑8 · 终章并肩质变)* —— 守夜两天修好怀表簧片');
    expect(patched).toContain('- **机械猫头鹰**：`68` *(初见救场绑定)* —— 承担钟楼巡夜预警');
    expect(patched).not.toContain('信使');

    // Updated colon-inside-bold item + appended line
    expect(patched).toContain('- **当前版本进度**：**第一卷·潮汐钟塔圆满完结！**');
    expect(patched).toContain('- **街坊初印象**：抠门但靠谱的修表学徒');
    expect(patched).toContain('- **街坊名场面**：钟塔夜鸣、茶馆澄清流言');
  });

  it('supports upsertSections, removeSections, and upsertRootItems for flat panels', () => {
    const withSecOps = applyPanelPatchToContent(SAMPLE_LEDGER, {
      key: 'character_ledger',
      removeSections: ['街区风闻与论坛口碑追踪'],
      upsertSections: {
        '🎒 背包与关键道具': '- **旧风衣**：修好了搭扣\n- **餐补券**：500 银克朗',
      },
    });
    expect(withSecOps).not.toContain('街区风闻与论坛口碑追踪');
    expect(withSecOps).toContain('### 🎒 背包与关键道具');
    expect(withSecOps).toContain('- **旧风衣**：修好了搭扣');

    const flat = applyPanelPatchToContent('- **HP**：100/100\n- **SAN**：65/65', {
      key: 'status_flat',
      upsertRootItems: {
        HP: '82/100',
        MP: '12/12',
        SAN: null,
      },
    });
    expect(flat).toContain('- **HP**：82/100');
    expect(flat).toContain('- **MP**：12/12');
    expect(flat).not.toContain('SAN');
  });

  it('guards removeSections from wiping a section targeted by upsertItems in the same patch or via loose substring match', () => {
    // Regression: model mistakenly calls removeSections:["人物关系网"] + upsertItems:{"人物关系网（防通胀好感基准：50）": {...}}
    // thinking an earlier fuzzy upsert created a duplicate heading -> must preserve all untouched NPCs!
    const guarded = applyPanelPatchToContent(SAMPLE_LEDGER, {
      key: 'character_ledger',
      removeSections: ['人物关系网', '档案'], // '档案' is only a loose substring of 主角建卡档案 -> must NOT delete
      upsertItems: {
        '人物关系网（防通胀好感基准：50）': {
          守钟人: '`88`（庭审联手大胜）',
          新角色: '`60`（首次登场）',
        },
      },
    });
    expect(guarded).toContain('### 🪪 主角建卡档案：林澈（20岁 · 雾钟学徒）');
    expect(guarded).toContain('### 🤝 人物关系网（防通胀好感基准：50）');
    expect(guarded).toContain('- **守钟人**：`88`（庭审联手大胜）');
    expect(guarded).toContain('- **医官**：`50`（职业警觉与学术审视）');
    expect(guarded).toContain('- **信使**：`50`（在旁关切观察中）');
    expect(guarded).toContain('- **新角色**：`60`（首次登场）');

    // When a real duplicate heading DOES exist alongside the canonical one, removeSections deletes only the exact duplicate
    const withRealDup = [
      SAMPLE_LEDGER,
      '',
      '### 人物关系网',
      '- **重复残留**：`1`',
    ].join('\n');
    const deduped = applyPanelPatchToContent(withRealDup, {
      key: 'character_ledger',
      removeSections: ['人物关系网'],
      upsertItems: {
        '人物关系网（防通胀好感基准：50）': {
          守钟人: '`90`',
        },
      },
    });
    expect(deduped).not.toContain('重复残留');
    expect(deduped).toContain('- **医官**：`50`（职业警觉与学术审视）');
    expect(deduped).toContain('- **守钟人**：`90`');
  });

  it('carries forward unchanged persisted panels across turns, keeps ephemeral panels per-turn, and auto-promotes ancestor panels on patch', () => {
    // Turn 1: persisted ledger + ephemeral dice panel
    const t1 = resolveCommitPanelsAndPersistedState({
      basePersisted: [],
      ancestryTurns: [],
      submittedPanels: [
        {
          key: 'character_ledger',
          title: '📋 主角档案与关系/安价账本',
          content: SAMPLE_LEDGER,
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
    expect(t1.nextPersisted[0].key).toBe('character_ledger');
    expect(t1.mergedPanels.map((p) => p.key)).toEqual(['character_ledger', 'one_off_note']);

    // Turn 2: model omits panels & panelPatches completely -> persisted ledger auto-carried, ephemeral dropped!
    const t2 = resolveCommitPanelsAndPersistedState({
      basePersisted: t1.nextPersisted,
      ancestryTurns: [],
      submittedPanels: [],
      panelPatches: [],
      commitFloor: 2,
    });
    expect(t2.persistedChanged).toBe(false);
    expect(t2.mergedPanels).toHaveLength(1);
    expect(t2.mergedPanels[0].key).toBe('character_ledger');
    expect(t2.mergedPanels[0].content).toBe(SAMPLE_LEDGER);

    // Turn 3: model patches a legacy ancestor panel that did NOT set persist: true on Turn 1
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
        { key: 'legacy_card', upsertItems: { 关系: { 甲: '`60`', 乙: '`55`' } } },
      ]),
      commitFloor: 2,
    });
    expect(promoted.persistedChanged).toBe(true);
    expect(promoted.nextPersisted).toHaveLength(1);
    expect(promoted.nextPersisted[0].content).toContain('- **甲**：`60`');
    expect(promoted.nextPersisted[0].content).toContain('- **乙**：`55`');

    // Remove persisted panel explicitly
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

  it('excludes _persistedPanels from raw Campaign Vars JSON dump, rehydrates cleanly after /compact, and rolls back on Revert', () => {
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

    // Floor 1 commits initial persisted ledger
    const t1Panels = resolveCommitPanelsAndPersistedState({
      basePersisted: [],
      ancestryTurns: [],
      submittedPanels: [
        {
          key: 'character_ledger',
          title: '📋 主角档案与关系/安价账本',
          content: SAMPLE_LEDGER,
          collapsible: true,
          defaultCollapsed: true,
          persist: true,
        },
      ],
      panelPatches: [],
      commitFloor: 1,
    });
    const vars1 = store.mergeCampaignVars(
      camp.id,
      { gold: 500, [PERSISTED_PANELS_VAR_KEY]: t1Panels.nextPersisted },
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
        panels: t1Panels.mergedPanels,
        branchId: branch.id,
        varsSnapshot: { ...vars1 },
      },
      1,
      1,
    );

    // Floor 2 patches 守钟人 -> 81
    const t2Panels = resolveCommitPanelsAndPersistedState({
      basePersisted: readPersistedPanelsFromVars(vars1),
      ancestryTurns: [turn1],
      submittedPanels: [],
      panelPatches: [
        {
          key: 'character_ledger',
          upsertItems: { 人物关系网: { 守钟人: '`81`', 机械猫头鹰: '`68`' } },
        },
      ],
      commitFloor: 2,
    });
    const vars2 = store.mergeCampaignVars(
      camp.id,
      { gold: 12760, [PERSISTED_PANELS_VAR_KEY]: t2Panels.nextPersisted },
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
        panels: t2Panels.mergedPanels,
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

    // 1. `_persistedPanels` is excluded from raw JSON vars dump
    expect(filterPromptVisibleCampaignVars(vars2)).toEqual({ gold: 12760 });

    // 2. Post-`/compact` rehydration renders latest merged panel cleanly as Markdown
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
    expect(rehydratedText).toContain('## 当前持久化状态面板快照');
    expect(rehydratedText).toContain('key: "character_ledger"');
    expect(rehydratedText).toContain('- **守钟人**：`81`');
    expect(rehydratedText).toContain('- **机械猫头鹰**：`68`');
    expect(rehydratedText).not.toContain('"_persistedPanels"');

    // Also verify SessionStart helper formats cleanly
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
    expect(startOnly.sections.join('\n')).toContain(
      formatPersistedPanelsForRehydration(t2Panels.nextPersisted),
    );

    // 3. Rewind/Revert back to Floor 1 restores Floor 1's persisted panel snapshot cleanly!
    const rollback = reconcileBranchVarsOnRevert({
      store,
      campaign: camp,
      branch: syncedBranch,
      currentArcTurns: [turn1],
      priorArcTurns: [],
      liveTelemetry: {
        transcriptPath: '/tmp/fake.jsonl',
        totalUserTurns: 1,
        committedTurnIds: [turn1.id],
        realContextTokens: 1000,
        lastRecordType: 'PLANNER_RESPONSE',
        latestCheckpointStepIndex: -1,
        needsCheckpointRehydration: false,
      },
      mode: 'pre_invocation',
    });
    expect(rollback.rolledBack).toBe(true);
    const afterRevertPanels = readPersistedPanelsFromVars(
      store.getCampaignVars(camp.id, syncedBranch.id),
    );
    expect(afterRevertPanels).toHaveLength(1);
    expect(afterRevertPanels[0].content).toContain('- **守钟人**：`50`');
    expect(afterRevertPanels[0].content).not.toContain('机械猫头鹰');
  });
});
