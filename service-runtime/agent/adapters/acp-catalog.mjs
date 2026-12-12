import { StringDecoder } from 'node:string_decoder';
import { modelId, sanitizeReasoning } from '../models.mjs';

export const flattenOptions = options => (Array.isArray(options) ? options : []).flatMap(value => Array.isArray(value?.options) ? flattenOptions(value.options) : [value]);
export function projectAcpCatalog(result, requestedModel) {
  const config = (result?.configOptions || []).find(value => value.category === 'model' && value.type === 'select');
  const thought = (result?.configOptions || []).find(value => value.category === 'thought_level' && value.type === 'select');
  const reasoning = thought && sanitizeReasoning({efforts:flattenOptions(thought.options).map(value=>({id:value.value,name:value.name,description:value.description})),defaultEffort:thought.currentValue});
  const current = config?.currentValue ?? result?.models?.currentModelId;
  const entries = config ? flattenOptions(config.options).map(value=>({id:value.value,name:value.name,description:value.description})) : (result?.models?.availableModels || []).map(value=>({id:value.modelId,name:value.name,description:value.description}));
  return {models:entries.filter(value=>modelId(value.id)).map(value=>({...value,...(value.id===current?{default:true,reasoningStatus:reasoning?'supported':'unsupported',...(reasoning?{reasoning}:{})}:{reasoningStatus:'unknown'})})),defaultModel:current,canSelect:entries.length>0,source:entries.length?'client':'unavailable',...(requestedModel && current!==requestedModel?{error:'model_capability_unavailable'}:{})};
}

/** A catalog owns an empty native session, never a user's active conversation. */
export async function readAcpCatalog({candidate,cwd,spawn,args=['acp'],env,model,defaultModel,isolatedHome=false}) {
  const child=spawn(candidate.executable,[...(candidate.args||[]),...args],{cwd,env:{...process.env,...candidate.env,...env},shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const pending=new Map(),decoder=new StringDecoder('utf8');let sequence=0,buffer='',sessionId,capabilities,closed=false;
  const exited=new Promise(resolve=>{child.once('close',resolve);child.once('error',resolve)});
  const request=(method,params)=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('model_catalog_timeout'))},20000);pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')});
  const fail=()=>{closed=true;for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('model_catalog_connection_closed'))}pending.clear()};
  child.on('error',fail);child.on('close',fail);child.stdin.on('error',fail);child.stderr.on('data',()=>{});
  child.stdout.on('data',chunk=>{buffer+=decoder.write(chunk);if(buffer.length>4*1024*1024){fail();child.kill();return}for(;;){const newline=buffer.indexOf('\n');if(newline<0)break;const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);try{const message=JSON.parse(line),item=pending.get(message.id);if(!item)continue;pending.delete(message.id);clearTimeout(item.timer);message.error?item.reject(new Error('model_catalog_request_failed')):item.resolve(message.result)}catch{}}});
  try {
    const initialized=await request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'panoone-model-catalog',version:'0.6.1'}});capabilities=initialized.agentCapabilities;
    if(!isolatedHome&&!capabilities?.sessionCapabilities?.delete)throw new Error('model_catalog_cleanup_unavailable');
    let result=await request('session/new',{cwd,mcpServers:[]});sessionId=result.sessionId;
    if(!sessionId)throw new Error('model_catalog_session_missing');
    const target=model||defaultModel;
    const config=(result.configOptions||[]).find(value=>value.category==='model'&&value.type==='select');
    if(target && config?.currentValue!==target){
      if(config && flattenOptions(config.options).some(option=>option.value===target))result=await request('session/set_config_option',{sessionId,configId:config.id,value:target});
      else if(result.models?.availableModels?.some(value=>value.modelId===target)){await request('session/set_model',{sessionId,modelId:target});return {...projectAcpCatalog(result),error:'model_capability_unavailable'}}
      else return {...projectAcpCatalog(result),error:'model_capability_unavailable'};
    }
    return projectAcpCatalog(result,target);
  } finally {
    if(sessionId&&!closed)try{if(capabilities?.sessionCapabilities?.delete)await request('session/delete',{sessionId});else if(capabilities?.sessionCapabilities?.close)await request('session/close',{sessionId});}catch{}
    if(!closed){child.stdin.end();child.kill();await Promise.race([exited,new Promise(resolve=>{const timer=setTimeout(resolve,2000);timer.unref?.()})]);}
    fail();
  }
}
