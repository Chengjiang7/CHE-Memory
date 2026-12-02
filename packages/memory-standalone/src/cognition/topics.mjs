// [V6 ARCH-NOTE] 专题控制事件及成员关系投影。专题身份、成员证据版本、派生分类是不同概念；topicMemberRevision 被多处依赖机制引用，修改前必须联查身份和组织复核。
// Owner-confirmed dynamic topic operations, replayed from immutable scoped Ledger control records.
// Classifier suggestions are not authoritative topic operations. Object fingerprints prevent ID reuse after reform.
import {createHash} from 'node:crypto';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=m=>{throw Error('topic: '+m);};
const text=(s,max=200)=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=max&&!/[\u0000-\u001f\u007f]/u.test(s);
const id=s=>typeof s==='string'&&/^topic:[A-Za-z0-9_-]{1,80}$/u.test(s);
const unique=a=>Array.isArray(a)&&new Set(a).size===a.length;
const sorted=x=>[...new Set(x)].sort();
export const topicMemberRevision=o=>digest([o.id,o.kind,o.window,o.subject,o.from,o.to,o.text,o.quote,o.quoteTurn,o.turns,o.sourceRole]);
export function topicObjects(view){return new Map((view.objects??[]).map(o=>[o.id,o]));}
const memberList=(a,objects)=>{if(!unique(a)||a.length>128||a.some(x=>typeof x!=='string'||!objects.has(x)))fail('invalid or unavailable member');return sorted(a);};
const fields={create:['op','topicId','name','definition','members'],join:['op','topicId','members'],leave:['op','topicId','members'],rename:['op','topicId','name'],alias:['op','topicId','name'],redefine:['op','topicId','definition'],parent:['op','topicId','parent'],related:['op','topicId','related'],merge:['op','topicId','target'],split:['op','topicId','children'],inactive:['op','topicId'],activate:['op','topicId']};
// Atomic deterministic reducer; no fuzzy name merges, no implicit membership.
export function applyTopicOperation(previous,op,eventId,objects){
 if(!op||!Object.hasOwn(fields,op.op)||Object.keys(op).some(k=>!fields[op.op].includes(k))||!id(op.topicId)||!text(eventId,80))fail('invalid operation');
 const all=new Map([...previous].map(([k,v])=>[k,structuredClone(v)]));
 const get=k=>{const t=all.get(k);if(!t||t.redirect||t.status==='split')fail('topic unavailable');return t;};
 const make=(topicId,name,definition,members)=>{if(!id(topicId)||all.has(topicId)||!text(name,80)||!text(definition,500))fail('invalid new topic');return {id:topicId,name,definition,aliases:[],members:memberList(members,objects),anchors:memberList(members,objects).slice(0,1),parent:null,related:[],status:'active',redirect:null,splitInto:[],history:[],lastEvent:null};};
 const changed=new Set(), consulted=new Set();const touch=t=>{changed.add(t.id);};
 if(op.op==='create'){const t=make(op.topicId,op.name,op.definition,op.members);if(!t.members.length)fail('creation requires members');all.set(t.id,t);touch(t);}
 else{
  const t=get(op.topicId);touch(t);
  if(op.op==='join'||op.op==='leave'){const m=memberList(op.members,objects);if(!m.length)fail('empty member operation');if(op.op==='leave'&&m.some(x=>!t.members.includes(x)))fail('member not in topic');t.members=op.op==='join'?sorted([...t.members,...m]):t.members.filter(x=>!m.includes(x));}
  if(op.op==='rename'){if(!text(op.name,80))fail('invalid name');t.aliases=sorted([...t.aliases,t.name]).filter(n=>n!==op.name);t.name=op.name;}
  if(op.op==='alias'){if(!text(op.name,80)||op.name===t.name)fail('invalid alias');t.aliases=sorted([...t.aliases,op.name]);}
  if(op.op==='redefine'){if(!text(op.definition,500))fail('invalid definition');t.definition=op.definition;}
  if(op.op==='parent'){let parent=op.parent;while(parent!==null){const x=get(parent);if(x.id===t.id)fail('hierarchy cycle');consulted.add(x.id);parent=x.parent;}t.parent=op.parent;}
  if(op.op==='related'){const other=get(op.related);if(other.id===t.id)fail('self relation');t.related=sorted([...t.related,other.id]);other.related=sorted([...other.related,t.id]);touch(other);}
  if(op.op==='inactive'||op.op==='activate')t.status=op.op==='inactive'?'inactive':'active';
  if(op.op==='merge'){
   const other=get(op.target);if(other.id===t.id)fail('self merge');touch(other);
   other.members=sorted([...other.members,...t.members]);other.aliases=sorted([...other.aliases,t.name,...t.aliases]).filter(n=>n!==other.name);
   other.related=sorted([...other.related,...t.related]).filter(x=>x!==t.id&&x!==other.id);
   t.status='merged';t.redirect=other.id;t.members=[];t.parent=null;t.related=[];
   for(const x of all.values())if(x.id!==t.id){let c=false;if(x.parent===t.id){x.parent=x.id===other.id?null:other.id;c=true;}if(x.related.includes(t.id)){x.related=sorted(x.related.map(y=>y===t.id?other.id:y)).filter(y=>y!==x.id);c=true;}if(c)touch(x);}
  }
  if(op.op==='split'){
   if(!Array.isArray(op.children)||op.children.length<2||op.children.length>16)fail('invalid split');
   const children=op.children.map(c=>{if(!c||Object.keys(c).some(k=>!['id','name','definition','members'].includes(k)))fail('invalid split child');return make(c.id,c.name,c.definition,c.members);});
   if(!unique(children.map(c=>c.id))||children.some(c=>!c.members.length)||sorted(children.flatMap(c=>c.members)).join('|')!==sorted(t.members).join('|'))fail('split must cover exactly all members');
   for(const c of children){c.parent=t.parent;all.set(c.id,c);touch(c);}
   t.status='split';t.splitInto=children.map(c=>c.id);t.members=[];t.parent=null;t.related=[];
   for(const x of all.values())if(x.id!==t.id){let c=false;if(x.parent===t.id){x.parent=null;c=true;}if(x.related.includes(t.id)){x.related=x.related.filter(y=>y!==t.id);c=true;}if(c)touch(x);}
  }
 }
 for(const t of all.values()){
  if(t.aliases.length>128||t.members.length>2048||t.related.length>128)fail('topic budget exceeded');
  const seen=new Set([t.id]);let p=t.parent;while(p){if(seen.has(p))fail('hierarchy cycle');seen.add(p);p=get(p).parent;}
  const redirects=new Set([t.id]);let r=t.redirect;while(r){if(redirects.has(r)||!all.has(r))fail('redirect cycle or missing target');redirects.add(r);r=all.get(r).redirect;}
 }
 const involved=new Set([...changed,...consulted]);
 const dependencies=sorted([...involved].flatMap(k=>previous.get(k)?.lastEvent?[previous.get(k).lastEvent]:[]));
 const affected=sorted([...involved].flatMap(k=>[...(previous.get(k)?.members??[]),...(all.get(k)?.members??[]),...(previous.get(k)?.anchors??[]),...(all.get(k)?.anchors??[])]));
 for(const k of changed){const t=all.get(k);t.lastEvent=eventId;t.history.push({eventId,op:op.op});}
 return {all,dependencies,affected};
}
export function projectTopics(view,events=[],evidenceOf){
 const objects=topicObjects(view);let all=new Map();const accepted=new Set(),invalid=[];
 for(const e of [...events].sort((a,b)=>a.sequence-b.sequence||a.eventId.localeCompare(b.eventId))){try{
  if(e.sourcesValid===false||!Array.isArray(e.memberRefs)||e.memberRefs.some(r=>!objects.has(r.id)||topicMemberRevision(objects.get(r.id))!==r.revision))fail('member evidence changed');
  const next=applyTopicOperation(all,e.operation,e.eventId,objects);
  if(evidenceOf){const expected=sorted(next.affected.flatMap(k=>evidenceOf(objects.get(k))).map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));const actual=sorted((e.sourceRefs??[]).map(r=>JSON.stringify([r.sourceId,r.sourceVersion])));if(!expected.length||JSON.stringify(expected)!==JSON.stringify(actual))fail('source references changed');}
  if(JSON.stringify(next.dependencies)!==JSON.stringify(e.dependencies)||next.dependencies.some(d=>!accepted.has(d))||JSON.stringify(next.affected)!==JSON.stringify(e.memberRefs.map(r=>r.id)))fail('operation dependency changed');
  all=next.all;accepted.add(e.eventId);
 }catch{invalid.push(e.eventId);}}
 const rows=[...all.values()].map(t=>({...t,children:[...all.values()].filter(x=>x.parent===t.id).map(x=>x.id).sort(),turns:sorted([...t.members,...t.anchors].flatMap(k=>{const o=objects.get(k);return [o?.quoteTurn,...(o?.turns??[])].filter(Number.isInteger);})).sort((a,b)=>a-b),revision:digest(t)})).sort((a,b)=>a.id.localeCompare(b.id));
 return {rows,all,invalid};
}

// Recheck a topic projection against a narrower authorized view before making it a retrieval entry.
export function visibleTopics(view,rows){
 const objects=topicObjects(view);let current=(rows??[]).filter(t=>t.members.concat(t.anchors).every(id=>objects.has(id)));
 for(;;){const ids=new Set(current.map(t=>t.id));const next=current.filter(t=>[t.parent,t.redirect,...t.related,...t.splitInto,...t.children].filter(Boolean).every(id=>ids.has(id)));if(next.length===current.length)return next;current=next;}
}
