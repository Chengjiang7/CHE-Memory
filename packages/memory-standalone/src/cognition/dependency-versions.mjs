// [V6 ARCH-NOTE] 依赖版本与推断复核描述符。源版本、解释版本、上下文和显式关系/状态共同决定依赖；身份候选还依赖同表面名的新提及。
// 这里的 SHA-256 是逻辑指纹，不是 FileStore 完整性封印。所有推断、专题、演化复核的输入版本由同一索引构造；不同类型仅选择不同输入集合。
// Derived dependency versions. Source evidence and current interpretation are separate.
// Uses existing logical revision identifiers; no changes to FileStore integrity or storage.
import {createHash} from 'node:crypto';
import {topicMemberRevision,topicObjects} from './topics.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const unique=xs=>[...new Set(xs)].sort();
export function createDependencyIndex(view,{version=1}={}){
 const objects=topicObjects(view),branches=view.noteBranches??[],memberships=new Map(),neighbors=new Map(),states=new Map();
 for(const b of branches){const roles=new Map((b.entries??[]).map(e=>[e.id,e.role]));for(const id of b.members){if(!memberships.has(id))memberships.set(id,[]);memberships.get(id).push([b.id,roles.get(id)??null]);}}
 if(version>=2){for(const l of view.links??[]){if(l.gapFill||l.confidence!=='explicit')continue;for(const id of [l.from,l.to]){if(!neighbors.has(id))neighbors.set(id,[]);neighbors.get(id).push([l.id,l.from,l.to,l.rel,l.turns,l.support??[]]);}}for(const r of view.states??[]){if(!states.has(r.target))states.set(r.target,[]);states.get(r.target).push([r.id,r.op,r.rawOp,r.status,r.value,r.amount,r.date,r.state,r.quote,r.quoteTurn,r.turns,r.confidence,r.gapFill]);}}
 const stableSort=xs=>xs.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 const cache=new Map();
 const compute=id=>{const o=objects.get(id);if(!o)return {id,status:'unavailable'};
  const raw=o.sourceMemberRevision??topicMemberRevision(o),interpretation=topicMemberRevision(o);
  const contexts=(memberships.get(id)??[]).sort((a,b)=>a[0].localeCompare(b[0]));
  return {id,sourceRevision:raw,sourceEvidenceRevision:view.sourceDependencyVersions?.get(id)??null,interpretationRevision:interpretation,contexts,lifecycle:[o.versionOf??null,o.effectiveStatus??o.status??null,!!o.closed,!!o.superseded,o.closedBy??null],identityUncertain:!!o.identityUncertain,identityBindings:(o.identityBindings??[]).map(x=>[x.surface,x.id]).sort(),status:'available',...(version>=2?{relations:stableSort(neighbors.get(id)??[]),states:stableSort(states.get(id)??[])}:{})};
 };
 return ids=>unique(ids).map(id=>{if(!cache.has(id))cache.set(id,compute(id));return cache.get(id);});
}
export function dependencyVersions(view,ids,opts){return createDependencyIndex(view,opts)(ids);}
export function dependencyVersion(view,ids,opts){return digest(dependencyVersions(view,ids,opts));}
export const CURRENT_DEPENDENCY_SCHEMA=2;
export const inferenceTypes=new Set(['experience','relation_candidate','identity_candidate']);
const normalize=x=>String(x??'').normalize('NFKC').trim();
export const objectSurfaces=o=>[o?.subject,o?.from,o?.to,...(o?.participants??[]).map(p=>p.entity)].map(normalize).filter(Boolean);
const generic=new Set(['用户','我','我们','助手','朋友','同事','他','她','它','未知','大家','家里','家人','自己','别人','对方']);
// One typed input-set resolver. Related names are discovery inputs, not proof.
// Keep required support, counterexamples and newly discovered context distinct.
export function createDependencyInputIndex(view){
 const objects=topicObjects(view),byName=new Map();for(const o of objects.values())for(const n of objectSurfaces(o)){if(!byName.has(n))byName.set(n,[]);byName.get(n).push(o.id);}
 return ({members=[],counterexamples=[],surfaces=[],expandMemberSurfaces=false}={})=>{const required=unique(members),negative=unique(counterexamples),names=new Set([...surfaces.map(normalize),...(expandMemberSurfaces?required.flatMap(id=>objectSurfaces(objects.get(id))):[])].filter(n=>n&&!generic.has(n)));
 const excluded=new Set([...required,...negative]);const context=unique([...names].flatMap(n=>byName.get(n)??[])).filter(id=>!excluded.has(id));
 return {required,counterexamples:negative,context,ids:unique([...required,...negative,...context])};};
}
export function dependencyInputSet(view,opts){return createDependencyInputIndex(view)(opts);}
export function inferenceInputs(view,op,ids){const negative=unique(op.counterexamples??[]),required=unique(ids.filter(id=>!negative.includes(id)));if(op.type!=='identity_candidate')return {required,counterexamples:negative,context:[],ids:unique([...required,...negative])};return dependencyInputSet(view,{members:required,counterexamples:negative,surfaces:[op.surface]});}
export function inferenceDependency(view,op,ids){
 // Identity proposals also depend on newly discovered occurrences of their surface.
 ids=inferenceInputs(view,op,ids).ids;
 // A candidate's own accepted edge is an output, not its input.
 if(op.type==='relation_candidate')view={...view,links:(view.links??[]).filter(l=>l.via!=='owner_relation_review'&&l.id!=='relcand:'+op.id.replace(/^relcand:/,''))};
 return dependencyVersion(view,ids,{version:op.dependencySchema??(op.dependencyVersion===undefined?CURRENT_DEPENDENCY_SCHEMA:1)});
}
export function stampInference(read,op,affected){if(!inferenceTypes.has(op.type))return op;
 const view=op.type==='identity_candidate'?read.rawView:read.view;
 const prior=op.type==='relation_candidate'?(read.view.relationCandidates??[]).find(r=>r.id==='relcand:'+op.id):null;
 return {...op,dependencySchema:CURRENT_DEPENDENCY_SCHEMA,dependencyVersion:inferenceDependency(view,{...op,dependencySchema:CURRENT_DEPENDENCY_SCHEMA},affected),...(prior?.reviewReason&&prior.status==='pending'?{revises:prior.revision}:{})};
}
export function isStaleInference(view,op,ids){return op.dependencyVersion!==undefined&&op.dependencyVersion!==inferenceDependency(view,op,ids);}
export function inferenceMetadataValid(op){return (op.dependencySchema===undefined&&op.dependencyVersion===undefined)||(op.dependencySchema===CURRENT_DEPENDENCY_SCHEMA&&/^[a-f0-9]{64}$/.test(op.dependencyVersion??''));}
// One descriptor for all inference types. The scheduler chooses a bounded
// single revision or a multipart revalidation; no evidence list is truncated.
export function inferenceReviewDescriptors(read){
 const raw=topicObjects(read.rawView??read.view),out=[];
 const add=(kind,row,op,ids,reason)=>{const inputSet=inferenceInputs(kind==='identity_candidate'?read.rawView:read.view,op,ids);ids=inputSet.ids;const objects=ids.map(id=>raw.get(id));if(!objects.length||objects.some(o=>!o))return;
  const revision=inferenceDependency(kind==='identity_candidate'?read.rawView:read.view,op,ids),fingerprint=digest(['inference-review/v1',kind,row.id,row.revision,revision]);
  out.push({kind,row,op,ids,inputSet,objects,revision,fingerprint,reason});};
 for(const e of read.view.experiences??[]){if(e.status!=='needs_review')continue;const op={type:'experience',id:e.id.replace(/^exp:/,''),subject:e.subject,situation:e.situation,lesson:e.lesson,conditions:e.conditions,exceptions:e.exceptions,members:e.members,counterexamples:e.counterexamples};add('experience',e,op,[...e.members,...(e.counterexamples??[])],e.reviewReason??'dependency_changed');}
 for(const [kind,rows,prefix] of [['relation_candidate',read.view.relationCandidates??[],'relcand:'],['identity_candidate',read.view.identityCandidates??[],'candidate:']])for(const row of rows){if(row.status!=='pending'||!row.reviewReason)continue;
  const op={type:kind,id:row.id.slice(prefix.length),...(kind==='relation_candidate'?{from:row.from,to:row.to,rel:row.rel,support:row.support,reason:row.reason}:{surface:row.surface,identities:row.identities})};
  const ids=kind==='relation_candidate'?[row.from,row.to,...row.support]:row.identities.flatMap(g=>g.members);
  add(kind,row,op,ids,row.reviewReason);
 }
 return out.sort((a,b)=>a.fingerprint.localeCompare(b.fingerprint));
}
