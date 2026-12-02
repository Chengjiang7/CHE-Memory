import {closureHint} from './lifecycle-cue.mjs';
// Source-grounded activation helpers. These scores only allocate retrieval
// attention. Neither a score nor a match proves a fact, event identity or status.
import {analyzeQuery} from '../../../memory-filestore/src/index/tokenizer.mjs';
const DAY=86400000;
const explicit=/预约|约好|约了|约定|说好|答应|承诺|记得|别忘|提醒|截止|到期|生日|纪念日|考试|复查|试用|面试|缴费|付款|答复|取件|预存|缴纳|必须|得在|得交|要交|要去|要来|打算|计划|安排|准备|之前|前得|前交|前去|最后一天/u;
const strongIntent=/预约|约好|约了|约定|说好|答应|承诺|记得|别忘|提醒|截止|到期|生日|纪念日|考试|复查|试用|面试|缴费|付款|答复|预存|缴纳|必须|得在|前得|前交/u;
const past=/昨天|前天|上周|上个月|曾经|以前|去年|已经|完了|过了|了以后|回来了/u;
const weakNarration=/^(?:今天|今日|今晚|今早|今下午|昨天|前天|上周[一二三四五六日天]?|周[一二三四五六日天]?)\s*(?:说|聊|问|发|看|听|想|忙|工作|下班|吃|买|路过|见到|来过|去过)/u;
const later=/取消|作废|不去了|不用提醒|已经完成|已完成|已交清|改期|改到|改成|推迟|提前到|更正/u;
const tokenize=s=>analyzeQuery(String(s??'')).strong;
function overlap(a,b){const x=tokenize(a),y=tokenize(b);let n=0;for(const t of x)if(y.has(t))n++;return n/Math.max(1,x.size+y.size-n);}
function sourceClause(text,r){const [a,b]=r.clauseSpan??[0,String(text).length];return String(text).slice(a,b);}
export function eventHint(text,r,{day,recordedDay,score=0}={}){
 const clause=sourceClause(text,r),value=String(text??'');
 const closure=closureHint(clause);const cancelled=closure==='terminal';
 const valid=!cancelled&&!r.invalid&&!r.referenceAmbiguous&&!r.ambiguous&&!r.negated&&(!r.completed||closure==='uncertain')&&r.roleHint!=='previous'&&!r.contextOnly;
 // A date on a historical narration is not an open obligation. A future
 // reference, anniversary, or explicit prospective language gets priority.
 const future=!!r.targetDate&&r.targetDate>recordedDay;
 const intentional=explicit.test(clause),strong=strongIntent.test(clause);
 const at=Date.parse(day+'T00:00:00Z'),base=Date.parse(recordedDay+'T00:00:00Z');
 const age=Number.isFinite(at-base)?Math.max(0,(at-base)/DAY):0;
 const narrative=weakNarration.test(clause)&&!strong||past.test(clause)&&!future&&!strong&&!r.recurrence;
 const priority=score+(strong?5:intentional?2:0)+(future?2:0)+(r.recurrence&&strong?2:0)+(r.localAction?1:0)+(valid?2:-9)-(narrative?4:0)-(r.uncertain?1:0)+1/(1+age/14);
 return {clause,priority,valid,actionable:valid&&(intentional||(future&&r.hasAction))&&!narrative,revision:later.test(value),closure,strong};
}
// Event-oriented diversity is a *soft* allocation, not an identity merge.
// Only exact duplicate clauses on the same day share a representative; even
// those remain retrievable through the unmodified raw history.
export function rankEventAnchors(rows,limit=8){
 const left=rows.filter(x=>x.actionable).map(x=>({...x,_terms:tokenize(x.clause),_penalty:0})),picked=[],seen=new Set();
 while(left.length&&picked.length<limit){
  const score=r=>r.priority-4*r._penalty;
  left.sort((a,b)=>score(b)-score(a)||b.idx-a.idx);
  const row=left.shift(),key=String(row.clause).normalize('NFKC').replace(/\s+/gu,'');
  if(seen.has(key))continue;seen.add(key);const {_terms,_penalty,...clean}=row;picked.push(clean);for(const next of left){let common=0;for(const t of _terms)if(next._terms.has(t))common++;next._penalty=Math.max(next._penalty,common/Math.max(1,_terms.size+next._terms.size-common));}
 }
 return picked;
}
// Every model-planned need gets its own search budget. Avoid flattening all
// needs before selection; an easy fact must not crowd out a required condition.
export function roundRobinNeeds(lanes,limit=6){
 const out=[],seen=new Set();for(let depth=0;out.length<limit&&lanes.some(l=>l.length>depth);depth++)for(const lane of lanes){const i=lane[depth];if(!Number.isInteger(i)||seen.has(i))continue;seen.add(i);out.push(i);if(out.length===limit)break;}return out;
}
export function sceneQuery(question,recent=[]){
 const rows=recent.slice(-4).map(t=>typeof t==='string'?t:typeof t?.user==='string'?t.user:t?.role==='user'?t.content:'').filter(s=>typeof s==='string'&&s.trim());
 return rows.length?[String(question),...rows.map(s=>Array.from(s).slice(0,200).join(''))].join('\n'):null;
}
// Working-memory is an evidence pointer cache, never a generated fact cache.
// All entries must still be present in the caller's sealed visibility snapshot.
export function visibleWorking(rows,eligible,limit=4){
 const result=[],seen=new Set();for(const row of rows??[]){if(!Number.isSafeInteger(row?.idx)||!eligible.has(row.idx)||seen.has(row.idx)||!['DIRECT','CONSTRAINT','VERIFY','BACKGROUND'].includes(row.mode))continue;seen.add(row.idx);result.push({idx:row.idx,mode:row.mode});if(result.length>=limit)break;}return result;
}
export const ACTIVATION_GUIDANCE='记忆的相关性以是否影响当前判断、行动或承诺为准，不局限字面相似。先识别当前活动、参与者、对象和适用条件；需要时查询最新版本、过往经验、未完成事项、AI自身明确承诺。当前活动延续时复核并保留先前获得的有效条件；话题切换、条件更新或来源不可见时不沿用。日期和历史承诺是独立于当前话题的线索；先核对是否有效、是否已提醒/取消/完成，再决定是否自然带出。无证据的猜测和无实际作用的旧事不要输出。';
