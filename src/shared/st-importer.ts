import fs from 'node:fs';
import path from 'node:path';
import type {
  CharacterCardData,
  LorebookEntry,
  PresetModule,
  PresetProfile,
  SelectiveLogic,
  WorldbookData,
} from './types.js';
import { resolveStDataRoot, sanitizeId } from './storage.js';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Read PNG tEXt chunks (`ccv3` preferred over `chara`) and decode SillyTavern card JSON */
export function extractCardJsonFromPng(buf: Buffer): Record<string, unknown> {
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

export function parseLoreEntries(rawEntries: unknown): LorebookEntry[] {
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
      const selectiveLogic = normalizeSelectiveLogic(
        e.selectiveLogic ?? e.selective_logic ?? ext.selectiveLogic ?? ext.selective_logic,
      );
      const caseSensitive = parseOptionalBoolean(
        e.case_sensitive ?? e.caseSensitive ?? ext.case_sensitive ?? ext.caseSensitive,
      );
      const matchWholeWords = parseOptionalBoolean(
        e.match_whole_words ?? e.matchWholeWords ?? ext.match_whole_words ?? ext.matchWholeWords,
      );
      const scanDepth = parseOptionalNonNegInt(
        e.scan_depth ?? e.scanDepth ?? ext.scan_depth ?? ext.scanDepth,
      );
      const preventRecursion = Boolean(
        e.prevent_recursion ?? e.preventRecursion ?? ext.prevent_recursion ?? ext.preventRecursion,
      );
      const excludeRecursion = Boolean(
        e.exclude_recursion ?? e.excludeRecursion ?? ext.exclude_recursion ?? ext.excludeRecursion,
      );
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
      };
    })
    .filter((e) => e.content.length > 0);
}

export function parseCharacterCardBuffer(buf: Buffer, filename: string): CharacterCardData {
  const ext = path.extname(filename).toLowerCase();
  const isPng = ext === '.png' || (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG));
  const raw = isPng
    ? extractCardJsonFromPng(buf)
    : (JSON.parse(buf.toString('utf8')) as Record<string, unknown>);

  const data = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<
    string,
    unknown
  >;
  const name = String(data.name ?? path.basename(filename, ext)).trim();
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
    importedAt: new Date().toISOString(),
  };
}

export function parseCharacterCardFile(filePath: string): CharacterCardData {
  return {
    ...parseCharacterCardBuffer(fs.readFileSync(filePath), path.basename(filePath)),
    sourcePath: filePath,
  };
}

export function parseWorldbookJson(
  raw: Record<string, unknown>,
  fallbackName: string,
): WorldbookData {
  const name =
    (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName.trim()) ||
    'Worldbook';
  return {
    id: sanitizeId(name, 'wb'),
    name,
    importedAt: new Date().toISOString(),
    entries: parseLoreEntries(raw.entries ?? raw),
  };
}

export function parseWorldbookFile(filePath: string): WorldbookData {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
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
  //    Formats: registerThinkingStep:<order>:<text> | <order>:<title>:<text> | <text>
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
    // Replace first placeholder with the full sorted block, drop remaining placeholders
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

function extractRadioGroup(rawContent: string): string | undefined {
  const m = String(rawContent || '').match(/<<<\|catgodml\|radio:([^:>]+):/i);
  return m ? m[1].trim() : undefined;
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
    ? (raw.prompt_order as Array<{ character_id?: number; order?: Array<{ identifier: string; enabled?: boolean }> }>)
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
    // Skip bare XML scaffolding blocks containing only tags/placeholders
    if (/^(?:<\/?[a-zA-Z0-9_-]+>\s*)+$/.test(cleaned)) continue;
    // Skip tiny dialogue-transition scaffolding lines like "|角色|..."
    if (/^\|[^|]+\|/.test(cleaned) && cleaned.length < 80) continue;

    let modId = sanitizeId(pName, 'mod');
    let suffix = 2;
    while (usedIds.has(modId)) {
      modId = `${sanitizeId(pName, 'mod')}_${suffix++}`;
    }
    usedIds.add(modId);

    const radioGroup = extractRadioGroup(rawContent);

    // Place all reusable style/persona/thinking/format specs in `system` (injected ONCE at
    // SessionStart for 100% prefix caching without per-turn trajectory bloat), preserving the
    // original enabled/disabled toggle state so optional modules can be toggled in the UI.
    modules.push({
      id: modId,
      name: pName,
      category: classifyModuleCategory(pName, rawContent),
      content: cleaned,
      enabled: Boolean(item.enabled),
      placement: 'system',
      ...(radioGroup ? { radioGroup } : {}),
    });
  }

  const allText = modules.map((m) => `${m.name}\n${m.content}`).join('\n');
  const hasOptionsMod = modules.some((m) => /行动选项|options/i.test(m.name));
  const hasCatCommentMod = modules.some((m) => /猫猫留言/.test(m.name));
  const hasCommentMod = hasCatCommentMod || modules.some((m) => /留言|comment/i.test(m.name));

  const theaterLines: string[] = [
    '【正文模式输出契约】',
    '- 将完整主剧情正文写入 `rp_commit_turn` 的 `game` 字段（必填）。',
    '- 可按当前预设与角色卡需求填写可选的 `tags`（顶部状态键值对）或 `panels`（结构化/折叠板块，如状态栏、场记卡、内心话、背景动态等）。',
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
    '- 当前为 OOC 自由讨论模式（用于商量剧情走向、设定调整、节奏控制或复盘）。',
    '- 可以直接自然对话交流，或按需将重要共识通过 `rp_commit_turn`（`mode: "chat"`）留档。',
  ].join('\n');

  // Auto-configure declarative post-extraction for common collapsible tags if referenced by the preset
  const postExtractTags: PresetProfile['postExtractTags'] = [];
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
      title: '背景 NPC 独立发展',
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
    outputContractTheater: theaterLines.join('\n'),
    outputContractChat: defaultChatContract,
    ...(hasCatCommentMod ? { commentLabel: '🐾 导演 / 猫猫留言' } : {}),
    ...(postExtractTags.length > 0 ? { postExtractTags } : {}),
  };
}

export function parseStPresetFile(filePath: string): PresetProfile {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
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
