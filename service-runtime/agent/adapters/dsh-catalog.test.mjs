import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {dshReasoningFromCatalog,readDshBuiltinModel,supplementDshReasoning} from './dsh-catalog.mjs';
const route={provider:'opencode-go',model:'deepseek-v4.1-flash'};
const builtin={provider:route.provider,id:route.model,reasoning:true,thinkingLevelMap:{off:null,minimal:null,low:'low',medium:null,high:'high',xhigh:null,max:'max'}};
const selected={...route,reasoningEffort:'max'};
const candidate={executable:'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe',args:['--expose-internals','C:/Program Files/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'],env:{ELECTRON_RUN_AS_NODE:'1'}};
test('installed exact DSH descriptor supplies only its official low/high/max mapping',()=>{assert.deepEqual(dshReasoningFromCatalog({route,settings:{apiKeyEnv:'REFERENCE_ONLY'},builtin,selected}),{reasoningStatus:'supported',reasoning:{efforts:[{id:'low'},{id:'high'},{id:'max'}],defaultEffort:'max'}});assert.equal(dshReasoningFromCatalog({route,settings:{},builtin:{...builtin,id:'other'},selected}),null)});
test('explicit DSH model capability and overrides replace rather than widen installed choices',()=>{
 assert.deepEqual(dshReasoningFromCatalog({route,settings:{models:[{id:route.model,reasoningEfforts:{low:'low',high:'high'}}]},builtin,selected}).reasoning.efforts.map(v=>v.id),['low','high']);
 assert.deepEqual(dshReasoningFromCatalog({route,settings:{modelOverrides:{[route.model]:{reasoningEfforts:false}}},builtin,selected}),{reasoningStatus:'unsupported'});
 assert.equal(dshReasoningFromCatalog({route,settings:{models:[{id:'other'}]},builtin,selected}),null);
 assert.equal(dshReasoningFromCatalog({route,settings:{models:[{id:route.model}],modelOverrides:{[route.model]:{reasoningEfforts:false}}},builtin,selected}),null);
 assert.equal(dshReasoningFromCatalog({route,settings:{modelOverrides:{[route.model]:{reasoningEfforts:{low:null}}}},builtin,selected}),null);
});
test('DSH static reader executes only public installed module code, without launcher args, profile or session IO',async()=>{
 let launch;const spawn=(command,args,options)=>{launch={command,args,options};const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};queueMicrotask(()=>{child.stdout.end(JSON.stringify(builtin));child.emit('close',0)});return child};
 assert.deepEqual(await readDshBuiltinModel({candidate,cwd:'.',spawn,...route}),builtin);assert.equal(launch.args[0],'--expose-internals');assert.match(launch.args[1],/dsh-static-catalog\.cjs$/);assert.equal(launch.args.some(v=>v===candidate.args[1]||v==='--profile'||v==='acp'),false);assert.equal(launch.options.stdio[0],'ignore');assert.deepEqual(JSON.parse(launch.args[2]).slice(1),[route.provider,route.model]);
 assert.equal(await readDshBuiltinModel({candidate:{executable:'unverified'},cwd:'.',spawn:()=>{throw Error('must not spawn')},...route}),null);
});
test('static DSH fallback enriches only selected exact route and preserves a valid default',async()=>{
 const id=JSON.stringify([route.provider,route.model]);const spawn=()=>{const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};queueMicrotask(()=>{child.stdout.end(JSON.stringify(builtin));child.emit('close',0)});return child};
 const result=await supplementDshReasoning({candidate,cwd:'.',spawn,patches:[{id:'llm-pi-ai',config:{providers:{[route.provider]:{apiKeyEnv:'REFERENCE_ONLY'}}}},{id:'agent-default-model',config:selected}],catalog:{models:[{id,name:route.model,reasoningStatus:'unknown'},{id:'other',reasoningStatus:'unknown'}],defaultModel:id,source:'configured'},model:id});assert.equal(result.models[0].reasoning.defaultEffort,'max');assert.equal(result.models[1].reasoning,undefined);assert.equal(result.error,undefined);
});
