import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  createPlaceholderPngBuffer,
  embedCardJsonIntoPng,
  exportCampaignBundle,
  exportCampaignToMarkdown,
  exportCampaignToNovel,
  exportCampaignToStChatJsonl,
  exportPresetToNativeJson,
  exportPresetToStJson,
  exportWorldbookToStJson,
  importCampaignBundle,
  importParsedStChatIntoStore,
  parseStChatJsonl,
  parseUploadedBase64Asset,
  saveImportedPreset,
  toStV2CardPayload,
} from '../src/shared/export-import.js';
import { attachCgToFloor, readCgMediaFile } from '../src/shared/cg-engine.js';
import { validateDataDirectory } from '../src/shared/data-guard.js';
import { extractCardJsonFromPng, stripPngMetadataChunks } from '../src/shared/st-importer.js';
import { runPostCommitProcessor, runPreTurnProcessor } from '../src/shared/processor.js';
import { createAppEngineRuntime } from '../src/core/state-builder.js';
import { handleUiDispatch } from '../src/core/ui-dispatcher.js';
import { TavernStore } from '../src/shared/storage.js';
import type {
  CampaignMeta,
  CharacterCardData,
  PresetProfile,
  StoryTurn,
} from '../src/shared/types.js';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Independent CRC-32 check for test assertions
function computeCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readPngChunks(buf: Buffer): Array<{ type: string; data: Buffer; crc: number; computedCrc: number }> {
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  const chunks: Array<{ type: string; data: Buffer; crc: number; computedCrc: number }> = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const typeBuf = buf.subarray(offset + 4, offset + 8);
    const type = typeBuf.toString('latin1');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const crc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = computeCrc32(Buffer.concat([typeBuf, data]));
    chunks.push({ type, data, crc, computedCrc });
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  return chunks;
}

