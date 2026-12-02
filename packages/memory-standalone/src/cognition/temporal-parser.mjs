import {closureHint} from './lifecycle-cue.mjs';
// Single civil-calendar grammar. Offsets are UTF-16 offsets into the *unmodified* source.
// Dates are mathematical interpretations, not claims that an event occurred or is still pending.
import {lunarToSolarUtc,solarToLunarUtc,lunarNewYears} from './calendar-v53.mjs';
import {parseNumeral} from './numerals.mjs';
const D=86400000;
const NUM='(?:\\d{1,2}|[零〇一二两三四五六七八九十廿卅]{1,3})';
const MONTH='(?:正|冬|腊|'+NUM+')';
const LDAY='(?:初)?'+NUM;
const YEAR='(?:今年|本年|明年|下一年|后年|去年|前年)';
const MON='(?:下下个月|下下月|下个月|下月|上上个月|上上月|上个月|上月|这个月|本月|当月|每个月|每月)';
const WEEK='(?:上上|下下|上|下|每|本|这)?(?:个)?(?:周|星期|礼拜)[一二三四五六日天]';
const REL='大前天|大后天|前天|昨天|今天|今日|今晚|今早|今下午|明天|明早|明晚|明日|後天|后天';
const yearOffset={今年:0,本年:0,明年:1,下一年:1,后年:2,去年:-1,前年:-2};
const relOffset={大前天:-3,前天:-2,昨天:-1,今天:0,今日:0,今晚:0,今早:0,今下午:0,明天:1,明早:1,明晚:1,明日:1,後天:2,后天:2,大后天:3};
const wd={一:1,二:2,三:3,四:4,五:5,六:6,日:0,天:0};
const nmap={零:0,'〇':0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,正:1,冬:11,腊:12,廿:20,卅:30};
export function cnNumber(value){const s=String(value??'').replace(/^初/,'');if(/^\d+$/.test(s))return Number(s);if(Object.hasOwn(nmap,s))return nmap[s];if(s.startsWith('廿')||s.startsWith('卅'))return nmap[s[0]]+(nmap[s.slice(1)]??0);return parseNumeral(s)??NaN;} // R13: the generic case delegates to the shared numeral grammar (a range is no number)
export function civilDay(ms){return Number.isFinite(ms)?new Date(ms+8*3600000).toISOString().slice(0,10):null;}
const ms=s=>Date.parse(s+'T00:00:00Z');
const key=x=>Number.isFinite(x)?new Date(x).toISOString().slice(0,10):null;
function exact(y,m,d){if(![y,m,d].every(Number.isInteger)||y<1||y>9999||m<1||m>12||d<1||d>31)return null;const s=`${String(y).padStart(4,'0')}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;return key(ms(s))===s?s:null;}
const add=(s,n)=>key(ms(s)+n*D);
const ym=(y,m,delta)=>[y+Math.floor((m-1+delta)/12),((m-1+delta)%12+12)%12+1];
const monthOffset=s=>s.startsWith('下下')?2:s.startsWith('下')?1:s.startsWith('上上')?-2:s.startsWith('上')?-1:0;
const lunar=(y,m,d,l=false)=>lunarToSolarUtc(y,m,d,l)?.toISOString().slice(0,10)??null;
// Longest/most specific alternatives precede shorter suffixes. All consumers use these rules.
const rules=[
 ['lunar',`(?:${YEAR}的?)?(?:农历|阴历)\\s*(?:\\d{4}年)?(?:闰)?${MONTH}月${LDAY}[日号]?`],
 ['lunar',`(?:${YEAR}的?)?\\d{4}年(?:农历|阴历)\\s*(?:闰)?${MONTH}月${LDAY}[日号]?`],
 ['lunar',`(?:${YEAR}的?)?(?:闰)?(?:腊|冬|正)月${LDAY}[日号]?`],
 ['absolute',`(?<!\\d)\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}[日号]?(?!\\d)`],
 ['monthRelative',`${MON}\\s*(?:${NUM}[日号]|(?:月)?底)`],
 ['annual',`(?:${YEAR}的?)?${NUM}月${NUM}[日号]`],
 ['short',`(?:${YEAR}的?)?(?<![\\d/.-])\\d{1,2}[-/]\\d{1,2}(?![\\d/.-])(?=\\s*(?:日|号|要|得|去|交|取|考|办|截止|到期|约|记得|提醒|生日|纪念日|[，,。；;]|$))`],
 ['festival',`(?:${YEAR}的?)?(?:春节|除夕|过年|元旦)(?:(?:前|后)第?${NUM}天)?`],
 ['lunarNewYear',`(?:${YEAR}的?)?大年(?:初)?${NUM}`],
 ['weekend','(?:下下|下|本|这|上)?(?:个)?周末'], ['week',WEEK], ['relative',`(?:${REL})`],
 ['offset',`(?:过${NUM}天|${NUM}天后)`], ['monthEnd','月底'],
 ['dayOnly',`(?<![月年\\d一二三四五六七八九十])${NUM}[日号](?=前|周|星期|礼拜|去|请|交|考|办|开|回|取|发|送|到|之前|那天|早上|上午|中午|下午|晚上|下班)`],
];
const grammar=new RegExp(rules.map(([name,p],i)=>`(?<r${i}>${p})`).join('|'),'gu');
const yearPat=new RegExp(`^(${YEAR})的?`,'u');
const action=/培训|会议|约|生日|纪念日|提醒|记得|别忘|截止|到期|之前|前得|前交|前去|复查|体检|面试|考试|科目|试用|答复|出差|值班|出发|开会|聚餐|聚会|请|取|寄|交|存|缴|还钱|送|来|去|办|提交/u;
const uncertainty=/可能|也许|如果|假如|不确定|是不是|是否|能不能|要不要|[?？]/u;
const reported=/转述|听说|据说|他说|她说|别人说|当时说|曾说|原话是|那天说|假设|比如|例如|梦见|(?:那天|当天|某天).{0,12}(?:说|告诉|提到)|(?:昨天|前天|上周|那天|当时|曾经|某天).{0,20}(?:说|告诉|提到|约定|答应)[，,:：]/u;
const referenceShift=/(?:去年|前年|明年|后年|上个月|下个月|上月|下月|那年|那月)(?:的)?$/u;
const change=/现在(?:已经)?改|后来(?:改|推迟|提前)|改成|改到|改为|改用|推迟到|延后到|提前到|更正为/u;
function quoteSpans(s){const stack=[],ranges=[];const opens={'“':'”','‘':'’','『':'』','「':'」','"':'"'};for(let i=0;i<s.length;i++){const c=s[i];if(stack.length&&c===stack.at(-1).end){const a=stack.pop();ranges.push([a.start,i+1]);}else if(opens[c])stack.push({start:i,end:opens[c]});}for(const a of stack)ranges.push([a.start,s.length]);return ranges;}
function clauseAt(text,start,end){let a=start,b=end;while(a>0&&!/[。！？!?；;\n]/u.test(text[a-1]))a--;while(b<text.length&&!/[。！？!?；;\n]/u.test(text[b]))b++;return {start:a,end:b,text:text.slice(a,b)};}
function localAt(text,start,end){let a=start,b=end;while(a>0&&!/[，,。！？!?；;\n]/u.test(text[a-1]))a--;while(b<text.length&&!/[，,。！？!?；;\n]/u.test(text[b]))b++;return text.slice(a,b);}
export function scanTemporalExpressions(text){text=String(text??'');return [...text.matchAll(grammar)].map(m=>({kind:rules.find((_,i)=>m.groups['r'+i]!==undefined)[0],rawText:m[0],span:[m.index,m.index+m[0].length]}));}
// Resolution policy records assumptions. Ambiguous implicit year/weekday candidates are never dateproofs.
export function parseTemporal(text,referenceDay,{reminderRegex}={}){
 text=String(text??'');if(!referenceDay||key(ms(referenceDay))!==referenceDay)return [];
 const y=+referenceDay.slice(0,4),mo=+referenceDay.slice(5,7),baseWd=new Date(ms(referenceDay)).getUTCDay(),mon=add(referenceDay,-((baseWd+6)%7));
 const quotes=quoteSpans(text),records=[];
 for(const token of scanTemporalExpressions(text)){
  let raw=token.rawText,kind=token.kind;const [start,end]=token.span,c=clauseAt(text,start,end),local=localAt(text,start,end);
  const before=text.slice(c.start,start),after=text.slice(end,c.end),yearMatch=raw.match(yearPat);const explicit=yearMatch?y+yearOffset[yearMatch[1]]:null;
  if(yearMatch)raw=raw.slice(yearMatch[0].length);
  let target=null,rangeEnd=null,recurrence=null,assumption='recorded_day',calendar='solar',proof=false,invalid=false;
  const anniversary=/每年|生日|纪念日/u.test(local)&&explicit===null;
  const choose=(dates,allowPast=false)=>dates.filter(Boolean).find(d=>d>=referenceDay)??(allowPast?dates.filter(Boolean)[0]??null:null);
  if(kind==='absolute'){const m=raw.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/u);target=exact(+m[1],+m[2],+m[3]);assumption='explicit_date';}
  else if(kind==='lunar'){
   calendar='lunar';const year=raw.match(/(\d{4})年/u);const parts=raw.replace(/(?:农历|阴历|\d{4}年|\s)/gu,'').match(new RegExp(`^(闰)?(${MONTH})月(${LDAY})[日号]?$`,'u'));
   if(parts){const lm=cnNumber(parts[2]),ld=cnNumber(parts[3]),leap=!!parts[1];const ly=year?+year[1]:explicit;
    if(ly!==null){target=lunar(ly,lm,ld,leap);assumption='explicit_year';}
    else{target=choose([y-1,y,y+1].map(yy=>lunar(yy,lm,ld,leap)),true);assumption='implicit_year';if(anniversary)recurrence={kind:'lunarAnnual',lunarMonth:lm,lunarDay:ld,lunarLeap:leap};}
   }
  }else if(kind==='annual'||kind==='short'){
   const p=raw.match(kind==='annual'?new RegExp(`^(${NUM})月(${NUM})[日号]$`,'u'):/^(\d{1,2})[-/](\d{1,2})$/u);const m=cnNumber(p[1]),d=cnNumber(p[2]);
   if(explicit!==null){target=exact(explicit,m,d);assumption='explicit_year';}
   else{const candidates=[exact(y,m,d),...((anniversary||(mo>=10&&m<=3))?[exact(y+1,m,d)]:[])];target=choose(candidates,true);assumption='implicit_year';if(anniversary&&exact(2000,m,d))recurrence={kind:'solarAnnual',month:m,day:d};}
  }else if(kind==='monthRelative'||kind==='monthEnd'){
   const p=raw.match(new RegExp(`^(${MON})`,'u'));const prefix=p?.[1]??'',rest=raw.slice(prefix.length).trim();const [yy,mm]=ym(y,mo,monthOffset(prefix));
   if(/底$/u.test(rest)){if(prefix.startsWith('每'))recurrence={kind:'monthlyEnd'};else{const [ny,nm]=ym(yy,mm,1);const first=exact(ny,nm,1);target=first?add(first,-1):null;}}
   else{const day=cnNumber(rest.replace(/[日号]$/u,''));if(prefix.startsWith('每')&&day>=1&&day<=31)recurrence={kind:'monthly',day};else target=exact(yy,mm,day);}
   proof=!!prefix&&!recurrence;
  }else if(kind==='weekend'){const prefix=raw.match(/^(下下|下|本|这|上)?/u)?.[1]??'';const off=prefix==='下下'?14:prefix==='下'?7:prefix==='上'?-7:0;target=add(mon,off+5);rangeEnd=add(target,1);if(!prefix&&rangeEnd<referenceDay){target=add(target,7);rangeEnd=add(target,1);}assumption='weekend_window';
  }else if(kind==='week'){
   const p=raw.match(/^(上上|下下|上|下|每|本|这)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])$/u),prefix=p[1]??'',weekday=wd[p[2]];
   if(prefix==='每')recurrence={kind:'weekly',weekday};else{const off=prefix==='下下'?14:prefix==='下'?7:prefix==='上上'?-14:prefix==='上'?-7:0;target=prefix?add(mon,off+(weekday+6)%7):add(referenceDay,(weekday-baseWd+7)%7);proof=!!prefix;assumption=prefix?'recorded_day':'implicit_week';}
  }else if(kind==='relative'){target=add(referenceDay,relOffset[raw]);proof=true;}
  else if(kind==='offset'){const m=raw.match(new RegExp(NUM,'u'));const n=cnNumber(m?.[0]);if(n>=1&&n<=60){target=add(referenceDay,n);proof=true;}}
  else if(kind==='dayOnly'){const d=cnNumber(raw.slice(0,-1)),[ny,nm]=ym(y,mo,1);target=choose([exact(y,mo,d),exact(ny,nm,d)],true);assumption='implicit_month';}
  else if(kind==='festival'||kind==='lunarNewYear'){
   const f=raw.match(/^(春节|除夕|过年|元旦)/u)?.[1],p=raw.match(new RegExp(`(前|后)第?(${NUM})天`,'u'));const delta=p?(p[1]==='前'?-1:1)*cnNumber(p[2]):0;
   const dateFor=yy=>{if(kind==='lunarNewYear')return lunar(yy,1,cnNumber(raw.slice(2)));const first=f==='元旦'?exact(yy,1,1):lunar(yy,1,1);return first&&Math.abs(delta)<=60?add(first,delta+(f==='除夕'?-1:0)):null;};
   target=explicit!==null?dateFor(explicit):choose([dateFor(y),dateFor(y+1)],true);calendar=f==='元旦'?'solar':'lunar';assumption=explicit!==null?'explicit_year':'implicit_year';
  }
  // A source explicitly planning an imminent lunar-date action supplies a clear
  // upcoming-year reference; otherwise preserve ambiguity rather than invent a year.
  if(calendar==='lunar'&&target&&!recurrence&&(assumption==='explicit_year'||(target>=referenceDay&&ms(target)-ms(referenceDay)<=90*D&&/打算|准备|计划|约好|说好|要去|要把|记得|别忘/u.test(c.text))))proof=true;
  if(!target&&!recurrence)invalid=true;
  const quoted=quotes.some(([a,b])=>start<b&&end>a),otherReference=referenceShift.test(before)||/(?:的|之后的|之前的)$/u.test(before)&&kind==='week';
  const negated=/(?:不是|不会在|没有约|没约)\s*$/u.test(before.split(/[，,]/u).at(-1))||/^\s*(?:我(?:们)?\s*)?(?:不去|不参加|不交|不缴|不办理|不打算去)(?!不)/u.test(after);
  const contextOnly=(kind==='week'&&/^\s*(?:说|告诉|提到|听说|知道|得知)/u.test(after))||kind==='relative'&&/^(?:今天|今日|今晚|今早|今下午)$/u.test(raw)&&/^\s*(?:决定|约好|约定|计划|通知|听说|说过|得知|知道|了解到|想起|休息|没事|(?:的)?天气|是|为)/u.test(after);
  const pastRoutine=!!recurrence&&/(?:以前|过去|曾经|不再)/u.test(local);
  const completed=closureHint(local)==='terminal'||pastRoutine||/(?:已经|早就).{0,12}(?:完成|交了|还清|取消)|取消了|不去了|不办了|作废了/u.test(local)||/(?:去了|参加了|办完了|交完了|交了|取了|还了|还清了|送过|见过|过完了)\s*$/u.test(local)&&!/(?:要|得|记得|截止|到期|每年|每周|生日|纪念日)/u.test(local);
  const terminalCompleted=completed&&closureHint(local)!=='uncertain';
  const ambiguous=quoted||quotes.some(([a,b])=>a<c.end&&b>c.start)||reported.test(c.text)||otherReference;const marker=c.text.search(change);
  records.push(Object.freeze({...token,referenceDay,targetDate:target,...(rangeEnd?{rangeEnd}:{}),recurrence,calendar,assumption,spanUnit:'utf16',clauseSpan:[c.start,c.end],hasAction:action.test(local)||!!reminderRegex?.test(local)||action.test(c.text)||!!reminderRegex?.test(c.text),localAction:action.test(local)||!!reminderRegex?.test(local),negated,completed:terminalCompleted,contextOnly,uncertain:uncertainty.test(c.text),ambiguous,referenceAmbiguous:otherReference||(['recorded_day','implicit_week','implicit_month'].includes(assumption)&&(quoted||reported.test(c.text))),invalid,roleHint:marker>=0?(start-c.start<marker?'previous':'current'):'target',proof:!!target&&proof&&!ambiguous&&!invalid&&!contextOnly}));
 }
 // An immediately adjacent elliptical completion/cancellation may continue the
 // same single-date clause. Do not propagate completion across independent dates.
 return records.map((r,i)=>{let result=r;const [a,b]=r.clauseSpan;const sameClause=records.filter(x=>x.clauseSpan[0]===a&&x.clauseSpan[1]===b);
  if(sameClause.length===1&&!r.ambiguous){const after=text.slice(r.span[1],b);const m=after.match(/[，,]\s*(?:后来|现在)?\s*(?:已经|早就)?\s*(取消了|不去了|不办了|作废了|完成了|办完了|交完了|缴完了|还清了|取完了|交了|缴了|还了)\s*$/u);
   // The continuation has no new explicit subject. Match action-specific verbs
   // against the preceding action rather than applying them to arbitrary events.
   if(m){const prior=after.slice(0,m.index);const verb=m[1];if(/取消|作废|不去|不办|完成|办完/u.test(verb)||(/交|缴/u.test(verb)&&/交|缴|付|费用/u.test(prior))||(/还/u.test(verb)&&/还|借|欠/u.test(prior))||(/取/u.test(verb)&&/取/u.test(prior)))result=Object.freeze({...r,completed:true});}
  }
  const next=records[i+1];if(next&&r.targetDate&&next.targetDate&&/^(?:\s*(?:到|至|—|~|～)\s*)$/u.test(text.slice(r.span[1],next.span[0])))return Object.freeze({...result,rangeEnd:next.targetDate});return result;});
}
export function dateMatches(record,day){if(record.invalid||day<record.referenceDay)return false;const r=record.recurrence;if(!r)return record.kind==='weekend'&&record.rangeEnd?record.targetDate<=day&&day<=record.rangeEnd:record.targetDate===day;if(r.kind==='weekly')return new Date(ms(day)).getUTCDay()===r.weekday;if(r.kind==='monthly')return +day.slice(8)===r.day;if(r.kind==='monthlyEnd')return +add(day,1).slice(8)===1;if(r.kind==='solarAnnual')return +day.slice(5,7)===r.month&&+day.slice(8)===r.day;if(r.kind==='lunarAnnual'){const l=solarToLunarUtc(day);return !!l&&l.month===r.lunarMonth&&l.day===r.lunarDay&&l.leap===r.lunarLeap;}return false;}
// The production lane admits uncertain evidence at lower priority; it does NOT decide validity.
export function dueDateCandidates(records,day,{conservative=false}={}){return records.filter(r=>dateMatches(r,day)&&r.hasAction&&!r.contextOnly).map(r=>({record:r,score:(r.recurrence?2:3)-(r.negated||r.completed||r.ambiguous||r.roleHint==='previous'?1.2:0)-(r.uncertain?.2:0)-(r.localAction?0:.1)})).filter(x=>!conservative||(!x.record.negated&&!x.record.completed&&!x.record.ambiguous&&x.record.roleHint!=='previous')).sort((a,b)=>b.score-a.score||a.record.span[0]-b.record.span[0]);}
