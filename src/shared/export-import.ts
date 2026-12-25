import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  CampaignBranch,
  CampaignMeta,
  CharacterCardData,
  CustomCssBundle,
  HandoffTailTurn,
  LorebookEntry,
  PostExtractTagRule,
  PostRegexRule,
  PreRule,
  PresetModule,
  PresetProfile,
  PresetQuickAction,
  SelectiveLogic,
  StoryTurn,
  TurnCgAsset,
  WorldbookData,
} from './types.js';
import {
  buildCharacterCardFromRaw,
  extractCardJsonFromPng,
  parseStPresetJson,
  parseWorldbookJson,
} from './st-importer.js';
import { sanitizeId, type SaveAssetOptions, type TavernStore } from './storage.js';
import { detectImageFormat, readCgMediaFile, resolveCgFilePath } from './cg-engine.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB (handles large ST JSONL chats & HD cards)
const MAX_BUNDLE_CG_BYTES = 6 * 1024 * 1024; // 6 MiB raw CG budget inside JSON bundle (~8 MiB base64)
const MAX_PROCESSOR_CODE_BYTES = 512 * 1024; // 512 KiB safety cap for companion processor scripts

export function sanitizeProcessorFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const baseName = path.basename(trimmed);
  if (baseName !== trimmed) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:mjs|js)$/i.test(baseName)) return null;
  return baseName;
}

function sanitizePostRegexList(raw: unknown): { rules: PostRegexRule[]; droppedCount: number } {
  if (!Array.isArray(raw)) return { rules: [], droppedCount: 0 };
  const rules: PostRegexRule[] = [];
  let droppedCount = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      droppedCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const pattern = typeof rec.pattern === 'string' ? rec.pattern : '';
    if (!pattern) {
      droppedCount += 1;
      continue;
    }
    const flags = typeof rec.flags === 'string' ? rec.flags : 'g';
    try {
      new RegExp(pattern, flags);
    } catch {
      droppedCount += 1;
      continue;
    }
    const target =
      rec.target === 'game' || rec.target === 'comment' || rec.target === 'all'
        ? rec.target
        : 'game';
    rules.push({
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
      pattern,
      flags,
      replacement: typeof rec.replacement === 'string' ? rec.replacement : '',
      target,
    });
  }
  return { rules, droppedCount };
}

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
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 4;
  const raw = Buffer.alloc(height * rowStride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = 44 + x * 6;
      raw[px + 1] = 48 + y * 6;
      raw[px + 2] = 64 + (x + y) * 4;
      raw[px + 3] = 255;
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

function positionToStCode(pos: LorebookEntry['position']): number {
  if (pos === 'before_char') return 0;
  if (pos === 'after_char') return 1;
  return 4;
}

export function loreEntryToStBookEntry(entry: LorebookEntry, idx: number): Record<string, unknown> {
  const numericUid = /^\d+$/.test(entry.uid) ? Number(entry.uid) : null;
  const depth = Number.isFinite(entry.depth) ? entry.depth : 4;
  const order = Number.isFinite(entry.order) ? entry.order : 100;
  const logicCode = selectiveLogicToStCode(entry.selectiveLogic);

  const extraCopy: Record<string, unknown> = {};
  let preservedExt: Record<string, unknown> = {};
  if (entry.stExtra && typeof entry.stExtra === 'object') {
    for (const [k, v] of Object.entries(entry.stExtra)) {
      if (k === '_extensions' && v && typeof v === 'object' && !Array.isArray(v)) {
        preservedExt = { ...(v as Record<string, unknown>) };
      } else {
        extraCopy[k] = v;
      }
    }
  }

  const extensions: Record<string, unknown> = {
    ...preservedExt,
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
    ...extraCopy,
    id: numericUid ?? idx,
    uid: numericUid ?? entry.uid,
    keys: [...entry.keys],
    key: [...entry.keys],
    secondary_keys: [...entry.secondaryKeys],
    keysecondary: [...entry.secondaryKeys],
    comment: entry.comment,
    name: entry.comment,
    content: entry.content,
    constant: Boolean(entry.constant),
    selective: Boolean(entry.selective),
    selectiveLogic: logicCode,
    insertion_order: order,
    order,
    enabled: Boolean(entry.enabled),
    disable: !Boolean(entry.enabled),
    position: entry.position,
    depth,
    use_regex: Boolean(entry.useRegex),
    ...(typeof entry.caseSensitive === 'boolean' ? { case_sensitive: entry.caseSensitive } : {}),
    extensions,
  };
}

function buildStCardDataObject(card: CharacterCardData): Record<string, unknown> {
  const stMeta = (card.stMeta && typeof card.stMeta === 'object' ? card.stMeta : {}) as Record<
    string,
    unknown
  >;
  const preservedExtensions =
    stMeta.extensions && typeof stMeta.extensions === 'object' && !Array.isArray(stMeta.extensions)
      ? { ...(stMeta.extensions as Record<string, unknown>) }
      : {};

  const agytavernExt: Record<string, unknown> = {
    ...(preservedExtensions.agytavern && typeof preservedExtensions.agytavern === 'object'
      ? (preservedExtensions.agytavern as Record<string, unknown>)
      : {}),
    id: card.id,
    ...(card.customCss ? { customCss: card.customCss } : {}),
    ...(Array.isArray(card.postRegex) && card.postRegex.length > 0
      ? { postRegex: card.postRegex }
      : {}),
  };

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
    creator: typeof stMeta.creator === 'string' ? stMeta.creator : '',
    character_version: typeof stMeta.character_version === 'string' ? stMeta.character_version : '1.0',
    ...(typeof stMeta.nickname === 'string' ? { nickname: stMeta.nickname } : {}),
    ...(Array.isArray(stMeta.assets) ? { assets: stMeta.assets } : {}),
    extensions: {
      ...preservedExtensions,
      agytavern: agytavernExt,
    },
  };

  if (card.embeddedLorebook && card.embeddedLorebook.length > 0) {
    const bookMeta =
      stMeta.characterBookMeta && typeof stMeta.characterBookMeta === 'object'
        ? (stMeta.characterBookMeta as Record<string, unknown>)
        : {};
    data.character_book = {
      name: typeof bookMeta.name === 'string' ? bookMeta.name : `${card.name} Lorebook`,
      description: typeof bookMeta.description === 'string' ? bookMeta.description : '',
      scan_depth: typeof bookMeta.scan_depth === 'number' ? bookMeta.scan_depth : 4,
      token_budget: typeof bookMeta.token_budget === 'number' ? bookMeta.token_budget : 2048,
      recursive_scanning:
        typeof bookMeta.recursive_scanning === 'boolean' ? bookMeta.recursive_scanning : true,
      extensions:
        bookMeta.extensions && typeof bookMeta.extensions === 'object' ? bookMeta.extensions : {},
      entries: card.embeddedLorebook.map(loreEntryToStBookEntry),
    };
  }

  return data;
}

/**
 * Build a SillyTavern `chara_card_v2` JSON payload from an AgyTavern CharacterCardData
 * (losslessly preserving ST extensions & AgyTavern customCss while stripping local sourcePath).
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
  const stMeta = (card.stMeta && typeof card.stMeta === 'object' ? card.stMeta : {}) as Record<
    string,
    unknown
  >;
  const data = {
    ...buildStCardDataObject(card),
    group_only_greetings: Array.isArray(stMeta.group_only_greetings)
      ? stMeta.group_only_greetings
      : [],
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

    if (type === 'IEND') break;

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

// ---- Worldbook & Preset Exporters ----

export function exportWorldbookToStJson(wb: WorldbookData): Record<string, unknown> {
  const stMeta = (wb.stMeta && typeof wb.stMeta === 'object' ? wb.stMeta : {}) as Record<
    string,
    unknown
  >;
  const entriesObj: Record<string, Record<string, unknown>> = {};
  wb.entries.forEach((entry, idx) => {
    entriesObj[String(idx)] = loreEntryToStBookEntry(entry, idx);
  });
  return {
    name: wb.name,
    ...(wb.description ? { description: wb.description } : {}),
    ...(typeof stMeta.scan_depth === 'number' ? { scan_depth: stMeta.scan_depth } : {}),
    ...(typeof stMeta.token_budget === 'number' ? { token_budget: stMeta.token_budget } : {}),
    ...(typeof stMeta.recursive_scanning === 'boolean'
      ? { recursive_scanning: stMeta.recursive_scanning }
      : {}),
    ...(stMeta.extensions && typeof stMeta.extensions === 'object'
      ? { extensions: stMeta.extensions }
      : {}),
    entries: entriesObj,
  };
}

/**
 * Export AgyTavern native preset JSON cleanly:
 * - Strips machine-local `sourcePath`.
 * - When `preset.processorFile` exists on disk (via `opts.store`) or `opts.processorCode`
 *   is provided, embeds `processorCode` alongside `processorFile` so recipients get a
 *   self-contained, directly importable preset.
 * - Never emits a dangling `processorFile` reference without its companion code.
 */
