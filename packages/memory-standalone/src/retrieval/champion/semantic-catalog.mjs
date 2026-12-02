import {knowledgeEligible} from '../../cognition/knowledge-state.mjs';
// [V6 ARCH-NOTE] 语义目录文本：将对象、情境、经验、知识组等生成供向量评分的行。
// B05: complete bounded overlapping units; ranking aggregates units to parent handles.
import {createHash} from 'node:crypto';
import {topicObjects} from '../../cognition/topics.mjs';
import {experienceViews} from '../../cognition/experience-recall.mjs';
import {textWindows} from '../../cognition/text-granularity.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const normalize=s=>String(s??'').normalize('NFKC').toLowerCase();
const grams=s=>{const out=new Set(),v=normalize(s);for(const w of v.match(/[a-z0-9]{2,}|[\p{Script=Han}]{2,}/gu)??[]){if(/^[a-z0-9]+$/.test(w))out.add(w);else for(let i=0;i<w.length-1;i++)out.add(w.slice(i,i+2));}return out;};
const compact=(...parts)=>parts.flat().filter(x=>typeof x==='string'&&x.trim()).join('；');
const units=(kind,handle,text)=>{const parts=textWindows(text);return parts.map((p,i)=>({kind,handle,id:kind+':'+digest([handle,i,p.text]),text:p.text,part:i+1,totalParts:parts.length,span:p.span,contentLength:text.length}));};
// Same catalogue construction can be used by foreground search and background indexing.
// No raw text is stored by this module; the authorized projection is the only source.
export function semanticCatalogue(view,{situations=[],includeOrganization=false}={}){
 const objects=topicObjects(view),rows=[];
 for(const o of objects.values()){const text=compact(o.text,o.quote,o.contexts??[]);if(text)rows.push(...units('object',o.id,text));}
 for(const key of [...new Set(situations)]){const text=compact(String(key));if(text)rows.push(...units('situation',key,text));}
 if(includeOrganization){for(const e of experienceViews(view)){if(e.text.trim())rows.push(...units('experience',e.id,e.text));}
  for(const g of view.groups??[]){if(!knowledgeEligible(g,'groups')||['inactive','merged','split'].includes(g.status)||g.redirect||g.splitInto?.length)continue;const os=(g.members??[]).map(id=>objects.get(id));if(os.length<2||os.some(o=>!o))continue;const text=compact(g.title,os.flatMap(o=>[o.subject,o.text,o.quote]));if(text)rows.push(...units('group',g.id,text));}
 }
 return rows;
}
export function prioritizeCatalogue(rows,question){const q=grams(question),scored=rows.map((r,i)=>({r,i,score:[...grams(r.text)].filter(x=>q.has(x)).length}));return scored.sort((a,b)=>b.score-a.score||a.i-b.i).map(x=>x.r);}
// The runtime always merges global scores after every bounded RPC. Unscored rows are explicit.
export async function scoreCatalogue(rows,{query,scoreBatch,batchSize=512,maxBatches=Infinity}={}){
 if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>1024)throw Error('invalid catalog batch bound');
 const ranked=[],seen=new Set();let failures=0,submitted=0;
 for(let i=0;i<rows.length&&i/batchSize<maxBatches;i+=batchSize){const batch=rows.slice(i,i+batchSize),allowed=new Map(batch.map(r=>[r.id,r]));submitted+=batch.length;
  try{const result=await scoreBatch({query,views:batch.map(({id,text})=>({id,text}))});const scores=Array.isArray(result)?result:result?.rows??[];
   for(const s of scores){const r=allowed.get(s?.id);if(!r||seen.has(s.id)||!Number.isFinite(s.score)||Math.abs(s.score)>1.001)continue;seen.add(s.id);ranked.push({...r,score:s.score});}
  }catch{failures++;}
 }
 ranked.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
 const parents=new Map(),scoredParents=new Map();const key=r=>JSON.stringify([r.kind??null,r.handle??r.id]);for(const r of rows)parents.set(key(r),(parents.get(key(r))??0)+1);for(const r of ranked)scoredParents.set(key(r),(scoredParents.get(key(r))??0)+1);
 return {ranked,coverage:{eligible:rows.length,submitted,scored:ranked.length,unscored:rows.length-ranked.length,failedBatches:failures,complete:ranked.length===rows.length,unit:'index_unit',parents:{eligible:parents.size,anyScored:scoredParents.size,fullyScored:[...parents].filter(([k,n])=>scoredParents.get(k)===n).length}}};
}

// Shared situation catalogue extraction; product warming and foreground use the same keys.
export function situationKeysOf(view){const s=view?.situations;const keys=s instanceof Map?[...s.keys()]:Array.isArray(s)?s.map(x=>typeof x==='string'?x:x?.key):s&&typeof s==='object'?Object.keys(s):[];return [...new Set(keys.filter(k=>typeof k==='string'&&k.trim()).map(k=>k.trim()))];}

// Exact shared input to the full catalogue. Empty/unbound situation labels must not become vector documents.
export function catalogueProjection(view){const objects=topicObjects(view);const situations=(Array.isArray(view.situations)?view.situations:[]).filter(s=>{const ids=s?.entries??s?.members??s?.objectIds??s?.ids??[];return Array.isArray(ids)&&ids.length&&ids.every(x=>objects.has(typeof x==='string'?x:x?.id));});return {...view,objects:[...objects.values()],situations};}

// Max passage score per knowledge handle prevents a large group from occupying every hit slot.
export function aggregateCatalogueHits(ranked,kind,floor){const seen=new Set(),out=[];for(const r of ranked){if(r.kind!==kind||r.score<floor||seen.has(r.handle))continue;seen.add(r.handle);out.push(r);}return out;}
