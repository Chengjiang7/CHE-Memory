// [V6 ARCH-NOTE] Stable control references are bound to a unique source-anchored
// revision AND its intrinsic meaning. Reformation can change local object IDs;
// it cannot authorize changing the content or evidence of an owner decision.
import {createHash} from 'node:crypto';
import {topicMemberRevision,topicObjects} from './topics.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const sorted=xs=>[...new Set(xs)].sort();
// Intrinsic object fields, excluding generated turn addresses, graph-derived
// closure/cluster/status, identity interpretations and branch membership.
const semanticFields=['kind','subject','from','to','role','type','text','quote','sourceRole','nature','status','attribute','value','item','contexts','fclass','constraint','advice','participants','transfer','amount','asset','clearance','direction','owes','payee','amountUnverified','partyKind','admitted','reason','raw','due','dueText','trigger','eventTime','timeText','statedNew','versionHow'];
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
export function createControlBindings(rawView,{identityOf,evidenceOf,commitOf=()=>null}){
 const rows=topicObjects(rawView),bindings=new Map(),byAnchor=new Map();
 for(const o of rows.values()){
  const anchor=identityOf(o)??null,sourceRefs=sorted(evidenceOf(o).map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));
  const meaning=digest([semanticFields.map(f=>canonical(o[f]??null)),sourceRefs,...['versionOf','bound'].map(f=>o[f]==null?null:identityOf(rows.get(o[f]))??'ambiguous')]);
  const entry={anchor,meaning,rawRevision:topicMemberRevision(o),recordCommit:commitOf(o.id)};bindings.set(o.id,entry);
  if(anchor){if(!byAnchor.has(anchor))byAnchor.set(anchor,[]);byAnchor.get(anchor).push(o.id);}
 }
 const metadata=id=>bindings.get(id)?{...bindings.get(id)}:null;
 const resolve=ref=>{
  const same=bindings.get(ref.id);
  if(same&&same.rawRevision===ref.rawRevision&&same.anchor===ref.anchor&&same.meaning===ref.meaning&&(ref.anchor!==null||same.recordCommit===ref.recordCommit))return {id:ref.id,changed:false,revision:ref.revision};
  if(!ref.anchor)return null;const ids=byAnchor.get(ref.anchor)??[];if(ids.length!==1)return null;
  const id=ids[0],current=bindings.get(id);if(current.meaning!==ref.meaning)return null;
  // A remapped reference is again grounded in the raw interpretation. Inference
  // version stamps from the original decision remain unchanged and trigger review.
  return {id,changed:true,revision:current.rawRevision};
 };
 return {metadata,resolve};
}
// Only declared object references are rewritten. Names, operation IDs, topic
// handles and branch-version IDs are not generic strings to replace.
export function remapControlOperation(operation,ids){
 const op=structuredClone(operation),one=id=>ids.get(id)??id,many=xs=>Array.isArray(xs)?xs.map(one):xs;
 if(['experience','note_context','note_branch'].includes(op.type)||op.op){if(Array.isArray(op.members))op.members=many(op.members);}
 if(op.type==='experience')op.counterexamples=many(op.counterexamples);
 if(op.type==='note_branch'&&op.remove)op.remove=many(op.remove);
 if(['relation_candidate','relation_review'].includes(op.type)){op.from=one(op.from);op.to=one(op.to);op.support=many(op.support);}
 if(Array.isArray(op.identities))op.identities=op.identities.map(g=>({...g,members:many(g.members)}));
 if(op.op==='split')op.children=op.children.map(c=>({...c,members:many(c.members)}));
 if(op.type==='group'){
  op.inputs=op.inputs.map(id=>id.startsWith('grp:org:')?id:id.replace(/(^|:)(o[1-9]\d*)$/u,(_,prefix,root)=>prefix+one(root)));
  op.outputs=op.outputs.map(o=>({...o,roots:many(o.roots)}));
 }
 return op;
}
export function rebindControlEvents(events,index){return events.map(e=>{
 if(e.sourcesValid===false||!e.memberRefs?.length||!e.memberRefs.every(r=>Object.hasOwn(r,'rawRevision')))return e;
 // Checkpoints attest a particular dependency generation, not the new one.
 if(e.operation.type==='checkpoint')return e;
 const resolved=e.memberRefs.map(r=>index.resolve(r));
 if(resolved.some(r=>!r)||new Set(resolved.map(r=>r.id)).size!==resolved.length)return {...e,sourcesValid:false,bindingUnavailable:true};
 if(resolved.every(r=>!r.changed))return e;
 const ids=new Map(e.memberRefs.map((r,i)=>[r.id,resolved[i].id]));
 const memberRefs=resolved.map((r,i)=>({...e.memberRefs[i],id:r.id,revision:r.revision,...index.metadata(r.id)})).sort((a,b)=>a.id.localeCompare(b.id));
 // The reducers already compare the exact set of source refs before accepting.
 return {...e,operation:remapControlOperation(e.operation,ids),memberRefs,eventRevision:e.eventRevision??digest([e.operation,e.memberRefs]),rebinding:true};
});}
