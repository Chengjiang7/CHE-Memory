import { analyzeQuery } from '../../../memory-filestore/src/index/tokenizer.mjs';
export function utf8Prefix(s, max) {
  let bytes=0, out=''; for (const c of String(s??'')) { const n=Buffer.byteLength(c); if(bytes+n>max)break; out+=c;bytes+=n; } return out;
}
export function timestamp(s){
  const v=String(s??'').trim().replace(' ','T');
  const m=v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?)?$/);
  if(!m)return NaN;
  const [y,mo,d,h,mi,sec]=m.slice(1,7).map(x=>Number(x??0));
  const date=new Date(0);date.setUTCFullYear(y,mo-1,d);date.setUTCHours(0,0,0,0);
  if(y<1||date.getUTCFullYear()!==y||date.getUTCMonth()+1!==mo||date.getUTCDate()!==d||h>23||mi>59||sec>59)return NaN;
  if(m[7]&&m[7]!=='Z'&&(Number(m[7].slice(1,3))>23||Number(m[7].slice(4))>59))return NaN;
  const base=Date.parse(m[4]?(m[7]?v:v+'+08:00'):v+'T00:00:00+08:00');
  const fraction=v.match(/\.(\d{1,6})/)?.[1]??'';
  return base+Number((fraction.padEnd(6,'0').slice(3))||0)/1000;
}
export function sharedStrong(a,b) {
  const x=analyzeQuery(a).strong, y=analyzeQuery(b).strong;
  return [...x].filter(t=>y.has(t)).length;
}
export function isDependentQuery(question) { return /(?:这个|那个|这件|那件|刚才|刚刚|接着|继续|还有|然后|那样|这样|上面|前面|同一个|前者|后者|第[一二两三四五六七八九十\d]+个|按你说的|你刚说|你提到的|(?:^|[，。！？、\s])(?:他|她|它|他们|她们)(?=的|是|说|要|会|还|呢|怎么|为什么|[，。！？、\s]|$)|呢[？?。！!]*$)/u.test(question); }
// Only explicit anaphora or a short elliptical follow-up may change the rerank query.
// Broad conversation-continuation cues still permit the low-weight lexical lane.
export function useContextForRerank(question) {
  if (!isDependentQuery(question)) return false;
  const q=String(question).trim();
  return Array.from(q).length<=14 || /(?:这个|那个|这件|那件|刚才|刚刚|前者|后者|同一个|按你说的|你刚说|你提到的|(?:^|[，。！？、\s])(?:他|她|它|他们|她们)(?=的|是|说|要|会|还|呢|怎么|为什么))/u.test(q);
}
// Context is evidence already visible to the caller; never use future or external question labels.
export function resolveContextQuery(question, tail, now, recent=[]) {
  const ms=timestamp(now); if(!Number.isFinite(ms))return null;
  const visible = t => Number.isFinite(timestamp(t.time))&&timestamp(t.time)<=ms;
  const dependent=isDependentQuery(question);
  const relevant=t=>sharedStrong(question,t.user)>=2 || (dependent && tail.includes(t));
  const contextTurns=tail.filter(t=>visible(t)&&relevant(t)).sort((a,b)=>timestamp(a.time)-timestamp(b.time)||a.turn-b.turn).slice(-2);
  let sources=contextTurns.map(t=>t.turn);
  let parts=contextTurns.map(t=>utf8Prefix(t.user,240)).filter(Boolean);
  // A reference to a preceding assistant choice cannot be resolved from user text alone.
  // This is a search hint, not an assertion or an upgrade of assistant statements to facts.
  if(/前者|后者|第[一二两三四五六七八九十\d]+个|按你说的|你刚说|你提到的/u.test(question)&&contextTurns.length){
    const a=utf8Prefix(contextTurns.at(-1).assistant,160);if(a)parts.push('助手前文：'+a);
  }
  if(!parts.length&&dependent){const matches=recent.filter(t=>visible(t)&&ms-timestamp(t.time)<=86400000&&sharedStrong(question,t.user)>=3).sort((a,b)=>timestamp(a.time)-timestamp(b.time)||a.turn-b.turn).slice(-1);parts=matches.map(t=>utf8Prefix(t.user,240));sources=matches.map(t=>t.turn);}
  if(!parts.length)return null;
  return {text:`${question}\n${parts.join('\n')}`,sources};
}
export function buildContextQuery(...args){return resolveContextQuery(...args)?.text??null;}
export function weightedRrf(lists,k=60) {
  const scores=new Map();
  for(const {ranking,weight=1} of lists){const seen=new Set();ranking.forEach((idx,r)=>{if(seen.has(idx))return;seen.add(idx);scores.set(idx,(scores.get(idx)??0)+weight/(k+r+1));});}
  return [...scores].sort((a,b)=>b[1]-a[1]||a[0]-b[0]).map(([i])=>i);
}
