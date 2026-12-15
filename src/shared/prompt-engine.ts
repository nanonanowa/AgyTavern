import type {
  CampaignMeta,
  CharacterCardData,
  HandoffTailTurn,
  LorebookEntry,
  PresetProfile,
  StoryTurn,
  WorldbookData,
} from './types.js';

export const SIX_DIM_ARCHIVE_TEMPLATE = [
  '【世界观基线、OOC 协商共识与 Taste 约束】（长期常驻，只做冲突覆写与增量合并，严禁抽象稀释）',
  '本局定调的世界观规则、主角与配角自由定制的人设边界（含明确删掉的设定）、用户中途确认的剧情方向/保留的延后方案、文风节奏偏好与具体点名的雷点反例。',
  '',
  '【主角当前身体、穿戴与生效机制快照】（每次 compact 覆写为最新实时状态）',
  '当前时间/地点/在场人物、衣着与封装完整度（逐层由内到外）、身体/生理与超凡状态、当前生效中的全部器物规则/参数/档位/操作方向。',
  '',
  '【关键道具、契约与规则账本】（动态合并，已失效及时销项）',
  '按条目记录：物品或约定名 → 当前持有者/藏匿位置 → 绑定条件、生效规则、时限与违约后果。',
  '',
  '【角色表里状态、隐性动机与信息差边界】（严禁越界剧透！）',
  '逐个核心角色列出：表面态度与日常人设 / 隐藏动机、真实盘算与心理防线变化 / 信息差边界（明确写清谁知道什么、谁绝不知道什么）。',
  '',
  '【长线暗线与未决伏笔】（动态账本，自动销项）',
  '仅保留尚未回收的悬念、矛盾点、外部变数与玩家要求留权的全局大开关；已揭晓的自动销项并归入年表。',
  '',
  '【分段剧情年表】（分层滚动）',
  '早期压缩段浓缩为每段 100~150 字核心脉络，本次压缩追加 300~500 字具体事件链（只记硬事实、关键对话与因果转折，不写抽象套话；若在场景中途触发压缩，需原样保留当前未完动作与对话断点的精确状态）。',
].join('\n');

export function substituteBasicMacros(
  text: string,
  vars: { user: string; char: string },
): string {
  return String(text || '')
    .replace(/\{\{user\}\}/gi, vars.user)
    .replace(/\{\{char\}\}/gi, vars.char);
}

export function collectAllLoreEntries(
  card: CharacterCardData | null,
  worldbooks: WorldbookData[],
): Array<{ key: string; entry: LorebookEntry }> {
  const out: Array<{ key: string; entry: LorebookEntry }> = [];
  const seenContent = new Set<string>();
  const normalizeContent = (s: string) => s.replace(/\r\n/g, '\n').trim();

  if (card?.embeddedLorebook) {
    for (const entry of card.embeddedLorebook) {
      const norm = normalizeContent(entry.content);
      if (entry.enabled && norm && !seenContent.has(norm)) {
        seenContent.add(norm);
        out.push({ key: `card:${card.id}:${entry.uid}`, entry });
      }
    }
  }
  for (const wb of worldbooks) {
    for (const entry of wb.entries) {
      const norm = normalizeContent(entry.content);
      if (entry.enabled && norm && !seenContent.has(norm)) {
        seenContent.add(norm);
        out.push({ key: `wb:${wb.id}:${entry.uid}`, entry });
      }
    }
  }
  out.sort((a, b) => a.entry.order - b.entry.order);
  return out;
}

function matchesKeyword(haystack: string, keyword: string, useRegex: boolean): boolean {
  const kw = keyword.trim();
  if (!kw) return false;
  if (useRegex || (kw.startsWith('/') && kw.lastIndexOf('/') > 0)) {
    try {
      let pattern = kw;
      let flags = 'i';
      if (kw.startsWith('/') && kw.lastIndexOf('/') > 0) {
        const lastSlash = kw.lastIndexOf('/');
        pattern = kw.slice(1, lastSlash);
        flags = kw.slice(lastSlash + 1) || 'i';
      }
      return new RegExp(pattern, flags).test(haystack);
    } catch {
      return haystack.toLowerCase().includes(kw.toLowerCase());
    }
  }
  return haystack.toLowerCase().includes(kw.toLowerCase());
}

