import {intentEligibility} from './lifecycle.mjs';
// Derived views only: all inputs must already be authorized and visible. No fact
// or identity is certified by a model label, similarity score or catalog count.
import {termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {createHash} from 'node:crypto';
const day=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const key=r=>JSON.stringify([r.sourceId,r.sourceVersion]);
export function validDay(s){if(!day(s))throw new Error('invalid effective date');return s;}
// Separate knowledge time (caller filters commit/source cut) from hypothesized
// valid time. Open endpoints are unknown, NOT infinite confirmed applicability.
export function effectiveView(object,validAt){
 validDay(validAt);
 const compatible=[],excluded=[],unknown=[];
 for(const v of object.versions){
  if(v.validFrom&&validAt<v.validFrom||v.validUntil&&validAt>v.validUntil){excluded.push(v);continue;}
  if(v.validFrom&&v.validUntil)compatible.push(v);else unknown.push(v);
 }
 return {date:validAt,compatible,unknown,excluded:excluded.map(v=>v.revision),authority:'model_hypothesis',status:compatible.length===1&&!unknown.length?'single_interval_hypothesis':compatible.length+unknown.length?'ambiguous_or_open_interval':'no_compatible_interval',currentStateConfirmed:false};
}
// Only direct lineage references establish revision graph edges, not chronology.
// A later revision can fork an earlier one. Never suppress a pending intention
// solely because a conflicting branch was generated later.
export function revisionHeads(versions){
 const ids=new Map(versions.map(v=>[v.revision,v])),parents=new Set();let missing=false;
 for(const v of versions)for(const p of v.lineage??[]){if(p.id!==v.id)continue;const prior=ids.get(p.revision);if(prior&&prior.revision!==v.revision&&prior.sequence<v.sequence)parents.add(p.revision);else missing=true;}
 const heads=versions.filter(v=>!parents.has(v.revision));return {heads,conflict:missing||heads.length!==1,missingParent:missing};
}
// All retained source spans/revisions are represented. Long text is windowed
// rather than clipped at the front; content IDs permit reuse by the persistent
// embedding cache. The caller controls the *scan* budget and reports coverage.
const unique=a=>[...new Set(a.filter(Boolean))];
function windows(text,width=800){const chars=Array.from(String(text??''));const out=[];for(let i=0;i<chars.length;i+=Math.floor(width*.8)){out.push(chars.slice(i,i+width).join(''));if(i+width>=chars.length)break;}return out;}
export function objectRepresentations(o){
 const current=o.current,vs=o.versions;
 const parts=[['summary',current.text],...unique(vs.flatMap(v=>(v.claims??[]).map(c=>c.quote))).map(text=>['evidence',text]),...unique(vs.map(v=>v.text)).map(text=>['history',text])];
 if(current.status==='pending'||o.prospective)parts.push(['intention',`${current.text}\n${unique((current.claims??[]).map(c=>c.quote)).join('\n')}`]);
 const distinct=new Set();return parts.flatMap(([view,text])=>windows(text).map(text=>[view,text])).filter(([,text])=>text.trim()&&!distinct.has(text)&&distinct.add(text)).map(([view,text])=>({view,text,id:createHash('sha256').update(JSON.stringify([o.id,view,text])).digest('hex')}));
}
function termScore(q,text){const terms=termFrequencies(text).tf;return q.reduce((n,t)=>n+Number(terms.has(t)),0);}
export function rankObjectCatalog(objects,query,{objectId,kind,validAt,onlyPending=false,viewsByObject}={}){
 const q=[...termFrequencies(query).tf.keys()];return objects.filter(o=>(!objectId||o.id===objectId)&&(!kind||o.current.kind===kind)&&(!onlyPending||o.prospective)).map(o=>{
  const views=viewsByObject?.get(o.id)??objectRepresentations(o);const viewScores={};for(const v of views)viewScores[v.view]=Math.max(viewScores[v.view]??0,termScore(q,v.text));const score=Math.max(0,...Object.values(viewScores));
  return {...o,score,viewScores,...(validAt?{effective:effectiveView(o,validAt)}:{})};
 }).filter(o=>!q.length||o.score>0||objectId===o.id).sort((a,b)=>b.score-a.score||b.current.sequence-a.current.sequence||a.id.localeCompare(b.id));
}
export function catalogPage(matching,{limit,offset=0,cut,query='',kind,objectId,validAt,onlyPending=false}){
 const objects=matching.slice(offset,offset+limit);const all=matching.length<=limit+offset;
 return {objects,coverage:{kind:'derived_object_catalog',exhaustiveCatalog:offset===0&&all,semanticCompleteness:'unknown',eventIdentity:'hypothesis',throughSequence:cut,matched:matching.length,returned:objects.length,offset,nextOffset:all?null:offset+objects.length,scope:{query,kind:kind??null,objectId:objectId??null,validAt:validAt??null,onlyPending},uniqueSourceCount:new Set(objects.flatMap(o=>o.versions.flatMap(v=>v.sourceRefs.map(key)))).size}};
}
// Relevance/cooldown are advisory; no autonomous action or claim of completion.
export function intentionWindow(o,{day:today,now,previouslyMentioned=false}={}){if(today)validDay(today);return intentEligibility(o,{now:now??today,previouslyMentioned});}
