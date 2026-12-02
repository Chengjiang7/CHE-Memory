import {objectRepresentations} from '../../cognition/object-recall.mjs';
// Candidate semantic views from the authorized catalog. Budget is global, with
// one representation per object first. A bounded semantic search isn't exhaustive.
export function planObjectVectors(objects,max=96,viewsByObject){
 const rows=objects.map(o=>({objectId:o.id,views:viewsByObject?.get(o.id)??objectRepresentations(o)})),out=[];
 for(let round=0;out.length<max&&rows.some(x=>x.views.length>round);round++)for(const row of rows){if(out.length>=max)break;const v=row.views[round];if(v)out.push({id:v.id,objectId:row.objectId,view:v.view,text:v.text});}
 return out;
}
export function rankObjectVectors(objects,views,results,limit=8){
 const ids=new Map(views.map(v=>[v.id,v])),scores=new Map();
 for(const r of Array.isArray(results)?results:[]){const v=ids.get(r.id);if(!v||!Number.isFinite(r.score)||Math.abs(r.score)>1.0001)continue;const s=scores.get(v.objectId)??{};s[v.view]=Math.max(s[v.view]??-Infinity,r.score);scores.set(v.objectId,s);}
 const semantic=objects.filter(o=>scores.has(o.id)).sort((a,b)=>Math.max(...Object.values(scores.get(b.id)))-Math.max(...Object.values(scores.get(a.id)))||a.id.localeCompare(b.id));
 const lexical=objects.filter(o=>o.score>0).sort((a,b)=>b.score-a.score||b.current.sequence-a.current.sequence||a.id.localeCompare(b.id));
 const out=[];for(let i=0;i<Math.max(semantic.length,lexical.length)&&out.length<limit;i++)for(const o of [lexical[i],semantic[i]])if(o&&!out.some(x=>x.id===o.id)&&out.length<limit)out.push({...o,semanticScores:scores.get(o.id)??{}});
 return out;
}

// Complete page traversal at a sealed catalog cut. Limit provider batches, not
// arbitrarily the first 128 objects. The same content cache is reused by gateway.
export async function semanticObjectRecall({fetchPage,snapshot,scoreBatch,lexical=[],viewsByObject,maxViews=4096,limit=8}){
 const catalog=[];let offset=0,cut=null,matched=null;
 if(snapshot){if(!Array.isArray(snapshot.objects)||!Number.isSafeInteger(snapshot.coverage?.throughSequence)||!Number.isSafeInteger(snapshot.coverage?.matched))throw Error("invalid sealed catalog");catalog.push(...snapshot.objects);cut=snapshot.coverage.throughSequence;matched=snapshot.coverage.matched;}else do{const page=await fetchPage(offset);if(!Array.isArray(page.objects)||!page.coverage||page.coverage.offset!==offset||cut!==null&&page.coverage.throughSequence!==cut||matched!==null&&page.coverage.matched!==matched)throw Error('object catalog changed during scan');cut=page.coverage.throughSequence;matched=page.coverage.matched;catalog.push(...page.objects);const next=page.coverage.nextOffset;if(next===null)break;if(!Number.isSafeInteger(next)||next!==offset+page.objects.length||next<=offset)throw Error('invalid object continuation');offset=next;}while(true);
 if(catalog.length!==matched||new Set(catalog.map(o=>o.id)).size!==catalog.length)throw Error('object catalog coverage mismatch');
 const catalogIds=new Set(catalog.map(o=>o.id)),lexicalScores=new Map();
 for(const o of lexical){if(!catalogIds.has(o.id))throw Error("lexical candidate outside sealed catalog");if(Number.isFinite(o.score))lexicalScores.set(o.id,o.score);}
 const combined=catalog.map(o=>({...o,score:lexicalScores.get(o.id)??o.score??0}));
 // Use every object before allocating additional views; lexical winners retain
 // priority in the final fusion, even when a strict vector budget is exhausted.
 const representations=viewsByObject??new Map(combined.map(o=>[o.id,objectRepresentations(o)]));
 const totalViews=combined.reduce((n,o)=>n+(representations.get(o.id)??objectRepresentations(o)).length,0),views=planObjectVectors(combined,maxViews,representations),results=[];let failed=false;
 for(let i=0;i<views.length;i+=96){const batch=views.slice(i,i+96);try{const rows=await scoreBatch(batch);const ids=new Set(batch.map(v=>v.id));if(!Array.isArray(rows)||rows.length>batch.length||new Set(rows.map(r=>r.id)).size!==rows.length||rows.some(r=>!ids.has(r.id)||!Number.isFinite(r.score)||Math.abs(r.score)>1.0001))throw Error('invalid object scores');results.push(...rows);if(rows.length<batch.length)failed=true;}catch(e){failed=true;break;}}
 const seen=new Set(results.map(r=>r.id));const considered=new Set(views.filter(v=>seen.has(v.id)).map(v=>v.objectId));
 return {objects:rankObjectVectors(combined,views,results,limit),coverage:{catalog:matched,catalogComplete:true,views:results.length,totalViews,consideredObjects:considered.size,viewBudget:maxViews,vectorCoverageComplete:results.length===totalViews,status:failed?'partial_fallback':'bounded',semanticCompleteness:'unknown'}};
}
