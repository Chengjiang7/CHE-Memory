// [V6 ARCH-NOTE] Champion 语义向量的查询、文档预算、排序和后台 warm。依赖 persistent-catalog 的磁盘缓存；只评分或尚未向量化不能混同于不相关。
// 逻辑身份包括模型/范围等，模型或内容变化必须重新计算。
// Bounded, disposable content-addressed cache over the configured embedding provider.
// No second authority, no raw text stored in cache, and no reuse across subject/scope/model/generation.
import {createHash} from 'node:crypto';
import {PersistentCatalogue} from './persistent-catalog.mjs';
const caches=new WeakMap();
const keyOf=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const normalized=v=>{if(!Array.isArray(v)||!v.length||v.length>8192||!v.every(Number.isFinite))return null;const n=Math.hypot(...v);return Number.isFinite(n)&&n>0?Float32Array.from(v,x=>x/n):null;};
export function championVectors({store,subject,scope,authority,check,maintenance=false,documentBudget=96,signal}){
 const provider=store.vectors;
 const enabled=!!provider?.scopeIds?.has(scope);
 const stamp=()=>keyOf([subject,scope,authority,store.generation,provider?.fingerprint,store.policyFor?.(subject,scope)??null,maintenance?null:store.state.sequence]);
 const start=stamp();
 const identity=[subject,scope,authority,store.generation,provider?.fingerprint,store.policyFor?.(subject,scope)??null],namespace=keyOf(identity);
 const disk=new PersistentCatalogue(store.root,identity);
 // Content-keyed vectors can survive unrelated writes. The request guard still
 // checks the exact sequence and authority before delivery.
 let entry=caches.get(store);if(!entry||entry.stamp!==namespace){entry={stamp:namespace,docs:new Map(),bytes:0};caches.set(store,entry);}
 const queryCache=new Map();let remaining=documentBudget;
 const guard=async()=>{signal?.throwIfAborted();await check();if(store.vectors!==provider||!provider?.scopeIds?.has(scope)||stamp()!==start)throw Error('embedding snapshot changed');};
 async function batch(texts){await guard();const result=await provider.embed(texts,Math.min(provider.queryTimeoutMs??2000,15000),[scope],{signal});await guard();if(!Array.isArray(result)||result.length!==texts.length)throw Error('incomplete embedding response');return result.map(normalized);}
 async function query(text){if(!enabled)throw Error('embedding scope unavailable');await guard();text=text.slice(0,2400);if(!queryCache.has(text)){const [v]=await batch([text]);if(!v)throw Error('invalid query embedding');queryCache.set(text,v);}return queryCache.get(text);}
 async function loadViews(views,dimension){
  const unique=new Map(views.map(v=>[keyOf(v.text),v.text])),request=new Map();
  const retain=(k,v)=>{request.set(k,v);while(entry.docs.size&&(entry.docs.size>=4096||entry.bytes+v.byteLength>16*1024*1024)){const first=entry.docs.keys().next().value;entry.bytes-=entry.docs.get(first).byteLength;entry.docs.delete(first);}if(entry.docs.has(k))entry.bytes-=entry.docs.get(k).byteLength;entry.docs.set(k,v);entry.bytes+=v.byteLength;};
  for(const k of unique.keys()){let v=entry.docs.get(k);if(v&&(!dimension||v.length===dimension)){request.set(k,v);if(maintenance){const stored=await disk.read(k);if(!stored||stored.length!==v.length){await guard();await disk.write(k,v);}}continue;}v=normalized(await disk.read(k));if(v&&(!dimension||v.length===dimension))retain(k,v);}
  const missing=[...unique].filter(([k])=>!request.has(k)),planned=Math.min(missing.length,remaining);remaining-=planned;
  for(let i=0;i<planned;i+=32){const part=missing.slice(i,Math.min(i+32,planned));let vs;try{vs=await batch(part.map(([,t])=>t));}catch{break;}for(let j=0;j<part.length;j++){const v=vs[j];if(!v||(dimension&&v.length!==dimension))continue;const k=part[j][0];await guard();if(maintenance)await disk.write(k,v);retain(k,v);}}
  await guard();return request;
 }
 function validate(views){if(!Array.isArray(views)||views.length>1024||new Set(views.map(v=>v.id)).size!==views.length||views.some(v=>typeof v.id!=='string'||typeof v.text!=='string'||!v.text.trim()||v.text.length>2400))throw Error('invalid semantic vector batch');}
 async function score({query:text,views}){return disk.lease(async()=>{
  if(!enabled)throw Error('embedding scope unavailable');validate(views);const q=await query(text),rows=[],docs=await loadViews(views,q.length);let failures=0;
  for(const v of views){const d=docs.get(keyOf(v.text));if(!d||d.length!==q.length){failures++;continue;}let s=0;for(let j=0;j<q.length;j++)s+=q[j]*d[j];rows.push({id:v.id,score:Math.max(-1,Math.min(1,s))});}
  return {rows,failures,...(failures?{error:'bounded or unavailable semantic embeddings'}:{})};
 });}
 // The maintenance denominator is a content-addressed set of unique vector documents,
 // not catalogue rows or model attempts. Only disk publication counts as completion.
 function plan(views){return [...new Set(views.map(v=>keyOf(v.text)))].sort().map(key=>({id:`${namespace}:${key}`,key,namespace}));}
 async function observe(units){const out=new Map();return disk.lease(async()=>{const dimension=await disk.readDimension();for(const u of units){if(u.namespace!==namespace){out.set(u.id,'superseded');continue;}const v=normalized(await disk.read(u.key));out.set(u.id,dimension&&v?.length===dimension?'completed':'pending');}return out;});}
 async function warm(views){return disk.lease(async()=>{if(!enabled||!maintenance)throw Error('semantic maintenance unavailable');let indexed=0;const dimension=views.length?(await query(views[0].text)).length:0;if(dimension){await guard();await disk.writeDimension(dimension);}for(let i=0;i<views.length;i+=128){const part=views.slice(i,i+128);validate(part);const docs=await loadViews(part,dimension);indexed+=part.filter(v=>docs.has(keyOf(v.text))).length;}await guard();const removed=await disk.prune(new Set(views.map(v=>keyOf(v.text))),{check:guard,ownLease:true});const namespacesRemoved=await disk.collectNamespaces({check:guard,retireBeforeGeneration:store.generation});await guard();return {status:indexed===views.length?'completed':'partial',eligible:views.length,indexed,removed,namespacesRemoved,namespaceCollection:'retired_generation_only',taskProgress:indexed+':'+views.length};});}
 return {enabled,query,score,warm,plan,observe,namespace};

}
