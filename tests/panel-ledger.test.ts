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
  '### 🪪 主角建卡档案：艾琳娜（20岁 · 野生共鸣者）',
  '- **基础硬属性**：',
  '  - 外貌颜值：**82**',
  '  - 共鸣频段出力：**96**',
  '  - 初始经济状况：**仅剩 3 天口粮钱**',
  '- **武器状态**：天工试作护手甲',
  '',
  '### 🤝 人物关系网（防通胀好感基准：50）',
  '- **女漂泊者**：`50`（初遇好奇与关切）',
  '- **白芷**：`50`（职业警觉与学术震惊）',
  '- **秧秧**：`50`（在旁关切观察中）',
  '',
  '### 📺 维度外实机与社区风评追踪',
  '- **当前版本进度：** 《鸣潮》1.0 公测开服初期',
  '- **社区初印象**：搞笑财迷四星吉祥物',
].join('\n');

describe('panel-ledger: persisted panels and incremental panelPatches', () => {
  it('updates nested & bold items with fuzzy heading matching while preserving untouched sections/NPCs', () => {
    const patched = applyPanelPatchToContent(SAMPLE_LEDGER, {
      key: 'character_ledger',
      upsertItems: {
        // Fuzzy match: no emoji, no parenthetical suffix
        '人物关系网': {
          '女漂泊者': '`81` *(↑8 · 1.0终章生死质变)* —— 守床两天修好拉链',
          '阿布': '`68` *(初见救命傲娇绑定)* —— 承担长期清灰售后',
          '秧秧': null, // delete an item
        },
        // Fuzzy substring match on section + nested 2-space indented item + top-level item
        '主角建卡档案': {
          '初始经济状况': '**12,760 贝币** + 餐补券 500',
          '武器状态': '护手甲已崩碎（待重配黑石臂铠）',
        },
        // Colon inside bold (`**当前版本进度：**`)
        '维度外实机与社区风评追踪': {
          '当前版本进度': '**《鸣潮》1.0 主线圆满完结！**',
        },
      },
      appendToSections: {
        '维度外实机与社区风评追踪': '- **社区名场面**：欸嘿酱哭崩、贴吧清算串子',
      },
    });

    // Preserved untouched static attributes & NPCs
    expect(patched).toContain('  - 外貌颜值：**82**');
    expect(patched).toContain('  - 共鸣频段出力：**96**');
    expect(patched).toContain('- **白芷**：`50`（职业警觉与学术震惊）');

    // Updated nested item kept exact 2-space indent
    expect(patched).toContain('  - 初始经济状况：**12,760 贝币** + 餐补券 500');
    expect(patched).toContain('- **武器状态**：护手甲已崩碎（待重配黑石臂铠）');

    // Updated, inserted, and deleted NPCs inside fuzzy-matched section
    expect(patched).toContain('### 🤝 人物关系网（防通胀好感基准：50）');
    expect(patched).toContain('- **女漂泊者**：`81` *(↑8 · 1.0终章生死质变)* —— 守床两天修好拉链');
    expect(patched).toContain('- **阿布**：`68` *(初见救命傲娇绑定)* —— 承担长期清灰售后');
    expect(patched).not.toContain('秧秧');

    // Updated colon-inside-bold item + appended line
    expect(patched).toContain('- **当前版本进度**：**《鸣潮》1.0 主线圆满完结！**');
    expect(patched).toContain('- **社区初印象**：搞笑财迷四星吉祥物');
    expect(patched).toContain('- **社区名场面**：欸嘿酱哭崩、贴吧清算串子');
  });

  it('supports upsertSections, removeSections, and upsertRootItems for flat panels', () => {
    const withSecOps = applyPanelPatchToContent(SAMPLE_LEDGER, {
      key: 'character_ledger',
      removeSections: ['维度外实机与社区风评追踪'],
      upsertSections: {
        '🎒 背包与关键道具': '- **旧军服**：修好了拉链\n- **餐补券**：500 贝币',
      },
    });
    expect(withSecOps).not.toContain('维度外实机与社区风评追踪');
    expect(withSecOps).toContain('### 🎒 背包与关键道具');
    expect(withSecOps).toContain('- **旧军服**：修好了拉链');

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
      name: '骰娘',
      description: '安科导游',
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

    // Floor 2 patches 女漂泊者 -> 81
    const t2Panels = resolveCommitPanelsAndPersistedState({
      basePersisted: readPersistedPanelsFromVars(vars1),
      ancestryTurns: [turn1],
      submittedPanels: [],
      panelPatches: [
        {
          key: 'character_ledger',
          upsertItems: { 人物关系网: { 女漂泊者: '`81`', 阿布: '`68`' } },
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
    expect(rehydratedText).toContain('- **女漂泊者**：`81`');
    expect(rehydratedText).toContain('- **阿布**：`68`');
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
    expect(afterRevertPanels[0].content).toContain('- **女漂泊者**：`50`');
    expect(afterRevertPanels[0].content).not.toContain('阿布');
  });
});
