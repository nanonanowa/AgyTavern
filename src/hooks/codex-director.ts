import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isCliEntrypoint, readBoundedStdin } from '../shared/hook-utils.js';
import { acquireCodexLock, bindDirector, boundBranch, codexStore, finishActive, readerStateFile, readSession, saveSession, type CodexSession } from '../shared/codex-session.js';
import { trySetCodexThreadTitle } from '../shared/codex-app.js';
import { formatCampaignConversationTitle } from '../shared/conversation-title.js';
import { executeRpSubcommand, isRpSubcommandInput } from '../shared/rp-commands.js';
import { listCodexSessions, rolloutHeader, syncHistory } from '../shared/codex-timeline.js';
import { getBranchAncestryTurns } from '../shared/branch-engine.js';
import { buildPreInvocationTail, buildSessionStartSections, buildPostCheckpointRehydrationSections, estimateArcContextTokens } from '../shared/prompt-engine.js';
import { runPreTurnProcessor, runSessionStartProcessor } from '../shared/processor.js';
import { runExtensionsSlashCommand } from '../shared/extensions.js';
import { resolveCampaignCgPolicy, shouldAutoTriggerCg } from '../shared/cg-engine.js';
import { stripLeadingMentionsForCommand } from '../shared/telemetry.js';
import type { TavernStore } from '../shared/storage.js';

const eventSchema = z.object({
  hook_event_name: z.enum(['UserPromptSubmit', 'Stop', 'Interrupt', 'SessionStart', 'PostCompact']),
  session_id: z.string().min(1),
  turn_id: z.string().min(1).optional(),
  source: z.string().optional(),
  prompt: z.string().optional(),
  transcript_path: z.string().nullish(),
});

function inject(additionalContext: string, hookEventName = 'UserPromptSubmit') {
  return { hookSpecificOutput: { hookEventName, additionalContext } };
}

// Block only commands already resolved locally. Never inject these as player actions.
function local(reason: string) { return {decision:'block',reason}; }

function settings(store: TavernStore, session: CodexSession) {
  const {campaign, branch} = boundBranch(store, session);
  const card = campaign.cardId ? store.getCard(campaign.cardId) : null;
  const presetId = campaign.presetId || store.getDefaultPresetId('codex');
  const preset = presetId ? store.getPreset(presetId) : null;
  const worldbooks = campaign.activeWorldbookIds.map(id=>store.getWorldbook(id)).filter(w=>w!==null);
  const {currentArcTurns} = getBranchAncestryTurns({store,campaign,branch});
  return {campaign,branch,card,preset,worldbooks,host:'codex' as const,arcTurns:currentArcTurns};
}

function startup(store: TavernStore, session: CodexSession, common: ReturnType<typeof settings>) {
  const {campaign, branch} = common;
  const input = {
    ...common,
    archiveMarkdown:store.getArchive(campaign.id,branch.id),
    handoffTail:store.getHandoffTail(campaign.id,branch.id),
    campaignVars:store.getCampaignVars(campaign.id,branch.id),
    tasteAnchors:
      campaign.injectTasteAnchors === false
        ? ''
        : store.getEffectiveTasteAnchors(campaign.id, {
            cardId: common.card?.id || campaign.cardId,
            presetId: common.preset?.id || campaign.presetId || store.getDefaultPresetId('codex'),
          }),
  };
  return session.rehydrate
    ? buildPostCheckpointRehydrationSections({...input,checkpointStepIndex:session.turnCount})
    : buildSessionStartSections(input);
}

function resolveStart(store: TavernStore, text: string) {
  const camps = store.listCampaigns();
  const exact = camps.find(c=>c.id === text);
  if (exact) return {campaignId: exact.id};
  const names = camps.filter(c=>c.name === text);
  if (names.length === 1) return {campaignId:names[0].id};
  if (names.length > 1) throw new Error('有多个同名剧目，请指定剧目 ID。');
  const [campaignId,branchId,extra] = text.split(/\s+/);
  if (extra || !camps.some(c=>c.id === campaignId)) throw new Error('未找到指定剧目。');
  return {campaignId,branchId};
}

