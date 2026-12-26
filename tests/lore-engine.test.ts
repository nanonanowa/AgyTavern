import { describe, expect, it } from 'vitest';
import type {
  CampaignMeta,
  CharacterCardData,
  LorebookEntry,
  StoryTurn,
  WorldbookData,
} from '../src/shared/types.js';
import {
  collectAllLoreEntriesAnnotated,
  evaluateSelectiveLogic,
  matchesLoreKeyword,
  scanTriggeredLoreAdvanced,
  searchLoreEntriesHybrid,
  type AnnotatedLoreEntry,
} from '../src/shared/lore-engine.js';
import {
  parseCharacterCardBuffer,
  parseLoreEntries,
  parseStPresetJson,
  parseWorldbookJson,
} from '../src/shared/st-importer.js';
import {
  buildPreInvocationTail,
  buildSessionStartBundle,
  buildSessionStartSections,
} from '../src/shared/prompt-engine.js';

function makeEntry(overrides: Partial<LorebookEntry> & { uid: string; comment: string; content: string }): LorebookEntry {
  return {
    keys: [],
    secondaryKeys: [],
    constant: false,
    enabled: true,
    selective: false,
    order: 100,
    position: 'in_chat',
    depth: 4,
    useRegex: false,
    ...overrides,
  };
}

function makeTurn(floor: number, userMessage: string, game: string): StoryTurn {
  return {
    id: `turn_${floor}`,
    floor,
    arc: 1,
    timestamp: '2026-01-01T00:00:00.000Z',
    mode: 'theater',
    userMessage,
    game,
    options: [],
    comment: '',
  };
}

function makeCampaign(overrides: Partial<CampaignMeta> = {}): CampaignMeta {
  return {
    id: 'camp_rain_library',
    name: '雨夜书馆',
    cardId: 'card_linwan',
    presetId: 'preset_default',
    activeWorldbookIds: [],
    greetingIndex: 0,
    userName: '陈墨',
    userPersona: '来访的古籍修复师。',
    mode: 'theater',
    arcNumber: 1,
    keepTailTurns: 10,
    warnTokenK: 110,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    compactionCount: 0,
    ...overrides,
  };
}

function makeCard(embeddedLorebook?: LorebookEntry[]): CharacterCardData {
  return {
    id: 'card_linwan',
    name: '林晚',
    description: '冷静克制的旧书馆管理员。',
    personality: '外冷内热',
    scenario: '雨夜书馆三楼阅览室',
    firstMessage: '雨点敲打在彩绘玻璃窗上。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    embeddedLorebook,
    importedAt: '2026-01-01T00:00:00.000Z',
  };
}

function buildSyntheticPngWithChunk(keyword: string, payloadObj: Record<string, unknown>): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const b64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
  const textData = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(b64, 'latin1'),
  ]);
  const textLen = Buffer.alloc(4);
  textLen.writeUInt32BE(textData.length, 0);
  const textType = Buffer.from('tEXt', 'latin1');
  const textCrc = Buffer.alloc(4);

  const iendLen = Buffer.alloc(4);
  const iendType = Buffer.from('IEND', 'latin1');
  const iendCrc = Buffer.alloc(4);

  return Buffer.concat([sig, textLen, textType, textData, textCrc, iendLen, iendType, iendCrc]);
}

