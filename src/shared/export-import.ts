import path from 'node:path';
import zlib from 'node:zlib';
import type {
  CampaignMeta,
  CharacterCardData,
  LorebookEntry,
  PostExtractTagRule,
  PostRegexRule,
  PreRule,
  PresetModule,
  PresetProfile,
  PresetQuickAction,
  SelectiveLogic,
  StoryTurn,
  WorldbookData,
} from './types.js';
import { cleanStPresetText, extractCardJsonFromPng } from './st-importer.js';
import { sanitizeId } from './storage.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024; // 12 MiB

// IEEE 802.3 CRC-32 lookup table (polynomial 0xEDB88320)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'latin1');
  if (typeBuf.length !== 4) {
    throw new Error(`Invalid PNG chunk type: ${type}`);
  }
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeTextChunk(keyword: string, text: string): Buffer {
  const kwBuf = Buffer.from(keyword, 'latin1');
  const textBuf = Buffer.from(text, 'latin1');
  return makePngChunk('tEXt', Buffer.concat([kwBuf, Buffer.from([0]), textBuf]));
}

function isValidPngBuffer(buf: Buffer | null | undefined): buf is Buffer {
  if (!buf || buf.length < 33) return false;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false;

  let offset = 8;
  let hasIhdr = false;
  let hasIend = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('latin1');
    const nextOffset = offset + 12 + length;
    if (nextOffset > buf.length) return false;
    if (type === 'IHDR') hasIhdr = true;
    if (type === 'IEND') {
      hasIend = true;
      break;
    }
    offset = nextOffset;
  }
  return hasIhdr && hasIend;
}

/**
 * Create a standalone, standards-compliant 4x4 RGBA PNG buffer with valid
 * signature, IHDR, zlib-compressed IDAT, and IEND (all with IEEE 802.3 CRC32).
 */
export function createPlaceholderPngBuffer(): Buffer {
  const width = 4;
  const height = 4;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth: 8
  ihdr[9] = 6; // color type: 6 (RGBA)
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  // 4 scanlines: each starts with filter byte 0 (None) + 4 RGBA pixels
  const rowStride = 1 + width * 4;
  const raw = Buffer.alloc(height * rowStride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = 44 + x * 6; // R
      raw[px + 1] = 48 + y * 6; // G
      raw[px + 2] = 64 + (x + y) * 4; // B
      raw[px + 3] = 255; // A
    }
  }

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function selectiveLogicToStCode(logic?: SelectiveLogic): number {
  switch (logic) {
    case 'not_all':
      return 1;
    case 'not_any':
      return 2;
    case 'and_all':
      return 3;
    case 'and_any':
    default:
      return 0;
  }
}

function parseSelectiveLogic(raw: unknown): SelectiveLogic | undefined {
  if (raw === 0 || raw === 'and_any') return 'and_any';
  if (raw === 1 || raw === 'not_all') return 'not_all';
  if (raw === 2 || raw === 'not_any') return 'not_any';
  if (raw === 3 || raw === 'and_all') return 'and_all';
  return undefined;
}

function positionToStCode(pos: LorebookEntry['position']): number {
  if (pos === 'before_char') return 0;
  if (pos === 'after_char') return 1;
  return 4; // in_chat / at_depth
}

function normalizePosition(rawPos: unknown): LorebookEntry['position'] {
  if (rawPos === 0 || rawPos === 'before_char') return 'before_char';
  if (rawPos === 1 || rawPos === 'after_char') return 'after_char';
  return 'in_chat';
}

function loreEntryToStBookEntry(entry: LorebookEntry, idx: number): Record<string, unknown> {
  const numericUid = /^\d+$/.test(entry.uid) ? Number(entry.uid) : null;
  const depth = Number.isFinite(entry.depth) ? entry.depth : 4;
  const order = Number.isFinite(entry.order) ? entry.order : 100;
  const logicCode = selectiveLogicToStCode(entry.selectiveLogic);

  const extensions: Record<string, unknown> = {
    position: positionToStCode(entry.position),
    depth,
    use_regex: Boolean(entry.useRegex),
    selectiveLogic: logicCode,
    exclude_recursion: Boolean(entry.excludeRecursion),
    prevent_recursion: Boolean(entry.preventRecursion),
    ...(typeof entry.caseSensitive === 'boolean' ? { case_sensitive: entry.caseSensitive } : {}),
    ...(typeof entry.matchWholeWords === 'boolean'
      ? { match_whole_words: entry.matchWholeWords }
      : {}),
    ...(typeof entry.scanDepth === 'number' && Number.isFinite(entry.scanDepth)
      ? { scan_depth: entry.scanDepth }
      : {}),
  };

  return {
    id: numericUid ?? idx,
    uid: numericUid ?? entry.uid,
    keys: [...entry.keys],
    secondary_keys: [...entry.secondaryKeys],
    comment: entry.comment,
    name: entry.comment,
    content: entry.content,
    constant: Boolean(entry.constant),
    selective: Boolean(entry.selective),
    selectiveLogic: logicCode,
    insertion_order: order,
    enabled: Boolean(entry.enabled),
    position: entry.position,
    depth,
    use_regex: Boolean(entry.useRegex),
    ...(typeof entry.caseSensitive === 'boolean' ? { case_sensitive: entry.caseSensitive } : {}),
    extensions,
  };
}