function makeSyntheticCard(overrides: Partial<CharacterCardData> = {}): CharacterCardData {
  return {
    id: 'clockwork_archivist',
    name: '雾钟馆主',
    description: '掌管旧港口天文钟塔与手稿库房的守秘人。',
    personality: '冷静、克制、习惯用反问试探来客。',
    scenario: '深秋雨夜，灯塔下的旧时钟馆仍亮着一盏煤气灯。',
    firstMessage: '{{char}}合上手中的怀表，看向刚推门而入的{{user}}：“雨夜访客，请先报上来意。”',
    alternateGreetings: [
      '备选开场：{{user}}在钟楼顶层撞见正在校准星盘的{{char}}。',
      '备选开场二：一封盖着青铜火漆的信函被递到{{user}}手中。',
    ],
    messageExample: '<START>\n{{user}}: 你认识这枚钥匙吗？\n{{char}}: 它不属于今天。',
    systemPrompt: '保持克制的悬疑叙事节奏。',
    postHistoryInstructions: '注意维持人物信息差边界。',
    creatorNotes: '合成测试角色卡。',
    tags: ['悬疑', '蒸汽朋克'],
    embeddedLorebook: [
      {
        uid: '101',
        comment: '青铜星盘规则',
        content: '星盘只在满潮时显示隐藏航路，强行拨动会锁死齿轮。',
        keys: ['星盘', '青铜星盘'],
        secondaryKeys: ['满潮', '齿轮'],
        constant: false,
        enabled: true,
        selective: true,
        selectiveLogic: 'and_all',
        caseSensitive: false,
        matchWholeWords: false,
        scanDepth: 5,
        preventRecursion: true,
        excludeRecursion: false,
        order: 20,
        position: 'after_char',
        depth: 3,
        useRegex: false,
      },
      {
        uid: 'lore_constant',
        comment: '港口戒严令',
        content: '午夜过后旧港区码头实行灯火管制。',
        keys: [],
        secondaryKeys: [],
        constant: true,
        enabled: true,
        selective: false,
        order: 10,
        position: 'in_chat',
        depth: 4,
        useRegex: false,
      },
    ],
    importedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSyntheticCampaign(overrides: Partial<CampaignMeta> = {}): CampaignMeta {
  return {
    id: 'camp_lantern_01',
    name: '雾钟塔夜谈',
    cardId: 'clockwork_archivist',
    presetId: 'preset_default',
    activeWorldbookIds: [],
    greetingIndex: 0,
    userName: '旅人',
    userPersona: '携带残缺海图的测绘员',
    mode: 'theater',
    arcNumber: 2,
    keepTailTurns: 15,
    warnTokenK: 110,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T12:00:00.000Z',
    compactionCount: 1,
    ...overrides,
  };
}

describe('AgyTavern Export & Import', () => {
  it('creates a valid standalone placeholder PNG with valid IHDR, zlib IDAT, and CRC32', () => {
    const png = createPlaceholderPngBuffer();
    const chunks = readPngChunks(png);

    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    for (const chunk of chunks) {
      expect(chunk.crc).toBe(chunk.computedCrc);
    }

    // Standard PNG CRC32 for empty IEND chunk is 0xAE426082
    const iend = chunks.find((c) => c.type === 'IEND')!;
    expect(iend.crc).toBe(0xae426082);

    // IDAT decompresses cleanly to 4 scanlines * (1 filter byte + 4 pixels * 4 RGBA bytes) = 68 bytes
    const idat = chunks.find((c) => c.type === 'IDAT')!;
    const rawPixels = zlib.inflateSync(idat.data);
    expect(rawPixels.length).toBe(68);
  });

  it('builds a standard ST V2 payload with embedded lorebook entries', () => {
    const card = makeSyntheticCard();
    const payload = toStV2CardPayload(card);

    expect(payload.spec).toBe('chara_card_v2');
    expect(payload.spec_version).toBe('2.0');

    const data = payload.data as Record<string, unknown>;
    expect(data.name).toBe(card.name);
    expect(data.description).toBe(card.description);
    expect(data.first_mes).toBe(card.firstMessage);
    expect(data.alternate_greetings).toEqual(card.alternateGreetings);
    expect(data.tags).toEqual(card.tags);

    const book = data.character_book as { entries: Array<Record<string, unknown>> };
    expect(book.entries).toHaveLength(2);
    expect(book.entries[0].keys).toEqual(['星盘', '青铜星盘']);
    expect(book.entries[0].secondary_keys).toEqual(['满潮', '齿轮']);
    expect(book.entries[0].selectiveLogic).toBe(3); // and_all
    expect((book.entries[0].extensions as Record<string, unknown>).position).toBe(1); // after_char
    expect((book.entries[1].extensions as Record<string, unknown>).position).toBe(4); // in_chat
  });

  it('round-trips embedCardJsonIntoPng(null, card) through extractCardJsonFromPng', () => {
    const card = makeSyntheticCard();
    const png = embedCardJsonIntoPng(null, card);
    const chunks = readPngChunks(png);

    // All chunks must have valid CRC32 and end with IEND
    for (const chunk of chunks) {
      expect(chunk.crc).toBe(chunk.computedCrc);
    }
    expect(chunks[chunks.length - 1].type).toBe('IEND');

    // Both `chara` and `ccv3` tEXt chunks should exist right before IEND
    const textChunks = chunks.filter((c) => c.type === 'tEXt');
    const textKeywords = textChunks.map((c) => c.data.subarray(0, c.data.indexOf(0)).toString('latin1'));
    expect(textKeywords).toEqual(['chara', 'ccv3']);

    // Verify `chara` chunk decodes as valid V2 and `ccv3` decodes as valid V3
    const charaChunk = textChunks[0];
    const charaB64 = charaChunk.data.subarray(charaChunk.data.indexOf(0) + 1).toString('latin1');
    const charaJson = JSON.parse(Buffer.from(charaB64, 'base64').toString('utf8')) as Record<string, unknown>;
    expect(charaJson.spec).toBe('chara_card_v2');
    expect((charaJson.data as Record<string, unknown>).name).toBe(card.name);

    const ccv3Chunk = textChunks[1];
    const ccv3B64 = ccv3Chunk.data.subarray(ccv3Chunk.data.indexOf(0) + 1).toString('latin1');
    const ccv3Json = JSON.parse(Buffer.from(ccv3B64, 'base64').toString('utf8')) as Record<string, unknown>;
    expect(ccv3Json.spec).toBe('chara_card_v3');

    // Invalid basePng falls back cleanly to placeholder PNG
    const fallbackPng = embedCardJsonIntoPng(Buffer.from('not-a-valid-png'), card);
    const extractedFallback = extractCardJsonFromPng(fallbackPng);
    expect((extractedFallback.data as Record<string, unknown>).name).toBe(card.name);

    // Extract via st-importer's extractCardJsonFromPng
    const extracted = extractCardJsonFromPng(png);
    const data = extracted.data as Record<string, unknown>;
    expect(data.name).toBe(card.name);
    expect(data.description).toBe(card.description);
    expect(data.alternate_greetings).toEqual(card.alternateGreetings);

    const charBook = data.character_book as { entries: Array<Record<string, unknown>> };
    expect(charBook.entries).toHaveLength(2);
    expect(charBook.entries[0].comment).toBe('青铜星盘规则');
    expect(charBook.entries[1].content).toBe('午夜过后旧港区码头实行灯火管制。');
  });

  it('strips previous chara/ccv3 chunks when re-embedding into an existing PNG while keeping other chunks', () => {
    const originalCard = makeSyntheticCard({ name: '旧版馆主', description: '旧版设定。' });
    const firstPng = embedCardJsonIntoPng(null, originalCard);

    // Inject an unrelated `tEXt` chunk (`Software`) before IEND to ensure non-card metadata survives
    const firstChunks = readPngChunks(firstPng);
    const softwarePayload = Buffer.concat([
      Buffer.from('Software', 'latin1'),
      Buffer.from([0]),
      Buffer.from('SyntheticStudio', 'latin1'),
    ]);
    const softwareLen = Buffer.alloc(4);
    softwareLen.writeUInt32BE(softwarePayload.length, 0);
    const softwareType = Buffer.from('tEXt', 'latin1');
    const softwareCrc = Buffer.alloc(4);
    softwareCrc.writeUInt32BE(computeCrc32(Buffer.concat([softwareType, softwarePayload])), 0);
    const softwareChunk = Buffer.concat([softwareLen, softwareType, softwarePayload, softwareCrc]);

    const rebuiltRawChunks: Buffer[] = [PNG_SIG];
    for (const c of firstChunks) {
      if (c.type === 'IEND') {
        rebuiltRawChunks.push(softwareChunk);
      }
      const len = Buffer.alloc(4);
      len.writeUInt32BE(c.data.length, 0);
      const t = Buffer.from(c.type, 'latin1');
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(c.crc, 0);
      rebuiltRawChunks.push(Buffer.concat([len, t, c.data, crc]));
    }
    const existingPngWithExtra = Buffer.concat(rebuiltRawChunks);

    const updatedCard = makeSyntheticCard({
      name: '新版雾钟馆主',
      description: '已更新的钟楼设定。',
      alternateGreetings: ['全新备选开场白'],
    });
    const updatedPng = embedCardJsonIntoPng(existingPngWithExtra, updatedCard);
    const updatedChunks = readPngChunks(updatedPng);

    for (const chunk of updatedChunks) {
      expect(chunk.crc).toBe(chunk.computedCrc);
    }

    const textKeywords = updatedChunks
      .filter((c) => c.type === 'tEXt')
      .map((c) => c.data.subarray(0, c.data.indexOf(0)).toString('latin1'));
    expect(textKeywords).toEqual(['Software', 'chara', 'ccv3']);

    const extracted = extractCardJsonFromPng(updatedPng);
    const data = extracted.data as Record<string, unknown>;
    expect(data.name).toBe('新版雾钟馆主');
    expect(data.description).toBe('已更新的钟楼设定。');
    expect(data.alternate_greetings).toEqual(['全新备选开场白']);
  });

  it('parses uploaded PNG card, JSON card, JSON worldbook, ST preset, and native AgyTavern preset', () => {
    // 1. PNG card with data URL prefix
    const card = makeSyntheticCard();
    const cardPng = embedCardJsonIntoPng(null, card);
    const parsedPng = parseUploadedBase64Asset({
      filename: 'clockwork_archivist.png',
      base64Content: `data:image/png;base64,${cardPng.toString('base64')}`,
    });
    expect(parsedPng.kind).toBe('card');
    if (parsedPng.kind === 'card') {
      expect(parsedPng.card.name).toBe(card.name);
      expect(parsedPng.card.alternateGreetings).toEqual(card.alternateGreetings);
      expect(parsedPng.card.embeddedLorebook).toHaveLength(2);
      expect(parsedPng.card.embeddedLorebook?.[0].selectiveLogic).toBe('and_all');
      expect(parsedPng.card.embeddedLorebook?.[0].scanDepth).toBe(5);
      expect(parsedPng.pngBuffer?.equals(cardPng)).toBe(true);
    }

    // 2. JSON V2 card
    const v2Json = JSON.stringify(toStV2CardPayload(card));
    const parsedJsonCard = parseUploadedBase64Asset({
      filename: 'card-v2.json',
      base64Content: Buffer.from(v2Json, 'utf8').toString('base64'),
    });
    expect(parsedJsonCard.kind).toBe('card');
    if (parsedJsonCard.kind === 'card') {
      expect(parsedJsonCard.card.name).toBe(card.name);
      expect(parsedJsonCard.card.description).toBe(card.description);
      expect(parsedJsonCard.pngBuffer).toBeUndefined();
    }

    // 3. JSON worldbook with data URI prefix
    const wbRaw = {
      name: '旧港区志异',
      entries: {
        '0': {
          uid: 0,
          comment: '潮汐钟声',
          key: ['钟声', '潮汐'],
          keysecondary: ['午夜'],
          selective: true,
          selectiveLogic: 2,
          content: '每逢大潮之夜，钟塔会多敲一声低鸣。',
          constant: false,
          disable: false,
          order: 50,
          position: 4,
          depth: 3,
        },
      },
    };
    const parsedWb = parseUploadedBase64Asset({
      filename: 'harbor-lore.json',
      base64Content: `data:application/json;charset=utf-8;base64,${Buffer.from(
        JSON.stringify(wbRaw),
        'utf8',
      ).toString('base64')}`,
    });
    expect(parsedWb.kind).toBe('worldbook');
    if (parsedWb.kind === 'worldbook') {
      expect(parsedWb.worldbook.name).toBe('旧港区志异');
      expect(parsedWb.worldbook.entries).toHaveLength(1);
      expect(parsedWb.worldbook.entries[0].keys).toEqual(['钟声', '潮汐']);
      expect(parsedWb.worldbook.entries[0].selectiveLogic).toBe('not_any');
      expect(parsedWb.worldbook.entries[0].position).toBe('in_chat');
    }

    // 4. Native AgyTavern preset JSON
    const nativePreset: PresetProfile = {
      id: 'noir_director',
      name: '冷峻悬疑导演预设',
      importedAt: '2026-01-01T00:00:00.000Z',
      personaRolePrompt: '保持冷静克制的侦探小说笔触。',
      modules: [
        {
          id: 'tone_noir',
          name: '冷硬白描文风',
          category: '文风与篇幅',
          content: '以动作与景物代情，减少情绪形容词。',
          enabled: true,
          placement: 'system',
          radioGroup: 'style_mode',
        },
      ],
      outputContractTheater: '将主正文写入 game 字段。',
      outputContractChat: '自由 OOC 讨论。',
      commentLabel: '📝 场记',
    };
    const parsedNativePreset = parseUploadedBase64Asset({
      filename: 'noir_director.json',
      base64Content: Buffer.from(JSON.stringify(nativePreset), 'utf8').toString('base64'),
    });
    expect(parsedNativePreset.kind).toBe('preset');
    if (parsedNativePreset.kind === 'preset') {
      expect(parsedNativePreset.preset.id).toBe('noir_director');
      expect(parsedNativePreset.preset.name).toBe('冷峻悬疑导演预设');
      expect(parsedNativePreset.preset.commentLabel).toBe('📝 场记');
      expect(parsedNativePreset.preset.modules).toHaveLength(1);
      expect(parsedNativePreset.preset.modules[0].radioGroup).toBe('style_mode');
    }

    // 5. SillyTavern OpenAI preset JSON
    const stPresetRaw = {
      prompts: [
        {
          identifier: 'style_core',
          name: '叙事质感',
          content: '{{// ignored}}<<<|catgodml|radio:叙事档位:写实>>>保持克制留白与具体感官细节。',
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [{ identifier: 'style_core', enabled: true }],
        },
      ],
    };
    const parsedStPreset = parseUploadedBase64Asset({
      filename: 'imported-st-preset.json',
      base64Content: Buffer.from(JSON.stringify(stPresetRaw), 'utf8').toString('base64'),
    });
    expect(parsedStPreset.kind).toBe('preset');
    if (parsedStPreset.kind === 'preset') {
      expect(parsedStPreset.preset.name).toBe('imported-st-preset');
      expect(parsedStPreset.preset.modules).toHaveLength(1);
      expect(parsedStPreset.preset.modules[0].content).toBe('保持克制留白与具体感官细节。');
      expect(parsedStPreset.preset.modules[0].radioGroup).toBe('叙事档位');
    }
  });

  it('rejects oversized uploads above 16MB cleanly', () => {
    const fakeHugeB64 = 'A'.repeat(23 * 1024 * 1024);
    expect(() =>
      parseUploadedBase64Asset({
        filename: 'too-big.json',
        base64Content: fakeHugeB64,
      }),
    ).toThrow(/16MB/i);
  });

  it('exports campaign story to Markdown respecting includeOoc, includeComments, and includeArchive flags', () => {
    const card = makeSyntheticCard();
    const campaign = makeSyntheticCampaign({ greetingIndex: 1 });
    const turns: StoryTurn[] = [
      {
        id: 't1',
        floor: 1,
        arc: 1,
        timestamp: '2026-01-01T01:00:00.000Z',
        mode: 'theater',
        userMessage: '我把青铜钥匙推到桌沿，安静观察她的表情。',
        game: '煤气灯微微摇晃，雾钟馆主的指尖在怀表盖上停顿了一瞬，没有立刻触碰那枚钥匙。',
        options: ['追问钥匙来历'],
        comment: '本轮刻意保留悬念，不直接摊牌。',
        commentLabel: '🎬 导演批注',
        tags: { 地点: '钟楼书房', 氛围: '试探' },
        panels: [
          {
            title: '场记小卡片',
            content: '钥匙尚未转交，双方维持安全距离。',
            collapsible: true,
            defaultCollapsed: true,
          },
        ],
        starred: true,
        starNote: '眼神停顿很克制',
      },
      {
        id: 't2',
        floor: 2,
        arc: 1,
        timestamp: '2026-01-01T01:10:00.000Z',
        mode: 'chat',
        userMessage: '（OOC：下一段先不要直接揭示钟塔地下室，留到后面。）',
        game: '收到，地下室线索延后至第二段再释放。',
        options: [],
        comment: '',
      },
      {
        id: 't3',
        floor: 3,
        arc: 2,
        timestamp: '2026-01-02T01:00:00.000Z',
        mode: 'theater',
        userMessage: '推开露台木门，听潮汐声。',
        game: '咸湿的海风涌进走廊，远处的防波堤亮起了一串孤零零的信号灯。',
        options: [],
        comment: '切入第二段港口危机线。',
      },
    ];
    const archiveText = '【分段剧情年表】\n- [#1-#1] 旅人出示青铜钥匙，雾钟馆主保持戒备。';

    // Case A: exclude OOC, exclude comments, exclude archive
    const cleanExport = exportCampaignToMarkdown({
      campaign,
      card,
      turns,
      archive: archiveText,
      includeOoc: false,
      includeComments: false,
      includeArchive: false,
    });
    expect(cleanExport.filename).toBe('雾钟塔夜谈.md');
    expect(cleanExport.markdown).toContain('# 雾钟塔夜谈');
    expect(cleanExport.markdown).toContain('## #0 开场白');
    // greetingIndex === 1 resolves alternateGreetings[0] with {{user}}/{{char}} replaced
    expect(cleanExport.markdown).toContain('备选开场：旅人在钟楼顶层撞见正在校准星盘的雾钟馆主。');
    expect(cleanExport.markdown).not.toContain('{{user}}');
    expect(cleanExport.markdown).not.toContain('{{char}}');
    expect(cleanExport.markdown).toContain('## 第 1 段');
    expect(cleanExport.markdown).toContain('## 第 2 段');
    expect(cleanExport.markdown).toContain('### #1 ⭐（眼神停顿很克制）');
    expect(cleanExport.markdown).toContain('> **旅人**：我把青铜钥匙推到桌沿，安静观察她的表情。');
    expect(cleanExport.markdown).toContain('<details>\n<summary>场记小卡片</summary>');
    expect(cleanExport.markdown).not.toContain('地下室线索延后');
    expect(cleanExport.markdown).not.toContain('本轮刻意保留悬念');
    expect(cleanExport.markdown).not.toContain('附录：活态导演档案');

    // Case B: include OOC, include comments, include archive
    const fullExport = exportCampaignToMarkdown({
      campaign,
      card,
      turns,
      archive: archiveText,
      includeOoc: true,
      includeComments: true,
      includeArchive: true,
    });
    expect(fullExport.markdown).toContain('### #2 [OOC]');
    expect(fullExport.markdown).toContain('地下室线索延后至第二段再释放。');
    expect(fullExport.markdown).toContain('> **🎬 导演批注**：本轮刻意保留悬念，不直接摊牌。');
    expect(fullExport.markdown).toContain('> **💬 导演备注**：切入第二段港口危机线。');
    expect(fullExport.markdown).toContain('## 附录：活态导演档案');
    expect(fullExport.markdown).toContain('[#1-#1] 旅人出示青铜钥匙');

    // Case C: null card & empty turns produces clean Markdown without throwing
    const emptyExport = exportCampaignToMarkdown({
      campaign: makeSyntheticCampaign({ name: '空剧目' }),
      card: null,
      turns: [],
    });
    expect(emptyExport.filename).toBe('空剧目.md');
    expect(emptyExport.markdown).toContain('# 空剧目');
    expect(emptyExport.markdown).not.toContain('## #0 开场白');
  });

  it('decodes zTXt and iTXt PNG character cards and strips metadata chunks cleanly for avatars', () => {
    const basePng = createPlaceholderPngBuffer();
    const baseChunks = readPngChunks(basePng);
    const makeRawChunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'latin1');
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(computeCrc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };

    const cardPayload = toStV2CardPayload(makeSyntheticCard({ name: '星象观测员' }));
    const b64 = Buffer.from(JSON.stringify(cardPayload), 'utf8').toString('base64');

    // zTXt: keyword \0 compressionMethod(0) zlib(b64)
    const ztxtData = Buffer.concat([
      Buffer.from('chara', 'latin1'),
      Buffer.from([0, 0]),
      zlib.deflateSync(Buffer.from(b64, 'utf8')),
    ]);
    const ztxtPng = Buffer.concat([
      PNG_SIG,
      ...baseChunks.filter((c) => c.type !== 'IEND').map((c) => makeRawChunk(c.type, c.data)),
      makeRawChunk('zTXt', ztxtData),
      makeRawChunk('IEND', Buffer.alloc(0)),
    ]);
    const fromZtxt = extractCardJsonFromPng(ztxtPng);
    expect((fromZtxt.data as Record<string, unknown>).name).toBe('星象观测员');

    // iTXt (compressed): keyword \0 compFlag(1) compMethod(0) lang \0 trans \0 zlib(b64)
    const itxtData = Buffer.concat([
      Buffer.from('ccv3', 'latin1'),
      Buffer.from([0, 1, 0, 0, 0]),
      zlib.deflateSync(Buffer.from(b64, 'utf8')),
    ]);
    const itxtPng = Buffer.concat([
      PNG_SIG,
      ...baseChunks.filter((c) => c.type !== 'IEND').map((c) => makeRawChunk(c.type, c.data)),
      makeRawChunk('iTXt', itxtData),
      makeRawChunk('IEND', Buffer.alloc(0)),
    ]);
    const fromItxt = extractCardJsonFromPng(itxtPng);
    expect((fromItxt.data as Record<string, unknown>).name).toBe('星象观测员');

    // stripPngMetadataChunks removes chara/ccv3 while keeping valid PNG structure
    const stripped = stripPngMetadataChunks(itxtPng);
    const strippedChunks = readPngChunks(stripped);
    expect(strippedChunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(stripped.length).toBeLessThan(itxtPng.length);
  });

  it('auto-detects worldbooks with description, preserves stMeta + customCss on PNG round-trip, and exports ST/native presets', () => {
    const wbWithDesc = {
      name: '海港百科',
      description: '旧港区的潮汐与灯塔规则总览',
      scan_depth: 6,
      entries: {
        '0': {
          uid: 0,
          comment: '迷雾灯塔',
          key: ['灯塔'],
          content: '每晚十点准时点燃煤油灯。',
          order: 10,
          position: 1,
        },
      },
    };
    const parsedWb = parseUploadedBase64Asset({
      filename: 'harbor.json',
      base64Content: Buffer.from(JSON.stringify(wbWithDesc), 'utf8').toString('base64'),
    });
    expect(parsedWb.kind).toBe('worldbook');
    if (parsedWb.kind === 'worldbook') {
      expect(parsedWb.worldbook.description).toBe('旧港区的潮汐与灯塔规则总览');
      const stWb = exportWorldbookToStJson(parsedWb.worldbook);
      expect(stWb.description).toBe('旧港区的潮汐与灯塔规则总览');
      expect(stWb.scan_depth).toBe(6);
    }

    // Lossless card PNG round-trip with stMeta & customCss
    const card = makeSyntheticCard({
      stMeta: {
        creator: 'ArchivistLab',
        character_version: '2.4',
        extensions: { custom_plugin: { flag: true } },
      },
      customCss: { sidebar: '.story-prose { letter-spacing: 0.02em; }' },
    });
    const png = embedCardJsonIntoPng(null, card);
    const reimported = parseUploadedBase64Asset({
      filename: 'roundtrip.png',
      base64Content: png.toString('base64'),
    });
    expect(reimported.kind).toBe('card');
    if (reimported.kind === 'card') {
      expect(reimported.card.stMeta?.creator).toBe('ArchivistLab');
      expect((reimported.card.stMeta?.extensions as Record<string, unknown>)?.custom_plugin).toEqual({
        flag: true,
      });
      expect(reimported.card.customCss?.sidebar).toContain('letter-spacing');
    }

    // Preset exporters strip sourcePath and produce valid ST OpenAI preset
    const preset: PresetProfile = {
      id: 'p1',
      name: '测试预设',
      sourcePath: '/secret/local/path.json',
      importedAt: '2026-01-01T00:00:00.000Z',
      personaRolePrompt: '你是专业叙事导演。',
      modules: [
        {
          id: 'm1',
          name: '感官描写',
          category: '文风',
          content: '注重声音与光线变化。',
          enabled: true,
          placement: 'system',
        },
      ],
      outputContractTheater: '输出纯净正文。',
      outputContractChat: '自由 OOC。',
    };
    const nativeJson = exportPresetToNativeJson(preset);
    expect('sourcePath' in nativeJson).toBe(false);
    const stJson = exportPresetToStJson(preset);
    expect(Array.isArray(stJson.prompts)).toBe(true);
    expect(Array.isArray(stJson.prompt_order)).toBe(true);
  });

  it('round-trips SillyTavern .jsonl chats, clean Novel TXT/MD/HTML, and full Campaign Bundles', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-p1-'));
    try {
      const store = new TavernStore(tmpRoot);
      const defaultPreset = store.ensureDefaultPreset();
      expect(defaultPreset.id).toBe('agy_default_narrative');
      expect(defaultPreset.modules.length).toBeGreaterThanOrEqual(4);

      const stJsonl = [
        JSON.stringify({ user_name: '旅行者', character_name: '雾钟馆主', chat_metadata: {} }),
        JSON.stringify({ name: '雾钟馆主', is_user: false, mes: '雨夜访客，请进。' }),
        JSON.stringify({ name: '旅行者', is_user: true, mes: '我推开木门，递上铜钥匙。' }),
        JSON.stringify({
          name: '雾钟馆主',
          is_user: false,
          swipe_id: 1,
          swipes: ['旧版回复', '<think>内部推理</think>她接过钥匙，低声道：“你比约定的晚了一刻钟。”'],
          mes: '旧版回复',
        }),
      ].join('\n');

      const uploaded = parseUploadedBase64Asset({
        filename: 'session.jsonl',
        base64Content: Buffer.from(stJsonl, 'utf8').toString('base64'),
      });
      expect(uploaded.kind).toBe('chat');
      if (uploaded.kind !== 'chat') return;
      expect(uploaded.chat.userName).toBe('旅行者');
      expect(uploaded.chat.characterName).toBe('雾钟馆主');
      expect(uploaded.chat.turns).toHaveLength(1);
      expect(uploaded.chat.turns[0].game).toContain('你比约定的晚了一刻钟');

      const imported = importParsedStChatIntoStore(store, uploaded.chat);
      expect(imported.turnCount).toBe(1);
      expect(imported.tailCount).toBe(1);
      expect(store.getHandoffTail(imported.campaign.id, 'main')).toHaveLength(1);

      const turns = store.readAllTurns(imported.campaign.id);
      const reexportedJsonl = exportCampaignToStChatJsonl({
        campaign: imported.campaign,
        card: imported.card,
        turns,
      });
      const reparsed = parseStChatJsonl(reexportedJsonl);
      expect(reparsed.turns).toHaveLength(1);
      expect(reparsed.userName).toBe('旅行者');

      // Novel exports (TXT / MD / HTML) strip <think> cleanly
      const txtNovel = exportCampaignToNovel({
        campaign: imported.campaign,
        card: imported.card,
        turns,
        format: 'txt',
      });
      expect(txtNovel.content).not.toContain('<think>');
      expect(txtNovel.content).toContain('你比约定的晚了一刻钟');

      const htmlNovel = exportCampaignToNovel({
        campaign: imported.campaign,
        card: imported.card,
        turns,
        format: 'html',
        includeUserActions: true,
      });
      expect(htmlNovel.content).toContain('<!doctype html>');
      expect(htmlNovel.content).toContain('【旅行者】我推开木门');

      // Campaign Bundle round-trip into a clean second store
      const bundle = exportCampaignBundle(store, imported.campaign.id);
      const tmpRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-p1-b-'));
      try {
        const store2 = new TavernStore(tmpRoot2);
        const restored = importCampaignBundle(store2, bundle);
        expect(restored.turnCount).toBe(1);
        expect(store2.getCard(imported.card.id)?.name).toBe('雾钟馆主');
      } finally {
        fs.rmSync(tmpRoot2, { recursive: true, force: true });
      }

      // CoT-safe postRegex on card + preset never wipes prose even with greedy rule
      const cardWithRegex = makeSyntheticCard({
        postRegex: [
          { name: 'replace-marker', pattern: '\\[DEBUG\\]', flags: 'g', replacement: '' },
          { name: 'destructive-rule', pattern: '[\\s\\S]+', flags: 'g', replacement: '' },
        ],
      });
      const post = await runPostCommitProcessor({
        store,
        campaign: imported.campaign,
        card: cardWithRegex,
        preset: defaultPreset,
        draft: {
          mode: 'theater',
          userMessage: '测试',
          game: '<think>思考内容</think>海风吹过港口[DEBUG]，灯光摇曳。',
          options: [],
          comment: '',
        },
      });
      expect(post.draft.game).toBe('海风吹过港口，灯光摇曳。');

      // Studio CLI smoke test
      const cliPath = path.resolve(process.cwd(), 'scripts/studio-cli.mjs');
      const listOut = execFileSync(process.execPath, [cliPath, 'list', '--workspace', tmpRoot], {
        encoding: 'utf8',
      });
      const listJson = JSON.parse(listOut) as { campaigns: unknown[]; presets: unknown[] };
      expect(listJson.campaigns.length).toBe(1);
      expect(listJson.presets.length).toBe(1);

      const valOut = execFileSync(process.execPath, [cliPath, 'validate', '--workspace', tmpRoot], {
        encoding: 'utf8',
      });
      expect(JSON.parse(valOut).ok).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('bundles companion processorFile source on native preset export, restores & runs it on import, and handles legacy exports cleanly', async () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-proc-a-'));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-proc-b-'));
    const tmpC = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-proc-c-'));
    try {
      const storeA = new TavernStore(tmpA);
      const procCode = [
        'export function beforeTurn({ mode }) {',
        "  if (mode !== 'theater') return;",
        "  return { extraTail: 'ROUNDTRIP_PROCESSOR_ANCHOR' };",
        '}',
        '',
      ].join('\n');

      const presetA = storeA.savePreset(
        {
          id: 'agy_gemini_web_ln',
          name: 'Gemini Web LN',
          importedAt: '2026-01-01T00:00:00.000Z',
          personaRolePrompt: '保持轻小说叙事质感。',
          modules: [
            {
              id: 'm_sys',
              name: '系统规则',
              category: '文风',
              content: '注重第一人称内省。',
              enabled: true,
              placement: 'system',
            },
            {
              id: 'm_tail',
              name: '尾部提醒',
              category: '文风',
              content: '禁止反问结尾。',
              enabled: true,
              placement: 'tail',
            },
          ],
          outputContractTheater: '输出纯净正文。',
          outputContractChat: '自由 OOC。',
          processorFile: 'gemini_web_ln.processor.mjs',
          stMeta: { temperature: 0.85, top_p: 0.92 },
        },
        { processorCode: procCode },
      );

      expect(validateDataDirectory(storeA.dataDir)).toEqual([]);

      // 1. Export native JSON with store -> embeds processorCode & strips sourcePath
      const exportedNative = exportPresetToNativeJson(presetA, { store: storeA });
      expect(exportedNative.processorFile).toBe('gemini_web_ln.processor.mjs');
      expect(exportedNative.processorCode).toBe(procCode);
      expect(exportedNative.stMeta).toEqual({ temperature: 0.85, top_p: 0.92 });
      expect('sourcePath' in exportedNative).toBe(false);

      // 2. ST JSON export places tail modules after chatHistory and keeps sampling params
      const exportedSt = exportPresetToStJson(presetA);
      expect(exportedSt.temperature).toBe(0.85);
      expect(exportedSt.top_p).toBe(0.92);
      const stOrder = (
        exportedSt.prompt_order as Array<{ order: Array<{ identifier: string }> }>
      )[0].order.map((o) => o.identifier);
      expect(stOrder.indexOf('agy_m_sys')).toBeLessThan(stOrder.indexOf('chatHistory'));
      expect(stOrder.indexOf('agy_m_tail')).toBeGreaterThan(stOrder.indexOf('chatHistory'));

      // 3. Upload exported native preset into a brand-new recipient store via ui-dispatcher
      const storeB = new TavernStore(tmpB);
      const rtB = createAppEngineRuntime(storeB);
      const uploadRes = await handleUiDispatch(rtB, {
        action: 'upload_asset',
        payload: {
          filename: 'Gemini_Web_LN.agytavern-preset.json',
          base64Content: Buffer.from(JSON.stringify(exportedNative), 'utf8').toString('base64'),
          hintKind: 'auto',
        },
        sessionCtx: { host: 'agy-sidecar', conversationId: '' },
      });
      expect(uploadRes.isError).toBeUndefined();
      expect(String(uploadRes.structuredContent?.toast || '')).toContain(
        'gemini_web_ln.processor.mjs',
      );
      expect(validateDataDirectory(storeB.dataDir)).toEqual([]);

      const restoredB = storeB.getPreset('agy_gemini_web_ln')!;
      expect(restoredB.processorFile).toBe('gemini_web_ln.processor.mjs');
      expect(restoredB.stMeta).toEqual({ temperature: 0.85, top_p: 0.92 });
      expect(storeB.readPresetProcessorCode(restoredB)).toBe(procCode);

      // Verify restored companion processor actually executes!
      const preRun = await runPreTurnProcessor({
        store: storeB,
        campaign: makeSyntheticCampaign({ presetId: restoredB.id }),
        card: null,
        preset: restoredB,
        lastUserInput: '推开门',
        turnCount: 1,
      });
      expect(preRun.extraBlocks).toContain('ROUNDTRIP_PROCESSOR_ANCHOR');

      // 4. Legacy exported preset JSON (has processorFile WITHOUT processorCode) imports cleanly with 0 validation errors
      const { processorCode: _drop, ...legacyExport } = exportedNative;
      const storeC = new TavernStore(tmpC);
      const parsedLegacy = parseUploadedBase64Asset({
        filename: 'legacy_preset.json',
        base64Content: Buffer.from(JSON.stringify(legacyExport), 'utf8').toString('base64'),
      });
      expect(parsedLegacy.kind).toBe('preset');
      if (parsedLegacy.kind === 'preset') {
        const savedLegacy = saveImportedPreset(storeC, parsedLegacy.preset, {
          processorCode: parsedLegacy.processorCode,
        });
        expect(savedLegacy.droppedProcessorFile).toBe('gemini_web_ln.processor.mjs');
        expect(savedLegacy.warnings.length).toBeGreaterThan(0);
        expect(savedLegacy.preset.processorFile).toBeUndefined();
      }
      expect(validateDataDirectory(storeC.dataDir)).toEqual([]);

      // 5. Path traversal processorFile is rejected cleanly
      const malicious = {
        ...exportedNative,
        id: 'evil_preset',
        processorFile: '../escape.mjs',
        processorCode: 'export function beforeTurn() {}',
      };
      const parsedMal = parseUploadedBase64Asset({
        filename: 'evil.json',
        base64Content: Buffer.from(JSON.stringify(malicious), 'utf8').toString('base64'),
      });
      expect(parsedMal.kind).toBe('preset');
      if (parsedMal.kind === 'preset') {
        expect(parsedMal.preset.processorFile).toBeUndefined();
        expect(parsedMal.processorCode).toBeUndefined();
        saveImportedPreset(storeC, parsedMal.preset, { processorCode: parsedMal.processorCode });
      }
      expect(fs.existsSync(path.join(storeC.dataDir, 'presets', 'escape.mjs'))).toBe(false);
      expect(validateDataDirectory(storeC.dataDir)).toEqual([]);

      // 6. Export without existing processor file on disk omits dangling processorFile
      const danglingPreset: PresetProfile = { ...presetA, processorFile: 'ghost.processor.mjs' };
      const cleanDanglingExport = exportPresetToNativeJson(danglingPreset, { store: storeA });
      expect('processorFile' in cleanDanglingExport).toBe(false);

      // 7. Studio CLI export preset-native -> save preset preserves processorFile & passes validate
      const cliPath = path.resolve(process.cwd(), 'scripts/studio-cli.mjs');
      const cliOutFile = path.join(tmpC, 'cli-preset.json');
      execFileSync(
        process.execPath,
        [cliPath, 'export', 'preset-native', 'agy_gemini_web_ln', '--workspace', tmpA, '--out', cliOutFile],
        { encoding: 'utf8' },
      );
      const cliSaveRaw = execFileSync(
        process.execPath,
        [cliPath, 'save', 'preset', cliOutFile, '--workspace', tmpC],
        { encoding: 'utf8' },
      );
      const cliSaveJson = JSON.parse(cliSaveRaw) as { ok: boolean; restoredProcessorFile?: string };
      expect(cliSaveJson.ok).toBe(true);
      expect(cliSaveJson.restoredProcessorFile).toBe('gemini_web_ln.processor.mjs');
      expect(validateDataDirectory(storeC.dataDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      fs.rmSync(tmpC, { recursive: true, force: true });
    }
  });

  it('persists worldbook description/stMeta through TavernStore and round-trips card postRegex via JSON and PNG', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-wb-card-rt-'));
    try {
      const store = new TavernStore(tmpRoot);

      // Worldbook description + stMeta round-trip through disk codec
      const wbJson = {
        name: '港湾编年史',
        description: '旧港区的潮汐、灯塔与禁航法典',
        scan_depth: 7,
        token_budget: 4096,
        recursive_scanning: false,
        entries: {
          '0': {
            uid: 0,
            comment: '雾笛信号',
            key: ['雾笛'],
            content: '三短一长代表港外暗礁封锁。',
            order: 15,
            position: 1,
          },
        },
      };
      const parsedWb = parseUploadedBase64Asset({
        filename: 'harbor-chronicle.json',
        base64Content: Buffer.from(JSON.stringify(wbJson), 'utf8').toString('base64'),
      });
      expect(parsedWb.kind).toBe('worldbook');
      if (parsedWb.kind !== 'worldbook') return;
      const savedWb = store.saveWorldbook(parsedWb.worldbook);
      const reloadedWb = store.getWorldbook(savedWb.id)!;
      expect(reloadedWb.description).toBe('旧港区的潮汐、灯塔与禁航法典');
      expect(reloadedWb.stMeta?.scan_depth).toBe(7);
      expect(reloadedWb.stMeta?.token_budget).toBe(4096);
      expect(reloadedWb.stMeta?.recursive_scanning).toBe(false);

      const exportedWb = exportWorldbookToStJson(reloadedWb);
      expect(exportedWb.description).toBe('旧港区的潮汐、灯塔与禁航法典');
      expect(exportedWb.scan_depth).toBe(7);
      expect(exportedWb.token_budget).toBe(4096);
      expect(exportedWb.recursive_scanning).toBe(false);

      // Card postRegex + customCss lossless round-trip through V2 JSON and PNG
      const card = makeSyntheticCard({
        postRegex: [
          {
            name: 'strip-hud-tag',
            pattern: '\\[HUD:[^\\]]+\\]',
            flags: 'g',
            replacement: '',
            target: 'game',
          },
        ],
        customCss: { shared: ':root { --test-accent: #c98a3a; }' },
      });
      const savedCard = store.saveCard(card);
      const reloadedCard = store.getCard(savedCard.id)!;

      const v2Json = JSON.stringify(toStV2CardPayload(reloadedCard));
      const fromJson = parseUploadedBase64Asset({
        filename: 'card.json',
        base64Content: Buffer.from(v2Json, 'utf8').toString('base64'),
      });
      expect(fromJson.kind).toBe('card');
      if (fromJson.kind === 'card') {
        expect(fromJson.card.postRegex).toEqual(card.postRegex);
        expect(fromJson.card.customCss).toEqual(card.customCss);
      }

      const pngBuf = embedCardJsonIntoPng(null, reloadedCard);
      const fromPng = parseUploadedBase64Asset({
        filename: 'card.png',
        base64Content: pngBuf.toString('base64'),
      });
      expect(fromPng.kind).toBe('card');
      if (fromPng.kind === 'card') {
        expect(fromPng.card.postRegex).toEqual(card.postRegex);
        expect(fromPng.card.customCss).toEqual(card.customCss);
      }
      expect(validateDataDirectory(store.dataDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('losslessly round-trips full campaign bundles (avatar, processorFile, branches, amends, archives, handoffTail, visualNotes, CG) and strips host-local IDs', () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-bundle-a-'));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-bundle-b-'));
    try {
      const storeA = new TavernStore(tmpA);
      const cardA = storeA.saveCard(makeSyntheticCard());
      const avatarPng = createPlaceholderPngBuffer();
      storeA.saveCardAvatar(cardA.id, avatarPng);

      const wbA = storeA.saveWorldbook({
        id: 'wb_harbor',
        name: '港湾志',
        description: '港口地理志',
        stMeta: { scan_depth: 5 },
        importedAt: '2026-01-01T00:00:00.000Z',
        entries: [
          {
            uid: 'w1',
            comment: '旧码头',
            content: '旧码头停泊着三桅帆船。',
            keys: ['码头'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 10,
            position: 'after_char',
            depth: 4,
            useRegex: false,
          },
        ],
      });

      const procCode = "export function beforeTurn() { return { extraTail: 'BUNDLE_PROC' }; }\n";
      const presetA = storeA.savePreset(
        {
          id: 'bundle_preset',
          name: '备份测试预设',
          importedAt: '2026-01-01T00:00:00.000Z',
          personaRolePrompt: '叙事总纲。',
          modules: [],
          outputContractTheater: '输出正文。',
          outputContractChat: 'OOC。',
          processorFile: 'bundle_hook.processor.mjs',
        },
        { processorCode: procCode },
      );

      let campA = storeA.createCampaign({
        name: '雾港长篇',
        cardId: cardA.id,
        presetId: presetA.id,
        activeWorldbookIds: [wbA.id],
        userName: '测绘员',
      });
      const rootBranch = storeA.ensureBranches(campA.id)[0];
      storeA.saveBranch(campA.id, {
        ...rootBranch,
        conversationId: 'local-host-conv-1',
        transcriptPath: '/local/secret/transcript.jsonl',
        codexTimeline: ['turn_a'],
      });

      const t1 = storeA.appendTurn(
        campA.id,
        {
          mode: 'theater',
          userMessage: '走近钟楼',
          game: '钟楼门扉半掩，铜钟低鸣。',
          options: ['推门'],
          comment: '开局氛围',
          branchId: rootBranch.id,
          conversationId: 'local-host-conv-1',
          codex: { threadId: 't-local', turnId: 'u-local', callId: 'c-local' },
          cgCue: { brief: '雨夜旧港口钟楼门前', aspectRatio: '16:9' },
        },
        1,
        1,
      );
      const t1Amend = storeA.appendTurn(
        campA.id,
        {
          mode: 'theater',
          userMessage: '走近钟楼',
          game: '钟楼门扉半掩，铜钟在雨幕中发出低沉回响。',
          options: ['推门'],
          comment: '精修版',
          branchId: rootBranch.id,
          parentTurnId: t1.id,
          amendsTurnId: t1.id,
          amendMode: 'splice',
          amendAnchor: '钟楼门扉半掩，',
          amendPrefix: '钟楼门扉半掩，',
          amendJoiner: '',
          amendInstruction: '加强雨幕氛围',
          revisionNumber: 2,
          folded: true,
        },
        1,
        1,
      );

      // Attach a real CG image to floor 1 and pin it as reference
      const cgRes = attachCgToFloor(storeA, {
        campaignId: campA.id,
        branchId: rootBranch.id,
        floor: 1,
        imageBuffer: createPlaceholderPngBuffer(),
        caption: '雨夜钟楼',
        prompt: 'rainy clocktower harbor',
        provider: 'host-native',
      });

      const forkBranch = storeA.saveBranch(campA.id, {
        id: 'fork_alt',
        label: '暗巷支线',
        arcNumber: 1,
        kind: 'fork',
        parentBranchId: rootBranch.id,
        forkedFromTurnId: t1Amend.id,
        forkedFromFloor: 1,
        conversationId: 'local-host-conv-fork',
        compactionCount: 0,
        createdAt: '2026-01-01T01:00:00.000Z',
        updatedAt: '2026-01-01T01:00:00.000Z',
      });
      storeA.saveArchive(campA.id, '# 主线归档\n已抵达旧钟楼。', rootBranch.id);
      storeA.saveArchive(campA.id, '# 暗巷支线归档\n转入旧港区暗巷。', forkBranch.id);
      storeA.saveHandoffTail(
        campA.id,
        [{ floor: 1, arc: 1, mode: 'theater', userMessage: '走近钟楼', game: t1Amend.game }],
        forkBranch.id,
      );
      storeA.saveCampaignVars(campA.id, { trust: 55 }, rootBranch.id);
      storeA.saveCampaignVars(campA.id, { trust: 20, alert: true }, forkBranch.id);
      storeA.saveCampaignVisualNotes(campA.id, '女主戴深蓝贝雷帽，暖黄煤气灯基调。');
      storeA.saveCampaignTasteAnchors(campA.id, '克制白描，重环境声音细节。');

      campA = storeA.saveCampaign({
        ...campA,
        artConversationId: 'local-art-studio-999',
        pinnedTimelineId: 'local-host-conv-1',
        lastSyncedHeadTurnId: t1Amend.id,
        cgPinnedRefAsset: { file: cgRes.asset.file, caption: '雨夜钟楼', floor: 1 },
      });

      const bundle = exportCampaignBundle(storeA, campA.id);
      expect(bundle.campaign.artConversationId).toBeUndefined();
      expect(bundle.campaign.pinnedTimelineId).toBeUndefined();
      expect(bundle.cardAvatarBase64).toBeTruthy();
      expect(bundle.presetProcessorCode).toBe(procCode);
      expect(bundle.archivesByBranch?.[rootBranch.id]).toContain('主线归档');
      expect(bundle.archivesByBranch?.[forkBranch.id]).toContain('暗巷支线归档');
      expect(bundle.handoffTailByBranch?.[forkBranch.id]).toHaveLength(1);
      expect(bundle.visualNotes).toContain('深蓝贝雷帽');
      expect(bundle.cgMediaByFile?.[cgRes.asset.file]).toBeTruthy();

      // Import into completely clean recipient store
      const storeB = new TavernStore(tmpB);
      const imported = importCampaignBundle(storeB, bundle);
      expect(imported.warnings).toEqual([]);
      expect(imported.turnCount).toBe(2);
      expect(validateDataDirectory(storeB.dataDir)).toEqual([]);

      // Verify restored card avatar, preset processor, worldbook description/stMeta
      const cardB = storeB.getCard(cardA.id)!;
      expect(storeB.getCardAvatarBuffer(cardB)).not.toBeNull();
      const presetB = storeB.getPreset(presetA.id)!;
      expect(presetB.processorFile).toBe('bundle_hook.processor.mjs');
      expect(storeB.readPresetProcessorCode(presetB)).toBe(procCode);
      const wbB = storeB.getWorldbook(wbA.id)!;
      expect(wbB.description).toBe('港口地理志');
      expect(wbB.stMeta?.scan_depth).toBe(5);

      // Verify restored campaign metadata, stripped host IDs, exact branches & turn DAG
      const campB = storeB.getCampaign(imported.campaign.id)!;
      expect(campB.artConversationId).toBeUndefined();
      expect(campB.pinnedTimelineId).toBeUndefined();
      expect(campB.cgPinnedRefAsset?.file).toBe(cgRes.asset.file);

      const branchesB = storeB.listBranches(campB.id);
      expect(branchesB.map((b) => b.id)).toEqual([rootBranch.id, forkBranch.id]);
      for (const b of branchesB) {
        expect(b.conversationId).toBeUndefined();
        expect(b.transcriptPath).toBeUndefined();
        expect(b.codexTimeline).toBeUndefined();
      }
      const forkB = branchesB.find((b) => b.id === forkBranch.id)!;
      expect(forkB.forkedFromTurnId).toBe(t1Amend.id);

      const turnsB = storeB.readArcTurns(campB.id, 1);
      expect(turnsB.map((t) => t.id)).toEqual([t1.id, t1Amend.id]);
      expect(turnsB[0].conversationId).toBeUndefined();
      expect(turnsB[0].codex).toBeUndefined();
      expect(turnsB[0].cgCue?.brief).toBe('雨夜旧港口钟楼门前');
      expect(turnsB[1].amendsTurnId).toBe(t1.id);
      expect(turnsB[1].parentTurnId).toBe(t1.id);
      expect(turnsB[1].amendMode).toBe('splice');
      expect(turnsB[1].amendAnchor).toBe('钟楼门扉半掩，');
      expect(turnsB[1].revisionNumber).toBe(2);
      expect(turnsB[1].folded).toBe(true);

      // Verify restored per-branch archives, handoff tails, vars, visual notes & CG file
      expect(storeB.getArchive(campB.id, rootBranch.id)).toContain('主线归档');
      expect(storeB.getArchive(campB.id, forkBranch.id)).toContain('暗巷支线归档');
      expect(storeB.getHandoffTail(campB.id, forkBranch.id)).toHaveLength(1);
      expect(storeB.getCampaignVars(campB.id, rootBranch.id)).toEqual({ trust: 55 });
      expect(storeB.getCampaignVars(campB.id, forkBranch.id)).toEqual({ trust: 20, alert: true });
      expect(storeB.getCampaignVisualNotes(campB.id)).toContain('深蓝贝雷帽');
      expect(readCgMediaFile(storeB, campB.id, cgRes.asset.file)).not.toBeNull();
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
    }
  });
});
