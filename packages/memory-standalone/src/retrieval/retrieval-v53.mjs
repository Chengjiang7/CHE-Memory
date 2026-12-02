// Derived, request-visible turn-level lexical index. No corpus labels or persistent writes.
import {LexicalIndex} from '../../../memory-filestore/src/index/lexical.mjs';
import {analyzeQuery,termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {associationText} from './due-association-v51.mjs';
import {weightedRrf,sharedStrong,utf8Prefix,timestamp} from './query-context.mjs';
export class VisibleLexical {
 constructor(root){this.index=new LexicalIndex(root,'v53-visible');this.ids=new Set();}
 sync(turns,visible){
  for(const i of this.ids)if(!visible.has(i)){this.index.removeDoc(String(i));this.ids.delete(i);}
  for(const i of visible)if(!this.ids.has(i)){const {tf,length}=termFrequencies(associationText(turns[i]));this.index.addDoc(String(i),'history',tf,length);this.ids.add(i);}
 }
 search(q,limit=32){return this.index.search(['history'],q,{limit}).hits.map(h=>({idx:Number(h.refKey),score:h.score,matchedStrong:h.matchedStrong}));}
}
// F3-C1: `extra` = additional weighted lanes [{ranking, weight, name}] (alias expansion); none = the pre-F3 fusion.
export function fuseChannels(vector,lexical,context=[],intent=[],poolLimit=32,states=[],extra=[]){
 const ranked=weightedRrf([{ranking:vector},{ranking:lexical},{ranking:context,weight:.5},{ranking:intent,weight:.5},{ranking:states,weight:.5},...extra.map(e=>({ranking:e.ranking,weight:e.weight??.5}))]);
 const out=[],source={};const add=(i,s)=>{if(!Number.isInteger(i))return;if(!out.includes(i)&&out.length>=poolLimit)return;if(!source[i])source[i]=[];if(!source[i].includes(s))source[i].push(s);if(!out.includes(i))out.push(i);};
 const vectorQuota=poolLimit>=22?12:poolLimit>1?Math.max(1,Math.floor(poolLimit*12/22)):0;
 const lexicalQuota=poolLimit>=22?10:poolLimit>1?Math.min(10,poolLimit-vectorQuota):0;
 for(const i of vector.slice(0,vectorQuota))add(i,'vector_floor');for(const i of lexical.slice(0,lexicalQuota))add(i,'lexical_floor');
 for(const i of ranked)if(!out.includes(i))add(i,'rrf');
 for(const [lane,ranking] of [['vector',vector],['lexical',lexical],['context',context],['intent',intent],['state',states],...extra.map(e=>[e.name??'extra',e.ranking])])for(const i of ranking)if(source[i]&&!source[i].includes(lane))source[i].push(lane);
 // Preserve true fused order within union, rather than giving reranker source-block position bias.
 const chosen=new Set(out);return {pool:ranked.filter(i=>chosen.has(i)),sources:source};
}
// Small domain-independent action vocabulary, used only as search keys, never as evidence.
const INTENTS=[
 [/预算|进账|收入|支出|开销|账单|资金|周转|经济|钱款/u,'还钱 还款 借款 欠款 转账 收款 缴费 付款 截止'],
 [/出门|出发|带什么|准备|收拾|行程|赴约/u,'约定 记得 携带 需要 带上 时间 地点 截止'],
 [/联系|消息|回复|回信|等人|没来|还没/u,'答应 约定 联系 回复 到期 跟进'],
 [/忘了|待办|要做|安排|还要|没办|进度/u,'约定 承诺 提醒 截止 到期 未完成 改期'],
 [/吃饭|做饭|吃什么|点餐|送餐/u,'饮食 偏好 忌口 约定 食物 带来']
];
export function intentQuery(q){const keys=INTENTS.filter(([r])=>r.test(q)).map(([,s])=>s);return keys.length?`${q}\n${keys.join(' ')}`:null;}
// Explicit slot/entity evidence has an independent lane, bounded and visible.
export function stateQuery(question,signals,visible,limit=12,times=[]){
 const out=[];for(const i of visible){let best=0;for(const sig of signals[i]??[]){const sub=String(sig.subject??''),attr=String(sig.attribute??'');if(sub.length<2||!attr)continue;
  const subjectMatch=question.includes(sub)||sharedStrong(question,sub)>=2;
  const attrMatch=question.includes(attr)||sharedStrong(question,attr)>=1;
  if(subjectMatch&&attrMatch)best=Math.max(best,(question.includes(sub)?3:1)+(question.includes(attr)?3:1));
 }if(best)out.push({idx:i,score:best});}return out.sort((a,b)=>b.score-a.score||(times[b.idx]-times[a.idx]||0)||b.idx-a.idx).slice(0,limit).map(x=>x.idx);
}
export function aggregateQuery(q){return /(?:一共|总共|总计|合计|多少次|几次|几笔|多少笔|几件|几回|最早|最近一次|上一次|最后一次|最后一笔|最近一笔|第[一二三四五六七八九十\d]+(?:次|笔|回|件)|最少|最多|最小|最大|按时间)/u.test(q);}
// Broaden the collection lane, without interpreting a turn count as an event count.
// Preserve primary top 12, supply up to 4 distinct, query-supported experiences.
export function collectionCandidates(question,lexRows,primary,turns,visible,max=4,forceCollection=false){
 if(!forceCollection&&!aggregateQuery(question))return [];
 const selected=new Set(primary), picked=[];
 const day=i=>{const ms=timestamp(turns[i].time);return Number.isFinite(ms)?new Date(ms+8*3600000).toISOString().slice(0,10):String(turns[i].time??'').slice(0,10);};
 // Distinct source records are not proven distinct events, but text equality is not identity.
 const identity=i=>i;
 const seen=new Set(primary.map(identity));
 const fingerprint=i=>String(timestamp(turns[i].time))+"\0"+associationText(turns[i]).normalize("NFKC").replace(/\s+/gu,"");
 const fingerprints=new Set(primary.map(fingerprint));
 const cutoff=lexRows[0]?.score??0;
 // Extract explicit time/amount/action constraints only when present. These are search hints, not inferred events.
 const action=/(?:替|代).{0,12}(?:班|值班)/u.test(question)?'替班':question.match(/借款|借钱|还款|还钱|替班|加班|吃饭|培训|买|送|借|还|参加|去|见|打球|交费|缴费|付款|转账/u)?.[0];
 const actionTerms=action&&(action==='替班'?/替.{0,12}班|代.{0,12}班|替班|代班|顶班/u:/借款|借钱/.test(action)?/借款|借钱|借了|借给|借过|欠款/u:/还款|还钱/.test(action)?/还款|还钱|还了|归还|还清/u:new RegExp(action,'u'));
 const years=[...question.matchAll(/(20\d{2})年/gu)].map(m=>m[1]);
 const filtered=lexRows.filter(r=>visible.has(r.idx)&&!selected.has(r.idx)&&r.matchedStrong>=2&&r.score>=cutoff*.15).filter(r=>{const t=turns[r.idx];return (!actionTerms||actionTerms.test(associationText(t)))&&(!years.length||years.some(y=>day(r.idx).startsWith(y)||associationText(t).includes(y+'年')));});
 // Diversify by recorded time, rather than selecting a cluster of near-identical turns.
 const dayCounts=new Map();for(const i of primary.slice(0,12)){const d=day(i);dayCounts.set(d,(dayCounts.get(d)??0)+1);}
 const earliest=/最早|第一次|第一笔|第[二三四五六七八九十\d]+(?:次|笔|回|件)|按时间/u.test(question);
 const latest=/最近一次|最后一次|上一次|最后一笔|最近一笔/u.test(question);
 if((earliest||latest)&&max>0){
  // Reserve at most two endpoints from the relevant lexical set; never claim the set is complete.
  const timeAt=r=>timestamp(turns[r.idx].time);
  const ordered=filtered.filter(r=>Number.isFinite(timeAt(r))).sort((a,b)=>timeAt(a)-timeAt(b)||a.idx-b.idx);
  const endpointOrder=latest&&!earliest?[...ordered].reverse():ordered;
  for(const r of endpointOrder){if(picked.length>=Math.min(2,max))break;const i=r.idx,s=identity(i);if(seen.has(s))continue;seen.add(s);fingerprints.add(fingerprint(i));picked.push(i);const d=day(i);dayCounts.set(d,(dayCounts.get(d)??0)+1);}
  for(let j=filtered.length-1;j>=0;j--)if(picked.includes(filtered[j].idx))filtered.splice(j,1);
 }
 while(picked.length<max&&filtered.length){filtered.sort((a,b)=>b.score/(1+(dayCounts.get(day(b.idx))??0)*.5+(fingerprints.has(fingerprint(b.idx))?2:0))-a.score/(1+(dayCounts.get(day(a.idx))??0)*.5+(fingerprints.has(fingerprint(a.idx))?2:0))||a.idx-b.idx);const r=filtered.shift(),i=r.idx,t=turns[i],s=identity(i);if(seen.has(s))continue;seen.add(s);fingerprints.add(fingerprint(i));picked.push(i);const d=day(i);dayCounts.set(d,(dayCounts.get(d)??0)+1);}
 return picked;
}
export function addCollection(cands,indices,make,question,{max=24,protect=12}={}){
 const protectedIds=new Set(cands.filter(c=>c.role==='retrieved'||c.roles?.includes('retrieved')).slice(0,protect).map(c=>c.idx));
 const added=[],replaced=[],rejected=[];
 for(const i of indices){
  let c=cands.find(c=>c.idx===i);
  if(c){c.roles=[...new Set([...(c.roles??[c.role]),'collection'])];continue;}
  const proposed=make(i);const incoming=sharedStrong(question,proposed.searchText??proposed.text);
  if(cands.length<max){cands.push(proposed);added.push(i);continue;}
  const evict=cands.findLastIndex(x=>x.role==='retrieved'&&!protectedIds.has(x.idx)&&!x.roles?.some(y=>y!=='retrieved')&&incoming>0&&incoming>=sharedStrong(question,x.searchText??x.text));
  if(evict<0){rejected.push(i);continue;}
  replaced.push(cands[evict].idx);cands.splice(evict,1,proposed);
 }
 return {added,replaced,rejected};
}
export function relationHint(a,b,turns,signals){const x=turns[a]?.user??'',y=turns[b]?.user??'';
 const amounts=s=>[...s.matchAll(/(\d+(?:\.\d+)?)\s*(?:元|块|人民币)/gu)].map(m=>Number(m[1]));
 const ax=amounts(x),by=amounts(y),disjoint=ax.length&&by.length&&!ax.some(m=>by.includes(m));
 // A different amount with a generic 'already' cue does not identify the same obligation.
 if(disjoint&&!/改成|改为|更正|原来|原先|那笔|这笔|剩余|还剩|部分|差额/u.test(y))return 'related_but_distinct';
 if(/改到|改成|改为|取消|完成|已经|推迟|提前|还清|更正/u.test(y)&&(timestamp(turns[b]?.time)>timestamp(turns[a]?.time)||(timestamp(turns[b]?.time)===timestamp(turns[a]?.time)&&b>a)))return 'possible_update';
 if(/如果|只在|除非|条件|不能|不要|必须|记得/u.test(y))return 'possible_condition';
 const ak=new Map((signals[a]??[]).map(s=>[s.key,s.value]));
 if((signals[b]??[]).some(s=>ak.has(s.key)&&ak.get(s.key)!==s.value))return 'possible_conflict';
 if(disjoint)return 'related_but_distinct';
 return 'possible_supplement';
}
