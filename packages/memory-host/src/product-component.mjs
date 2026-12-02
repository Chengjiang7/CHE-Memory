// [V6 ARCH-NOTE] Formal V6 single-owner Host adapter. The protected profile is
// the product's authority. Never substitute its owner for arbitrary CHE callers.
import path from 'node:path';
import {loadProfile} from '../../memory-standalone/src/profile.mjs';
import {openSession} from '../../memory-standalone/src/session.mjs';
import {issue} from '../../memory-filestore/src/storage/fsio.mjs';

const READ=new Set(['recall','open','retrieve','queryKnowledge']);
const WRITE=new Set(['ingest','apply','capture','dreaming']);
const allowed=new Set([...READ,...WRITE]);
const fail=message=>issue('AUTHORITY_REJECTED','memory.host.product',message);
export async function createProductComponent(context){
 const c=context.configuration;
 if(typeof c.productProfilePath!=='string'||!path.isAbsolute(c.productProfilePath))throw fail('absolute protected productProfilePath required');
 const callers=Object.entries(c.authorizedCallers??{});
 if(callers.length!==1)throw fail('formal Host currently requires exactly one configured product principal; use the explicit raw FileStore adapter for multi-caller storage');
 const [caller,grant]=callers[0];
 if(!Array.isArray(grant.operations)||!grant.operations.length||grant.operations.some(op=>!allowed.has(op))||!Array.isArray(grant.scopeIds)||grant.scopeIds.length!==1)throw fail('explicit Host operation allowlist and one scope required');
 const ops=new Set(grant.operations);let opened,profile,starting,stopping;
 async function checkProfile(){
  const p=await loadProfile(c.productProfilePath);
  if(p.instanceId!==context.instanceId||p.subjectId!==c.subjectId||p.defaultScopeId!==c.memoryScopeId||p.principal.id!==caller||p.grantRef!==grant.grantRef||p.grants.length!==1||p.grants[0].scopeId!==grant.scopeIds[0]||grant.scopeIds[0]!==c.memoryScopeId||p.features?.preset!=='V6'||(c.dataRoot&&path.resolve(c.dataRoot)!==p.dataRootAbs)||(c.anchorPath&&path.resolve(c.anchorPath)!==p.anchorPathAbs))throw fail('Host grant, instance, scope or V6 profile does not match');
  if([...ops].some(op=>WRITE.has(op))&&(p.principal.admin!==true||p.principal.readOnly===true||grant.admin!==true))throw fail('Host writes require explicit owner grant');
  if(grant.admin!==true&&p.principal.admin===true&&p.principal.readOnly!==true)throw fail('owner profile requires explicit Host owner grant');
  return p;
 }
 async function run(operation,request){
  try{
   if(!opened||stopping)throw fail('product runtime is not running');
   if(request?.caller?.instanceId!==caller||!ops.has(operation))throw fail('caller or operation is not granted');
   if(c.policyVersion!==undefined&&(opened.store.policyFor(profile.subjectId,profile.defaultScopeId)?.policyVersion??1)!==c.policyVersion)throw fail('Host policy version differs from authority');
   // Only the configured principal is delegated. No function-valued or internal
   // visibility/checkpoint inputs can enter through the external Host port.
   const input=request.parameters?.request;
   if(!input||typeof input!=='object'||Array.isArray(input))throw fail('memory request parameter required');
   for(const k of ['chat','reconstructionChat','checkpointer','sourceCatalog','visibility','signal','activityConditions','activitySubjects','sourceBindings','autoActivity','flushPending'])if(Object.hasOwn(input,k))throw fail('internal runtime input forbidden: '+k);
   if(input.scopeId!==undefined&&input.scopeId!==profile.defaultScopeId||input.scope?.memoryScopeId!==undefined&&input.scope.memoryScopeId!==profile.defaultScopeId||input.baseScope!==undefined&&input.baseScope!==profile.defaultScopeId||input.additionalScopeIds?.some(s=>s!==profile.defaultScopeId))throw fail('cross-scope Host operation');
   const {session}=opened,scopeId=profile.defaultScopeId;
   const value=operation==='capture'?await session.capture({...input,scopeId}):operation==='dreaming'?await session.dreaming(scopeId,input):operation==='retrieve'||operation==='queryKnowledge'?await session[operation]({...input,scopeId}):await session[operation](input,{scopeId});
   return {invocationId:request.id,status:'succeeded',value};
  }catch(error){return {invocationId:request?.id,status:'failed',error:{code:error.code??'FILESTORE_IO_ERROR',phase:error.phase??`memory.${operation}`,message:error.message,componentId:context.instanceId,operationId:request?.id}};}
 }
 return {
  start(){if(stopping)throw fail('Host component already stopped');if(!starting)starting=(async()=>{profile=await checkProfile();const a=await openSession(profile);try{
    const policy=a.store.policyFor(profile.subjectId,profile.defaultScopeId);if(c.policyVersion!==undefined&&(policy?.policyVersion??1)!==c.policyVersion)throw fail('Host policy version differs from authority');
    if((c.initialDefinitions?.length||c.initialActivations?.length)&&grant.admin!==true)throw fail('initial definitions require owner grant');const e=a.auth.context(a.store,{scopeId:profile.defaultScopeId});for(const d of c.initialDefinitions??[])await a.store.admin.registerDefinition(d,e);for(const a0 of c.initialActivations??[])await a.store.admin.activateDefinition(a0,e);
    opened=a;
   }catch(error){await a.session.close();throw error;}})();return starting;},
  stop(){return stopping??=(async()=>{await starting?.catch(()=>{});await opened?.session.close();opened=undefined;})();},
  ports(){return Object.fromEntries([...ops].map(op=>[op,{[READ.has(op)?'invoke':'execute']:req=>run(op,req)}]));}
 };
}