export function exportPresetToNativeJson(
  preset: PresetProfile,
  opts?: { store?: TavernStore; processorCode?: string },
): Omit<PresetProfile, 'sourcePath'> & { processorCode?: string } {
  const { sourcePath: _localPath, processorFile: rawProcFile, ...clean } = preset;
  const safeProcFile = sanitizeProcessorFilename(rawProcFile);
  let processorCode: string | null = null;
  if (safeProcFile) {
    if (typeof opts?.processorCode === 'string' && opts.processorCode.trim().length > 0) {
      processorCode = opts.processorCode;
    } else if (opts?.store) {
      processorCode = opts.store.readPresetProcessorCode(preset);
    }
  }
  if (safeProcFile && processorCode && processorCode.trim().length > 0) {
    return {
      ...clean,
      processorFile: safeProcFile,
      processorCode,
    };
  }
  return clean;
}

export interface SaveImportedPresetResult {
  preset: PresetProfile;
  warnings: string[];
  restoredProcessorFile?: string;
  droppedProcessorFile?: string;
}

/**
 * Safely persist an imported native/ST preset into `TavernStore`:
 * - Restores bundled `processorCode` into `data/presets/<id>/<processorFile>` atomically.
 * - Backward-compatibly strips dangling `processorFile` references from legacy exports
 *   that omitted `processorCode` (unless that exact file already exists locally in the
 *   target preset directory), preventing `validateDataDirectory` errors on import.
 */
export function saveImportedPreset(
  store: TavernStore,
  presetInput: PresetProfile & { processorCode?: unknown },
  opts?: { processorCode?: string; saveOpts?: SaveAssetOptions },
): SaveImportedPresetResult {
  const warnings: string[] = [];
  const rawRecord = presetInput as PresetProfile & { processorCode?: unknown };
  const rawProcCode =
    typeof opts?.processorCode === 'string'
      ? opts.processorCode
      : typeof rawRecord.processorCode === 'string'
        ? rawRecord.processorCode
        : '';
  const { processorCode: _omitCode, sourcePath: _omitSource, ...rest } = rawRecord;
  const safeId = sanitizeId(rest.id || rest.name, 'preset');

  const rawProcFile = typeof rest.processorFile === 'string' ? rest.processorFile.trim() : '';
  const safeProcFile = sanitizeProcessorFilename(rawProcFile);
  const nextPreset: PresetProfile = { ...rest, id: safeId };
  delete nextPreset.processorFile;

  let restoredProcessorFile: string | undefined;
  let droppedProcessorFile: string | undefined;
  let codeToWrite: string | undefined;

  if (rawProcFile) {
    if (!safeProcFile) {
      droppedProcessorFile = rawProcFile;
      warnings.push(`已忽略非法伴生脚本路径 "${rawProcFile}"（仅允许单层 .mjs/.js 文件名）`);
    } else if (rawProcCode.trim().length > 0) {
      if (Buffer.byteLength(rawProcCode, 'utf8') > MAX_PROCESSOR_CODE_BYTES) {
        droppedProcessorFile = safeProcFile;
        warnings.push(`伴生脚本 "${safeProcFile}" 超过 512KB 上限，已跳过导入`);
      } else {
        nextPreset.processorFile = safeProcFile;
        codeToWrite = rawProcCode;
        restoredProcessorFile = safeProcFile;
      }
    } else {
      // Legacy preset export without embedded processorCode: keep only if file already exists locally
      const existingPath = store.resolvePresetProcessorPath(safeProcFile, safeId);
      if (existingPath && fs.existsSync(existingPath) && fs.statSync(existingPath).isFile()) {
        nextPreset.processorFile = safeProcFile;
      } else {
        droppedProcessorFile = safeProcFile;
        warnings.push(
          `已自动忽略缺失的伴生脚本 "${safeProcFile}"（该导出文件未内嵌脚本源码，请用最新版重新导出以包含脚本）`,
        );
      }
    }
  }

  const saved = store.savePreset(nextPreset, {
    ...opts?.saveOpts,
    ...(codeToWrite !== undefined ? { processorCode: codeToWrite } : {}),
  });

  return {
    preset: saved,
    warnings,
    ...(restoredProcessorFile ? { restoredProcessorFile } : {}),
    ...(droppedProcessorFile ? { droppedProcessorFile } : {}),
  };
}

/** Export an AgyTavern preset back to a SillyTavern OpenAI preset JSON. */
export function exportPresetToStJson(preset: PresetProfile): Record<string, unknown> {
  const prompts: Array<Record<string, unknown>> = [];
  const order: Array<{ identifier: string; enabled: boolean }> = [];

  if (preset.personaRolePrompt.trim()) {
    prompts.push({
      identifier: 'main',
      name: `${preset.name} - 总纲`,
      system_prompt: true,
      role: 'system',
      content: preset.personaRolePrompt.trim(),
    });
    order.push({ identifier: 'main', enabled: true });
  }

  const systemMods = preset.modules.filter((m) => m.placement !== 'tail');
  const tailMods = preset.modules.filter((m) => m.placement === 'tail');

  for (const mod of systemMods) {
    const id = `agy_${mod.id}`;
    prompts.push({
      identifier: id,
      name: mod.name,
      role: 'system',
      content: mod.content,
    });
    order.push({ identifier: id, enabled: Boolean(mod.enabled) });
  }

  prompts.push({ identifier: 'chatHistory', name: 'Chat History', marker: true });
  order.push({ identifier: 'chatHistory', enabled: true });

  for (const mod of tailMods) {
    const id = `agy_${mod.id}`;
    prompts.push({
      identifier: id,
      name: mod.name,
      role: 'system',
      content: mod.content,
    });
    order.push({ identifier: id, enabled: Boolean(mod.enabled) });
  }

  const samplingParams: Record<string, number> = {};
  if (preset.stMeta && typeof preset.stMeta === 'object') {
    for (const k of ['temperature', 'top_p', 'top_k', 'openai_max_tokens', 'openai_max_context']) {
      const val = preset.stMeta[k];
      if (typeof val === 'number' && Number.isFinite(val)) {
        samplingParams[k] = val;
      }
    }
  }

  return {
    name: preset.name,
    ...samplingParams,
    prompts,
    prompt_order: [{ character_id: 100001, order }],
  };
}

// ---- SillyTavern .jsonl Chat Import & Export ----

export interface ParsedStChat {
  name: string;
  userName: string;
  characterName: string;
  greeting?: string;
  turns: Array<Omit<StoryTurn, 'id' | 'arc'>>;
  rawMessageCount: number;
}

function extractMesText(obj: Record<string, unknown>): string {
  if (Array.isArray(obj.swipes) && typeof obj.swipe_id === 'number') {
    const sw = obj.swipes[obj.swipe_id];
    if (typeof sw === 'string') return sw;
  }
  return typeof obj.mes === 'string' ? obj.mes : '';
}

/**
 * Parse a SillyTavern `.jsonl` chat export into structured AgyTavern turns.
 * Gracefully handles header metadata line, greeting (#0), consecutive user/assistant
 * messages, and `swipes[swipe_id]`.
 */
