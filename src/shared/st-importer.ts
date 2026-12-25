import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  CharacterCardData,
  CustomCssBundle,
  LorebookEntry,
  PostRegexRule,
  PresetModule,
  PresetProfile,
  SelectiveLogic,
  WorldbookData,
} from './types.js';
import { resolveStDataRoot, sanitizeId } from './storage.js';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function decodePngTextPayload(type: string, payload: Buffer): { keyword: string; text: string } | null {
  const sep = payload.indexOf(0);
  if (sep <= 0) return null;
  const keyword = payload.subarray(0, sep).toString('latin1').toLowerCase();

  if (type === 'tEXt') {
    return { keyword, text: payload.subarray(sep + 1).toString('latin1').trim() };
  }

  if (type === 'zTXt') {
    if (sep + 2 > payload.length) return null;
    const compressionMethod = payload[sep + 1];
    if (compressionMethod !== 0) return null;
    try {
      const inflated = zlib.inflateSync(payload.subarray(sep + 2));
      return { keyword, text: inflated.toString('utf8').trim() };
    } catch {
      return null;
    }
  }

  if (type === 'iTXt') {
    // keyword \0 compressionFlag(1) compressionMethod(1) languageTag \0 translatedKeyword \0 text
    if (sep + 3 > payload.length) return null;
    const compFlag = payload[sep + 1];
    const compMethod = payload[sep + 2];
    const langEnd = payload.indexOf(0, sep + 3);
    if (langEnd === -1) return null;
    const transEnd = payload.indexOf(0, langEnd + 1);
    if (transEnd === -1) return null;
    const textBytes = payload.subarray(transEnd + 1);
    if (compFlag === 1) {
      if (compMethod !== 0) return null;
      try {
        return { keyword, text: zlib.inflateSync(textBytes).toString('utf8').trim() };
      } catch {
        return null;
      }
    }
    return { keyword, text: textBytes.toString('utf8').trim() };
  }

  return null;
}

/**
 * Read PNG tEXt / zTXt / iTXt chunks (`ccv3` preferred over `chara`)
 * and decode SillyTavern character card JSON.
 */
export function extractCardJsonFromPng(buf: Buffer): Record<string, unknown> {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('不是有效的 PNG 图片文件（文件头校验失败）');
  }

  let offset = 8;
  let ccv3Payload = '';
  let charaPayload = '';

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('latin1');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;

    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const decoded = decodePngTextPayload(type, buf.subarray(dataStart, dataEnd));
      if (decoded) {
        if (decoded.keyword === 'ccv3' && decoded.text) ccv3Payload = decoded.text;
        else if (decoded.keyword === 'chara' && decoded.text) charaPayload = decoded.text;
      }
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }

  const rawPayload = ccv3Payload || charaPayload;
  if (!rawPayload) {
    throw new Error(
      '这张 PNG 图片不含 SillyTavern 角色卡元数据（chara / ccv3）。请确认上传的是角色卡原图，而非被微信 / QQ / Discord 压缩过的图片。',
    );
  }

  // Some iTXt cards store raw JSON directly while standard cards store base64 UTF-8 JSON
  if (rawPayload.startsWith('{')) {
    return JSON.parse(rawPayload) as Record<string, unknown>;
  }
  const decoded = Buffer.from(rawPayload.replace(/\s+/g, ''), 'base64').toString('utf8');
  return JSON.parse(decoded) as Record<string, unknown>;
}

/**
 * Strip `chara` / `ccv3` text chunks from a PNG buffer to produce a lightweight
 * pure-image avatar (prevents multi-MB embedded JSON chunks from blowing UI avatar limits).
 */
export function stripPngMetadataChunks(buf: Buffer): Buffer {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return buf;
  }
  const kept: Buffer[] = [PNG_SIG];
  let offset = 8;
  let strippedAny = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('latin1');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > buf.length) return buf;

    let strip = false;
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const payload = buf.subarray(dataStart, dataEnd);
      const sep = payload.indexOf(0);
      if (sep > 0) {
        const kw = payload.subarray(0, sep).toString('latin1').toLowerCase();
        if (kw === 'chara' || kw === 'ccv3') {
          strip = true;
          strippedAny = true;
        }
      }
    }
    if (!strip) {
      kept.push(buf.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === 'IEND') break;
  }
  return strippedAny ? Buffer.concat(kept) : buf;
}

