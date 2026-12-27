import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runCodexDirector } from '../src/hooks/codex-director.js';
import { acquireCodexLock, readSession } from '../src/shared/codex-session.js';
import { TavernStore } from '../src/shared/storage.js';
import { getBranchAncestryTurns } from '../src/shared/branch-engine.js';

let root: string;
let store: TavernStore;
let client: Client | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-director-'));
  store = new TavernStore(root);
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

async function connect() {
  client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['node_modules/vite-node/vite-node.mjs', 'src/server/index.ts'],
      env: { AGY_TAVERN_WORKSPACE: root, AGY_TAVERN_HOST: 'codex', HOME: root },
    }),
  );
  return client;
}

function thread(session_id: string) {
  const transcript_path = path.join(root, session_id + '.jsonl');
  fs.writeFileSync(
    transcript_path,
    JSON.stringify({ type: 'session_meta', payload: { id: session_id } }) + '\n',
  );
  function submit(turn_id: string, prompt: string) {
    return runCodexDirector(store, {
      hook_event_name: 'UserPromptSubmit',
      session_id,
      turn_id,
      prompt,
      transcript_path,
    });
  }
  function stop(turn_id: string) {
    return runCodexDirector(store, { hook_event_name: 'Stop', session_id, turn_id });
  }
  function append(turn_id: string, ...items: object[]) {
    for (const item of items) {
      fs.appendFileSync(
        transcript_path,
        JSON.stringify({
          type: 'response_item',
          payload: { ...item, internal_chat_message_metadata_passthrough: { turn_id } },
        }) + '\n',
      );
    }
  }
  function write(turn: string, body: string, call = 'call') {
    append(
      turn,
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: body }] },
      { type: 'function_call', name: 'rp_commit_turn', call_id: call },
    );
  }
  function meta(turn_id: string, callId = 'call') {
    return { threadId: session_id, callId, 'x-codex-turn-metadata': { thread_id: session_id, turn_id } };
  }
  function commit(turn: string, args: Record<string, unknown> = {}, call?: string) {
    return client!.callTool({ name: 'rp_commit_turn', _meta: meta(turn, call), arguments: args });
  }
  return { submit, stop, write, append, meta, commit, transcript_path };
}

