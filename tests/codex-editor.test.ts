import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runCodexEditor } from '../src/hooks/codex-editor.js';
import { runCodexDirector } from '../src/hooks/codex-director.js';
import { readSession } from '../src/shared/codex-session.js';
import { createDefaultNarrativePreset } from '../src/shared/default-preset.js';
import { TavernStore } from '../src/shared/storage.js';

describe('Codex Editor', () => {
  it('loads editor style, switches Taste without acquiring a Director binding and leaves ordinary input alone', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-'));
    try {
      const store = new TavernStore(root);
      const preset = createDefaultNarrativePreset();
      preset.modules[0].content = '字句凝练';
      preset.modules[1].content = '此模块停用';
      preset.modules[1].enabled = false;
      preset.modules[2].placement = 'tail';
      preset.modules[2].content = '不要省略尾注';
      store.savePreset(preset);
      store.saveConfig({ activePresetId: preset.id });
      const camp = store.createCampaign({ name: '钟楼', cardId: '' });
      store.saveGlobalTasteAnchors('保留留白');
      store.saveCampaignTasteAnchors(camp.id, '强调钟声');
      const start = { hook_event_name: 'SessionStart', session_id: 'editor', source: 'startup' };
      const initial = JSON.stringify(await runCodexEditor(store, start));
      for (const text of ['字句凝练', '不要省略尾注', '保留留白', 'studio-cli.mjs']) expect(initial).toContain(text);
      for (const text of ['强调钟声', '此模块停用', 'read_file']) expect(initial).not.toContain(text);
      expect(await runCodexEditor(store, { ...start, source: 'resume' })).toEqual({});
      const submit = (prompt: string) =>
        runCodexEditor(store, {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'editor',
          prompt,
        });
      expect(await submit('修改角色卡')).toEqual({});
      expect(JSON.stringify(await submit('/rp-preset --campaign ' + camp.id))).toContain('强调钟声');
      expect(JSON.stringify(await submit('/rp-preset list'))).toContain(preset.name);
      expect(readSession(store, 'editor')).toBeNull();
      expect(store.getActiveBranch(camp.id)?.conversationId).toBeUndefined();
      await runCodexDirector(store, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'director',
        turn_id: 't',
        prompt: '/rp ' + camp.id,
      });
      await expect(runCodexEditor(store, { ...start, session_id: 'director' })).rejects.toThrow('独立');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('exposes read-only Studio MCP tools, enforces explicit campaign/branch IDs, and recalls Codex OOC discussions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-mcp-'));
    const client = new Client({ name: 'editor-test', version: '1' });
    try {
      const store = new TavernStore(root);
      const wb = store.saveWorldbook({
        id: 'lore_clock',
        name: '钟塔志',
        importedAt: new Date().toISOString(),
        entries: [
          {
            uid: 'e1',
            comment: '铜钟禁忌',
            content: '午夜不可敲响铜钟。',
            keys: ['铜钟'],
            enabled: true,
            secondaryKeys: [],
            constant: false,
            selective: false,
            order: 0,
            position: 'in_chat',
            depth: 0,
            useRegex: false,
          },
        ],
      });
      const camp = store.createCampaign({ name: '雾港', cardId: '', activeWorldbookIds: [wb.id] });
      const transcript = path.join(root, 'dir_t1.jsonl');
      fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'dir_t1' } }) + '\n');
      await runCodexDirector(store, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'dir_t1',
        turn_id: 'bind',
        prompt: '/rp ' + camp.id,
        transcript_path: transcript,
      });
      await runCodexDirector(store, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'dir_t1',
        turn_id: 'ooc1',
        prompt: '/ooc 这段对话太直白了，留一点试探感',
        transcript_path: transcript,
      });
      // Multi-block OOC reply should still be preserved for Editor recall
      for (const text of ['明白，后续收掉心理总结。', '我会把试探感落在停顿和眼神里。']) {
        fs.appendFileSync(
          transcript,
          JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text }],
              internal_chat_message_metadata_passthrough: { turn_id: 'ooc1' },
            },
          }) + '\n',
        );
      }
      await runCodexDirector(store, { hook_event_name: 'Stop', session_id: 'dir_t1', turn_id: 'ooc1' });
      store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '推门',
        game: '门后一片漆黑。',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        conversationId: 'codex:dir_t1',
      });

      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['node_modules/vite-node/vite-node.mjs', 'src/server/index.ts'],
          env: { AGY_TAVERN_WORKSPACE: root, AGY_TAVERN_HOST: 'codex-editor', HOME: root },
        }),
      );

      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
        'rp_cg_studio',
        'rp_inspect_campaign_index',
        'rp_list_sessions',
        'rp_read_reference',
        'rp_recall_floors',
        'rp_search_lore',
        'rp_validate_data',
      ]);

      // Write tools are blocked
      expect((await client.callTool({ name: 'rp_commit_turn', arguments: { game: 'nope' } })).isError).toBe(true);
      // Explicit campaignId is required
      expect((await client.callTool({ name: 'rp_recall_floors', arguments: { mode: 'chat' } })).isError).toBe(true);
      expect((await client.callTool({ name: 'rp_search_lore', arguments: { query: '铜钟' } })).isError).toBe(true);
      expect((await client.callTool({ name: 'rp_inspect_campaign_index', arguments: {} })).isError).toBe(true);

      // Valid read-only calls succeed and surface Codex OOC discussions + codex://threads/ links
      const oocRecall = await client.callTool({
        name: 'rp_recall_floors',
        arguments: { campaignId: camp.id, mode: 'chat' },
      });
      expect(oocRecall.isError).toBeFalsy();
      expect(JSON.stringify(oocRecall)).toContain('留一点试探感');
      expect(JSON.stringify(oocRecall)).toContain('我会把试探感落在停顿和眼神里');

      const loreRes = await client.callTool({
        name: 'rp_search_lore',
        arguments: { campaignId: camp.id, query: '铜钟' },
      });
      expect(loreRes.isError).toBeFalsy();
      expect(JSON.stringify(loreRes)).toContain('午夜不可敲响铜钟');

      const sessionsRes = await client.callTool({ name: 'rp_list_sessions', arguments: {} });
      expect(sessionsRes.isError).toBeFalsy();
      expect(JSON.stringify(sessionsRes)).toContain('codex://threads/dir_t1');
      expect(JSON.stringify(sessionsRes)).not.toContain('conversation://codex:');

      // Multi-branch campaigns require explicit branchId in Editor
      store.saveBranch(camp.id, {
        id: 'br_fork_2',
        label: '分支 2',
        arcNumber: 1,
        kind: 'fork',
        parentBranchId: 'main_arc1',
        compactionCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      expect(
        (await client.callTool({ name: 'rp_recall_floors', arguments: { campaignId: camp.id, floors: [1] } })).isError,
      ).toBe(true);
      expect(
        (
          await client.callTool({
            name: 'rp_recall_floors',
            arguments: { campaignId: camp.id, branchId: 'main_arc1', floors: [1] },
          })
        ).isError,
      ).toBeFalsy();

      // codex-config.mjs outputs separate director & editor TOML fragments
      const dirToml = execFileSync(process.execPath, ['scripts/codex-config.mjs', 'director', root], {
        encoding: 'utf8',
      });
      const edToml = execFileSync(process.execPath, ['scripts/codex-config.mjs', 'editor', root], {
        encoding: 'utf8',
      });
      expect(dirToml).toContain('compact_prompt =');
      expect(dirToml).toContain('AGY_TAVERN_HOST = "codex"');
      expect(dirToml).not.toContain('AGY_TAVERN_READER=1');
      expect(edToml).not.toContain('compact_prompt =');
      expect(edToml).toContain('AGY_TAVERN_HOST = "codex-editor"');
      expect(edToml).not.toContain('AGY_TAVERN_READER=1');
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
});
