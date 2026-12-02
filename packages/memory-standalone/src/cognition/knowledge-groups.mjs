// [V6 ARCH-NOTE] 由确认关系派生知识组，按关系域/分支划分变体。组是对象引用的组织结构，不复制权威事实。知识组召回、成员查询和百科应读取同一组成员语义。
// Confirmed-relations projection. Groups organize references, not identity or account state.
// Each creative branch is an independent graph domain; shared notes may participate in several groups.
import {createHash} from 'node:crypto';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,24);
const relationTypes=new Set(['part_of','causes','fulfils','participates']);
const ordered=x=>[...new Set(x)].sort((a,b)=>String(a).localeCompare(String(b),'en',{numeric:true}));
const nums=x=>[...new Set(x.filter(Number.isSafeInteger))].sort((a,b)=>a-b);
export const groupRootKey=(branchId,root)=>JSON.stringify([branchId??null,root]);
export const branchGroupId=(branchId,root)=>`grp:${branchId}:${root}`;
export const relationMembers=l=>[...new Set([l.from,l.to,...(l.support??[])].filter(x=>typeof x==='string'))];
export function relationInDomain(link,members){return relationMembers(link).every(id=>members.has(id));}
function groupsInDomain(byId,links,branchId,{memberRevision,cache}){
 const incoming=new Map();
 for(const l of links){const root=l.rel==='causes'?l.from:l.to,member=l.rel==='causes'?l.to:l.from;if(!incoming.has(root))incoming.set(root,[]);incoming.get(root).push({member,link:l});}
 const groups=[];
 for(const root of ordered(incoming.keys())){
  const r=byId.get(root);if(!r||!['event','intent','transfer','note'].includes(r.kind))continue;
  const ids=new Set([root]),relations=new Map(),q=[{id:root,depth:0}];
  for(let k=0;k<q.length;k++){
   const {id,depth}=q[k];if(depth>=4)continue;
   for(const {member,link} of incoming.get(id)??[]){
    relations.set(link.id??`${link.from}:${link.rel}:${link.to}`,link);if(!ids.has(member)){ids.add(member);q.push({id:member,depth:depth+1});}}
  }
  if(ids.size<2)continue;
  const members=[...ids].map(id=>byId.get(id)),memberRefs=ordered(ids).map(id=>({id,revision:memberRevision(id).slice(0,24)})),relationRefs=[...relations].map(([id,l])=>({id,from:l.from,to:l.to,rel:l.rel,confidence:l.confidence,turns:nums(l.turns??[]),...(l.support?.length?{support:ordered(l.support)}:{})})).sort((a,b)=>a.id.localeCompare(b.id));
  // Reuse only the deterministic base group, before organization events can
  // mutate it. The exact input includes member order, full object digests and
  // relation output fields. Traversal still observes the current graph.
  const id=branchId?branchGroupId(branchId,root):`grp:${root}`;
  const key=cache?JSON.stringify([[...ids].map(id=>[id,memberRevision(id)]),relationRefs]):null;
  const prior=cache?.rows?.get(id);
  if(prior?.key===key&&prior){cache.reused=(cache.reused??0)+1;cache.rows.delete(id);cache.rows.set(id,prior);groups.push(structuredClone(prior.group));continue;}
  if(cache)cache.computed=(cache.computed??0)+1;
  const turns=nums([...members.flatMap(o=>o.turns??[]),...relationRefs.flatMap(l=>l.turns)]);
  const openQuestions=members.filter(o=>o.outcome==='unknown'||o.possiblyDone||o.possiblyCancelled||o.possiblyMoved).map(o=>({objectId:o.id,kind:'outcome_unknown'}));
  const group={id,kind:'confirmed_relations',title:`知识组 ${root}`,...(branchId?{branchId}:{}),rootRefs:[root],members:ordered(ids),memberRefs,relationRefs,entityRefs:ordered(members.flatMap(o=>[o.subjectId,o.fromId,o.toId,...(o.participantIds??[])].filter(Boolean))),topicRefs:[],openQuestions,turns,evidenceDeps:turns,revision:hash([id,memberRefs,relationRefs,openQuestions]),coverage:{complete:'unknown',maxDepth:4,withinDepthComplete:true,members:members.length}};
  groups.push(group);
  if(cache){cache.rows??=new Map();cache.bytes??=0;if(prior){cache.bytes-=prior.bytes;cache.rows.delete(id);}const bytes=2*(key.length+JSON.stringify(group).length)+128;if(bytes<=4*1024*1024){while(cache.rows.size>=512||cache.bytes+bytes>4*1024*1024){const first=cache.rows.keys().next().value;cache.bytes-=cache.rows.get(first).bytes;cache.rows.delete(first);}cache.rows.set(id,{key,group:structuredClone(group),bytes});cache.bytes+=bytes;}}
 }
 return groups;
}
/** Unclassified reality plus independently derived creative branches. Explicit links only;
 * confirmed candidates with supporting notes outside a branch cannot enter its graph. */
export function projectConfirmedGroups(view,{cache}={}){
 const byId=new Map((view?.objects??[]).map(o=>[o.id,o]));
 const revisions=new Map(),memberRevision=id=>{if(!revisions.has(id))revisions.set(id,createHash('sha256').update(JSON.stringify(byId.get(id))).digest('hex'));return revisions.get(id);};
 const links=(view?.links??[]).filter(l=>l.confidence==='explicit'&&!l.gapFill&&relationTypes.has(l.rel)&&relationMembers(l).every(id=>byId.has(id))&&l.from!==l.to);
 const memberships=new Map(),domains=new Map();
 for(const b of view.noteBranches??[]){const members=new Set((b.members??[]).filter(id=>byId.has(id)));domains.set(b.id,{members,links:[]});for(const id of members){if(!memberships.has(id))memberships.set(id,new Set());memberships.get(id).add(b.id);}}
 const ordinary=[];for(const l of links){const ids=relationMembers(l),first=memberships.get(ids[0]);if(!first){if(ids.every(id=>!memberships.has(id)))ordinary.push(l);continue;}for(const b of first)if(relationInDomain(l,domains.get(b).members))domains.get(b).links.push(l);}
 return [...groupsInDomain(byId,ordinary,null,{memberRevision,cache}),...[...domains].sort(([a],[b])=>a.localeCompare(b)).flatMap(([id,d])=>groupsInDomain(byId,d.links,id,{memberRevision,cache}))];
}
// A legacy unqualified root can be resolved only when it is not ambiguous across branches.
export function groupByHandle(groups,id){const exact=groups.find(g=>g.id===id);if(exact)return exact;if(!/^grp:o[1-9]\d*$/.test(id))return undefined;const candidates=groups.filter(g=>g.rootRefs?.length===1&&`grp:${g.rootRefs[0]}`===id&&!g.id.startsWith('grp:org:'));return candidates.length===1?candidates[0]:undefined;}
