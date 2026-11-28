import {effectiveTaskModels,selectTaskModel} from './config-r4.mjs';
import {ModelJournal} from './journal.mjs';
import {loadProfile,authorityFor} from '../profile.mjs';
import {endpointFor,modelPost} from '../model.mjs';
import {issue} from '../../../memory-filestore/src/storage/fsio.mjs';
export function modelRouter(profile,store,auth,onUsage){
 const journal=new ModelJournal(profile.dataRootAbs);
 return (key,scopeIds)=>{
  const config=profile[key];const scopes=[...new Set(scopeIds)];
  if(config?.enabled!==true)return undefined;
  if(scopes.some(s=>!profile.grants.some(g=>g.scopeId===s&&g[key]===true)))return undefined;
  return async ({messages,max_tokens,modelTier,temperature=0,response_format={type:'json_object'},signal,contractId,checkpointKey,validateResponse})=>{
   signal?.throwIfAborted?.();
   let current;
   const policyStamp=()=>JSON.stringify(scopes.map(s=>{const p=store.policyFor(profile.subjectId,s);return [s,p?.policyVersion,p?.authorizationEpoch,p?.deletionEpoch,p?.revoked];}));
   const originalStamp=policyStamp();
   const authorize=async()=>{current=await loadProfile(profile.file);
   if(policyStamp()!==originalStamp)throw issue('AUTHORITY_REJECTED','runtime.router','scope changed during model call');
   if(current.subjectId!==profile.subjectId||current.instanceId!==profile.instanceId||current.dataRootAbs!==profile.dataRootAbs||current.anchorPathAbs!==profile.anchorPathAbs||current.grantRef!==profile.grantRef||current.principal.id!==profile.principal.id||(['memoryAgent','dreamingModel'].includes(key)&&(current.principal.admin!==true||current.principal.readOnly===true))||JSON.stringify(current[key])!==JSON.stringify(config)||JSON.stringify(effectiveTaskModels(current,key))!==JSON.stringify(effectiveTaskModels(profile,key))||scopes.some(s=>!current.grants.some(g=>g.scopeId===s&&g[key]===true)))throw issue('AUTHORITY_REJECTED','runtime.router','model or scope grant changed');
   for(const scopeId of scopes){const e=authorityFor(current,auth.trust).context(store,{scopeId});store.validateScope(e.authorizedScope,e,'runtime.model');}
   };await authorize();
   const model=selectTaskModel(current,key,contractId,modelTier);
   if(typeof model!=='string'||!model.trim())throw issue('ADMISSION_REJECTED','runtime.router','missing model tier');
   const request={model,messages,max_tokens,temperature,response_format};
   return journal.invoke({identity:[profile.subjectId,profile.instanceId,scopes,originalStamp,profile.grantRef,profile.principal.id],request,model,config,limits:current.modelBudget??{},checkpointKey,contractId,validate:validateResponse,authorize,generate:async()=>{
     const started=performance.now();let data;
     try{data=await modelPost(endpointFor(config.endpoint,'chat/completions'),request,{keyEnv:config.apiKeyEnv,timeoutMs:config.timeoutMs,maxAttempts:1,signal});return data;}
     finally{onUsage?.({phase:modelTier==='audit'?'audit':key==='memoryAgent'?'encoding':key==='dreamingModel'?'dreaming':key==='reconstructionModel'?'reconstruct':'retrieve',contractId,requested_model:model,model:data?.model??model,prompt_tokens:data?.usage?.prompt_tokens??null,completion_tokens:data?.usage?.completion_tokens??null,elapsed_ms:Math.round(performance.now()-started),ok:!!data});}
   }});
  };
 };
}
