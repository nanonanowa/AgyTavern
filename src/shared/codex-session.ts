import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { TavernStore } from './storage.js';
import { checkCampaignBindEligibility } from './session-binder.js';
import { stripTrailingToolSwitchAnchor } from './telemetry.js';

// A Codex thread may be loaded in multiple clients and served by several MCP
// processes. Neither the foreground tab nor model arguments identify a writer.
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const sessionSchema = z.object({
  threadId: id,
  campaignId: z.string().min(1),
  branchId: z.string().min(1),
  injectedKeys: z.array(z.string()),
  turnCount: z.number().int().nonnegative(),
  ooc: z.boolean(),
  lastWasOoc: z.boolean(),
  rollout: z.string().optional(),
  rolloutSize: z.number().int().nonnegative().optional(),
  rehydrate: z.boolean().optional(),
  usage:z.object({input_tokens:z.number(),cached_input_tokens:z.number(),output_tokens:z.number(),total_tokens:z.number()}).optional(),
  lore:z.array(z.object({key:z.string(),comment:z.string(),source:z.string(),constant:z.boolean(),matchedKeys:z.array(z.string()),turnNum:z.number(),recursionDepth:z.number()})).optional(),
  history: z.array(z.object({
    discussion:z.object({prompt:z.string(),transcript:z.string(),offset:z.number(),end:z.number()}).optional(),
    turnId:id, ooc:z.boolean(), chat:z.boolean(), input:z.boolean(), keys:z.array(z.string()), reset:z.boolean().optional(),
  })).optional(),
  pending: z.object({prompt:z.string(), prose:z.string(), turnId:id}).optional(),
  active: z
    .object({
      turnId: id,
      canCommit: z.boolean(),
      prompt: z.string(),
      transcript: z.string().min(1),
      offset: z.number().int().nonnegative(),
      prefix: z.string().optional(),
    })
    .optional(),
});
export type CodexSession = z.infer<typeof sessionSchema>;

export function codexStore(): TavernStore {
  const root = process.env.AGY_TAVERN_WORKSPACE;
  if (!root || !path.isAbsolute(root) || !fs.statSync(root).isDirectory()) {
    throw new Error('Codex 需要明确配置 AGY_TAVERN_WORKSPACE 为已存在的绝对目录。');
  }
  return new TavernStore(root);
}

function runtime(store: TavernStore, threadId: string) {
  return path.join(store.dataDir, 'runtime', 'codex-' + id.parse(threadId));
}