function buildStCardDataObject(card: CharacterCardData): Record<string, unknown> {
  const data: Record<string, unknown> = {
    name: card.name,
    description: card.description,
    personality: card.personality,
    scenario: card.scenario,
    first_mes: card.firstMessage,
    alternate_greetings: [...(card.alternateGreetings || [])],
    mes_example: card.messageExample,
    system_prompt: card.systemPrompt,
    post_history_instructions: card.postHistoryInstructions,
    creator_notes: card.creatorNotes,
    tags: [...(card.tags || [])],
    creator: '',
    character_version: '1.0',
    extensions: {
      agytavern: {
        id: card.id,
      },
    },
  };

  if (card.embeddedLorebook && card.embeddedLorebook.length > 0) {
    data.character_book = {
      name: `${card.name} Lorebook`,
      description: '',
      scan_depth: 4,
      token_budget: 2048,
      recursive_scanning: true,
      extensions: {},
      entries: card.embeddedLorebook.map(loreEntryToStBookEntry),
    };
  }

  return data;
}

/**
 * Build a SillyTavern `chara_card_v2` JSON payload from an AgyTavern CharacterCardData.
 */
export function toStV2CardPayload(card: CharacterCardData): Record<string, unknown> {
  const data = buildStCardDataObject(card);
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    name: card.name,
    description: card.description,
    personality: card.personality,
    scenario: card.scenario,
    first_mes: card.firstMessage,
    mes_example: card.messageExample,
    creatorcomment: card.creatorNotes,
    tags: [...(card.tags || [])],
    data,
  };
}

function toStV3CardPayload(card: CharacterCardData): Record<string, unknown> {
  const data = {
    ...buildStCardDataObject(card),
    group_only_greetings: [],
  };
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data,
  };
}

/**
 * Embed SillyTavern V2 (`chara`) and V3-compatible (`ccv3`) card metadata chunks
 * into a PNG image buffer. Strips any previous `chara`/`ccv3` text chunks and falls
 * back to a valid standalone placeholder PNG when `basePng` is null or invalid.
 */
export function embedCardJsonIntoPng(basePng: Buffer | null, card: CharacterCardData): Buffer {
  const sourcePng = isValidPngBuffer(basePng) ? basePng : createPlaceholderPngBuffer();
  const keptChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= sourcePng.length) {
    const length = sourcePng.readUInt32BE(offset);
    const type = sourcePng.subarray(offset + 4, offset + 8).toString('latin1');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > sourcePng.length) break;

    if (type === 'IEND') {
      break;
    }

    let stripChunk = false;
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const payload = sourcePng.subarray(dataStart, dataEnd);
      const sep = payload.indexOf(0);
      if (sep > 0) {
        const keyword = payload.subarray(0, sep).toString('latin1').toLowerCase();
        if (keyword === 'chara' || keyword === 'ccv3') {
          stripChunk = true;
        }
      }
    }

    if (!stripChunk) {
      keptChunks.push(sourcePng.subarray(offset, chunkEnd));
    }

    offset = chunkEnd;
  }

  const v2Base64 = Buffer.from(JSON.stringify(toStV2CardPayload(card)), 'utf8').toString('base64');
  const v3Base64 = Buffer.from(JSON.stringify(toStV3CardPayload(card)), 'utf8').toString('base64');

  const charaChunk = makeTextChunk('chara', v2Base64);
  const ccv3Chunk = makeTextChunk('ccv3', v3Base64);
  const iendChunk = makePngChunk('IEND', Buffer.alloc(0));

  return Buffer.concat([PNG_SIGNATURE, ...keptChunks, charaChunk, ccv3Chunk, iendChunk]);
}

// ---- Browser Drag-and-Drop Asset Parser ----

export type UploadedAssetHintKind = 'auto' | 'card' | 'worldbook' | 'preset';

export type ParsedUploadedAsset =
  | { kind: 'card'; card: CharacterCardData; pngBuffer?: Buffer }
  | { kind: 'worldbook'; worldbook: WorldbookData }
  | { kind: 'preset'; preset: PresetProfile };

