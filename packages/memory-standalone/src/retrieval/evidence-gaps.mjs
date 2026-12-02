// Bounded, deterministic gap recovery. Need labels route source discovery, never assert facts.
import {sharedStrong,timestamp} from './query-context.mjs';
export function planEvidenceGaps(demand,graph,claims,query,semanticNeeds=[]){
 const rows=[...graph.nodes.values()], roles=new Set(rows.flatMap(n=>[...n.roles]));
 const specs=[['state','revision','state_candidate'],['condition','boundary','boundary'],['followup','pending','prospective']];
 const out=[];for(const [need,type,role] of specs){if(!demand[need]||roles.has(role))continue;
  const candidate=rows.some(n=>(claims.get(n.idx)??[]).some(c=>c.role==='user'&&c.types.includes(type)));if(candidate)continue;
  out.push({need,type,role,query,authority:'retrieval_hint'});
 }
 // Each model-proposed need has its own evidence check. A role on an unrelated
 // candidate cannot satisfy a different need. These are discovery heuristics,
 // not a semantic sufficiency proof or task-type-specific benchmark rules.
 const spec={fact:[null,'retrieved'],state:['revision','state_candidate'],condition:['boundary','boundary'],collection:[null,'collection'],action:[null,'related'],followup:['pending','prospective']};
 for(const need of semanticNeeds.slice(0,3)){const [type,role]=spec[need.kind]??[];if(!role||typeof need.query!=='string'||!need.query.trim())continue;
  const hits=rows.filter(n=>(claims.get(n.idx)??[]).some(c=>c.role==='user'&&(!type||c.types.includes(type))&&sharedStrong(need.query,c.text)>=2));
  if(hits.length>=(need.kind==='collection'?2:1))continue;
  if(!out.some(g=>g.need===need.kind&&g.query===need.query))out.push({need:need.kind,type,role,query:need.query,authority:'semantic_need_hint'});
 }return out;
}
export function gapCandidates(gap,claimIndex,graph,eligible,limit=2,turns=null,now=null){
 const at=now!=null?timestamp(now):NaN;
 return claimIndex.search(gap.query,32).filter(r=>{
  if(!eligible.has(r.idx)||graph.nodes.has(r.idx)||r.matchedStrong<2)return false;
  if(gap.type==='pending'&&turns){const age=(at-timestamp(turns[r.idx]?.time))/86400000;if(!Number.isFinite(age)||age<0||age>90)return false;}
  return (claimIndex.claims.get(r.idx)??[]).some(c=>c.role==='user'&&(!gap.type||c.types.includes(gap.type))&&(gap.type!=='pending'||!c.types.includes('revision'))&&sharedStrong(gap.query,c.text)>=1);
 }).slice(0,limit).map(r=>r.idx);
}

// Re-evaluate newly admitted anchors instead of blindly issuing the same query.
// Search remains bounded by rounds and total distinct additions; no label creates a fact.
export function recoverEvidenceGaps(demand,graph,claimIndex,eligible,query,admit,{rounds=3,maxAdds=6,turns=null,now=null,semanticNeeds=[],afterRound=()=>{}}={}){
 const diagnostics=[],recovered=[],visited=new Set();
 for(let round=0;round<rounds&&recovered.length<maxAdds;round++){
  const gaps=planEvidenceGaps(demand,graph,claimIndex.claims,query,semanticNeeds);let added=0;const admitted=[];
  for(const gap of gaps){
   const anchors=[...graph.nodes.values()].filter(n=>n.roles.has('retrieved')||n.roles.has('object_evidence')).slice(0,3);
   const qs=[gap.query,...anchors.map(n=>gap.query+'\n'+(claimIndex.claims.get(n.idx)??[]).filter(c=>c.role==='user').map(c=>c.text).join(' ').slice(0,240))];
   for(const q of qs){if(recovered.length>=maxAdds)break;const key=JSON.stringify([gap.need,q]);if(visited.has(key))continue;visited.add(key);diagnostics.push({...gap,query:q,round});
    for(const i of gapCandidates({...gap,query:q},claimIndex,graph,eligible,Math.min(2,maxAdds-recovered.length),turns,now)){if(admit(i,gap.role)){recovered.push({need:gap.need,query:gap.query,idx:i,round});admitted.push(i);added++;}if(recovered.length>=maxAdds)break;}
    if(recovered.some(r=>r.need===gap.need&&r.query===gap.query&&graph.nodes.has(r.idx)))break;
   }
  }
  if(!added)break;afterRound(admitted.filter(i=>graph.nodes.has(i))); 
 }
 return {diagnostics,recovered:recovered.filter(r=>graph.nodes.has(r.idx))};
}
