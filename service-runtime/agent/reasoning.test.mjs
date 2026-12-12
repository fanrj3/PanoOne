import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { AgentHost } from './host.mjs';
import { sanitizeModelCatalog } from './models.mjs';
import { createAdapter as codex } from './adapters/codex.mjs';
import { createAdapter as opencode } from './adapters/opencode.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
const catalog = { models: [{ id: 'native', default: true, reasoning: { efforts: [{id:'low'},{id:'high'}], defaultEffort: 'low' } }, { id: 'plain' }], defaultModel: 'native', canSelect: true, source: 'client' };
function transport(script) { const messages=[];return {messages,spawn(){const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{child.exitCode=0;queueMicrotask(()=>child.emit('close',0));return true};child.reply=value=>child.stdout.write(JSON.stringify(value)+'\n');child.stdin=new Writable({write(chunk,encoding,done){for(const line of String(chunk).trim().split('\n')){const message=JSON.parse(line);messages.push(message);queueMicrotask(()=>script(message,child))}done()}});return child}}; }
test('catalog exposes only bounded declared reasoning choices; never infers levels for plain models',()=>{
 const result=sanitizeModelCatalog('codex',{...catalog,models:[...catalog.models,{id:'untrusted',reasoning:{efforts:[{id:'high',name:'High',secret:'private'},{id:'high'},{id:'\n'}],defaultEffort:'invented',configuration:{key:'private'}}}]});
 assert.equal(result.models[1].reasoning,undefined);assert.deepEqual(result.models[2].reasoning,{efforts:[{id:'high',name:'High'}]});assert(!JSON.stringify(result).includes('private'));
});
test('host validates per model, persists exact choices, coalesces independent catalogs and default send never waits on a catalog',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'panoone-reasoning-'));let catalogReads=0,release;const sends=[],instances=[];
 const host=new AgentHost({directory:dir,mcp:{command:'fixture'},discovery:async()=>[{id:'codex',available:true}],adapterFactory:async options=>{const adapter={async models(){catalogReads++;if(release)await new Promise(resolve=>release=resolve);return catalog},async send(input){sends.push(input)},async close(){},async cancel(){}};instances.push({options,adapter});return adapter}});
 t.after(async()=>{await host.close();assert(path.basename(dir).startsWith('panoone-reasoning-'));fs.rmSync(dir,{recursive:true,force:true})});
 const inherited=await host.request({action:'create',agentId:'codex'});assert.equal(catalogReads,0);
 await host.request({action:'send',sessionId:inherited.id,text:'fixture'});await tick();assert.equal(catalogReads,0);assert.equal(sends[0].reasoningEffort,null);assert.equal(instances[0].options.catalogOnly,undefined);
 await host.request({action:'cancel',sessionId:inherited.id});
 const session=await host.request({action:'create',agentId:'codex',model:'native',reasoningEffort:'high'});assert.equal(catalogReads,2);assert.equal(session.reasoningEffort,'high');
 await assert.rejects(host.request({action:'setReasoning',sessionId:session.id,reasoningEffort:'max'}),/reasoning_effort_unavailable/);
 await host.request({action:'send',sessionId:session.id,text:'fixture'});await tick();assert.equal(sends.at(-1).reasoningEffort,'high');
 await assert.rejects(host.request({action:'setReasoning',sessionId:session.id,reasoningEffort:'low'}),/turn_in_progress/);await host.request({action:'cancel',sessionId:session.id});
 await host.request({action:'setReasoning',sessionId:session.id,reasoningEffort:null});assert.equal(session.reasoningEffort,null);assert.equal(session.reasoningReset,true);
 await host.request({action:'setModel',sessionId:session.id,model:'plain'});await assert.rejects(host.request({action:'setReasoning',sessionId:session.id,reasoningEffort:'low'}),/reasoning_effort_unavailable/);
 host.modelCatalogs.clear();const before=catalogReads;release=true;const a=host.request({action:'models',agentId:'codex'}),b=host.request({action:'models',agentId:'codex'});await tick();assert.equal(catalogReads,before+1);release();await Promise.all([a,b]);assert.equal(catalogReads,before+1);
});

