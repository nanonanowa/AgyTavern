import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StoryTurn } from '../src/shared/types.js';
import { TavernStore } from '../src/shared/storage.js';
import {
  buildCompactionAnchorTable,
  parseFloorCoordString,
  recallFloorsHybrid,
  tokenizeForRecall,
} from '../src/shared/recall.js';
import { computeLineDiff } from '../src/shared/diff.js';
import {
  decodeTextBuffer,
  listReferenceFiles,
  parseChapterOutline,
  readReferenceFile,
} from '../src/shared/reference-reader.js';
import {
  buildCampaignRadarIndex,
  validateDataDirectory,
} from '../src/shared/data-guard.js';

function makeTurn(overrides: Partial<StoryTurn> & { floor: number }): StoryTurn {
  return {
    id: `turn_${overrides.arc ?? 1}_${overrides.floor}`,
    floor: overrides.floor,
    arc: overrides.arc ?? 1,
    timestamp: `2026-01-01T00:${String(overrides.floor).padStart(2, '0')}:00.000Z`,
    mode: overrides.mode ?? 'theater',
    userMessage: overrides.userMessage ?? `Action at floor ${overrides.floor}`,
    game: overrides.game ?? `Narrative body for floor ${overrides.floor}.`,
    options: overrides.options ?? [],
    comment: overrides.comment ?? '',
    status: overrides.status,
    tags: overrides.tags,
    starred: overrides.starred,
    starNote: overrides.starNote,
  };
}

