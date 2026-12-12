import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {decodeDshModelId} from './dsh-models.mjs';
import {sanitizeReasoning} from '../models.mjs';

// Run only a public static module lookup in the installed Electron's Node mode.
// Never import the Harness launcher, boot a profile, or open a native session.
const catalogScript=fileURLToPath(new URL('./dsh-static-catalog.cjs',import.meta.url));

export async function readDshBuiltinModel({candidate,cwd,spawn,provider,model}) {
  const entry=candidate.env?.ELECTRON_RUN_AS_NODE==='1'&&(candidate.args||[]).find(value=>/[\\/]dsh-desktop-host[\\/]lib[\\/]cli\.js$/i.test(value));
  if(!entry||!candidate.args.includes('--expose-internals'))return null;
  const packageRoot=join(resolve(dirname(entry),'../../..'),'@earendil-works','pi-ai');
  return new Promise(resolveResult=>{
    let child,stdout='',settled=false;
    const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolveResult(value)};
    const timer=setTimeout(()=>{child?.kill();finish(null)},10000);timer.unref?.();
    try{child=spawn(candidate.executable,['--expose-internals',catalogScript,JSON.stringify([packageRoot,provider,model])],{cwd,env:{...process.env,...candidate.env},windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']})}catch{finish(null);return}
    child.stdout.on('data',chunk=>{stdout+=String(chunk);if(stdout.length>16384){child.kill();finish(null)}});child.stderr.on('data',()=>{});child.once('error',()=>finish(null));child.once('close',code=>{try{const value=code===0?JSON.parse(stdout):null;finish(value?.provider===provider&&value?.id===model?value:null)}catch{finish(null)}});
  });
}

// Mirrors the installed DSH's exact-model getSupportedThinkingLevels contract.
// Explicit models replace the route, modelOverrides apply only to inherited IDs.
export function dshReasoningFromCatalog({route,settings,builtin,selected}) {
  if(!settings||typeof settings!=='object')return null;
  const explicit=Array.isArray(settings.models)&&settings.models.length>0;
  const entry=explicit?settings.models.find(value=>value.id===route.model):settings.modelOverrides?.[route.model];
  if(explicit&&!entry)return null;
  if(!explicit&&!builtin)return null;
  if(explicit&&settings.modelOverrides&&Object.keys(settings.modelOverrides).length)return null;
  if(entry?.id&&entry.id!==route.model)return null;
  const declared=entry?.reasoningEfforts;
  const levels=['off','minimal','low','medium','high','xhigh','max'];
  let efforts;
  if(declared===false)return {reasoningStatus:'unsupported'};
  if(declared!==undefined){
    if(!declared||typeof declared!=='object'||Array.isArray(declared)||!Object.keys(declared).length)return null;
    if(Object.entries(declared).some(([level,wire])=>!levels.includes(level)||(wire===null?level!=='off':typeof wire!=='string'||!wire)))return null;
    efforts=levels.filter(level=>Object.hasOwn(declared,level));
    if(!efforts.some(level=>level!=='off'))return null;
  }else{
    if(!builtin||builtin.provider!==route.provider||builtin.id!==route.model||typeof builtin.reasoning!=='boolean')return null;
    if(!builtin.reasoning)return {reasoningStatus:'unsupported'};
    efforts=levels.filter(level=>{const mapped=builtin.thinkingLevelMap?.[level];return mapped!==null&&(!['xhigh','max'].includes(level)||mapped!==undefined)});
  }
  const reasoning=sanitizeReasoning({efforts:efforts.map(id=>({id})),...(selected?.provider===route.provider&&selected.model===route.model?{defaultEffort:selected.reasoningEffort}:{})});
  return reasoning?{reasoningStatus:'supported',reasoning}:null;
}

export async function supplementDshReasoning({candidate,cwd,spawn,patches,catalog,model}) {
  const id=model||catalog.defaultModel,route=decodeDshModelId(id);if(!route)return null;
  const settings=patches.find(value=>value.id==='llm-pi-ai')?.config?.providers?.[route.provider];if(!settings)return null;
  const selected=patches.find(value=>value.id==='agent-default-model')?.config;
  const builtin=await readDshBuiltinModel({candidate,cwd,spawn,...route});
  const capability=dshReasoningFromCatalog({route,settings,builtin,selected});if(!capability)return null;
  const models=[...catalog.models];const index=models.findIndex(value=>value.id===id);
  const entry={...(index<0?{id,name:route.model,provider:route.provider}:models[index]),...capability};
  if(index<0)models.push(entry);else models[index]=entry;
  return {models,defaultModel:catalog.defaultModel,canSelect:true,source:catalog.source};
}
