import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const bundle=await build({entryPoints:[path.join(root,'src/lib/agentOverviewCache.ts')],bundle:true,write:false,format:'esm',platform:'node'});
const{createOverviewCache,readOverviewView,writeOverviewView,downloadOverviewCache,agentOverviewScope}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
test('one pending request is reused across consumers including forced refresh',async()=>{
 const c=createOverviewCache();let resolve,calls=0;const load=()=>{calls++;return new Promise(r=>resolve=r)};
 const a=c.read('scope/revision/range',load),b=c.read('scope/revision/range',load,true);assert.equal(a,b);await Promise.resolve();assert.equal(calls,1);resolve(10);assert.equal(await a,10);assert.equal(await c.read('scope/revision/range',()=>Promise.reject('unexpected')),10);
});
test('TTL expires real snapshots and errors retain measured data without fresh status',async()=>{
 let now=100;const c=createOverviewCache({ttl:30,now:()=>now});await c.read('a',async()=>20);now=129;assert.equal(c.peek('a').fresh,true);now=130;assert.equal(c.peek('a').fresh,false);await assert.rejects(c.read('a',async()=>{throw Error('offline')}));assert.equal(c.peek('a').data,20);assert.equal(c.peek('a').fresh,false);await c.read('a',async()=>25);assert.equal(c.peek('a').data,25);assert.equal(c.peek('a').fresh,true);
});
test('scope, range and revision keys never substitute one another',async()=>{
 const c=createOverviewCache();for(const k of ['A/r1/all','A/r1/7d','A/r2/all','B/r1/all'])await c.read(k,async()=>k);assert.equal(c.peek('A/r1/all').data,'A/r1/all');assert.equal(c.peek('B/r2/all').data,undefined);
});
test('bounded cache evicts old pending entries without late resurrection',async()=>{
 const c=createOverviewCache({limit:2});let resolve;const old=c.read('old',()=>new Promise(r=>resolve=r));await Promise.resolve();await c.read('middle',async()=>2);await c.read('latest',async()=>3);assert.equal(c.size,2);resolve(1);await old;assert.equal(c.peek('old').data,undefined);assert.equal(c.size,2);
});
test('synchronously thrown loaders recover and a rejected promise does not block retry',async()=>{
 const c=createOverviewCache();await assert.rejects(c.read('a',()=>{throw Error('failure')}));assert.equal(c.peek('a').pending,undefined);assert.equal(await c.read('a',async()=>42),42);
});
test('workspace view preferences are validated, bounded and survive storage errors',()=>{
 const memory=new Map();globalThis.sessionStorage={getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,v)};
 writeOverviewView('A',{tab:'models',range:'7d'});writeOverviewView('B',{tab:'overview',range:'30d'});assert.deepEqual(readOverviewView('A'),{tab:'models',range:'7d'});assert.deepEqual(readOverviewView('B'),{tab:'overview',range:'30d'});for(let i=0;i<30;i++)writeOverviewView('scope'+i,{tab:'models',range:'all'});assert(Object.keys(JSON.parse(memory.values().next().value)).length<=12);globalThis.sessionStorage={getItem:()=>{throw Error('blocked')},setItem:()=>{throw Error('blocked')}};writeOverviewView('blocked',{tab:'overview',range:'7d'});assert.deepEqual(readOverviewView('blocked'),{tab:'overview',range:'7d'});assert.deepEqual(readOverviewView('unknown'),{tab:'downloads',range:'all'});
});


test('persisted views for other workspaces survive a write after a fresh module load',async()=>{
 const memory=new Map([['panoone.agent.overview-view.v1',JSON.stringify({savedA:{tab:'models',range:'7d'},savedB:{tab:'overview',range:'30d'}})]]);
 globalThis.sessionStorage={getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,v)};
 const fresh=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64')+'#fresh-view-test');
 assert.deepEqual(fresh.readOverviewView('savedA'),{tab:'models',range:'7d'});
 fresh.writeOverviewView('newC',{tab:'overview',range:'all'});
 assert.deepEqual(JSON.parse(memory.get('panoone.agent.overview-view.v1')).savedB,{tab:'overview',range:'30d'});
});

test('forced budget-only partial within TTL retains the full snapshot but becomes stale with a retryable error',async()=>{
 const c=downloadOverviewCache;c.clear();const full={complete:true,partialReasons:[],totals:{images:1217},geography:{locatedImages:520,partialReasons:['unlocated_images']}};
 await c.read('same-scope/revision',async()=>full);assert.equal(c.peek('same-scope/revision').fresh,true);
 await assert.rejects(c.read('same-scope/revision',async()=>({...full,complete:false,totals:{images:676},partialReasons:['time_limit','outputs_unchecked'],geography:{locatedImages:0,partialReasons:['geography_time_limit','unlocated_images']}}),true),/incomplete_refresh/);
 assert.equal(c.peek('same-scope/revision').data,full);assert.equal(c.peek('same-scope/revision').fresh,false);assert(c.peek('same-scope/revision').error);
 const missing={...full,complete:false,totals:{images:null},partialReasons:['time_limit','source_missing']};await c.read('same-scope/revision',async()=>missing,true);assert.equal(c.peek('same-scope/revision').data,missing);
 const smaller={...full,totals:{images:500}};await c.read('same-scope/revision',async()=>smaller,true);assert.equal(c.peek('same-scope/revision').data,smaller);
});

test('canonical scopes deduplicate separators without damaging drive/POSIX roots',()=>{
 assert.equal(agentOverviewScope(['C:\\','C:/']),JSON.stringify(['C:/']));assert.equal(agentOverviewScope(['/']),JSON.stringify(['/']));assert.equal(agentOverviewScope(['D:\\研究\\项目\\','D:/研究/项目']),JSON.stringify(['D:/研究/项目']));
});

test('seeding a snapshot during a pending read keeps the same promise and publishes its eventual result',async()=>{
 const c=createOverviewCache();let resolve;const pending=c.read('scope',()=>new Promise(r=>resolve=r));await Promise.resolve();
 const saved={images:1217};c.seed('scope',saved);assert.equal(c.peek('scope').data,saved);assert.equal(c.peek('scope').pending,pending);assert.equal(c.peek('scope').fresh,false);
 assert.equal(c.read('scope',()=>{throw Error('duplicate request')},true),pending);resolve({images:1300});await pending;assert.deepEqual(c.peek('scope').data,{images:1300});assert.equal(c.peek('scope').pending,undefined);assert.equal(c.peek('scope').fresh,true);
});

