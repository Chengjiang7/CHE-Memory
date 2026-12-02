// [V6 ARCH-NOTE] 创作分支及版本图的业务逻辑。分叉固定父版本、合并显式选择；不等于整个 FileStore 的物理代次分叉。需与 branch-retrieval、knowledge-query 的范围投影保持一致。
// Branches are evidence-bound views within ONE authorized scope. No source copies or new grants.
import {createHash} from 'node:crypto';
import {topicObjects} from './topics.mjs';
const token=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(s);
const key=(w,b)=>`branch:${w}:${b}`;
const sorted=a=>[...new Set(a)].sort();
const fail=m=>{throw Error('note branch: '+m);};
const ids=a=>Array.isArray(a)&&a.length<=4096&&new Set(a).size===a.length&&a.every(x=>typeof x==='string'&&/^o[1-9]\d*$/.test(x));
const turns=(objects,members)=>[...new Set(members.flatMap(id=>[objects.get(id)?.quoteTurn,...(objects.get(id)?.turns??[])])).values()].filter(Number.isSafeInteger).sort((a,b)=>a-b);
function rootOf(objects,id){const seen=new Set();while(objects.get(id)?.versionOf){if(seen.has(id))fail('cyclic object history');seen.add(id);id=objects.get(id).versionOf;}return id;}
export function validateNoteBranch(view,op,branches=view.noteBranches??[]){
 const objects=topicObjects(view),byId=new Map(branches.map(b=>[b.id,b]));
 if(!op||op.type!=='note_branch'||!token(op.id)||!token(op.world)||!token(op.branch)||!['fork','merge','exclude'].includes(op.action))fail('invalid operation');
 const fields=['type','id','world','branch','action',...(op.action==='fork'?['source','sourceHead']:op.action==='merge'?['source','sourceHead','targetHead','members','remove']:['targetHead','members'])];
 if(Object.keys(op).some(k=>!fields.includes(k)))fail('unexpected operation field');
 const target=byId.get(key(op.world,op.branch)),source=byId.get(key(op.world,op.source));let affected=[];
 if(op.action!=='exclude'&&source?.head!==op.sourceHead||op.action!=='fork'&&target?.head!==op.targetHead)fail('branch head changed or unavailable');
 if(op.action==='fork'){
  if(!token(op.source)||target||!source||!source.members.length)fail('fork requires a new branch and existing nonempty parent');
  affected=source.members;
 }else if(op.action==='merge'){
  if(!target||!source||!token(op.source)||source.id===target.id||!ids(op.members)||!op.members.length||!ids(op.remove??[]))fail('invalid merge');
  const remove=op.remove??[];
  if(op.members.some(k=>!source.members.includes(k))||remove.some(k=>!target.members.includes(k)||op.members.includes(k)))fail('merge member unavailable');
  // A divergent revision needs explicit resolution; the source branch is never modified.
  const kept=target.members.filter(k=>!remove.includes(k)),added=op.members.filter(k=>!kept.includes(k));
  for(const id of added)if(kept.some(k=>k!==id&&rootOf(objects,k)===rootOf(objects,id)))fail('conflicting object versions; explicitly remove the target revision');
  if(remove.some(k=>!added.some(id=>rootOf(objects,k)===rootOf(objects,id))))fail('merge removal must resolve a selected revision conflict');
  if(added.some((id,i)=>added.slice(i+1).some(k=>rootOf(objects,id)===rootOf(objects,k))))fail('multiple incoming revisions of one object');
  affected=[...op.members,...remove];
 }else{
  if(!target||!ids(op.members)||!op.members.length||op.members.some(k=>!target.members.includes(k)))fail('exclude member unavailable');affected=op.members;
 }
 affected=sorted(affected);if(!affected.length||affected.length>4096||affected.some(k=>objects.get(k)?.kind!=='note'))fail('branch evidence unavailable');
 return {objects,affected};
}
export class NoteBranches{
 constructor(view){this.objects=topicObjects(view);this.branches=new Map();this.versions=new Map();this.origin=new Map();}
 rows(){return [...this.branches.values()].sort((a,b)=>a.id.localeCompare(b.id)).map(b=>({id:b.id,world:b.world,branch:b.branch,head:b.head,forkedFrom:b.forkedFrom??null,members:sorted([...b.entries.keys()]),entries:[...b.entries.values()].sort((a,b)=>a.id.localeCompare(b.id)),turns:turns(this.objects,[...b.entries.keys()])}));}
 versionRows(){return [...this.versions.values()].sort((a,b)=>a.sequence-b.sequence||a.id.localeCompare(b.id));}
 make(w,b){const id=key(w,b);const row={id,world:w,branch:b,head:null,entries:new Map()};this.branches.set(id,row);return row;}
 commit(b,e,action,affected,sourceHead){const parents=sorted([b.head,sourceHead].filter(Boolean));const members=sorted([...b.entries.keys()]);const entries=members.map(k=>({...b.entries.get(k)}));const id=`note-version:${createHash('sha256').update(JSON.stringify([b.id,e.eventId,parents,action])).digest('hex')}`;this.versions.set(id,{id,branchId:b.id,world:b.world,branch:b.branch,sequence:e.sequence,at:e.at,action,parents,members,entries,affected:sorted(affected),turns:turns(this.objects,[...members,...affected])});b.head=id;}
 annotate(op,e){const bid=key(op.world,op.branch),b=this.branches.get(bid)??this.make(op.world,op.branch);
  for(const id of op.members){b.entries.set(id,{id,role:op.role,originBranch:bid,via:e.eventId});this.origin.set(id,bid);}
  this.commit(b,e,'classify',op.members);
 }
 apply(view,op,e){const {affected}=validateNoteBranch(view,op,this.rows());if(JSON.stringify(affected)!==JSON.stringify(e.memberRefs?.map(r=>r.id)))fail('branch membership changed');
  const source=this.branches.get(key(op.world,op.source));let b=this.branches.get(key(op.world,op.branch));
  if(op.action==='fork'){b=this.make(op.world,op.branch);b.forkedFrom={branchId:source.id,versionId:source.head};for(const [id,entry] of source.entries)b.entries.set(id,{...entry,via:e.eventId});}
  if(op.action==='merge'){for(const id of op.remove??[])b.entries.delete(id);for(const id of op.members)b.entries.set(id,{...source.entries.get(id),via:e.eventId});}
  if(op.action==='exclude')for(const id of op.members)b.entries.delete(id);
  this.commit(b,e,op.action,affected,op.action==='exclude'?null:source.head);
 }
}