function parseLoreEntriesFromRaw(rawEntries: unknown): LorebookEntry[] {
  const list: Record<string, unknown>[] = Array.isArray(rawEntries)
    ? (rawEntries as Record<string, unknown>[])
    : rawEntries && typeof rawEntries === 'object'
      ? Object.values(rawEntries as Record<string, Record<string, unknown>>)
      : [];

  return list
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
    .map((e, idx): LorebookEntry => {
      const keys = Array.isArray(e.keys)
        ? e.keys.map(String)
        : Array.isArray(e.key)
          ? e.key.map(String)
          : [];
      const secondaryKeys = Array.isArray(e.secondary_keys)
        ? e.secondary_keys.map(String)
        : Array.isArray(e.secondaryKeys)
          ? e.secondaryKeys.map(String)
          : Array.isArray(e.keysecondary)
            ? e.keysecondary.map(String)
            : [];
      const ext = (e.extensions && typeof e.extensions === 'object' ? e.extensions : {}) as Record<
        string,
        unknown
      >;
      const enabled =
        e.disable !== undefined
          ? !Boolean(e.disable)
          : e.enabled !== undefined
            ? Boolean(e.enabled)
            : true;

      const selectiveLogic = parseSelectiveLogic(
        ext.selectiveLogic ?? e.selectiveLogic ?? e.selective_logic,
      );
      const rawCaseSensitive = ext.case_sensitive ?? e.case_sensitive ?? e.caseSensitive;
      const rawMatchWhole = ext.match_whole_words ?? e.match_whole_words ?? e.matchWholeWords;
      const rawScanDepth = ext.scan_depth ?? e.scan_depth ?? e.scanDepth;
      const rawPreventRec = ext.prevent_recursion ?? e.prevent_recursion ?? e.preventRecursion;
      const rawExcludeRec = ext.exclude_recursion ?? e.exclude_recursion ?? e.excludeRecursion;

      const entry: LorebookEntry = {
        uid: String(e.uid ?? e.id ?? idx),
        comment: String(e.comment ?? e.name ?? `Entry ${idx + 1}`).trim(),
        content: String(e.content ?? '').trim(),
        keys: keys.map((k) => k.trim()).filter(Boolean),
        secondaryKeys: secondaryKeys.map((k) => k.trim()).filter(Boolean),
        constant: Boolean(e.constant),
        enabled,
        selective: Boolean(e.selective),
        order: Number(e.insertion_order ?? e.order ?? 100),
        position: normalizePosition(ext.position ?? e.position),
        depth: Number(ext.depth ?? e.depth ?? 4),
        useRegex: Boolean(e.use_regex ?? ext.use_regex ?? e.useRegex ?? false),
      };

      if (selectiveLogic) entry.selectiveLogic = selectiveLogic;
      if (typeof rawCaseSensitive === 'boolean') entry.caseSensitive = rawCaseSensitive;
      if (typeof rawMatchWhole === 'boolean') entry.matchWholeWords = rawMatchWhole;
      if (typeof rawScanDepth === 'number' && Number.isFinite(rawScanDepth)) {
        entry.scanDepth = rawScanDepth;
      }
      if (typeof rawPreventRec === 'boolean') entry.preventRecursion = rawPreventRec;
      if (typeof rawExcludeRec === 'boolean') entry.excludeRecursion = rawExcludeRec;

      return entry;
    })
    .filter((e) => e.content.length > 0);
}

function buildCharacterCardFromRaw(
  raw: Record<string, unknown>,
  fallbackName: string,
): CharacterCardData {
  const data = (
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : raw
  ) as Record<string, unknown>;
  const name = String(data.name ?? raw.name ?? fallbackName).trim() || fallbackName;

  const charBook = data.character_book as Record<string, unknown> | undefined;
  const embeddedLorebook = charBook?.entries
    ? parseLoreEntriesFromRaw(charBook.entries)
    : Array.isArray(data.embeddedLorebook)
      ? parseLoreEntriesFromRaw(data.embeddedLorebook)
      : undefined;

  const rawAltGreetings = data.alternate_greetings ?? data.alternateGreetings;
  const alternateGreetings = Array.isArray(rawAltGreetings)
    ? rawAltGreetings.map(String).filter((s) => s.trim().length > 0)
    : [];

  return {
    id: sanitizeId(String(data.id ?? name), 'card'),
    name,
    description: String(data.description ?? '').trim(),
    personality: String(data.personality ?? '').trim(),
    scenario: String(data.scenario ?? '').trim(),
    firstMessage: String(data.first_mes ?? data.firstMessage ?? '').trim(),
    alternateGreetings,
    messageExample: String(data.mes_example ?? data.messageExample ?? '').trim(),
    systemPrompt: String(data.system_prompt ?? data.systemPrompt ?? '').trim(),
    postHistoryInstructions: String(
      data.post_history_instructions ?? data.postHistoryInstructions ?? '',
    ).trim(),
    creatorNotes: String(data.creator_notes ?? data.creatorNotes ?? '').trim(),
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    ...(embeddedLorebook && embeddedLorebook.length > 0 ? { embeddedLorebook } : {}),
    importedAt: new Date().toISOString(),
  };
}

