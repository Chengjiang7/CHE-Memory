import {resolveRanking} from '../packages/memory-standalone/src/runtime/config-r4.mjs';
export const extraOptions={
 'ranking-json':{type:'string'}, 'temporal-index':{type:'boolean'}, 'state-candidates':{type:'boolean'}, 'focused-passages':{type:'boolean'}, 'hooks':{type:'boolean'}, 'hook-only':{type:'boolean'}, 'hook-budget-bytes':{type:'string'}, 'parallel-queries':{type:'string'}, 'graph-depth':{type:'string'}, 'long-text-index':{type:'boolean'}, 'semantic-precompute':{type:'boolean'}, 'rule-fallback':{type:'boolean'}, 'delivery-dedup':{type:'boolean'}, 'summary-cache':{type:'string'}, 'rerank-endpoint':{type:'string'}, 'rerank-model':{type:'string'}, 'rerank-format':{type:'string'}, 'rerank-api-key-env':{type:'string'}, 'max-bytes':{type:'string'}, 'dreaming-mode':{type:'string'},
};
export function extraConfig(args){
 const ranking=args['ranking-json']===undefined?{}:JSON.parse(args['ranking-json']);
 resolveRanking({},ranking);
 for(const [flag,field] of Object.entries({'temporal-index':'temporalIndex','state-candidates':'stateCandidates','focused-passages':'focusedPassages','hooks':'hooks','long-text-index':'longTextIndex'}))if(args[flag]!==undefined)ranking[field]=args[flag];
 for(const [flag,field] of Object.entries({'parallel-queries':'parallelQueries','graph-depth':'graphDepth','hook-budget-bytes':'hookBudgetBytes'}))if(args[flag]!==undefined)ranking[field]=Number(args[flag]);
 if(args['hook-only'])ranking.deliveryMode='hooks';
 resolveRanking({},ranking);
 const summaryCache=args['summary-cache']??'disk';if(!['disk','lazy'].includes(summaryCache))throw new Error('invalid summary-cache');
 const maxBytes=Number(args['max-bytes']??64000);if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>512000)throw new Error('invalid max-bytes');
 const rerankFields=['rerank-endpoint','rerank-model','rerank-format','rerank-api-key-env'];
 let reranker=null;if(rerankFields.some(k=>args[k]!==undefined)){
  if(!args['rerank-endpoint']||!args['rerank-model'])throw new Error('rerank-endpoint and rerank-model required');
  const format=args['rerank-format']??'cohere';if(!['cohere','dashscope'].includes(format))throw new Error('invalid rerank-format');
  const url=new URL(args['rerank-endpoint']);if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))))throw new Error('rerank endpoint must be exact HTTPS or loopback');
  reranker={enabled:true,endpoint:url.href,model:args['rerank-model'],format,...(args['rerank-api-key-env']?{apiKeyEnv:args['rerank-api-key-env']}:{})};
 }
 const dreamingMode=args['dreaming-mode']??'daily';if(!['daily','deep'].includes(dreamingMode))throw new Error('invalid dreaming-mode');
 return {ranking,reranker,semanticPrecompute:!!args['semantic-precompute'],ruleFallback:!!args['rule-fallback'],deliveryDedup:!!args['delivery-dedup'],summaryCache,maxBytes,dreamingMode};
}
export function configureProfile(profile,config){
 profile.retrievalRanking=config.ranking??{};profile.summaryCache=config.summaryCache??'disk';profile.ruleFallback=config.ruleFallback===true;
 if(config.semanticPrecompute){profile.semanticPrecompute=true;profile.reconstructionPath='precomputed';profile.reconstructionModel={enabled:true,endpoint:config.endpoint,model:config.retrieverModel,apiKeyEnv:'CHE_BENCH_ACTIVE_KEY',timeoutMs:30000};profile.grants[0].reconstructionModel=true;}
 if(config.reranker){profile.reranker=config.reranker;profile.grants[0].reranker=true;}
 return profile;
}
