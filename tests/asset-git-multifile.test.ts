import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TavernStore } from '../src/shared/storage.js';
import {
  commitAssetRepo,
  getAssetGitDiff,
  getAssetGitLog,
  getAssetGitStatus,
  isGitAvailable,
  rollbackAssetRepo,
  runAssetGit,
} from '../src/shared/asset-git.js';
import { validateDataDirectory } from '../src/shared/data-guard.js';
import { createPlaceholderPngBuffer } from '../src/shared/export-import.js';
import { runPostCommitProcessor } from '../src/shared/processor.js';
import type { CharacterCardData, PresetProfile, WorldbookData } from '../src/shared/types.js';

function makeTmpWorkspace(prefix = 'agytavern-git-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Per-Asset Multi-File Git Storage & Auto-Migration', () => {
  it('unpacks card, worldbook, and preset into RP-Studio-style multi-file repos and tracks avatar.png in git', async () => {
    const tmpRoot = makeTmpWorkspace();
    try {
      const store = new TavernStore(tmpRoot);

      const cardInput: CharacterCardData = {
        id: 'clockwork_keeper',
        name: '钟表馆主',
        description: '第一行设定\n第二行细节：戴着黄铜单片镜。',
        personality: '克制、温和',
        scenario: '雨夜的星象钟表茶馆',
        firstMessage: '壁炉的火光在茶杯边晃动。\n“请坐。”',
        alternateGreetings: ['清晨的第一声钟鸣。', '雪夜的访客推开了门。'],
        messageExample: '<START>\n{{char}}: “时间从未停歇。”',
        systemPrompt: '保持克制的奇幻日常基调。',
        postHistoryInstructions: '注意时间线推进。',
        creatorNotes: '测试多文件拆包角色卡',
        tags: ['奇幻', '日常'],
        embeddedLorebook: [
          {
            uid: 'lore_hall',
            comment: '星象厅规则',
            content: '星象厅午夜不可触碰主齿轮。\n第二行补充说明。',
            keys: ['星象厅', '齿轮'],
            secondaryKeys: ['午夜'],
            selective: true,
            constant: false,
            enabled: true,
            order: 50,
            position: 'after_char',
            depth: 4,
            useRegex: false,
          },
          {
            uid: 'lore_tea',
            comment: '月光红茶',
            content: '饮下后可短暂平复焦躁。',
            keys: ['红茶'],
            secondaryKeys: [],
            selective: false,
            constant: true,
            enabled: true,
            order: 100,
            position: 'before_char',
            depth: 0,
            useRegex: false,
          },
        ],
        postRegex: [
          {
            name: 'strip-debug',
            pattern: '\\[DEBUG\\]',
            flags: 'g',
            replacement: '',
            target: 'game',
          },
        ],
        customCss: {
          shared: '.story-prose { letter-spacing: 0.02em; }',
          turnBar: '.tb-card { border-radius: 12px; }',
        },
        stMeta: { creator: 'test-author', character_version: '1.2' },
        importedAt: '2026-12-19T00:00:00.000Z',
      };

      const savedCard = store.saveCard(cardInput);
      const png = createPlaceholderPngBuffer();
      store.saveCardAvatar(savedCard.id, png);

      const cDir = store.cardDir(savedCard.id);
      expect(fs.existsSync(path.join(cDir, 'meta.json'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'description.md'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'first_message.md'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'alternate_greetings', '01.md'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'alternate_greetings', '02.md'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'scripts', 'post_regex.json'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'css', 'shared.css'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'css', 'turn-bar.css'))).toBe(true);
      expect(fs.existsSync(path.join(cDir, 'css', 'sidebar.css'))).toBe(false);
      expect(fs.existsSync(path.join(cDir, 'avatar.png'))).toBe(true);

      const loreFiles = fs.readdirSync(path.join(cDir, 'lore')).sort();
      expect(loreFiles).toHaveLength(2);
      expect(loreFiles[0]).toMatch(/^001_/);
      expect(loreFiles[1]).toMatch(/^002_/);

      // Exact round-trip check
      const loadedCard = store.getCard(savedCard.id)!;
      expect(loadedCard.description).toBe(cardInput.description);
      expect(loadedCard.alternateGreetings).toEqual(cardInput.alternateGreetings);
      expect(loadedCard.embeddedLorebook).toHaveLength(2);
      expect(loadedCard.embeddedLorebook![0].content).toBe(cardInput.embeddedLorebook![0].content);
      expect(loadedCard.embeddedLorebook![0].selective).toBe(true);
      expect(loadedCard.postRegex).toEqual(cardInput.postRegex);
      expect(loadedCard.customCss).toEqual(cardInput.customCss);
      expect(loadedCard.stMeta).toEqual(cardInput.stMeta);
      expect(loadedCard.avatarFile).toBe('avatar.png');
      expect(store.getCardAvatarBuffer(loadedCard)?.length).toBeGreaterThan(20);

      // Verify avatar.png is tracked in the card's own .git repo
      if (isGitAvailable()) {
        expect(fs.existsSync(path.join(cDir, '.git'))).toBe(true);
        const tracked = runAssetGit(cDir, ['ls-files']);
        expect(tracked).toContain('avatar.png');
        expect(tracked).toContain('description.md');
        expect(tracked).toContain('css/shared.css');
      }

      // Direct edit to description.md is immediately live in TavernStore
      fs.writeFileSync(path.join(cDir, 'description.md'), '新设定：手里提着一盏蓝光提灯。\n', 'utf8');
      expect(store.getCard(savedCard.id)!.description).toBe('新设定：手里提着一盏蓝光提灯。\n');

      // Deleting alternate greeting #2 and lore #2 removes stale .md files
      store.saveCard({
        ...loadedCard,
        alternateGreetings: [loadedCard.alternateGreetings[0]],
        embeddedLorebook: [loadedCard.embeddedLorebook![0]],
      });
      expect(fs.readdirSync(path.join(cDir, 'alternate_greetings'))).toEqual(['01.md']);
      expect(fs.readdirSync(path.join(cDir, 'lore'))).toHaveLength(1);

      // Worldbook multi-file round-trip
      const wbInput: WorldbookData = {
        id: 'harbor_atlas',
        name: '雾港风物志',
        importedAt: '2026-12-19T00:00:00.000Z',
        entries: [
          {
            uid: 'w1',
            comment: '旧灯塔',
            content: '灯塔每晚十点点亮。\n守塔人从不离岗。',
            keys: ['灯塔'],
            secondaryKeys: [],
            selective: false,
            constant: false,
            enabled: true,
            order: 10,
            position: 'after_char',
            depth: 4,
            useRegex: false,
          },
        ],
      };
      store.saveWorldbook(wbInput);
      const loadedWb = store.getWorldbook('harbor_atlas')!;
      expect(loadedWb.entries).toHaveLength(1);
      expect(loadedWb.entries[0].content).toBe(wbInput.entries[0].content);

      // Preset multi-file round-trip + co-located processor.mjs
      const presetInput: PresetProfile = {
        id: 'cozy_preset',
        name: '日常奇幻预设',
        importedAt: '2026-12-19T00:00:00.000Z',
        personaRolePrompt: '你是细腻克制的叙事导演。',
        outputContractTheater: '先输出正文，再调 rp_commit_turn。',
        outputContractChat: 'OOC 自然交流。',
        compactionTemplate: '自定义压缩模板内容',
        processorFile: 'processor.mjs',
        modules: [
          {
            id: 'mod_style',
            name: '文风控制',
            category: '文风',
            content: '多用感官细节。\n避免机械排比。',
            enabled: true,
            placement: 'system',
          },
        ],
        preRules: [
          {
            id: 'r1',
            name: '夜晚氛围提醒',
            enabled: true,
            trigger: 'keyword',
            keywords: ['夜'],
            mode: 'theater',
            content: '描写海雾与微弱灯火。',
          },
        ],
        customCss: { sidebar: '.reader-wrap { font-family: Georgia, serif; }' },
      };
      store.savePreset(presetInput);
      const pDir = store.presetDir('cozy_preset');
      fs.writeFileSync(
        path.join(pDir, 'processor.mjs'),
        `export default { afterCommitTurn(turn) { return { tags: { ...turn.tags, 气象: '海雾' } }; } };\n`,
        'utf8',
      );
      commitAssetRepo(pDir, 'feat: add processor.mjs');

      const loadedPreset = store.getPreset('cozy_preset')!;
      expect(loadedPreset.modules).toEqual(presetInput.modules);
      expect(loadedPreset.preRules).toEqual(presetInput.preRules);
      expect(loadedPreset.compactionTemplate).toBe(presetInput.compactionTemplate);
      expect(loadedPreset.customCss).toEqual(presetInput.customCss);

      const camp = store.createCampaign({
        name: '钟表茶馆日常',
        cardId: savedCard.id,
        presetId: loadedPreset.id,
        activeWorldbookIds: [loadedWb.id],
      });
      const post = await runPostCommitProcessor({
        store,
        campaign: camp,
        card: loadedCard,
        preset: loadedPreset,
        draft: {
          mode: 'theater',
          userMessage: '推开门',
          game: '茶香扑面而来。',
          options: ['点茶'],
          comment: '',
          tags: {},
          panels: [],
        },
      });
      expect(post.draft.tags['气象']).toBe('海雾');

      // Validate entire data dir -> 0 issues
      const issues = validateDataDirectory(store.dataDir);
      expect(issues).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('auto-migrates legacy flat JSON assets (+ avatar PNG + processor.mjs) into per-asset git repos while preserving corrupt files for validator', () => {
    const tmpRoot = makeTmpWorkspace('agytavern-migrate-');
    try {
      const dataDir = path.join(tmpRoot, 'data');
      fs.mkdirSync(path.join(dataDir, 'cards'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'worldbooks'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'presets'), { recursive: true });

      // Legacy flat card + PNG
      const legacyCard: CharacterCardData = {
        id: 'legacy_alice',
        name: '旧版爱丽丝',
        description: '从旧平铺 JSON 迁移而来。',
        personality: '好奇',
        scenario: '图书馆',
        firstMessage: '你好，旅人。',
        alternateGreetings: ['第二开场白'],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: ['迁移测试'],
        avatarFile: 'legacy_alice.png',
        importedAt: '2026-01-01T00:00:00.000Z',
      };
      fs.writeFileSync(path.join(dataDir, 'cards', 'legacy_alice.json'), JSON.stringify(legacyCard, null, 2), 'utf8');
      fs.writeFileSync(path.join(dataDir, 'cards', 'legacy_alice.png'), createPlaceholderPngBuffer());

      // Corrupt flat card (must NOT be deleted or silently swallowed)
      fs.writeFileSync(path.join(dataDir, 'cards', 'corrupt_card.json'), '{broken json', 'utf8');

      // Legacy flat worldbook
      const legacyWb: WorldbookData = {
        id: 'legacy_wb',
        name: '旧版世界书',
        importedAt: '2026-01-01T00:00:00.000Z',
        entries: [
          {
            uid: 'u1',
            comment: '城门',
            content: '城门日落关闭。',
            keys: ['城门'],
            secondaryKeys: [],
            selective: false,
            constant: false,
            enabled: true,
            order: 100,
            position: 'after_char',
            depth: 4,
            useRegex: false,
          },
        ],
      };
      fs.writeFileSync(path.join(dataDir, 'worldbooks', 'legacy_wb.json'), JSON.stringify(legacyWb, null, 2), 'utf8');

      // Legacy flat preset + companion processor
      const legacyPreset: PresetProfile = {
        id: 'legacy_preset',
        name: '旧版预设',
        importedAt: '2026-01-01T00:00:00.000Z',
        personaRolePrompt: '导演',
        modules: [{ id: 'm1', name: '规则', category: 'core', content: '正文细腻', enabled: true, placement: 'system' }],
        outputContractTheater: '剧场协议',
        outputContractChat: '聊天协议',
        processorFile: 'legacy_preset.processor.mjs',
      };
      fs.writeFileSync(path.join(dataDir, 'presets', 'legacy_preset.json'), JSON.stringify(legacyPreset, null, 2), 'utf8');
      fs.writeFileSync(path.join(dataDir, 'presets', 'legacy_preset.processor.mjs'), 'export default {};\n', 'utf8');

      // Constructing TavernStore triggers idempotent auto-migration
      const store = new TavernStore(tmpRoot);

      // Legacy flat valid files removed; new multi-file repos created
      expect(fs.existsSync(path.join(dataDir, 'cards', 'legacy_alice.json'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'cards', 'legacy_alice.png'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'cards', 'legacy_alice', 'description.md'))).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'cards', 'legacy_alice', 'avatar.png'))).toBe(true);
      expect(store.getCard('legacy_alice')!.avatarFile).toBe('avatar.png');
      expect(store.getCard('legacy_alice')!.alternateGreetings).toEqual(['第二开场白']);

      expect(fs.existsSync(path.join(dataDir, 'worldbooks', 'legacy_wb.json'))).toBe(false);
      expect(store.getWorldbook('legacy_wb')!.entries[0].content).toBe('城门日落关闭。');

      expect(fs.existsSync(path.join(dataDir, 'presets', 'legacy_preset.json'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'presets', 'legacy_preset.processor.mjs'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'presets', 'legacy_preset', 'processor.mjs'))).toBe(true);
      expect(store.getPreset('legacy_preset')!.processorFile).toBe('processor.mjs');

      // Corrupt flat JSON kept untouched and reported by validator
      expect(fs.existsSync(path.join(dataDir, 'cards', 'corrupt_card.json'))).toBe(true);
      const issues = validateDataDirectory(dataDir);
      expect(issues.some((i) => i.file === 'cards/corrupt_card.json' && i.severity === 'error')).toBe(true);
      expect(issues.filter((i) => i.file !== 'cards/corrupt_card.json')).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('isolates per-asset Git repos, diffs dirty edits, rolls back working tree and historical revisions cleanly', () => {
    if (!isGitAvailable()) return;
    const tmpRoot = makeTmpWorkspace('agytavern-gitops-');
    try {
      const store = new TavernStore(tmpRoot);
      const cardA = store.saveCard({
        id: 'card_a',
        name: '角色A',
        description: '版本一描述\n第二行不变。',
        personality: '冷静',
        scenario: '车站',
        firstMessage: '列车进站了。',
        alternateGreetings: ['备选一'],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: '2026-12-19T00:00:00.000Z',
      });
      const cardB = store.saveCard({
        id: 'card_b',
        name: '角色B',
        description: '角色B保持干净。',
        personality: '',
        scenario: '',
        firstMessage: '你好。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: '2026-12-19T00:00:00.000Z',
      });

      const dirA = store.cardDir(cardA.id);
      const dirB = store.cardDir(cardB.id);
      const v1Log = getAssetGitLog(dirA, 5);
      expect(v1Log).toHaveLength(1);
      const v1Hash = v1Log[0].hash;

      // Dirty edit on Card A (like rp-studio-editor direct edit_file + new lore file)
      fs.writeFileSync(path.join(dirA, 'description.md'), '版本二草稿描述\n第二行不变。', 'utf8');
      fs.mkdirSync(path.join(dirA, 'lore'), { recursive: true });
      fs.writeFileSync(
        path.join(dirA, 'lore', '001_草稿.md'),
        '---json\n{"uid":"draft1","comment":"草稿","keys":["车票"]}\n---\n车票为铜制。\n',
        'utf8',
      );

      // Card A is dirty, Card B stays 100% clean
      expect(getAssetGitStatus(dirA).dirty).toBe(true);
      expect(getAssetGitStatus(dirB).dirty).toBe(false);

      const diffA = getAssetGitDiff(dirA);
      expect(diffA.dirty).toBe(true);
      expect(diffA.diff).toContain('-版本一描述');
      expect(diffA.diff).toContain('+版本二草稿描述');
      expect(diffA.untrackedFiles).toContain('lore/001_草稿.md');

      // Rollback working tree back to HEAD discards modified & untracked files
      const rbDirty = rollbackAssetRepo(dirA);
      expect(rbDirty.ok).toBe(true);
      expect(rbDirty.mode).toBe('discard_working_tree');
      expect(getAssetGitStatus(dirA).dirty).toBe(false);
      expect(store.getCard(cardA.id)!.description).toBe('版本一描述\n第二行不变。');
      expect(fs.existsSync(path.join(dirA, 'lore', '001_草稿.md'))).toBe(false);

      // Commit a v2 that edits description and removes alternate greeting
      store.saveCard(
        {
          ...store.getCard(cardA.id)!,
          description: '正式版本二描述',
          alternateGreetings: [],
        },
        { autoCommit: false },
      );
      expect(getAssetGitStatus(dirA).dirty).toBe(true);
      const c2 = commitAssetRepo(dirA, 'feat: refine character A v2');
      expect(c2.committed).toBe(true);
      expect(store.getCard(cardA.id)!.alternateGreetings).toEqual([]);

      // Rollback to v1 commit restores deleted alternate greeting AND preserves full history
      const rbHist = rollbackAssetRepo(dirA, { rev: v1Hash, commit: true });
      expect(rbHist.ok).toBe(true);
      expect(rbHist.mode).toBe('restore_revision');
      expect(store.getCard(cardA.id)!.description).toBe('版本一描述\n第二行不变。');
      expect(store.getCard(cardA.id)!.alternateGreetings).toEqual(['备选一']);
      expect(getAssetGitLog(dirA, 10)).toHaveLength(3);

      // CLI smoke test: git-status, diff, commit, history, rollback
      const cliPath = path.resolve(process.cwd(), 'scripts/studio-cli.mjs');
      if (fs.existsSync(path.resolve(process.cwd(), 'dist/shared/asset-git.js'))) {
        const statusOut = JSON.parse(
          execFileSync(process.execPath, [cliPath, 'git-status', '--workspace', tmpRoot], {
            encoding: 'utf8',
          }),
        );
        expect(statusOut.total).toBe(2);
        expect(statusOut.dirtyCount).toBe(0);

        fs.writeFileSync(path.join(dirA, 'personality.md'), '沉静而敏锐', 'utf8');
        const diffOut = execFileSync(
          process.execPath,
          [cliPath, 'diff', 'card', 'card_a', '--workspace', tmpRoot],
          { encoding: 'utf8' },
        );
        expect(diffOut).toContain('+沉静而敏锐');

        const commitOut = JSON.parse(
          execFileSync(
            process.execPath,
            [cliPath, 'commit', 'card', 'card_a', '-m', 'refine personality', '--workspace', tmpRoot],
            { encoding: 'utf8' },
          ),
        );
        expect(commitOut.committed).toBe(true);

        const histOut = JSON.parse(
          execFileSync(
            process.execPath,
            [cliPath, 'history', 'card', 'card_a', '--workspace', tmpRoot],
            { encoding: 'utf8' },
          ),
        );
        expect(histOut.commits[0].message).toBe('refine personality');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('catches malformed ---json frontmatter, bad postRegex, and missing processorFile in multi-file validation', () => {
    const tmpRoot = makeTmpWorkspace('agytavern-val-');
    try {
      const store = new TavernStore(tmpRoot);
      store.saveCard({
        id: 'val_card',
        name: '校验测试卡',
        description: 'ok',
        personality: '',
        scenario: '',
        firstMessage: 'hi',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: '2026-12-19T00:00:00.000Z',
      });
      const cDir = store.cardDir('val_card');
      fs.mkdirSync(path.join(cDir, 'lore'), { recursive: true });
      fs.writeFileSync(path.join(cDir, 'lore', '001_bad.md'), 'no frontmatter at all', 'utf8');
      fs.mkdirSync(path.join(cDir, 'scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(cDir, 'scripts', 'post_regex.json'),
        JSON.stringify([{ pattern: '[unclosed', flags: 'g', replacement: '' }]),
        'utf8',
      );

      store.savePreset({
        id: 'val_preset',
        name: '校验测试预设',
        importedAt: '2026-12-19T00:00:00.000Z',
        personaRolePrompt: 'hi',
        modules: [],
        outputContractTheater: 't',
        outputContractChat: 'c',
        processorFile: 'missing.mjs',
      });

      const issues = validateDataDirectory(store.dataDir);
      expect(issues.some((i) => i.file.includes('lore/001_bad.md') && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.file.includes('scripts/post_regex.json') && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.message.includes('missing.mjs') && i.severity === 'error')).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
