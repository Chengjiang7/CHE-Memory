import { issue } from '../../../memory-filestore/src/storage/fsio.mjs';
import { resolveFeatures } from './feature-registry.mjs';

const aliases = { 'dreaming.audit/v1':'che.memory.dreaming.audit/v1', 'audit/v1':'che.memory.audit/v1' };
function taskMap(value){
 if(value===undefined)return {};
 if(!value||typeof value!=='object'||Array.isArray(value))throw issue('ADMISSION_REJECTED','runtime.config','taskModels must be an object');
 const out=Object.create(null);
 for(const [key,model] of Object.entries(value)){
  const canonical=Object.hasOwn(aliases,key)?aliases[key]:key;
  if(!/^che\.memory\.[a-z][a-z0-9.]*\/v[0-9]+$/.test(canonical)||typeof model!=='string'||!model.trim())throw issue('ADMISSION_REJECTED','runtime.config','invalid taskModels entry: '+key);
  if(Object.hasOwn(out,canonical)&&out[canonical]!==model)throw issue('ADMISSION_REJECTED','runtime.config','conflicting taskModels alias: '+key);
  out[canonical]=model;
 }
 return out;
}
export function effectiveTaskModels(profile,key){return {...taskMap(profile.taskModels),...taskMap(profile[key]?.taskModels)};}
export function selectTaskModel(profile,key,contractId,modelTier){
 const config=profile[key]??{}, tasks=effectiveTaskModels(profile,key);
 return (Object.hasOwn(tasks,contractId)?tasks[contractId]:undefined)??({'che.memory.extract/v4':tasks['che.memory.extract/v3'],'che.memory.audit/v2':tasks['che.memory.audit/v1']}[contractId])??config.models?.[modelTier]??(modelTier==='audit'?config.models?.fast:undefined)??config.model;
}
export function resolveRanking(profile,override){
 // Whole-map precedence is explicit: request > canonical profile > legacy profile.
 const ranking=override??profile.retrievalRanking??profile.ranking??{};
 if(!ranking||typeof ranking!=='object'||Array.isArray(ranking))throw issue('ADMISSION_REJECTED','runtime.config','ranking must be an object');
 if(ranking.mode!==undefined&&!['legacy','weighted'].includes(ranking.mode))throw issue('ADMISSION_REJECTED','runtime.config','invalid ranking mode');
 if(ranking.graphDepth!==undefined&&(!Number.isSafeInteger(ranking.graphDepth)||ranking.graphDepth<0||ranking.graphDepth>4))throw issue('ADMISSION_REJECTED','runtime.config','invalid graphDepth');
 if(ranking.weights!==undefined&&(!ranking.weights||typeof ranking.weights!=='object'||Array.isArray(ranking.weights)||Object.values(ranking.weights).some(v=>!Number.isFinite(v)||v<0||v>10)))throw issue('ADMISSION_REJECTED','runtime.config','invalid ranking weights');
 if(ranking.parallelQueries!==undefined&&(!Number.isSafeInteger(ranking.parallelQueries)||ranking.parallelQueries<1||ranking.parallelQueries>4))throw issue('ADMISSION_REJECTED','runtime.config','invalid parallelQueries');
 for(const k of ['temporalIndex','stateCandidates','focusedPassages','hooks','longTextIndex','expandAdjacent','sceneActivation'])if(ranking[k]!==undefined&&typeof ranking[k]!=='boolean')throw issue('ADMISSION_REJECTED','runtime.config','invalid ranking flag '+k);
 if(ranking.deliveryMode!==undefined&&!['snippets','hooks'].includes(ranking.deliveryMode))throw issue('ADMISSION_REJECTED','runtime.config','invalid deliveryMode');
 if(ranking.hookBudgetBytes!==undefined&&(!Number.isSafeInteger(ranking.hookBudgetBytes)||ranking.hookBudgetBytes<2||ranking.hookBudgetBytes>12000))throw issue('ADMISSION_REJECTED','runtime.config','invalid hookBudgetBytes');
 return {...(profile.tieredDream?.enabled===true&&override===undefined?{sceneActivation:true}:{}),...(override===undefined?registryRanking(profile):{}),...ranking};
}
// F1-B4: product ranking knobs that duplicate registry keys take their default from the registry when the profile
// opted in with `features`; explicit retrievalRanking/ranking fields (and a request override) still win.
//   retrieval.statePass -> stateCandidates · retrieval.dueLexical -> temporalIndex
const registryCache=new Map();
function registryRanking(profile){
 if(profile.features===undefined)return {};
 const key=JSON.stringify([profile.features,profile.semanticLedger?.enabled]);
 if(!registryCache.has(key)){
  let f;
  try{f=resolveFeatures({profile});}catch(error){throw issue('ADMISSION_REJECTED','runtime.config',error.message);}
  if(registryCache.size>32)registryCache.clear();
  registryCache.set(key,Object.freeze({stateCandidates:f['retrieval.statePass'],temporalIndex:f['retrieval.dueLexical']}));
 }
 return registryCache.get(key);
}