export async function runCodexDirector(store: TavernStore, rawEvent: unknown) {
  const event = eventSchema.parse(rawEvent);
  const {session_id: threadId, hook_event_name: kind} = event;
  const prompt = event.prompt?.trim() || '';
  const command = stripLeadingMentionsForCommand(prompt);
  const start = /^\/rp(?:\s+([\s\S]+))?$/i.exec(command);
  const file = event.transcript_path || '';
  const release = acquireCodexLock(store,threadId);
  try {
    let session = readSession(store,threadId);
    if (kind === 'SessionStart') {
      if (event.source === 'fork' && !session && file) {
        const {parent} = await rolloutHeader(file,threadId);
        if (parent) await syncHistory(store,threadId,file,parent);
      }
      if (!session || event.source !== 'compact' || !session.turnCount) return {};
      session.rehydrate = true;
      const built = startup(store,session,settings(store,session));
      session.injectedKeys = built.constantKeys;
      session.lore = built.constantRecords;
      delete session.usage;
      session.rehydrate = false;
      saveSession(store,session);
      return inject(built.sections.join('\n\n'),'SessionStart');
    }
    if (kind === 'PostCompact') {
      // Fallback for hosts that omit SessionStart(compact).
      if (session?.turnCount) {
        session.rehydrate = true;
        delete session.usage;
        saveSession(store,session);
      }
      return {};
    }
    const turnId = z.string().min(1).parse(event.turn_id);
    if (kind !== 'UserPromptSubmit') {
      if (session?.active?.turnId === turnId) await finishActive(store,session);
      return {};
    }
    if (!session && file && path.isAbsolute(file)) {
      const {parent} = await rolloutHeader(file,threadId);
      if (parent) session = await syncHistory(store,threadId,file,parent);
    }
    if (session?.active) {
      if (session.active.turnId === turnId) throw new Error('本轮已开始，请等待回复完成。');
      await finishActive(store,session);
    }
    if (session?.rollout && file && path.isAbsolute(file)) {
      const currentSize = fs.existsSync(file) ? fs.statSync(file).size : undefined;
      const shrank =
        session.rolloutSize !== undefined &&
        currentSize !== undefined &&
        currentSize < session.rolloutSize;
      if (file !== session.rollout || shrank) {
        await rolloutHeader(file, threadId);
        session = await syncHistory(store, threadId, file);
      }
    }
    if (start) {
      const rpArg = (start[1] || '').trim();
      if (rpArg && isRpSubcommandInput(rpArg)) {
        const existingBound = session ? boundBranch(store, session) : null;
        const usage = session?.usage;
        const subRes = executeRpSubcommand(rpArg, {
          store,
          host: 'codex',
          conversationId: 'codex:' + threadId,
          transcriptPath: file || undefined,
          eligibility: { eligible: !session || (!session.turnCount && !session.active) },
          existingBound,
          canRebindPreTurn1: Boolean(session && !session.turnCount && !session.active),
          effectiveMode: session ? (session.ooc ? 'chat' : 'theater') : undefined,
          ...(usage
            ? {
                telemetryOverride: {
                  realContextTokens: usage.total_tokens,
                  cacheHitRatePct: usage.input_tokens
                    ? Math.round((100 * usage.cached_input_tokens) / usage.input_tokens)
                    : null,
                },
              }
            : {}),
          bindNewCampaign: (campId, initialMode) => {
            try {
              const boundSession = bindDirector(store, threadId, campId, undefined, true, true);
              if (initialMode === 'chat') {
                boundSession.ooc = true;
                saveSession(store, boundSession);
              }
              session = boundSession;
              return { ok: true, branch: boundBranch(store, boundSession).branch };
            } catch (err) {
              return {
                ok: false,
                reason: err instanceof Error ? err.message : String(err),
              };
            }
          },
        });
        if (subRes.handled) {
          if (subRes.codexTitleUpdates && subRes.codexTitleUpdates.length > 0) {
            for (const item of subRes.codexTitleUpdates) {
              await trySetCodexThreadTitle(item.threadId, item.title);
            }
          }
          return local(subRes.userMarkdown);
        }
      }
      if (rpArg) {
        const target = resolveStart(store, rpArg);
        session = bindDirector(store, threadId, target.campaignId, target.branchId);
        const bound = boundBranch(store, session);
        await trySetCodexThreadTitle(
          threadId,
          formatCampaignConversationTitle(bound.campaign, bound.branch),
        );
      }
      const message = session
        ? '已绑定剧目 ' + session.campaignId + ' 的 ' + session.branchId + ' 分支。'
        : '当前线程尚未绑定剧目。';
      if (process.env.AGY_TAVERN_READER === 'browser') {
        return inject(
          message + '请打开阅读器链接选卡开局，或发送 /rp <剧目名或ID>（/rp help 查看全部命令）。只简短确认就绪，不要生成剧情或调用工具。',
        );
      }
      return inject(
        message +
          '请立刻调用一次 rp_open_reader 打开 AgyTavern 阅读器界面；工具返回后只简短确认就绪，等待玩家在阅读器选卡或输入行动，不要生成剧情或调用 rp_commit_turn。',
      );
    }
    if (/^\/(sessions|history)(?:\s+(all|全部|--all|-a))?$/i.test(command)) {
      return local(listCodexSessions(store,threadId,/\s+(?:all|全部|--all|-a)$/i.test(command)));
    }
    if (!session || !prompt) return {};
    if (!path.isAbsolute(file)) throw new Error('Codex 未提供有效会话记录。');
    const {offset} = await rolloutHeader(file,threadId);
    session.rollout = file;
    session.rolloutSize = offset;
    const common = settings(store, session);
    const {campaign,branch,card,preset,arcTurns} = common;
    const history = session.history ??= [];
    const oocModeCmd = /^\/ooc\s+(on|lock|开启|锁定|off|unlock|关闭|退出)$/i.exec(command);
    const bareOoc = /^\/ooc$/i.test(command);
    const theaterCmd = /^\/theater(?:\s+([\s\S]+))?$/i.exec(command);
    if (bareOoc) {
      const modeText = session.ooc ? '💬 持久 OOC 模式' : '🎭 剧场模式';
      return local(
        `当前模式：${modeText}\n- /ooc 你的话：单轮场外讨论（下一轮自动恢复剧场）\n- /ooc on：持久进入 OOC 模式\n- /ooc off 或 /theater：切回剧场模式`,
      );
    }
    if (oocModeCmd || (theaterCmd && !theaterCmd[1]?.trim())) {
      session.ooc = Boolean(oocModeCmd && /^(on|lock|开启|锁定)$/i.test(oocModeCmd[1]));
      history.push({turnId,ooc:session.ooc,input:false,chat:false,keys:[]});
      saveSession(store,session);
      return inject('只简短确认已切换到' + (session.ooc ? '场外讨论' : '剧场') + '，不推进剧情。');
    }
    let effectivePrompt = prompt;
    if (theaterCmd && theaterCmd[1]?.trim()) {
      session.ooc = false;
      effectivePrompt = theaterCmd[1].trim();
    }
    const resume = /^\/(?:rp-)?continue(?:\s+([\s\S]+))?$/i.exec(command);
    const pending = resume ? session.pending : undefined;
    if (resume && !pending) return local('本分支没有未归档的剧情。');
    const singleOoc = /^\/ooc(?:\s|$)/i.test(command);
    const mode = !resume && (singleOoc || session.ooc) ? 'chat' : 'theater';
    const processor = {store,campaign,card,preset,branchId:branch.id};
    const turnCount = session.turnCount+1;
    const slash = await runExtensionsSlashCommand({...processor,rawInput:prompt,cmdInput:command,mode,turnCount});
    if (slash?.terminate) return local(slash.userMarkdown || slash.systemMessage || '扩展操作完成。');
    if (!slash && /^\/(r|roll)(?:\s|$)/i.test(command)) return local('请先为当前剧目启用 dice 扩展。');
    const sections: string[] = [];
    const reset = !session.turnCount || !!session.rehydrate;
    let constants: string[] = [];
    if (reset) {
      const initial = startup(store,session,common);
      constants = initial.constantKeys;
      session.lore = initial.constantRecords;
      if (session.rehydrate) {
        sections.push(...initial.sections);
      } else {
        const processed = await runSessionStartProcessor({...processor,sections:initial.sections});
        sections.push(...processed.sections);
        if (branch.initialVars === undefined) store.saveBranch(campaign.id,{...branch,initialVars:processed.vars});
      }
      session.rehydrate = false;
    }
    const keys = new Set(reset ? constants : session.injectedKeys);
    if (slash?.systemMessage) sections.push(slash.systemMessage);
    if (slash?.userMarkdown) sections.push(slash.userMarkdown);
    const pre = pending ? {extraBlocks:[]} : await runPreTurnProcessor({...processor,lastUserInput:effectivePrompt,turnCount,mode});
    const cgPolicy = resolveCampaignCgPolicy(store.getConfig(), campaign);
    const nextStoryFloor = (arcTurns.at(-1)?.floor || 0) + 1;
    const cgEligibleForCue =
      mode === 'theater' &&
      !singleOoc &&
      (cgPolicy.mode === 'suggest' ||
        (cgPolicy.mode === 'auto' && shouldAutoTriggerCg(store, campaign, branch, nextStoryFloor)));
    const tail = buildPreInvocationTail({
      ...common,lastUserInput:effectivePrompt,recentTurns:arcTurns,alreadyInjectedKeys:keys,turnNum:turnCount,
      estimatedArcTokens:session.usage?.total_tokens || estimateArcContextTokens(0,arcTurns,[]),extraPreBlocks:pre.extraBlocks,
      effectiveMode:mode,isSingleTurnOoc:singleOoc,
      suggestAmendHint:arcTurns.length>0 && (session.lastWasOoc || /重写|改写|修订|amend/i.test(effectivePrompt)),
      cgEligibleForCue,
    });
    sections.push(tail.text);
    if (pending) {
      sections.push('本轮是断点续传，沿用玩家原行动：'+pending.prompt,
        pending.prose ? '以下是已保存的前文。若正文已完，只调用 rp_commit_turn 补交元数据；否则紧接断点写完后提交，不要重写前文。\n'+pending.prose : '没有可恢复的正文，请按原行动重新生成后提交。');
    }
    for (const key of tail.newlyTriggeredKeys) keys.add(key);
    session.injectedKeys = [...keys];
    const seenLore = new Set((session.lore || []).map((r) => r.key));
    session.lore = [
      ...(session.lore || []),
      ...tail.newlyTriggeredRecords.filter((r) => !seenLore.has(r.key)),
    ];
    session.turnCount++;
    session.lastWasOoc = mode === 'chat';
    history.push({turnId,ooc:session.ooc,chat:session.lastWasOoc,input:true,keys:[...constants,...tail.newlyTriggeredKeys],reset});
    session.active = {turnId,prompt:pending?.prompt || effectivePrompt,transcript:file,offset,canCommit:mode==='theater',prefix:pending?.prose};
    saveSession(store,session);
    const result=inject(sections.join('\n\n'));
    if(store.getConfig().showLoreTriggerNotice && tail.newlyTriggeredRecords.length) {
      return {...result,systemMessage:'本轮触发世界书 '+tail.newlyTriggeredRecords.map(r=>r.comment).join('、')};
    }
    return result;
  } finally {release();}
}