const SKIP_PRESET_ENTRY_RE =
  /SPreset配置|免责声明|自定义宏教程|token重定义|上下文构造|^别关$|^【别关】$|^char$|^\/char$|继续游戏|^----.*----$|其它格式|用户角色|^<\/?(?:user|char|character|info|order|scenario|persona|world|history)>$/i;

function extractMacroCategory(rawContent: string): string | null {
  const m = String(rawContent || '').match(/<<<\|catgodml\|(?:menu|radio):([^:>]+):/i);
  return m ? m[1].trim() : null;
}

function extractRadioGroup(rawContent: string): string | undefined {
  const m = String(rawContent || '').match(/<<<\|catgodml\|radio:([^:>]+):/i);
  return m ? m[1].trim() : undefined;
}

function classifyPresetModuleCategory(name: string, rawContent: string): string {
  const macroCat = extractMacroCategory(rawContent);
  if (macroCat) return macroCat;
  if (/思考步骤|思维链/.test(name)) return '深度思考';
  if (/情绪|活人感|防媚|防全知|人设/.test(name)) return '角色与人设';
  if (/文风|字数|写作|人称/.test(name)) return '文风与篇幅';
  if (/历史|回顾|记忆/.test(name)) return '连贯与记忆';
  if (/game|选项|留言|格式|总结/.test(name)) return '输出格式';
  return '其他规则';
}

const DEFAULT_THEATER_CONTRACT = [
  '【正文模式输出契约】',
  '- 将完整主剧情正文写入 `rp_commit_turn` 的 `game` 字段（必填）。',
  '- 可按当前预设与角色卡需求填写可选的 `tags`（顶部状态键值对）或 `panels`（结构化/折叠板块）。',
  '- 如需提供快捷行动选项，可写入 `options` 数组；不需要则留空。',
  '- 如需附带简短场外备注/留言，可写入 `comment` 字段；不需要则留空。',
  '- 请把构思与推演留在原生内部思考块内，不要在正文中输出显式思考标签。',
].join('\n');

const DEFAULT_CHAT_CONTRACT = [
  '【聊天 / OOC 模式输出契约】',
  '- 当前为 OOC 自由讨论模式（用于商量剧情走向、设定调整、节奏控制或复盘）。',
  '- 可以直接自然对话交流，或按需将重要共识通过 `rp_commit_turn`（`mode: "chat"`）留档。',
].join('\n');