describe('Codex Director', () => {
  it('only binds on explicit startup and rejects branch fallback, foreign owners and re-binding', async () => {
    const a = thread('a');
    const b = thread('b');
    const camp = store.createCampaign({ name: 'one', cardId: '' });
    const other = store.createCampaign({ name: 'two', cardId: '' });
    store.saveConfig({ activeCampaignId: other.id });
    expect(await a.submit('idle', '普通聊天')).toEqual({});
    expect(readSession(store, 'a')).toBeNull();
    await expect(a.submit('bad', '/rp ' + camp.id + ' missing')).rejects.toThrow('分支');
    expect(store.getActiveBranch(camp.id)?.conversationId).toBeUndefined();
    await a.submit('start', '/rp ' + camp.id);
    expect(readSession(store, 'a')).toMatchObject({ turnCount: 0, branchId: 'main_arc1' });
    expect(store.getConfig().activeCampaignId).toBe(other.id);
    expect(store.getActiveTurnContext()).toBeNull();
    await expect(b.submit('bind', '/rp ' + camp.id)).rejects.toThrow('已有绑定');
    await expect(a.submit('bind', '/rp ' + other.id)).rejects.toThrow('已有绑定');
    fs.copyFileSync(b.transcript_path, a.transcript_path);
    await expect(a.submit('mismatch', 'action')).rejects.toThrow('记录与当前线程不一致');
    expect(readSession(store, 'a')?.active).toBeUndefined();
  });

  it('loads the preset lazily, shares triggered lore across OOC and theater and handles delayed Stop', async () => {
    const book = store.saveWorldbook({
      id: 'bells',
      name: 'bells',
      importedAt: new Date().toISOString(),
      entries: [
        {
          uid: 'bell',
          comment: '钟',
          content: '钟楼有三层',
          keys: ['钟楼'],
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
    const c = store.createCampaign({ name: 'port', cardId: '', activeWorldbookIds: [book.id] });
    const a = thread('a');
    await a.submit('start', '/rp ' + c.id);
    const context = JSON.stringify(await a.submit('ooc', '@[Quote] /ooc 钟楼有几层？'));
    expect(context).toContain('当前剧目');
    expect(context).toContain('钟楼有三层');
    expect(context).not.toContain('mcp_agy-tavern');
    expect(readSession(store, 'a')?.active?.canCommit).toBe(false);
    await a.submit('toggle', '/ooc on');
    await a.submit('chat', '继续讨论');
    expect(readSession(store, 'a')?.active?.canCommit).toBe(false);
    await a.submit('end', '/ooc off');
    const next = JSON.stringify(await a.submit('play', '去钟楼'));
    expect(next).not.toContain('当前剧目');
    expect(next).not.toContain('钟楼有三层');
    expect(next).not.toContain('修订提示');
    await a.stop('chat');
    expect(readSession(store, 'a')?.active?.canCommit).toBe(true);
    await a.stop('play');
    expect(readSession(store, 'a')?.active).toBeUndefined();
    await a.submit('partial', '继续');
    await runCodexDirector(store, { hook_event_name: 'Interrupt', session_id: 'a', turn_id: 'partial' });
    expect(readSession(store, 'a')?.active).toBeUndefined();
  });

  it('routes interleaved MCP commits independently, deduplicates retries and keeps revisions on the same floor', async () => {
    const mcp = await connect();
    expect((await mcp.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'rp_app_dispatch',
      'rp_cg_studio',
      'rp_commit_turn',
      'rp_ext_call',
      'rp_list_sessions',
      'rp_open_reader',
      'rp_read_reference',
      'rp_recall_floors',
      'rp_search_lore',
    ]);
    const a = thread('a');
    const b = thread('b');
    const one = store.createCampaign({ name: 'one', cardId: '' });
    const two = store.createCampaign({ name: 'two', cardId: '' });
    await a.submit('bind', '/rp ' + one.id);
    await b.submit('bind', '/rp ' + two.id);
    await a.submit('act', '开门');
    await b.submit('act', '出海');
    store.saveActiveTurnContext({
      campaignId: two.id,
      branchId: 'main_arc1',
      conversationId: 'wrong',
      arcNumber: 1,
      updatedAt: new Date().toISOString(),
    });
    a.write('wrong-turn', '不应归档');
    a.write('act', '门开了。');
    b.write('act', '船开了。');
    const [first, second] = await Promise.all([
      a.commit('act', {
        game: '任意正文',
        userMessage: '伪造输入',
        panels: [{ key: 'items', title: '道具', content: '钥匙', persist: true }],
      }),
      b.commit('act'),
    ]);
    expect(first.isError || second.isError).toBeFalsy();
    expect(first.structuredContent).toBeUndefined();
    expect(JSON.stringify(first)).not.toContain('门开了');
    expect((await a.commit('act', {}, 'retry')).isError).toBeFalsy();
    expect(store.readAllTurns(one.id)).toMatchObject([
      { game: '门开了。', userMessage: '开门', codex: { threadId: 'a', turnId: 'act', callId: 'call' } },
    ]);
    expect(store.readAllTurns(two.id)).toMatchObject([{ game: '船开了。', userMessage: '出海' }]);
    await a.submit('talk', '/ooc 换一个写法');
    expect((await a.commit('talk')).isError).toBe(true);
    expect(JSON.stringify(await a.submit('revise', '重写'))).toContain('修订提示');
    a.write('revise', '门吱呀一声开了。');
    expect((await a.commit('revise', { amend: true })).isError).toBeFalsy();
    const { currentArcTurns } = getBranchAncestryTurns({
      store,
      campaign: one,
      branch: store.getActiveBranch(one.id)!,
    });
    expect(currentArcTurns).toMatchObject([
      {
        floor: 1,
        game: '门吱呀一声开了。',
        userMessage: '开门',
        revisionNumber: 2,
        panels: [{ content: '钥匙' }],
      },
    ]);
    expect(store.getActiveTurnContext()?.conversationId).toBe('wrong');
  }, 15000);

  it('refuses stale turns, missing metadata, conflicting routing and missing or ambiguous prose', async () => {
    const mcp = await connect();
    const a = thread('a');
    const camp = store.createCampaign({ name: 'one', cardId: '' });
    store.saveConfig({ activeCampaignId: camp.id });
    expect((await mcp.callTool({ name: 'rp_commit_turn', arguments: { game: 'x' } })).isError).toBe(
      true,
    );
    expect((await a.commit('unbound')).isError).toBe(true);
    await a.submit('bind', '/rp ' + camp.id);
    await a.submit('act', '开门');
    expect((await a.commit('stale')).isError).toBe(true);
    const meta = a.meta('act');
    expect(
      (await mcp.callTool({ name: 'rp_commit_turn', _meta: { ...meta, threadId: 'other' } })).isError,
    ).toBe(true);
    expect((await a.commit('act', { game: 'x' })).isError).toBe(true);
    a.append('act', {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '进度' }],
    });
    a.write('act', '正文');
    expect((await a.commit('act')).isError).toBe(true);
    await a.submit('next', '再试');
    a.write('next', '正文');
    expect((await a.commit('next', { campaignId: 'other' })).isError).toBe(true);
    expect((await a.commit('next', {}, 'other')).isError).toBe(true);
    const unlock = acquireCodexLock(store, 'a');
    try {
      expect((await a.commit('next')).isError).toBe(true);
    } finally {
      unlock();
    }
    store.saveBranch(camp.id, { ...store.getActiveBranch(camp.id)!, conversationId: 'someone-else' });
    expect((await a.commit('next')).isError).toBe(true);
    expect(store.readAllTurns(camp.id)).toHaveLength(0);
  }, 15000);
});

describe('Codex long sessions',()=>{
  it('recovers interrupted deltas and metadata-only replies, retaining the original user input',async()=>{
    await connect();
    const {partialFile}=await import('../src/shared/codex-session.js');
    const a=thread('continuation');
    const camp=store.createCampaign({name:'灯塔 工作间',cardId:''});
    await a.submit('start','/rp '+camp.name);
    await a.submit('open','推开门。');
    fs.writeFileSync(partialFile(store,'continuation','open'),'灯火');
    await runCodexDirector(store,{hook_event_name:'Interrupt',session_id:'continuation',turn_id:'open'});
    const resumed=await a.submit('resume','/continue');
    expect(JSON.stringify(resumed)).toContain('灯火');
    a.write('resume','摇晃。');
    expect((await a.commit('resume')).isError).toBeFalsy();
    await a.stop('resume');
    expect(await a.submit('empty','/continue')).toMatchObject({decision:'block'});
    await a.submit('next','关门。');
    a.append('next',{type:'message',role:'assistant',content:[{type:'output_text',text:'一片寂静。'}]});
    await a.stop('next');
    await a.submit('fill','/continue 只补元数据');
    a.append('fill',{type:'function_call',name:'rp_commit_turn',call_id:'call'});
    expect((await a.commit('fill',{summary:'已关门'})).isError).toBeFalsy();
    expect(store.readAllTurns(camp.id)).toMatchObject([
      {floor:1,userMessage:'推开门。',game:'灯火摇晃。'},
      {floor:2,userMessage:'关门。',game:'一片寂静。',status:{summary:'已关门'}}]);
  },15000);

  it('restores the last N verbatim turns and persisted panels once, without replaying start processors', async()=>{
    const a=thread('compact');
    const camp=store.createCampaign({name:'toy',cardId:''});
    store.saveCampaign({...camp,keepTailTurns:1});
    await a.submit('bind','/rp '+camp.id);
    await a.submit('play','go');
    await a.stop('play');
    for (const text of ['旧楼原文','最新正文'])store.appendTurn(camp.id,{game:text,mode:'theater',userMessage:'行动',options:[],comment:'',branchId:'main_arc1'});
    store.saveCampaignVars(camp.id,{_persistedPanels:[{key:'gear',title:'道具',content:'铜钥匙',updatedFloor:2}]},'main_arc1');
    await runCodexDirector(store,{hook_event_name:'PostCompact',session_id:'compact',turn_id:'auto'});
    const load=JSON.stringify(await runCodexDirector(store,{hook_event_name:'SessionStart',session_id:'compact',source:'compact'}));
    expect(load).toContain('最新正文');
    expect(load).toContain('铜钥匙');
    expect(load).not.toContain('旧楼原文');
    expect(load).not.toContain('mcp_agy-tavern');
    expect(JSON.stringify(await a.submit('next','继续'))).not.toContain('最新正文');
    await a.stop('next');
    await runCodexDirector(store,{hook_event_name:'PostCompact',session_id:'compact',turn_id:'manual'});
    expect(JSON.stringify(await a.submit('fallback','继续'))).toContain('最新正文');
  });

  it('runs local slash commands without creating a floor, while rolls with actions reach the director',async()=>{
    const a=thread('roll');
    const c=store.createCampaign({name:'骰子',cardId:'',activeExtensionIds:['dice']});
    await a.submit('bind','/rp '+c.id);
    const local=await a.submit('roll','/r 1d100');
    expect(local).toMatchObject({decision:'block'});
    expect(JSON.stringify(local)).toContain('🎲');
    expect(readSession(store,'roll')?.turnCount).toBe(0);
    expect(JSON.stringify(await a.submit('sessions','/sessions'))).toContain('codex://threads/roll');
    expect(JSON.stringify(await a.submit('play','/r 1d100<=50 撬锁'))).toContain('1d100');
    expect(readSession(store,'roll')?.active?.canCommit).toBe(true);
    expect(store.readAllTurns(c.id)).toHaveLength(0);
  });
  it('projects a fork and revert before folding revisions, without losing original records or branch vars', async()=>{
    const {projectHistory}=await import('../src/shared/codex-timeline.js');
    const {verifyReaderTarget}=await import('../src/server/codex-reader.js');
    const a=thread('original');
    const c=store.createCampaign({name:'灯塔',cardId:''});
    await a.submit('bind','/rp '+c.id);
    await a.submit('play','打开盒子');
    const branchId='main_arc1';
    const raw={branchId,mode:'theater' as const,userMessage:'打开盒子',options:[],comment:'',conversationId:'codex:original'};
    const first=store.appendTurn(c.id,{...raw,game:'原稿',varsSnapshot:{key:1},codex:{threadId:'original',turnId:'play',callId:'x'}});
    await a.stop('play');
    await a.submit('edit','重写');
    const second=store.appendTurn(c.id,{...raw,game:'改稿',varsSnapshot:{key:2},amendsTurnId:first.id,codex:{threadId:'original',turnId:'edit',callId:'y'}},1);
    await a.stop('edit');
    store.saveCampaignVars(c.id,{key:2},branchId);
    const parent=readSession(store,'original')!;
    const child=projectHistory(store,parent,'fork',a.transcript_path,new Set(['play']));
    expect(child.turnCount).toBe(1);
    expect(store.getCampaignVars(c.id,child.branchId)).toEqual({key:1});
    expect(store.getCampaignVars(c.id,branchId)).toEqual({key:2});
    const view={campaignId:c.id,branchId:child.branchId,head:first.id};
    expect(()=>verifyReaderTarget(store,'fork',view)).not.toThrow();
    expect(()=>verifyReaderTarget(store,'fork',{...view,head:second.id})).toThrow('楼层');
    expect(()=>verifyReaderTarget(store,'original',view)).toThrow('不匹配');
    projectHistory(store,parent,'original',a.transcript_path,new Set());
    expect(store.getCampaignVars(c.id,branchId)).toEqual({});
    expect(store.readAllTurns(c.id)).toHaveLength(2);
    expect(getBranchAncestryTurns({store,campaign:c,branch:store.getBranch(c.id,branchId)!}).currentArcTurns).toEqual([]);
    expect(getBranchAncestryTurns({store,campaign:c,branch:store.getBranch(c.id,child.branchId)!}).currentArcTurns).toMatchObject([{game:'原稿'}]);
  });

  it('tracks token usage, triggered lore notices, slash aliases, and splice amend retries', async () => {
    await connect();
    store.saveConfig({ showLoreTriggerNotice: true });
    const book = store.saveWorldbook({
      id: 'harbor',
      name: '海港档案',
      importedAt: new Date().toISOString(),
      entries: [
        {
          uid: 'fog',
          comment: '迷雾灯塔',
          content: '每逢大雾，灯塔会响三声雾笛。',
          keys: ['雾笛'],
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
    const camp = store.createCampaign({ name: '港湾', cardId: '', activeWorldbookIds: [book.id] });
    const a = thread('telemetry');
    await a.submit('bind', '/rp ' + camp.id);

    // Bare /ooc shows local help without creating an active turn
    const help = await a.submit('help', '/ooc');
    expect(help).toMatchObject({ decision: 'block' });
    expect(JSON.stringify(help)).toContain('剧场模式');
    expect(readSession(store, 'telemetry')?.turnCount).toBe(0);

    // Chinese aliases for /ooc on, plus /theater <action> exiting OOC and advancing theater
    await a.submit('on', '/ooc 开启');
    expect(readSession(store, 'telemetry')?.ooc).toBe(true);
    const actRes = await a.submit('act', '/theater 听见远处的雾笛声');
    expect(readSession(store, 'telemetry')?.ooc).toBe(false);
    expect(readSession(store, 'telemetry')?.active?.prompt).toBe('听见远处的雾笛声');
    expect(actRes).toMatchObject({ systemMessage: expect.stringContaining('迷雾灯塔') });
    expect(readSession(store, 'telemetry')?.lore?.some((r) => r.comment === '迷雾灯塔')).toBe(true);

    a.write('act', '海面起了浓雾。雾笛响了第一声，码头渐渐安静下来。');
    fs.appendFileSync(
      a.transcript_path,
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1200,
              cached_input_tokens: 900,
              output_tokens: 180,
              total_tokens: 1380,
            },
          },
        },
      }) + '\n',
    );
    expect((await a.commit('act')).isError).toBeFalsy();
    await a.stop('act');
    expect(readSession(store, 'telemetry')?.usage).toEqual({
      input_tokens: 1200,
      cached_input_tokens: 900,
      output_tokens: 180,
      total_tokens: 1380,
    });

    // Splice amend: wrong anchor fails without losing prose, retry with exact anchor succeeds in same turn
    await a.submit('splice', '局部改写后半段');
    a.write('splice', '远处的灯火忽明忽暗。', 'bad_anchor');
    const badRes = await a.commit('splice', { amend: true, amendAfterAnchor: '不存在的句子' }, 'bad_anchor');
    expect(badRes.isError).toBe(true);
    a.append('splice', { type: 'function_call', name: 'rp_commit_turn', call_id: 'good_anchor' });
    const goodRes = await a.commit('splice', { amend: true, amendAfterAnchor: '海面起了浓雾。' }, 'good_anchor');
    expect(goodRes.isError).toBeFalsy();
    await a.stop('splice');

    const turns = getBranchAncestryTurns({
      store,
      campaign: camp,
      branch: store.getActiveBranch(camp.id)!,
    }).currentArcTurns;
    expect(turns).toHaveLength(1);
    expect(turns[0].game).toContain('海面起了浓雾。');
    expect(turns[0].game).toContain('远处的灯火忽明忽暗。');
    expect(turns[0].game).not.toContain('码头渐渐安静下来');

    // /sessions 全部 alias + PostCompact clears stale token usage
    expect(JSON.stringify(await a.submit('list', '/sessions 全部'))).toContain('codex://threads/telemetry');
    await runCodexDirector(store, { hook_event_name: 'PostCompact', session_id: 'telemetry', turn_id: 'cmp' });
    expect(readSession(store, 'telemetry')?.usage).toBeUndefined();
    expect(readSession(store, 'telemetry')?.rehydrate).toBe(true);
  }, 15000);

  it('serves Codex Reader with telemetry, isolated campaign controls, ephemeral card swap, CSP and deduplicated launch', async () => {
    const { spawn } = await import('node:child_process');
    const { launchReader } = await import('../src/hooks/codex-director.js');
    const cardA = store.saveCard({
      id: 'card_a',
      name: '守望者',
      description: '守塔人',
      personality: '',
      scenario: '',
      firstMessage: '雾起来了。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const cardB = store.saveCard({
      id: 'card_b',
      name: '航海家',
      description: '船长',
      personality: '',
      scenario: '',
      firstMessage: '扬帆。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const wb = store.saveWorldbook({
      id: 'wb_sea',
      name: '海图',
      importedAt: new Date().toISOString(),
      entries: [],
    });
    const persona = store.savePersona({ id: 'p1', name: '旅人', description: '异乡客' });
    const foreign = store.createCampaign({ name: '别的剧目', cardId: cardA.id });
    store.saveConfig({ activeCampaignId: foreign.id, allowedImageDomains: ['https://img.example.com'] });

    const child = spawn(
      process.execPath,
      ['dist/server/index.js', '--codex-reader', 'reader_t1'],
      {
        env: { ...process.env, AGY_TAVERN_WORKSPACE: root, HOME: root },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('reader timeout')), 5000);
        child.once('exit', (code) => reject(new Error('reader exited ' + code)));
        child.stdout.once('data', (d) => {
          clearTimeout(timer);
          resolve(String(d).trim());
        });
      });
      const parsedUrl = new URL(url);
      const origin = parsedUrl.origin;
      const token = parsedUrl.hash.slice(1);

      // launchReader reuses the already-running Reader instead of spawning a duplicate
      expect(await launchReader(store, 'reader_t1')).toBe(url);

      // Health, localhost Host forwarding compatibility, & CSP check
      expect((await fetch(origin + '/health')).status).toBe(200);
      const localhostOrigin = `http://localhost:${parsedUrl.port}`;
      expect((await fetch(localhostOrigin + '/health')).status).toBe(200);
      const readerPage = await fetch(origin + '/reader');
      expect(readerPage.headers.get('content-security-policy')).toContain('https://img.example.com');
      expect((await fetch(origin + '/rpc', { method: 'POST' })).status).toBe(403);

      const rpc = async (action: string, payload: Record<string, unknown> = {}) => {
        const res = await fetch(origin + '/rpc', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            Origin: origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            method: 'tools/call',
            params: { name: 'rp_app_dispatch', arguments: { action, payload } },
          }),
        });
        return { status: res.status, text: await res.text() };
      };

      // Reject AGY host theme install
      expect((await rpc('update_campaign', { action: 'sync_host_themes' })).status).toBe(400);

      // Create Card A, then swap to Card B before Turn 1 -> ephemeral Card A campaign deleted!
      const createdA = await rpc('update_campaign', { action: 'create', cardId: cardA.id, name: '试玩A' });
      expect(createdA.status).toBe(200);
      const campAId = JSON.parse(createdA.text).structuredContent.activeCampaign.id;

      const createdB = await rpc('update_campaign', {
        action: 'create',
        cardId: cardB.id,
        name: '正式B',
        initialMode: 'chat',
      });
      expect(createdB.status).toBe(200);
      const campBState = JSON.parse(createdB.text).structuredContent;
      const campBId = campBState.activeCampaign.id;
      expect(campBState.codexReader).toBe(true);
      expect(campBState.activeCampaign.mode).toBe('chat');
      expect(store.getCampaign(campAId)).toBeNull();
      // Global activeCampaignId stays untouched by Codex Reader browsing/binding
      expect(store.getConfig().activeCampaignId).toBe(foreign.id);

      // Isolated worldbook attach, persona apply, and mode switch operate on Camp B, NOT foreign!
      expect(
        (await rpc('update_campaign', { action: 'toggle_worldbook', campaignId: campBId, worldbookId: wb.id, attached: true })).status,
      ).toBe(200);
      expect(store.getCampaign(campBId)?.activeWorldbookIds).toContain(wb.id);
      expect(store.getCampaign(foreign.id)?.activeWorldbookIds).not.toContain(wb.id);

      expect(
        (await rpc('update_campaign', { action: 'apply_persona', campaignId: campBId, personaId: persona.id })).status,
      ).toBe(200);
      expect(store.getCampaign(campBId)?.userName).toBe('旅人');
      expect(store.getCampaign(foreign.id)?.userName).not.toBe('旅人');

      expect(
        (await rpc('update_campaign', { action: 'update', campaignId: campBId, mode: 'theater' })).status,
      ).toBe(200);
      expect(readSession(store, 'reader_t1')?.ooc).toBe(false);

      // Reader surfaces live Codex token telemetry & triggered lore from the session state
      const { saveSession } = await import('../src/shared/codex-session.js');
      const curSess = readSession(store, 'reader_t1')!;
      saveSession(store, {
        ...curSess,
        turnCount: 2,
        usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300, total_tokens: 2300 },
        lore: [
          {
            key: 'sea_1',
            comment: '海图',
            source: '世界书:海图',
            constant: false,
            matchedKeys: ['航线'],
            turnNum: 2,
            recursionDepth: 0,
          },
        ],
      });
      const stateRes = await rpc('get_state', { campaignId: campBId, branchId: curSess.branchId });
      expect(stateRes.status).toBe(200);
      const statePayload = JSON.parse(stateRes.text).structuredContent;
      expect(statePayload.liveTelemetry).toMatchObject({
        realContextTokens: 2300,
        cacheHitRatePct: 75,
        totalUserTurns: 2,
        model: 'Codex',
      });
      expect(statePayload.triggeredLore).toMatchObject([{ comment: '海图', turnNum: 2 }]);

      // Deleting the bound campaign cleans up its codex runtime session file cleanly
      expect(
        (await rpc('update_campaign', { action: 'delete_campaign', campaignId: campBId })).status,
      ).toBe(200);
      expect(readSession(store, 'reader_t1')).toBeNull();
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  }, 15000);

  it('supports native Codex MCP App side panel via rp_open_reader and thread-scoped rp_app_dispatch', async () => {
    const mcp = await connect();
    const listed = (await mcp.listTools()).tools;
    const openTool = listed.find((t) => t.name === 'rp_open_reader') as Record<string, unknown>;
    const dispatchTool = listed.find((t) => t.name === 'rp_app_dispatch') as Record<string, unknown>;
    expect((openTool._meta as Record<string, unknown>)?.ui).toEqual({
      resourceUri: 'ui://agy-tavern/reader.html',
    });
    expect(((openTool._meta as Record<string, unknown>)?.['openai/ui'] as { entrypoints: unknown[] })?.entrypoints).toEqual(
      expect.arrayContaining([{ type: 'thread' }]),
    );
    expect((dispatchTool._meta as Record<string, unknown>)?.ui).toEqual({ visibility: ['app'] });

    const card = store.saveCard({
      id: 'native_card',
      name: '星港领航员',
      description: '领航员',
      personality: '',
      scenario: '',
      firstMessage: '欢迎登舰。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const other = store.createCampaign({ name: '他局', cardId: card.id });
    store.saveConfig({ activeCampaignId: other.id });

    // 1. Model can call rp_open_reader on an UNBOUND thread via /rp without bloating model context
    const openRes = await mcp.callTool({
      name: 'rp_open_reader',
      _meta: {
        threadId: 'native_t1',
        callId: 'c1',
        'x-codex-turn-metadata': { thread_id: 'native_t1', turn_id: 't0' },
      },
      arguments: {},
    });
    expect(openRes.isError).toBeFalsy();
    expect(openRes.structuredContent).toEqual({ opened: true, tab: 'reader' });

    // 2. Model turn is strictly blocked from calling rp_app_dispatch directly
    const modelDispatch = await mcp.callTool({
      name: 'rp_app_dispatch',
      _meta: {
        threadId: 'native_t1',
        callId: 'c2',
        'x-codex-turn-metadata': { thread_id: 'native_t1', turn_id: 't0' },
      },
      arguments: { action: 'get_state', payload: {} },
    });
    expect(modelDispatch.isError).toBe(true);

    // 3. Native MCP App UI calls rp_app_dispatch with _meta.threadId (no turn metadata)
    const stateUnbound = await mcp.callTool({
      name: 'rp_app_dispatch',
      _meta: { threadId: 'native_t1' },
      arguments: { action: 'get_state', payload: { standby: true } },
    });
    expect(stateUnbound.isError).toBeFalsy();
    expect(stateUnbound.structuredContent).toMatchObject({
      codexReader: true,
      foregroundConversation: { conversationId: 'codex:native_t1', bindable: true, campaignId: '' },
    });

    // Silent bind new campaign directly from native Codex MCP App side panel
    const created = await mcp.callTool({
      name: 'rp_app_dispatch',
      _meta: { threadId: 'native_t1' },
      arguments: {
        action: 'update_campaign',
        payload: { action: 'create', cardId: card.id, name: '星港首航', initialMode: 'chat' },
      },
    });
    expect(created.isError).toBeFalsy();
    const sc = created.structuredContent as { activeCampaign: { id: string; mode: string }; codexReader: boolean };
    expect(sc.codexReader).toBe(true);
    expect(sc.activeCampaign.mode).toBe('chat');
    expect(readSession(store, 'native_t1')?.campaignId).toBe(sc.activeCampaign.id);
    expect(store.getConfig().activeCampaignId).toBe(other.id);

    // Global sidebar view (no threadId) stays read-only and blocks create/sync_host_themes/check_update
    const globalState = await mcp.callTool({
      name: 'rp_app_dispatch',
      _meta: {},
      arguments: { action: 'get_state', payload: { standby: true } },
    });
    expect(globalState.isError).toBeFalsy();
    expect(globalState.structuredContent).toMatchObject({ codexReader: true, foregroundConversation: null });
    expect(
      (
        await mcp.callTool({
          name: 'rp_app_dispatch',
          _meta: {},
          arguments: { action: 'update_campaign', payload: { action: 'create', cardId: card.id } },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await mcp.callTool({
          name: 'rp_app_dispatch',
          _meta: { threadId: 'native_t1' },
          arguments: { action: 'update_campaign', payload: { action: 'sync_host_themes' } },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await mcp.callTool({
          name: 'rp_app_dispatch',
          _meta: { threadId: 'native_t1' },
          arguments: { action: 'check_update', payload: {} },
        })
      ).isError,
    ).toBe(true);
  }, 15000);

  it('preserves toggled mode across active turns and same-thread reverts, and auto-detects forks on open', async () => {
    const { projectHistory, syncForkIfNeeded } = await import('../src/shared/codex-timeline.js');
    const mcp = await connect();
    const camp = store.createCampaign({ name: '安科工坊', cardId: '' });
    const a = thread('orig_mode');
    await a.submit('bind', '/rp ' + camp.id);

    // Turn 1: OOC discussion
    await a.submit('ooc_on', '/ooc on');
    await a.submit('turn1', '我们聊一下设定');
    await a.stop('turn1');
    expect(readSession(store, 'orig_mode')?.ooc).toBe(true);

    // Turn 2 starts in OOC; user clicks Theater in sidebar WHILE Astra is still generating
    await a.submit('turn2', '继续讨论');
    expect(readSession(store, 'orig_mode')?.active?.canCommit).toBe(false);
    const switchedMidTurn = await mcp.callTool({
      name: 'rp_app_dispatch',
      _meta: { threadId: 'orig_mode' },
      arguments: {
        action: 'update_campaign',
        payload: { action: 'update', campaignId: camp.id, branchId: 'main_arc1', mode: 'theater' },
      },
    });
    expect(switchedMidTurn.isError).toBeFalsy();
    expect((switchedMidTurn.structuredContent as { activeCampaign: { mode: string }; toast?: string })).toMatchObject({
      activeCampaign: { mode: 'theater' },
      toast: expect.stringContaining('剧场模式'),
    });
    // In-flight turn keeps its frozen canCommit=false, while next turn is theater (ooc=false)
    expect(readSession(store, 'orig_mode')?.ooc).toBe(false);
    expect(readSession(store, 'orig_mode')?.active?.canCommit).toBe(false);
    await a.stop('turn2');

    // Same-thread edit/revert back to turn1 (which was OOC): must preserve the user's explicit Theater toggle!
    const beforeRevert = readSession(store, 'orig_mode')!;
    const reverted = projectHistory(store, beforeRevert, 'orig_mode', a.transcript_path, new Set(['turn1']));
    expect(reverted.ooc).toBe(false);

    // Forking to a brand-new thread before sending any message auto-detects via syncForkIfNeeded
    const forkFile = path.join(path.dirname(a.transcript_path), 'fork_child.jsonl');
    fs.writeFileSync(
      forkFile,
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'fork_child', forked_from_id: 'orig_mode' },
      }) + '\n',
    );
    const fakeApp = {
      threadMeta: async (tid: string) =>
        tid === 'fork_child'
          ? { path: forkFile, forkedFromId: 'orig_mode', status: 'idle' }
          : { path: undefined, forkedFromId: undefined, status: 'idle' },
      history: async () => new Set(['turn1']),
      close: () => {},
    } as unknown as import('../src/shared/codex-app.js').CodexApp;

    const nonFork = await syncForkIfNeeded(store, 'fresh_non_fork', { app: fakeApp });
    expect(nonFork).toEqual({ session: null, verifiedNonFork: true });

    const syncedFork = await syncForkIfNeeded(store, 'fork_child', { app: fakeApp });
    expect(syncedFork.verifiedNonFork).toBe(false);
    expect(syncedFork.session?.campaignId).toBe(camp.id);
    expect(syncedFork.session?.branchId).not.toBe('main_arc1');
    // Fork inherits the historical fork point's mode (turn1 was OOC)
    expect(syncedFork.session?.ooc).toBe(true);
    expect(readSession(store, 'fork_child')?.campaignId).toBe(camp.id);
  }, 15000);

  it('captures multi-segment prose and retries from Codex code-mode exec tool calls', async () => {
    const mcp = await connect();
    const camp = store.createCampaign({ name: '安科代码模式', cardId: '' });
    const a = thread('codemode');
    await a.submit('bind', '/rp ' + camp.id);
    await a.submit('turn1', '开始');

    // Segment 1 (title + setup before dice rolls)
    a.append('turn1', {
      type: 'message',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: '# 【安科】第一幕\n\n骰娘请。' }],
    });
    // Intermediate exec call (dice roll) + output
    a.append('turn1', {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_dice_1',
      input: 'await tools.mcp__tavern__rp_ext_call({extension:"dice",action:"roll"})',
    });
    a.append('turn1', {
      type: 'custom_tool_call_output',
      call_id: 'call_dice_1',
      output: '1d100 = 64',
    });
    // Segment 2 (main story body after dice rolls)
    a.append('turn1', {
      type: 'message',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: '上海，四月。艾琳娜推开了公司大门。' }],
    });
    // Open code-mode exec call invoking rp_commit_turn (Codex passes exec-<uuid> as _meta.callId)
    a.append('turn1', {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_commit_exec',
      input: 'await tools.mcp__tavern__rp_commit_turn({summary:"入职首日"})',
    });

    const committed = await mcp.callTool({
      name: 'rp_commit_turn',
      _meta: {
        threadId: 'codemode',
        callId: 'exec-1fa3f995-a48e-4cbe-bdf6-bbad8d0be116',
        'x-codex-turn-metadata': { thread_id: 'codemode', turn_id: 'turn1' },
      },
      arguments: { summary: '入职首日', options: ['继续探索'] },
    });
    expect(committed.isError).toBeFalsy();
    expect(store.readAllTurns(camp.id)).toMatchObject([
      {
        floor: 1,
        userMessage: '开始',
        game: '# 【安科】第一幕\n\n骰娘请。\n\n上海，四月。艾琳娜推开了公司大门。',
        status: { summary: '入职首日' },
        options: ['继续探索'],
      },
    ]);
    await a.stop('turn1');

    // Also verify Stop recovery (finishActive) recovers multi-segment code-mode prose on uncommitted turn
    await a.submit('turn2', '继续');
    a.append('turn2', {
      type: 'message',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: '第二幕前奏。' }],
    });
    a.append('turn2', {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_dice_2',
      input: 'await tools.mcp__tavern__rp_ext_call({extension:"dice",action:"roll"})',
    });
    a.append('turn2', {
      type: 'custom_tool_call_output',
      call_id: 'call_dice_2',
      output: '1d10 = 4',
    });
    a.append('turn2', {
      type: 'message',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: '第二幕正文。' }],
    });
    a.append('turn2', {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_failed_commit',
      input: 'await tools.mcp__tavern__rp_commit_turn({summary:"失败测试"})',
    });
    a.append('turn2', {
      type: 'custom_tool_call_output',
      call_id: 'call_failed_commit',
      output: 'Error',
    });
    a.append('turn2', {
      type: 'message',
      role: 'assistant',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: '⚠️ 归档失败提示，不应混入待恢复正文。' }],
    });
    await a.stop('turn2');
    expect(readSession(store, 'codemode')?.pending).toEqual({
      turnId: 'turn2',
      prompt: '继续',
      prose: '第二幕前奏。\n\n第二幕正文。',
    });

    // Also verify direct function_call mid-turn rp_ext_call ("实况边写边骰") stitches segments seamlessly
    await a.submit('turn3', '边写边骰');
    a.append('turn3', {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '第一段铺垫与1-10裸表。' }],
    });
    a.append('turn3', {
      type: 'function_call',
      name: 'mcp__tavern__rp_ext_call',
      call_id: 'fc_dice_mid',
      arguments: '{"extension":"dice","action":"roll"}',
    });
    a.append('turn3', {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '> **🎲 检定** `1d10` → **4**\n\n第二段命中续写。' }],
    });
    a.append('turn3', {
      type: 'function_call',
      name: 'mcp__tavern__rp_commit_turn',
      call_id: 'fc_commit_3',
      arguments: '{"summary":"边写边骰归档"}',
    });
    const fcCommit = await mcp.callTool({
      name: 'rp_commit_turn',
      _meta: {
        threadId: 'codemode',
        callId: 'fc_commit_3',
        'x-codex-turn-metadata': { thread_id: 'codemode', turn_id: 'turn3' },
      },
      arguments: { summary: '边写边骰归档', options: ['下一步'] },
    });
    expect(fcCommit.isError).toBeFalsy();
    expect(store.readAllTurns(camp.id).at(-1)).toMatchObject({
      floor: 2,
      game: '第一段铺垫与1-10裸表。\n\n> **🎲 检定** `1d10` → **4**\n\n第二段命中续写。',
    });
  }, 15000);

  it('supports /rp subcommands, independent Codex vs AGY default preset memory, and thread/name/set title sync', async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const { createAppEngineRuntime } = await import('../src/core/state-builder.js');
    const { handleUiDispatch } = await import('../src/core/ui-dispatcher.js');
    const { resolveDefaultEditorPreset } = await import('../src/hooks/editor-session-start.js');
    const { syncForkIfNeeded } = await import('../src/shared/codex-timeline.js');

    // 1. Seed two presets (AGY Gemini vs Codex Astra) + one card + one worldbook
    const agyPreset = store.savePreset({
      id: 'preset_agy_gemini',
      name: 'Gemini 日轻预设',
      personaRolePrompt: 'AGY',
      modules: [
        { id: 'm1', name: '模块A', category: '文风', content: 'A', enabled: true, placement: 'system' },
      ],
      outputContractTheater: '',
      outputContractChat: '',
      importedAt: new Date().toISOString(),
    });
    const codexPreset = store.savePreset({
      id: 'preset_codex_astra',
      name: 'Astra 专调预设',
      personaRolePrompt: 'Codex',
      modules: [
        { id: 'm2', name: '模块B', category: '文风', content: 'B', enabled: true, placement: 'system' },
      ],
      outputContractTheater: '',
      outputContractChat: '',
      importedAt: new Date().toISOString(),
    });
    store.setDefaultPresetId(agyPreset.id, 'agy');
    expect(store.getConfig().activePresetId).toBe(agyPreset.id);
    expect(store.getConfig().codexActivePresetId).toBeUndefined();
    // Before Codex chooses its own preset, it falls back gracefully to AGY's default
    expect(store.getDefaultPresetId('codex')).toBe(agyPreset.id);

    const card = store.saveCard({
      id: 'card_court',
      name: '艾琳娜法庭',
      description: '法庭喜剧',
      personality: '',
      scenario: '',
      firstMessage: '开庭！',
      alternateGreetings: ['休庭！'],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: ['法庭'],
      importedAt: new Date().toISOString(),
    });
    const wb = store.saveWorldbook({
      id: 'wb_law',
      name: '校规法典',
      importedAt: new Date().toISOString(),
      entries: [],
    });

    // 2. Spin up a real Unix-socket mock Codex App Server recording `thread/name/set` RPCs
    const sockPath = path.join(root, 'mock-codex-app.sock');
    const titleCalls: Array<{ threadId: string; name: string }> = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.id == null) return;
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === 'thread/name/set') {
          titleCalls.push({
            threadId: String(msg.params?.threadId || ''),
            name: String(msg.params?.name || ''),
          });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const prevSockEnv = process.env.AGY_TAVERN_CODEX_SOCKET;
    process.env.AGY_TAVERN_CODEX_SOCKET = sockPath;

    try {
      const t = thread('codex_cmd_t1');

      // /rp help & /rp cards execute locally at 0 tokens
      const helpRes = (await t.submit('t_help', '/rp help')) as { decision?: string; reason?: string };
      expect(helpRes.decision).toBe('block');
      expect(helpRes.reason).toContain('codex://');

      const cardsRes = (await t.submit('t_cards', '/rp cards')) as { decision?: string; reason?: string };
      expect(cardsRes.decision).toBe('block');
      expect(cardsRes.reason).toContain('艾琳娜法庭');

      // Switch Codex default preset via /rp preset use -> must NOT overwrite AGY activePresetId!
      const switchPresetRes = (await t.submit('t_p', '/rp preset use Astra')) as { decision?: string; reason?: string };
      expect(switchPresetRes.decision).toBe('block');
      expect(switchPresetRes.reason).toContain('Astra 专调预设');
      expect(store.getConfig().codexActivePresetId).toBe(codexPreset.id);
      expect(store.getConfig().activePresetId).toBe(agyPreset.id);

      // Editor default preset respects host separation too
      expect(resolveDefaultEditorPreset(store, 'codex')?.id).toBe(codexPreset.id);
      expect(resolveDefaultEditorPreset(store, 'agy')?.id).toBe(agyPreset.id);

      // /rp new 1 ooc binds thread in OOC mode using Codex's own preset & syncs Codex thread title!
      const newRes = (await t.submit('t_new', '/rp new 1 ooc')) as { decision?: string; reason?: string };
      expect(newRes.decision).toBe('block');
      expect(newRes.reason).toContain('艾琳娜法庭');
      expect(newRes.reason).toContain('Astra 专调预设');
      const sess = readSession(store, 'codex_cmd_t1')!;
      expect(sess.ooc).toBe(true);
      const codexCamp = store.getCampaign(sess.campaignId)!;
      expect(codexCamp.presetId).toBe(codexPreset.id);
      expect(titleCalls.at(-1)).toEqual({ threadId: 'codex_cmd_t1', name: '艾琳娜法庭' });

      // /rp wb, /rp note, /rp vars, /rp status, /rp title all work locally on Codex
      expect(((await t.submit('t_wb', `/rp wb on ${wb.id}`)) as { reason?: string }).reason).toContain('校规法典');
      expect(store.getCampaign(codexCamp.id)?.activeWorldbookIds).toContain(wb.id);

      expect(((await t.submit('t_note', '/rp note 保持轻喜剧节奏')) as { reason?: string }).reason).toContain('保持轻喜剧节奏');
      expect(((await t.submit('t_vars', '/rp vars set 经费=45')) as { reason?: string }).reason).toContain('45');
      expect(store.getCampaignVars(codexCamp.id, sess.branchId)).toMatchObject({ 经费: 45 });

      const statusRes = (await t.submit('t_status', '/rp status')) as { reason?: string };
      expect(statusRes.reason).toContain('持久 OOC');
      expect(statusRes.reason).toContain('Astra 专调预设');

      const titleRes = (await t.submit('t_title', '/rp title 法庭第一案')) as { decision?: string; reason?: string };
      expect(titleRes.decision).toBe('block');
      expect(titleRes.reason).toContain('法庭第一案');
      expect(store.getCampaign(codexCamp.id)?.name).toBe('法庭第一案');
      expect(titleCalls.at(-1)).toEqual({ threadId: 'codex_cmd_t1', name: '法庭第一案' });

      // UI dispatcher: Codex switch_preset + rename_campaign + AGY create keep presets independent!
      const rt = createAppEngineRuntime(store);
      await handleUiDispatch(rt, {
        action: 'update_campaign',
        payload: { action: 'rename_campaign', campaignId: codexCamp.id, name: '法庭重命名' },
        sessionCtx: { host: 'codex', threadId: 'codex_cmd_t1' },
      });
      expect(titleCalls.at(-1)).toEqual({ threadId: 'codex_cmd_t1', name: '法庭重命名' });

      // Switching preset on AGY side updates activePresetId without touching codexActivePresetId
      const thirdPreset = store.savePreset({
        id: 'preset_third',
        name: '第三套预设',
        personaRolePrompt: 'Third',
        modules: [],
        outputContractTheater: '',
        outputContractChat: '',
        importedAt: new Date().toISOString(),
      });
      await handleUiDispatch(rt, {
        action: 'update_campaign',
        payload: { action: 'switch_preset', presetId: thirdPreset.id },
        sessionCtx: { host: 'global' },
      });
      expect(store.getConfig().activePresetId).toBe(thirdPreset.id);
      expect(store.getConfig().codexActivePresetId).toBe(codexPreset.id);

      // Creating a brand-new campaign in Codex Reader picks codexActivePresetId, NOT AGY's thirdPreset!
      const createCodexRes = await handleUiDispatch(rt, {
        action: 'update_campaign',
        payload: { action: 'create', cardId: card.id, name: 'Codex新局' },
        sessionCtx: { host: 'codex', threadId: 'codex_new_t2' },
      });
      const newCodexCamp = (createCodexRes.structuredContent as { activeCampaign: { presetId: string } }).activeCampaign;
      expect(newCodexCamp.presetId).toBe(codexPreset.id);

      // Native fork sync calls setName on the forked Codex thread
      const forkFile = path.join(root, 'codex_fork_title.jsonl');
      fs.writeFileSync(
        forkFile,
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'codex_fork_title', forked_from_id: 'codex_cmd_t1' },
        }) + '\n',
      );
      const forkSetNames: Array<{ threadId: string; name: string }> = [];
      const fakeApp = {
        threadMeta: async () => ({ path: forkFile, forkedFromId: 'codex_cmd_t1', status: 'idle' }),
        history: async () => new Set<string>(),
        setName: async (threadId: string, name: string) => {
          forkSetNames.push({ threadId, name });
        },
        close: () => {},
      } as unknown as import('../src/shared/codex-app.js').CodexApp;
      await syncForkIfNeeded(store, 'codex_fork_title', { app: fakeApp });
      expect(forkSetNames).toEqual([{ threadId: 'codex_fork_title', name: '法庭重命名 · 分支 1' }]);

      // Deleting Codex's preset clears/falls back codexActivePresetId cleanly while keeping AGY's thirdPreset intact
      store.deletePreset(codexPreset.id);
      expect(store.getConfig().activePresetId).toBe(thirdPreset.id);
      expect(store.getConfig().codexActivePresetId).not.toBe(codexPreset.id);
    } finally {
      if (prevSockEnv === undefined) delete process.env.AGY_TAVERN_CODEX_SOCKET;
      else process.env.AGY_TAVERN_CODEX_SOCKET = prevSockEnv;
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15000);
});
