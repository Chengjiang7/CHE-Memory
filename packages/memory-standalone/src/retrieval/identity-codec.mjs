// Request-local symbolic identities. Only the sealed snapshot is authoritative.
// Numeric identities remain read-compatible with old saved decisions; the model is
// instructed to use symbolic IDs. No invented IDs are resolved by proximity.
export function identityCodec(snapshot){
 const evidence=new Map(), reverse=new Map(), dates=new Map(), dateReverse=new Map();
 for(const [i,row] of snapshot.candidates.entries()){const id=`E${i+1}`;evidence.set(id,row.turn);reverse.set(row.turn,id);}
 for(const [i,row] of (snapshot.context??[]).entries()){const id=`C${i+1}`;evidence.set(id,row.turn);reverse.set(row.turn,id);}
 for(const row of snapshot.candidates)for(const d of row.dates??[]){const id=`D${dates.size+1}`,pair=[row.turn,d.span[0]];dates.set(id,pair);dateReverse.set(pair.join(':'),id);}
 const resolve=x=>typeof x==='string'?(evidence.get(x)??null):x;
 const date=x=>typeof x==='string'?(dates.get(x)??null):Array.isArray(x)&&x.length===2?[resolve(x[0]),x[1]]:null;
 const decode=raw=>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  return {selected:Array.isArray(raw.selected)?raw.selected.map(resolve):raw.selected,activate:Array.isArray(raw.activate)?raw.activate.map(date):raw.activate,usage:Array.isArray(raw.usage)?raw.usage.map(x=>Array.isArray(x)&&x.length===2?[resolve(x[0]),x[1]]:null):raw.usage,relations:Array.isArray(raw.relations)?raw.relations.map(r=>{
   if(!Array.isArray(r))return r;const a=resolve(r[0]),b=resolve(r[1]);const result=[a,b,r[2]];
   if(r.length===4){const d=date(r[3]);result.push(typeof r[3]==='string'?(d?.[0]===a?d[1]:null):r[3]);}else if(r.length!==3)result.push(null,null);
   return result;
  }):raw.relations};
 };
 const candidates=snapshot.candidates.map(row=>{const {dateMarkers,userComplete,...visible}=row;let text=row.text;
  // Only labels inserted by the preview compiler may become capability IDs.
  // A legacy diagnostic snapshot without provenance remains readable, but cannot mint new labels.
  for(const m of [...(dateMarkers??[])].sort((a,b)=>b.start-a.start)){const token=`[日期位置 ${m.spanStart}]`,id=dateReverse.get(`${row.turn}:${m.spanStart}`);if(!id||!Number.isSafeInteger(m.start)||m.start<0||text.slice(m.start,m.start+token.length)!==token)throw Error('date marker provenance');text=text.slice(0,m.start)+`[日期事项 ${id}]`+text.slice(m.start+token.length);}
  return {...visible,id:reverse.get(row.turn),text,...(row.dates?.length?{dates:row.dates.map(d=>({id:dateReverse.get(`${row.turn}:${d.span[0]}`),rawText:d.rawText,span:d.span,referenceAmbiguous:!!d.referenceAmbiguous,negated:!!d.negated,completed:!!d.completed,roleHint:d.roleHint,uncertain:!!d.uncertain,ambiguous:!!d.ambiguous}))}:{})};});
 const context=(snapshot.context??[]).map(t=>`[${reverse.get(t.turn)}] ${t.text}`);
 const relation_hints=snapshot.relation_hints.map(h=>({...h,from:reverse.get(h.anchor_turn),to:reverse.get(h.turn)}));
 return {decode,candidates,context,relation_hints};
}
