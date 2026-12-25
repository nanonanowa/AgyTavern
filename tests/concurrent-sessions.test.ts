import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { preBindConversationToCampaign } from '../src/shared/session-binder.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runPreToolUse } from '../src/hooks/pre-tool-use.js';
import { runStop } from '../src/hooks/stop.js';
import {
  claimToolRoutingTicket,
  extractAgyTavernToolCall,
  hashCanonicalToolArgs,
} from '../src/shared/tool-routing.js';

describe('Concurrent multi-conversation isolation (zero cross-talk)', () => {
  it('routes simultaneous PreToolUse calls from two conversations to their exact campaigns & branches', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-concurrent-'));
    try {
      const store = new TavernStore(tmpRoot);
      const cardA = store.saveCard({
        id: 'card_alpha',
        name: '雾港灯塔',
        description: '海雾弥漫的旧灯塔。',
        personality: '沉稳',
        scenario: '雨夜守望',
        firstMessage: '灯塔铁门响了。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: 'lore_alpha',
            comment: '雾港怀表',
            content: '旧灯塔的黄铜怀表。',
            keys: ['怀表'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            order: 1,
            position: 'after_char',
          },
        ],
      });
      const cardB = store.saveCard({
        id: 'card_beta',
        name: '星尘学园',
        description: '悬浮在云端的魔导学园。',
        personality: '活泼',
        scenario: '入学报道',
        firstMessage: '钟声响起。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: 'lore_beta',
            comment: '学园徽章',
            content: '星尘学园的银星徽章。',
            keys: ['徽章'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            order: 1,
            position: 'after_char',
          },
        ],
      });

      const campA = store.createCampaign({ name: '雾港局 A', cardId: cardA.id });
      const campB = store.createCampaign({ name: '学园局 B', cardId: cardB.id });
      const convA = 'conv-concurrent-A';
      const convB = 'conv-concurrent-B';
      const tpA = path.join(tmpRoot, 'convA', 'transcript.jsonl');
      const tpB = path.join(tmpRoot, 'convB', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(tpA), { recursive: true });
      fs.mkdirSync(path.dirname(tpB), { recursive: true });
      fs.writeFileSync(tpA, '', 'utf8');
      fs.writeFileSync(tpB, '', 'utf8');

      // Bind both conversations independently
      expect(
        preBindConversationToCampaign({ store, conversationId: convA, transcriptPath: tpA, campaignId: campA.id }).ok,
      ).toBe(true);
      expect(
        preBindConversationToCampaign({ store, conversationId: convB, transcriptPath: tpB, campaignId: campB.id }).ok,
      ).toBe(true);
      const brA = store.findBranchByConversation(campA.id, convA)!;
      const brB = store.findBranchByConversation(campB.id, convB)!;

      // Remember current config.activeCampaignId before concurrent PreInvocations
      store.saveConfig({ activeCampaignId: campA.id });

      // 1. Conv A starts Turn 1, then Conv B starts Turn 1 BEFORE Conv A commits!
      const preA = await runPreInvocation(
        { conversationId: convA, invocationNum: 0, lastUserInput: '我查看怀表并推开铁门', transcriptPath: tpA },
        tmpRoot,
      );
      const preB = await runPreInvocation(
        { conversationId: convB, invocationNum: 0, lastUserInput: '我佩戴徽章走进礼堂', transcriptPath: tpB },
        tmpRoot,
      );

      // Both PreInvocations stamp their own explicit campaignId + branchId into the streaming anchor
      const textA = (preA.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      const textB = (preB.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(textA).toContain(`campaignId: "${campA.id}", branchId: "${brA.id}"`);
      expect(textB).toContain(`campaignId: "${campB.id}", branchId: "${brB.id}"`);

      // PreInvocation did NOT clobber config.activeCampaignId!
      expect(store.getConfig().activeCampaignId).toBe(campA.id);

      // Per-conversation hook states are completely isolated (no RMW clobbering!)
      const hsA = store.getConversationHookState(convA)!;
      const hsB = store.getConversationHookState(convB)!;
      expect(hsA.campaignId).toBe(campA.id);
      expect(hsB.campaignId).toBe(campB.id);
      expect(hsA.sessionInjected).toBe(true);
      expect(hsB.sessionInjected).toBe(true);
      expect(Object.keys(hsA.injectedLoreUids).some((k) => k.includes('lore_alpha'))).toBe(true);
      expect(Object.keys(hsB.injectedLoreUids).some((k) => k.includes('lore_beta'))).toBe(true);
      expect(Object.keys(hsA.injectedLoreUids).some((k) => k.includes('lore_beta'))).toBe(false);

      // Per-conversation turn contexts are isolated even though global active-turn.json now points to convB!
      expect(store.getActiveTurnContext()?.conversationId).toBe(convB);
      expect(store.getConversationTurnContext(convA)?.campaignId).toBe(campA.id);
      expect(store.getConversationTurnContext(convA)?.transcriptPath).toBe(tpA);
      expect(store.getConversationTurnContext(convB)?.campaignId).toBe(campB.id);
      expect(store.getConversationTurnContext(convB)?.transcriptPath).toBe(tpB);

      // 2. Now BOTH conversations call `rp_commit_turn` concurrently via PreToolUse!
      //    Conv A uses direct namespaced MCP tool name; Conv B uses wrapped `mcp_tool` envelope.
      const argsA = {
        mode: 'theater',
        options: ['登上灯塔二层', '检查雾号'],
        summary: '推开灯塔铁门',
      };
      const argsB = {
        mode: 'theater',
        options: ['向院长行礼', '寻找室友'],
        summary: '踏入学园礼堂',
      };

      const ptuA = await runPreToolUse(
        {
          conversationId: convA,
          transcriptPath: tpA,
          toolCall: {
            id: 'call_A_1',
            name: 'mcp_agy-tavern_agy-tavern_rp_commit_turn',
            args: argsA,
          },
        },
        tmpRoot,
      );
      const ptuB = await runPreToolUse(
        {
          conversationId: convB,
          transcriptPath: tpB,
          toolCall: {
            id: 'call_B_1',
            name: 'mcp_tool',
            args: {
              ServerName: 'agy-tavern_agy-tavern',
              ToolName: 'rp_commit_turn',
              Arguments: JSON.stringify(argsB),
            },
          },
        },
        tmpRoot,
      );
      expect(ptuA.decision).toBe('allow');
      expect(ptuB.decision).toBe('allow');

      // Claim in REVERSE order (Conv B claims first, then Conv A claims) — ZERO cross-talk!
      const claimedB = claimToolRoutingTicket(store.dataDir, 'rp_commit_turn', argsB);
      const claimedA = claimToolRoutingTicket(store.dataDir, 'rp_commit_turn', argsA);
      expect(claimedA?.conversationId).toBe(convA);
      expect(claimedA?.campaignId).toBe(campA.id);
      expect(claimedA?.branchId).toBe(brA.id);
      expect(claimedA?.transcriptPath).toBe(tpA);
      expect(claimedB?.conversationId).toBe(convB);
      expect(claimedB?.campaignId).toBe(campB.id);
      expect(claimedB?.branchId).toBe(brB.id);
      expect(claimedB?.transcriptPath).toBe(tpB);

      // 3. FIFO claim for concurrent empty-args calls (`rp_open_reader({})`)
      await runPreToolUse(
        {
          conversationId: convA,
          transcriptPath: tpA,
          toolCall: { name: 'mcp_agy-tavern_agy-tavern_rp_open_reader', args: {} },
        },
        tmpRoot,
      );
      await new Promise((r) => setTimeout(r, 5));
      await runPreToolUse(
        {
          conversationId: convB,
          transcriptPath: tpB,
          toolCall: { name: 'mcp_agy-tavern_agy-tavern_rp_open_reader', args: {} },
        },
        tmpRoot,
      );
      const open1 = claimToolRoutingTicket(store.dataDir, 'rp_open_reader', {});
      const open2 = claimToolRoutingTicket(store.dataDir, 'rp_open_reader', {});
      expect(open1?.conversationId).toBe(convA);
      expect(open2?.conversationId).toBe(convB);

      // 4. Stop on Conv A marks ONLY Conv A finished while Conv B stays inFlight
      await runStop({ conversationId: convA, transcriptPath: tpA, terminationReason: 'NO_TOOL_CALL' }, tmpRoot);
      expect(store.getConversationTurnContext(convA)?.inFlight).toBe(false);
      expect(store.getConversationTurnContext(convB)?.inFlight).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('extracts both direct and wrapped MCP tool calls and ignores non-AgyTavern tools', () => {
    expect(
      extractAgyTavernToolCall({
        name: 'read_file',
        args: { Path: '/tmp/foo' },
      }),
    ).toBeNull();
    expect(
      extractAgyTavernToolCall({
        name: 'mcp_tool',
        args: { ServerName: 'other_server', ToolName: 'rp_commit_turn', Arguments: {} },
      }),
    ).toBeNull();
    const direct = extractAgyTavernToolCall({
      name: 'mcp_agy-tavern_agy-tavern_rp_ext_call',
      args: { extension: 'dice', action: 'roll', args: { expr: '1d100' } },
    });
    expect(direct?.toolName).toBe('rp_ext_call');
    const wrapped = extractAgyTavernToolCall({
      name: 'call_mcp_tool',
      args: {
        ServerName: 'agy-tavern_agy-tavern',
        ToolName: 'rp_ext_call',
        Arguments: { extension: 'dice', action: 'roll', args: { expr: '1d100' } },
      },
    });
    expect(wrapped?.toolName).toBe('rp_ext_call');
    expect(hashCanonicalToolArgs(direct!.toolArgs)).toBe(hashCanonicalToolArgs(wrapped!.toolArgs));
    // Optional top-level routing keys don't perturb the canonical args hash
    expect(
      hashCanonicalToolArgs({ ...direct!.toolArgs, campaignId: 'camp_1', branchId: 'main_arc1' }),
    ).toBe(hashCanonicalToolArgs(direct!.toolArgs));
  });
});