export function parseStChatJsonl(rawText: string, fallbackName = 'SillyTavern 导入存档'): ParsedStChat {
  const lines = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error('聊天记录文件为空');
  }

  const records: Array<Record<string, unknown>> = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      throw new Error(`第 ${i + 1} 行不是有效的 JSONL 格式`);
    }
  }

  let userName = 'User';
  let characterName = '';
  let startIdx = 0;

  // Line 0 in ST `.jsonl` is usually the chat metadata header (`user_name`, `character_name`, `chat_metadata`)
  const first = records[0];
  if (
    first &&
    ('chat_metadata' in first ||
      ('user_name' in first && 'character_name' in first && !('mes' in first)))
  ) {
    if (typeof first.user_name === 'string' && first.user_name.trim()) {
      userName = first.user_name.trim();
    }
    if (typeof first.character_name === 'string' && first.character_name.trim()) {
      characterName = first.character_name.trim();
    }
    startIdx = 1;
  }

  const msgs = records.slice(startIdx).filter((m) => m.is_system !== true);
  let greeting: string | undefined;
  let cursor = 0;

  if (msgs.length > 0 && msgs[0].is_user !== true) {
    if (!characterName && typeof msgs[0].name === 'string' && msgs[0].name.trim()) {
      characterName = msgs[0].name.trim();
    }
    const firstMes = extractMesText(msgs[0]).trim();
    if (firstMes) greeting = firstMes;
    cursor = 1;
  }

  const turns: Array<Omit<StoryTurn, 'id' | 'arc'>> = [];
  let pendingUser = '';
  let floor = 1;

  for (let i = cursor; i < msgs.length; i++) {
    const m = msgs[i];
    const isUser = m.is_user === true;
    const text = extractMesText(m).trim();
    const ts =
      typeof m.send_date === 'string' && !Number.isNaN(Date.parse(m.send_date))
        ? new Date(m.send_date).toISOString()
        : new Date().toISOString();

    if (isUser) {
      if (typeof m.name === 'string' && m.name.trim() && userName === 'User') {
        userName = m.name.trim();
      }
      pendingUser = pendingUser ? `${pendingUser}\n\n${text}` : text;
    } else {
      if (!characterName && typeof m.name === 'string' && m.name.trim()) {
        characterName = m.name.trim();
      }
      turns.push({
        floor: floor++,
        timestamp: ts,
        mode: 'theater',
        userMessage: pendingUser,
        game: text,
        options: [],
        comment: '',
      });
      pendingUser = '';
    }
  }

  if (pendingUser) {
    turns.push({
      floor: floor++,
      timestamp: new Date().toISOString(),
      mode: 'theater',
      userMessage: pendingUser,
      game: '',
      options: [],
      comment: '',
    });
  }

  return {
    name: characterName || fallbackName,
    userName,
    characterName: characterName || fallbackName,
    ...(greeting ? { greeting } : {}),
    turns,
    rawMessageCount: msgs.length,
  };
}

export function exportCampaignToStChatJsonl(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  turns: StoryTurn[];
  includeOoc?: boolean;
}): string {
  const { campaign, card, turns, includeOoc = false } = params;
  const userName = campaign.userName || 'User';
  const charName = card?.name || campaign.name || 'Character';
  const nowIso = new Date().toISOString();

  const lines: string[] = [
    JSON.stringify({
      user_name: userName,
      character_name: charName,
      create_date: campaign.createdAt || nowIso,
      chat_metadata: {
        agytavern_campaign_id: campaign.id,
        agytavern_campaign_name: campaign.name,
        exported_at: nowIso,
      },
    }),
  ];

  const greeting = resolveOpeningGreeting(card, campaign.greetingIndex);
  if (greeting) {
    lines.push(
      JSON.stringify({
        name: charName,
        is_user: false,
        is_system: false,
        send_date: campaign.createdAt || nowIso,
        mes: replaceBasicMacros(greeting, { user: userName, char: charName }),
        extra: {},
      }),
    );
  }

  const ordered = [...turns].sort(
    (a, b) => a.arc - b.arc || a.floor - b.floor || a.timestamp.localeCompare(b.timestamp),
  );
  for (const turn of ordered) {
    if (turn.mode === 'chat' && !includeOoc) continue;
    const sendDate = turn.timestamp || nowIso;
    if (turn.userMessage?.trim()) {
      lines.push(
        JSON.stringify({
          name: userName,
          is_user: true,
          is_system: false,
          send_date: sendDate,
          mes: turn.userMessage.trim(),
          extra: { agytavern_floor: turn.floor },
        }),
      );
    }
    if (turn.game?.trim()) {
      lines.push(
        JSON.stringify({
          name: charName,
          is_user: false,
          is_system: false,
          send_date: sendDate,
          mes: turn.game.trim(),
          extra: {
            agytavern_floor: turn.floor,
            ...(turn.status ? { agytavern_status: turn.status } : {}),
            ...(turn.tags ? { agytavern_tags: turn.tags } : {}),
          },
        }),
      );
    }
  }

  return lines.join('\n') + '\n';
}

export function importParsedStChatIntoStore(
  store: TavernStore,
  parsed: ParsedStChat,
  opts: { cardId?: string; campaignName?: string } = {},
): { campaign: CampaignMeta; card: CharacterCardData; turnCount: number; tailCount: number } {
  // Resolve matching card: explicit cardId > name match > create minimal stub card
  let card: CharacterCardData | null = opts.cardId ? store.getCard(opts.cardId) : null;
  if (!card && parsed.characterName) {
    const targetLower = parsed.characterName.trim().toLowerCase();
    card =
      store
        .listCards()
        .find((c) => c.name.trim().toLowerCase() === targetLower) || null;
  }
  if (!card) {
    const cardName = parsed.characterName || parsed.name || '酒馆导入角色';
    card = store.saveCard({
      id: store.ensureUniqueCardId(cardName),
      name: cardName,
      description: `由 SillyTavern 聊天记录自动创建的占位角色卡（共 ${parsed.turns.length} 楼）。你随时可以上传原 PNG 角色卡或在「设定」中补全人设。`,
      personality: '',
      scenario: '',
      firstMessage: parsed.greeting || '',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: 'Imported from SillyTavern .jsonl chat',
      tags: ['酒馆导入'],
      importedAt: new Date().toISOString(),
    });
  }

  const campName = (opts.campaignName || `${parsed.name}（酒馆导入）`).trim();
  const campaign = store.createCampaign({
    name: campName,
    cardId: card.id,
    userName: parsed.userName || 'User',
  });
  const branches = store.ensureBranches(campaign.id);
  const rootBranchId = branches[0]?.id || 'main';

  const savedTurns: StoryTurn[] = [];
  for (const t of parsed.turns) {
    const saved = store.appendTurn(
      campaign.id,
      {
        mode: t.mode,
        userMessage: t.userMessage,
        game: t.game,
        options: t.options || [],
        comment: t.comment || '',
        branchId: rootBranchId,
      },
      t.floor,
      1,
    );
    savedTurns.push(saved);
  }

  const keepTail = Math.max(1, campaign.keepTailTurns || 15);
  const tailTurns = savedTurns.slice(-keepTail).map((t) => ({
    floor: t.floor,
    arc: t.arc,
    mode: t.mode,
    userMessage: t.userMessage,
    game: t.game,
  }));
  if (tailTurns.length > 0) {
    store.saveHandoffTail(campaign.id, tailTurns, rootBranchId);
  }

  return {
    campaign,
    card,
    turnCount: savedTurns.length,
    tailCount: tailTurns.length,
  };
}

// ---- Full Campaign Backup Bundle ----

export interface AgyCampaignBundle {
  format: 'agytavern_campaign_bundle_v1';
  exportedAt: string;
  campaign: CampaignMeta;
  branches: CampaignBranch[];
  turnsByArc: Record<string, StoryTurn[]>;
  varsByBranch: Record<string, Record<string, unknown>>;
  archivesByBranch?: Record<string, string>;
  handoffTailByBranch?: Record<string, HandoffTailTurn[]>;
  visualNotes?: string;
  tasteAnchors?: string;
  cardTasteAnchors?: string;
  cardPresetTasteAnchors?: Record<string, string>;
  card?: CharacterCardData | null;
  cardAvatarBase64?: string;
  worldbooks?: WorldbookData[];
  preset?: (PresetProfile & { processorCode?: string }) | null;
  presetProcessorCode?: string;
  cgMediaByFile?: Record<string, string>;
}