// Hold through async processors. On contention fail closed, including after a
// crash: stealing a slow writer's lock can apply a panel delta twice.
export function acquireCodexLock(store: TavernStore, threadId: string): () => void {
  const lock = runtime(store, threadId) + '.lock';
  try {
    fs.mkdirSync(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new Error('Codex 会话正在写入，请稍后重试。');
  }
  return () => fs.rmdirSync(lock);
}

export function readSession(store: TavernStore, threadId: string): CodexSession | null {
  const file = runtime(store, threadId) + '.json';
  if (!fs.existsSync(file)) return null;
  const session = sessionSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (session.threadId !== threadId) throw new Error('Codex 会话标识不一致。');
  return session;
}

export function saveSession(store: TavernStore, session: CodexSession) {
  const file = runtime(store, session.threadId) + '.json';
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(sessionSchema.parse(session)), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function deleteSession(store: TavernStore, threadId: string) {
  fs.rmSync(runtime(store, threadId) + '.json', { force: true });
}

export function readerStateFile(store: TavernStore, threadId: string) {
  return runtime(store, threadId) + '.reader.json';
}

export function boundBranch(store: TavernStore, session: CodexSession) {
  const campaign = store.getCampaign(session.campaignId);
  const branch = campaign && store.getBranch(campaign.id, session.branchId);
  // getBranch falls back to the active branch when an ID is missing.
  if (
    !campaign ||
    campaign.id !== session.campaignId ||
    !branch ||
    branch.id !== session.branchId ||
    branch.conversationId !== 'codex:' + session.threadId
  ) {
    throw new Error('Codex 绑定已失效，拒绝使用当前活动分支。');
  }
  return { campaign, branch };
}

// Called only for an explicit user command, under the thread lock. The short
// second lock serializes competing first claims from *different* threads.
export function bindDirector(
  store: TavernStore,
  threadId: string,
  campaignId: string,
  branchId?: string,
  allowBeforeFirstInput = false,
  cleanupEphemeralPrev = false,
) {
  const release = acquireCodexLock(store, '_binding');
  try {
    const previous = readSession(store, threadId);
    if (previous) {
      boundBranch(store, previous);
      if (previous.campaignId === campaignId && (!branchId || branchId === previous.branchId)) return previous;
      if (!allowBeforeFirstInput || previous.turnCount || previous.active) {
        throw new Error('该线程已有绑定，请在新线程启动其他剧目。');
      }
    }
    const campaign = store.getCampaign(campaignId);
    if (!campaign || campaign.id !== campaignId) throw new Error('未找到指定剧目。');
    const conversationId = 'codex:' + threadId;
    const branches = store.ensureBranches(campaignId);
    const target =
      branchId ||
      campaign.pendingNextBranchId ||
      campaign.activeBranchId ||
      (branches.length === 1 ? branches[0].id : undefined);
    const branch = branches.find((b) => b.id === target);
    if (!branch) throw new Error('未找到指定分支。');
    if (
      branch.conversationId ||
      !checkCampaignBindEligibility(store, campaign, conversationId).allowed
    ) {
      throw new Error('剧目已有绑定，请回到原会话。');
    }
    const session: CodexSession = {
      threadId,
      campaignId,
      branchId: branch.id,
      turnCount: 0,
      injectedKeys: [],
      ooc: campaign.mode === 'chat',
      lastWasOoc: false,
    };
    store.saveBranch(campaignId, { ...branch, conversationId, transcriptPath: undefined });
    try {
      saveSession(store, session);
    } catch (err) {
      store.saveBranch(campaignId, branch);
      throw err;
    }
    if (previous) {
      const old = boundBranch(store, previous);
      store.saveBranch(previous.campaignId, { ...old.branch, conversationId: undefined });
      if (cleanupEphemeralPrev) {
        const remainingBound = store.listBranches(previous.campaignId).some((b) => Boolean(b.conversationId));
        const hasTurns = store.countCampaignTurns(previous.campaignId) > 0;
        const hasArchive =
          Boolean(store.getArchive(previous.campaignId, old.branch.id).trim()) ||
          Boolean(store.getArchiveDraft(previous.campaignId, old.branch.id).trim());
        if (!remainingBound && !hasTurns && !hasArchive) {
          store.deleteCampaign(previous.campaignId);
        }
      }
    }
    return session;
  } finally {
    release();
  }
}

const toolMeta = z.object({
  threadId: id,
  callId: z.string().min(1),
  'x-codex-turn-metadata': z.object({ thread_id: id, turn_id: id }),
});

export function parseCodexThreadId(raw: unknown): string {
  const parsed = id.safeParse(raw);
  if (!parsed.success) throw new Error('无效的 Codex 线程标识。');
  return parsed.data;
}

export function parseCodexSource(meta: unknown) {
  const parsed = toolMeta.safeParse(meta);
  if (!parsed.success) throw new Error('缺少 Codex 线程、回合或调用标识。');
  const { threadId, callId, 'x-codex-turn-metadata': turn } = parsed.data;
  if (turn.thread_id !== threadId) throw new Error('Codex 线程标识不一致。');
  return { threadId, turnId: turn.turn_id, callId };
}

export function resolveCodexCall(store: TavernStore, source: ReturnType<typeof parseCodexSource>) {
  const session = readSession(store, source.threadId);
  if (!session?.active || session.active.turnId !== source.turnId) {
    throw new Error('当前线程未绑定导演，或回合已过期。');
  }
  return {
    ...boundBranch(store, session),
    active: session.active,
    source,
  };
}

// Use the hook's path and byte offset, never a path from model arguments.
// Read only the new part of a long rollout. A missing call boundary or
// ambiguous assistant output must not produce an empty or misattributed floor.
export async function captureCodexProse(call: ReturnType<typeof resolveCodexCall>): Promise<string> {
  return readProse(call.active, call.source.callId);
}

export function partialFile(store: TavernStore, threadId: string, turnId: string) {
  return runtime(store,threadId) + '.' + id.parse(turnId) + '.partial';
}

export async function finishActive(store: TavernStore, session: CodexSession) {
  const active = session.active;
  if (!active) return;
  const partial = partialFile(store,session.threadId, active.turnId);
  const saved = await readProse(active,undefined,session).catch(() => null);
  const mark = session.history?.at(-1);
  if (!active.canCommit && saved && mark?.turnId === active.turnId) {
    mark.discussion = {prompt:active.prompt, transcript:active.transcript,offset:active.offset,end:fs.statSync(active.transcript).size};
  }
  if (active.canCommit) {
    const {campaign,branch} = boundBranch(store,session);
    const committed = store.readArcTurns(campaign.id,branch.arcNumber).some(t =>
      t.codex?.threadId === session.threadId && t.codex.turnId === active.turnId);
    delete session.pending;
    if (!committed) {
      const streamed = fs.existsSync(partial) ? fs.readFileSync(partial,'utf8') : '';
      const prose = saved ?? ((active.prefix || '') + streamed);
      session.pending = {turnId:active.turnId, prompt:active.prompt, prose};
    }
  }
  delete session.active;
  saveSession(store, session);
  fs.rmSync(partial, {force:true});
}

// Retain only OOC coordinates in the runtime index. Read the visible reply
// from its own byte range on demand, never from a model-provided path.
export async function codexDiscussions(store:TavernStore, conversationId:string) {
  const session=readSession(store,conversationId.slice('codex:'.length));
  const out=[];
  for (const [index,mark] of (session?.history || []).entries()) {
    const range=mark.discussion;
    if (!range || !mark.chat || range.end<=range.offset)continue;
    const reply=await readProse({...range,turnId:mark.turnId,canCommit:false},undefined,undefined,range.end-1).catch(()=>null);
    if (reply)out.push({index:index+1,userMessage:range.prompt,assistantReply:reply});
  }
  return out;
}

async function readProse(active: NonNullable<CodexSession['active']>, callId?: string, session?:CodexSession,end?:number) {
  const input = fs.createReadStream(active.transcript, { start: active.offset, end, encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const prose: string[] = [];
  const preExtSegments: string[] = [];
  const execProse: string[] = [];
  let lastCommitExecProse: string[] | null = null;
  let sawCommitCall = false;
  let sawExec = false;
  const openExecCalls = new Map<string, { isCommit: boolean; prose: string[] }>();
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      const item = row.payload;
      if (session && row.type==='event_msg' && item?.type==='token_count') {
        const usage=sessionSchema.shape.usage.unwrap().safeParse(item.info?.last_token_usage);
        if(usage.success) session.usage=usage.data;
      }
      if (
        row.type !== 'response_item' ||
        item?.internal_chat_message_metadata_passthrough?.turn_id !== active.turnId
      )
        continue;
      if (item.type === 'function_call') {
        const isCommit = item.name === 'rp_commit_turn' || Boolean(item.name?.endsWith('__rp_commit_turn'));
        const isMidTurnExt = item.name === 'rp_ext_call' || Boolean(item.name?.endsWith('__rp_ext_call'));
        if (callId && item.call_id === callId) {
          if (!isCommit) break;
          if (prose.length > 1 || (!prose.length && !preExtSegments.length && !active.prefix)) {
            throw new Error('未找到唯一的本轮正文，未归档。');
          }
          const allSegs = [...preExtSegments, ...prose].filter(Boolean);
          return (active.prefix || '') + allSegs.join('\n\n');
        }
        if (isCommit) {
          sawCommitCall = true;
        } else if (isMidTurnExt && prose.length === 1) {
          preExtSegments.push(prose[0]);
          prose.length = 0;
          sawCommitCall = false;
        } else {
          preExtSegments.length = 0;
          prose.length = 0;
          sawCommitCall = false;
        }
        continue;
      }
      if (item.type === 'custom_tool_call' && item.name === 'exec') {
        sawExec = true;
        const execCallId = typeof item.call_id === 'string' ? item.call_id : '';
        const src = typeof item.input === 'string' ? item.input : '';
        const isCommit = /(?:^|[^a-zA-Z0-9])rp_commit_turn\b/.test(src);
        const snap = [...execProse];
        if (execCallId) openExecCalls.set(execCallId, { isCommit, prose: snap });
        if (isCommit) {
          sawCommitCall = true;
          if (snap.length > 0) lastCommitExecProse = snap;
        }
        continue;
      }
      if (item.type === 'custom_tool_call_output') {
        if (typeof item.call_id === 'string') openExecCalls.delete(item.call_id);
        continue;
      }
      if (item.role === 'user') {
        prose.length = 0;
        preExtSegments.length = 0;
        execProse.length = 0;
        lastCommitExecProse = null;
        sawCommitCall = false;
        continue;
      }
      if (item.type !== 'message' || item.role !== 'assistant') continue;
      const rawText = (item.content || [])
        .map((b: { type: string; text?: string }) => (b.type === 'output_text' ? b.text : ''))
        .join('')
        .trim();
      const text = stripTrailingToolSwitchAnchor(rawText);
      if (text && text !== '✦') {
        if (sawCommitCall) {
          prose.length = 0;
          preExtSegments.length = 0;
          sawCommitCall = false;
        }
        prose.push(text);
        if (!lastCommitExecProse || item.phase !== 'final_answer') {
          execProse.push(text);
        }
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (callId) {
    const openList = [...openExecCalls.values()];
    const matchedExec =
      openList.find((e) => e.isCommit) ||
      (callId.startsWith('exec-') && openList.length === 1 ? openList[0] : undefined);
    if (matchedExec) {
      if (!matchedExec.prose.length && !active.prefix) {
        throw new Error('未找到唯一的本轮正文，未归档。');
      }
      return (active.prefix || '') + matchedExec.prose.join('\n\n');
    }
  }
  if (!callId && !active.canCommit && prose.length >= 1) return prose.join('\n\n');
  if (!callId && sawExec) {
    const segs = lastCommitExecProse && lastCommitExecProse.length > 0 ? lastCommitExecProse : execProse;
    if (segs.length >= 1) return (active.prefix || '') + segs.join('\n\n');
  }
  if (!callId && prose.length <= 1 && preExtSegments.length + prose.length >= 1) {
    return (active.prefix || '') + [...preExtSegments, ...prose].join('\n\n');
  }
  throw new Error('未找到对应的 Codex 工具调用，未归档。');
}
