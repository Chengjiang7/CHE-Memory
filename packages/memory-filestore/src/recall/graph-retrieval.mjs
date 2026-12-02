import {refKey} from '../storage/ledger.mjs';

// R6 independent implementation, inspired by Hindsight's bounded spreading activation.
// https://github.com/vectorize-io/hindsight
// No upstream code copied. Scores are retrieval relevance, NOT truth or evidence strength.
const relationWeight = Object.freeze({supports:0.95, derived_from:0.95, decided:0.9, causes:0.9, precedes:0.8, contradicts:0.85, related_to:0.7});
export function visibleEndpoints(relation, byKey){
 const refs=Object.values(relation.roles??{}).flatMap(v=>Array.isArray(v)?v:[v]).filter(v=>v&&typeof v==='object'&&typeof v.id==='string'&&Number.isSafeInteger(v.version));
 // Never traverse an edge with any endpoint outside the authorized, time-sliced universe.
 if(refs.length<2||refs.some(r=>!byKey.has(refKey(r))))return [];
 return [...new Set(refs.map(refKey))];
}
export function graphRetrieve({seeds,byKey,read,maxVisits=0,maxDepth=3,decay=0.75,within=()=>true}){
 const frontier=[],best=new Map(),seedSet=new Set(),seenEdges=new Map();let visits=0,pruned=false;
 const maxSeeds=Math.min(8,seeds.length);
 for(let i=0;i<maxSeeds;i++){
  const key=seeds[i];if(!byKey.has(key)||seedSet.has(key))continue;
  seedSet.add(key);frontier.push({key,score:1/(1+i/4),depth:0,nodes:[key],relations:[]});
 }
 const order=(a,b)=>b.score-a.score||a.depth-b.depth||a.key.localeCompare(b.key);
 // A bounded best-first traversal over existing ledger adjacency, no separate graph authority.
 while(frontier.length){
  if(!within()){pruned=true;break;}
  frontier.sort(order);const node=frontier.shift();
  if(node.depth>=maxDepth)continue;
  if(node.depth&&best.get(node.key)!==node)continue;
  const entry=byKey.get(node.key);if(!entry)continue;
  if(visits>=maxVisits){pruned=true;break;}
  const relations=read.relationsOf(entry.ref.id);
  for(const rel of relations){
   if(!within()||visits>=maxVisits){pruned=true;break;}
   visits++;
   const rk=refKey(rel.ref);let endpoints=seenEdges.get(rk);
   if(!endpoints){endpoints=visibleEndpoints(rel,byKey);seenEdges.set(rk,endpoints);}
   if(!endpoints.includes(node.key))continue; // do not substitute a newer revision of an endpoint
   const weight=(relationWeight[rel.predicate]??0.65)*(rel.status==='disputed'?0.5:1);
   for(const key of endpoints){
    if(node.nodes.includes(key)||seedSet.has(key))continue;
    const next={key,score:node.score*decay*weight,depth:node.depth+1,nodes:[...node.nodes,key],relations:[...node.relations,rel]};
    if((best.get(key)?.score??0)>=next.score)continue;
    best.set(key,next);frontier.push(next);
   }
  }
 }
 const ranked=[...best.values()].sort(order);
 return {keys:ranked.map(x=>x.key),paths:new Map(ranked.map(x=>[x.key,x])),visits,pruned};
}
