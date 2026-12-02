// [V6 ARCH-NOTE] 共享结构不变量诊断。用于投影、事务过渡检查、导出/评价等；当前 B06 证明尚未覆盖全部类型唯一性与支持证据，不可把空诊断等同于全局正确性证明。
// Pure structural contract: shared by the live projection, export and independent evaluator.
// No storage reads, no models, no integrity-hash checks.
import {revisionGraph} from './knowledge-revisions.mjs';
const arr=x=>Array.isArray(x)?x:[];
const ids=x=>arr(x).map(o=>o?.id);
const equalSet=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
const unique=a=>Array.isArray(a)&&new Set(a).size===a.length;
const roles=new Set(['proposal','decision','deliverable','canon','candidate_plot','theory','observation']);
export function branchInvariants(view){
 const failures=[],objects=new Set(ids(view.objects)),versions=new Map(),branches=new Map();const fail=(kind,id)=>failures.push({kind,id});
 for(const v of arr(view.noteVersions)){if(!v||typeof v.id!=='string'||versions.has(v.id)){fail('duplicate_or_invalid_branch_version',v?.id);continue;}versions.set(v.id,v);}
 for(const b of arr(view.noteBranches)){if(!b||typeof b.id!=='string'||branches.has(b.id)){fail('duplicate_or_invalid_branch',b?.id);continue;}branches.set(b.id,b);
  const h=versions.get(b.head);if(!h||h.branchId!==b.id||h.world!==b.world||!equalSet(h.members,b.members))fail('invalid_branch_head',b.id);
  if(!unique(b.members)||arr(b.members).some(id=>!objects.has(id)))fail('dangling_or_duplicate_branch_member',b.id);
  if(!equalSet(ids(b.entries),b.members)||arr(b.entries).some(e=>!roles.has(e?.role)))fail('invalid_branch_entries',b.id);
  if(h&&JSON.stringify(arr(h.entries))!==JSON.stringify(arr(b.entries)))fail('branch_head_entries_mismatch',b.id);
  if(b.forkedFrom){const p=versions.get(b.forkedFrom.versionId);if(!p||p.branchId!==b.forkedFrom.branchId||p.world!==b.world)fail('invalid_fork_origin',b.id);}
 }
 for(const v of versions.values()){
  const b=branches.get(v.branchId);if(!b||b.world!==v.world||b.branch!==v.branch)fail('dangling_version_branch',v.id);
  if(!Number.isSafeInteger(v.sequence)||v.sequence<0||!['classify','move_out','fork','merge','exclude'].includes(v.action)||!unique(v.members)||!unique(v.parents)||!unique(v.affected))fail('invalid_branch_version',v.id);
  if(!equalSet(ids(v.entries),v.members)||arr(v.entries).some(e=>!roles.has(e?.role)))fail('invalid_version_entries',v.id);
  for(const parent of arr(v.parents)){const p=versions.get(parent);if(!p||!Number.isSafeInteger(p.sequence)||p.sequence>=v.sequence||p.world!==v.world||parent===v.id)fail('invalid_version_parent',v.id);}
  if([...arr(v.members),...arr(v.affected)].some(id=>!objects.has(id)))fail('dangling_version_member',v.id);
 }
 // A strictly increasing parent sequence is also a non-recursive DAG proof.
 return failures;
}
export function organizationInvariants(view){
 const failures=[...branchInvariants(view),...revisionGraph(arr(view.objects)).issues],objects=new Map(arr(view.objects).map(o=>[o?.id,o])),links=new Map(arr(view.links??view.relations).map(l=>[l?.id,l])),groups=new Map(arr(view.groups).map(g=>[g?.id,g])),topics=new Map(arr(view.topics).map(t=>[t?.id,t]));
 const fail=(kind,id)=>failures.push({kind,id});const valid=id=>objects.has(id);
 // Validate collections BEFORE Map construction can silently collapse identities.
 for(const [kind,rows] of [['object',view.objects],['link',view.links??view.relations],['group',view.groups],['topic',view.topics],['experience',view.experiences],['relation_candidate',view.relationCandidates],['identity_candidate',view.identityCandidates]]){
  const seen=new Set();for(const row of arr(rows)){if(typeof row?.id!=='string'||!row.id||seen.has(row.id))fail('duplicate_or_invalid_'+kind,row?.id);seen.add(row?.id);}
 }
 for(const l of arr(view.links??view.relations))if(l?.invisible!==true&&arr(l?.support).some(id=>!valid(id)))fail('dangling_link_support',l?.id);const branchMembers=new Map(arr(view.noteBranches).map(b=>[b.id,new Set(arr(b.members))]));
 for(const l of arr(view.links??view.relations))if(l?.invisible!==true&&(!objects.has(l?.to)||l?.type!=='state'&&!objects.has(l?.from)))fail('dangling_link',l?.id);
 for(const g of groups.values()){
  if(!g||!unique(g.members)||arr(g.members).length<2||arr(g.members).some(id=>!valid(id)))fail('invalid_group_members',g?.id);
  if(g?.branchId&&(!branchMembers.has(g.branchId)||arr(g.members).some(id=>!branchMembers.get(g.branchId).has(id))))fail('invalid_group_branch',g.id);
  if(arr(g?.relationRefs).some(r=>!links.has(r?.id)||!arr(g?.members).includes(r?.from)||!arr(g?.members).includes(r?.to)||g?.branchId&&arr(r?.support).some(id=>!branchMembers.get(g.branchId)?.has(id))))fail('invalid_group_relation',g?.id);
  if([g?.redirect,...arr(g?.splitInto)].filter(Boolean).some(id=>!groups.has(id)||id===g?.id||groups.get(id)?.branchId!==g?.branchId))fail('invalid_group_lifecycle',g?.id);
  if(arr(g?.topicRefs).some(id=>!topics.has(id)))fail('invalid_group_topic',g?.id);
 }
 for(const t of topics.values()){
  if(!t||!unique(t.members)||[...arr(t.members),...arr(t.anchors)].some(id=>!valid(id)))fail('invalid_topic_members',t?.id);
  if([t?.parent,t?.redirect,...arr(t?.related),...arr(t?.children),...arr(t?.splitInto)].filter(Boolean).some(id=>!topics.has(id)))fail('invalid_topic_reference',t?.id);
  if(!t)continue;for(const key of ['parent','redirect']){const seen=new Set([t.id]);let id=t[key];while(id&&topics.has(id)){if(seen.has(id)){fail('topic_'+key+'_cycle',t.id);break;}seen.add(id);id=topics.get(id)[key];}}
 }
 for(const e of arr(view.experiences)){if(e?.retainedAfterCleanup===true){if(e.nature!=='inference'||e.status!=='retained'||arr(e.members).length||arr(e.counterexamples).length||arr(e.turns).length||!unique(e.historicalMembers)||e.historicalMembers.length<2||!arr(e.sourceAvailability).some(s=>s.status==='original_history_cleaned'))fail('invalid_retained_experience',e.id);continue;}if(e?.nature!=='inference'||!unique(e?.members)||arr(e?.members).length<2)fail('invalid_experience',e?.id);if([...arr(e?.members),...arr(e?.counterexamples)].some(id=>!valid(id)))fail('dangling_experience',e?.id);}
 for(const r of arr(view.relationCandidates))if(r?.nature!=='inference'||!['pending','confirmed','rejected'].includes(r.status)||r.from===r.to||!arr(r.support).length||![r.from,r.to,...arr(r.support)].every(valid))fail('invalid_relation_candidate',r?.id);
 return failures;
}
