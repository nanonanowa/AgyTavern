import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPathInside, sanitizeId, TavernStore } from '../src/shared/storage.js';
import { isCliEntrypoint } from '../src/shared/hook-utils.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';
import {
  buildPostCheckpointRehydrationSections,
  buildSessionStartSections,
  SIX_DIM_ARCHIVE_TEMPLATE,
  stripVolatileMacrosForStaticPrefix,
} from '../src/shared/prompt-engine.js';
import {
  extractOocExcerptsFromTranscript,
  STANDBY_WAKEUP_MARKER,
} from '../src/shared/telemetry.js';
import { parseTranscriptHeaderMeta } from '../src/shared/branch-engine.js';
import { MAX_SAFE_MCP_RECALL_CHARS, recallFloorsHybrid } from '../src/shared/recall.js';

function seedCampaign(tmpRoot: string) {
  const store = new TavernStore(tmpRoot);
  const card = store.saveCard({
    id: 'card_p0',
    name: '雾灯守望者',
    description: '身穿旧雨衣的灯塔看守，当前时间 {{time}} {{date}}。',
    personality: '寡言冷静',
    scenario: '海雾笼罩的旧灯塔',
    firstMessage: '海浪拍打着礁石，{{user}}站在门外。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
  });
  const camp = store.createCampaign({
    name: '雾港守望',
    cardId: card.id,
    userName: '旅人',
  });
  return { store, card, camp };
}