export function scanTriggeredLore(
  allEntries: Array<{ key: string; entry: LorebookEntry }>,
  scanText: string,
  alreadyInjectedKeys: Set<string>,
): Array<{ key: string; entry: LorebookEntry }> {
  if (!scanText.trim()) return [];
  const triggered: Array<{ key: string; entry: LorebookEntry }> = [];
  for (const item of allEntries) {
    if (item.entry.constant) continue;
    if (alreadyInjectedKeys.has(item.key)) continue;
    if (item.entry.keys.length === 0) continue;

    const primaryHit = item.entry.keys.some((k) =>
      matchesKeyword(scanText, k, item.entry.useRegex),
    );
    if (!primaryHit) continue;

    if (item.entry.selective && item.entry.secondaryKeys.length > 0) {
      const secondaryHit = item.entry.secondaryKeys.some((k) =>
        matchesKeyword(scanText, k, item.entry.useRegex),
      );
      if (!secondaryHit) continue;
    }
    triggered.push(item);
  }
  return triggered;
}

/**
 * Split long injected text into byte-safe chunks (<20KB) so Antigravity hook
 * step limits never silently truncate startup lore/tail turns.
 */
export function splitIntoHookChunks(text: string, maxBytes = 18000): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return [clean];

  const paragraphs = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let buf = '';

  for (const para of paragraphs) {
    const candidate = buf ? `${buf}\n\n${para}` : para;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      buf = candidate;
    } else {
      if (buf) chunks.push(buf);
      if (Buffer.byteLength(para, 'utf8') <= maxBytes) {
        buf = para;
      } else {
        // Fallback split by line
        let lineBuf = '';
        for (const line of para.split('\n')) {
          const cand = lineBuf ? `${lineBuf}\n${line}` : line;
          if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
            lineBuf = cand;
          } else {
            if (lineBuf) chunks.push(lineBuf);
            lineBuf = line;
          }
        }
        buf = lineBuf;
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export function buildSessionStartSections(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  campaignVars?: Record<string, unknown>;
}): { sections: string[]; constantKeys: string[] } {
  const { campaign, card, preset, worldbooks, archiveMarkdown, handoffTail, campaignVars } = params;
  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars);

  const allLore = collectAllLoreEntries(card, worldbooks);
  const constantEntries = allLore.filter((x) => x.entry.constant);
  const constantBefore = constantEntries.filter((x) => x.entry.position === 'before_char');
  const constantAfter = constantEntries.filter((x) => x.entry.position !== 'before_char');

  const sections: string[] = [];
  sections.push(
    `[AgyTavern · 当前剧目：${campaign.name} | 第 ${campaign.arcNumber} 段 | 预设：${preset?.name || '默认'} | 用户：${vars.user} | 角色：${vars.char}]`,
  );

  if (preset?.personaRolePrompt) {
    sections.push(sub(preset.personaRolePrompt));
    const sysMods = preset.modules.filter((m) => m.enabled && m.placement === 'system');
    if (sysMods.length > 0) {
      sections.push(
        '## 常驻写作、人设与输出规范\n' +
          sysMods.map((m) => `### ${m.name}\n${sub(m.content)}`).join('\n\n'),
      );
    }
    const contracts = [preset.outputContractTheater, preset.outputContractChat]
      .filter(Boolean)
      .map(sub);
    if (contracts.length > 0) {
      sections.push('## 输出与模式契约\n' + contracts.join('\n\n'));
    }
    if (preset.compactionTemplate?.trim()) {
      sections.push(
        '## 本预设专属压缩档案模板（仅执行 `/rp-compact` 时遵循）\n' +
          sub(preset.compactionTemplate.trim()),
      );
    }
  }

  if (campaign.userPersona.trim()) {
    sections.push(`## 用户人设（${vars.user}）\n${sub(campaign.userPersona)}`);
  }

  if (constantBefore.length > 0) {
    sections.push(
      '## 常驻世界观设定（前置）\n' +
        constantBefore
          .map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`)
          .join('\n\n'),
    );
  }

  if (card) {
    const cardParts: string[] = [`## 角色卡：${card.name}`];
    if (card.systemPrompt) cardParts.push(`### 卡片系统说明\n${sub(card.systemPrompt)}`);
    if (card.description) cardParts.push(`### 角色描述\n${sub(card.description)}`);
    if (card.personality) cardParts.push(`### 性格特征\n${sub(card.personality)}`);
    if (card.scenario) cardParts.push(`### 背景与场景\n${sub(card.scenario)}`);
    if (card.messageExample) cardParts.push(`### 对话范例\n${sub(card.messageExample)}`);
    sections.push(cardParts.join('\n\n'));
  }

  if (constantAfter.length > 0) {
    sections.push(
      '## 常驻世界观设定（后置）\n' +
        constantAfter
          .map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`)
          .join('\n\n'),
    );
  }

  if (archiveMarkdown.trim()) {
    sections.push(
      `## 活态导演压缩档案（截至第 ${Math.max(1, campaign.compactionCount || campaign.arcNumber - 1)} 次压缩归档）\n` +
        '以下为本局已归档的硬事实、角色信息差边界与设定账本，请严格遵循；如需查阅某历史原楼层原文，请调用 `rp_recall_floors` 工具：\n\n' +
        archiveMarkdown.trim(),
    );
  }

  if (campaignVars && Object.keys(campaignVars).length > 0) {
    sections.push(
      '## 当前持久化状态变量（Campaign Vars）\n```json\n' +
        JSON.stringify(campaignVars, null, 2) +
        '\n```',
    );
  }

  // Opening Scene (#0)
  const greeting =
    card && campaign.greetingIndex > 0 && card.alternateGreetings[campaign.greetingIndex - 1]
      ? card.alternateGreetings[campaign.greetingIndex - 1]
      : card?.firstMessage || '';
  if (greeting.trim()) {
    sections.push(
      `## #0 开场白（已向 ${vars.user} 展示）\n${sub(greeting.trim())}`,
    );
  }

  // Handoff tail turns from previous compacted segment (preserves exact prose cadence!)
  if (handoffTail.length > 0) {
    const tailText = handoffTail
      .map((t) => {
        const blocks = [`### 第 #${t.floor} 楼（第 ${t.arc} 段 · ${t.mode === 'chat' ? 'OOC' : '剧场'}）`];
        if (t.userMessage) blocks.push(`**${vars.user}**：${t.userMessage}`);
        if (t.game) blocks.push(`**正文**：\n${t.game}`);
        return blocks.join('\n');
      })
      .join('\n\n---\n\n');
    sections.push(
      `## 上次压缩保留的尾部原文衔接（最近 ${handoffTail.length} 轮，请无缝续写语感与当前场景状态）\n${tailText}`,
    );
  }

  return {
    sections,
    constantKeys: constantEntries.map((x) => x.key),
  };
}

