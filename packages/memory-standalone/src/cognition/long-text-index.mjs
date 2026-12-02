import path from 'node:path';
import {LexicalIndex} from '../../../memory-filestore/src/index/lexical.mjs';
import {termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {refKey} from '../../../memory-filestore/src/storage/ledger.mjs';

/** Derived sub-passage BM25. Only offsets and term frequencies are persisted, never authority.
 * Immutable source version + live scope validation required on every result. Can be rebuilt from Ledger.
 */
export function passageRanges(text){
 const size=Array.from(text).length;if(size<=800)return [];
 const width=Math.max(400,Math.ceil(size/224)),stride=Math.max(1,Math.floor(width*.75));const out=[];
 for(let start=0;start<size;start+=stride){const end=Math.min(size,start+width);out.push({start,end});if(end===size)break;}
 return out;
}
export class LongTextIndex{
 constructor(store){this.store=store;this.index=null;this.generation=null;this.sequence=-1;this.signature='';this.pending=null;}
 async sync(entries,scopes,subject){
  // Serialize concurrent multi-query initialization; changes to the underlying generation are rechecked.
  const before=this.pending??Promise.resolve();
  const run=before.catch(()=>{}).then(()=>this._sync(entries,scopes,subject));this.pending=run;
  try{await run;}finally{if(this.pending===run)this.pending=null;}
 }
 async _sync(entries,scopes,subject){
  const generation=this.store.generation,sequence=this.store.state.sequence,signature=JSON.stringify([subject,[...scopes].sort()]);
  if(this.generation===generation&&this.sequence===sequence&&this.signature===signature&&this.state===this.store.state)return;
  const root=path.join(this.store.dataRoot,'indexes','long-text',this.store.instanceId);
  if(!this.index||this.generation!==generation||this.state!==this.store.state){
   this.index=await LexicalIndex.open(root,{ledgerGeneration:generation});this.generation=generation;this.state=this.store.state;
  }
  const eligible=new Map();
  for(const [key,entry] of entries){const b=entry.binding;if(b.subjectId!==subject||!scopes.includes(b.scopeId)||b.deletedBy||this.store.state.deletedIds.has(b.result.ref.id))continue;const body=this.store.state.bodies.get(refKey(b.result.ref));if(!body||body.length<=800)continue;eligible.set(key,{entry,body});}
  const known=new Set();
  for(const [id] of this.index.docPartition){let parsed;try{parsed=JSON.parse(id);}catch{this.index.removeDoc(id);continue;}const row=eligible.get(parsed[0]);if(!row||parsed[1]!==row.entry.binding.source.sourceVersion){this.index.removeDoc(id);continue;}known.add(parsed[0]);}
  for(const [key,{entry,body}] of eligible){if(known.has(key))continue;const b=entry.binding,text=body.toString('utf8'),chars=Array.from(text);const partition=JSON.stringify([subject,b.scopeId]);for(const {start,end} of passageRanges(text)){const {tf,length}=termFrequencies(chars.slice(start,end).join(''));if(length)this.index.addDoc(JSON.stringify([key,b.source.sourceVersion,start,end]),partition,tf,length);}}
  this.index.watermark=sequence;this.sequence=sequence;this.signature=signature;
  // Disk cache is optional: an I/O failure does not break authoritative recall.
  await this.index.flush().catch(()=>{});
 }
 search(query,subject,scopes,{limit=8,eligible=()=>true}={}){
  if(!this.index)return [];
  const res=this.index.search(scopes.map(s=>JSON.stringify([subject,s])),query,{limit:Math.min(256,limit*8),eligible:id=>{try{return eligible(JSON.parse(id)[0]);}catch{return false;}}});
  const counts=new Map(),out=[];
  for(const hit of res.hits){const [key,version,start,end]=JSON.parse(hit.refKey);const n=counts.get(key)??0;if(n>=2)continue;counts.set(key,n+1);out.push({key,version,start,end,score:hit.score});if(out.length>=limit)break;}
  return out;
 }
}
