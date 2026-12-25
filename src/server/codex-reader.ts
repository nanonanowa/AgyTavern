import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { z } from 'zod';
import { CodexApp } from '../shared/codex-app.js';
import { acquireCodexLock, boundBranch, partialFile, readerStateFile, readSession } from '../shared/codex-session.js';
import { getBranchAncestryTurns } from '../shared/branch-engine.js';
import { resolveAllowedImageDomains } from '../shared/css-engine.js';
import { readCgMediaFile } from '../shared/cg-engine.js';
import { syncHistory } from '../shared/codex-timeline.js';
import type { TavernStore } from '../shared/storage.js';

const host = `<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgyTavern · Codex</title>
<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
<iframe title="AgyTavern" sandbox="allow-scripts allow-downloads allow-modals" allow="clipboard-write"></iframe>
<script>
const frame=document.querySelector('iframe'), token=location.hash.slice(1);
addEventListener("message",async event=>{
  if(event.source!==frame.contentWindow||event.origin!=="null")return;
  const {id,method,params,jsonrpc}=event.data||{};
  if(jsonrpc!=="2.0"||id==null||!method)return;
  const answer={jsonrpc,id};
  try{
    if(method==='ui/initialize'){
      answer.result={protocolVersion:'2026-01-26',hostInfo:{name:'Codex',version:'1'},
        hostCapabilities:{message:{},codexTarget:true},hostContext:{theme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}};
    }else{
      const response=await fetch('/rpc',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({method,params})});
      if(!response.ok)throw Error(await response.text());
      answer.result=await response.json();
    }
  }catch(e){answer.error={code:-32000,message:e.message}}
  frame.contentWindow.postMessage(answer,'*');
});
frame.src='/reader';
</script></html>`;

const rpc = z.discriminatedUnion('method',[
  z.object({method:z.literal('tools/call'),params:z.object({
    name:z.literal('rp_app_dispatch'),
    arguments:z.object({action:z.enum(['get_state','get_avatars','get_cg_media','cg_action','update_campaign','import_st','toggle_floor_meta',
      'inspect_asset','save_taste','search_floors','manage_asset','upload_asset','export_asset']),
      payload:z.record(z.unknown()).default({})}),
  })}),
  z.object({method:z.literal('ui/message'),params:z.object({
    role:z.literal('user'),content:z.tuple([z.object({type:z.literal('text'),text:z.string().trim().min(1)})]),
    codexTarget:z.object({campaignId:z.string(),branchId:z.string(),head:z.string()}),
  })}),
]);

type Dispatch = (action:string,payload:Record<string,unknown>) => Promise<unknown>;

export function verifyReaderTarget(store:TavernStore,threadId:string,target:{campaignId:string;branchId:string;head:string}) {
  const session=readSession(store,threadId);
  if(!session || session.campaignId!==target.campaignId || session.branchId!==target.branchId)
    throw new Error('该页面与当前会话不匹配，请回到已绑定分支。');
  if(session.active)throw new Error('请等待本轮结束。');
  const bound=boundBranch(store,session);
  const head=getBranchAncestryTurns({store,...bound}).allAncestryTurns.at(-1);
  if((head?.id || '')!==target.head)throw new Error('楼层已更新，请刷新再发送。');
}