describe('lore-engine: matchesLoreKeyword', () => {
  it('handles caseSensitive flag in literal mode', () => {
    expect(matchesLoreKeyword('A Silver Watch on the desk', 'silver', {})).toBe(true);
    expect(
      matchesLoreKeyword('A Silver Watch on the desk', 'silver', { caseSensitive: true }),
    ).toBe(false);
    expect(
      matchesLoreKeyword('A Silver Watch on the desk', 'Silver', { caseSensitive: true }),
    ).toBe(true);
  });

  it('enforces ASCII word boundaries for matchWholeWords while preserving CJK substrings', () => {
    // English word boundary
    expect(matchesLoreKeyword('category catalog scatter', 'cat', { matchWholeWords: true })).toBe(
      false,
    );
    expect(matchesLoreKeyword('my_cat sat down', 'cat', { matchWholeWords: true })).toBe(false);
    expect(matchesLoreKeyword('a cat sat quietly', 'cat', { matchWholeWords: true })).toBe(true);
    expect(matchesLoreKeyword('黑cat跳上了书架', 'cat', { matchWholeWords: true })).toBe(true);

    // Pure CJK substring must still match even with matchWholeWords enabled
    expect(matchesLoreKeyword('林晚握紧了那枚银怀表。', '怀表', { matchWholeWords: true })).toBe(
      true,
    );

    // Mixed ASCII + CJK boundaries
    expect(matchesLoreKeyword('这是一枚A型怀表', 'A型怀表', { matchWholeWords: true })).toBe(true);
    expect(matchesLoreKeyword('这是一枚BA型怀表', 'A型怀表', { matchWholeWords: true })).toBe(
      false,
    );

    // Regex metacharacters in literal keywords
    expect(matchesLoreKeyword('use C++ in notes', 'C++', { matchWholeWords: true })).toBe(true);
    expect(matchesLoreKeyword('AC++ marker', 'C++', { matchWholeWords: true })).toBe(false);
  });

  it('supports regex mode via useRegex and /pattern/flags with safe invalid-regex fallback', () => {
    expect(matchesLoreKeyword('她翻出了银怀表', '银(?:怀表|钥匙)', { useRegex: true })).toBe(true);
    expect(matchesLoreKeyword('她翻出了银币', '银(?:怀表|钥匙)', { useRegex: true })).toBe(false);

    // Case sensitivity in regex mode
    expect(
      matchesLoreKeyword('Room-7B', 'room-\\d+b', { useRegex: true, caseSensitive: false }),
    ).toBe(true);
    expect(
      matchesLoreKeyword('Room-7B', 'room-\\d+b', { useRegex: true, caseSensitive: true }),
    ).toBe(false);

    // Slash-delimited regex works even when useRegex is false
    expect(matchesLoreKeyword('密室编号 SECRET-42', '/secret-\\d+/i', { useRegex: false })).toBe(
      true,
    );
    expect(
      matchesLoreKeyword('密室编号 secret-42', '/Secret-\\d+/', {
        useRegex: false,
        caseSensitive: true,
      }),
    ).toBe(false);
    // Explicit flags override caseSensitive
    expect(
      matchesLoreKeyword('密室编号 secret-42', '/Secret-\\d+/i', {
        useRegex: false,
        caseSensitive: true,
      }),
    ).toBe(true);

    // Invalid regex safely falls back to literal match without throwing
    expect(matchesLoreKeyword('标记 [unclosed 仍在', '[unclosed', { useRegex: true })).toBe(true);
    expect(matchesLoreKeyword('正常文本', '/bad[/i', { useRegex: false })).toBe(false);
  });
});

describe('lore-engine: evaluateSelectiveLogic', () => {
  const base = makeEntry({
    uid: 'sel',
    comment: '密室机关',
    content: '密室机关在午夜启动。',
    keys: ['密室'],
    secondaryKeys: ['银怀表', '雨夜'],
    selective: true,
  });

  it('returns true when selective is false or secondaryKeys is empty', () => {
    expect(evaluateSelectiveLogic({ ...base, selective: false }, '只有密室')).toBe(true);
    expect(evaluateSelectiveLogic({ ...base, secondaryKeys: [] }, '只有密室')).toBe(true);
  });

  it('evaluates and_any correctly', () => {
    const entry: LorebookEntry = { ...base, selectiveLogic: 'and_any' };
    expect(evaluateSelectiveLogic(entry, '密室里没有线索')).toBe(false);
    expect(evaluateSelectiveLogic(entry, '密室里发现了银怀表')).toBe(true);
    expect(evaluateSelectiveLogic(entry, '雨夜的密室里发现了银怀表')).toBe(true);
  });

  it('evaluates and_all correctly', () => {
    const entry: LorebookEntry = { ...base, selectiveLogic: 'and_all' };
    expect(evaluateSelectiveLogic(entry, '密室里没有线索')).toBe(false);
    expect(evaluateSelectiveLogic(entry, '密室里发现了银怀表')).toBe(false);
    expect(evaluateSelectiveLogic(entry, '雨夜的密室里发现了银怀表')).toBe(true);
  });

  it('evaluates not_any correctly', () => {
    const entry: LorebookEntry = { ...base, selectiveLogic: 'not_any' };
    expect(evaluateSelectiveLogic(entry, '密室里十分安静')).toBe(true);
    expect(evaluateSelectiveLogic(entry, '密室里发现了银怀表')).toBe(false);
    expect(evaluateSelectiveLogic(entry, '雨夜的密室里发现了银怀表')).toBe(false);
  });

  it('evaluates not_all correctly', () => {
    const entry: LorebookEntry = { ...base, selectiveLogic: 'not_all' };
    expect(evaluateSelectiveLogic(entry, '密室里十分安静')).toBe(true);
    expect(evaluateSelectiveLogic(entry, '密室里发现了银怀表')).toBe(true);
    expect(evaluateSelectiveLogic(entry, '雨夜的密室里发现了银怀表')).toBe(false);
  });
});

