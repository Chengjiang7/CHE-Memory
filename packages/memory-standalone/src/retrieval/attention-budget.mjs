// Conservative date diversity: soft penalty, not deletion or event identity inference.
import {timestamp} from './query-context.mjs';
import { analyzeQuery } from '../../../memory-filestore/src/index/tokenizer.mjs';
export function chooseDates(items,turns,max=4){
  const remain=[...items], picked=[];const cache=new Map();
  const terms=i=>{if(!cache.has(i))cache.set(i,analyzeQuery(turns[i]?.user??'').strong);return cache.get(i);};
  const overlap=(a,b)=>{const x=terms(a),y=terms(b);return [...x].filter(t=>y.has(t)).length/Math.max(1,x.size+y.size-[...x].filter(t=>y.has(t)).length);};
  while(remain.length&&picked.length<max){
    remain.sort((a,b)=>{const s=h=>h.pr-.75*Math.max(0,...picked.map(p=>overlap(p,h.idx)));return Number(b.actionable===true)-Number(a.actionable===true)||s(b)-s(a)||(timestamp(turns[b.idx]?.time)-timestamp(turns[a.idx]?.time)||0)||b.idx-a.idx;});
    const x=remain.shift();picked.push(x.idx);
  }return picked;
}