describe('Recall & Compaction Anchor Table', () => {
  it('tokenizes ASCII words and CJK 2-grams (plus single-char CJK)', () => {
    const tokens = tokenizeForRecall('秘银怀表与剑 SilverKey a1 x');
    expect(tokens).toContain('秘银');
    expect(tokens).toContain('银怀');
    expect(tokens).toContain('怀表');
    expect(tokens).toContain('表与');
    expect(tokens).toContain('与剑');
    expect(tokens).toContain('silverkey');
    expect(tokens).toContain('a1');
    expect(tokens).not.toContain('x');

    expect(tokenizeForRecall('剑')).toEqual(['剑']);
    expect(tokenizeForRecall('')).toEqual([]);
  });

  it('parses floor coordinate strings and rejects non-coordinate keyword queries', () => {
    expect(parseFloorCoordString('1-3, 7, 12..15')).toEqual([[1, 3], 7, [12, 15]]);
    expect(parseFloorCoordString('#2~#4，8；10 - 6')).toEqual([[2, 4], 8, [6, 10]]);
    expect(parseFloorCoordString('5')).toEqual([5]);
    expect(parseFloorCoordString('旧钟楼 秘银怀表')).toEqual([]);
    expect(parseFloorCoordString('第3章')).toEqual([]);
    expect(parseFloorCoordString('3-')).toEqual([]);
    expect(parseFloorCoordString('')).toEqual([]);
  });

  it('recalls explicit multi-range coordinates [[2,3], 6] chronologically without window by default', () => {
    const turns = [1, 2, 3, 4, 5, 6, 7].map((f) => makeTurn({ floor: f }));
    const res = recallFloorsHybrid(turns, { floors: [[2, 3], 6] });

    expect(res.totalMatched).toBe(3);
    expect(res.hits.map((h) => h.turn.floor)).toEqual([2, 3, 6]);
    expect(res.hits.every((h) => h.reason === 'coord')).toBe(true);
    expect(res.truncatedByBudget).toBe(false);
    expect(res.usedChars).toBe(res.formattedText.length);
  });

  it('ranks Chinese queries with BM25+IDF, exact-phrase boost, ±1 context window, and maxChars budget', () => {
    const turns: StoryTurn[] = [
      makeTurn({
        floor: 1,
        game: '清晨的港口弥漫着薄雾，水手们正在整理缆绳。',
        status: { location: '北港码头', summary: '出发前的日常准备' },
      }),
      makeTurn({
        floor: 2,
        game: '走廊尽头传来一阵低沉的齿轮转动声，似乎有人走过。',
        status: { location: '钟楼一层' },
      }),
      makeTurn({
        floor: 3,
        userMessage: '检查暗格里的物件',
        game: '你在旧钟楼的石砖缝隙中翻出了一枚刻着星图的秘银怀表，表盖内侧留着一道划痕。',
        comment: '关键道具首次登场',
        starred: true,
        starNote: '获得秘银怀表',
        status: { location: '旧钟楼顶层', summary: '发现秘银怀表' },
        tags: { 线索: '星图秘银怀表' },
      }),
      makeTurn({
        floor: 4,
        game: '离开钟楼后，雨势渐大，石板路上积起了水洼。',
        status: { location: '钟楼外街' },
      }),
      makeTurn({
        floor: 5,
        game: '集市摊贩兜售着廉价的银饰和普通铜表，没有任何特别之处。',
        status: { location: '南区集市' },
      }),
      makeTurn({
        floor: 6,
        game: '旅店壁炉里的柴火噼啪作响，众人商议明天的路线。',
        status: { location: '橡木旅店' },
      }),
    ];

    const res = recallFloorsHybrid(turns, { query: '秘银怀表' });
    expect(res.totalMatched).toBeGreaterThanOrEqual(1);

    const floor3Hit = res.hits.find((h) => h.turn.floor === 3);
    expect(floor3Hit).toBeDefined();
    expect(floor3Hit?.reason).toBe('match');
    expect(floor3Hit?.score).toBeGreaterThan(4.0);

    // ±1 context window around floor 3 pulls floors 2 and 4 chronologically
    const hitFloors = res.hits.map((h) => h.turn.floor);
    expect(hitFloors).toEqual([2, 3, 4]);
    expect(res.hits.find((h) => h.turn.floor === 2)?.reason).toBe('window');
    expect(res.hits.find((h) => h.turn.floor === 4)?.reason).toBe('window');

    // Tight maxChars budget keeps top match first and never exceeds maxChars
    const tight = recallFloorsHybrid(turns, { query: '秘银怀表', maxChars: 180 });
    expect(tight.truncatedByBudget).toBe(true);
    expect(tight.hits.length).toBeGreaterThanOrEqual(1);
    expect(tight.hits[0].turn.floor).toBe(3);
    expect(tight.usedChars).toBeLessThanOrEqual(180);
    expect(tight.formattedText.length).toBe(tight.usedChars);

    // Very tiny budget with overly long single turn still keeps 1 hit and truncates gracefully
    const longTurn = makeTurn({
      floor: 1,
      game: '长文本'.repeat(400),
    });
    const tiny = recallFloorsHybrid([longTurn], { floors: [1], maxChars: 120 });
    expect(tiny.hits.length).toBe(1);
    expect(tiny.truncatedByBudget).toBe(true);
    expect(tiny.usedChars).toBeLessThanOrEqual(120);
  });

  it('builds compaction anchor table with range, starred notes, OOC turns, and ~10-floor milestones', () => {
    const turns: StoryTurn[] = [];
    for (let f = 1; f <= 22; f++) {
      turns.push(
        makeTurn({
          floor: f,
          mode: f === 5 || f === 14 ? 'chat' : 'theater',
          userMessage: f === 5 ? 'OOC: 下一段节奏稍微放慢一点' : `Turn ${f} input`,
          game: f === 12 ? '在书库密室揭晓了古卷的真相。' : `Story progression at floor ${f}.`,
          comment: f === 14 ? '双方确认保留支线伏笔' : '',
          starred: f === 3 || f === 12,
          starNote: f === 3 ? '初遇守塔人' : f === 12 ? '古卷真相揭晓' : undefined,
          status: {
            location: f <= 10 ? '钟楼广场' : f <= 20 ? '旧书库' : '北境驿站',
            summary: `第${f}层事件摘要`,
          },
        }),
      );
    }

    const md = buildCompactionAnchorTable(turns);
    expect(md).toContain('#1 ~ #22');
    expect(md).toContain('22 turns');
    // Starred entries + notes
    expect(md).toContain('#3');
    expect(md).toContain('初遇守塔人');
    expect(md).toContain('#12');
    expect(md).toContain('古卷真相揭晓');
    // OOC turns
    expect(md).toContain('#5');
    expect(md).toContain('下一段节奏稍微放慢一点');
    expect(md).toContain('#14');
    // Segment milestones
    expect(md).toContain('[#1-#10]');
    expect(md).toContain('[#11-#20]');
    expect(md).toContain('[#21-#22]');
  });
});

