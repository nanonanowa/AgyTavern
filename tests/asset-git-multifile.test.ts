import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TavernStore } from '../src/shared/storage.js';
import { commitAssetRepo, isGitAvailable, runAssetGit } from '../src/shared/asset-git.js';
import { validateDataDirectory } from '../src/shared/data-guard.js';
import { createPlaceholderPngBuffer } from '../src/shared/export-import.js';
import { runPostCommitProcessor } from '../src/shared/processor.js';
import type { CharacterCardData, PresetProfile, WorldbookData } from '../src/shared/types.js';

function makeTmpWorkspace(prefix = 'agytavern-git-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Per-Asset Multi-File Git Storage', () => {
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
      store.saveCardAvatar(savedCard.id, createPlaceholderPngBuffer());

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

      // Verify avatar.png is tracked in the card's own standalone .git repo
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
      expect(validateDataDirectory(store.dataDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps each card repo strictly isolated for native git diff, commit, and checkout', () => {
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

      // Direct edit + save --no-commit leaves Card A dirty while Card B stays clean
      store.saveCard(
        { ...store.getCard(cardA.id)!, description: '版本二草稿描述\n第二行不变。' },
        { autoCommit: false },
      );

      expect(runAssetGit(dirA, ['status', '--porcelain']).trim()).not.toBe('');
      expect(runAssetGit(dirB, ['status', '--porcelain']).trim()).toBe('');

      const diff = runAssetGit(dirA, ['diff']);
      expect(diff).toContain('-版本一描述');
      expect(diff).toContain('+版本二草稿描述');

      // Native git checkout restores Card A cleanly
      runAssetGit(dirA, ['checkout', '--', '.']);
      expect(store.getCard(cardA.id)!.description).toBe('版本一描述\n第二行不变。');
      expect(runAssetGit(dirA, ['status', '--porcelain']).trim()).toBe('');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('catches malformed ---json frontmatter, stray flat JSON, bad postRegex, and missing processorFile', () => {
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
      fs.writeFileSync(path.join(store.dataDir, 'cards', 'stray_flat.json'), '{}', 'utf8');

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
      expect(issues.some((i) => i.file === 'cards/stray_flat.json' && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.message.includes('missing.mjs') && i.severity === 'error')).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