describe('lore-engine: scanDepth, recursion & collectAllLoreEntriesAnnotated', () => {
  it('annotates sources and deduplicates identical content across card and worldbook', () => {
    const card = makeCard([
      makeEntry({ uid: '1', comment: '共有词条', content: '雨夜书馆共三层。', order: 20 }),
      makeEntry({ uid: '2', comment: '停用词条', content: '不会收录。', enabled: false, order: 1 }),
    ]);
    const wb: WorldbookData = {
      id: 'wb_library',
      name: '雨夜书馆设定集',
      importedAt: '2026-01-01T00:00:00.000Z',
      entries: [
        makeEntry({ uid: '10', comment: '重复词条', content: '雨夜书馆共三层。\r\n', order: 5 }),
        makeEntry({ uid: '11', comment: '钟楼设定', content: '钟楼每逢整点停摆。', order: 10 }),
      ],
    };

    const annotated = collectAllLoreEntriesAnnotated(card, [wb]);
    expect(annotated.map((x) => ({ key: x.key, source: x.source }))).toEqual([
      { key: 'wb:wb_library:11', source: '雨夜书馆设定集' },
      { key: 'card:card_linwan:1', source: '角色卡内嵌' },
    ]);
  });

  it('respects defaultScanDepth (0 vs 2) and per-entry scanDepth overrides', () => {
    const turns: StoryTurn[] = [
      makeTurn(1, '提到远古钟楼', '钟楼早已被封存。'),
      makeTurn(2, '捡到铜钥匙', '铜钥匙刻着暗纹。'),
      makeTurn(3, '走进阅览室', '书架间弥漫着纸墨香。'),
    ];

    const entries: AnnotatedLoreEntry[] = [
      {
        key: 'wb:1:clock',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'clock',
          comment: '钟楼',
          content: '钟楼档案。',
          keys: ['钟楼'],
          order: 10,
        }),
      },
      {
        key: 'wb:1:key',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'key',
          comment: '铜钥匙',
          content: '铜钥匙档案。',
          keys: ['铜钥匙'],
          order: 20,
        }),
      },
      {
        key: 'wb:1:key_strict',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'key_strict',
          comment: '仅当轮铜钥匙',
          content: '仅当前输入触发。',
          keys: ['铜钥匙'],
          scanDepth: 0,
          order: 25,
        }),
      },
      {
        key: 'wb:1:watch',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'watch',
          comment: '银怀表',
          content: '银怀表档案。',
          keys: ['银怀表', '怀表'],
          order: 30,
        }),
      },
    ];

    // defaultScanDepth = 0: only current user input ("银怀表") matches
    const depth0 = scanTriggeredLoreAdvanced({
      allEntries: entries,
      lastUserInput: '我取出银怀表看了眼时间。',
      recentTurns: turns,
      alreadyInjectedKeys: new Set(),
      defaultScanDepth: 0,
      maxRecursion: 0,
    });
    expect(depth0.map((m) => m.key)).toEqual(['wb:1:watch']);
    expect(depth0[0].matchedKeys).toEqual(['银怀表', '怀表']);

    // defaultScanDepth = 2: looks back turns #2 & #3 (copper key matches, turn #1 clock tower does not),
    // while key_strict (scanDepth: 0 override) does NOT trigger from turn history
    const depth2 = scanTriggeredLoreAdvanced({
      allEntries: entries,
      lastUserInput: '我取出银怀表看了眼时间。',
      recentTurns: turns,
      alreadyInjectedKeys: new Set(),
      defaultScanDepth: 2,
      maxRecursion: 0,
    });
    expect(depth2.map((m) => m.key)).toEqual(['wb:1:key', 'wb:1:watch']);

    // Per-entry scanDepth override > defaultScanDepth: even when defaultScanDepth = 0,
    // an entry with scanDepth = 3 can still look back to turn #1
    const withDeepOverride: AnnotatedLoreEntry[] = [
      {
        key: 'wb:1:deep_clock',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'deep_clock',
          comment: '深扫钟楼',
          content: '深扫钟楼内容。',
          keys: ['钟楼'],
          scanDepth: 3,
          order: 10,
        }),
      },
    ];
    const deepRes = scanTriggeredLoreAdvanced({
      allEntries: withDeepOverride,
      lastUserInput: '继续往前走。',
      recentTurns: turns,
      alreadyInjectedKeys: new Set(),
      defaultScanDepth: 0,
      maxRecursion: 0,
    });
    expect(deepRes.map((m) => m.key)).toEqual(['wb:1:deep_clock']);
  });

  it('performs bounded multi-pass recursion (A -> B -> C) and respects preventRecursion / excludeRecursion', () => {
    const chainEntries: AnnotatedLoreEntry[] = [
      {
        key: 'wb:1:a',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'a',
          comment: 'A-银怀表',
          content: '银怀表内侧刻着通往密室的暗码。',
          keys: ['银怀表'],
          order: 30,
        }),
      },
      {
        key: 'wb:1:b',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'b',
          comment: 'B-密室',
          content: '密室石台中央摆放着旧手稿。',
          keys: ['密室'],
          order: 20,
        }),
      },
      {
        key: 'wb:1:c',
        source: '雨夜书馆设定集',
        entry: makeEntry({
          uid: 'c',
          comment: 'C-旧手稿',
          content: '旧手稿记载了书馆的建造年份。',
          keys: ['旧手稿'],
          order: 10,
        }),
      },
    ];

    // maxRecursion = 2: triggers A (depth 0) -> B (depth 1) -> C (depth 2), sorted by order ascending (C, B, A)
    const fullChain = scanTriggeredLoreAdvanced({
      allEntries: chainEntries,
      lastUserInput: '查看银怀表',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      maxRecursion: 2,
    });
    expect(fullChain.map((m) => ({ key: m.key, depth: m.recursionDepth }))).toEqual([
      { key: 'wb:1:c', depth: 2 },
      { key: 'wb:1:b', depth: 1 },
      { key: 'wb:1:a', depth: 0 },
    ]);

    // maxRecursion = 1: stops after B, C does not trigger
    const capped1 = scanTriggeredLoreAdvanced({
      allEntries: chainEntries,
      lastUserInput: '查看银怀表',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      maxRecursion: 1,
    });
    expect(capped1.map((m) => ({ key: m.key, depth: m.recursionDepth }))).toEqual([
      { key: 'wb:1:b', depth: 1 },
      { key: 'wb:1:a', depth: 0 },
    ]);

    // preventRecursion on A stops recursion before B
    const preventEntries = chainEntries.map((item) =>
      item.key === 'wb:1:a'
        ? { ...item, entry: { ...item.entry, preventRecursion: true } }
        : item,
    );
    const preventRes = scanTriggeredLoreAdvanced({
      allEntries: preventEntries,
      lastUserInput: '查看银怀表',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      maxRecursion: 2,
    });
    expect(preventRes.map((m) => m.key)).toEqual(['wb:1:a']);

    // excludeRecursion on B prevents B (and thus C) from triggering via recursion
    const excludeEntries = chainEntries.map((item) =>
      item.key === 'wb:1:b'
        ? { ...item, entry: { ...item.entry, excludeRecursion: true } }
        : item,
    );
    const excludeRes = scanTriggeredLoreAdvanced({
      allEntries: excludeEntries,
      lastUserInput: '查看银怀表',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      maxRecursion: 2,
    });
    expect(excludeRes.map((m) => m.key)).toEqual(['wb:1:a']);

    // Ties on entry.order preserve pass order (pass 0 before pass 1 before pass 2)
    const tiedOrderEntries = chainEntries.map((item) => ({
      ...item,
      entry: { ...item.entry, order: 50 },
    }));
    const tiedRes = scanTriggeredLoreAdvanced({
      allEntries: tiedOrderEntries,
      lastUserInput: '查看银怀表',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      maxRecursion: 2,
    });
    expect(tiedRes.map((m) => m.key)).toEqual(['wb:1:a', 'wb:1:b', 'wb:1:c']);
  });
});