test('host replaces connection preparation with actual activity and retains failed reasoning reset',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'panoone-reasoning-'));let emit,sends=0;
 const host=new AgentHost({directory:dir,mcp:{command:'fixture'},discovery:async()=>[{id:'codex',available:true}],adapterFactory:async options=>{emit=options.emit;return{async send(){if(++sends===2){emit({type:'error',message:'fixture_error'});emit({type:'done',status:'error'})}},async close(){},async cancel(){}}}});
 t.after(async()=>{await host.close();assert(path.basename(dir).startsWith('panoone-reasoning-'));fs.rmSync(dir,{recursive:true,force:true})});
 const session=await host.request({action:'create',agentId:'codex'});await host.request({action:'send',sessionId:session.id,text:'fixture'});await tick();assert.equal(session.status,'connecting_client');emit({type:'text_delta',text:'actual response'});assert.equal(session.status,'running');emit({type:'done',status:'error'});
 session.reasoningReset=true;await host.request({action:'send',sessionId:session.id,text:'fixture'});await tick();assert.equal(session.reasoningReset,true);
});
test('Codex forwards only observed supported efforts and exact turn effort, with default untouched on initial send',async()=>{
 const wire=transport((m,c)=>{if(m.method==='initialize')c.reply({id:m.id,result:{}});if(m.method==='model/list')c.reply({id:m.id,result:{data:[{id:'native',model:'native',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low',description:'Faster'},{reasoningEffort:'high'}],defaultReasoningEffort:'low'}]}});if(m.method==='config/read')c.reply({id:m.id,result:{config:{model:'native',model_reasoning_effort:'low'}}});if(m.method==='thread/start')c.reply({id:m.id,result:{thread:{id:'t'}}});if(m.method==='turn/start'){c.reply({id:m.id,result:{turn:{id:'turn'}}});queueMicrotask(()=>c.reply({method:'turn/completed',params:{threadId:'t',turn:{status:'completed'}}}))}});
 const adapter=await codex({candidate:{executable:'fixture'},cwd:'.',mcp:{command:'fixture'},spawn:wire.spawn,emit:()=>{}});try{const models=await adapter.models();assert.deepEqual(models.models[0].reasoning.efforts.map(v=>v.id),['low','high']);await adapter.send({text:'fixture',reasoningEffort:null});await tick();assert.equal(wire.messages.filter(m=>m.method==='turn/start').at(-1).params.effort,undefined);await adapter.send({text:'fixture',reasoningEffort:'high'});await tick();assert.equal(wire.messages.filter(m=>m.method==='turn/start').at(-1).params.effort,'high');await adapter.send({text:'fixture',reasoningEffort:null,resetReasoning:true});assert.equal(wire.messages.filter(m=>m.method==='turn/start').at(-1).params.effort,'low')}finally{await adapter.close()}
});
test('OpenCode uses native ACP thought_level only for the model that declared it',async()=>{
 const configs=[{id:'model',type:'select',category:'model',currentValue:'native',options:[{value:'native',name:'Native'},{value:'other',name:'Other'}]},{id:'thought',type:'select',category:'thought_level',currentValue:'low',options:[{value:'low',name:'Low'},{value:'high',name:'High'}]}];let n=0;
 const wire=transport((m,c)=>{if(m.method==='initialize')c.reply({id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{delete:{}}}}});if(m.method==='session/new')c.reply({id:m.id,result:{sessionId:'s'+(++n),configOptions:configs}});if(['session/delete','session/set_config_option'].includes(m.method))c.reply({id:m.id,result:{configOptions:configs}});if(m.method==='session/prompt')c.reply({id:m.id,result:{stopReason:'end_turn'}})});
 const adapter=await opencode({candidate:{executable:'fixture'},cwd:'.',mcp:{command:'fixture'},spawn:wire.spawn,emit:()=>{}});try{const models=await adapter.models();assert.equal(models.models[1].reasoning,undefined);assert.equal(models.models[0].reasoning.efforts.length,2);await adapter.send({text:'fixture',reasoningEffort:'high'});assert.equal(wire.messages.find(m=>m.method==='session/set_config_option').params.configId,'thought');assert.equal(wire.messages.find(m=>m.method==='session/set_config_option').params.value,'high');await adapter.send({text:'fixture',reasoningEffort:null,resetReasoning:true});assert.equal(wire.messages.filter(m=>m.method==='session/set_config_option').at(-1).params.value,'low')}finally{await adapter.close()}
});