describe('Line Diff (LCS + Large-File Fallback)', () => {
  it('computes exact LCS diff with added, removed, unchanged counts and line numbers', () => {
    const oldText = ['alpha', 'beta', 'gamma', 'delta'].join('\n');
    const newText = ['alpha', 'beta-edited', 'gamma', 'epsilon', 'delta'].join('\n');

    const diff = computeLineDiff(oldText, newText);
    expect(diff.unchanged).toBe(3);
    expect(diff.removed).toBe(1);
    expect(diff.added).toBe(2);

    const reconstructedOld = diff.lines.filter((l) => l.type !== 'add').map((l) => l.text);
    const reconstructedNew = diff.lines.filter((l) => l.type !== 'del').map((l) => l.text);
    expect(reconstructedOld).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(reconstructedNew).toEqual(['alpha', 'beta-edited', 'gamma', 'epsilon', 'delta']);

    // Verify 1-based monotonic line numbering
    const oldNums = diff.lines.filter((l) => l.oldLine !== undefined).map((l) => l.oldLine);
    const newNums = diff.lines.filter((l) => l.newLine !== undefined).map((l) => l.newLine);
    expect(oldNums).toEqual([1, 2, 3, 4]);
    expect(newNums).toEqual([1, 2, 3, 4, 5]);
  });

  it('handles empty inputs cleanly', () => {
    expect(computeLineDiff('', '')).toEqual({
      lines: [],
      added: 0,
      removed: 0,
      unchanged: 0,
    });
    const addedOnly = computeLineDiff('', 'line1\nline2\n');
    expect(addedOnly.added).toBe(2);
    expect(addedOnly.removed).toBe(0);
    expect(addedOnly.unchanged).toBe(0);
  });

  it('uses greedy window fallback safely when oldLines * newLines > 400_000', () => {
    // 700 x 700 = 490_000 > 400_000, with first & last lines modified so mid slice also > 400_000
    const oldArr: string[] = [];
    const newArr: string[] = [];
    for (let i = 0; i < 700; i++) {
      oldArr.push(`row-${i}-shared`);
      newArr.push(`row-${i}-shared`);
    }
    oldArr[0] = 'old-head';
    newArr[0] = 'new-head';
    oldArr[699] = 'old-tail';
    newArr[699] = 'new-tail';
    newArr.splice(350, 0, 'inserted-middle-1', 'inserted-middle-2');
    oldArr.splice(500, 1);

    const startMs = Date.now();
    const diff = computeLineDiff(oldArr.join('\n'), newArr.join('\n'));
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(1000);
    expect(diff.unchanged).toBeGreaterThan(690);
    expect(diff.added).toBeGreaterThanOrEqual(4);
    expect(diff.removed).toBeGreaterThanOrEqual(2);

    const reconstructedOld = diff.lines.filter((l) => l.type !== 'add').map((l) => l.text);
    const reconstructedNew = diff.lines.filter((l) => l.type !== 'del').map((l) => l.text);
    expect(reconstructedOld).toEqual(oldArr);
    expect(reconstructedNew).toEqual(newArr);
  });
});

