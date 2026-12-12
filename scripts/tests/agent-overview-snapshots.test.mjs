import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const bundle=await build({entryPoints:[path.join(root,'src/lib/agentOverviewPersistence.ts')],bundle:true,write:false,format:'esm',platform:'node'});
const api=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const now=Date.now(),scope=JSON.stringify(['D:/研究/A']);
const download=(images=1217)=>({generatedAt:now,scope:'known_local_outputs',complete:true,partialReasons:[],totals:{images,bytes:1024,projects:1,datasets:1},tasks:{total:0,running:0,queued:0,completed:0,failed:0,cancelled:0,unknown:0},recent:[],sources:{workspacePaths:['D:/研究/A'],historyPaths:[],checkedOutputs:1,unavailable:0},geography:{source:'verified_image_metadata',locatedImages:520,unlocatedImages:images-520,complete:false,partialReasons:['unlocated_images'],bounds:[121,31,121,31],cells:[{id:'Shanghai',latitude:31,longitude:121,images:520,bounds:[121,31,121,31]}]}});
const serialized=data=>JSON.stringify({version:1,snapshots:[{kind:'downloads',key:scope,savedAt:now,data}]});
test('restore validates real summary/map counts, strips no scope boundaries and rejects malformed/stale/limited snapshots',()=>{
 const full=download();assert.equal(api.restoreOverviewSnapshots(serialized(full),now)[0].data.geography.locatedImages,520);
 for(const bad of [{...full,generatedAt:now-8*86400000},{...full,totals:{...full.totals,images:-1}},{...full,geography:{...full.geography,cells:[{...full.geography.cells[0],latitude:91}]}},{...full,geography:{...full.geography,cells:[]}},{...full,partialReasons:['time_limit']},{...full,sources:{...full.sources,historyPaths:['https://untrusted.example/output']}}])assert.equal(api.restoreOverviewSnapshots(serialized(bad),now).length,0);
 assert.equal(api.restoreOverviewSnapshots('{broken',now).length,0);
});
test('storage errors preserve the in-memory exact-scope summary; new true missing evidence invalidates persisted full data',()=>{
 const storage=new Map();globalThis.window={localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)}};
 api.saveOverviewSnapshot('downloads',scope,download());assert.equal(api.readSavedDownloadOverview(scope).totals.images,1217);assert.equal(api.readSavedDownloadOverview('other'),undefined);
 api.saveOverviewSnapshot('downloads',scope,{...download(),complete:false,partialReasons:['time_limit','outputs_unchecked']});assert.equal(api.readSavedDownloadOverview(scope).totals.images,1217);
 api.saveOverviewSnapshot('downloads',scope,{...download(),complete:false,partialReasons:['time_limit','source_missing']});assert.equal(api.readSavedDownloadOverview(scope),undefined);
 window.localStorage.setItem=()=>{throw Error('quota')};api.saveOverviewSnapshot('downloads',scope,download());assert.equal(api.readSavedDownloadOverview(scope).totals.images,1217);
});
