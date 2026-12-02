// Bounded source-literal arithmetic. Operand IDs are request-local. This does
// not infer event identity or claim that retrieved events exhaust the history.
const amount=/(?<![\p{Nd}.负−+\-])((?:0|[1-9]\d{0,8})(?:\.\d{1,4})?)(元|块钱|公斤|千克|克|公里|米|小时|分钟|秒|斤|毫升|升|件|张|本|笔|个|次)(?![\p{Nd}])/gu;
export function quantityOperands(snapshot,turns){
 const out=[];for(const [i,row] of snapshot.candidates.entries()){
  const t=turns.find(t=>t.turn===row.turn);if(!t)continue;
  const original=String(t.user??'');const marked=(row.dates??[]).slice().sort((a,b)=>b.span[0]-a.span[0]).reduce((s,d)=>s.slice(0,d.span[0])+`[日期位置 ${d.span[0]}]`+s.slice(d.span[0]),original);
  if(row.userComplete===false||row.userComplete!==true&&!row.text.startsWith('用户：'+original+'\n助手：')&&!row.text.startsWith('用户：'+marked+'\n助手：'))continue;
  for(const m of String(t.user??'').matchAll(amount)){
   if(out.length>=32)return out;
   // Require a unique literal in the source and a visible literal in the preview.
   // Never expose a hidden number as an extra retrieval side channel.
   if(t.user.indexOf(m[0])!==t.user.lastIndexOf(m[0])||!row.text.includes(m[0]))continue;
   out.push({id:`N${out.length+1}`,evidence:`E${i+1}`,turn:row.turn,literal:m[0],span:[m.index,m.index+m[0].length],value:m[1],unit:m[2]});
  }
 }return out;
}
export function recoverCalculation(raw,operands,decision){
 if(!Array.isArray(raw)||raw.length<3||raw.length>9||!['SUM','DIFFERENCE','MIN','MAX'].includes(raw[0])||raw[0]==='DIFFERENCE'&&raw.length!==3)return null;
 const ids=raw.slice(1);if(new Set(ids).size!==ids.length)return null;
 const map=new Map(operands.map(x=>[x.id,x])),items=ids.map(id=>map.get(id));
 const selected=new Set(decision.selected);if(items.some(x=>!x||!selected.has(x.turn))||new Set(items.map(x=>x.unit)).size!==1)return null;
 // For SUM or comparison, distinct source turns are necessary but not proof
 // of distinct real events. The final rendering explicitly states this limit.
 if(raw[0]!=='DIFFERENCE'&&new Set(items.map(x=>x.turn)).size!==items.length)return null;
 const used=new Set(items.map(x=>x.turn));
 if((decision.unresolved??[]).some(y=>used.has(y[0]))||decision.relations.some(r=>['CONTRADICT','CANCEL','SUPERSEDE','COMPLETE','QUALIFY'].includes(r[2])&&(used.has(r[0])||used.has(r[1]))||raw[0]!=='DIFFERENCE'&&r[2]==='SUPPLEMENT'&&used.has(r[0])&&used.has(r[1])))return null;
 return {operation:raw[0],operands:items.map(({turn,literal,span,value,unit})=>({turn,literal,span,value,unit}))};
}