function parseStPresetObject(raw: Record<string, unknown>, fallbackName: string): PresetProfile {
  const name = String(raw.name ?? fallbackName).trim() || fallbackName;
  const prompts = Array.isArray(raw.prompts)
    ? (raw.prompts as Array<Record<string, unknown>>)
    : [];
  const promptMap = new Map<string, Record<string, unknown>>();
  for (const p of prompts) {
    if (typeof p.identifier === 'string') {
      promptMap.set(p.identifier, p);
    }
  }

  const promptOrders = Array.isArray(raw.prompt_order)
    ? (raw.prompt_order as Array<{
        character_id?: number;
        order?: Array<{ identifier: string; enabled?: boolean }>;
      }>)
    : [];
  const activeOrder =
    promptOrders.find((o) => o.character_id === 100001)?.order ??
    promptOrders[promptOrders.length - 1]?.order ??
    [];

  const modules: PresetModule[] = [];
  const usedIds = new Set<string>();

  for (const item of activeOrder) {
    if (item.identifier === 'chatHistory') continue;
    const p = promptMap.get(item.identifier);
    if (!p || p.marker === true) continue;
    const pName = String(p.name ?? item.identifier).trim();
    if (SKIP_PRESET_ENTRY_RE.test(pName)) continue;

    const rawContent = String(p.content ?? '');
    const cleaned = cleanStPresetText(rawContent);
    if (!cleaned || cleaned.length < 4) continue;
    if (/^(?:<\/?[a-zA-Z0-9_-]+>\s*)+$/.test(cleaned)) continue;
    if (/^\|[^|]+\|/.test(cleaned) && cleaned.length < 80) continue;

    let modId = sanitizeId(pName, 'mod');
    let suffix = 2;
    while (usedIds.has(modId)) {
      modId = `${sanitizeId(pName, 'mod')}_${suffix++}`;
    }
    usedIds.add(modId);

    const radioGroup = extractRadioGroup(rawContent);
    modules.push({
      id: modId,
      name: pName,
      category: classifyPresetModuleCategory(pName, rawContent),
      content: cleaned,
      enabled: Boolean(item.enabled),
      placement: 'system',
      ...(radioGroup ? { radioGroup } : {}),
    });
  }

  const allText = modules.map((m) => `${m.name}\n${m.content}`).join('\n');
  const postExtractTags: PostExtractTagRule[] = [];
  if (/<details\b/i.test(allText)) {
    postExtractTags.push({
      tag: 'details',
      title: '折叠详情',
      collapsible: true,
      defaultCollapsed: true,
      stripFromGame: true,
    });
  }
  if (/<summary\b/i.test(allText) && !/<details\b[\s\S]*?<summary\b/i.test(allText)) {
    postExtractTags.push({
      tag: 'summary',
      title: '场记小总结',
      collapsible: true,
      defaultCollapsed: true,
      stripFromGame: true,
    });
  }
  if (/<background\b/i.test(allText)) {
    postExtractTags.push({
      tag: 'background',
      title: '背景动态',
      collapsible: true,
      defaultCollapsed: true,
      stripFromGame: true,
    });
  }

  return {
    id: sanitizeId(name, 'preset'),
    name,
    importedAt: new Date().toISOString(),
    personaRolePrompt: [
      '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
      '请严格以本会话提供的角色设定、世界观资料、压缩档案、近期剧情和下方激活的写作规则为准进行创作。',
      '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
    ].join('\n'),
    modules,
    outputContractTheater: DEFAULT_THEATER_CONTRACT,
    outputContractChat: DEFAULT_CHAT_CONTRACT,
    ...(postExtractTags.length > 0 ? { postExtractTags } : {}),
  };
}

function normalizeNativePreset(raw: Record<string, unknown>, fallbackName: string): PresetProfile {
  const name = String(raw.name ?? fallbackName).trim() || fallbackName;
  const usedIds = new Set<string>();
  const rawModules = Array.isArray(raw.modules) ? raw.modules : [];
  const modules: PresetModule[] = rawModules
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
    .map((m, idx): PresetModule => {
      const modName = String(m.name ?? `Module ${idx + 1}`).trim();
      let modId = sanitizeId(String(m.id ?? modName), `mod_${idx + 1}`);
      let suffix = 2;
      while (usedIds.has(modId)) {
        modId = `${sanitizeId(String(m.id ?? modName), 'mod')}_${suffix++}`;
      }
      usedIds.add(modId);
      const radioGroup =
        typeof m.radioGroup === 'string' && m.radioGroup.trim() ? m.radioGroup.trim() : undefined;
      return {
        id: modId,
        name: modName,
        category: String(m.category ?? '通用规则').trim() || '通用规则',
        content: String(m.content ?? ''),
        enabled: m.enabled !== undefined ? Boolean(m.enabled) : true,
        placement: m.placement === 'tail' ? 'tail' : 'system',
        ...(radioGroup ? { radioGroup } : {}),
      };
    });

  const normalized: PresetProfile = {
    id: sanitizeId(String(raw.id ?? name), 'preset'),
    name,
    importedAt:
      typeof raw.importedAt === 'string' && raw.importedAt.trim()
        ? raw.importedAt
        : new Date().toISOString(),
    personaRolePrompt: String(raw.personaRolePrompt ?? '').trim(),
    modules,
    outputContractTheater:
      typeof raw.outputContractTheater === 'string' && raw.outputContractTheater.trim()
        ? raw.outputContractTheater
        : DEFAULT_THEATER_CONTRACT,
    outputContractChat:
      typeof raw.outputContractChat === 'string' && raw.outputContractChat.trim()
        ? raw.outputContractChat
        : DEFAULT_CHAT_CONTRACT,
  };

  if (typeof raw.sourcePath === 'string' && raw.sourcePath.trim()) {
    normalized.sourcePath = raw.sourcePath;
  }
  if (typeof raw.commentLabel === 'string' && raw.commentLabel.trim()) {
    normalized.commentLabel = raw.commentLabel;
  }
  if (typeof raw.compactionTemplate === 'string' && raw.compactionTemplate.trim()) {
    normalized.compactionTemplate = raw.compactionTemplate;
  }
  if (Array.isArray(raw.quickActions)) {
    normalized.quickActions = raw.quickActions as PresetQuickAction[];
  }
  if (Array.isArray(raw.preRules)) {
    normalized.preRules = raw.preRules as PreRule[];
  }
  if (Array.isArray(raw.postExtractTags)) {
    normalized.postExtractTags = raw.postExtractTags as PostExtractTagRule[];
  }
  if (Array.isArray(raw.postRegex)) {
    normalized.postRegex = raw.postRegex as PostRegexRule[];
  }
  if (typeof raw.processorFile === 'string' && raw.processorFile.trim()) {
    normalized.processorFile = path.basename(raw.processorFile.trim());
  }

  return normalized;
}

