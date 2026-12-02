import {termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
// Claims are immutable source spans. Membership is derived from visible revisions;
// a claim leaving the current head is historical, never deleted or declared false.
export function claimCatalog(objects,{query='',claimId,objectId,speaker,verify=()=>true}={}){
 const rows=new Map(),terms=[...termFrequencies(query).tf.keys()];
 for(const o of objects){if(objectId&&o.id!==objectId)continue;
  for(const v of o.versions)for(const c of v.claims??[]){
   if(!c?.id||!c.sourceRef||!Array.isArray(c.span)||!verify(c)||claimId&&c.id!==claimId||speaker&&c.speaker!==speaker)continue;
   const k=c.id,membership={objectId:o.id,revision:v.revision,sequence:v.sequence,state:o.identityUncertain||o.claimReviews?.some(r=>r.claimId===c.id&&r.revision===v.revision&&r.review==='contest')?'contested':o.heads.includes(v.revision)?'head':'historical'};
   let row=rows.get(k);if(!row){row={...c,memberships:[],authority:'verbatim_source_claim',truth:'not_certified'};rows.set(k,row);}
   // Stable ID cannot be used to alias different evidence. Ignore conflicting storage rows.
   if(JSON.stringify([row.sourceRef,row.span,row.quote])!==JSON.stringify([c.sourceRef,c.span,c.quote]))continue;
   row.memberships.push(membership);
  }
 }
 return [...rows.values()].map(c=>({...c,score:terms.reduce((n,t)=>n+Number(termFrequencies(c.quote).tf.has(t)),0)})).filter(c=>!terms.length||c.score>0||claimId===c.id).sort((a,b)=>b.score-a.score||Math.max(...b.memberships.map(m=>m.sequence))-Math.max(...a.memberships.map(m=>m.sequence))||a.id.localeCompare(b.id));
}
export function claimPage(rows,{limit,offset,cut}){
 const claims=rows.slice(offset,offset+limit),end=offset+claims.length>=rows.length;
 return {claims,coverage:{kind:'derived_claim_catalog',matched:rows.length,returned:claims.length,offset,nextOffset:end?null:offset+claims.length,throughSequence:cut,exhaustiveCatalog:offset===0&&end,semanticCompleteness:'unknown'}};
}