describe('st-importer: parseLoreEntries & buffer/JSON parsers', () => {
  it('maps ST numeric selectiveLogic 0/1/2/3, string values, and advanced recursion/scan flags', () => {
    const entries = parseLoreEntries({
      '0': {
        uid: 0,
        comment: '逻辑0-and_any',
        content: '内容0',
        key: ['密室'],
        keysecondary: ['银怀表'],
        selective: true,
        selectiveLogic: 0,
        case_sensitive: true,
        match_whole_words: false,
        scan_depth: 0,
        prevent_recursion: true,
      },
      '1': {
        uid: 1,
        comment: '逻辑1-not_all',
        content: '内容1',
        keys: ['书馆'],
        secondary_keys: ['晴天'],
        selective: true,
        extensions: {
          selectiveLogic: 1,
          case_sensitive: false,
          match_whole_words: true,
          scan_depth: 5,
          exclude_recursion: true,
        },
      },
      '2': {
        uid: 2,
        comment: '逻辑2-not_any',
        content: '内容2',
        keys: ['怀表'],
        selective: true,
        selectiveLogic: 2,
        case_sensitive: null,
        match_whole_words: null,
        scan_depth: null,
      },
      '3': {
        uid: 3,
        comment: '逻辑3-and_all',
        content: '内容3',
        keys: ['钥匙'],
        selective: true,
        selective_logic: 3,
        preventRecursion: true,
        excludeRecursion: true,
      },
      '4': {
        uid: 4,
        comment: '字符串逻辑',
        content: '内容4',
        keys: ['手稿'],
        selective: true,
        selectiveLogic: 'not_any',
      },
    });

    expect(entries).toHaveLength(5);

    expect(entries[0]).toMatchObject({
      selectiveLogic: 'and_any',
      caseSensitive: true,
      matchWholeWords: false,
      scanDepth: 0,
      preventRecursion: true,
    });
    expect(entries[0].excludeRecursion).toBeUndefined();

    expect(entries[1]).toMatchObject({
      selectiveLogic: 'not_all',
      caseSensitive: false,
      matchWholeWords: true,
      scanDepth: 5,
      excludeRecursion: true,
    });
    expect(entries[1].preventRecursion).toBeUndefined();

    // Null ST defaults must remain undefined (not coerced to false/0)
    expect(entries[2].selectiveLogic).toBe('not_any');
    expect(entries[2].caseSensitive).toBeUndefined();
    expect(entries[2].matchWholeWords).toBeUndefined();
    expect(entries[2].scanDepth).toBeUndefined();

    expect(entries[3]).toMatchObject({
      selectiveLogic: 'and_all',
      preventRecursion: true,
      excludeRecursion: true,
    });

    expect(entries[4].selectiveLogic).toBe('not_any');
  });

  it('supports parseCharacterCardBuffer (JSON & PNG), parseWorldbookJson, and parseStPresetJson', () => {
    const cardPayload = {
      data: {
        name: '林晚',
        description: '雨夜书馆的守夜人。',
        first_mes: '门外雨势渐大。',
        character_book: {
          entries: [
            {
              uid: 'e1',
              comment: '银怀表',
              content: '怀表可以短暂回溯三分钟。',
              keys: ['银怀表'],
              selectiveLogic: 3,
              prevent_recursion: true,
            },
          ],
        },
      },
    };

    const jsonCard = parseCharacterCardBuffer(
      Buffer.from(JSON.stringify(cardPayload), 'utf8'),
      'linwan.json',
    );
    expect(jsonCard.name).toBe('林晚');
    expect(jsonCard.embeddedLorebook?.[0].selectiveLogic).toBe('and_all');
    expect(jsonCard.embeddedLorebook?.[0].preventRecursion).toBe(true);

    const pngBuf = buildSyntheticPngWithChunk('ccv3', cardPayload);
    const pngCard = parseCharacterCardBuffer(pngBuf, 'linwan.png');
    expect(pngCard.name).toBe('林晚');
    expect(pngCard.firstMessage).toBe('门外雨势渐大。');

    const wb = parseWorldbookJson(
      {
        entries: {
          '0': { uid: 0, comment: '密室', content: '密室藏于书架之后。', keys: ['密室'] },
        },
      },
      '雨夜书馆扩展',
    );
    expect(wb.name).toBe('雨夜书馆扩展');
    expect(wb.entries).toHaveLength(1);

    const preset = parseStPresetJson(
      {
        prompts: [
          {
            identifier: 'p1',
            name: '叙事文风',
            role: 'system',
            content: '保持克制细腻的雨夜氛围描写。',
          },
        ],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'p1', enabled: true }] }],
      },
      '雨夜预设',
    );
    expect(preset.name).toBe('雨夜预设');
    expect(preset.modules).toHaveLength(1);
  });
});

