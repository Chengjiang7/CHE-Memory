// Single lifecycle projection. Immutable Ledger events modify use/identity
// disposition, never the quoted source or its truth. Model outputs cannot write
// these events; only an authorized host/operator can.
export const linkKey=l=>JSON.stringify([l.fromRevision,l.toRevision,l.linkKind??l.kind]);
export function lifecycleView(rows,events=[]){
 const heads=new Map(rows.map(o=>[o.id,o.current.revision]));
 const reviews=new Map(),claims=new Map(),intents=new Map();
 for(const e of [...events].sort((a,b)=>a.sequence-b.sequence)){
  if(e.kind==='identity_review')reviews.set(linkKey(e),e);
  else if(e.kind==='claim_review')claims.set(JSON.stringify([e.revision,e.claimId]),e);
  else if(['intent_presented','intent_defer'].includes(e.kind)){
   const p=intents.get(e.revision)??{};
   intents.set(e.revision,{...p,...(e.kind==='intent_presented'?{lastPresentedAt:e.at}:{deferUntil:e.until}),lastEventSequence:e.sequence});
  }
 }
 const parent=new Map(rows.map(o=>[o.id,o.id]));
 const root=id=>{let x=id;while(parent.get(x)!==x)x=parent.get(x);return x;};
 const join=(a,b)=>{const x=root(a),y=root(b);if(x!==y)parent.set([x,y].sort()[1],[x,y].sort()[0]);};
 const links=new Map(rows.flatMap(o=>o.identityLinks.map(l=>[linkKey(l),l])));
 const linkStates=new Map();
 for(const [key,l] of links){const review=reviews.get(key);const current=heads.get(l.from)===l.fromRevision&&heads.get(l.to)===l.toRevision;const disposition=current&&review?review.decision:'unresolved';linkStates.set(key,{...l,disposition,...(current&&review?{reviewSequence:review.sequence}:{})});if(disposition==='accept'&&l.kind==='merge')join(l.from,l.to);}
 const members=new Map();for(const o of rows){const k=root(o.id),a=members.get(k)??[];a.push(o.id);members.set(k,a);}
 const contested=new Set(),splitParents=new Set(),replacementParents=new Set();
 for(const l of linkStates.values()){
  if(l.disposition==='unresolved'){contested.add(root(l.from));contested.add(root(l.to));}
  if(l.disposition==='accept'&&l.kind==='split'){splitParents.add(l.from);if(root(l.from)===root(l.to))contested.add(root(l.from));}
  if(l.disposition==='accept'&&l.kind==='replacement_proposal')replacementParents.add(l.from);
 }
 // Accepting a merge never chooses one state as correct: multi-head groups
 // remain state-ambiguous until a source-backed state resolution is available.
 return rows.map(o=>{
  const group=root(o.id),groupMembers=members.get(group),identityLinks=o.identityLinks.map(l=>linkStates.get(linkKey(l)));
  const invalid=o.revisionConflict||o.missingParent||contested.has(group)||o.versions.some(v=>["merge","split","relate"].includes(v.operation)&&!o.identityLinks.some(l=>l.toRevision===v.revision));
  const identityUncertain=invalid||groupMembers.length>1;
  const disposition=splitParents.has(o.id)?'split_parent':replacementParents.has(o.id)?'replacement_parent':groupMembers.length>1?'confirmed_identity_group':'independent';
  const versionClaims=o.versions.flatMap(v=>(v.claims??[]).map(c=>({claimId:c.id,revision:v.revision,review:claims.get(JSON.stringify([v.revision,c.id]))?.decision??'unreviewed'})));
  const claimConflict=versionClaims.some(c=>c.revision===o.current.revision&&c.review==='contest');
  const prospective=!identityUncertain&&!claimConflict&&disposition==='independent'&&['commitment','goal','event'].includes(o.current.kind)&&o.current.status==='pending'&&o.current.claims?.length?{id:'intent-'+o.id,objectId:o.id,revision:o.current.revision,status:'possible_pending',authority:'model_hypothesis',sourceRefs:o.current.sourceRefs,trigger:'relevant_context_or_confirmed_date',...intents.get(o.current.revision)}:null;
  return {...o,identityLinks,identityUncertain,identityGroup:group,groupMembers,identityDisposition:disposition,claimReviews:versionClaims,claimConflict,prospective};
 });
}
export function intentEligibility(o,{now,previouslyMentioned=false,cooldownMs=86400000}={}){
 if(!o.prospective||o.identityUncertain||o.revisionConflict||o.claimConflict)return {eligible:false,reason:'not_unambiguous_pending_hypothesis'};
 if(previouslyMentioned)return {eligible:false,reason:'already_mentioned_in_visible_conversation'};
 if(now!==undefined){const at=Date.parse(now);if(!Number.isFinite(at))throw Error('invalid intention time');const p=o.prospective;if(p.deferUntil&&at<Date.parse(p.deferUntil))return {eligible:false,reason:'operator_deferred'};if(p.lastPresentedAt&&at-Date.parse(p.lastPresentedAt)<cooldownMs)return {eligible:false,reason:'presentation_cooldown'};}
 return {eligible:true,reason:'pending_hypothesis',authority:'requires_source_review'};
}