function normalizePosition(rawPos: unknown): 'before_char' | 'after_char' | 'in_chat' {
  if (rawPos === 0 || rawPos === 'before_char') return 'before_char';
  if (rawPos === 1 || rawPos === 'after_char') return 'after_char';
  return 'in_chat';
}

function normalizeSelectiveLogic(raw: unknown): SelectiveLogic | undefined {
  if (raw === 0 || raw === '0') return 'and_any';
  if (raw === 1 || raw === '1') return 'not_all';
  if (raw === 2 || raw === '2') return 'not_any';
  if (raw === 3 || raw === '3') return 'and_all';
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'and_any' || norm === 'not_all' || norm === 'not_any' || norm === 'and_all') {
      return norm;
    }
  }
  return undefined;
}

function parseOptionalBoolean(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined;
}

function parseOptionalNonNegInt(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
  }
  return undefined;
}

const KNOWN_LORE_KEYS = new Set([
  'uid',
  'id',
  'comment',
  'name',
  'content',
  'keys',
  'key',
  'secondary_keys',
  'secondaryKeys',
  'keysecondary',
  'constant',
  'enabled',
  'disable',
  'selective',
  'selectiveLogic',
  'selective_logic',
  'case_sensitive',
  'caseSensitive',
  'match_whole_words',
  'matchWholeWords',
  'scan_depth',
  'scanDepth',
  'prevent_recursion',
  'preventRecursion',
  'exclude_recursion',
  'excludeRecursion',
  'insertion_order',
  'order',
  'position',
  'depth',
  'use_regex',
  'useRegex',
  'extensions',
]);

export function parseLoreEntries(rawEntries: unknown): LorebookEntry[] {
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
      const selectiveLogic = normalizeSelectiveLogic(
        ext.selectiveLogic ?? ext.selective_logic ?? e.selectiveLogic ?? e.selective_logic,
      );
      const caseSensitive = parseOptionalBoolean(
        ext.case_sensitive ?? ext.caseSensitive ?? e.case_sensitive ?? e.caseSensitive,
      );
      const matchWholeWords = parseOptionalBoolean(
        ext.match_whole_words ?? ext.matchWholeWords ?? e.match_whole_words ?? e.matchWholeWords,
      );
      const scanDepth = parseOptionalNonNegInt(
        ext.scan_depth ?? ext.scanDepth ?? e.scan_depth ?? e.scanDepth,
      );
      const preventRecursion = Boolean(
        ext.prevent_recursion ?? ext.preventRecursion ?? e.prevent_recursion ?? e.preventRecursion,
      );
      const excludeRecursion = Boolean(
        ext.exclude_recursion ?? ext.excludeRecursion ?? e.exclude_recursion ?? e.excludeRecursion,
      );

      // Preserve extra ST fields losslessly for round-trip export
      const stExtra: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(e)) {
        if (!KNOWN_LORE_KEYS.has(k) && v !== undefined) {
          stExtra[k] = v;
        }
      }
      if (Object.keys(ext).length > 0) {
        stExtra._extensions = ext;
      }

      return {
        uid: String(e.uid ?? e.id ?? idx),
        comment: String(e.comment ?? e.name ?? `Entry ${idx + 1}`).trim(),
        content: String(e.content ?? '').trim(),
        keys: keys.map((k) => k.trim()).filter(Boolean),
        secondaryKeys: secondaryKeys.map((k) => k.trim()).filter(Boolean),
        constant: Boolean(e.constant),
        enabled,
        selective: Boolean(e.selective),
        ...(selectiveLogic !== undefined ? { selectiveLogic } : {}),
        ...(caseSensitive !== undefined ? { caseSensitive } : {}),
        ...(matchWholeWords !== undefined ? { matchWholeWords } : {}),
        ...(scanDepth !== undefined ? { scanDepth } : {}),
        ...(preventRecursion ? { preventRecursion: true } : {}),
        ...(excludeRecursion ? { excludeRecursion: true } : {}),
        order: Number(e.insertion_order ?? e.order ?? 100),
        position: normalizePosition(ext.position ?? e.position),
        depth: Number(ext.depth ?? e.depth ?? 4),
        useRegex: Boolean(e.use_regex ?? e.useRegex ?? ext.use_regex ?? ext.useRegex ?? false),
        ...(Object.keys(stExtra).length > 0 ? { stExtra } : {}),
      };
    })
    .filter((e) => e.content.length > 0);
}

