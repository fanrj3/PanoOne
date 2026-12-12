import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {createAdapter as codex} from './codex.mjs';
import {createAdapter as claude,claudeArguments} from './claude.mjs';
import {createAdapter as dsh} from './dsh.mjs';
import {readAcpCatalog,projectAcpCatalog} from './acp-catalog.mjs';
import {sanitizeModelCatalog} from '../models.mjs';
import {AgentHost} from '../host.mjs';
const mcp={command:'fixture'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function transport(script){const messages=[],launches=[];return{messages,launches,spawn(command,args,options){const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{queueMicrotask(()=>child.emit('close',0));return true};child.reply=value=>child.stdout.write(JSON.stringify(value)+'\n');child.stdin=new Writable({write(chunk,encoding,done){for(const line of String(chunk).trim().split('\n')){const value=JSON.parse(line);messages.push(value);queueMicrotask(()=>script(value,child))}done()}});launches.push({command,args,options});return child}}}
test('unlisted configured Codex model exposes separately labelled client parameters and preserves default sends',async()=>{
 const wire=transport((m,c)=>{if(m.method==='initialize')c.reply({id:m.id,result:{}});if(m.method==='model/list')c.reply({id:m.id,result:{data:[{id:'listed',model:'listed',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]}]}});if(m.method==='config/read')c.reply({id:m.id,result:{config:{model:'gpt-6.1-sol',model_reasoning_effort:'ultra'}}});});
 const adapter=await codex({candidate:{executable:'fixture'},cwd:'.',mcp,spawn:wire.spawn,emit:()=>{}});
 try{const catalog=sanitizeModelCatalog('codex',await adapter.models());const configured=catalog.models.find(v=>v.id==='gpt-6.1-sol');assert.equal(catalog.defaultModel,'gpt-6.1-sol');assert.equal(configured.reasoningStatus,'unknown');assert.equal(configured.reasoning.source,'client_parameter');assert.deepEqual(configured.reasoning.efforts.map(v=>v.id),['low','high','ultra']);assert.equal(configured.reasoning.defaultEffort,'ultra');assert.equal(wire.messages.some(v=>/turn\/start|config\/write/.test(v.method)),false)}finally{await adapter.close()}
});
test('Claude official initialize effort fields are per model and effort uses the documented per-process launch flag',async()=>{
 const wire=transport((m,c)=>{if(m.type==='control_request')c.reply({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{models:[{value:'default',supportsEffort:true,supportedEffortLevels:['low','medium','high','xhigh','max']},{value:'haiku'},{value:'disabled',supportsEffort:false}]}}})});
 const adapter=await claude({candidate:{executable:'fixture'},cwd:'.',mcp,spawn:wire.spawn,emit:()=>{},reasoningEffort:'max'});
 try{const catalog=await adapter.models();assert.equal(catalog.defaultModel,'default');assert.deepEqual(catalog.models[0].reasoning.efforts.map(v=>v.id),['low','medium','high','xhigh','max']);assert.equal(catalog.models[1].reasoningStatus,'unknown');assert.equal(catalog.models[2].reasoningStatus,'unsupported');assert.deepEqual(wire.launches[0].args.slice(-2),['--effort','max']);assert.equal(claudeArguments({mcp,catalogOnly:true,reasoningEffort:'max'}).includes('--effort'),false);assert.equal(wire.messages.some(v=>v.request?.subtype==='set_effort'||v.type==='user'),false)}finally{await adapter.close()}
});
test('ACP reads selected-model levels in its own empty session and deletes that session without prompts',async()=>{
 const options=(model)=>[{id:'native-model',category:'model',type:'select',currentValue:model,options:[{value:'base'},{value:'selected'}]},...(model==='selected'?[{id:'effort',category:'thought_level',type:'select',currentValue:'high',options:[{value:'low'},{value:'high'},{value:'max'}]}]:[])];
 const wire=transport((m,c)=>{if(m.method==='initialize')c.reply({id:m.id,result:{agentCapabilities:{sessionCapabilities:{delete:{}}}}});if(m.method==='session/new')c.reply({id:m.id,result:{sessionId:'own-catalog',configOptions:options('base')}});if(m.method==='session/set_config_option')c.reply({id:m.id,result:{configOptions:options('selected')}});if(m.method==='session/delete')c.reply({id:m.id,result:{}})});
 const catalog=await readAcpCatalog({candidate:{executable:'fixture'},cwd:'.',spawn:wire.spawn,model:'selected'});
 assert.equal(catalog.defaultModel,'selected');assert.equal(catalog.models[0].reasoningStatus,'unknown');assert.deepEqual(catalog.models[1].reasoning.efforts.map(v=>v.id),['low','high','max']);assert.deepEqual(wire.messages.find(v=>v.method==='session/set_config_option').params,{sessionId:'own-catalog',configId:'native-model',value:'selected'});assert.deepEqual(wire.messages.find(v=>v.method==='session/delete').params,{sessionId:'own-catalog'});assert.equal(wire.messages.some(v=>v.method==='session/prompt'),false);assert.deepEqual(wire.messages.find(v=>v.method==='session/new').params.mcpServers,[]);
});
test('ACP missing requested route remains an error and never attaches another model reasoning',()=>{
 const result=projectAcpCatalog({configOptions:[{id:'model',category:'model',type:'select',currentValue:'base',options:[{value:'base'},{value:'unread'}]},{id:'reasoning',category:'thought_level',type:'select',currentValue:'high',options:[{value:'high'}]}]},'unread');assert.equal(result.error,'model_capability_unavailable');assert.equal(result.models.find(v=>v.id==='unread').reasoningStatus,'unknown');assert.equal(result.models.find(v=>v.id==='unread').reasoning,undefined);
});
test('failed native capability reads are retryable and never cached as a successful unsupported model',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'panoone-reasoning-retry-'));let reads=0;
 const host=new AgentHost({directory,mcp,discovery:async()=>[{id:'codex',available:true}],adapterFactory:async()=>({async models(){reads++;return{source:'client',canSelect:true,models:[{id:'selected',reasoningStatus:'unknown'}],error:'model_capability_unavailable'}},async close(){}})});
 t.after(async()=>{await host.close();fs.rmSync(directory,{recursive:true,force:true})});
 const a=await host.models('codex',directory,false,'selected');const b=await host.models('codex',directory,false,'selected');assert.equal(reads,2);assert.equal(a.error,'model_catalog_unavailable');assert.equal(b.models[0].reasoningStatus,'unknown');assert.equal(host.modelCatalogs.size,0);
});
test('DSH isolated capability discovery retains configured route with unknown when inherited route is unavailable',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'panoone-dsh-reasoning-'));fs.mkdirSync(path.join(directory,'profiles','desktop'),{recursive:true});fs.writeFileSync(path.join(directory,'profiles','desktop','cordis.patch.yml'),JSON.stringify([{id:'llm-pi-ai',config:{providers:{'opencode-go':{apiKeyEnv:'REFERENCE_ONLY'}}}},{id:'agent-default-model',config:{provider:'opencode-go',model:'deepseek-v4.1-flash',reasoningEffort:'max'}}]));
 const wire=transport((m,c)=>{if(m.method==='initialize')c.reply({id:m.id,result:{agentCapabilities:{sessionCapabilities:{close:{}}}}});if(m.method==='session/new')c.reply({id:m.id,result:{sessionId:'own-private',configOptions:[{id:'model',category:'model',type:'select',currentValue:'builtin',options:[{value:'builtin'}]},{id:'reasoning',category:'thought_level',type:'select',currentValue:'high',options:[{value:'high'}]}]}});if(m.method==='session/close')c.reply({id:m.id,result:{}})});
 const adapter=await dsh({candidate:{executable:'fixture',version:'0.2.2',env:{DSH_HOME:directory}},cwd:directory,mcp,spawn:wire.spawn,emit:()=>{}});t.after(async()=>{await adapter.close();fs.rmSync(directory,{recursive:true,force:true})});
 const result=await adapter.models();assert.equal(result.error,'model_capability_unavailable');const selected=result.models.find(v=>v.id===JSON.stringify(['opencode-go','deepseek-v4.1-flash']));assert(selected);assert.equal(selected.reasoningStatus,'unknown');assert.equal(selected.reasoning,undefined);assert.notEqual(wire.launches[0].options.env.DSH_HOME,directory);assert.equal(wire.messages.some(v=>v.method==='session/prompt'),false);assert.equal(wire.messages.find(v=>v.method==='session/close').params.sessionId,'own-private');
});
test('idle Claude effort change rebuilds only its adapter and resumes the same native conversation',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'panoone-claude-effort-'));const launches=[];
 const host=new AgentHost({directory,mcp,discovery:async()=>[{id:'claude',available:true}],adapterFactory:async options=>{launches.push(options);return{async models(){return{source:'client',canSelect:true,defaultModel:'default',models:[{id:'default',reasoning:{efforts:[{id:'low'},{id:'max'}]}}]}},async send(){options.emit({type:'session',sessionId:'native-kept'});options.emit({type:'done',status:'complete'})},async close(){},async cancel(){}}}});
 t.after(async()=>{await host.close();fs.rmSync(directory,{recursive:true,force:true})});
 const session=await host.request({action:'create',agentId:'claude'});await host.request({action:'send',sessionId:session.id,text:'fixture'});await tick();await host.request({action:'setReasoning',sessionId:session.id,reasoningEffort:'max'});await host.request({action:'send',sessionId:session.id,text:'fixture'});await tick();const live=launches.filter(v=>!v.catalogOnly);assert.equal(live.length,2);assert.equal(live[1].reasoningEffort,'max');assert.equal(live[1].sessionId,'native-kept');
});