async function probeReader(origin: string): Promise<boolean> {
  try {
    const res = await fetch(origin + '/health', { signal: AbortSignal.timeout(500) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function launchReader(store: TavernStore, threadId: string) {
  const statePath = readerStateFile(store, threadId);
  if (fs.existsSync(statePath)) {
    try {
      const saved = z
        .object({ origin: z.string(), url: z.string() })
        .parse(JSON.parse(fs.readFileSync(statePath, 'utf8')));
      if (saved.origin.startsWith('http://127.0.0.1:') && (await probeReader(saved.origin))) {
        return saved.url;
      }
    } catch {
      // Stale or corrupt reader state file; spawn a fresh instance.
    }
  }
  const entry = fileURLToPath(new URL('../server/index.js',import.meta.url));
  const child = spawn(process.execPath,[entry,'--codex-reader',threadId],{detached:true,stdio:['ignore','pipe','ignore']});
  try {
    return await new Promise<string>((resolve,reject)=>{
      const timer = setTimeout(()=>reject(new Error('Reader 启动超时。')),5000);
      child.once('error', reject);
      child.once('exit',()=>reject(new Error('Reader 启动失败，请检查构建。')));
      child.stdout.once('data', data=>{clearTimeout(timer); resolve(String(data).trim());});
    });
  } finally {child.stdout.destroy();child.unref();}
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const store = codexStore();
    const event = eventSchema.parse(JSON.parse(await readBoundedStdin()));
    const result = await runCodexDirector(store, event);
    const cmd = stripLeadingMentionsForCommand(event.prompt?.trim() || '');
    if (
      event.hook_event_name === 'UserPromptSubmit' &&
      /^\/rp(?:\s|$)/i.test(cmd) &&
      !('decision' in result) &&
      process.env.AGY_TAVERN_READER === 'browser'
    ) {
      const link = await launchReader(store, event.session_id);
      process.stdout.write(JSON.stringify({...result,systemMessage:'AgyTavern 阅读器 '+link}));
    } else process.stdout.write(JSON.stringify(result));
  } catch (err) {
    process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n');
    process.exitCode = 2;
  }
}