describe('Reference Reader (Encoding, Outline, Path Jail)', () => {
  it('decodes UTF-8, UTF-8 BOM, UTF-16LE BOM, UTF-16BE BOM, and GBK/GB18030 buffers', () => {
    const utf8 = decodeTextBuffer(Buffer.from('你好世界 Hello', 'utf8'));
    expect(utf8).toEqual({ text: '你好世界 Hello', encoding: 'utf-8' });

    const utf8Bom = decodeTextBuffer(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('带BOM文本', 'utf8')]),
    );
    expect(utf8Bom).toEqual({ text: '带BOM文本', encoding: 'utf-8' });

    const utf16leBom = decodeTextBuffer(
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好', 'utf16le')]),
    );
    expect(utf16leBom).toEqual({ text: '你好', encoding: 'utf-16le' });

    // UTF-16BE BOM + "你好" (U+4F60 U+597D)
    const utf16beBom = decodeTextBuffer(Buffer.from([0xfe, 0xff, 0x4f, 0x60, 0x59, 0x7d]));
    expect(utf16beBom).toEqual({ text: '你好', encoding: 'utf-16be' });

    // GBK bytes for "你好"
    const gbk = decodeTextBuffer(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
    expect(gbk.text).toBe('你好');
    expect(gbk.encoding).toBe('gb18030');
  });

  it('parses Chinese, English, Markdown, and bracket chapter outlines with exact offsets', () => {
    const sample = [
      '前言内容',
      '第一章 雾中钟楼',
      '钟声在午夜敲响。',
      'Chapter 2 The Clockmaker',
      'Gears turned in the dark.',
      '## 第三节 地下密室',
      '石门缓缓开启。',
      '【终章】',
      '黎明降临。',
    ].join('\n');

    const outline = parseChapterOutline(sample);
    expect(outline.length).toBe(4);
    expect(outline.map((c) => c.title)).toEqual([
      '第一章 雾中钟楼',
      'Chapter 2 The Clockmaker',
      '## 第三节 地下密室',
      '【终章】',
    ]);
    expect(outline[0].startLine).toBe(2);
    expect(outline[1].startLine).toBe(4);

    // Slicing by startChar + lengthChars matches exact chapter text
    const ch0 = sample.slice(outline[0].startChar, outline[0].startChar + outline[0].lengthChars);
    expect(ch0).toContain('第一章 雾中钟楼');
    expect(ch0).toContain('钟声在午夜敲响。');
    expect(ch0).not.toContain('Chapter 2');
  });

  it('lists jailed reference files up to depth 2, supports read modes, and blocks path/symlink escapes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-ref-'));
    try {
      const refsDir = path.join(tmpRoot, 'references');
      const outsideFile = path.join(tmpRoot, 'outside-secret.txt');
      fs.mkdirSync(path.join(refsDir, 'lore', 'deep', 'too-deep'), { recursive: true });
      fs.writeFileSync(outsideFile, 'TOP SECRET OUTSIDE DATA', 'utf8');

      const novelContent = [
        '第一章 序幕',
        '雾气笼罩着古老的石桥，守夜人提着铜灯巡逻。',
        '第二章 密信',
        '信封上盖着银色蜡印，字迹提到北塔星图。',
      ].join('\n');

      fs.writeFileSync(path.join(refsDir, 'novel.txt'), novelContent, 'utf8');
      fs.writeFileSync(path.join(refsDir, 'lore', 'world.md'), '# 世界观\n魔法源自星辰。', 'utf8');
      fs.writeFileSync(
        path.join(refsDir, 'lore', 'deep', 'notes.json'),
        JSON.stringify({ era: 'First Age' }),
        'utf8',
      );
      // Depth 3 file should not appear in listReferenceFiles (max depth 2)
      fs.writeFileSync(
        path.join(refsDir, 'lore', 'deep', 'too-deep', 'ignored.txt'),
        'depth 3',
        'utf8',
      );
      // Escaping symlink inside refsDir
      fs.symlinkSync(outsideFile, path.join(refsDir, 'escape-link.txt'));

      const listed = listReferenceFiles(refsDir);
      const relPaths = listed.map((f) => f.relPath);
      expect(relPaths).toContain('novel.txt');
      expect(relPaths).toContain('lore/world.md');
      expect(relPaths).toContain('lore/deep/notes.json');
      expect(relPaths).not.toContain('lore/deep/too-deep/ignored.txt');
      expect(relPaths).not.toContain('escape-link.txt');

      // Outline, chapter, excerpt, and search modes
      const outlineRes = readReferenceFile(refsDir, 'novel.txt', { mode: 'outline' });
      expect(outlineRes.chapters?.length).toBe(2);

      const ch1Res = readReferenceFile(refsDir, 'novel.txt', { mode: 'chapter', chapterIndex: 1 });
      expect(ch1Res.content).toContain('第二章 密信');
      expect(ch1Res.content).toContain('北塔星图');

      const excerptRes = readReferenceFile(refsDir, 'novel.txt', {
        mode: 'excerpt',
        startChar: 0,
        maxChars: 12,
      });
      expect(excerptRes.content?.length).toBe(12);
      expect(excerptRes.hasMore).toBe(true);

      const searchRes = readReferenceFile(refsDir, 'novel.txt', {
        mode: 'search',
        query: '北塔星图',
      });
      expect(searchRes.matches?.length).toBe(1);
      expect(searchRes.matches?.[0].chapterIndex).toBe(1);

      // Path jail enforcement
      expect(() => readReferenceFile(refsDir, '../outside-secret.txt')).toThrow(/escapes/i);
      expect(() => readReferenceFile(refsDir, 'lore/../../outside-secret.txt')).toThrow(/escapes/i);
      expect(() => readReferenceFile(refsDir, outsideFile)).toThrow(/relative/i);
      expect(() => readReferenceFile(refsDir, 'escape-link.txt')).toThrow(/symlink escapes/i);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Data Guard & Campaign Radar Index', () => {
  it('detects malformed JSON, missing required fields, and corrupted JSONL lines with line numbers', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-guard-'));
    try {
      const store = new TavernStore(tmpRoot);
      const dataDir = store.dataDir;

      // Corrupt config.json
      fs.writeFileSync(path.join(dataDir, 'config.json'), '{bad json', 'utf8');
      // Invalid personas.json
      fs.writeFileSync(path.join(dataDir, 'personas.json'), JSON.stringify([{ id: '' }]), 'utf8');
      // Card directory missing required name
      fs.mkdirSync(path.join(dataDir, 'cards', 'broken_card'), { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'cards', 'broken_card', 'meta.json'),
        JSON.stringify({ id: 'broken_card' }),
        'utf8',
      );
      // Worldbook directory with malformed entry frontmatter
      fs.mkdirSync(path.join(dataDir, 'worldbooks', 'broken_wb', 'entries'), { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'worldbooks', 'broken_wb', 'meta.json'),
        JSON.stringify({ id: 'broken_wb', name: 'Bad WB' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(dataDir, 'worldbooks', 'broken_wb', 'entries', '001_bad.md'),
        'missing frontmatter',
        'utf8',
      );
      // Preset directory missing name
      fs.mkdirSync(path.join(dataDir, 'presets', 'broken_preset'), { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'presets', 'broken_preset', 'meta.json'),
        JSON.stringify({ id: 'broken_preset' }),
        'utf8',
      );

      // Campaign with valid meta, broken vars, and corrupted line 2 in turns JSONL
      const campDir = path.join(dataDir, 'campaigns', 'camp_alpha');
      fs.mkdirSync(path.join(campDir, 'turns'), { recursive: true });
      fs.writeFileSync(
        path.join(campDir, 'meta.json'),
        JSON.stringify({ id: 'camp_alpha', name: 'Alpha', cardId: 'c1', arcNumber: 1 }),
        'utf8',
      );
      fs.writeFileSync(path.join(campDir, 'vars.json'), '[1, 2, 3]', 'utf8');
      fs.writeFileSync(path.join(campDir, 'handoff-tail.json'), '{"not":"array"}', 'utf8');
      const validLine = JSON.stringify(makeTurn({ floor: 1 }));
      const corruptLine = '{"id": "turn_2", "floor": 2, broken';
      const missingFieldLine = JSON.stringify({ floor: 3, game: 'missing id' });
      fs.writeFileSync(
        path.join(campDir, 'turns', 'arc-1.jsonl'),
        [validLine, corruptLine, missingFieldLine].join('\n') + '\n',
        'utf8',
      );

      const issues = validateDataDirectory(dataDir);
      expect(issues.some((i) => i.file === 'config.json' && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.file === 'personas.json' && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.file === 'cards/broken_card/meta.json' && i.message.includes('name'))).toBe(true);
      expect(issues.some((i) => i.file === 'worldbooks/broken_wb/entries/001_bad.md' && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.file === 'presets/broken_preset/meta.json' && i.message.includes('name'))).toBe(true);
      expect(issues.some((i) => i.file === 'campaigns/camp_alpha/vars.json' && i.severity === 'error')).toBe(true);
      expect(issues.some((i) => i.file === 'campaigns/camp_alpha/handoff-tail.json' && i.severity === 'error')).toBe(true);
      expect(
        issues.some(
          (i) =>
            i.file === 'campaigns/camp_alpha/turns/arc-1.jsonl' &&
            i.message.includes('Line 2'),
        ),
      ).toBe(true);
      expect(
        issues.some(
          (i) =>
            i.file === 'campaigns/camp_alpha/turns/arc-1.jsonl' &&
            i.message.includes('Line 3'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('builds a complete campaign radar index with assets, arcs, archive, taste anchors, vars, and warnings', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-radar-'));
    try {
      const store = new TavernStore(tmpRoot);

      const card = store.saveCard({
        id: 'card_warden',
        name: '守塔人',
        description: '古塔看守者',
        personality: '沉稳',
        scenario: '雨夜古塔',
        firstMessage: '灯火在风中摇曳。',
        alternateGreetings: ['清晨的钟声响起。', '雪夜里的来访者。'],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: ['悬疑', '蒸汽朋克'],
        avatarFile: 'card_warden.png',
        embeddedLorebook: [
          {
            uid: 'emb_1',
            comment: '古塔结构',
            content: '古塔共有七层。',
            keys: [],
            secondaryKeys: [],
            constant: true,
            enabled: true,
            selective: false,
            order: 1,
            position: 'before_char',
            depth: 0,
            useRegex: false,
          },
        ],
        importedAt: '2026-01-01T00:00:00.000Z',
      });

      const wb = store.saveWorldbook({
        id: 'wb_city',
        name: '雾城志',
        importedAt: '2026-01-01T00:00:00.000Z',
        entries: [
          {
            uid: 'w1',
            comment: '雾城常驻设定',
            content: '雾城终年多雨。',
            keys: [],
            secondaryKeys: [],
            constant: true,
            enabled: true,
            selective: false,
            order: 1,
            position: 'before_char',
            depth: 0,
            useRegex: false,
          },
          {
            uid: 'w2',
            comment: '星图秘银',
            content: '星图秘银可折射星光。',
            keys: ['秘银'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 2,
            position: 'after_char',
            depth: 0,
            useRegex: false,
          },
          {
            uid: 'w3',
            comment: '已禁用条目',
            content: '备用草稿',
            keys: ['草稿'],
            secondaryKeys: [],
            constant: false,
            enabled: false,
            selective: false,
            order: 3,
            position: 'after_char',
            depth: 0,
            useRegex: false,
          },
        ],
      });

      const preset = store.savePreset({
        id: 'preset_studio',
        name: '剧场标准预设',
        importedAt: '2026-01-01T00:00:00.000Z',
        personaRolePrompt: '叙事助手',
        modules: [
          { id: 'm1', name: '文风模块', category: '文风', content: '克制细腻', enabled: true, placement: 'system' },
          { id: 'm2', name: '备用模块', category: '备用', content: '暂不启用', enabled: false, placement: 'tail' },
        ],
        outputContractTheater: 'theater',
        outputContractChat: 'chat',
        processorFile: 'studio.processor.mjs',
      });

      const camp = store.createCampaign({
        name: '雾城奇案',
        cardId: card.id,
        presetId: preset.id,
        userName: '旅人',
        activeWorldbookIds: [wb.id],
      });

      store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '推开塔门',
        game: '木门发出一声悠长的吱呀声。',
        options: [],
        comment: '',
        starred: true,
        starNote: '进入古塔',
      });
      store.appendTurn(camp.id, {
        mode: 'chat',
        userMessage: 'OOC: 保持悬疑氛围',
        game: '明白，后续继续压低节奏。',
        options: [],
        comment: '节奏共识',
      });

      store.saveCampaignVars(camp.id, { trust: 65, inventory_key: true });
      store.commitArchiveAndAdvanceArc(
        camp.id,
        ['【世界观基线】', '雾城雨夜规则', '## 分段剧情年表', '第一幕开启'].join('\n'),
        { advanceArc: false },
      );

      // Write global and campaign taste-anchors.md + referenced processor stub inside preset repo
      fs.writeFileSync(
        path.join(store.presetDir(preset.id), 'studio.processor.mjs'),
        'export default {};\n',
        'utf8',
      );
      fs.writeFileSync(path.join(store.dataDir, 'taste-anchors.md'), '全局文风锚点：克制留白。', 'utf8');
      fs.writeFileSync(
        path.join(store.dataDir, 'campaigns', camp.id, 'taste-anchors.md'),
        '本局偏好：慢热推理。',
        'utf8',
      );

      const radar = buildCampaignRadarIndex(store, camp.id);
      expect(radar.campaign.name).toBe('雾城奇案');
      expect(radar.card).toEqual({
        id: 'card_warden',
        name: '守塔人',
        tags: ['悬疑', '蒸汽朋克'],
        greetingCount: 3,
        embeddedLoreCount: 1,
        hasAvatar: true,
      });
      expect(radar.worldbooks).toEqual([
        {
          id: 'wb_city',
          name: '雾城志',
          missing: false,
          totalEntries: 3,
          enabledEntries: 2,
          constantEntries: 1,
          triggerEntries: 1,
        },
      ]);
      expect(radar.preset).toEqual({
        id: 'preset_studio',
        name: '剧场标准预设',
        enabledModules: 1,
        totalModules: 2,
        processorFile: 'studio.processor.mjs',
      });
      expect(radar.totalTurns).toBe(2);
      expect(radar.arcs.length).toBe(1);
      expect(radar.arcs[0].minFloor).toBe(1);
      expect(radar.arcs[0].maxFloor).toBe(2);
      expect(radar.arcs[0].oocCount).toBe(1);
      expect(radar.arcs[0].starredFloors).toHaveLength(1);
      expect(radar.arcs[0].starredFloors[0].starNote).toBe('进入古塔');
      expect(radar.archive.headings).toEqual(['【世界观基线】', '分段剧情年表']);
      expect(radar.archive.charCount).toBeGreaterThan(0);
      expect(radar.tasteAnchors.campaignCharCount).toBeGreaterThan(0);
      expect(radar.tasteAnchors.globalCharCount).toBeGreaterThan(0);
      expect(radar.varsKeys).toEqual(['inventory_key', 'trust']);
      expect(radar.integrityIssues).toEqual([]);
      expect(radar.formattedMarkdown).toContain('雾城奇案');
      expect(radar.formattedMarkdown).toContain('守塔人');
      expect(radar.formattedMarkdown).toContain('雾城志');
      expect(radar.formattedMarkdown).toContain('进入古塔');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('deleteCardWithCleanup wipes unplayed 0-turn runs, detaches played archives cleanly, and supports cascade all with zero validation warnings', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-delcard-'));
    try {
      const store = new TavernStore(tmpRoot);
      // Keep a second card alive so validCardIds.size > 0 triggers dangling cardId checks
      store.saveCard({
        id: 'card_keep',
        name: '保留卡',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: 'hi',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
      });

      // Card A: 1 empty 0-turn campaign + 1 played campaign
      store.saveCard({
        id: 'card_alpha',
        name: '测试卡A',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: 'hello',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
      });
      const emptyCamp = store.createCampaign({ name: '空局', cardId: 'card_alpha' });
      const playedCamp = store.createCampaign({ name: '已玩局', cardId: 'card_alpha' });
      store.appendTurn(playedCamp.id, {
        mode: 'theater',
        userMessage: '推开门',
        game: '门后一片漆黑。',
        options: [],
        comment: '',
      });

      const resEmpty = store.deleteCardWithCleanup('card_alpha', { cascadeCampaigns: 'empty' });
      expect(resEmpty.removed).toBe(true);
      expect(resEmpty.deletedCampaignIds).toEqual([emptyCamp.id]);
      expect(resEmpty.detachedCampaignIds).toEqual([playedCamp.id]);
      expect(store.getCard('card_alpha')).toBeNull();
      expect(store.getCampaign(emptyCamp.id)).toBeNull();
      const keptCamp = store.getCampaign(playedCamp.id);
      expect(keptCamp).not.toBeNull();
      expect(keptCamp?.cardId).toBe('');
      expect(validateDataDirectory(store.dataDir)).toEqual([]);

      // Card B: cascadeCampaigns: 'all' deletes even played campaigns cleanly
      store.saveCard({
        id: 'card_beta',
        name: '测试卡B',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: 'hello',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
      });
      const betaCamp = store.createCampaign({ name: '全删局', cardId: 'card_beta' });
      store.appendTurn(betaCamp.id, {
        mode: 'theater',
        userMessage: '行动',
        game: '剧情内容。',
        options: [],
        comment: '',
      });

      const resAll = store.deleteCardWithCleanup('card_beta', { cascadeCampaigns: 'all' });
      expect(resAll.removed).toBe(true);
      expect(resAll.deletedCampaignIds).toEqual([betaCamp.id]);
      expect(store.getCampaign(betaCamp.id)).toBeNull();
      expect(validateDataDirectory(store.dataDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
