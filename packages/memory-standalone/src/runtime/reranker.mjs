import {operationSignal} from './operation-signal.mjs';
import {withResourceAdmission} from './resource-control.mjs';
import { ModelJournal } from './journal.mjs';
import { loadProfile, authorityFor, authorityIdentity } from '../profile.mjs';
import { modelPost } from '../model.mjs';
import { issue } from '../../../memory-filestore/src/storage/fsio.mjs';
import { fitText } from '../../../memory-filestore/src/recall/budget.mjs';
import { focusPassage } from '../cognition/structured-r4.mjs';
export function parseRerankerResponse(response,size){
 const rows=response?.results??response?.output?.results;
 if(!Array.isArray(rows)||rows.length!==size||new Set(rows.map(r=>r.index)).size!==size||rows.some(r=>!Number.isInteger(r.index)||r.index<0||r.index>=size||!Number.isFinite(r.relevance_score)))throw issue('MODEL_OUTPUT_INVALID','reranker','invalid or incomplete candidate permutation');
 return [...rows].sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index).map(r=>r.index);
}
export function configuredReranker(profile,store,auth,scopes,onUsage){
 const c=profile.reranker;const scopeIds=[...new Set(scopes)];
 if(c?.enabled!==true||scopeIds.some(scopeId=>!profile.grants.some(g=>g.scopeId===scopeId&&g.reranker===true)))return;
 const url=new URL(c.endpoint);
 if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))))throw issue('ADMISSION_REJECTED','reranker.config','exact HTTPS or loopback URL required');
 const maxDocuments=c.maxDocuments??16,maxDocumentBytes=c.maxDocumentBytes??1200,timeoutMs=c.timeoutMs??2500,format=c.format??'cohere';
 if(typeof c.model!=='string'||!c.model.trim()||!['cohere','dashscope'].includes(format)||!Number.isSafeInteger(maxDocuments)||maxDocuments<2||maxDocuments>64||!Number.isSafeInteger(maxDocumentBytes)||maxDocumentBytes<120||maxDocumentBytes>4000||!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>15000)throw issue('ADMISSION_REJECTED','reranker.config','invalid reranker config');
 const journal=new ModelJournal(profile.dataRootAbs);
 const policy=()=>JSON.stringify(scopeIds.map(s=>{const p=store.policyFor(profile.subjectId,s);return [s,p?.policyVersion,p?.authorizationEpoch,p?.deletionEpoch,p?.revoked];}));
 return async (query,entries,{signal}={})=>{
  signal=operationSignal(signal);
  const chosen=entries.slice(0,maxDocuments);if(chosen.length<2)return {entries,status:'skipped',calls:0};
  const originalPolicy=policy();let current;
  const authorize=async()=>{
   current=await loadProfile(profile.file);
   if(authorityIdentity(current)!==authorityIdentity(profile)||current.grantRef!==profile.grantRef||policy()!==originalPolicy||JSON.stringify(current.reranker)!==JSON.stringify(c)||scopeIds.some(s=>!current.grants.some(g=>g.scopeId===s&&g.reranker===true)))throw issue('AUTHORITY_REJECTED','reranker','authorization changed');
   for(const scopeId of scopeIds){const e=authorityFor(current,auth.trust).context(store,{scopeId});store.validateScope(e.authorizedScope,e,'reranker');}
  };
  await authorize();signal?.throwIfAborted?.();
  // Never send record IDs, metadata, or source material outside the authorized candidate set.
  const documents=chosen.map(e=>focusPassage(String(e.text??''),query,maxDocumentBytes));const q=fitText(String(query),2000).text;
  const request=format==='dashscope'?{model:c.model,input:{query:q,documents},parameters:{top_n:documents.length,return_documents:false}}:{model:c.model,query:q,documents,top_n:documents.length,return_documents:false};
  const start=performance.now();let response;
  try {
   response=await withResourceAdmission(store,async()=>{await authorize();return journal.invoke({identity:[profile.subjectId,profile.instanceId,scopeIds,originalPolicy,profile.grantRef,profile.principal.id],request,model:c.model,config:c,limits:current.modelBudget??{},contractId:'che.memory.rerank/v1',reservationInput:Buffer.byteLength(JSON.stringify(request)),reservationOutput:0,authorize,signal,validate:r=>parseRerankerResponse(r,chosen.length),generate:()=>modelPost(url,request,{keyEnv:c.apiKeyEnv,timeoutMs,maxAttempts:1,signal})});},{signal});
   const permutation=parseRerankerResponse(response,chosen.length);const scores=(response.results??response.output.results).map(r=>({index:r.index,relevance_score:r.relevance_score}));return {entries:[...permutation.map(i=>chosen[i]),...entries.slice(chosen.length)],scores,status:'completed',calls:1};
  }catch(error){signal?.throwIfAborted?.();if(error.code==='AUTHORITY_REJECTED')throw error;return {entries,status:'fallback',error:error.code??error.name,calls:1};}
  finally{try{onUsage?.({phase:'rerank',contractId:'che.memory.rerank/v1',requested_model:c.model,model:response?.model??c.model,prompt_tokens:response?.usage?.prompt_tokens??response?.usage?.total_tokens??null,completion_tokens:response?.usage?.completion_tokens??null,elapsed_ms:Math.round(performance.now()-start),ok:!!response});}catch{/* observers do not affect dispatch */}}
 };
}