describe('Phase 0: Isolation, /rp-start gates, /compact fixes, pagination & cross-platform hardening', () => {
  it('keeps unbound coding/editor conversations 100% untouched across SessionStart, PreInvocation (incl. /compact), and Stop', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-p0-iso-'));
    try {
      const { store, camp } = seedCampaign(tmpRoot);
      const codingTranscript = path.join(tmpRoot, 'coding-transcript.jsonl');
      fs.writeFileSync(
        codingTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Refactor auth.ts' }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            content: 'I refactored auth.ts cleanly and updated all unit tests to verify the token refresh edge cases across providers.',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      // 1. SessionStart returns {}
      const ss = await runSessionStart({ conversationId: 'conv-coding-1', transcriptPath: codingTranscript }, tmpRoot);
      expect(ss).toEqual({});

      // 2. PreInvocation on normal prompt, /compact, /sessions returns {}
      const pre1 = await runPreInvocation(
        { conversationId: 'conv-coding-1', invocationNum: 0, lastUserInput: 'Fix the failing build', transcriptPath: codingTranscript },
        tmpRoot,
      );
      expect(pre1).toEqual({});

      const preCompact = await runPreInvocation(
        { conversationId: 'conv-coding-1', invocationNum: 0, lastUserInput: '/compact', transcriptPath: codingTranscript },
        tmpRoot,
      );
      expect(preCompact).toEqual({});

      // 3. Stop hook returns {} and NEVER forces rp_commit_turn
      const stopRes = await runStop(
        { conversationId: 'conv-coding-1', transcriptPath: codingTranscript, terminationReason: 'NO_TOOL_CALL' },
        tmpRoot,
      );
      expect(stopRes).toEqual({});

      // 4. Campaign branches were NOT polluted by the coding conversation
      expect(store.listBranches(camp.id).some((b) => b.conversationId === 'conv-coding-1')).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces brand-new-only /rp-start and supports /rp wakeup & 1-turn standby wakeup', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-p0-start-'));
    try {
      const { store, camp } = seedCampaign(tmpRoot);

      // 1. `/rp` executes locally (zero LLM tokens) and emits clickable `sidecar://` open pill
      const wake = await runPreInvocation(
        { conversationId: 'conv-wake', invocationNum: 0, lastUserInput: '/rp' },
        tmpRoot,
      );
      expect(wake.terminationBehavior).toBe('terminate');
      const wakeMd = String(wake.injectSteps?.[0]?.systemMessage.metadata?.user_markdown || '');
      expect(wakeMd).toContain('sidecar://agy-tavern/reader/');
      expect(wakeMd).toContain('AgyTavern 会话已就绪');
      const wakeCtx = store.getActiveTurnContext();
      expect(wakeCtx?.conversationId).toBe('conv-wake');
      expect(wakeCtx?.campaignId).toBe('');
      expect(wakeCtx?.eligibleForBind).toBe(true);

      // 2. Block `/rp-start` on an existing real coding conversation
      const existingFp = path.join(tmpRoot, 'existing.jsonl');
      fs.writeFileSync(
        existingFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Explain git rebase' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Git rebase replays commits onto a new base.' }),
        ].join('\n') + '\n',
        'utf8',
      );
      const blocked = await runPreInvocation(
        { conversationId: 'conv-existing', invocationNum: 0, lastUserInput: `/rp-start ${camp.id}`, transcriptPath: existingFp },
        tmpRoot,
      );
      expect(blocked.terminationBehavior).toBe('terminate');
      expect(String(blocked.injectSteps?.[0]?.systemMessage.metadata?.user_markdown)).toContain('仅支持在全新空白对话中启动剧目');
      expect(store.findBranchByConversation(camp.id, 'conv-existing')).toBeNull();

      // 3. Allow `/rp-start` after a 1-turn rp-director standby wakeup (workspace lazy-load compatibility!)
      const standbyFp = path.join(tmpRoot, 'standby.jsonl');
      fs.writeFileSync(
        standbyFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '开始' }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            content: `${STANDBY_WAKEUP_MARKER}：当前对话尚未绑定剧目。请点右侧启动或发 /rp-start。`,
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const allowedStandby = await runPreInvocation(
        { conversationId: 'conv-standby', invocationNum: 0, lastUserInput: `/rp-start ${camp.id}`, transcriptPath: standbyFp },
        tmpRoot,
      );
      expect(allowedStandby.terminationBehavior).toBe('terminate');
      expect(store.findBranchByConversation(camp.id, 'conv-standby')).not.toBeNull();

      // 3b. Blocking re-binding an ALREADY-BOUND campaign in a second brand-new conversation
      const blockedRebindOld = await runPreInvocation(
        { conversationId: 'conv-other-new', invocationNum: 0, lastUserInput: `/rp ${camp.id}` },
        tmpRoot,
      );
      expect(blockedRebindOld.terminationBehavior).toBe('terminate');
      expect(String(blockedRebindOld.injectSteps?.[0]?.systemMessage.metadata?.user_markdown)).toContain(
        '已绑定到原有对话',
      );
      expect(String(blockedRebindOld.injectSteps?.[0]?.systemMessage.metadata?.user_markdown)).toContain(
        'conversation://conv-standby',
      );
      expect(store.findBranchByConversation(camp.id, 'conv-other-new')).toBeNull();

      // 4. `/rp-start <first action>` on a fresh unbound campaign binds and immediately runs Turn 1 without terminating
      const campDirect = store.createCampaign({ name: '雾港守望 #2', cardId: camp.cardId });
      const directAction = await runPreInvocation(
        { conversationId: 'conv-direct', invocationNum: 0, lastUserInput: `/rp-start ${campDirect.id} 我敲了敲灯塔铁门` },
        tmpRoot,
      );
      expect(directAction.terminationBehavior).toBe('');
      const directJoined = (directAction.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(directJoined).toContain('[AgyTavern · 当前剧目：雾港守望 #2');
      expect(directJoined).toContain('[本轮锚点 · 正文流式模式（必守）]');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fixes /compact audit bugs: no stale archive.md rehydration, @[Quote] /compact match, OOC extraction, volatile macro stripping, generalized template', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-p0-compact-'));
    try {
      const { store, card, camp } = seedCampaign(tmpRoot);
      const convId = 'conv-p0-cp';
      const transcriptFp = path.join(tmpRoot, 'transcript.jsonl');
      const fullFp = path.join(tmpRoot, 'transcript_full.jsonl');

      // Generalized archive template has zero personal-card remnants
      expect(SIX_DIM_ARCHIVE_TEMPLATE).not.toContain('封装完整度');
      expect(SIX_DIM_ARCHIVE_TEMPLATE).not.toContain('器物规则');

      // Volatile clock macros stripped from static SessionStart chunks
      expect(stripVolatileMacrosForStaticPrefix('当前 {{time}} {{date}} {{weekday}}')).toBe('当前   ');
      const staticBuilt = buildSessionStartSections({
        campaign: camp,
        card,
        preset: null,
        worldbooks: [],
        archiveMarkdown: '',
        handoffTail: [],
      });
      const staticJoined = staticBuilt.sections.join('\n');
      expect(staticJoined).not.toContain('{{time}}');
      expect(staticJoined).not.toContain('{{date}}');
      // Even when preset is null, default persona & streaming output contract are injected!
      expect(staticJoined).toContain('主对话框逐字流式');

      // Post-checkpoint rehydration MUST NOT re-inject stale archive.md
      const rehydrated = buildPostCheckpointRehydrationSections({
        campaign: camp,
        card,
        preset: null,
        worldbooks: [],
        archiveMarkdown: 'STALE_OLD_ARC1_SNAPSHOT_SHOULD_NOT_APPEAR',
        handoffTail: [],
        arcTurns: [],
        checkpointStepIndex: 42,
      });
      expect(rehydrated.sections.join('\n')).not.toContain('STALE_OLD_ARC1_SNAPSHOT_SHOULD_NOT_APPEAR');

      // Bind conversation and record OOC discussion in transcript_full.jsonl
      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start', transcriptPath: transcriptFp },
        tmpRoot,
      );
      const fullRecords = [
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]` }),
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>/ooc 以后不要用排比句，保持克制冷峻</USER_REQUEST>' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '明白，后续严格避免排比句，保持克制冷峻。' }),
      ].join('\n') + '\n';
      fs.writeFileSync(transcriptFp, fullRecords, 'utf8');
      fs.writeFileSync(fullFp, fullRecords, 'utf8');

      const oocExcerpts = extractOocExcerptsFromTranscript(transcriptFp, convId);
      expect(oocExcerpts).toHaveLength(1);
      expect(oocExcerpts[0].userMessage).toContain('不要用排比句');

      // `@[Quote] /compact` matches via cmdInput and trusts native compaction with current context
      // instead of re-injecting historical OOC excerpts from the full transcript.
      const compactRes = await runPreInvocation(
        {
          conversationId: convId,
          invocationNum: 0,
          lastUserInput: '<USER_REQUEST>@[Quote] /compact</USER_REQUEST>',
          transcriptPath: transcriptFp,
        },
        tmpRoot,
      );
      const compactText = (compactRes.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(compactText).toContain('[AgyTavern · 原生 /compact RP 压缩专项指令');
      expect(compactText).not.toContain('历史 OOC 协商记录');
      expect(compactText).not.toContain('不要用排比句');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('paginates rp_recall_floors within MAX_SAFE_MCP_RECALL_CHARS and supports summaryOnly mode', () => {
    const turns = Array.from({ length: 10 }, (_, idx) => ({
      id: `t_${idx + 1}`,
      floor: idx + 1,
      arc: 1,
      timestamp: `2026-12-19T00:0${idx}:00.000Z`,
      mode: 'theater' as const,
      userMessage: `探索第 ${idx + 1} 层灯塔`,
      game: `第 ${idx + 1} 楼长正文：` + '灯塔海雾与铁门钥匙的细节描写。'.repeat(120),
      options: [],
      comment: '',
      status: { location: `灯塔第${idx + 1}层`, summary: `发现第${idx + 1}层线索` },
    }));

    const page1 = recallFloorsHybrid(turns, {
      fromFloor: 1,
      toFloor: 10,
      maxChars: MAX_SAFE_MCP_RECALL_CHARS,
    });
    expect(page1.usedChars).toBeLessThanOrEqual(MAX_SAFE_MCP_RECALL_CHARS);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBeGreaterThan(0);
    expect(page1.formattedText).toContain('[分页提示]');

    const page2 = recallFloorsHybrid(turns, {
      fromFloor: 1,
      toFloor: 10,
      offset: page1.nextOffset,
      maxChars: MAX_SAFE_MCP_RECALL_CHARS,
    });
    expect(page2.usedChars).toBeLessThanOrEqual(MAX_SAFE_MCP_RECALL_CHARS);
    expect(page2.hits[0].turn.floor).not.toBe(page1.hits[0].turn.floor);

    const summary = recallFloorsHybrid(turns, {
      fromFloor: 1,
      toFloor: 10,
      summaryOnly: true,
      maxChars: MAX_SAFE_MCP_RECALL_CHARS,
    });
    expect(summary.hits.length).toBe(10);
    expect(summary.hasMore).toBe(false);
    expect(summary.usedChars).toBeLessThanOrEqual(MAX_SAFE_MCP_RECALL_CHARS);
  });

  it('handles cross-platform CLI entrypoint, Windows reserved IDs, path jail, and 32KB Unicode transcript headers', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern 中文 path '));
    try {
      // isCliEntrypoint with spaces + CJK chars
      const scriptFp = path.join(tmpRoot, 'hook 测试.js');
      fs.writeFileSync(scriptFp, '// stub\n', 'utf8');
      expect(isCliEntrypoint(pathToFileURL(scriptFp).href, scriptFp)).toBe(true);
      expect(isCliEntrypoint('file:///other.js', scriptFp)).toBe(false);

      // Windows reserved filenames guarded
      expect(sanitizeId('CON', 'card')).toBe('CON_card');
      expect(sanitizeId('nul', 'wb')).toBe('nul_wb');
      expect(sanitizeId('COM1', 'item')).toBe('COM1_item');

      // Path jail via path.relative
      expect(isPathInside(tmpRoot, path.join(tmpRoot, 'sub', 'a.json'))).toBe(true);
      expect(isPathInside(tmpRoot, path.join(tmpRoot, '..', 'escape.json'))).toBe(false);

      // Prefix JSONL header scan (>15KB offset) + non-CJK Unicode ID (Japanese kana + Korean hangul)
      const trFp = path.join(tmpRoot, 'transcript.jsonl');
      const pad = 'x'.repeat(15000);
      fs.writeFileSync(
        trFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: pad }),
          JSON.stringify({
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content:
              'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n[AgyTavern · 当前剧目：さくらカフェ | 第 1 段 | id:さくら_카페_01 | 分支:main_arc1]\n</SYSTEM_MESSAGE>',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const parsed = parseTranscriptHeaderMeta(trFp);
      expect(parsed?.campaignId).toBe('さくら_카페_01');
      expect(parsed?.branchId).toBe('main_arc1');

      // Non-SYSTEM_MESSAGE / raw text occurrences MUST be ignored
      const toolLeakFp = path.join(tmpRoot, 'tool-leak.jsonl');
      fs.writeFileSync(
        toolLeakFp,
        [
          JSON.stringify({
            step_index: 0,
            type: 'TOOL_CALL',
            content: '[AgyTavern · 当前剧目：伪造泄漏 | 第 1 段 | id:fake_leak | 分支:main_arc1]',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(parseTranscriptHeaderMeta(toolLeakFp)).toBeNull();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