/**
 * Parse SillyTavern `extensions.regex_scripts` entries into safe display-side
 * `PostRegexRule[]`. Skips disabled scripts, prompt-only scripts, and invalid regexes.
 */
export function extractSafeDisplayRegexScripts(extensions: unknown): PostRegexRule[] {
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return [];
  const rawScripts = (extensions as Record<string, unknown>).regex_scripts;
  if (!Array.isArray(rawScripts)) return [];

  const rules: PostRegexRule[] = [];
  for (const item of rawScripts) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.disabled === true) continue;
    if (rec.promptOnly === true) continue;

    // Placement: in ST, 2 = AI Output (display/markdown). If placement is present and excludes 2, skip.
    if (Array.isArray(rec.placement) && rec.placement.length > 0) {
      const nums = rec.placement.map(Number);
      if (!nums.includes(2)) continue;
    }

    const rawFind = typeof rec.findRegex === 'string' ? rec.findRegex.trim() : '';
    if (!rawFind) continue;

    let pattern = rawFind;
    let flags = 'g';
    const slashMatch = rawFind.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
    if (slashMatch) {
      pattern = slashMatch[1];
      flags = slashMatch[2] || 'g';
    }
    if (!flags.includes('g')) flags += 'g';

    // Validate regex compilation before accepting
    try {
      new RegExp(pattern, flags);
    } catch {
      continue;
    }

    const replacement = typeof rec.replaceString === 'string' ? rec.replaceString : '';
    const scriptName = typeof rec.scriptName === 'string' ? rec.scriptName.trim() : undefined;
    // Skip pure ST front-end HTML wrappers that inject <script> tags
    if (/<script\b/i.test(replacement)) continue;

    rules.push({
      ...(scriptName ? { name: scriptName } : {}),
      pattern,
      flags,
      replacement,
      target: 'game',
    });
  }
  return rules;
}

function normalizeCustomCssBundle(raw: unknown): CustomCssBundle | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const shared = typeof rec.shared === 'string' && rec.shared.trim() ? rec.shared : undefined;
  const sidebar = typeof rec.sidebar === 'string' && rec.sidebar.trim() ? rec.sidebar : undefined;
  const turnBar = typeof rec.turnBar === 'string' && rec.turnBar.trim() ? rec.turnBar : undefined;
  if (!shared && !sidebar && !turnBar) return undefined;
  return {
    ...(shared ? { shared } : {}),
    ...(sidebar ? { sidebar } : {}),
    ...(turnBar ? { turnBar } : {}),
  };
}

export function buildCharacterCardFromRaw(
  raw: Record<string, unknown>,
  fallbackName: string,
): CharacterCardData {
  const data = (
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : raw
  ) as Record<string, unknown>;
  const name = String(data.name ?? raw.name ?? fallbackName).trim() || fallbackName;

  const charBook =
    data.character_book && typeof data.character_book === 'object' && !Array.isArray(data.character_book)
      ? (data.character_book as Record<string, unknown>)
      : undefined;
  const embeddedLorebook = charBook?.entries
    ? parseLoreEntries(charBook.entries)
    : Array.isArray(data.embeddedLorebook)
      ? parseLoreEntries(data.embeddedLorebook)
      : undefined;

  const rawAltGreetings = data.alternate_greetings ?? data.alternateGreetings;
  const alternateGreetings = Array.isArray(rawAltGreetings)
    ? rawAltGreetings.map(String).filter((s) => s.trim().length > 0)
    : [];

  const extensions =
    data.extensions && typeof data.extensions === 'object' && !Array.isArray(data.extensions)
      ? (data.extensions as Record<string, unknown>)
      : undefined;
  const agyExt =
    extensions?.agytavern && typeof extensions.agytavern === 'object'
      ? (extensions.agytavern as Record<string, unknown>)
      : undefined;

  const customCss =
    normalizeCustomCssBundle(data.customCss) ?? normalizeCustomCssBundle(agyExt?.customCss);

  const importedPostRegex = Array.isArray(data.postRegex)
    ? (data.postRegex as PostRegexRule[])
    : Array.isArray(agyExt?.postRegex)
      ? (agyExt.postRegex as PostRegexRule[])
      : extensions?.regex_scripts
        ? extractSafeDisplayRegexScripts(extensions)
        : Array.isArray(data.regex_scripts)
          ? extractSafeDisplayRegexScripts({ regex_scripts: data.regex_scripts })
          : [];

  // Preserve lossless ST V2/V3 metadata for round-trip export & Studio Agent inspection
  const stMeta: Record<string, unknown> =
    data.stMeta && typeof data.stMeta === 'object' && !Array.isArray(data.stMeta)
      ? { ...(data.stMeta as Record<string, unknown>) }
      : {};
  if (typeof data.creator === 'string' && data.creator) stMeta.creator = data.creator;
  if (typeof data.character_version === 'string' && data.character_version) {
    stMeta.character_version = data.character_version;
  }
  if (typeof data.nickname === 'string' && data.nickname) stMeta.nickname = data.nickname;
  if (Array.isArray(data.group_only_greetings) && data.group_only_greetings.length > 0) {
    stMeta.group_only_greetings = data.group_only_greetings;
  }
  if (Array.isArray(data.assets) && data.assets.length > 0) {
    stMeta.assets = data.assets;
  }
  if (extensions && Object.keys(extensions).length > 0) {
    stMeta.extensions = extensions;
  }
  if (charBook) {
    const bookMeta: Record<string, unknown> = {};
    for (const k of ['name', 'description', 'scan_depth', 'token_budget', 'recursive_scanning', 'extensions']) {
      if (charBook[k] !== undefined) bookMeta[k] = charBook[k];
    }
    if (Object.keys(bookMeta).length > 0) stMeta.characterBookMeta = bookMeta;
  }

  return {
    id: sanitizeId(String(data.id ?? agyExt?.id ?? name), 'card'),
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
    ...(importedPostRegex.length > 0 ? { postRegex: importedPostRegex } : {}),
    ...(customCss ? { customCss } : {}),
    ...(Object.keys(stMeta).length > 0 ? { stMeta } : {}),
    importedAt: new Date().toISOString(),
  };
}

