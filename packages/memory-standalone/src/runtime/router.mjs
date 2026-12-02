import {operationSignal} from './operation-signal.mjs';
// [V6 ARCH-NOTE] 产品内置模型路由：按 Profile 与技术授权选择服务，发送请求前后校验配置，接入资源准入及使用量回调。SDK 外部 chat/reconstructionChat 亦通过共同的资源和用量合同。
import {withResourceAdmission} from './resource-control.mjs';
import {effectiveTaskModels,selectTaskModel} from './config-r4.mjs';
import {ModelJournal} from './journal.mjs';
import {loadProfile,authorityFor,authorityIdentity} from '../profile.mjs';
import {endpointFor,modelPost} from '../model.mjs';
import {randomUUID} from 'node:crypto';
import {issue} from '../../../memory-filestore/src/storage/fsio.mjs';
export function modelRouter(profile,store,auth,onUsage){
 const journal=new ModelJournal(profile.dataRootAbs);
 return (key,scopeIds)=>{
  const config=profile[key];const scopes=[...new Set(scopeIds)];
  if(config?.enabled!==true)return undefined;
  if(scopes.some(s=>!profile.grants.some(g=>g.scopeId===s&&g[key]===true)))return undefined;
  return async ({messages,max_tokens,modelTier,temperature=0,response_format={type:'json_object'},signal,contractId,checkpointKey,validateResponse})=>{
   signal=operationSignal(signal);signal?.throwIfAborted?.();
   let current;
   const policyStamp=()=>JSON.stringify(scopes.map(s=>{const p=store.policyFor(profile.subjectId,s);return [s,p?.policyVersion,p?.authorizationEpoch,p?.deletionEpoch,p?.revoked];}));
   const originalStamp=policyStamp();
   const authorize=async()=>{current=await loadProfile(profile.file);
   if(policyStamp()!==originalStamp)throw issue('AUTHORITY_REJECTED','runtime.router','scope changed during model call');
   if(authorityIdentity(current)!==authorityIdentity(profile)||(['memoryAgent','dreamingModel'].includes(key)&&(current.principal.admin!==true||current.principal.readOnly===true))||JSON.stringify(current[key])!==JSON.stringify(config)||JSON.stringify(effectiveTaskModels(current,key))!==JSON.stringify(effectiveTaskModels(profile,key))||scopes.some(s=>!current.grants.some(g=>g.scopeId===s&&g[key]===true)))throw issue('AUTHORITY_REJECTED','runtime.router','model or scope grant changed');
   for(const scopeId of scopes){const e=authorityFor(current,auth.trust).context(store,{scopeId});store.validateScope(e.authorizedScope,e,'runtime.model');}
   };await authorize();
   const model=selectTaskModel(current,key,contractId,modelTier);
   if(typeof model!=='string'||!model.trim())throw issue('ADMISSION_REJECTED','runtime.router','missing model tier');
   const request={model,messages,max_tokens,temperature,...(response_format?{response_format}:{})};
   const execute=async()=>{await authorize();return journal.invoke({identity:[profile.subjectId,profile.instanceId,scopes,originalStamp,profile.grantRef,profile.principal.id],request,model,config,limits:current.modelBudget??{},checkpointKey,contractId,signal,validate:validateResponse,authorize,generate:async()=>{
     const started=performance.now();let data;
     try{data=await modelPost(endpointFor(config.endpoint,'chat/completions'),request,{keyEnv:config.apiKeyEnv,timeoutMs:config.timeoutMs,maxAttempts:1,signal});return data;}
     finally{try{onUsage?.({phase:modelTier==='audit'?'audit':key==='memoryAgent'?'encoding':key==='dreamingModel'?'dreaming':key==='reconstructionModel'?'reconstruct':'retrieve',contractId,requested_model:model,model:data?.model??model,prompt_tokens:data?.usage?.prompt_tokens??null,completion_tokens:data?.usage?.completion_tokens??null,elapsed_ms:Math.round(performance.now()-started),ok:!!data});}catch{/* observers must not invalidate model results */}}
   }});};
   return withResourceAdmission(store,execute,{signal});
  };
 };
}

// Trusted SDK-injected callbacks enter the same admission and conservative usage
// journal as configured HTTP providers. Function identity is process-local: no
// checkpoint can silently replay a result from a different injected provider.
const callbackIds=new WeakMap();
export function externalModelProvider({profile,store,kind,scopes,callback,authorize,onUsage,signal}){
 if(typeof callback!=='function')throw issue('ADMISSION_REJECTED','runtime.router','invalid external model callback');
 if(!callbackIds.has(callback))callbackIds.set(callback,randomUUID());
 const providerId=callbackIds.get(callback),model=`external:${kind}`,journal=new ModelJournal(profile.dataRootAbs);
 return async req=>{
  const abort=operationSignal(req.signal??signal);abort?.throwIfAborted();
  const original=JSON.stringify(scopes.map(s=>[s,store.policyFor(profile.subjectId,s)]));
  const check=async()=>{abort?.throwIfAborted();await authorize();if(original!==JSON.stringify(scopes.map(s=>[s,store.policyFor(profile.subjectId,s)])))throw issue('AUTHORITY_REJECTED','runtime.router','scope changed during external callback');};
  const {messages,max_tokens,temperature,response_format,modelTier,contractId,checkpointKey,validateResponse}=req;
  const request={messages,max_tokens,temperature,response_format,modelTier};
  await check();
  return withResourceAdmission(store,async()=>{await check();const current=await loadProfile(profile.file);
    return journal.invoke({identity:[profile.subjectId,profile.instanceId,profile.grantRef,scopes,original,providerId],request,model,config:{providerId},limits:current.modelBudget??{},checkpointKey,contractId,signal:abort,validate:validateResponse,authorize:check,generate:async()=>{
      const start=performance.now();let result;
      try{result=await callback({...req,signal:abort});abort?.throwIfAborted();return result;}
      finally{try{onUsage?.({phase:kind,contractId,requested_model:model,model:result?.model??model,prompt_tokens:result?.usage?.prompt_tokens??null,completion_tokens:result?.usage?.completion_tokens??null,elapsed_ms:Math.round(performance.now()-start),ok:!!result&&!abort?.aborted});}catch{/* metrics do not change dispatch result */}}
    }});
  },{signal:abort});
 };
}
