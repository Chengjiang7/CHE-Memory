// Exact lexical recovery over already-authorized immutable raw bindings. This
// supplements, never replaces, the derived object catalog. A bounded match set
// does not claim to cover all relevant history. All spans are UTF-16 original text.
import {textWindows} from './text-granularity.mjs';
import {analyzeQuery,termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
export function rankSnapshotSources(rows,query,limit=8,maxBytes=8192){
 const q=analyzeQuery(query);if(!q.strong.size&&!q.terms.length)return [];
 const terms=q.strong.size?[...q.strong]:q.terms;
 const docs=rows.filter(r=>typeof r.text==='string'&&r.text.trim()).map(r=>({...r,...termFrequencies(r.text)}));
 const df=new Map(terms.map(t=>[t,docs.reduce((n,d)=>n+Number(d.tf.has(t)),0)]));const avg=docs.reduce((n,d)=>n+d.length,0)/Math.max(1,docs.length);
 const ranked=docs.map(d=>({...d,score:terms.reduce((n,t)=>{const f=d.tf.get(t)??0;return n+(f?Math.log1p((docs.length-df.get(t)+.5)/(df.get(t)+.5))*f*2.2/(f+1.2*(.25+.75*d.length/Math.max(1,avg))):0);},0)})).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||String(b.recordedAt).localeCompare(String(a.recordedAt))||a.source.sourceId.localeCompare(b.source.sourceId));
 const out=[];let remaining=maxBytes;
 for(const r of ranked){if(out.length>=limit||remaining<32)break;
  // Return complete matching sentence when possible. Never fabricate a clipped
  // condition: mark the excerpt and allow a subsequent authorized full open.
  const cap=Math.min(1024,remaining),segments=[...r.text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]*/gu)];
  const windows=segments.flatMap(m=>textWindows(m[0],{unit:'bytes',limit:cap,overlap:Math.min(128,Math.floor(cap/4))}).map(w=>({...w,span:w.span.map(n=>n+m.index),completeSentence:w.text===m[0]})));
  const scored=windows.map(w=>{const tf=termFrequencies(w.text).tf;return {...w,n:terms.reduce((a,t)=>a+Number(tf.has(t)),0)};}).sort((a,b)=>b.n-a.n||a.span[0]-b.span[0]);const best=scored[0];
  if(!best||!best.n)continue;remaining-=Buffer.byteLength(best.text);out.push({source:r.source,recordedAt:r.recordedAt,speaker:r.speaker,text:best.text,span:best.span,spanUnit:'utf16',excerpt:best.text.length!==r.text.length,completeSentence:best.completeSentence,semanticCompleteness:'unknown'});
 }return out;
}
