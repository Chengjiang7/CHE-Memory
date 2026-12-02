// [V6 ARCH-NOTE] 认知控制记录的底层编码与来源身份。上层专题、身份、组织事件通过该协议持久化；具体语义在 tiered-ledger 与 semantic-projection 重放验证。
// Authoritative, append-only operator decisions. These records describe what an
// authorized operator decided, NOT new historical facts or model certainty.
import {createHash} from 'node:crypto';
import {issue} from '../storage/fsio.mjs';
import {refKey} from '../storage/ledger.mjs';
import {sourceKey} from '../storage/state.mjs';
export const CONTROL_CLASS='che.cognition.control';
export const CONTROL_PREFIX='cognition-control:';
export const controlKey=(subject,scope,eventId)=>CONTROL_PREFIX+createHash('sha256').update(JSON.stringify([subject,scope,eventId])).digest('hex');
export const sourceIdentity=r=>JSON.stringify([r.sourceId,r.sourceVersion]);
const kinds=new Set(['identity_review','intent_presented','intent_defer','claim_review','source_presented','semantic_topic','semantic_identity','semantic_organization']);
export function controlEntry(r){return r?.payload?.kind==='referent'&&r.payload.class===CONTROL_CLASS?{...r.payload.attributes,sequence:r.commitSequence,sourceRefs:r.sourceRefs}:null;}
const bad=msg=>{throw issue('ADMISSION_REJECTED','cognition.control',msg);};
const liveBinding=(store,record,ref)=>{const b=store.state.sources.get(sourceKey(ref,record.subjectId,record.scope.memoryScopeId));return b&&!b.deletedBy&&!store.state.deletedIds.has(b.result.ref.id)?b:undefined;};
const str=s=>typeof s==='string'&&s.length>0&&s.length<=1024;
function getRevision(store,r,scope){
 if(!str(r))return null;const colon=r.lastIndexOf(':');if(colon<1)return null;
 const p=store.state.projections.get(r.slice(0,colon)),index=Number(r.slice(colon+1));
 if(!p||String(index)!==r.slice(colon+1)||!Number.isSafeInteger(index)||index<0||p.projection.subjectId!==scope.subjectId||p.projection.scopeId!==scope.memoryScopeId||store.projectionFreshness(p)!=='fresh')return null;
 const o=p.projection.payload?.memories?.[index]?.object;return o?.id?o:null;
}
export function validateControl(store,record,prev,execution){
 const privilege=store.checked(execution,record.scope,'apply',true);if(!privilege.admin)bad('owner authority required');
 const a=controlEntry(record);if(!a||prev||record.ref.version!==1||record.world!=='internal'||!str(a.eventId)||record.ref.id!==controlKey(record.subjectId,record.scope.memoryScopeId,a.eventId)||record.payload.displayNames?.length!==0||record.payload.stableEntityId!==record.ref.id||!kinds.has(a.kind)||!str(a.reason))bad('invalid immutable control event');
 if(!Number.isSafeInteger(a.cut)||a.cut!==store.state.sequence)bad('catalog cut changed; review again');
 if(!Number.isFinite(Date.parse(a.at)))bad('invalid observation time');
 const fields={semantic_organization:['eventId','kind','reason','cut','at','operation','memberRefs','dependencies'],semantic_identity:['eventId','kind','reason','cut','at','operation','memberRefs','dependencies'],semantic_topic:['eventId','kind','reason','cut','at','operation','memberRefs','dependencies','reviewBasis'],source_presented:['eventId','kind','reason','cut','at','sourceId','sourceVersion','start','end','quote','day'],identity_review:['eventId','kind','reason','cut','at','fromRevision','toRevision','linkKind','decision'],intent_presented:['eventId','kind','reason','cut','at','revision'],intent_defer:['eventId','kind','reason','cut','at','revision','until'],claim_review:['eventId','kind','reason','cut','at','revision','claimId','decision']};
 if(Object.keys(record.payload.attributes).some(k=>!fields[a.kind].includes(k)))bad('unexpected control attribute');
 if(a.kind==='semantic_topic'||a.kind==='semantic_identity'||a.kind==='semantic_organization'){
  if(!a.operation||typeof a.operation!=='object'||Array.isArray(a.operation)||JSON.stringify(a.operation).length>24000||!Array.isArray(a.memberRefs)||!a.memberRefs.length||a.memberRefs.length>4096||a.memberRefs.some(r=>!r||typeof r.id!=='string'||!/^o[1-9]\d*$/u.test(r.id)||typeof r.revision!=='string'||!/^[a-f0-9]{64}$/u.test(r.revision)||Object.keys(r).some(k=>!['id','revision','anchor','meaning','rawRevision','recordCommit'].includes(k))||!(r.anchor===null||/^knowledge:[a-f0-9]{64}$/u.test(r.anchor??''))||!/^[a-f0-9]{64}$/u.test(r.meaning??'')||!/^[a-f0-9]{64}$/u.test(r.rawRevision??'')||!(Number.isSafeInteger(r.recordCommit)&&r.recordCommit>0))||new Set(a.memberRefs.map(r=>r.id)).size!==a.memberRefs.length||!Array.isArray(a.dependencies)||a.dependencies.length>4096||a.dependencies.some(x=>!str(x))||!record.sourceRefs.length)bad('invalid semantic topic event');
  if(a.kind==='semantic_topic'&&a.reviewBasis!==undefined&&(a.reason!=='Dreaming evidence-bound organization'||!a.reviewBasis||typeof a.reviewBasis!=='object'||Array.isArray(a.reviewBasis)||Object.keys(a.reviewBasis).length>4096||Object.entries(a.reviewBasis).some(([id,b])=>!/^topic:[A-Za-z0-9_-]{1,80}$/.test(id)||!b||Object.keys(b).length!==2||!/^([a-f0-9]{64})$/.test(b.revision??'')||!/^([a-f0-9]{64})$/.test(b.dependency??''))))bad('invalid topic review basis');
  if(a.kind==='semantic_organization'&&(!['experience','identity_candidate','group','checkpoint','relation_candidate','relation_review','note_context','note_branch'].includes(a.operation.type)||typeof a.operation.id!=='string'||a.dependencies.length))bad('invalid organization operation');
  if(a.kind==='semantic_identity'){
   const op=a.operation, plain=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).every(k=>keys.includes(k)), text=(x,min,max)=>typeof x==='string'&&x.length>=min&&x.length<=max&&x.normalize('NFKC').trim()===x&&!/[〔〕\u0000-\u001f\u007f]/u.test(x);
   if(!plain(op,['surface','identities'])||!text(op.surface,2,32)||!Array.isArray(op.identities)||!op.identities.length||op.identities.length>64||a.dependencies.length)bad('invalid identity operation');
   const ids=new Set(),labels=new Set(),members=new Set();
   for(const g of op.identities){if(!plain(g,['id','label','members'])||typeof g.id!=='string'||!/^[-_A-Za-z0-9]{1,60}$/u.test(g.id)||ids.has(g.id)||!text(g.label,1,40)||labels.has(g.label)||!Array.isArray(g.members)||!g.members.length||g.members.length>128)bad('invalid identity group');ids.add(g.id);labels.add(g.label);for(const m of g.members){if(typeof m!=='string'||!/^o[1-9]\d*$/u.test(m)||members.has(m))bad('invalid identity member');members.add(m);}}
   if(members.size!==a.memberRefs.length||a.memberRefs.some(r=>!members.has(r.id)))bad('identity member evidence mismatch');
  }
  for(const ref of record.sourceRefs){const b=liveBinding(store,record,ref);const r=b&&store.state.records.get(refKey(b.result.ref));if(!r||!store.canReadRecord(r,execution,record.scope)||!store.state.bodies.has(refKey(b.result.ref))||!Number.isFinite(Date.parse(b.occurredAt??b.receivedAt))||Date.parse(b.occurredAt??b.receivedAt)>Date.parse(a.at))bad('topic source unavailable at event time');}
  return;
 }
 if(a.kind==='source_presented'){
  if(!str(a.sourceId)||!str(a.sourceVersion)||!str(a.quote)||!/^\d{4}-\d{2}-\d{2}$/.test(a.day)||!Number.isSafeInteger(a.start)||!Number.isSafeInteger(a.end)||a.start<0||a.end<=a.start||record.sourceRefs.length!==1||sourceIdentity(record.sourceRefs[0])!==sourceIdentity(a))bad('invalid source occurrence');
  const b=liveBinding(store,record,a);
  const r=b&&store.state.records.get(refKey(b.result.ref)),text=b&&store.state.bodies.get(refKey(b.result.ref))?.toString('utf8');
  if(!r||!store.canReadRecord(r,execution,record.scope)||r.payload.speakerId!==record.subjectId||!Number.isFinite(Date.parse(b.occurredAt??b.receivedAt))||Date.parse(b.occurredAt??b.receivedAt)>Date.parse(a.at)||typeof text!=='string'||text.slice(a.start,a.end)!==a.quote)bad('source occurrence unavailable');
  return;
 }
 const revs=a.kind==='identity_review'?[a.fromRevision,a.toRevision]:[a.revision];const objects=revs.map(r=>getRevision(store,r,record.scope));if(objects.some(o=>!o))bad('revision unavailable');
 if(a.kind==='identity_review'){
  const [from,to]=objects;if(from.id===to.id||!['accept','reject'].includes(a.decision)||!['merge','split','relate','replacement_proposal'].includes(a.linkKind))bad('invalid identity review');
  const match=(a.linkKind==='replacement_proposal'?to.replacements:to.lineage)?.some(p=>p.id===from.id&&p.revision===a.fromRevision);
  if(!match||a.linkKind!=='replacement_proposal'&&to.operation!==a.linkKind)bad('identity proposal not found');
 }else if(a.kind==='claim_review'){
  if(!['contest','retain'].includes(a.decision)||!objects[0].claims?.some(c=>c.id===a.claimId))bad('claim unavailable');
 }else{
  if(objects[0].status!=='pending'||!objects[0].claims?.length||!['commitment','goal','event'].includes(objects[0].kind))bad('not a supported pending intention');
  if(a.kind==='intent_defer'&&(!Number.isFinite(Date.parse(a.until))||Date.parse(a.until)<=Date.parse(a.at)))bad('invalid defer time');
 }
 const expected=new Set(objects.flatMap(o=>o.sourceRefs??[]).map(sourceIdentity));const actual=new Set(record.sourceRefs.map(sourceIdentity));if(expected.size!==actual.size||[...expected].some(k=>!actual.has(k)))bad('control must cite all affected source identities');
 for(const ref of record.sourceRefs){const b=liveBinding(store,record,ref);const r=b&&store.state.records.get(refKey(b.result.ref));if(!r||!store.canReadRecord(r,execution,record.scope)||!Number.isFinite(Date.parse(b.occurredAt??b.receivedAt))||Date.parse(b.occurredAt??b.receivedAt)>Date.parse(a.at))bad('control source unavailable at event time');}
}
