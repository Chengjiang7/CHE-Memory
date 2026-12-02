// [V6 ARCH-NOTE] 身份确认、候选隔离与对对象/关系/状态/别名的解释投影。身份变化并不代表原始证据变动；只迁移可证实的归属，未确认候选不能直接改变确定性账目。
// Evidence-backed owner decisions, projected BEFORE the semantic reducer computes identities, balances and current facts.
// A reviewed ambiguous surface is never an identity key again. Unassigned occurrences remain raw, explicitly pending.
import {createHash} from 'node:crypto';
import {topicObjects,topicMemberRevision} from './topics.mjs';
import {isStaleInference} from './dependency-versions.mjs';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const norm=x=>String(x??'').normalize('NFKC').trim();
const sorted=x=>[...new Set(x)].sort();
const fail=m=>{throw Error('identity: '+m);};
const names=o=>[o.subject,o.from,o.to,...(o.participants??[]).map(p=>p.entity)].map(norm);
const generic=new Set(['用户','我','我们','大家','同事','朋友','家里','家人','自己','别人','对方','他们','她们','助手','他','她','它','未知']);
const validSurface=s=>typeof s==='string'&&norm(s)===s&&s.length>=2&&s.length<=32&&!generic.has(s)&&!/[〔〕\u0000-\u001f\u007f]/u.test(s);
const validLabel=s=>typeof s==='string'&&norm(s)===s&&s.length>0&&s.length<=40&&!/[〔〕\u0000-\u001f\u007f]/u.test(s);
export function validateIdentityOperation(view,op){
 if(!op||Object.keys(op).some(k=>!['surface','identities'].includes(k))||!validSurface(op.surface)||!Array.isArray(op.identities)||op.identities.length<1||op.identities.length>64)fail('invalid operation');
 const objects=topicObjects(view),used=new Set(),ids=new Set(),labels=new Set();
 for(const g of op.identities){
  if(!g||Object.keys(g).some(k=>!['id','label','members'].includes(k))||typeof g.id!=='string'||!/^[-_A-Za-z0-9]{1,60}$/u.test(g.id)||ids.has(g.id)||!validLabel(g.label)||labels.has(g.label)||!Array.isArray(g.members)||!g.members.length||g.members.length>128)fail('invalid identity group');
  ids.add(g.id);labels.add(g.label);
  for(const id of g.members){if(used.has(id)||!objects.has(id)||!names(objects.get(id)).includes(op.surface))fail('unavailable, duplicate or nonmatching mention');used.add(id);}
 }
 return {objects,affected:sorted(used)};
}
export function projectIdentities(view,events=[],evidenceOf){
 const all=new Map(),invalid=[];
 for(const e of [...events].sort((a,b)=>a.sequence-b.sequence||a.eventId.localeCompare(b.eventId))){
  const op=e.operation;if(!validSurface(op?.surface))continue;
  // An invalidated decision never restores the unsafe name-only merge. Preserve only the ambiguity flag,
  // not any unverified labels/membership from a deleted or invisible source.
  const prior=all.get(op.surface);all.set(op.surface,{surface:op.surface,groups:[],lastEvent:e.eventId,history:[...(prior?.history??[]),e.eventId]});
  try{
   const {objects,affected}=validateIdentityOperation(view,op);
   if(e.sourcesValid===false||JSON.stringify(affected)!==JSON.stringify(e.memberRefs?.map(r=>r.id))||e.memberRefs.some(r=>topicMemberRevision(objects.get(r.id))!==r.revision))fail('member evidence changed');
   if(evidenceOf){const expected=sorted(affected.flatMap(k=>evidenceOf(objects.get(k))).map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));const actual=sorted((e.sourceRefs??[]).map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));if(!expected.length||JSON.stringify(expected)!==JSON.stringify(actual))fail('source evidence changed');}
   all.get(op.surface).groups=op.identities.map(g=>({id:'identity:'+hash([op.surface,g.id]).slice(0,32),key:g.id,label:g.label,members:sorted(g.members)}));
  }catch{invalid.push(e.eventId);}
 }
 const rows=[...all.values()].filter(r=>view.objects.some(o=>names(o).includes(r.surface))).map(r=>({...r,pending:view.objects.filter(o=>names(o).includes(r.surface)&&!r.groups.some(g=>g.members.includes(o.id))).map(o=>o.id)}));
 return {rows,invalid};
}
export function applyIdentityProjection(objects,links,states,aliases,projection){
 const rows=projection?.rows??[];if(!rows.length)return {objects,links,states,aliases,identityIds:new Map(),withheld:{links:[],states:[]}};
 const bySurface=new Map(rows.map(r=>[r.surface,r])),identityIds=new Map(),assignments=new Map();
 const transformed=objects.map(o=>{
  const assigned=new Map();let pending=false;
  const name=x=>{const r=bySurface.get(norm(x));if(!r)return x;
   const g=r.groups.find(g=>g.members.includes(o.id)),label=g?`${r.surface}〔${g.label}〕`:`${r.surface}〔待消歧:${o.id}〕`,id=g?.id??'pending:'+hash([r.surface,o.id]).slice(0,32);
   pending||=!g;assigned.set(r.surface,id);identityIds.set(label,id);return label;};
  const out={...o,subject:name(o.subject),from:name(o.from),to:name(o.to),participants:(o.participants??[]).map(p=>({...p,entity:name(p.entity)}))};
  if(!assigned.size)return o;assignments.set(o.id,{assigned,pending});out.sourceMemberRevision=topicMemberRevision(o);out.identityBindings=[...assigned].map(([surface,id])=>({surface,id}));out.identityUncertain=pending;
  if(pending){out.originalNature=o.nature;out.nature='guess';out.admitted=false;out.reason='identity_unresolved';out.status='unknown';out.constraint=false;out.advice=false;out.text=`身份待确认：${o.text??o.quote??''}`;}
  return out;
 });
 const safePair=(a,b)=>{const x=assignments.get(a),y=assignments.get(b);if(x?.pending||y?.pending)return false;if(!x&&!y)return true;
  // No cross-identity destructive merge, version or state relation. Unassigned endpoint cannot establish identity.
  if(!x||!y)return false;return [...x.assigned].some(([s,id])=>y.assigned.get(s)===id)&&[...x.assigned].every(([s,id])=>!y.assigned.has(s)||y.assigned.get(s)===id);};
 // Migrate only rows whose own quoted occurrence corroborates a confirmed binding.
 const boundAt=(surface,turn)=>{const r=bySurface.get(surface);if(!r||!Number.isSafeInteger(turn))return null;
  const mentions=objects.filter(o=>o.quoteTurn===turn&&names(o).includes(surface));
  if(!mentions.length)return null;const gs=mentions.map(o=>r.groups.find(g=>g.members.includes(o.id)));return gs.every(g=>g&&g.id===gs[0]?.id)?gs[0]:null;};
 const confirmedAt=(objectId,row)=>{const x=assignments.get(objectId);if(!x||x.pending||row.gapFill||row.via==='evolution'||typeof row.quote!=='string'||!row.quote)return false;
  return [...x.assigned].every(([surface,id])=>boundAt(surface,row.quoteTurn)?.id===id&&row.quote.includes(surface));};
 const nonDestructive=new Set(['part_of','causes','participates','related','related_to']);
 const kept=links.filter(l=>{const x=assignments.get(l.from),y=assignments.get(l.to);if(!x&&!y)return true;if(safePair(l.from,l.to))return true;
  return l.confidence==='explicit'&&nonDestructive.has(l.rel)&&(!x||confirmedAt(l.from,l))&&(!y||confirmedAt(l.to,l))&&!(x&&y);});
 const keptStates=states.filter(s=>!assignments.has(s.target)||confirmedAt(s.target,s));
 const keptAliases=[],withheldAliases=[];
 for(const a of aliases){const surface=norm(a.entity),other=norm(a.alias);if(!bySurface.has(surface)&&!bySurface.has(other)){keptAliases.push(a);continue;}
  // A single ambiguous surface can be bound to a nickname only by a matching confirmed occurrence.
  if(a.possible||a.via==='evolution'||bySurface.has(surface)&&bySurface.has(other)){withheldAliases.push(a);continue;}
  const ambiguous=bySurface.has(surface)?surface:other,alias=bySurface.has(surface)?other:surface,g=boundAt(ambiguous,a.quoteTurn);
  const conflicting=objects.some(o=>names(o).includes(alias)&&!g?.members.includes(o.id));
  if(!g||conflicting||!a.quote?.includes(ambiguous)||!a.quote?.includes(alias)){withheldAliases.push(a);continue;}
  const label=`${ambiguous}〔${g.label}〕`;keptAliases.push({...a,entity:label,alias,identityId:g.id});
 }
 // Multiple independently reviewed bindings for one nickname are ambiguous; quarantine all of them.
 const aliasBindings=new Map();for(const a of keptAliases.filter(a=>a.identityId)){if(!aliasBindings.has(a.alias))aliasBindings.set(a.alias,new Set());aliasBindings.get(a.alias).add(a.identityId);}
 for(let i=keptAliases.length-1;i>=0;i--){const a=keptAliases[i];if(a.identityId){if(aliasBindings.get(a.alias).size>1){withheldAliases.push(a);keptAliases.splice(i,1);}else identityIds.set(a.alias,a.identityId);}}
 // Unreviewed transitive nickname edges cannot extend a confirmed binding to another name.
 for(let i=keptAliases.length-1;i>=0;i--){const a=keptAliases[i];if(!a.identityId&&(aliasBindings.has(norm(a.entity))||aliasBindings.has(norm(a.alias)))){withheldAliases.push(a);keptAliases.splice(i,1);}}
 const result=transformed.map(o=>o.versionOf&&!safePair(o.id,o.versionOf)?{...o,versionOf:null,versionHow:null}:o);
 return {objects:result,links:kept,states:keptStates,aliases:keptAliases,identityIds,withheld:{links:links.filter(l=>!kept.includes(l)).map(l=>l.id),states:states.filter(s=>!keptStates.includes(s)).map(s=>s.id),aliases:withheldAliases.map(a=>({entity:a.entity,alias:a.alias,quoteTurn:a.quoteTurn}))},migrated:{links:kept.filter(l=>assignments.has(l.from)||assignments.has(l.to)).map(l=>l.id),states:keptStates.filter(s=>assignments.has(s.target)).map(s=>s.id),aliases:keptAliases.filter(a=>a.identityId).map(a=>({entity:a.entity,alias:a.alias,quoteTurn:a.quoteTurn,identityId:a.identityId}))}};
}

