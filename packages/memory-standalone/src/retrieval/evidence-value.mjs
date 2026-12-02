import {analyzeQuery} from '../../../memory-filestore/src/index/tokenizer.mjs';
const essential=new Set(['due_anchor','state_candidate','boundary','collection','object_evidence','prospective','semantic_need','working','dream_evidence']);
// Local marginal-value approximation. Unique query terms and unique evidence
// roles matter more than repeated descriptions. All semantics remain hypotheses.
export function evidenceValue(node,others,turns,query){
 const text=i=>`${turns[i]?.user??''}\n${turns[i]?.assistant??''}`;
 const q=new Set(analyzeQuery(query).strong),t=new Set(analyzeQuery(text(node.idx)).strong);
 const covered=new Set(others.flatMap(x=>[...analyzeQuery(text(x.idx)).strong]));
 const match=[...t].filter(k=>q.has(k));const novelty=match.filter(k=>!covered.has(k)).length;
 const roles=[...node.roles];const uniqueRoles=roles.filter(r=>essential.has(r)&&!others.some(x=>x.roles.has(r))).length;
 return match.length+novelty*2+uniqueRoles*6+roles.filter(r=>essential.has(r)).length*2;
}
// Optimize the admitted set's explicit surrogate objective, not the sum of
// independent rankings. This is a bounded best one-exchange search; it cannot
// establish global semantic optimality or replace a model's evidence decision.
export function evidenceSetValue(nodes,turns,query){
 return evidenceObjective(turns,query)(nodes);
}
// Reuse lexical signatures within a request/search. Avoid repeatedly tokenizing
// the same 24 original histories for each beam expansion.
function evidenceObjective(turns,query){
 const q=analyzeQuery(query).strong,cache=new Map();
 return nodes=>{const covered=new Set(),roles=new Set(),texts=new Map();let score=0;
 for(const n of nodes){let sig=cache.get(n.idx);if(!sig){const text=`${turns[n.idx]?.user??''}\n${turns[n.idx]?.assistant??''}`;sig={text:text.trim(),matches:[...analyzeQuery(text).strong].filter(t=>q.has(t))};cache.set(n.idx,sig);}
  for(const t of sig.matches)covered.add(t);score+=sig.matches.length;
  for(const r of n.roles)if(essential.has(r)){roles.add(r);score+=2;}
  if(sig.text){const count=texts.get(sig.text)??0;if(count)score-=1;texts.set(sig.text,count+1);}
 }return score+2*covered.size+6*roles.size;};
}

export function chooseEviction(graph,idx,role,protectedIds,anchors,query){
 const nodes=[...graph.nodes.values()];const incoming={idx,roles:new Set([role])};
 const available=nodes.filter(n=>!protectedIds.has(n.idx)&&!anchors.includes(n.idx)&&![...graph.edges.values()].some(e=>e.anchor===n.idx||e.idx===n.idx));
 const objective=evidenceObjective(graph.turns,query),base=objective(nodes);let best=null;
 for(const n of available){const remaining=nodes.filter(x=>x.idx!==n.idx);
  if([...n.roles].some(r=>essential.has(r)&&r!==role&&!remaining.some(x=>x.roles.has(r))))continue;
  const gain=objective([...remaining,incoming])-base;
  if(gain>0&&(best===null||gain>best.gain||gain===best.gain&&n.idx>best.node.idx))best={node:n,gain};
 }
 return best?.node??null;
}

// Revisit optional evidence as a set after the structural lanes have been built.
// The search cannot evict protected sources, relation endpoints, dates, state,
// boundaries, collection members or prospective intentions. Only already seen
// neutral proposals participate. This optimizes a measurable surrogate, not truth.
export function optimizeIndependentEvidence(graph,proposals,protectedIds,query,{beamWidth=24,maxAlternatives=24}={}){
 const neutral=n=>[...n.roles].every(r=>r==='retrieved'||r==='recent_anchor')&&!n.dates?.length;
 const linked=new Set([...graph.edges.values()].flatMap(e=>[e.anchor,e.idx]));
 const all=[...graph.nodes.values()],locked=all.filter(n=>protectedIds.has(n.idx)||linked.has(n.idx)||!neutral(n));
 const lockedIds=new Set(locked.map(n=>n.idx)),free=all.filter(n=>!lockedIds.has(n.idx));
 const objective=evidenceObjective(graph.turns,query),baseline=objective(all);if(!free.length)return {removed:[],added:[],before:baseline,after:baseline};
 const outside=[...proposals.values()].filter(n=>!graph.nodes.has(n.idx)&&graph.eligible.has(n.idx)&&neutral(n)).slice(0,maxAlternatives);
 if(!outside.length)return {removed:[],added:[],before:baseline,after:baseline};
 const pool=[...free,...outside];
 // Beam contains partial combinations, ordered by objective then stable IDs.
 // The existing set is always a valid incumbent; never accept a loss or tie.
 let beam=[{indices:[],last:-1,score:objective(locked)}];
 for(let count=0;count<free.length;count++){
  const next=[];for(const b of beam)for(let j=b.last+1;j<=pool.length-(free.length-count);j++){
   const indices=[...b.indices,j];next.push({indices,last:j,score:objective([...locked,...indices.map(k=>pool[k])])});
  }
  next.sort((a,b)=>b.score-a.score||a.indices.join(',').localeCompare(b.indices.join(',')));beam=next.slice(0,beamWidth);
 }
 const best=beam[0];if(!best||best.score<=baseline)return {removed:[],added:[],before:baseline,after:baseline};
 const picked=best.indices.map(i=>pool[i]),ids=new Set(picked.map(n=>n.idx));
 return {removed:free.filter(n=>!ids.has(n.idx)).map(n=>n.idx),added:picked.filter(n=>!graph.nodes.has(n.idx)),before:baseline,after:best.score};
}