describe('prompt-engine: tasteAnchors, constantRecords & buildPreInvocationTail', () => {
  it('injects tasteAnchors after userPersona and before constant worldbook, and skips when injectTasteAnchors === false', () => {
    const card = makeCard([
      makeEntry({
        uid: 'const_1',
        comment: '书馆常驻规则',
        content: '午夜后阅览室不可大声喧哗。',
        constant: true,
        position: 'before_char',
        order: 10,
      }),
    ]);

    const enabledRes = buildSessionStartSections({
      campaign: makeCampaign({ injectTasteAnchors: true }),
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      tasteAnchors: '偏好悬疑慢热氛围，{{char}} 对 {{user}} 保持克制试探。',
    });

    const userPersonaIdx = enabledRes.sections.findIndex((s) => s.includes('## 用户人设'));
    const tasteIdx = enabledRes.sections.findIndex((s) =>
      s.includes('## 玩家口味与文风锚点（Taste Anchors）'),
    );
    const constBeforeIdx = enabledRes.sections.findIndex((s) =>
      s.includes('## 常驻世界观设定（前置）'),
    );

    expect(userPersonaIdx).toBeGreaterThanOrEqual(0);
    expect(tasteIdx).toBe(userPersonaIdx + 1);
    expect(constBeforeIdx).toBe(tasteIdx + 1);
    expect(enabledRes.sections[tasteIdx]).toContain('林晚 对 陈墨 保持克制试探');
    expect(enabledRes.constantKeys).toEqual(['card:card_linwan:const_1']);
    expect(enabledRes.constantRecords).toEqual([
      {
        key: 'card:card_linwan:const_1',
        comment: '书馆常驻规则',
        source: '角色卡内嵌',
        constant: true,
        matchedKeys: [],
        turnNum: 0,
        recursionDepth: 0,
      },
    ]);

    // Default (injectTasteAnchors omitted) also injects tasteAnchors via buildSessionStartBundle
    const bundle = buildSessionStartBundle({
      campaign: makeCampaign(),
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      tasteAnchors: '注重环境细节与声音质感。',
    });
    expect(bundle.chunks.join('\n')).toContain('## 玩家口味与文风锚点（Taste Anchors）');
    expect(bundle.constantRecords).toEqual(enabledRes.constantRecords);

    // Explicitly disabled via injectTasteAnchors: false
    const disabledRes = buildSessionStartSections({
      campaign: makeCampaign({ injectTasteAnchors: false }),
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      tasteAnchors: '这段锚点不应被注入。',
    });
    expect(
      disabledRes.sections.some((s) => s.includes('## 玩家口味与文风锚点（Taste Anchors）')),
    ).toBe(false);
    expect(disabledRes.sections.join('\n')).not.toContain('这段锚点不应被注入');
  });

  it('builds pre-invocation tail with recursive lore scanning and detailed TriggeredLoreRecord metadata', () => {
    const card = makeCard([
      makeEntry({
        uid: 'watch',
        comment: '银怀表',
        content: '银怀表背面铭文指向密室。',
        keys: ['银怀表'],
        order: 10,
      }),
    ]);
    const wb: WorldbookData = {
      id: 'wb_secret',
      name: '密室秘录',
      importedAt: '2026-01-01T00:00:00.000Z',
      entries: [
        makeEntry({
          uid: 'vault',
          comment: '密室入口',
          content: '拉动第三排旧书即可开启密室暗门。',
          keys: ['密室'],
          order: 20,
        }),
      ],
    };

    const tail = buildPreInvocationTail({
      campaign: makeCampaign({ loreScanDepth: 2, loreMaxRecursion: 2 }),
      card,
      preset: null,
      worldbooks: [wb],
      lastUserInput: '林晚递给我那块银怀表。',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      estimatedArcTokens: 5000,
      turnNum: 4,
    });

    expect(tail.text).toContain('银怀表背面铭文指向密室');
    expect(tail.text).toContain('拉动第三排旧书即可开启密室暗门');
    expect(tail.newlyTriggeredKeys).toEqual(['card:card_linwan:watch', 'wb:wb_secret:vault']);
    expect(tail.newlyTriggeredRecords).toEqual([
      {
        key: 'card:card_linwan:watch',
        comment: '银怀表',
        source: '角色卡内嵌',
        constant: false,
        matchedKeys: ['银怀表'],
        turnNum: 4,
        recursionDepth: 0,
      },
      {
        key: 'wb:wb_secret:vault',
        comment: '密室入口',
        source: '密室秘录',
        constant: false,
        matchedKeys: ['密室'],
        turnNum: 4,
        recursionDepth: 1,
      },
    ]);
  });

  it('injects static postHistoryInstructions and tail preset modules once in SessionStart (not duplicated every PreInvocation turn)', () => {
    const card: CharacterCardData = {
      ...makeCard([]),
      firstMessage: '开场白：雾气笼罩着钟楼。',
      postHistoryInstructions: '【每轮创作纪律】保持日系轻小说清透语感，严禁流水账。',
    };
    const preset: PresetProfile = {
      id: 'preset_tail_test',
      name: 'Tail Test Preset',
      importedAt: new Date().toISOString(),
      personaRolePrompt: '你是叙事导演。',
      outputContractTheater: '流式输出正文。',
      outputContractChat: 'OOC 自然讨论。',
      modules: [
        {
          id: 'mod_sys',
          name: '常驻文风',
          category: '文风',
          content: '短句清透。',
          enabled: true,
          placement: 'system',
        },
        {
          id: 'mod_tail',
          name: '后置节奏提醒',
          category: '节奏',
          content: '每段结尾干脆定格在具体动作上。',
          enabled: true,
          placement: 'tail',
        },
      ],
    };

    const startRes = buildSessionStartSections({
      campaign: makeCampaign(),
      card,
      preset,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
    });
    const joinedStart = startRes.sections.join('\n\n');
    expect(joinedStart).toContain('## 后置创作纪律与尾注（Post-History Instructions）');
    expect(joinedStart).toContain('【每轮创作纪律】保持日系轻小说清透语感');
    expect(joinedStart).toContain('每段结尾干脆定格在具体动作上');
    // Placed AFTER #0 opening greeting so it sits at true Depth-0 position
    expect(joinedStart.indexOf('【每轮创作纪律】')).toBeGreaterThan(
      joinedStart.indexOf('开场白：雾气笼罩着钟楼'),
    );

    const tail = buildPreInvocationTail({
      campaign: makeCampaign(),
      card,
      preset,
      worldbooks: [],
      lastUserInput: '推门进去看看。',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      estimatedArcTokens: 5000,
      turnNum: 2,
    });
    expect(tail.text).toContain('[本轮锚点 · 正文流式模式（必守）]');
    expect(tail.text).not.toContain('【每轮创作纪律】');
    expect(tail.text).not.toContain('每段结尾干脆定格在具体动作上');
  });

  it('supports CJK BM25 multi-term search, TOC pagination, batch entryKeys, charOffset continuation, and zero-hit suggestions in searchLoreEntriesHybrid', () => {
    const longBody =
      '开头宏观历史导言。'.repeat(180) +
      '核心机密：深渊灯塔真正的点火口令是白银潮汐。' +
      '结尾工程维护附录。'.repeat(180);
    const wb: WorldbookData = {
      id: 'wb_hybrid',
      name: '深海设定集',
      importedAt: new Date().toISOString(),
      entries: [
        makeEntry({
          uid: 'lighthouse',
          comment: '深渊灯塔与海沟防线',
          keys: ['深渊灯塔', '海沟'],
          content: longBody,
          order: 10,
        }),
        makeEntry({
          uid: 'mhd',
          comment: '心理卫生部（MHD）：心理疗愈与读心伦理',
          keys: ['心理卫生部', 'MHD'],
          content: 'MHD 创立于 2053 年，依据《心灵魔法规制法案》监管心灵法师公会。',
          order: 20,
        }),
        makeEntry({
          uid: 'tcf',
          comment: '可信计算框架（TCF）',
          keys: ['TCF', '可信计算框架'],
          content: '沃洛科夫创立的可证明数学安全底座，严禁未经同意篡改记忆。',
          order: 30,
        }),
      ],
    };

    const all = collectAllLoreEntriesAnnotated(null, [wb]);

    // 1. Multi-term space-separated query hits BM25 cleanly (even with extra non-matching words)
    const multiHit = searchLoreEntriesHybrid(all, {
      query: 'MHD 心理卫生部 读心 精神 灵魂法师',
    });
    expect(multiHit.totalMatched).toBeGreaterThanOrEqual(1);
    expect(multiHit.formattedText).toContain('心灵魔法规制法案');

    // 2. Query-centered window + intra-entry charOffset continuation on oversized entry
    const deepHit = searchLoreEntriesHybrid(all, {
      query: '白银潮汐',
      maxChars: 900,
    });
    expect(deepHit.formattedText).toContain('点火口令是白银潮汐');

    const page1 = searchLoreEntriesHybrid(all, {
      mode: 'entry',
      entryKey: 'wb:wb_hybrid:lighthouse',
      maxChars: 1200,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCharOffset).toBeGreaterThan(0);

    const page2 = searchLoreEntriesHybrid(all, {
      mode: 'entry',
      entryKey: 'wb:wb_hybrid:lighthouse',
      charOffset: page1.nextCharOffset,
      maxChars: 2400,
    });
    expect(page1.formattedText + page2.formattedText).toContain('点火口令是白银潮汐');

    // 3. Batch entryKeys read returns multiple entries in one call
    const batch = searchLoreEntriesHybrid(all, {
      entryKeys: ['wb:wb_hybrid:mhd', 'wb:wb_hybrid:tcf'],
    });
    expect(batch.totalMatched).toBe(2);
    expect(batch.formattedText).toContain('心灵魔法规制法案');
    expect(batch.formattedText).toContain('可证明数学安全底座');

    // 4. TOC mode (including maxChars-truncated range header & out-of-range offset) & zero-hit fallback suggestions
    const toc = searchLoreEntriesHybrid(all, { mode: 'toc', limit: 2 });
    expect(toc.totalMatched).toBe(3);
    expect(toc.hasMore).toBe(true);
    expect(toc.formattedText).toContain('当前第 1–2 条');

    const tocTight = searchLoreEntriesHybrid(all, { mode: 'toc', limit: 10, maxChars: 240 });
    expect(tocTight.totalMatched).toBe(3);
    expect(tocTight.hasMore).toBe(true);
    expect(tocTight.nextOffset).toBe(1);
    expect(tocTight.formattedText).toContain('当前第 1–1 条');

    const tocOob = searchLoreEntriesHybrid(all, { mode: 'toc', offset: 10 });
    expect(tocOob.totalMatched).toBe(3);
    expect(tocOob.hasMore).toBe(false);
    expect(tocOob.formattedText).toContain('offset=10 已超出范围');

    const miss = searchLoreEntriesHybrid(all, { query: '完全不存在的词XYZ' });
    expect(miss.totalMatched).toBe(0);
    expect(miss.formattedText).toContain('mode: "toc"');
  });
});
