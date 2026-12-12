// Shared native boundary for real React/shadcn Agent browser tests.
// This fixture never starts a CLI, model, service, or download.
import { EXPECTED_TOOLS } from '../../mcp/test/fixtures/tool-names.mjs';
export const agentBoundarySource = String.raw`
import {aggregateConversationOverview} from '../../service-runtime/agent/overview.mjs';
const key='panoone.agent-chat.qa-host';const clone=(v:any)=>JSON.parse(JSON.stringify(v));
let persisted:any;try{persisted=JSON.parse(localStorage.getItem(key)||'null')}catch{}
let clock=Date.now(),counter=persisted?.counter||0;const listeners=new Map<string,Set<any>>();
const q=new URLSearchParams(location.search);const candidates=[
 {id:'codex',name:'Codex',installed:true,available:true,version:'0.131.0',path:'C:/Program Files/Codex/codex.exe',loginCommand:'codex login'},
 {id:'claude',name:'Claude Code',installed:true,available:true,version:'2.2.5',path:'C:/Users/研究员/.local/bin/claude.exe',loginCommand:'claude auth login'},
 {id:'dsh',name:'DSH',installed:true,available:true,version:'0.2.2-rc.1',path:'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe',loginCommand:'dsh web'},
 {id:'opencode',name:'OpenCode',installed:false,available:false,loginCommand:'opencode auth login'},
];
const qa:any=(window as any).__agentQA={calls:[],candidates:q.has('noagents')?candidates.map(c=>({...c,available:false,installed:false})):q.has('unavailable')?candidates.map(c=>({...c,available:false})):candidates,sessions:persisted?.sessions||[],settings:persisted?.settings||{material:'pixel'},desktop:!q.has('browser'),summaries:q.has('summaries'),holdGet:q.has('holdGet'),sendError:'',listError:'',createError:''};
qa.downloadOverview={generatedAt:Date.now(),scope:'known_local_outputs',complete:true,partialReasons:[],totals:{images:0,bytes:0,projects:0,datasets:0},tasks:{total:0,running:0,queued:0,completed:0,failed:0,cancelled:0,unknown:0},recent:[],sources:{workspacePaths:[],historyPaths:[],checkedOutputs:0,unavailable:0}};
qa.downloadOverviewError='';qa.holdDownloadOverview=false;qa.pendingDownloadOverviews=[];
qa.releaseDownloadOverview=(index=0)=>{const [pending]=qa.pendingDownloadOverviews.splice(index,1);pending?.resolve(null)};
qa.mcpStatus={appVersion:'0.6.1',mcpVersion:'1.0.0',transport:'stdio',platform:'windows',command:'C:/Program Files/PanoOne 测试/panoon.exe',args:['mcp'],nodeVersion:'v25.2.1',ready:true,missing:[],serviceUrl:'http://127.0.0.1:8787',resourceDir:'C:/Program Files/PanoOne 测试',tools:${JSON.stringify(EXPECTED_TOOLS)}};
function save(){localStorage.setItem(key,JSON.stringify({sessions:qa.sessions,settings:qa.settings,counter}))}
function dispatch(name:string,payload:any){for(const listener of listeners.get(name)||[])listener({event:name,payload:clone(payload)})}
function publish(s:any){s.updatedAt=++clock;s.loaded=true;save();dispatch('agent-chat-update',{session:s});return clone(s)}
function session(id:string){const s=qa.sessions.find((v:any)=>v.id===id);if(!s)throw new Error('session_not_found');return s}
function sendNow(s:any,r:any){s.title=s.title||r.text.slice(0,60);s.busy=true;s.error='';s.nativeSessionId='native-'+s.id;s.messages.push({id:'m-'+(++counter),role:'user',text:r.text,attachments:r.attachments,status:'complete',createdAt:++clock},{id:'m-'+(++counter),role:'assistant',text:'',status:'streaming',createdAt:++clock});return publish(s)}
qa.patch=(id:string,changes:any)=>{const s=session(id);Object.assign(s,changes);return publish(s)};
qa.finish=(id:string,text:string)=>{const s=session(id);const reply=[...s.messages].reverse().find((m:any)=>m.role==='assistant');reply.text=text;reply.status='complete';s.busy=false;s.permissions=[];publish(s);if(s.queuedMessages?.length&&!s.queuePaused)return sendNow(s,s.queuedMessages.shift());return clone(s)};
qa.permission=(id:string,requestId:string)=>{const s=session(id);s.permissions.push({requestId,title:'Download permission '+requestId,details:{project:'城市研究',output:'D:/研究/街景数据'},createdAt:++clock});return publish(s)};
qa.tool=(id:string)=>{const s=session(id);s.tools.push({id:'tool-'+id,name:'panoon_status',input:{scope:'本机'},output:{status:'ready',workers:1},status:'complete',createdAt:++clock});return publish(s)};
qa.disconnect=()=>dispatch('agent-chat-disconnected',{});
export const isTauri=()=>qa.desktop;
export async function listen(name:string,listener:any){if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name)!.add(listener);return()=>listeners.get(name)?.delete(listener)}
export async function invoke(command:string,args:any={}){
 qa.calls.push(clone({command,args}));
 if(command==='get_mcp_integration_status')return clone(qa.mcpStatus);
 if(command==='open_path')return null;
 if(command==='default_workspace_root')return 'D:/研究/PanoOne 工作区';
 if(command!=='agent_request')throw new Error('Unexpected IPC '+command);
 const r=args.request;
 if(r.action==='list'){if(qa.listError)throw new Error(qa.listError);return clone({sessions:qa.summaries?qa.sessions.map((s:any)=>({...s,messages:[],tools:[],permissions:[],loaded:false})):qa.sessions,settings:qa.settings})}
 if(r.action==='discover')return clone(qa.candidates);
 if(r.action==='overview'){if(qa.overviewError)throw new Error(qa.overviewError);return clone(aggregateConversationOverview(qa.sessions,{range:r.range,timeZone:r.timeZone}))}
 if(r.action==='downloadOverview'){const result=clone(qa.downloadOverview),error=qa.downloadOverviewError;if(qa.holdDownloadOverview)await new Promise(resolve=>qa.pendingDownloadOverviews.push({request:clone(r),resolve}));if(error)throw new Error(error);return result}
 if(r.action==='models'){if(qa.modelsError)throw new Error(qa.modelsError);return clone(qa.modelCatalog||{agentId:r.agentId,models:[{id:'qa-small',name:'QA Small'},{id:'qa-large',name:'QA Large'}],canSelect:true,source:'client',defaultModel:'qa-small',checkedAt:Date.now()})}
 if(r.action==='create'){
  if(qa.createError)throw new Error(qa.createError);
  if(!qa.candidates.find((c:any)=>c.id===r.agentId)?.available)throw new Error('agent_unavailable');
  const s={id:'qa-session-'+(++counter),agentId:r.agentId,model:r.model||null,title:'',cwd:r.cwd,messages:[],tools:[],permissions:[],loaded:true,busy:false,createdAt:++clock,updatedAt:clock};qa.sessions.push(s);save();return clone(s)
 }
 if(r.action==='settings'){qa.settings.material=r.material;save();return clone(qa.settings)}
 if(r.action==='deleteSession'){qa.sessions=qa.sessions.filter((s:any)=>s.id!==r.sessionId);save();return null}
 const s=session(r.sessionId);
 if(r.action==='setModel'){if(qa.modelChangeError)throw new Error(qa.modelChangeError);if(s.busy)throw new Error('turn_in_progress');s.model=r.model;return publish(s)}
 if(r.action==='get'){if(qa.holdGet)await new Promise(resolve=>{qa.releaseGet=()=>{qa.holdGet=false;resolve(null)}});return clone({...s,loaded:true})}
 if(r.action==='send'){
  if(qa.sendError)throw new Error(qa.sendError);
  if(r.queuedMessageId){if(s.busy)throw new Error('turn_in_progress');if(s.queuedMessages?.[0]?.id!==r.queuedMessageId)throw new Error('queued_message_not_found');s.queuePaused=false;return sendNow(s,s.queuedMessages.shift())}
  if(r.queueIfBusy&&(s.busy||s.queuedMessages?.length)){const items=s.queuedMessages||=[];if(items.length>=8)throw new Error('queued_messages_full');items.push({id:'queued-'+(++counter),text:r.text,attachments:r.attachments,createdAt:++clock});s.queuePaused=false;publish(s);if(!s.busy)return sendNow(s,items.shift());return clone(s)}
  if(s.busy)throw new Error('turn_in_progress');return sendNow(s,r)
 }
 if(r.action==='respond'){s.permissions=s.permissions.filter((p:any)=>p.requestId!==r.requestId);return publish(s)}
 if(r.action==='cancel'){s.busy=false;s.permissions=[];s.status='cancelled';if(s.queuedMessages?.length)s.queuePaused=true;for(const m of s.messages)if(m.status==='streaming')m.status='error';return publish(s)}
 if(r.action==='removeQueuedMessage'){s.queuedMessages=s.queuedMessages.filter((m:any)=>m.id!==r.messageId);return publish(s)}
 if(r.action==='deleteMessage'){s.messages=s.messages.filter((m:any)=>m.id!==r.messageId);return publish(s)}
 throw new Error('Unexpected action '+r.action)
}
`;