function stripHostBranchFields(branch: CampaignBranch): CampaignBranch {
  const copy: CampaignBranch = { ...branch };
  delete copy.conversationId;
  delete copy.transcriptPath;
  delete copy.codexTimeline;
  delete copy.lastSyncedHeadTurnId;
  delete copy.lastVarsWriteUserTurns;
  delete copy.lastVarsWriteAt;
  return copy;
}

function stripHostCampaignFields(
  campaign: CampaignMeta,
  validBranchIds: Set<string>,
): CampaignMeta {
  const copy: CampaignMeta = { ...campaign };
  delete copy.artConversationId;
  delete copy.pinnedTimelineId;
  delete copy.lastSyncedHeadTurnId;
  if (copy.pendingNextBranchId && !validBranchIds.has(copy.pendingNextBranchId)) {
    delete copy.pendingNextBranchId;
  }
  if (copy.activeBranchId && validBranchIds.size > 0 && !validBranchIds.has(copy.activeBranchId)) {
    delete copy.activeBranchId;
  }
  return copy;
}

export function exportCampaignBundle(store: TavernStore, campaignId: string): AgyCampaignBundle {
  const campaign = store.getCampaign(campaignId);
  if (!campaign) throw new Error(`未找到剧目：${campaignId}`);
  const branches = store.ensureBranches(campaign.id);
  const cleanBranches = branches.map(stripHostBranchFields);
  const validBranchIds = new Set(cleanBranches.map((b) => b.id));

  // Collect ready CG media up to MAX_BUNDLE_CG_BYTES so exported bundle stays importable
  const cgMediaByFile: Record<string, string> = {};
  let bundledCgBytes = 0;
  const tryBundleCgFile = (file: string | undefined): boolean => {
    const cleanFile = typeof file === 'string' ? file.trim() : '';
    if (!cleanFile) return false;
    if (cleanFile in cgMediaByFile) return true;
    const media = readCgMediaFile(store, campaign.id, cleanFile);
    if (!media || media.buffer.length === 0) return false;
    if (bundledCgBytes + media.buffer.length > MAX_BUNDLE_CG_BYTES) return false;
    cgMediaByFile[cleanFile] = media.buffer.toString('base64');
    bundledCgBytes += media.buffer.length;
    return true;
  };

  if (campaign.cgPinnedRefAsset?.file) {
    tryBundleCgFile(campaign.cgPinnedRefAsset.file);
  }

  const turnsByArc: Record<string, StoryTurn[]> = {};
  for (const arc of store.listArcNumbers(campaign.id)) {
    const turns = store.readArcTurns(campaign.id, arc).map((t) => {
      const copy: StoryTurn = { ...t };
      delete copy.conversationId;
      delete copy.codex;
      if (Array.isArray(copy.cgAssets) && copy.cgAssets.length > 0) {
        const bundledAssets = copy.cgAssets.filter(
          (a) => a && a.status === 'ready' && a.file && tryBundleCgFile(a.file),
        );
        if (bundledAssets.length > 0) copy.cgAssets = bundledAssets;
        else delete copy.cgAssets;
      }
      return copy;
    });
    turnsByArc[String(arc)] = turns;
  }

  const cleanCampaign = stripHostCampaignFields(campaign, validBranchIds);
  if (cleanCampaign.cgPinnedRefAsset?.file && !(cleanCampaign.cgPinnedRefAsset.file in cgMediaByFile)) {
    delete cleanCampaign.cgPinnedRefAsset;
  }

  const varsByBranch: Record<string, Record<string, unknown>> = {};
  const archivesByBranch: Record<string, string> = {};
  const handoffTailByBranch: Record<string, HandoffTailTurn[]> = {};
  for (const b of branches) {
    const v = store.getCampaignVars(campaign.id, b.id);
    if (Object.keys(v).length > 0) varsByBranch[b.id] = v;
    const arch = store.getArchive(campaign.id, b.id).trim();
    if (arch) archivesByBranch[b.id] = arch;
    const tail = store.getHandoffTail(campaign.id, b.id);
    if (tail.length > 0) handoffTailByBranch[b.id] = tail;
  }

  const card = campaign.cardId ? store.getCard(campaign.cardId) : null;
  let cleanCard: CharacterCardData | null = null;
  let cardAvatarBase64: string | undefined;
  if (card) {
    const { sourcePath: _s, ...restCard } = card;
    const avatarBuf = store.getCardAvatarBuffer(card);
    if (avatarBuf && avatarBuf.length > 0) {
      cardAvatarBase64 = avatarBuf.toString('base64');
      cleanCard = restCard;
    } else {
      const { avatarFile: _a, ...cardNoAvatar } = restCard;
      cleanCard = cardNoAvatar;
    }
  }

  const worldbooks = campaign.activeWorldbookIds
    .map((id) => store.getWorldbook(id))
    .filter((w): w is WorldbookData => Boolean(w))
    .map(({ sourcePath: _s, ...rest }) => rest);

  const preset = campaign.presetId ? store.getPreset(campaign.presetId) : null;
  const exportedPreset = preset ? exportPresetToNativeJson(preset, { store }) : null;
  const presetProcessorCode =
    exportedPreset && typeof exportedPreset.processorCode === 'string'
      ? exportedPreset.processorCode
      : undefined;

  const visualNotes = store.getCampaignVisualNotes(campaign.id).trim() || undefined;
  const cardTasteAnchors = card ? store.getCardTasteAnchors(card.id) || undefined : undefined;
  const cardPresetEntries = card ? store.listCardPresetTasteAnchors(card.id) : [];
  const cardPresetTasteAnchors =
    cardPresetEntries.length > 0
      ? Object.fromEntries(cardPresetEntries.map((item) => [item.presetId, item.content]))
      : undefined;

  return {
    format: 'agytavern_campaign_bundle_v1',
    exportedAt: new Date().toISOString(),
    campaign: cleanCampaign,
    branches: cleanBranches,
    turnsByArc,
    varsByBranch,
    ...(Object.keys(archivesByBranch).length > 0 ? { archivesByBranch } : {}),
    ...(Object.keys(handoffTailByBranch).length > 0 ? { handoffTailByBranch } : {}),
    ...(visualNotes ? { visualNotes } : {}),
    tasteAnchors: store.getCampaignTasteAnchors(campaign.id) || undefined,
    ...(cardTasteAnchors ? { cardTasteAnchors } : {}),
    ...(cardPresetTasteAnchors ? { cardPresetTasteAnchors } : {}),
    card: cleanCard,
    ...(cardAvatarBase64 ? { cardAvatarBase64 } : {}),
    worldbooks,
    preset: exportedPreset,
    ...(presetProcessorCode ? { presetProcessorCode } : {}),
    ...(Object.keys(cgMediaByFile).length > 0 ? { cgMediaByFile } : {}),
  };
}

