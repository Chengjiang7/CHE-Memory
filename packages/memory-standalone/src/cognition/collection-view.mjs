// Enumerate the authorized derived catalog without mistaking it for the world.
// A reviewed identity group is a single candidate unit, while its members and
// all their revisions remain recoverable. Split parents are preserved separately.
import {rankObjectCatalog,effectiveView} from './object-recall.mjs';
export function collectionView(objects,{query='',kind,validAt,cut,limit=32,offset=0}={}){
 const matching=rankObjectCatalog(objects,query,{kind,validAt});
 const scores=new Map(matching.map(o=>[o.id,o.score]));
 const hit=new Set(matching.map(o=>o.identityGroup??o.id)),groups=new Map();
 for(const o of objects){const id=o.identityGroup??o.id;if(!hit.has(id))continue;const group=groups.get(id)??{id,objects:[],score:0};group.objects.push(validAt?{...o,effective:effectiveView(o,validAt)}:o);group.score=Math.max(group.score,scores.get(o.id)??0);groups.set(id,group);}
 const rows=[...groups.values()].map(g=>({...g,identityAuthority:g.objects.length>1?'operator_reviewed_group':'derived_hypothesis',status:g.objects.some(o=>o.identityUncertain||o.claimConflict||o.revisionConflict)?'unresolved':g.objects.every(o=>['split_parent','replacement_parent'].includes(o.identityDisposition))?'historical_parent':'candidate',semanticCompleteness:'unknown',sourceRefs:[...new Map(g.objects.flatMap(o=>o.evidenceSourceRefs??[]).map(r=>[JSON.stringify([r.sourceId,r.sourceVersion]),r])).values()]})).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
 const items=rows.slice(offset,offset+limit);return {items,coverage:{throughSequence:cut,matched:rows.length,offset,returned:items.length,nextOffset:offset+items.length<rows.length?offset+items.length:null,exhaustiveCatalog:offset===0&&items.length===rows.length,semanticCompleteness:'unknown',countIsRealWorldTotal:false}};
}