function isNativePresetJson(obj: Record<string, unknown>): boolean {
  return typeof obj.personaRolePrompt === 'string' && Array.isArray(obj.modules);
}

function isStPresetJson(obj: Record<string, unknown>): boolean {
  return Array.isArray(obj.prompts) && Array.isArray(obj.prompt_order);
}

function isExplicitCardJson(obj: Record<string, unknown>): boolean {
  if (obj.spec === 'chara_card_v2' || obj.spec === 'chara_card_v3') return true;
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    const d = obj.data as Record<string, unknown>;
    return (
      typeof d.name === 'string' &&
      ('description' in d || 'first_mes' in d || 'firstMessage' in d || 'personality' in d)
    );
  }
  return false;
}

function isWorldbookJson(obj: Record<string, unknown>): boolean {
  if (!('entries' in obj) || obj.entries === null || typeof obj.entries !== 'object') {
    return false;
  }
  if ('first_mes' in obj || 'firstMessage' in obj || 'description' in obj) {
    return false;
  }
  return true;
}

function isLooseCardJson(obj: Record<string, unknown>): boolean {
  if (typeof obj.name !== 'string') return false;
  return (
    'description' in obj ||
    'first_mes' in obj ||
    'firstMessage' in obj ||
    'personality' in obj ||
    'scenario' in obj ||
    'alternate_greetings' in obj ||
    'alternateGreetings' in obj ||
    'mes_example' in obj ||
    'messageExample' in obj
  );
}

function isRawEntryMapWorldbook(obj: Record<string, unknown>): boolean {
  const vals = Object.values(obj);
  if (vals.length === 0) return false;
  return vals.some((v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const rec = v as Record<string, unknown>;
    return typeof rec.content === 'string' && (Array.isArray(rec.key) || Array.isArray(rec.keys));
  });
}

function buildWorldbookFromRaw(raw: unknown, fallbackName: string): WorldbookData {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const name = String(obj?.name ?? fallbackName).trim() || fallbackName;
  const rawEntries = obj && 'entries' in obj ? obj.entries : raw;
  return {
    id: sanitizeId(String(obj?.id ?? name), 'wb'),
    name,
    importedAt: new Date().toISOString(),
    entries: parseLoreEntriesFromRaw(rawEntries),
  };
}

/**
 * Parse a browser-uploaded (drag-and-drop / FileReader) base64 asset into a typed
 * Character Card (PNG or JSON), Worldbook (JSON), or Preset (ST OpenAI or AgyTavern native JSON).
 */
