import {closureHint} from './lifecycle-cue.mjs';
import {solarToLunarUtc} from './calendar-v53.mjs';
import {parseTemporal,dateMatches} from './temporal-parser.mjs';
import { termFrequencies } from '../../../memory-filestore/src/index/tokenizer.mjs';
import { fitText } from '../../../memory-filestore/src/recall/budget.mjs';
const DAY=86400000;
const dateKey=ms=>new Date(ms).toISOString().slice(0,10);
const parseDay=s=>Date.parse(s+'T00:00:00Z');
const shift=(day,n)=>dateKey(parseDay(day)+n*DAY);
const formatters=new Map();
const norm=s=>String(s).normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase();
export function localDay(iso,zone='Asia/Shanghai'){
 if(!iso||!Number.isFinite(Date.parse(iso)))return;
 try {if(!formatters.has(zone)){if(formatters.size>=32)formatters.clear();formatters.set(zone,new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}));}const parts=formatters.get(zone).formatToParts(new Date(iso));const part=k=>parts.find(p=>p.type===k)?.value;return `${part('year')}-${part('month')}-${part('day')}`;}catch{return;}
}
const commitment=/(?:约好|约定|预约|答应|说好|提醒|别忘|到期|截止|计划|安排|准备|要去|得去|要办|要交|要考|要见|去|生日|纪念日|复查|体检|面试|考试|出差|值班|开会|聚餐|交付|缴费|提交)/u;
const uncertain=/(?:可能|也许|如果|假如|不确定|听说|据说|是不是|是否|能不能|要不要|吗[。！]?\s*$|[?？])/u;
const change=/(?:改成|改到|改为|改用|推迟|延后|提前|更正|纠正|取消|不去了|不办了|作废|不算|改口|之前说错)/u;
const cancel=/(?:取消|不去了|不办了|作废|不算|不再(?:去|值班|开会|安排)|不(?:去|办|交|考|见|参加|值班|开会)|没(?:有)?(?:去|办|参加))/u;
const indirect=/(?:他说|她说|别人说|转述|例如|比如|示例|假设|引用)/u;
function lunarParts(day){return solarToLunarUtc(day)??{};}
/** Compatibility review view; the date, recurrence and source span are from the shared parser. */
export function temporalSignals(text,occurredAt,zone){
 const base=localDay(occurredAt,zone);if(!base)return [];
 const result=[];
 for(const r of parseTemporal(text,base)){
  if(r.invalid||r.ambiguous||r.uncertain||r.contextOnly)continue;
  const sentence=String(text).slice(...r.clauseSpan).trim();
  if(!r.hasAction&&!commitment.test(sentence)&&!change.test(sentence))continue;
  // An isolated weekday in a date-of-speaking clause is context, not a plan.
  const prior=String(text).slice(r.clauseSpan[0],r.span[0]);if(/(?:今天|今日|昨天)(?:是|为)\s*$/u.test(prior))continue;
  const status=r.negated||r.completed||closureHint(sentence)==='terminal'||(cancel.test(sentence)&&closureHint(sentence)!=='uncertain'&&!/(?:没有|还没|暂未|并未|未曾|不打算)\s*(?:取消|作废)/u.test(sentence))?'cancel_candidate':change.test(sentence)?'change_candidate':'event_candidate';
  const role=status==='cancel_candidate'?'cancelled':r.roleHint;
  const recurrence=r.recurrence;
  
  result.push({kind:recurrence?.kind??'date',day:recurrence?.kind==='monthly'?String(recurrence.day):r.targetDate,...(recurrence??{}),expression:r.rawText,text:sentence,status,role,temporal:r});
 }
 return result.slice(0,32);
}
export function dueOn(signal,day){if(!day||signal.role==='previous'||signal.role==='cancelled'||signal.status==='cancel_candidate')return false;if(signal.temporal)return dateMatches(signal.temporal,day);if(signal.kind==='lunarAnnual'){const l=lunarParts(day);return l.month===signal.lunarMonth&&l.day===signal.lunarDay&&l.leap===signal.lunarLeap;}return signal.kind==='weekly'?new Date(parseDay(day)).getUTCDay()===signal.weekday:signal.kind==='monthly'?+day.slice(8)===+signal.day:signal.day===day;}
/** Conservative explicit structured assignment candidate. No model-free replacement or identity inference. */
export function slotSignals(text){
 const result=[];
 for(const s of String(text).match(/[^。！？!?；;\n]+[。！？!?；;]?/gu)??[]){
  if(uncertain.test(s)||indirect.test(s)||/(?:不是|并非|没有|不再)/u.test(s))continue;
  const m=s.match(/^\s*([\p{L}\p{N}_-]{1,32})的([\p{L}\p{N}_-]{1,24}?)(?:已经)?(改成|改为|改到|更改为|设为|确定为|是|为|取消)(?:\s*[：:]?\s*)([^。！？!?；;\n]{0,100})[。！]?\s*$/u);
  if(!m){
   // Without an explicit attribute do not guess an authoritative slot. Preserve an unresolved candidate for AI review.
   const unresolved=s.match(/^\s*([\p{L}\p{N}_-]{1,32}?)(?:改用|改成|换成|改为)([^。！？!?；;\n]{1,100})[。！]?\s*$/u);
   if(unresolved&&!['我','你','他','她','我们'].includes(unresolved[1]))result.push({subject:norm(unresolved[1]),attribute:null,value:unresolved[2].trim(),key:JSON.stringify([norm(unresolved[1]),null]),status:'unresolved_attribute_candidate',text:s.trim()});
   continue;
  }
  if(!m[4].trim()&&m[3]!=='取消')continue;
  const subject=norm(m[1]),attribute=norm(m[2]);
  if(!subject||!attribute||['我','你','他','她','它','他们','我们','他们的'].includes(subject))continue;
  result.push({subject,attribute,value:m[4].trim(),key:JSON.stringify([subject,attribute]),status:m[3]==='取消'?'cancel_candidate':change.test(m[3])?'change_candidate':'assignment_candidate',text:s.trim()});
 }
 return result.slice(0,16);
}
/** Exact evidence anchor uses Unicode code point offsets, not UTF-16 indexes. */
export function quoteAnchor(text,quote){const start=String(text).indexOf(quote);if(start<0||!quote)return;return {start:Array.from(String(text).slice(0,start)).length,end:Array.from(String(text).slice(0,start)+quote).length};}
/** Query-focused contiguous passage. A display excerpt, never an original replacement. */
export function focusPassage(text,query,maxBytes=420){
 const chars=Array.from(String(text));if(Buffer.byteLength(text)<=maxBytes)return text;
 const terms=[...termFrequencies(String(query)).tf.keys()];if(!terms.length)return fitText(text,maxBytes).text;
 const span=Math.max(1,Math.min(4000,maxBytes)),step=Math.max(1,Math.floor(maxBytes/8));let best={score:-1,text:''};
 for(let start=0;start<chars.length;start+=step){const slice=fitText(chars.slice(start,start+span).join(''),maxBytes).text;const tf=termFrequencies(slice).tf;const score=terms.reduce((n,t)=>n+Number(tf.has(t)),0);if(score>best.score)best={score,text:slice};if(start+Array.from(slice).length>=chars.length)break;}
 return best.text;
}
/** Derived index stores only source references and candidate descriptors; never grants read authority. */
export class SignalIndex{
 constructor(){this.byDate=new Map();this.bySlot=new Map();this.byEntry=new Map();this.recent=new Map();this.zones=new Map();}
 add(key,entry,text){this.remove(key);const time=entry.binding.occurredAt,zone=entry.binding.sourceTimeZone;const day=localDay(time,zone);const dateKeys=new Set(),slotKeys=new Set();const slots=slotSignals(text),dates=temporalSignals(text,time,zone);
  const put=(map,k)=>{if(!map.has(k))map.set(k,new Set());map.get(k).add(key);};
  for(const s of dates){if(s.role==='previous'||s.role==='cancelled'||s.status==='cancel_candidate')continue;const k=s.kind==='weekly'?'w:'+s.weekday:s.kind==='monthly'?'m:'+s.day:s.kind==='lunarAnnual'?`l:${s.lunarMonth}:${s.lunarDay}:${s.lunarLeap}`:s.kind==='solarAnnual'?`a:${s.month}:${s.day}`:s.kind==='monthlyEnd'?'me':'d:'+s.day;dateKeys.add(k);put(this.byDate,k);if(s.temporal?.kind==='weekend'&&s.temporal.rangeEnd){const end='d:'+s.temporal.rangeEnd;dateKeys.add(end);put(this.byDate,end);}}
  for(const s of slots){slotKeys.add(s.key);put(this.bySlot,s.key);}
  if(day)put(this.recent,day);
  const zoneKey=zone??'Asia/Shanghai';this.zones.set(zoneKey,(this.zones.get(zoneKey)??0)+1);
  this.byEntry.set(key,{entry,dateKeys,slotKeys,day,dates,slots,zoneKey});
 }
 remove(key){const old=this.byEntry.get(key);if(!old)return;for(const [map,keys] of [[this.byDate,old.dateKeys],[this.bySlot,old.slotKeys],[this.recent,old.day?[old.day]:[]]])for(const k of keys){const set=map.get(k);set?.delete(key);if(set?.size===0)map.delete(k);}this.byEntry.delete(key);const count=(this.zones.get(old.zoneKey)??1)-1;if(count>0)this.zones.set(old.zoneKey,count);else this.zones.delete(old.zoneKey);}
 due(day){const l=lunarParts(day);return [...new Set([...(this.byDate.get(`l:${l.month}:${l.day}:${l.leap}`)??[]),...(this.byDate.get('a:'+(+day.slice(5,7))+':'+(+day.slice(8)))??[]),...((+shift(day,1).slice(8)===1)?(this.byDate.get('me')??[]):[]),...(this.byDate.get('d:'+day)??[]),...(this.byDate.get('w:'+new Date(parseDay(day)).getUTCDay())??[]),...(this.byDate.get('m:'+(+day.slice(8)))??[])])];}
 dueAt(now,offset=0){return [...new Set([...this.zones.keys()].flatMap(zone=>{const day=localDay(now,zone);return day?this.due(shift(day,offset)):[];}))];}
 recentKeys(day){return [...new Set([...(this.recent.get(day)??[]),...(this.recent.get(shift(day,-1))??[])])];}
 stateKeys(query){const q=norm(query);const hits=[];for(const [k,ids] of this.bySlot){const [s,a]=JSON.parse(k);if(q.includes(s)&&(a===null||q.includes(a)))hits.push(...ids);}return [...new Set(hits)];}
}

export function previewRuleCandidates(text,binding){
 const entries=[...slotSignals(text),...temporalSignals(text,binding.occurredAt,binding.sourceTimeZone)];
 for(const sentence of String(text).match(/[^。！？!?；;\n]+[。！？!?；;]?/gu)??[])if(!uncertain.test(sentence)&&/^\s*我(?:一直|平时|通常|更)?(?:喜欢|偏好|不喜欢|讨厌)[^。！？!?]+/u.test(sentence))entries.push({text:sentence.trim(),status:'preference_candidate'});
 const out=[];const seen=new Set();for(const e of entries){const a=quoteAnchor(text,e.text);if(!a)continue;const k=JSON.stringify([a.start,a.end,e.subject,e.attribute,e.value,e.kind,e.day,e.weekday,e.lunarMonth,e.lunarDay,e.lunarLeap,e.role,e.status]);if(seen.has(k))continue;seen.add(k);out.push({...e,evidence:{sourceId:binding.source.sourceId,sourceVersion:binding.source.sourceVersion,...a},speakerId:binding.identity?.speakerId??'unknown',admission:'review',authority:'candidate_only'});if(out.length>=16)break;}return out;
}