// One process per explicitly mounted tab. This endpoint cannot choose a
// destination thread, forward arbitrary MCP calls or launch shell commands.
export async function startReader(store:TavernStore,threadId:string,html:string,dispatch:Dispatch) {
  const token=randomBytes(32).toString('hex');
  let app:CodexApp|undefined;
  let connecting:Promise<CodexApp>|undefined;
  let touched=Date.now();
  let sending=false;
  let lastItem='';
  const notify=(method:string,raw:unknown)=>{
    const event=z.object({threadId:z.literal(threadId),turnId:z.string().optional(),itemId:z.string().optional(),delta:z.string().optional()}).safeParse(raw);
    if(!event.success) return;
    const {turnId,delta,itemId}=event.data;
    if(method==='thread/reverted' && app) {
      const current=readSession(store,threadId);
      if(current?.rollout) {
        const release=acquireCodexLock(store,threadId);
        void syncHistory(store,threadId,current.rollout,undefined,app).catch(()=>{}).finally(release);
      }
    }
    if(method!=='item/agentMessage/delta'|| !turnId || !delta)return;
    const active=readSession(store,threadId)?.active;
    if(!active?.canCommit || active.turnId!==turnId)return;
    const file=partialFile(store,threadId,turnId);
    const key=turnId+':'+itemId;
    fs.writeFileSync(file,delta,{flag:lastItem===key?'a':'w',mode:0o600});
    lastItem=key;
  };
  const connect=async()=>{
    if(app?.connected)return app;
    if(!connecting) connecting=(async()=>{
      const client=await CodexApp.connect((method,params)=>{
        try {notify(method,params);}catch(err){console.error('Reader event:',err);}
      });
      try {await client.attach(threadId);}catch(err){client.close();throw err;}
      app=client;
      return client;
    })().finally(()=>{connecting=undefined;});
    return connecting;
  };
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    try {
      const reqHost = String(req.headers.host || '');
      if (!/^(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(reqHost)) throw new Error('无效来源');
      if(req.method==='GET' && req.url==='/health'){
        res.setHeader('Content-Type','text/plain; charset=utf-8');
        res.end('ok');return;
      }
      if(req.method==='GET' && req.url==='/favicon.ico'){
        res.writeHead(204).end();return;
      }
      if(req.method==='GET' && req.url?.startsWith('/api/media?')){
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        const campaignId = parsedUrl.searchParams.get('campaignId') || '';
        const file = parsedUrl.searchParams.get('file') || '';
        const media = campaignId && file ? readCgMediaFile(store, campaignId, file) : null;
        if (!media) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
          return;
        }
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Content-Type', media.mimeType);
        res.end(media.buffer);
        return;
      }
      if(req.method==='GET' && (req.url==='/'||req.url==='/reader')){
        res.setHeader('Content-Type','text/html; charset=utf-8');
        if(req.url==='/') res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'");
        else {
          const allowedImg = resolveAllowedImageDomains(store.getConfig().allowedImageDomains).join(' ');
          res.setHeader(
            'Content-Security-Policy',
            `frame-ancestors 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; img-src 'self' data: blob:${allowedImg ? ' ' + allowedImg : ''}`,
          );
        }
        res.end(req.url==='/'?host:html);return;
      }
      if(req.method!=='POST'||req.url!=='/rpc'||req.headers.origin!=='http://'+reqHost||req.headers.authorization!=='Bearer '+token) {
        res.writeHead(403).end('Reader 未授权');return;
      }
      const body:Buffer[]=[];
      let size=0;
      for await (const chunk of req) {
        size+=chunk.length;
        if(size>96*1024*1024) throw new Error('请求过大。');
        body.push(chunk);
      }
      const request=rpc.parse(JSON.parse(Buffer.concat(body).toString()));
      touched=Date.now();
      let result:unknown;
      if(request.method==='tools/call') {
        const {action,payload}=request.params.arguments;
        if(action==='update_campaign' && payload.action==='sync_host_themes') throw new Error('Codex 不安装 AGY 主题。');
        result=await dispatch(action,payload);
      }else{
        if(sending)throw new Error('上一条消息正在发送。');
        sending=true;
        try{
          const client=await connect();
          verifyReaderTarget(store,threadId,request.params.codexTarget);
          await client.send(threadId,request.params.content[0].text);
          result={};
        }finally{sending=false;}
      }
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(result));
    }catch(err){res.writeHead(400,{'Content-Type':'text/plain; charset=utf-8'}).end(err instanceof Error ? err.message : String(err));}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  if(!address||typeof address==='string') throw new Error('Reader 无法启动。');
  const origin='http://127.0.0.1:'+address.port;
  const url=origin+'/#'+token;
  const statePath=readerStateFile(store,threadId);
  const stateTmp=statePath+'.'+process.pid+'.tmp';
  try {
    fs.writeFileSync(stateTmp,JSON.stringify({pid:process.pid,origin,url}),{mode:0o600});
    fs.renameSync(stateTmp,statePath);
  } finally {fs.rmSync(stateTmp,{force:true});}
  const timer=setInterval(()=>{
    if(Date.now()-touched>15*60_000) server.close();
  },60_000);
  server.once('close',()=>{
    clearInterval(timer);
    app?.close();
    try {
      if(fs.existsSync(statePath)) {
        const cur=JSON.parse(fs.readFileSync(statePath,'utf8')) as {pid?:number;origin?:string};
        if(cur.pid===process.pid && cur.origin===origin) fs.rmSync(statePath,{force:true});
      }
    } catch {}
  });
  void connect().catch(()=>{}); // CLI-only sessions can still read and manage assets.
  return {server,url};
}
