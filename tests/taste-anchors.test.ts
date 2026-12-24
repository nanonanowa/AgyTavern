import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TavernStore } from '../src/shared/storage.js';
import { buildCampaignRadarIndex, validateDataDirectory } from '../src/shared/data-guard.js';
import { exportCampaignBundle, importCampaignBundle } from '../src/shared/export-import.js';
import { createDefaultNarrativePreset } from '../src/shared/default-preset.js';
import { runEditorPreInvocation } from '../src/hooks/editor-pre-invocation.js';
import { runCodexDirector } from '../src/hooks/codex-director.js';
import { bindConversationAndBuildSessionStart } from '../src/shared/session-binder.js';

function createTempStore() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-taste-'));
  const store = new TavernStore(tmpRoot);
  return { tmpRoot, store };
}

function makeCard(id: string, name: string) {
  return {
    id,
    name,
    description: '测试角色描述',
    personality: '冷静克制',
    scenario: '深夜画室',
    firstMessage: '灯还亮着。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
  };
}

function makePreset(id: string, name: string) {
  const base = createDefaultNarrativePreset();
  return {
    ...base,
    id,
    name,
  };
}

describe('4-layer Taste Anchors (global -> card -> card×preset -> campaign)', () => {
  it('stores, merges in precedence order, survives card re-saves, tracks in card git repo, and cleans up on clear', () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const card = store.saveCard(makeCard('雾钟工坊', '雾钟工坊'));
      const pGemini = store.savePreset(makePreset('preset_gemini_custom', 'Gemini 自改'));
      const pAstra = store.savePreset(makePreset('preset_director_b', '导演预设 B'));
      store.saveConfig({ activePresetId: pGemini.id });

      const camp = store.createCampaign({
        name: '雾钟测试局',
        cardId: card.id,
        presetId: pAstra.id,
        userName: '林晚',
      });

      // 1. Single-layer behavior returns raw trimmed text without wrapper headers
      store.saveCardTasteAnchors(card.id, '- 卡级：保持精密物理尺度。');
      expect(store.getEffectiveTasteAnchors(camp.id)).toBe('- 卡级：保持精密物理尺度。');

      // 2. Add global, card×preset (for BOTH presets), and campaign layers
      store.saveGlobalTasteAnchors('- 全局：严禁二选一反问句收尾。');
      store.saveCardPresetTasteAnchors(card.id, pGemini.id, '- Gemini特调：压低煽情浓度。');
      store.saveCardPresetTasteAnchors(card.id, pAstra.id, '- Astra特调：高潮放开情绪与内心清算。');
      store.saveCampaignTasteAnchors(camp.id, '- 本局：保持夜车巡演氛围。');

      // Card×preset list shows both presets cleanly
      const listed = store.listCardPresetTasteAnchors(card.id);
      expect(listed.map((x) => x.presetId)).toEqual(['preset_director_b', 'preset_gemini_custom'].sort((a, b) => a.localeCompare(b)));

      // Effective merge for camp (bound to pAstra) pulls pAstra override, NOT pGemini
      const mergedAstra = store.getEffectiveTasteAnchors(camp.id);
      expect(mergedAstra).toContain('全局 → 角色卡 → 角色卡 × 预设 → 本局专属');
      expect(mergedAstra).toContain('全局：严禁二选一反问句收尾');
      expect(mergedAstra).toContain('卡级：保持精密物理尺度');
      expect(mergedAstra).toContain('Astra特调：高潮放开情绪与内心清算');
      expect(mergedAstra).toContain('本局：保持夜车巡演氛围');
      expect(mergedAstra).not.toContain('Gemini特调');

      // Verify strict general -> specific ordering
      const idxGlobal = mergedAstra.indexOf('### 全局写作 Taste 锚点');
      const idxCard = mergedAstra.indexOf('### 角色卡专属 Taste 锚点');
      const idxCardPreset = mergedAstra.indexOf('### 角色卡 × 预设特调 Taste 锚点');
      const idxCamp = mergedAstra.indexOf('### 本局专属 Taste 锚点');
      expect(idxGlobal).toBeGreaterThan(-1);
      expect(idxCard).toBeGreaterThan(idxGlobal);
      expect(idxCardPreset).toBeGreaterThan(idxCard);
      expect(idxCamp).toBeGreaterThan(idxCardPreset);

      // Switching preset override pulls pGemini instead of pAstra
      const mergedGemini = store.getEffectiveTasteAnchors(camp.id, { presetId: pGemini.id });
      expect(mergedGemini).toContain('Gemini特调：压低煽情浓度');
      expect(mergedGemini).not.toContain('Astra特调');

      // Re-saving the character card MUST NOT delete or overwrite taste-anchors.md or taste-by-preset/
      store.saveCard({ ...card, description: '更新后的角色描述' });
      expect(store.getCardTasteAnchors(card.id).trim()).toBe('- 卡级：保持精密物理尺度。');
      expect(store.getCardPresetTasteAnchors(card.id, pAstra.id).trim()).toBe(
        '- Astra特调：高潮放开情绪与内心清算。',
      );

      // Card git repo tracks taste anchor commits cleanly and data validation passes with 0 issues
      const gitLog = execFileSync('git', ['-C', store.cardDir(card.id), 'log', '--oneline'], {
        encoding: 'utf8',
      });
      expect(gitLog).toContain('taste: update card taste anchors');
      expect(gitLog).toContain('taste: update card×preset taste anchors');
      expect(validateDataDirectory(store.dataDir)).toEqual([]);

      // Clearing card×preset removes the file and cleans empty dir when all removed
      store.saveCardPresetTasteAnchors(card.id, pGemini.id, '');
      store.saveCardPresetTasteAnchors(card.id, pAstra.id, '   ');
      expect(store.listCardPresetTasteAnchors(card.id)).toEqual([]);
      expect(fs.existsSync(path.join(store.cardDir(card.id), 'taste-by-preset'))).toBe(false);

      // Clearing card taste removes taste-anchors.md
      store.saveCardTasteAnchors(card.id, '');
      expect(store.getCardTasteAnchors(card.id)).toBe('');
      expect(fs.existsSync(path.join(store.cardDir(card.id), 'taste-anchors.md'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects path traversal and missing cards on save', () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const card = store.saveCard(makeCard('card_safe', '安全卡'));
      expect(() => store.saveCardTasteAnchors('../escape', 'bad')).toThrow();
      expect(() => store.saveCardTasteAnchors('nonexistent_card', 'bad')).toThrow('未找到角色卡');
      expect(() => store.saveCardPresetTasteAnchors(card.id, '../escape', 'bad')).toThrow();
      expect(store.getCardTasteAnchors('../escape')).toBe('');
      expect(store.getCardPresetTasteAnchors(card.id, '../escape')).toBe('');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('injects all 4 layers in Agy SessionStart, Codex Director, Editor --campaign, Radar Index, and Bundle Export/Import', async () => {
    const { tmpRoot, store } = createTempStore();
    const importRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-taste-import-'));
    try {
      const card = store.saveCard(makeCard('card_workshop', '星光工坊'));
      const pGemini = store.savePreset(makePreset('preset_gemini', 'Gemini 预设'));
      const pAstra = store.savePreset(makePreset('preset_astra', 'Astra 预设'));
      store.saveConfig({ activePresetId: pGemini.id });

      const camp = store.createCampaign({
        name: '星光测试局',
        cardId: card.id,
        presetId: pAstra.id,
        userName: '林晚',
      });

      store.saveGlobalTasteAnchors('G_RULE_ALPHA');
      store.saveCardTasteAnchors(card.id, 'C_RULE_BETA');
      store.saveCardPresetTasteAnchors(card.id, pAstra.id, 'CP_RULE_ASTRA');
      store.saveCardPresetTasteAnchors(card.id, pGemini.id, 'CP_RULE_GEMINI');
      store.saveCampaignTasteAnchors(camp.id, 'CAMP_RULE_DELTA');

      // 1. Radar Index reports all 4 layers accurately
      const radar = buildCampaignRadarIndex(store, camp.id);
      expect(radar.tasteAnchors.globalCharCount).toBe('G_RULE_ALPHA'.length);
      expect(radar.tasteAnchors.cardCharCount).toBe('C_RULE_BETA'.length);
      expect(radar.tasteAnchors.cardPresetCharCount).toBe('CP_RULE_ASTRA'.length);
      expect(radar.tasteAnchors.campaignCharCount).toBe('CAMP_RULE_DELTA'.length);
      expect(radar.formattedMarkdown).toContain('card×preset=');

      // 2. Agy SessionStart binder injects all 4 layers for Astra
      const bound = await bindConversationAndBuildSessionStart({
        store,
        campaignId: camp.id,
        conversationId: 'conv-taste-1',
      });
      const agyText = (bound?.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(agyText).toContain('G_RULE_ALPHA');
      expect(agyText).toContain('C_RULE_BETA');
      expect(agyText).toContain('CP_RULE_ASTRA');
      expect(agyText).toContain('CAMP_RULE_DELTA');
      expect(agyText).not.toContain('CP_RULE_GEMINI');

      // 3. Codex Director on a separate campaign sharing the same card + Astra preset
      const campCodex = store.createCampaign({
        name: '星光局Codex',
        cardId: card.id,
        presetId: pAstra.id,
        userName: '林晚',
      });
      store.saveCampaignTasteAnchors(campCodex.id, 'CAMP_CODEX_ONLY');
      const transcript = path.join(tmpRoot, 'rollout-taste.jsonl');
      fs.writeFileSync(
        transcript,
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-t1' } }) + '\n',
      );
      await runCodexDirector(store, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'codex-t1',
        turn_id: 't0',
        prompt: `/rp ${campCodex.id}`,
        transcript_path: transcript,
      });
      const codexTurn = await runCodexDirector(store, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'codex-t1',
        turn_id: 't1',
        prompt: '开始',
        transcript_path: transcript,
      });
      const codexCtx = JSON.stringify(codexTurn);
      expect(codexCtx).toContain('G_RULE_ALPHA');
      expect(codexCtx).toContain('C_RULE_BETA');
      expect(codexCtx).toContain('CP_RULE_ASTRA');
      expect(codexCtx).toContain('CAMP_CODEX_ONLY');
      expect(codexCtx).not.toContain('CAMP_RULE_DELTA');
      expect(codexCtx).not.toContain('CP_RULE_GEMINI');

      // 4. Editor `/rp-preset preset_gemini --campaign <camp>` switches card×preset layer to Gemini!
      const editorRes = await runEditorPreInvocation(
        {
          conversationId: 'conv-ed-taste',
          invocationNum: 0,
          lastUserInput: `/rp-preset preset_gemini --campaign ${camp.id}`,
        },
        tmpRoot,
      );
      const editorText = (editorRes.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(editorText).toContain('G_RULE_ALPHA');
      expect(editorText).toContain('C_RULE_BETA');
      expect(editorText).toContain('CP_RULE_GEMINI');
      expect(editorText).toContain('CAMP_RULE_DELTA');
      expect(editorText).not.toContain('CP_RULE_ASTRA');

      // 5. Campaign bundle export/import preserves card & card×preset taste anchors
      const bundle = exportCampaignBundle(store, camp.id);
      expect(bundle.cardTasteAnchors?.trim()).toBe('C_RULE_BETA');
      expect(bundle.cardPresetTasteAnchors?.preset_astra).toBe('CP_RULE_ASTRA');
      expect(bundle.cardPresetTasteAnchors?.preset_gemini).toBe('CP_RULE_GEMINI');

      const store2 = new TavernStore(importRoot);
      importCampaignBundle(store2, bundle);
      expect(store2.getCardTasteAnchors(card.id).trim()).toBe('C_RULE_BETA');
      expect(store2.getCardPresetTasteAnchors(card.id, pAstra.id).trim()).toBe('CP_RULE_ASTRA');
      expect(store2.getCardPresetTasteAnchors(card.id, pGemini.id).trim()).toBe('CP_RULE_GEMINI');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(importRoot, { recursive: true, force: true });
    }
  });

  it('saves and reads all 4 Taste Anchor scopes over MCP rp_app_dispatch', async () => {
    const { tmpRoot, store } = createTempStore();
    const client = new Client({ name: 'taste-mcp-test', version: '1' });
    try {
      const card = store.saveCard(makeCard('card_mcp', '雾钟卡'));
      const p1 = store.savePreset(makePreset('preset_one', '预设一'));
      const p2 = store.savePreset(makePreset('preset_two', '预设二'));
      store.saveConfig({ activePresetId: p1.id });
      const camp = store.createCampaign({
        name: '测试剧目',
        cardId: card.id,
        presetId: p1.id,
      });
      store.saveConfig({ activeCampaignId: camp.id });

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve('dist/server/index.js')],
        env: {
          ...process.env,
          AGY_TAVERN_WORKSPACE: tmpRoot,
        },
      });
      await client.connect(transport);

      const dispatch = async (action: string, payload: Record<string, unknown>) => {
        const res = await client.callTool({
          name: 'rp_app_dispatch',
          arguments: { action, payload },
        });
        return (res as { structuredContent?: Record<string, unknown> }).structuredContent || {};
      };

      await dispatch('save_taste', { scope: 'global', markdown: 'MCP_GLOBAL' });
      await dispatch('save_taste', { scope: 'card', cardId: card.id, markdown: 'MCP_CARD' });
      await dispatch('save_taste', {
        scope: 'card_preset',
        cardId: card.id,
        presetId: p1.id,
        markdown: 'MCP_CP_1',
      });
      await dispatch('save_taste', {
        scope: 'card_preset',
        cardId: card.id,
        presetId: p2.id,
        markdown: 'MCP_CP_2',
      });
      const finalState = await dispatch('save_taste', {
        scope: 'campaign',
        markdown: 'MCP_CAMP',
      });

      const ta = finalState.tasteAnchors as {
        global: string;
        card: string;
        cardPreset: string;
        campaign: string;
        cardId: string;
        presetId: string;
        cardPresetMap: Record<string, string>;
      };
      expect(ta.global.trim()).toBe('MCP_GLOBAL');
      expect(ta.card.trim()).toBe('MCP_CARD');
      expect(ta.cardPreset.trim()).toBe('MCP_CP_1');
      expect(ta.campaign.trim()).toBe('MCP_CAMP');
      expect(ta.cardId).toBe(card.id);
      expect(ta.presetId).toBe(p1.id);
      expect(ta.cardPresetMap[p1.id]).toBe('MCP_CP_1');
      expect(ta.cardPresetMap[p2.id]).toBe('MCP_CP_2');
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