/**
 * Build the BYTE-STABLE static startup bundle injected ONCE on SessionStart.
 * Staying immutable across all turns of the segment guarantees maximum prefix caching!
 */
export function buildSessionStartBundle(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  campaignVars?: Record<string, unknown>;
}): { chunks: string[]; constantKeys: string[]; estimatedStaticTokens: number } {
  const { sections, constantKeys } = buildSessionStartSections(params);
  const fullText = sections.join('\n\n---\n\n');
  return {
    chunks: splitIntoHookChunks(fullText),
    constantKeys,
    estimatedStaticTokens: Math.round(fullText.length * 0.68),
  };
}

/**
 * Build cache-safe tail rules appended at PreInvocation (invocationNum === 0 ONLY).
 * Appending at the end keeps the entire prior conversation prefix cache intact.
 */
export function buildPreInvocationTail(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  lastUserInput: string;
  recentTurns: StoryTurn[];
  alreadyInjectedKeys: Set<string>;
  estimatedArcTokens: number;
  extraPreBlocks?: string[];
}): { text: string; newlyTriggeredKeys: string[] } {
  const {
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput,
    recentTurns,
    alreadyInjectedKeys,
    estimatedArcTokens,
    extraPreBlocks,
  } = params;

  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars);

  const scanCorpus = [
    lastUserInput,
    ...recentTurns.slice(-2).map((t) => `${t.userMessage}\n${t.game}`),
  ].join('\n');

  const allLore = collectAllLoreEntries(card, worldbooks);
  const triggered = scanTriggeredLore(allLore, scanCorpus, alreadyInjectedKeys);

  const parts: string[] = [];

  if (triggered.length > 0) {
    parts.push(
      '[本轮动态触发的世界书词条]\n' +
        triggered.map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`).join('\n\n'),
    );
  }

  if (campaign.authorsNote?.trim()) {
    parts.push(`[导演注释 / Author's Note]\n${sub(campaign.authorsNote.trim())}`);
  }

  if (extraPreBlocks && extraPreBlocks.length > 0) {
    parts.push(
      '[本轮预设预处理指令]\n' + extraPreBlocks.map((b) => sub(b)).join('\n\n'),
    );
  }

  const modeLabel = campaign.mode === 'chat' ? '聊天 / OOC 模式' : '正文模式';
  const tailMods = (preset?.modules || []).filter((m) => m.enabled && m.placement === 'tail');

  // Keep PreInvocation ultra-compact and preset-agnostic so repeated turns never bloat the trajectory
  const ruleLines: string[] = [
    campaign.mode === 'theater'
      ? `[本轮锚点 · ${modeLabel}] 请严格遵循当前预设的写作规则与输出契约，完成后调用 \`rp_commit_turn\`（必填 \`game\`，其余 \`options\`/\`comment\`/\`tags\`/\`panels\` 按当前预设契约按需填写）提交至侧边栏，主聊天框仅回复一行极简楼层索引。`
      : `[本轮锚点 · ${modeLabel}] 当前为 OOC 自由讨论模式，可直接回复交流。`,
  ];
  if (campaign.mode === 'theater') {
    if (tailMods.length > 0) {
      ruleLines.push(
        tailMods.map((m) => `- **${m.name}**：${sub(m.content)}`).join('\n'),
      );
    }
    if (card?.postHistoryInstructions?.trim()) {
      ruleLines.push(`- **卡片尾注**：${sub(card.postHistoryInstructions.trim())}`);
    }
  }

  const warnThreshold = (campaign.warnTokenK || 110) * 1000;
  if (warnThreshold > 0 && estimatedArcTokens >= warnThreshold) {
    ruleLines.push(
      `[上下文提示] 当前会话估算上下文已达 ~${Math.round(estimatedArcTokens / 1000)}k tokens（超过建议阈值 ${campaign.warnTokenK}k），本轮正常完成后可在末尾简短提醒用户考虑运行 \`/rp-compact\`（或点侧边栏「压缩」）进行上下文压缩归档（切勿使用宿主自带压缩）。`,
    );
  }

  parts.push(ruleLines.join('\n'));

  return {
    text: parts.join('\n\n'),
    newlyTriggeredKeys: triggered.map((x) => x.key),
  };
}

export function estimateArcContextTokens(
  staticChars: number,
  arcTurns: StoryTurn[],
  handoffTail: HandoffTailTurn[],
): number {
  let chars = staticChars;
  for (const t of handoffTail) {
    chars += (t.userMessage?.length || 0) + (t.game?.length || 0) + 60;
  }
  for (const t of arcTurns) {
    chars +=
      (t.userMessage?.length || 0) +
      (t.game?.length || 0) +
      (t.comment?.length || 0) +
      100;
  }
  return Math.round(chars * 0.68);
}