export function parseCharacterCardBuffer(buf: Buffer, filename: string): CharacterCardData {
  const ext = path.extname(filename).toLowerCase();
  const isPng = ext === '.png' || (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG));
  const raw = isPng
    ? extractCardJsonFromPng(buf)
    : (JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>);
  return buildCharacterCardFromRaw(raw, path.basename(filename, ext));
}

export function parseCharacterCardFile(filePath: string): CharacterCardData {
  return {
    ...parseCharacterCardBuffer(fs.readFileSync(filePath), path.basename(filePath)),
    sourcePath: filePath,
  };
}

export function parseWorldbookJson(
  raw: unknown,
  fallbackName: string,
): WorldbookData {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const name =
    (typeof obj?.name === 'string' && obj.name.trim() ? obj.name.trim() : fallbackName.trim()) ||
    'Worldbook';
  const description =
    typeof obj?.description === 'string' && obj.description.trim()
      ? obj.description.trim()
      : undefined;

  const stMeta: Record<string, unknown> = {};
  if (obj) {
    for (const k of ['scan_depth', 'token_budget', 'recursive_scanning', 'extensions']) {
      if (obj[k] !== undefined) stMeta[k] = obj[k];
    }
  }

  return {
    id: sanitizeId(String(obj?.id ?? name), 'wb'),
    name,
    ...(description ? { description } : {}),
    importedAt: new Date().toISOString(),
    entries: parseLoreEntries(obj && 'entries' in obj ? obj.entries : raw),
    ...(Object.keys(stMeta).length > 0 ? { stMeta } : {}),
  };
}

export function parseWorldbookFile(filePath: string): WorldbookData {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
  const fallbackName = path.basename(filePath, path.extname(filePath));
  return {
    ...parseWorldbookJson(raw, fallbackName),
    sourcePath: filePath,
  };
}

/**
 * Strip SillyTavern/SPreset transport macros & comments while preserving
 * stylistic, characterization, thinking-step, and formatting directives.
 */
