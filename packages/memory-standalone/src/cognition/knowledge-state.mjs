// [V6 ARCH-NOTE] Public cognitive state is a projection, not an additional ledger.
// Evidence availability, semantic support and domain lifecycle are independent.
const inactive=new Set(['inactive','merged','split','rejected','cancelled','superseded','historical','retained']);
export function cognitiveState(row,kind='objects'){
 const possible=kind==='possibleAliases'||row.possible===true;
 const nature=possible||['experiences','identityCandidates','relationCandidates'].includes(kind)||row.nature==='inference'||row.confidence==='inferred'||row.gapFill===true?'inference':['groups','entities','accounts','situations','topics'].includes(kind)?'derived':'statement';
 const s=row.status??row.effectiveStatus??null,r=row.reviewStatus;
 const lifecycle=row.superseded||row.closedHow==='superseded'||s==='superseded'?'revised':inactive.has(s)?'historical':'current';
 const availability=row.retainedAfterCleanup?(Array.isArray(row.sourceAvailability)&&row.sourceAvailability.some(x=>x.status==='available')?'partial':'unavailable'):row.sourceAvailability==='original_history_cleaned'?'unavailable':'available';
 // [V6 ARCH-NOTE] R2: evidence availability never confirms a possible identity.
 const support=['unsupported','rejected'].includes(r)||['unsupported','rejected'].includes(s)?'unsupported':row.identityUncertain||row.reviewReason||r==='needs_review'||s==='needs_review'||row.retainedAfterCleanup?'needs_review':r==='conflict'||s==='conflict'||row.effectiveStatus==='conflict'?'conflict':possible||['pending','candidate','possible','unknown'].includes(s)||['guess','joke','hypothetical','negated','unknown','plan'].includes(row.nature)?'candidate':nature==='inference'&&s!=='confirmed'?'candidate':'supported';
 const ctx=row.noteContext??(typeof row.world==='string'&&typeof row.branch==='string'?row:null);
 const scope=ctx?{kind:'note_branch',world:ctx.world,branch:ctx.branch}:{kind:'memory_scope'};
 return {lifecycle,nature,support,availability,scope};
}
// The domain can still narrow eligibility (e.g. closed debt or branch membership).
// A supported statement is evidence that it was stated, not proof of external truth.
export function knowledgeEligible(row,kind,use='navigation'){
 const c=cognitiveState(row,kind);
 if(use==='history'||use==='store')return true;
 if(use==='hint')return c.availability==='available'&&c.support!=='unsupported';
 if(c.availability!=='available'||c.lifecycle!=='current'||!['supported','candidate'].includes(c.support))return false;
 if(use==='inference_candidate')return c.nature==='inference'&&['supported','candidate'].includes(c.support);
 if(['fact','statistic','state_change'].includes(use))return c.support==='supported'&&c.nature!=='inference';
 return c.support==='supported';
}
export function annotateKnowledgeState(view){
 const out={...view};for(const kind of ['objects','links','states','aliases','possibleAliases','topics','groups','experiences','identityCandidates','relationCandidates','entities','accounts','situations','noteBranches','noteVersions'])if(Array.isArray(view[kind]))out[kind]=view[kind].map(row=>({...row,cognitiveState:cognitiveState(row,kind)}));if(view.byId instanceof Map&&Array.isArray(out.objects))out.byId=new Map(out.objects.map(o=>[o.id,o]));return out;
}