/** Candidate discovery is deliberately weaker than owner confirmation. Until reviewed, ambiguous
 * surfaces are separated per occurrence and excluded from destructive accounting/state operations. */
export function projectIdentityCandidates(view,events=[],confirmed={rows:[]},evidenceOf){
 const known=new Set(confirmed.rows.map(r=>r.surface)),pending=new Map(),candidates=new Map(),invalid=[];
 for(const e of [...events].sort((a,b)=>a.sequence-b.sequence||a.eventId.localeCompare(b.eventId))){const op=e.operation;if(op?.type!=='identity_candidate'||!validSurface(op.surface))continue;
  if(known.has(op.surface)){invalid.push(e.eventId);continue;}
  const members=view.objects.filter(o=>names(o).includes(op.surface)).map(o=>o.id);if(!members.length){invalid.push(e.eventId);continue;}
  pending.set(op.surface,{surface:op.surface,groups:[],lastEvent:e.eventId,history:[e.eventId],pending:members,candidateOnly:true});candidates.delete(op.surface);
  try{const {objects,affected}=validateIdentityOperation(view,{surface:op.surface,identities:op.identities});if(op.identities.length<2||e.sourcesValid===false||JSON.stringify(affected)!==JSON.stringify(e.memberRefs?.map(r=>r.id))||e.memberRefs.some(r=>topicMemberRevision(objects.get(r.id))!==r.revision))throw Error('invalid candidate evidence');
   if(evidenceOf){const keys=rs=>sorted(rs.map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));if(JSON.stringify(keys(affected.flatMap(k=>evidenceOf(objects.get(k)))))!==JSON.stringify(keys(e.sourceRefs??[])))throw Error('invalid candidate sources');}
   candidates.set(op.surface,{...op,id:'candidate:'+op.id,status:'pending',...(isStaleInference(view,op,affected)?{reviewReason:'dependency_changed'}:{}),memberRefs:e.memberRefs,turns:[...new Set(affected.flatMap(k=>[objects.get(k).quoteTurn,...(objects.get(k).turns??[])]).filter(Number.isSafeInteger))].sort((a,b)=>a-b),revision:e.eventRevision??hash([op,e.memberRefs])});
  }catch{invalid.push(e.eventId);}
 }
 return {invalid,identities:{...confirmed,rows:[...confirmed.rows,...pending.values()]},candidates:[...candidates.values()]};
}