export function importCampaignBundle(
  store: TavernStore,
  bundle: AgyCampaignBundle,
): { campaign: CampaignMeta; turnCount: number; warnings: string[] } {
  const warnings: string[] = [];
  let resolvedCardId = bundle.campaign.cardId || '';

  if (bundle.card && bundle.card.name) {
    const targetCardId = sanitizeId(bundle.card.id || bundle.card.name, 'card');
    resolvedCardId = targetCardId;
    const existingCard = store.getCard(targetCardId);
    if (!existingCard) {
      const { sourcePath: _s, avatarFile: _a, ...cardBody } = bundle.card;
      const savedCard = store.saveCard({ ...cardBody, id: targetCardId });
      resolvedCardId = savedCard.id;
      if (typeof bundle.cardAvatarBase64 === 'string' && bundle.cardAvatarBase64.trim()) {
        try {
          const avatarBuf = Buffer.from(
            bundle.cardAvatarBase64.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, ''),
            'base64',
          );
          if (avatarBuf.length > 0 && avatarBuf.length <= MAX_UPLOAD_BYTES && detectImageFormat(avatarBuf)) {
            store.saveCardAvatar(savedCard.id, avatarBuf);
          }
        } catch {
          warnings.push('角色卡立绘解码失败，已跳过立绘恢复');
        }
      }
    } else if (
      !store.resolveCardAvatarFilePath(existingCard) &&
      typeof bundle.cardAvatarBase64 === 'string' &&
      bundle.cardAvatarBase64.trim()
    ) {
      try {
        const avatarBuf = Buffer.from(
          bundle.cardAvatarBase64.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, ''),
          'base64',
        );
        if (avatarBuf.length > 0 && avatarBuf.length <= MAX_UPLOAD_BYTES && detectImageFormat(avatarBuf)) {
          store.saveCardAvatar(existingCard.id, avatarBuf);
        }
      } catch {
        // ignore invalid optional avatar
      }
    }
    if (bundle.cardTasteAnchors?.trim() && !store.getCardTasteAnchors(resolvedCardId)) {
      store.saveCardTasteAnchors(resolvedCardId, bundle.cardTasteAnchors);
    }
    if (bundle.cardPresetTasteAnchors && typeof bundle.cardPresetTasteAnchors === 'object') {
      for (const [pid, content] of Object.entries(bundle.cardPresetTasteAnchors)) {
        if (
          typeof content === 'string' &&
          content.trim() &&
          !store.getCardPresetTasteAnchors(resolvedCardId, pid)
        ) {
          store.saveCardPresetTasteAnchors(resolvedCardId, pid, content);
        }
      }
    }
  }

  const resolvedWorldbookIds: string[] = [];
  for (const wb of bundle.worldbooks || []) {
    if (!wb?.name) continue;
    const wbId = sanitizeId(wb.id || wb.name, 'wb');
    if (!store.getWorldbook(wbId)) {
      const { sourcePath: _s, ...cleanWb } = wb;
      store.saveWorldbook({ ...cleanWb, id: wbId });
    }
    resolvedWorldbookIds.push(wbId);
  }
  const activeWorldbookIds = Array.from(
    new Set([
      ...(Array.isArray(bundle.campaign.activeWorldbookIds)
        ? bundle.campaign.activeWorldbookIds
            .map((id) => sanitizeId(id, 'wb'))
            .filter((id) => Boolean(store.getWorldbook(id)))
        : []),
      ...resolvedWorldbookIds,
    ]),
  );

  let resolvedPresetId = bundle.campaign.presetId || '';
  if (bundle.preset && bundle.preset.name) {
    const targetPresetId = sanitizeId(bundle.preset.id || bundle.preset.name, 'preset');
    resolvedPresetId = targetPresetId;
    if (!store.getPreset(targetPresetId)) {
      const normalized = normalizeNativePreset(
        bundle.preset as unknown as Record<string, unknown>,
        bundle.preset.name,
      );
      const procCode =
        typeof bundle.presetProcessorCode === 'string' && bundle.presetProcessorCode.trim()
          ? bundle.presetProcessorCode
          : normalized.processorCode;
      const savedPreset = saveImportedPreset(store, normalized.preset, {
        processorCode: procCode,
      });
      resolvedPresetId = savedPreset.preset.id;
      warnings.push(...normalized.warnings, ...savedPreset.warnings);
    }
  }

  const baseId = sanitizeId(bundle.campaign.id || bundle.campaign.name, 'camp');
  const collided = Boolean(store.getCampaign(baseId));
  const campId = collided ? `${baseId}_${crypto.randomBytes(2).toString('hex')}` : baseId;
  const now = new Date().toISOString();

  const cleanBranches = (Array.isArray(bundle.branches) ? bundle.branches : [])
    .filter((b): b is CampaignBranch => Boolean(b && typeof b === 'object' && b.id))
    .map((b) => {
      const stripped = stripHostBranchFields(b);
      return {
        ...stripped,
        id: sanitizeId(stripped.id, 'br'),
        ...(stripped.parentBranchId
          ? { parentBranchId: sanitizeId(stripped.parentBranchId, 'br') }
          : {}),
      };
    });
  const validBranchIds = new Set(cleanBranches.map((b) => b.id));

  // Restore bundled CG images first so turn/campaign references only keep files that truly exist
  const restoredCgFiles = new Set<string>();
  if (bundle.cgMediaByFile && typeof bundle.cgMediaByFile === 'object') {
    const cgDir = store.campaignCgDir(campId);
    let createdCgDir = false;
    for (const [fileName, b64] of Object.entries(bundle.cgMediaByFile)) {
      if (typeof b64 !== 'string' || !b64.trim()) continue;
      try {
        const targetPath = resolveCgFilePath(store, campId, fileName);
        const buf = Buffer.from(
          b64.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, ''),
          'base64',
        );
        if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES || !detectImageFormat(buf)) {
          continue;
        }
        if (!createdCgDir) {
          fs.mkdirSync(cgDir, { recursive: true });
          createdCgDir = true;
        }
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, buf);
        fs.renameSync(tmpPath, targetPath);
        restoredCgFiles.add(path.basename(targetPath));
      } catch {
        warnings.push(`已跳过无效的 CG 附件 "${fileName}"`);
      }
    }
  }

  const cleanCampMeta = stripHostCampaignFields(bundle.campaign, validBranchIds);
  if (cleanCampMeta.personaId && !store.getPersona(cleanCampMeta.personaId)) {
    delete cleanCampMeta.personaId;
  }
  if (cleanCampMeta.cgPinnedRefAsset?.file && !restoredCgFiles.has(cleanCampMeta.cgPinnedRefAsset.file)) {
    delete cleanCampMeta.cgPinnedRefAsset;
  }

  const savedCamp = store.saveCampaign({
    ...cleanCampMeta,
    id: campId,
    name: collided ? `${bundle.campaign.name}（导入）` : bundle.campaign.name,
    cardId: resolvedCardId,
    presetId: resolvedPresetId,
    activeWorldbookIds,
    updatedAt: now,
  });

  // Write branches directly without fabricating phantom branches from meta.arcNumber
  if (cleanBranches.length > 0) {
    store.replaceBranches(campId, cleanBranches);
  }
  store.ensureBranches(campId);

  let turnCount = 0;
  for (const [arcStr, turns] of Object.entries(bundle.turnsByArc || {})) {
    const arcNum = Math.max(1, Math.floor(Number(arcStr) || 1));
    if (!Array.isArray(turns) || turns.length === 0) continue;
    const sanitizedTurns: StoryTurn[] = [];
    for (const rawTurn of turns) {
      if (!rawTurn || typeof rawTurn !== 'object') continue;
      const t = rawTurn as StoryTurn;
      const cleanAssets: TurnCgAsset[] | undefined = Array.isArray(t.cgAssets)
        ? t.cgAssets.filter(
            (a) => a && a.status === 'ready' && a.file && restoredCgFiles.has(path.basename(a.file)),
          )
        : undefined;
      const turn: StoryTurn = {
        id:
          typeof t.id === 'string' && t.id.trim()
            ? t.id.trim()
            : `turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        floor: Math.max(1, Math.floor(Number(t.floor) || sanitizedTurns.length + 1)),
        arc: arcNum,
        timestamp: typeof t.timestamp === 'string' && t.timestamp ? t.timestamp : now,
        mode: t.mode === 'chat' ? 'chat' : 'theater',
        userMessage: typeof t.userMessage === 'string' ? t.userMessage : '',
        game: typeof t.game === 'string' ? t.game : '',
        options: Array.isArray(t.options) ? t.options.map(String) : [],
        comment: typeof t.comment === 'string' ? t.comment : '',
        ...(t.commentLabel ? { commentLabel: t.commentLabel } : {}),
        ...(t.status ? { status: t.status } : {}),
        ...(t.tags ? { tags: t.tags } : {}),
        ...(t.panels ? { panels: t.panels } : {}),
        ...(t.branchId ? { branchId: sanitizeId(t.branchId, 'br') } : {}),
        ...(t.parentTurnId ? { parentTurnId: t.parentTurnId } : {}),
        ...(t.varsSnapshot ? { varsSnapshot: t.varsSnapshot } : {}),
        ...(t.amendsTurnId ? { amendsTurnId: t.amendsTurnId } : {}),
        ...(t.amendMode === 'replace' || t.amendMode === 'splice'
          ? { amendMode: t.amendMode }
          : {}),
        ...(t.amendAnchor ? { amendAnchor: t.amendAnchor } : {}),
        ...(t.amendPrefix !== undefined ? { amendPrefix: t.amendPrefix } : {}),
        ...(t.amendJoiner !== undefined ? { amendJoiner: t.amendJoiner } : {}),
        ...(t.amendInstruction ? { amendInstruction: t.amendInstruction } : {}),
        ...(typeof t.revisionNumber === 'number' && Number.isFinite(t.revisionNumber)
          ? { revisionNumber: t.revisionNumber }
          : {}),
        ...(t.starred ? { starred: true } : {}),
        ...(t.starNote ? { starNote: t.starNote } : {}),
        ...(t.folded ? { folded: true } : {}),
        ...(t.cgCue ? { cgCue: t.cgCue } : {}),
        ...(cleanAssets && cleanAssets.length > 0 ? { cgAssets: cleanAssets } : {}),
      };
      sanitizedTurns.push(turn);
      turnCount += 1;
    }
    if (sanitizedTurns.length > 0) {
      store.replaceArcTurns(campId, arcNum, sanitizedTurns);
    }
  }

  for (const [brId, vars] of Object.entries(bundle.varsByBranch || {})) {
    if (vars && typeof vars === 'object' && !Array.isArray(vars)) {
      store.saveCampaignVars(campId, vars, sanitizeId(brId, 'br'));
    }
  }
  for (const [brId, archiveMd] of Object.entries(bundle.archivesByBranch || {})) {
    if (typeof archiveMd === 'string' && archiveMd.trim()) {
      store.saveArchive(campId, archiveMd, sanitizeId(brId, 'br'));
    }
  }
  for (const [brId, tail] of Object.entries(bundle.handoffTailByBranch || {})) {
    if (Array.isArray(tail) && tail.length > 0) {
      store.saveHandoffTail(campId, tail, sanitizeId(brId, 'br'));
    }
  }
  if (typeof bundle.visualNotes === 'string' && bundle.visualNotes.trim()) {
    store.saveCampaignVisualNotes(campId, bundle.visualNotes);
  }
  if (bundle.tasteAnchors?.trim()) {
    store.saveCampaignTasteAnchors(campId, bundle.tasteAnchors);
  }
  store.saveConfig({ activeCampaignId: campId });
  return { campaign: savedCamp, turnCount, warnings };
}

// ---- Unified Browser Upload Asset Parser ----

export type UploadedAssetHintKind = 'auto' | 'card' | 'worldbook' | 'preset' | 'chat' | 'bundle';

export type ParsedUploadedAsset =
  | { kind: 'card'; card: CharacterCardData; pngBuffer?: Buffer }
  | { kind: 'worldbook'; worldbook: WorldbookData }
  | { kind: 'preset'; preset: PresetProfile; processorCode?: string; warnings?: string[] }
  | { kind: 'chat'; chat: ParsedStChat }
  | { kind: 'bundle'; bundle: AgyCampaignBundle };

const DEFAULT_THEATER_CONTRACT = [
  '【正文模式输出契约】',
  '- 直接在主对话框逐字流式输出纯净自然排版的主剧情正文，严禁输出 `<game>` / `<options>` / `<comment>` 等旧 XML 外壳标签。',
  '- 正文写完后调用 `rp_commit_turn` 提交元数据（无需重复传入 `game`），按需填写 `options` / `comment` / `tags` / `panels` / `status`。',
  '- 请把构思与推演留在原生内部思考块内，不要在正文中输出显式思考标签。',
].join('\n');

const DEFAULT_CHAT_CONTRACT = [
  '【聊天 / OOC 模式输出契约】',
  '- 当前为 OOC 自由讨论模式（用于商量剧情走向、设定调整、节奏控制或复盘）。请直接自然对话交流，不要推进剧情或调用 `rp_commit_turn`。',
].join('\n');

export function normalizeNativePreset(
  raw: Record<string, unknown>,
  fallbackName: string,
): { preset: PresetProfile; processorCode?: string; warnings: string[] } {
  const warnings: string[] = [];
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
    const { rules, droppedCount } = sanitizePostRegexList(raw.postRegex);
    if (rules.length > 0) normalized.postRegex = rules;
    if (droppedCount > 0) {
      warnings.push(`已跳过 ${droppedCount} 条无效的 postRegex 正则规则`);
    }
  }
  let processorCode: string | undefined;
  if (typeof raw.processorFile === 'string' && raw.processorFile.trim()) {
    const safeProc = sanitizeProcessorFilename(raw.processorFile);
    if (safeProc) {
      normalized.processorFile = safeProc;
      if (typeof raw.processorCode === 'string' && raw.processorCode.trim().length > 0) {
        processorCode = raw.processorCode;
      }
    } else {
      warnings.push(`已忽略非法伴生脚本文件名 "${raw.processorFile.trim()}"`);
    }
  }
  if (raw.customCss && typeof raw.customCss === 'object' && !Array.isArray(raw.customCss)) {
    normalized.customCss = raw.customCss as CustomCssBundle;
  }
  if (raw.stMeta && typeof raw.stMeta === 'object' && !Array.isArray(raw.stMeta)) {
    normalized.stMeta = raw.stMeta as Record<string, unknown>;
  }
  return {
    preset: normalized,
    ...(processorCode !== undefined ? { processorCode } : {}),
    warnings,
  };
}

function isCampaignBundleJson(obj: Record<string, unknown>): boolean {
  return obj.format === 'agytavern_campaign_bundle_v1' && Boolean(obj.campaign && typeof obj.campaign === 'object');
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
  // Never reject standard ST character_book / worldbook exports just because they carry a `description`!
  if (
    obj.spec === 'chara_card_v2' ||
    obj.spec === 'chara_card_v3' ||
    'first_mes' in obj ||
    'firstMessage' in obj
  ) {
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

function looksLikeStChatJsonl(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  try {
    const first = JSON.parse(lines[0]) as Record<string, unknown>;
    if (!first || typeof first !== 'object' || Array.isArray(first)) return false;
    if ('chat_metadata' in first || ('user_name' in first && 'character_name' in first)) return true;
    if ('mes' in first && ('is_user' in first || 'name' in first)) return true;
  } catch {
    return false;
  }
  return false;
}

/**
 * Parse a browser-uploaded (drag-and-drop / FileReader) base64 asset into a typed
 * Character Card (PNG or JSON), Worldbook (JSON), Preset (ST OpenAI or AgyTavern native JSON),
 * SillyTavern `.jsonl` chat history, or AgyTavern Campaign Bundle.
 */
export function parseUploadedBase64Asset(params: {
  filename: string;
  base64Content: string;
  hintKind?: UploadedAssetHintKind;
}): ParsedUploadedAsset {
  const hintKind: UploadedAssetHintKind = params.hintKind ?? 'auto';
  const safeFilename = path.basename(String(params.filename || 'upload').trim() || 'upload');
  const ext = path.extname(safeFilename).toLowerCase();
  const baseName = safeFilename.replace(/\.[^.]+$/, '') || 'upload';

  const cleanB64 = String(params.base64Content || '')
    .trim()
    .replace(/^data:[^,]*;base64,/i, '')
    .replace(/\s+/g, '');

  if (!cleanB64) {
    throw new Error('上传的文件内容为空');
  }

  const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estimatedBytes > MAX_UPLOAD_BYTES + 16) {
    throw new Error('文件超过 16MB 大小上限，请精简后再试');
  }

  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length === 0) {
    throw new Error('文件解码后为空');
  }
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error('文件超过 16MB 大小上限');
  }

  // 1. PNG binary check (`89 50 4E 47`)
  const isPngHeader =
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;

  if (isPngHeader) {
    if (hintKind !== 'auto' && hintKind !== 'card') {
      throw new Error(`PNG 图片只能作为「角色卡」导入（当前选择了类型 "${hintKind}"）`);
    }
    const rawCard = extractCardJsonFromPng(buf);
    const card = buildCharacterCardFromRaw(rawCard, baseName);
    return { kind: 'card', card, pngBuffer: buf };
  }

  const utf8Text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();

  // 2. SillyTavern `.jsonl` chat detection (supports .jsonl, .txt, or multi-line JSONL even with .json suffix)
  if (hintKind === 'chat' || ext === '.jsonl' || (hintKind === 'auto' && looksLikeStChatJsonl(utf8Text))) {
    return { kind: 'chat', chat: parseStChatJsonl(utf8Text, baseName) };
  }

  // 3. Single-document JSON branch
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Text);
  } catch {
    throw new Error(
      `无法识别文件「${safeFilename}」：请上传 PNG 角色卡原图、有效 JSON（卡/世界书/预设/备份包）或 SillyTavern .jsonl 聊天记录。`,
    );
  }

  if (Array.isArray(parsed)) {
    if (hintKind === 'worldbook' || hintKind === 'auto') {
      const worldbook = parseWorldbookJson(parsed, baseName);
      if (worldbook.entries.length > 0 || hintKind === 'worldbook') {
        return { kind: 'worldbook', worldbook };
      }
    }
    throw new Error(`未能识别数组格式的 JSON 文件「${safeFilename}」`);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`文件「${safeFilename}」的顶层内容不是有效的 JSON 对象`);
  }

  const obj = parsed as Record<string, unknown>;

  if (hintKind === 'bundle') {
    if (isCampaignBundleJson(obj)) {
      return { kind: 'bundle', bundle: obj as unknown as AgyCampaignBundle };
    }
    throw new Error(`「${safeFilename}」不是有效的 AgyTavern 剧目备份包`);
  }

  if (hintKind === 'preset') {
    if (isNativePresetJson(obj)) {
      const normalized = normalizeNativePreset(obj, baseName);
      return {
        kind: 'preset',
        preset: normalized.preset,
        ...(normalized.processorCode !== undefined
          ? { processorCode: normalized.processorCode }
          : {}),
        ...(normalized.warnings.length > 0 ? { warnings: normalized.warnings } : {}),
      };
    }
    if (isStPresetJson(obj)) {
      return { kind: 'preset', preset: parseStPresetJson(obj, baseName) };
    }
    throw new Error(`「${safeFilename}」不是有效的 SillyTavern 或 AgyTavern 预设 JSON`);
  }

  if (hintKind === 'worldbook') {
    if (isWorldbookJson(obj) || isRawEntryMapWorldbook(obj)) {
      return { kind: 'worldbook', worldbook: parseWorldbookJson(obj, baseName) };
    }
    throw new Error(`「${safeFilename}」不是有效的世界书 JSON`);
  }

  if (hintKind === 'card') {
    if (isExplicitCardJson(obj) || isLooseCardJson(obj)) {
      return { kind: 'card', card: buildCharacterCardFromRaw(obj, baseName) };
    }
    throw new Error(`「${safeFilename}」不是有效的角色卡 JSON`);
  }

  // Auto-detection order
  if (isCampaignBundleJson(obj)) {
    return { kind: 'bundle', bundle: obj as unknown as AgyCampaignBundle };
  }
  if (isNativePresetJson(obj)) {
    const normalized = normalizeNativePreset(obj, baseName);
    return {
      kind: 'preset',
      preset: normalized.preset,
      ...(normalized.processorCode !== undefined
        ? { processorCode: normalized.processorCode }
        : {}),
      ...(normalized.warnings.length > 0 ? { warnings: normalized.warnings } : {}),
    };
  }
  if (isStPresetJson(obj)) {
    return { kind: 'preset', preset: parseStPresetJson(obj, baseName) };
  }
  if (isExplicitCardJson(obj)) {
    return { kind: 'card', card: buildCharacterCardFromRaw(obj, baseName) };
  }
  if (isWorldbookJson(obj)) {
    return { kind: 'worldbook', worldbook: parseWorldbookJson(obj, baseName) };
  }
  if (isLooseCardJson(obj)) {
    return { kind: 'card', card: buildCharacterCardFromRaw(obj, baseName) };
  }
  if (isRawEntryMapWorldbook(obj)) {
    return { kind: 'worldbook', worldbook: parseWorldbookJson(obj, baseName) };
  }

  throw new Error(
    `无法自动识别「${safeFilename}」的资产类型，请在上方手动选择具体类型（角色卡 / 世界书 / 预设 / 聊天记录）后重试。`,
  );
}

// ---- Markdown & Clean Novel Story Exporters ----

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

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeHtmlSummary(title: string): string {
  return escapeHtml(title || '详情');
}

function stripGreetingLegacyOptions(raw: string): string {
  return String(raw || '')
    .replace(/<options\b[^>]*>[\s\S]*?<\/options>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function resolveOpeningGreeting(card: CharacterCardData | null, greetingIndex: number): string {
  if (!card) return '';
  if (greetingIndex > 0 && Array.isArray(card.alternateGreetings)) {
    const alt = card.alternateGreetings[greetingIndex - 1];
    if (typeof alt === 'string' && alt.trim()) return alt.trim();
  }
  return (card.firstMessage || '').trim();
}

/** Clean RP/meta/CoT artifacts out of prose for crisp novel reading */
export function cleanProseForNovel(raw: string): string {
  return String(raw || '')
    .replace(/<(?:think|think_nya|thinking|UpdateVariable|options|status|details|background|summary)\b[^>]*>[\s\S]*?<\/(?:think|think_nya|thinking|UpdateVariable|options|status|details|background|summary)>/gi, '')
    .replace(/<\/?(?:game|content|prose)\b[^>]*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<div\b[^>]*class=["'][^"']*(?:status|hud|bar|panel)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function exportCampaignToNovel(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  turns: StoryTurn[];
  format: 'txt' | 'md' | 'html';
  includeUserActions?: boolean;
  includeGreeting?: boolean;
  chapterSize?: number;
}): { filename: string; mimeType: string; content: string } {
  const {
    campaign,
    card,
    turns,
    format,
    includeUserActions = false,
    includeGreeting = true,
  } = params;
  const chapterSize = Math.max(1, Math.min(50, Math.floor(params.chapterSize ?? 8)));
  const userName = campaign.userName || 'User';
  const charName = card?.name || campaign.name || 'Character';
  const title = campaign.name || charName;
  const safeBase = sanitizeId(title, 'novel');

  const theaterTurns = [...turns]
    .filter((t) => t.mode !== 'chat')
    .sort((a, b) => a.arc - b.arc || a.floor - b.floor || a.timestamp.localeCompare(b.timestamp));

  interface NovelChapter {
    index: number;
    title: string;
    paragraphs: string[];
  }

  const chapters: NovelChapter[] = [];
  const greeting = includeGreeting
    ? cleanProseForNovel(
        stripGreetingLegacyOptions(
          replaceBasicMacros(resolveOpeningGreeting(card, campaign.greetingIndex), {
            user: userName,
            char: charName,
          }),
        ),
      )
    : '';
  if (greeting) {
    chapters.push({ index: 0, title: '序幕', paragraphs: greeting.split(/\n{2,}/).filter(Boolean) });
  }

  for (let i = 0; i < theaterTurns.length; i += chapterSize) {
    const slice = theaterTurns.slice(i, i + chapterSize);
    const chIdx = Math.floor(i / chapterSize) + 1;
    const hint = slice.find((t) => t.status?.location || t.status?.summary);
    const chSub = hint?.status?.location || hint?.status?.summary || '';
    const chTitle = chSub ? `第 ${chIdx} 章　${chSub.slice(0, 24)}` : `第 ${chIdx} 章`;
    const paragraphs: string[] = [];

    for (const t of slice) {
      if (includeUserActions && t.userMessage?.trim()) {
        paragraphs.push(`【${userName}】${t.userMessage.trim()}`);
      }
      const clean = cleanProseForNovel(t.game || '');
      if (clean) {
        paragraphs.push(...clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean));
      }
    }
    if (paragraphs.length > 0) {
      chapters.push({ index: chIdx, title: chTitle, paragraphs });
    }
  }

  if (format === 'txt') {
    const out: string[] = [title, `角色：${charName} · 玩家：${userName}`, '========================================', ''];
    for (const ch of chapters) {
      out.push(ch.title, '', ...ch.paragraphs.map((p) => `　　${p}`), '', '');
    }
    return {
      filename: `${safeBase}_novel.txt`,
      mimeType: 'text/plain;charset=utf-8',
      content: out.join('\n').trim() + '\n',
    };
  }

  if (format === 'md') {
    const out: string[] = [`# ${title}`, '', `> 角色：${charName} · 玩家：${userName} · 共 ${chapters.length} 节`, ''];
    if (chapters.length > 1) {
      out.push('## 目录', '');
      for (const ch of chapters) {
        out.push(`- ${ch.title}`);
      }
      out.push('', '---', '');
    }
    for (const ch of chapters) {
      out.push(`## ${ch.title}`, '');
      for (const p of ch.paragraphs) {
        out.push(p, '');
      }
      out.push('---', '');
    }
    return {
      filename: `${safeBase}_novel.md`,
      mimeType: 'text/markdown;charset=utf-8',
      content: out.join('\n').trim() + '\n',
    };
  }

  // Standalone single-file HTML e-book with built-in TOC & Warm-Paper / Ink-Dark reader toggle
  const tocHtml = chapters
    .map((ch, i) => `<a href="#ch-${i}">${escapeHtml(ch.title)}</a>`)
    .join('\n');
  const bodyHtml = chapters
    .map(
      (ch, i) =>
        `<section id="ch-${i}" class="chapter"><h2>${escapeHtml(ch.title)}</h2>\n${ch.paragraphs
          .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
          .join('\n')}</section>`,
    )
    .join('\n');

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="paper">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
  :root { --bg: #f6f1e7; --card: #fbf8f1; --fg: #2b241d; --muted: #746758; --accent: #9a6523; --border: #e4d9c8; }
  [data-theme="dark"] { --bg: #171513; --card: #211e1b; --fg: #e7dfd4; --muted: #a3998c; --accent: #d9a86c; --border: rgba(217,168,108,0.22); }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font-family: "Noto Serif SC", "Songti SC", Georgia, serif; line-height: 1.9; font-size: 17px; }
  .bar { position: sticky; top: 0; z-index: 10; display: flex; gap: 10px; align-items: center; justify-content: space-between; padding: 10px 18px; background: var(--card); border-bottom: 1px solid var(--border); font-family: system-ui, sans-serif; font-size: 13px; }
  .bar button { border: 1px solid var(--border); background: transparent; color: var(--fg); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
  .wrap { max-width: 760px; margin: 28px auto 72px; padding: 0 22px; }
  header h1 { margin: 0 0 6px; font-size: 28px; }
  header .meta { color: var(--muted); font-size: 13px; margin-bottom: 20px; }
  nav.toc { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px; margin-bottom: 32px; display: flex; flex-wrap: wrap; gap: 8px 16px; font-family: system-ui, sans-serif; font-size: 13px; }
  nav.toc a { color: var(--accent); text-decoration: none; }
  .chapter { margin-bottom: 44px; }
  .chapter h2 { font-size: 20px; border-bottom: 1px solid var(--border); padding-bottom: 6px; margin: 0 0 16px; color: var(--accent); }
  .chapter p { text-indent: 2em; margin: 0 0 14px; }
</style>
</head>
<body>
<div class="bar">
  <strong>${escapeHtml(title)}</strong>
  <div>
    <button onclick="document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'paper' : 'dark'">昼/夜切换</button>
    <button onclick="document.body.style.fontSize = Math.max(14, parseFloat(getComputedStyle(document.body).fontSize) - 1) + 'px'">A-</button>
    <button onclick="document.body.style.fontSize = Math.min(24, parseFloat(getComputedStyle(document.body).fontSize) + 1) + 'px'">A+</button>
  </div>
</div>
<main class="wrap">
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">角色：${escapeHtml(charName)} · 玩家：${escapeHtml(userName)} · 共 ${chapters.length} 节</div>
  </header>
  ${chapters.length > 1 ? `<nav class="toc">${tocHtml}</nav>` : ''}
  ${bodyHtml}
</main>
</body>
</html>`;

  return {
    filename: `${safeBase}_novel.html`,
    mimeType: 'text/html;charset=utf-8',
    content: html,
  };
}

/**
 * Export a campaign's story turns (and optional opening greeting, panels,
 * director comments, OOC chat turns, and archive appendix) to Markdown.
 */
export function exportCampaignToMarkdown(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  turns: StoryTurn[];
  archive?: string;
  includeComments?: boolean;
  includeOoc?: boolean;
  includeArchive?: boolean;
  branchLabel?: string;
}): { filename: string; markdown: string } {
  const {
    campaign,
    card,
    turns,
    archive = '',
    includeComments = true,
    includeOoc = false,
    includeArchive = true,
    branchLabel,
  } = params;

  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };

  const filteredTurns = [...turns]
    .filter((t) => includeOoc || t.mode !== 'chat')
    .sort((a, b) => a.arc - b.arc || a.floor - b.floor || a.timestamp.localeCompare(b.timestamp));

  const lines: string[] = [];
  lines.push(`# ${campaign.name}`);
  lines.push('');
  lines.push(`- **角色**：${vars.char}`);
  lines.push(`- **玩家**：${vars.user}`);
  if (branchLabel) lines.push(`- **分支**：${branchLabel}`);
  lines.push(`- **导出楼层数**：${filteredTurns.length}`);
  lines.push(`- **导出时间**：${new Date().toISOString()}`);

  const rawGreeting = resolveOpeningGreeting(card, campaign.greetingIndex);
  if (rawGreeting) {
    lines.push('');
    lines.push('---');
    lines.push('');
    lines.push('## #0 开场白');
    lines.push('');
    lines.push(stripGreetingLegacyOptions(replaceBasicMacros(rawGreeting, vars)));
  }

  let currentArc: number | null = null;
  for (const turn of filteredTurns) {
    if (turn.arc !== currentArc) {
      currentArc = turn.arc;
      lines.push('');
      lines.push('---');
      lines.push('');
      lines.push(`## 第 ${currentArc} 段`);
    }

    lines.push('');
    const oocBadge = turn.mode === 'chat' ? ' [OOC]' : '';
    const starBadge = turn.starred
      ? turn.starNote?.trim()
        ? ` ⭐（${turn.starNote.trim()}）`
        : ' ⭐'
      : '';
    lines.push(`### #${turn.floor}${oocBadge}${starBadge}`);

    const metaBadges: string[] = [];
    if (turn.status?.timeOfDay) metaBadges.push(`时间：${turn.status.timeOfDay}`);
    if (turn.status?.location) metaBadges.push(`地点：${turn.status.location}`);
    if (turn.status?.mood) metaBadges.push(`情绪：${turn.status.mood}`);
    if (turn.status?.outfit) metaBadges.push(`衣着：${turn.status.outfit}`);
    if (turn.tags && typeof turn.tags === 'object') {
      for (const [k, v] of Object.entries(turn.tags)) {
        if (v !== undefined && String(v).trim()) {
          metaBadges.push(`${k}：${String(v).trim()}`);
        }
      }
    }
    if (metaBadges.length > 0) {
      lines.push('');
      lines.push(metaBadges.map((b) => `\`${b}\``).join(' · '));
    }

    if (turn.userMessage?.trim()) {
      lines.push('');
      lines.push(formatBlockquote(turn.userMessage, vars.user));
    }

    if (turn.game?.trim()) {
      lines.push('');
      lines.push(turn.game.trim());
    }

    if (Array.isArray(turn.panels) && turn.panels.length > 0) {
      for (const panel of turn.panels) {
        if (!panel?.content?.trim()) continue;
        lines.push('');
        lines.push('<details>');
        lines.push(`<summary>${escapeHtmlSummary(panel.title)}</summary>`);
        lines.push('');
        lines.push(panel.content.trim());
        lines.push('');
        lines.push('</details>');
      }
    }

    if (includeComments && turn.comment?.trim()) {
      lines.push('');
      const label = (turn.commentLabel || '💬 导演备注').trim();
      lines.push(formatBlockquote(turn.comment, label));
    }
  }

  if (includeArchive && archive.trim()) {
    lines.push('');
    lines.push('---');
    lines.push('');
    lines.push('## 附录：活态导演档案');
    lines.push('');
    lines.push(archive.trim());
  }

  lines.push('');
  const safeName = (campaign.name || 'campaign').replace(/[\\/:*?"<>|]/g, '_').trim() || 'campaign';
  return {
    filename: `${safeName}.md`,
    markdown: lines.join('\n'),
  };
}
