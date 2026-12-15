import fs from 'node:fs';
import path from 'node:path';
import type {
  CharacterCardData,
  LorebookEntry,
  PresetModule,
  PresetProfile,
  WorldbookData,
} from './types.js';
import { resolveStDataRoot, sanitizeId } from './storage.js';

/** Read PNG tEXt chunks (`ccv3` preferred over `chara`) and decode SillyTavern card JSON */
export function extractCardJsonFromPng(buf: Buffer): Record<string, unknown> {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG file header');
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

    if (type === 'tEXt') {
      const chunk = buf.subarray(dataStart, dataEnd);
      const sep = chunk.indexOf(0);
      if (sep > 0) {
        const keyword = chunk.subarray(0, sep).toString('latin1').toLowerCase();
        const text = chunk.subarray(sep + 1).toString('latin1').trim();
        if (keyword === 'ccv3') ccv3Payload = text;
        else if (keyword === 'chara') charaPayload = text;
      }
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }

  const rawB64 = ccv3Payload || charaPayload;
  if (!rawB64) {
    throw new Error('PNG does not contain SillyTavern ccv3/chara metadata');
  }
  const decoded = Buffer.from(rawB64, 'base64').toString('utf8');
  return JSON.parse(decoded) as Record<string, unknown>;
}

function normalizePosition(rawPos: unknown): 'before_char' | 'after_char' | 'in_chat' {
  if (rawPos === 0 || rawPos === 'before_char') return 'before_char';
  if (rawPos === 1 || rawPos === 'after_char') return 'after_char';
  return 'in_chat';
}

function parseLoreEntries(rawEntries: unknown): LorebookEntry[] {
  const list: Record<string, unknown>[] = Array.isArray(rawEntries)
    ? (rawEntries as Record<string, unknown>[])
    : rawEntries && typeof rawEntries === 'object'
      ? Object.values(rawEntries as Record<string, Record<string, unknown>>)
      : [];

  return list
    .map((e, idx): LorebookEntry => {
      const keys = Array.isArray(e.keys)
        ? e.keys.map(String)
        : Array.isArray(e.key)
          ? e.key.map(String)
          : [];
      const secondaryKeys = Array.isArray(e.secondary_keys)
        ? e.secondary_keys.map(String)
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
      return {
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
        useRegex: Boolean(e.use_regex ?? ext.use_regex ?? false),
      };
    })
    .filter((e) => e.content.length > 0);
}

export function parseCharacterCardFile(filePath: string): CharacterCardData {
  const ext = path.extname(filePath).toLowerCase();
  const raw =
    ext === '.png'
      ? extractCardJsonFromPng(fs.readFileSync(filePath))
      : (JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>);

  const data = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<
    string,
    unknown
  >;
  const name = String(data.name ?? path.basename(filePath, ext)).trim();
  const charBook = data.character_book as Record<string, unknown> | undefined;
  const embeddedLorebook = charBook?.entries ? parseLoreEntries(charBook.entries) : undefined;

  return {
    id: sanitizeId(name, 'card'),
    name,
    description: String(data.description ?? '').trim(),
    personality: String(data.personality ?? '').trim(),
    scenario: String(data.scenario ?? '').trim(),
    firstMessage: String(data.first_mes ?? data.firstMessage ?? '').trim(),
    alternateGreetings: Array.isArray(data.alternate_greetings)
      ? data.alternate_greetings.map(String).filter((s) => s.trim().length > 0)
      : [],
    messageExample: String(data.mes_example ?? data.messageExample ?? '').trim(),
    systemPrompt: String(data.system_prompt ?? '').trim(),
    postHistoryInstructions: String(data.post_history_instructions ?? '').trim(),
    creatorNotes: String(data.creator_notes ?? '').trim(),
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    embeddedLorebook,
    sourcePath: filePath,
    importedAt: new Date().toISOString(),
  };
}

export function parseWorldbookFile(filePath: string): WorldbookData {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  const name = String(raw.name ?? path.basename(filePath, path.extname(filePath))).trim();
  return {
    id: sanitizeId(name, 'wb'),
    name,
    sourcePath: filePath,
    importedAt: new Date().toISOString(),
    entries: parseLoreEntries(raw.entries ?? raw),
  };
}

/**
 * Strip SillyTavern/SPreset transport macros & comments while preserving
 * the actual stylistic, characterization, and formatting directives.
 */