export function cleanStPresetText(raw: string): string {
  let text = String(raw || '');

  // 1. Remove ST comment macros {{// ... }}
  text = text.replace(/\{\{\/\/[\s\S]*?\}\}/g, '');

  // 2. Convert registerThinkingStep macros into readable native-thinking steps
  const thinkingSteps: Array<{ order: number; label: string }> = [];
  text = text.replace(/<<<\|catgodml\|registerThinkingStep:([\s\S]*?)>>>/gi, (_m, body: string) => {
    const trimmed = String(body || '').trim();
    if (!trimmed) return '';
    const match = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*:\s*([\s\S]+)$/);
    if (match) {
      const order = Number(match[1]);
      const rest = match[2].trim();
      const idx = thinkingSteps.length;
      thinkingSteps.push({ order, label: rest });
      return `__THINK_STEP_${idx}__`;
    }
    const idx = thinkingSteps.length;
    thinkingSteps.push({ order: 100, label: trimmed });
    return `__THINK_STEP_${idx}__`;
  });

  if (thinkingSteps.length > 0) {
    const sorted = [...thinkingSteps].sort((a, b) => a.order - b.order);
    const orderedBlock = sorted
      .map((s) => `- [内部思考步骤 #${s.order}] ${s.label}`)
      .join('\n');
    let placed = false;
    text = text.replace(/__THINK_STEP_\d+__/g, () => {
      if (placed) return '';
      placed = true;
      return orderedBlock;
    });
  }

  return text
    // 3. Remove remaining ST/SPreset control macros <<<|catgodml|...>>>
    .replace(/<<<\|catgodml\|[\s\S]*?>>>/gi, '')
    // 4. Remove SPreset / transport markers
    .replace(/\{\{trim\}\}/gi, '')
    .replace(/<\|(?:sep|merge)\|>/gi, '')
    .replace(/<｜(?:Assistant|User)｜>/gi, '')
    .replace(/SPECIAL INSTRUCTION:\s*Do not think silently[^\n]*/gi, '')
    .replace(/<run_tool_replacement>/gi, '')
    // 5. Adapt legacy ST-only tool & explicit thinking tag mentions to AGY native flow
    .replace(/`?soliumbra_reply`?/gi, '`rp_commit_turn`')
    .replace(/<think_nya>\.\.\.<\/think_nya>/gi, '原生内部思考块')
    .replace(/<\/?think_nya~?>/gi, '')
    // 6. Strip dangling ST template footer if present at end of opening persona module
    .replace(/\n*---\s*\n<\{\{user\}\}>\s*\n以下是\{\{user\}\}的设定[：:]?\s*$/i, '')
    // 7. Clean legacy explicit reset/adversarial markers that trigger server errors
    .replace(/\[Reset Role\]/gi, '')
    .replace(/Two models take turns to respond\./gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const SKIP_PRESET_ENTRY_RE =
  /SPreset配置|免责声明|自定义宏教程|token重定义|上下文构造|^别关$|^【别关】$|^char$|^\/char$|继续游戏|^----.*----$|其它格式|用户角色|^<\/?(?:user|char|character|info|order|scenario|persona|world|history)>$/i;

function extractMacroCategory(rawContent: string): string | null {
  const m = String(rawContent || '').match(/<<<\|catgodml\|(?:menu|radio):([^:>]+):/i);
  return m ? m[1].trim() : null;
}

function extractRadioGroup(rawContent: string, name?: string): string | undefined {
  const m = String(rawContent || '').match(/<<<\|catgodml\|radio:([^:>]+):/i);
  if (m) return m[1].trim();
  if (name) {
    const nm = name.match(/^([^|｜]{2,20}?)(?:（选一）|\(选一\))?\s*[|｜]\s*.+$/);
    if (nm && /选一|文风|风格|视角|人称|篇幅|字数|转述|破限|模式/i.test(nm[1])) {
      return nm[1].replace(/(?:（选一）|\(选一\))$/g, '').trim();
    }
  }
  return undefined;
}

function classifyModuleCategory(name: string, rawContent: string): string {
  const macroCat = extractMacroCategory(rawContent);
  if (macroCat) return macroCat;
  if (/召唤术/.test(name)) return '导演人设与破限';
  if (/思考步骤|思维链/.test(name)) return '深度思考';
  if (/情绪|活人感|防媚|防全知|人设/.test(name)) return '角色与人设';
  if (/涩涩|nsfw|防发情|ASMR/i.test(name)) return '亲密与节奏';
  if (/文风|字数|写作|人称|防投石/.test(name)) return '文风与篇幅';
  if (/历史|回顾|记忆/.test(name)) return '连贯与记忆';
  if (/game|选项|留言|格式|总结/.test(name)) return '输出格式';
  return '其他规则';
}

export function parseStPresetJson(
  raw: Record<string, unknown>,
  fallbackName: string,
): PresetProfile {
  const name =
    (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName.trim()) ||
    'Preset';
  const prompts = Array.isArray(raw.prompts)
    ? (raw.prompts as Array<Record<string, unknown>>)
    : [];
  const promptMap = new Map<string, Record<string, unknown>>();
  for (const p of prompts) {
    if (typeof p.identifier === 'string') promptMap.set(p.identifier, p);
  }

  const promptOrders = Array.isArray(raw.prompt_order)
    ? (raw.prompt_order as Array<{ character_id?: number | string; order?: Array<{ identifier: string; enabled?: boolean }> }>)
    : [];
  const activeOrder =
    promptOrders.find((o) => Number(o.character_id) === 100001)?.order ??
    promptOrders.find((o) => Number(o.character_id) === 100000)?.order ??
    promptOrders[promptOrders.length - 1]?.order ??
    [];

  const modules: PresetModule[] = [];
  const usedIds = new Set<string>();
  let seenChatHistory = false;

  for (const item of activeOrder) {
    if (item.identifier === 'chatHistory') {
      seenChatHistory = true;
      continue;
    }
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

    const radioGroup = extractRadioGroup(rawContent, pName);

    modules.push({
      id: modId,
      name: pName,
      category: classifyModuleCategory(pName, rawContent),
      content: cleaned,
      enabled: Boolean(item.enabled),
      placement: seenChatHistory ? 'tail' : 'system',
      ...(radioGroup ? { radioGroup } : {}),
    });
  }

  const hasOptionsMod = modules.some((m) => /行动选项|options/i.test(m.name));
  const hasCatCommentMod = modules.some((m) => /猫猫留言/.test(m.name));
  const hasCommentMod = hasCatCommentMod || modules.some((m) => /留言|comment/i.test(m.name));

  const theaterLines: string[] = [
    '【正文模式输出契约】',
    '- 直接在主对话框逐字流式输出纯净自然排版的主剧情正文，严禁输出 `<game>` / `<options>` / `<comment>` 等旧 XML 外壳标签。',
    '- 正文写完后调用 `rp_commit_turn` 提交元数据（无需重复传入 `game`），可按需填写 `tags`（顶部状态键值对）或 `panels`（结构化/折叠板块，如状态栏、场记卡、内心话、背景动态等）。',
  ];
  if (hasOptionsMod) {
    theaterLines.push('- 当激活了行动选项模块时，将选项数组写入 `options` 字段（无需选项时留空）。');
  } else {
    theaterLines.push('- 如需提供快捷行动选项，可写入 `options` 数组；不需要则留空。');
  }
  if (hasCommentMod) {
    theaterLines.push(
      hasCatCommentMod
        ? '- 当激活了留言模块时，将简短互动留言写入 `comment` 字段（未启用则留空）。'
        : '- 如需附带简短场外备注/留言，可写入 `comment` 字段；不需要则留空。',
    );
  }
  theaterLines.push('- 请把构思与推演留在原生内部思考块内，不要在正文中输出显式思考标签。');

  const defaultChatContract = [
    '【聊天 / OOC 模式输出契约】',
    '- 当前为 OOC 自由讨论模式（用于商量剧情走向、设定调整、节奏控制或复盘）。请直接自然对话交流，不要推进剧情或调用 `rp_commit_turn`。',
  ].join('\n');

  // Inspect per-module so <details><summary> inside one module never hides standalone <summary> in another!
  const postExtractTags: NonNullable<PresetProfile['postExtractTags']> = [];
  const hasDetailsMod = modules.some((m) => /<details\b/i.test(m.content));
  const hasStandaloneSummaryMod = modules.some(
    (m) => /<summary\b/i.test(m.content) && !/<details\b[\s\S]*?<summary\b/i.test(m.content),
  );
  const hasBackgroundMod = modules.some((m) => /<background\b/i.test(m.content));
  const hasStatusMod = modules.some((m) => /<status\b/i.test(m.content));

  if (hasDetailsMod) {
    postExtractTags.push({
      tag: 'details',
      title: '折叠详情',
      collapsible: true,
      defaultCollapsed: true,
      stripFromGame: true,
    });
  }
  if (hasStandaloneSummaryMod) {
    postExtractTags.push({
      tag: 'summary',
      title: '场记小总结',
      collapsible: true,
      defaultCollapsed: true,
      stripFromGame: true,
    });
  }
  if (hasBackgroundMod) {
    postExtractTags.push({
      tag: 'background',
      title: '背景 NPC 独立发展',
      collapsible: true,
      defaultCollapsed: true,
      stripFromGame: true,
    });
  }
  if (hasStatusMod) {
    postExtractTags.push({
      tag: 'status',
      title: '状态栏',
      collapsible: true,
      defaultCollapsed: false,
      stripFromGame: true,
    });
  }

  const importedPostRegex = extractSafeDisplayRegexScripts(raw.extensions);
  const stMeta: Record<string, unknown> = {};
  if (raw.extensions && typeof raw.extensions === 'object') {
    stMeta.extensionKeys = Object.keys(raw.extensions as Record<string, unknown>);
  }
  for (const k of ['temperature', 'top_p', 'top_k', 'openai_max_tokens', 'openai_max_context']) {
    if (typeof raw[k] === 'number') stMeta[k] = raw[k];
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
    outputContractTheater: theaterLines.join('\n'),
    outputContractChat: defaultChatContract,
    ...(hasCatCommentMod ? { commentLabel: '🐾 导演 / 猫猫留言' } : {}),
    ...(postExtractTags.length > 0 ? { postExtractTags } : {}),
    ...(importedPostRegex.length > 0 ? { postRegex: importedPostRegex } : {}),
    ...(Object.keys(stMeta).length > 0 ? { stMeta } : {}),
  };
}

export function parseStPresetFile(filePath: string): PresetProfile {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
  const fallbackName = path.basename(filePath, path.extname(filePath)).trim();
  return {
    ...parseStPresetJson(raw, fallbackName),
    sourcePath: filePath,
  };
}

export interface StCatalog {
  stRoot: string | null;
  cards: Array<{ name: string; relPath: string; fullPath: string }>;
  worldbooks: Array<{ name: string; relPath: string; fullPath: string }>;
  presets: Array<{ name: string; relPath: string; fullPath: string }>;
  chats: Array<{ name: string; characterDir: string; relPath: string; fullPath: string }>;
}

/** Safely scan mounted SillyTavern user directory (read-only), including chats subdirectories (.jsonl) */
export function scanStCatalog(customRoot?: string | null): StCatalog {
  const root = customRoot !== undefined ? customRoot : resolveStDataRoot();
  if (!root || !fs.existsSync(root)) {
    return { stRoot: null, cards: [], worldbooks: [], presets: [], chats: [] };
  }

  const listDir = (subDir: string, exts: string[]) => {
    const dir = path.join(root, subDir);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => exts.includes(path.extname(f).toLowerCase()))
      .sort((a, b) => a.localeCompare(b))
      .map((f) => ({
        name: f,
        relPath: path.join(subDir, f),
        fullPath: path.join(dir, f),
      }));
  };

  const chats: Array<{ name: string; characterDir: string; relPath: string; fullPath: string }> = [];
  const chatsDir = path.join(root, 'chats');
  if (fs.existsSync(chatsDir)) {
    try {
      for (const entry of fs.readdirSync(chatsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const charChatDir = path.join(chatsDir, entry.name);
        for (const f of fs.readdirSync(charChatDir)) {
          if (path.extname(f).toLowerCase() !== '.jsonl') continue;
          chats.push({
            name: f,
            characterDir: entry.name,
            relPath: path.join('chats', entry.name, f),
            fullPath: path.join(charChatDir, f),
          });
        }
      }
      chats.sort((a, b) =>
        `${a.characterDir}/${a.name}`.localeCompare(`${b.characterDir}/${b.name}`),
      );
    } catch {
      // ignore unreadable chats dir
    }
  }

  return {
    stRoot: root,
    cards: listDir('characters', ['.png', '.json']),
    worldbooks: listDir('worlds', ['.json']),
    presets: listDir('OpenAI Settings', ['.json']),
    chats,
  };
}

export function resolveSafeStFile(relPath: string, customRoot?: string | null): string {
  const root = customRoot !== undefined ? customRoot : resolveStDataRoot();
  if (!root) throw new Error('未检测到 SillyTavern 数据目录（可通过拖拽上传直接导入文件）');
  const resolved = path.resolve(root, relPath);
  const rel =
    process.platform === 'win32'
      ? path.relative(path.resolve(root).toLowerCase(), resolved.toLowerCase())
      : path.relative(path.resolve(root), resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`非法路径越界：${relPath}`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`未找到 SillyTavern 文件：${relPath}`);
  }
  return resolved;
}
