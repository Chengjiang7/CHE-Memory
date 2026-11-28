import {fitText} from '../recall/budget.mjs';
// Source-preserving extractive levels. Prefer decisions, corrections and explicit conclusions,
// then preserve source order. Not an AI semantic summary and not authoritative evidence.
export function buildLevels(text){
 const normalized=String(text??'').replace(/\s+/gu,' ').trim();
 const units=normalized.match(/[^。！？!?；;]+[。！？!?；;]?/gu)??[normalized];
 const signal=/(?:最终|最后|结论|决定|确认|批准|改成|改为|更正|取消|以.{0,12}为准|不再|必须|截止|prefer|decided|instead|final)/iu;
 const ranked=units.map((t,i)=>({t:t.trim(),i,score:(signal.test(t)?8:0)+(i===units.length-1?1:0)+(i===0?1:0)})).sort((a,b)=>b.score-a.score||a.i-b.i);
 const fit=limit=>{
  if(Buffer.byteLength(normalized)<=limit)return normalized;
  const chosen=[];let remaining=limit;
  for(const row of ranked){const join=chosen.length?Buffer.byteLength(' … '):0;const size=Buffer.byteLength(row.t);if(size+join<=remaining){chosen.push(row);remaining-=size+join;}else if(!chosen.length){const chars=Array.from(row.t);const hit=row.t.search(signal);const tail=hit>0?chars.slice(Math.max(0,Array.from(row.t.slice(0,hit)).length-12)).join(''):row.t;const part=fitText(tail,limit).text;return part;}}
  return chosen.sort((a,b)=>a.i-b.i).map(r=>r.t).join(' … ')||fitText(normalized,limit).text;
 };
 return {L0:fit(120),L1:fit(420),algorithm:'extractive/v2'};
}