export function cleanStPresetText(raw: string): string {
  return String(raw || '')
    // Remove ST comment macros {{// ... }}
    .replace(/\{\{\/\/[\s\S]*?\}\}/g, '')
    // Remove catgodml macros <<<|catgodml|...>>>
    .replace(/<<<\|catgodml\|[\s\S]*?>>>/gi, '')
    // Remove SPreset / transport markers
    .replace(/\{\{trim\}\}/gi, '')
    .replace(/<\|(?:sep|merge)\|>/gi, '')
    .replace(/<run_tool_replacement>/gi, '')
    // Clean legacy explicit reset/adversarial markers that trigger AGY server errors
    .replace(/\[Reset Role\]/gi, '')
    .replace(/Two models take turns to respond\./gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const SKIP_PRESET_ENTRY_RE =
  /免责声明|token重定义|召唤术|上下文构造|^别关$|^【别关】$|^char$|^\/char$|继续游戏|^----.*----$|其它格式|大思考步骤|用户角色/i;

function classifyModuleCategory(name: string): string {
  if (/情绪|活人感|防媚|防全知|人设/.test(name)) return '角色与人设';
  if (/涩涩|nsfw|防发情|ASMR/i.test(name)) return '亲密与节奏';
  if (/文风|字数|写作/.test(name)) return '文风与篇幅';
  if (/历史|回顾|记忆/.test(name)) return '连贯与记忆';
  if (/game|选项|留言|格式/.test(name)) return '输出格式';
  return '其他规则';
}

export function parseStPresetFile(filePath: string): PresetProfile {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  const name = path.basename(filePath, path.extname(filePath)).trim();
  const prompts = Array.isArray(raw.prompts)
    ? (raw.prompts as Array<Record<string, unknown>>)
    : [];
  const promptMap = new Map<string, Record<string, unknown>>();
  for (const p of prompts) {
    if (typeof p.identifier === 'string') promptMap.set(p.identifier, p);
  }

  const promptOrders = Array.isArray(raw.prompt_order)
    ? (raw.prompt_order as Array<{ order?: Array<{ identifier: string; enabled?: boolean }> }>)
    : [];
  const activeOrder = promptOrders[promptOrders.length - 1]?.order ?? [];

  const modules: PresetModule[] = [];
  let seenChatHistory = false;

  for (const item of activeOrder) {
    if (item.identifier === 'chatHistory') {
      seenChatHistory = true;
      continue;
    }
    if (!item.enabled) continue;
    const p = promptMap.get(item.identifier);
    if (!p) continue;
    const pName = String(p.name ?? item.identifier).trim();
    if (SKIP_PRESET_ENTRY_RE.test(pName)) continue;

    const cleaned = cleanStPresetText(String(p.content ?? ''));
    if (!cleaned || cleaned.length < 4) continue;
    // Skip dialogue-transition scaffolding lines like "|小猫之神|..."
    if (/^\|[^|]+\|/.test(cleaned) && cleaned.length < 80) continue;

    // Place all reusable style/persona/format specs in `system` (injected ONCE at SessionStart
    // for 100% prefix caching without per-turn trajectory bloat).
    modules.push({
      id: sanitizeId(pName, 'mod'),
      name: pName,
      category: classifyModuleCategory(pName),
      content: cleaned,
      enabled: true,
      placement: 'system',
    });
  }

  const defaultTheaterContract = [
    '【剧场模式输出契约】',
    '- 正文写入 `rp_commit_turn` 的 `game` 字段（纯净剧情正文；若角色卡或世界书要求纯文本状态栏，可紧跟正文末尾保留）。',
    '- 给出 3 条紧贴剧情、风格各异、带 emoji 前缀的行动选项写入 `options` 数组。',
    '- 在 `comment` 字段写一段简短的导演/猫猫悄悄话（对剧情或角色心境的互动吐槽）。',
    '- 请把思考留在原生 Thinking 块内，不要在 `game` 正文中输出 `<think_nya>` 等显式思考标签。',
  ].join('\n');

  const defaultChatContract = [
    '【聊天 / OOC 模式输出契约】',
    '- 当前为导演/搭档 OOC 自由讨论模式（用于商量剧情走向、设定调整或复盘）。',
    '- 可以直接自然对话交流，或按需将关键讨论通过 `rp_commit_turn`（`mode: "chat"`, `comment: ""`, `options: []`）记入楼层。',
  ].join('\n');

  return {
    id: sanitizeId(name, 'preset'),
    name,
    sourcePath: filePath,
    importedAt: new Date().toISOString(),
    personaRolePrompt: [
      '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
      '请严格以本会话提供的角色设定、世界观资料、6 维活态导演档案、近期剧情和下方激活的写作规则为准进行创作。',
      '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
    ].join('\n'),
    modules,
    outputContractTheater: defaultTheaterContract,
    outputContractChat: defaultChatContract,
  };
}

export interface StCatalog {
  stRoot: string | null;
  cards: Array<{ name: string; relPath: string; fullPath: string }>;
  worldbooks: Array<{ name: string; relPath: string; fullPath: string }>;
  presets: Array<{ name: string; relPath: string; fullPath: string }>;
}

/** Safely scan mounted SillyTavern user directory (read-only) */
export function scanStCatalog(customRoot?: string | null): StCatalog {
  const root = customRoot !== undefined ? customRoot : resolveStDataRoot();
  if (!root || !fs.existsSync(root)) {
    return { stRoot: null, cards: [], worldbooks: [], presets: [] };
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

  return {
    stRoot: root,
    cards: listDir('characters', ['.png', '.json']),
    worldbooks: listDir('worlds', ['.json']),
    presets: listDir('OpenAI Settings', ['.json']),
  };
}

export function resolveSafeStFile(relPath: string, customRoot?: string | null): string {
  const root = customRoot !== undefined ? customRoot : resolveStDataRoot();
  if (!root) throw new Error('SillyTavern data directory is not mounted');
  const resolved = path.resolve(root, relPath);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (!resolved.startsWith(prefix)) {
    throw new Error(`Invalid ST path outside root: ${relPath}`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`ST file not found: ${relPath}`);
  }
  return resolved;
}