export function parseUploadedBase64Asset(params: {
  filename: string;
  base64Content: string;
  hintKind?: UploadedAssetHintKind;
}): ParsedUploadedAsset {
  const hintKind: UploadedAssetHintKind = params.hintKind ?? 'auto';
  const safeFilename = path.basename(String(params.filename || 'upload').trim() || 'upload');
  const baseName = safeFilename.replace(/\.[^.]+$/, '') || 'upload';

  const cleanB64 = String(params.base64Content || '')
    .trim()
    .replace(/^data:[^,]*;base64,/i, '')
    .replace(/\s+/g, '');

  if (!cleanB64) {
    throw new Error('Uploaded file content is empty');
  }

  const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estimatedBytes > MAX_UPLOAD_BYTES + 16) {
    throw new Error('Uploaded asset exceeds 12MB size limit');
  }

  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length === 0) {
    throw new Error('Uploaded base64 payload decoded to 0 bytes');
  }
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error('Uploaded asset exceeds 12MB size limit');
  }

  // PNG binary check (`89 50 4E 47`)
  const isPngHeader =
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;

  if (isPngHeader) {
    if (hintKind !== 'auto' && hintKind !== 'card') {
      throw new Error(`PNG files can only be imported as character cards (got hintKind="${hintKind}")`);
    }
    const rawCard = extractCardJsonFromPng(buf);
    const card = buildCharacterCardFromRaw(rawCard, baseName);
    return { kind: 'card', card, pngBuffer: buf };
  }

  // JSON branch
  const utf8Text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Text);
  } catch {
    throw new Error(`Unsupported file format for "${safeFilename}": expected PNG card or valid JSON`);
  }

  if (Array.isArray(parsed)) {
    if (hintKind === 'worldbook' || hintKind === 'auto') {
      const worldbook = buildWorldbookFromRaw(parsed, baseName);
      if (worldbook.entries.length > 0 || hintKind === 'worldbook') {
        return { kind: 'worldbook', worldbook };
      }
    }
    throw new Error(`Unrecognized JSON array asset in "${safeFilename}"`);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Expected a JSON object in "${safeFilename}"`);
  }

  const obj = parsed as Record<string, unknown>;

  if (hintKind === 'preset') {
    if (isNativePresetJson(obj)) {
      return { kind: 'preset', preset: normalizeNativePreset(obj, baseName) };
    }
    if (isStPresetJson(obj)) {
      return { kind: 'preset', preset: parseStPresetObject(obj, baseName) };
    }
    throw new Error(`"${safeFilename}" is not a recognized SillyTavern or AgyTavern preset JSON`);
  }

  if (hintKind === 'worldbook') {
    if (isWorldbookJson(obj) || isRawEntryMapWorldbook(obj)) {
      return { kind: 'worldbook', worldbook: buildWorldbookFromRaw(obj, baseName) };
    }
    throw new Error(`"${safeFilename}" is not a recognized worldbook JSON`);
  }

  if (hintKind === 'card') {
    if (isExplicitCardJson(obj) || isLooseCardJson(obj)) {
      return { kind: 'card', card: buildCharacterCardFromRaw(obj, baseName) };
    }
    throw new Error(`"${safeFilename}" is not a recognized character card JSON`);
  }

  // Auto-detection order
  if (isNativePresetJson(obj)) {
    return { kind: 'preset', preset: normalizeNativePreset(obj, baseName) };
  }
  if (isStPresetJson(obj)) {
    return { kind: 'preset', preset: parseStPresetObject(obj, baseName) };
  }
  if (isExplicitCardJson(obj)) {
    return { kind: 'card', card: buildCharacterCardFromRaw(obj, baseName) };
  }
  if (isWorldbookJson(obj)) {
    return { kind: 'worldbook', worldbook: buildWorldbookFromRaw(obj, baseName) };
  }
  if (isLooseCardJson(obj)) {
    return { kind: 'card', card: buildCharacterCardFromRaw(obj, baseName) };
  }
  if (isRawEntryMapWorldbook(obj)) {
    return { kind: 'worldbook', worldbook: buildWorldbookFromRaw(obj, baseName) };
  }

  throw new Error(`Unable to auto-detect asset type for "${safeFilename}"`);
}

// ---- Markdown Story Exporter ----

function replaceBasicMacros(text: string, vars: { user: string; char: string }): string {
  return String(text || '')
    .replace(/\{\{user\}\}/gi, vars.user)
    .replace(/\{\{char\}\}/gi, vars.char);
}

function formatBlockquote(text: string, prefixLabel?: string): string {
  const lines = text.trim().split(/\r?\n/);
  if (prefixLabel) {
    if (lines.length === 1) {
      return `> **${prefixLabel}**：${lines[0]}`;
    }
    return [`> **${prefixLabel}**：`, '>', ...lines.map((l) => (l ? `> ${l}` : '>'))].join('\n');
  }
  return lines.map((l) => (l ? `> ${l}` : '>')).join('\n');
}

function escapeHtmlSummary(title: string): string {
  return String(title || '详情')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function resolveOpeningGreeting(card: CharacterCardData | null, greetingIndex: number): string {
  if (!card) return '';
  if (greetingIndex > 0 && Array.isArray(card.alternateGreetings)) {
    const alt = card.alternateGreetings[greetingIndex - 1];
    if (typeof alt === 'string' && alt.trim()) return alt.trim();
  }
  return (card.firstMessage || '').trim();
}

/**
 * Export a campaign's story turns (and optional opening greeting, panels,
 * director comments, OOC chat turns, and 6-dim archive appendix) to Markdown.
 */
export function exportCampaignToMarkdown(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  turns: StoryTurn[];
  archive?: string;
  includeComments?: boolean;
  includeOoc?: boolean;
  includeArchive?: boolean;
}): { filename: string; markdown: string } {
  const { campaign, card } = params;
  const includeComments = params.includeComments ?? true;
  const includeOoc = params.includeOoc ?? false;
  const includeArchive = params.includeArchive ?? Boolean(params.archive && params.archive.trim());

  const title = (campaign.name || card?.name || '未命名剧目').trim();
  const charName = (card?.name || campaign.cardId || '角色').trim();
  const userName = (campaign.userName || 'User').trim();
  const filename = `${sanitizeId(title, 'story')}.md`;

  const filteredTurns = [...params.turns]
    .filter((t) => includeOoc || t.mode !== 'chat')
    .sort((a, b) => (a.arc !== b.arc ? a.arc - b.arc : a.floor - b.floor));

  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push('');

  // Metadata header
  const metaLines: string[] = [
    `- **角色卡**：${card ? card.name : campaign.cardId || '未绑定'}`,
    `- **玩家视角**：${userName}`,
    `- **当前段落**：第 ${campaign.arcNumber} 段`,
    `- **收录楼层**：${filteredTurns.length} 层`,
  ];
  if (card?.tags && card.tags.length > 0) {
    metaLines.push(`- **标签**：${card.tags.join(' / ')}`);
  }
  if (campaign.updatedAt) {
    metaLines.push(`- **更新时间**：${campaign.updatedAt}`);
  }
  lines.push(...metaLines);
  lines.push('');
  lines.push('---');
  lines.push('');

  // Optional #0 Opening Greeting
  const rawGreeting = resolveOpeningGreeting(card, campaign.greetingIndex || 0);
  if (rawGreeting) {
    const resolvedGreeting = replaceBasicMacros(rawGreeting, {
      user: userName,
      char: charName,
    });
    lines.push('## #0 开场白');
    lines.push('');
    lines.push(resolvedGreeting);
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  // Group turns by Arc ("第 N 段")
  const arcGroups = new Map<number, StoryTurn[]>();
  for (const turn of filteredTurns) {
    const arcNum = Number.isFinite(turn.arc) ? turn.arc : 1;
    const bucket = arcGroups.get(arcNum);
    if (bucket) bucket.push(turn);
    else arcGroups.set(arcNum, [turn]);
  }

  const sortedArcs = [...arcGroups.keys()].sort((a, b) => a - b);
  for (const arcNum of sortedArcs) {
    lines.push(`## 第 ${arcNum} 段`);
    lines.push('');

    const arcTurns = arcGroups.get(arcNum) || [];
    for (const turn of arcTurns) {
      const headingParts: string[] = [`### #${turn.floor}`];
      if (turn.mode === 'chat') {
        headingParts.push('[OOC]');
      }
      if (turn.starred) {
        headingParts.push(turn.starNote ? `⭐（${turn.starNote}）` : '⭐');
      }
      lines.push(headingParts.join(' '));
      lines.push('');

      // Compact tag / status badges
      const badges: string[] = [];
      if (turn.tags && typeof turn.tags === 'object') {
        for (const [k, v] of Object.entries(turn.tags)) {
          if (v && String(v).trim()) {
            badges.push(`\`${k}: ${String(v).trim()}\``);
          }
        }
      }
      if (badges.length === 0 && turn.status) {
        if (turn.status.location) badges.push(`\`地点: ${turn.status.location}\``);
        if (turn.status.timeOfDay) badges.push(`\`时间: ${turn.status.timeOfDay}\``);
        if (turn.status.mood) badges.push(`\`氛围: ${turn.status.mood}\``);
      }
      if (badges.length > 0) {
        lines.push(badges.join(' · '));
        lines.push('');
      }

      // User quote
      if (turn.userMessage && turn.userMessage.trim()) {
        lines.push(formatBlockquote(turn.userMessage, userName));
        lines.push('');
      }

      // Narrative prose
      if (turn.game && turn.game.trim()) {
        lines.push(turn.game.trim());
        lines.push('');
      }

      // Collapsible or flat panels
      if (turn.panels && turn.panels.length > 0) {
        for (const panel of turn.panels) {
          if (!panel.content || !panel.content.trim()) continue;
          const isCollapsible = panel.collapsible !== false;
          if (isCollapsible) {
            lines.push('<details>');
            lines.push(`<summary>${escapeHtmlSummary(panel.title)}</summary>`);
            lines.push('');
            lines.push(panel.content.trim());
            lines.push('');
            lines.push('</details>');
            lines.push('');
          } else {
            lines.push(`#### ${panel.title}`);
            lines.push('');
            lines.push(panel.content.trim());
            lines.push('');
          }
        }
      }

      // Optional director comment
      if (includeComments && turn.comment && turn.comment.trim()) {
        const label = (turn.commentLabel || '💬 导演备注').trim();
        lines.push(formatBlockquote(turn.comment, label));
        lines.push('');
      }
    }
  }

  // Optional Appendix: 6-Dim Live Director Archive
  if (includeArchive && params.archive && params.archive.trim()) {
    lines.push('---');
    lines.push('');
    lines.push('## 附录：活态导演档案');
    lines.push('');
    lines.push(params.archive.trim());
    lines.push('');
  }

  const markdown = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return { filename, markdown };
}
