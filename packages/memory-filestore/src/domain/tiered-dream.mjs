// Private, Ledger-native materialized memory. No alternate authoritative store.
import {createHash} from 'node:crypto';
import {issue} from '../storage/fsio.mjs';
import {refKey} from '../storage/ledger.mjs';
import {headVersion,sourceKey} from '../storage/state.mjs';
export const TIERED_CLASS='che.memory.tiered-dream';
export const TIERED_PREFIX='tiered-dream:';
const hash=x=>createHash('sha256').update(x).digest('hex');
export const tieredId=(subject,scope,key)=>TIERED_PREFIX+hash(JSON.stringify([subject,scope,key]));
export const tieredTurnId=ref=>parseInt(hash(JSON.stringify([ref.sourceId,ref.sourceVersion])).slice(0,13),16)+1;
export const tieredAttributes=r=>r?.payload?.class===TIERED_CLASS?r.payload.attributes:null;
const fail=msg=>{throw issue('ADMISSION_REJECTED','tiered-dream.ledger',msg);};
// Shared source resolution without decoding body text when only availability/time is needed.
export function tieredSourceMetadata(state,subject,scope,ref){
 const binding=state.sources.get(sourceKey(ref,subject,scope));
 if(!binding||binding.deletedBy||state.deletedIds.has(binding.result.ref.id)||state.deleted.has(refKey(binding.result.ref))||ref.contentHash!==binding.source.contentHash)return null;
 const rec=state.records.get(refKey(binding.result.ref)),body=state.bodies.get(refKey(binding.result.ref));
 if(!rec||!body)return null;
 const role=rec.payload.speakerId===subject?'user':rec.payload.speakerId==='assistant'?'assistant':null;if(!role)return null;
 return {binding,role,body,time:binding.occurredAt??binding.receivedAt};
}
export function tieredSource(state,subject,scope,ref){
 const source=tieredSourceMetadata(state,subject,scope,ref);
 if(!source)return null;const {body,...metadata}=source;return {...metadata,text:body.toString('utf8')};
}
export function tieredReadable(state,record,at){
 const a=tieredAttributes(record);if(!a||!a.active||!['daily','archive'].includes(a.tier)||headVersion(state,record.ref.id)!==record.ref.version||!record.sourceRefs.length)return false;
 // Caller also verifies scope and authorization.
 const limit=at===undefined?Date.now():Date.parse(at);
 return record.sourceRefs.every(ref=>{const src=tieredSource(state,record.subjectId,record.scope.memoryScopeId,ref);return src&&Number.isFinite(Date.parse(src.time))&&Date.parse(src.time)<=limit;});
}
export function tieredText(record){
 const a=tieredAttributes(record);if(!a?.active||!a.entry)return '';
 const e=a.entry;const title=`${e.entity}/${e.topic}`;
 return a.tier==='daily'?`${e.day} | ${title} | ${e.text}`:a.tier==='archive'?`${e.minDay}~${e.maxDay} | ${title} | ${e.status} | ${e.summary}\n${e.evolution.map(s=>`${s.day} ${s.status} ${s.text}`).join('\n')}`:'';
}
const dayOk=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString().slice(0,10)===s;
function dayOf(time,zone){const p=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(time));const get=t=>p.find(x=>x.type===t).value;return `${get('year')}-${get('month')}-${get('day')}`;}
export function validateTieredRecord(store,record,prev,execution){
 const privilege=store.checked(execution,record.scope,'apply',true);if(!privilege.admin)fail('owner authority required');
 const a=tieredAttributes(record),scope=record.scope.memoryScopeId,subject=record.subjectId;
 if(!a||a.schema!=='che.tiered-dream.ledger/v1'||typeof a.key!=='string'||record.ref.id!==tieredId(subject,scope,a.key)||record.world!=='internal'||record.payload.stableEntityId!==record.ref.id||record.payload.displayNames.length!==0||!['meta','day','daily','archive'].includes(a.tier)||typeof a.active!=='boolean'||(prev&&tieredAttributes(prev)?.tier!==a.tier))fail('invalid tiered record envelope');
 if(a.tier==='meta'||a.tier==='day'){
  if(record.sourceRefs.length||a.entry!==undefined||!a.active||!a.value||typeof a.value!=='object'||(a.tier==='day'&&!dayOk(a.key.slice(4))))fail('invalid tiered checkpoint');return;
 }
 if(!a.active){if(!prev||record.sourceRefs.length||a.entry!==undefined)fail('invalid tiered retirement');return;}
 const e=a.entry;if(!e||typeof e.id!=='string'||a.key!==`${a.tier}:${e.id}`||typeof e.entity!=='string'||typeof e.topic!=='string'||!['user','assistant'].includes(e.sourceRole)||!Array.isArray(e.turns)||!e.turns.length||typeof a.timeZone!=='string')fail('invalid memory object');
 const sources=new Map();for(const ref of record.sourceRefs){const src=tieredSource(store.state,subject,scope,ref);if(!src)fail('source unavailable or not recognized participant evidence');const id=tieredTurnId(ref);if(sources.has(id))fail('duplicate source');sources.set(id,src);}
 if(sources.size!==new Set(e.turns).size||e.turns.some(t=>!sources.has(t)))fail('source set mismatch');
 const verify=(x,day)=>{if(!dayOk(day)||typeof x.text!=='string'||!x.text.trim()||!Array.isArray(x.turns)||!x.turns.length||x.turns.some(t=>!sources.has(t)||dayOf(sources.get(t).time,a.timeZone)!==day)||!x.turns.includes(x.quoteTurn))fail('invalid daily/evolution provenance');if(x.recordedAt!==undefined&&Date.parse(x.recordedAt)!==Math.max(...x.turns.map(t=>Date.parse(sources.get(t).time))))fail('invalid recorded time');const q=x.quoteSpan,src=sources.get(x.quoteTurn);if(src.role!==x.sourceRole||src.role==='assistant'&&(x.origin?.kind??e.kind)!=='commitment')fail('invalid quote speaker');if(!q||!Number.isSafeInteger(q.start)||!Number.isSafeInteger(q.end)||q.start<0||q.end<=q.start||q.end>src.text.length||hash(src.text.slice(q.start,q.end))!==q.hash)fail('invalid quote span');if(x.intent!==undefined){const v=x.intent,t=src.text.slice(q.start,q.end);if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['state','timing','trigger'].includes(k))||!['open','completed','cancelled','rescheduled','conflict','unknown','historical'].includes(v.state)||typeof v.timing!=='string'||typeof v.trigger!=='string'||v.timing.length>128||v.trigger.length>256||!t.includes(v.timing)||!t.includes(v.trigger))fail('invalid intent provenance');}};
 if(a.tier==='daily'){verify(e,e.day);}else{
  if(typeof e.summary!=='string'||!e.summary.trim()||!Array.isArray(e.evolution)||!e.evolution.length)fail('invalid archive');
  for(const x of e.evolution)verify(x,x.day);
  const union=new Set(e.evolution.flatMap(x=>x.turns));if(union.size!==sources.size||[...union].some(t=>!sources.has(t)))fail('archive evidence set mismatch');
 }
}
