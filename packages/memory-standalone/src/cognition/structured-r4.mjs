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
function exactDay(y,m,d){const iso=`${String(y).padStart(4,'0')}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;const n=Date.parse(iso+'T00:00:00Z');return Number.isFinite(n)&&dateKey(n)===iso?iso:undefined;}
const wds={日:0,天:0,一:1,二:2,三:3,四:4,五:5,六:6};
const commitment=/(?:约好|约定|预约|答应|说好|提醒|别忘|到期|截止|计划|安排|准备|要去|得去|要办|要交|要考|要见|去|生日|纪念日|复查|体检|面试|考试|出差|值班|开会|聚餐|交付|缴费|提交)/u;
const uncertain=/(?:可能|也许|如果|假如|不确定|听说|据说|是不是|是否|能不能|要不要|吗[。！]?\s*$|[?？])/u;
const change=/(?:改成|改到|改为|改用|推迟|延后|提前|更正|纠正|取消|不去了|不办了|作废|不算|改口|之前说错)/u;
const cancel=/(?:取消|不去了|不办了|作废|不算|不再(?:去|值班|开会|安排)|不(?:去|办|交|考|见|参加|值班|开会)|没(?:有)?(?:去|办|参加))/u;
const indirect=/(?:他说|她说|别人说|转述|例如|比如|示例|假设|引用)/u;
const cnDigits='零一二三四五六七八九';
function cnNum(s){if(/^\d+$/.test(s))return +s;s=s.replace(/^初/,'').replace('廿','二十').replace('卅','三十');if(s==='正')return 1;if(s==='腊')return 12;if(s.includes('十')){const [a,b]=s.split('十');return (a?cnDigits.indexOf(a):1)*10+(b?cnDigits.indexOf(b):0);}return cnDigits.indexOf(s);}
const lunarFormatter=new Intl.DateTimeFormat('en-u-ca-chinese',{timeZone:'UTC',year:'numeric',month:'numeric',day:'numeric'});
function lunarParts(day){try{const p=lunarFormatter.formatToParts(new Date(parseDay(day)));const m=p.find(x=>x.type==='month')?.value??'';return {month:parseInt(m,10),leap:/bis|leap/i.test(m),day:+p.find(x=>x.type==='day')?.value,year:+p.find(x=>x.type==='relatedYear')?.value};}catch{return {};}}
const lunarCache=new Map();
function resolveLunar(year,month,day,leap=false){const key=JSON.stringify([year,month,day,leap]);if(lunarCache.has(key))return lunarCache.get(key);let match;for(let ms=Date.UTC(year,0,1),end=Date.UTC(year+1,2,1);ms<end;ms+=DAY){const d=dateKey(ms),p=lunarParts(d);if(p.year===year&&p.month===month&&p.day===day&&p.leap===leap){match=d;break;}}if(lunarCache.size>=256)lunarCache.clear();lunarCache.set(key,match);return match;}
/** Review-only signals. Date positions are kept distinct even when evidence is shared. */
export function temporalSignals(text,occurredAt,zone){
 const base=localDay(occurredAt,zone);if(!base)return [];
 const result=[];const seen=new Set();
 for(const raw of String(text).match(/[^。！？!?；;\n]+[。！？!?；;]?/gu)??[]){
  const sentence=raw.trim();if((!commitment.test(sentence)&&!change.test(sentence))||uncertain.test(sentence)||indirect.test(sentence))continue;
  const dates=[];const ranges=[];
  const add=(m,day,kind='date',extra={})=>{if(!day&&kind==='date')return;const start=m.index,end=start+m[0].length;if(ranges.some(([a,b])=>start<b&&end>a))return;ranges.push([start,end]);dates.push({day,kind,...extra,start,end,expression:m[0]});};
  const year=+base.slice(0,4),month=+base.slice(5,7);
  // Lunar dates: annual anniversaries remain calendar-relative; explicit lunar years resolve deterministically.
  for(const m of sentence.matchAll(/(?:(\d{4})年)?(?:农历|阴历)(闰)?(正|腊|[一二三四五六七八九十\d]{1,3})月(初?[一二三四五六七八九十廿卅\d]{1,3})(?:日|号)?/gu)){
   const lm=cnNum(m[3]),ld=cnNum(m[4]);if(lm<1||lm>12||ld<1||ld>30)continue;
   if(m[1]){const d=resolveLunar(+m[1],lm,ld,!!m[2]);if(d)add(m,d,'date',{calendar:'lunar'});}
   else if(/生日|纪念日|每年/u.test(sentence))add(m,undefined,'lunarAnnual',{lunarMonth:lm,lunarDay:ld,lunarLeap:!!m[2]});
  }
  if(!/农历|阴历|腊月|正月/u.test(sentence)){
   for(const m of sentence.matchAll(/(\d{4})[-年](\d{1,2})[-月](\d{1,2})(?:日|号)?/gu))add(m,exactDay(+m[1],+m[2],+m[3]));
   for(const m of sentence.matchAll(/(下下|下|上|本|这)(?:个)?月\s*(\d{1,2})[日号]/gu)){const delta={'下下':2,下:1,上:-1,本:0,这:0}[m[1]];const target=new Date(Date.UTC(year,month-1+delta,1));add(m,exactDay(target.getUTCFullYear(),target.getUTCMonth()+1,+m[2]));}
   for(const m of sentence.matchAll(/每月\s*(\d{1,2})[日号]/gu))if(+m[1]>=1&&+m[1]<=31)add(m,String(+m[1]),'monthly');
   for(const m of sentence.matchAll(/(?<![\d年月])(\d{1,2})月(\d{1,2})(?:日|号)/gu)){let d=exactDay(year,+m[1],+m[2]);let inferred=false;if(d&&d<base&&!/之前|过去|去年|上次|原定|原本/u.test(sentence)){d=exactDay(year+1,+m[1],+m[2]);inferred=true;}add(m,d,'date',{inferredYear:inferred});}
   for(const m of sentence.matchAll(/大后天|後天|后天|明天|明早|明晚|明日|今天|今晚|今日|昨天|前天/gu)){const n={大后天:3,後天:2,后天:2,明天:1,明早:1,明晚:1,明日:1,今天:0,今晚:0,今日:0,昨天:-1,前天:-2}[m[0]];add(m,shift(base,n));}
   for(const m of sentence.matchAll(/(每|下下|下|本|这|上)?(?:周|星期|礼拜)([日天一二三四五六])/gu)){const wd=wds[m[2]];if(m[1]==='每'){add(m,undefined,'weekly',{weekday:wd});continue;}const baseWd=new Date(parseDay(base)).getUTCDay();const mon=shift(base,-((baseWd+6)%7));const week=m[1]==='下下'?14:m[1]==='下'?7:m[1]==='上'?-7:0;let d=shift(mon,week+(wd+6)%7);if(!m[1]&&d<base&&!/之前|原定|原本|上次|昨天/u.test(sentence))d=shift(d,7);add(m,d);}
   for(const m of sentence.matchAll(/(?:下个月|下月|本月|这个月)?月底(?=前|之前|截止|要|得)/gu))add(m,dateKey(Date.UTC(year,month+(/下/u.test(m[0])?1:0),0)),'deadline');
  }
  dates.sort((a,b)=>a.start-b.start);
  const marker=sentence.search(/现在(?:已经)?改|后来(?:改|推迟|提前)|改成|改到|改为|改用|推迟到|延后到|提前到|更正为/u);
  for(const d of dates){
   const before=sentence.slice(0,d.start),after=sentence.slice(d.end);const clause=before.split(/[，,、]/u).at(-1)+d.expression+after.split(/[，,、]/u)[0];
   // Date-of-speaking clauses are context, not a future commitment.
   if(/^(?:今天|今日|昨天|明天)?(?:是|为)?\s*(?:周|星期|礼拜)?[日天一二三四五六]?\s*$/u.test(clause.trim())||/^(?:今天|今日|昨天)(?:是|为)/u.test(clause)&&!commitment.test(clause))continue;
   let status='event_candidate',role='target';
   if(marker>=0&&dates.length>1){role=d.start<marker?'previous':'current';status='change_candidate';}
   else if(cancel.test(clause)||cancel.test(sentence)&&dates.length===1){role='cancelled';status='cancel_candidate';}
   else if(change.test(sentence)){status='change_candidate';role='current';}
   if(/^(?:今天|今日|昨天)(?:是|为)/u.test(clause)&&!commitment.test(clause))continue;
   if(!commitment.test(clause)&&!change.test(clause)&&role==='target')continue;
   const {start,end,...fields}=d;const key=JSON.stringify([fields,role,status,sentence]);if(seen.has(key))continue;seen.add(key);
   result.push({...fields,text:sentence,status,role});
  }
 }
 return result.slice(0,32);
}
export function dueOn(signal,day){if(!day||signal.role==='previous'||signal.role==='cancelled'||signal.status==='cancel_candidate')return false;if(signal.kind==='lunarAnnual'){const l=lunarParts(day);return l.month===signal.lunarMonth&&l.day===signal.lunarDay&&l.leap===signal.lunarLeap;}return signal.kind==='weekly'?new Date(parseDay(day)).getUTCDay()===signal.weekday:signal.kind==='monthly'?+day.slice(8)===+signal.day:signal.day===day;}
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
  for(const s of dates){if(s.role==='previous'||s.role==='cancelled'||s.status==='cancel_candidate')continue;const k=s.kind==='weekly'?'w:'+s.weekday:s.kind==='monthly'?'m:'+s.day:s.kind==='lunarAnnual'?`l:${s.lunarMonth}:${s.lunarDay}:${s.lunarLeap}`:'d:'+s.day;dateKeys.add(k);put(this.byDate,k);}
  for(const s of slots){slotKeys.add(s.key);put(this.bySlot,s.key);}
  if(day)put(this.recent,day);
  const zoneKey=zone??'Asia/Shanghai';this.zones.set(zoneKey,(this.zones.get(zoneKey)??0)+1);
  this.byEntry.set(key,{entry,dateKeys,slotKeys,day,dates,slots,zoneKey});
 }
 remove(key){const old=this.byEntry.get(key);if(!old)return;for(const [map,keys] of [[this.byDate,old.dateKeys],[this.bySlot,old.slotKeys],[this.recent,old.day?[old.day]:[]]])for(const k of keys){const set=map.get(k);set?.delete(key);if(set?.size===0)map.delete(k);}this.byEntry.delete(key);const count=(this.zones.get(old.zoneKey)??1)-1;if(count>0)this.zones.set(old.zoneKey,count);else this.zones.delete(old.zoneKey);}
 due(day){const l=lunarParts(day);return [...new Set([...(this.byDate.get(`l:${l.month}:${l.day}:${l.leap}`)??[]),...(this.byDate.get('d:'+day)??[]),...(this.byDate.get('w:'+new Date(parseDay(day)).getUTCDay())??[]),...(this.byDate.get('m:'+(+day.slice(8)))??[])])];}
 dueAt(now){return [...new Set([...this.zones.keys()].flatMap(zone=>{const day=localDay(now,zone);return day?this.due(day):[];}))];}
 recentKeys(day){return [...new Set([...(this.recent.get(day)??[]),...(this.recent.get(shift(day,-1))??[])])];}
 stateKeys(query){const q=norm(query);const hits=[];for(const [k,ids] of this.bySlot){const [s,a]=JSON.parse(k);if(q.includes(s)&&(a===null||q.includes(a)))hits.push(...ids);}return [...new Set(hits)];}
}

export function previewRuleCandidates(text,binding){
 const entries=[...slotSignals(text),...temporalSignals(text,binding.occurredAt,binding.sourceTimeZone)];
 for(const sentence of String(text).match(/[^。！？!?；;\n]+[。！？!?；;]?/gu)??[])if(!uncertain.test(sentence)&&/^\s*我(?:一直|平时|通常|更)?(?:喜欢|偏好|不喜欢|讨厌)[^。！？!?]+/u.test(sentence))entries.push({text:sentence.trim(),status:'preference_candidate'});
 const out=[];const seen=new Set();for(const e of entries){const a=quoteAnchor(text,e.text);if(!a)continue;const k=JSON.stringify([a.start,a.end,e.subject,e.attribute,e.value,e.kind,e.day,e.weekday,e.lunarMonth,e.lunarDay,e.lunarLeap,e.role,e.status]);if(seen.has(k))continue;seen.add(k);out.push({...e,evidence:{sourceId:binding.source.sourceId,sourceVersion:binding.source.sourceVersion,...a},speakerId:binding.identity?.speakerId??'unknown',admission:'review',authority:'candidate_only'});if(out.length>=16)break;}return out;
}
