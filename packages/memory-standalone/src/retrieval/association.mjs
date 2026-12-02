import {AnchorLexical,associationText} from './due-association-v51.mjs';
import {sharedStrong,timestamp} from './query-context.mjs';
import {relationHint} from './retrieval-v53.mjs';
export class ScoredAnchorLexical extends AnchorLexical {
 scored(anchor,turns,eligible){return this.index.search(['visible-history'],associationText(turns[anchor]),{limit:32,eligible:k=>eligible.has(Number(k))}).hits.map(h=>({idx:Number(h.refKey),score:h.score,matchedStrong:h.matchedStrong}));}
}
export function selectSeeds(primary,due,state=[],turns=null,question=''){
 const task=turns?primary.filter(i=>sharedStrong(question,associationText(turns[i]))>=1):primary;
 // Retain a task seed for semantic-only implicit matches; second task/date seeds only with nonduplicate content.
 const proposed=[task[0]??primary[0],due[0],state[0],task[1],due[1]].filter(Number.isInteger);
 const result=[];for(const i of new Set(proposed)){if(turns&&result.some(j=>turns[j].time===turns[i].time&&associationText(turns[j]).trim()===associationText(turns[i]).trim()))continue;result.push(i);if(result.length>=3)break;}
 return result;
}
// Stop broad expansion for a direct, high lexical overlap request with no
// observed state, condition, collection, or prospective need. This is a hint,
// not a proof of sufficiency; one seed is retained for complementary evidence.
export function gapSeeds(primary,due,state,turns,query){
 const seeds=selectSeeds(primary,due,state,turns,query.ranking);
 const d=query.demand??{};
 if(d.direct&&!d.collection&&!d.state&&!d.condition&&!d.action&&!d.followup&&!due.length&&!state.length&&primary.length&&sharedStrong(query.raw,associationText(turns[primary[0]]))>=3)return seeds.slice(0,1);
 return seeds;
}
export function rankRelated({anchor,lexical=[],vector=[],eligible,turns,signals,question,cosMin=.70,chronologicalOrder=null,times=null}){
 const rows=new Map();
 for(const [rank,h] of lexical.entries())if(eligible.has(h.idx))rows.set(h.idx,{idx:h.idx,lex:h.score,strong:h.matchedStrong,rrf:1/(61+rank)});
 for(const [rank,h] of vector.entries())if(eligible.has(h.idx)&&Number.isFinite(h.score)){const r=rows.get(h.idx)??{idx:h.idx,lex:0,strong:0,rrf:0};r.cos=h.score;r.rrf+=1/(61+rank);rows.set(h.idx,r);}
 const keys=new Set((signals[anchor]??[]).map(x=>x.key));const origin=associationText(turns[anchor]).trim();
 // Reuse the caller's visible chronological index across seeds. Standalone callers parse each
 // timestamp at most once, rather than performing date parsing inside every sort comparison.
 const memo=new Map(),timeAt=i=>{if(times)return times[i];if(!memo.has(i))memo.set(i,timestamp(turns[i]?.time));return memo.get(i);};
 // Exact structured slots must be discoverable even outside both top-K rankings.
 // Reuse the same visible source and give only a bounded, recency-ordered slot lane.
 if(keys.size){const slotOnly=[...eligible].filter(i=>i!==anchor&&!rows.has(i)&&(signals[i]??[]).some(s=>keys.has(s.key))).sort((a,b)=>(timeAt(b)-timeAt(a)||0)||b-a).slice(0,4);
  for(const [rank,idx] of slotOnly.entries())rows.set(idx,{idx,lex:0,strong:0,rrf:.5/(61+rank)});}
 const visibleOrder=chronologicalOrder??new Map([...new Set([...eligible,anchor])].sort((a,b)=>(timeAt(a)-timeAt(b)||0)||a-b).map((i,r)=>[i,r]));const at=timeAt(anchor);
 return [...rows.values()].filter(r=>{
  if(r.idx===anchor)return false;const candidate=associationText(turns[r.idx]).trim();if(!candidate||(candidate===origin&&turns[r.idx].time===turns[anchor].time))return false;
  r.slot=(signals[r.idx]??[]).some(x=>keys.has(x.key));r.overlap=sharedStrong(origin,candidate);r.queryOverlap=sharedStrong(question,candidate);
  r.relation=relationHint(anchor,r.idx,turns,signals);
  return r.slot||((r.cos??0)>=cosMin&&r.overlap>=1)||(r.strong>=3&&r.overlap>=2);
 }).map(r=>({...r,score:r.rrf*(1+((timeAt(r.idx)>at||(timeAt(r.idx)===at&&r.idx>anchor))?.1:0)+(Math.abs((visibleOrder.get(r.idx)??Infinity)-(visibleOrder.get(anchor)??-Infinity))<=2?.05:0))+(r.slot?.012:0)+(r.relation==='possible_update'?.002:0)})).sort((a,b)=>b.score-a.score||a.idx-b.idx);
}
export function addRelated(cands,rankings,make,question,{competitive=true,protect=12,max=24,maxPreviewBytes=21600,estimate=c=>Math.min(Buffer.byteLength(c.text??''),c.role==='due_anchor'?1200:750)}={}){
 const primary=cands.filter(c=>c.role==='retrieved'||c.roles?.includes('retrieved'));const protectedIds=new Set(primary.slice(0,protect).map(c=>c.idx));
 for(const a of rankings)protectedIds.add(a.anchor);
 const related=[],replaced=[],added=[],rejected=[],counts=new Map(),seenPairs=new Set(),globallyUsed=new Set();
 let bytes=cands.reduce((n,c)=>n+estimate(c),0);
 for(let round=0;round<2;round++)for(const {anchor,ranked} of rankings){
  if((counts.get(anchor)??0)>=2||!cands.some(c=>c.idx===anchor))continue;
  for(const r of ranked.slice(0,8)){
   const pair=`${anchor}:${r.idx}`;if(seenPairs.has(pair)||r.idx===anchor)continue;
   if(!globallyUsed.has(r.idx)&&globallyUsed.size>=4)continue;
   const check=make(r.idx);if(cands.some(x=>x.idx!==r.idx&&x.time===check.time&&(x.searchText??x.text).trim()===(check.searchText??check.text).trim()))continue;
   let c=cands.find(x=>x.idx===r.idx);
   if(!c){const proposed=make(r.idx), cost=estimate(proposed);
    if(cands.length<max&&bytes+cost<=maxPreviewBytes){c=proposed;cands.push(c);bytes+=cost;added.push(c.turn);}
    else {const evict=cands.findLastIndex(x=>x.role==='retrieved'&&!protectedIds.has(x.idx)&&!globallyUsed.has(x.idx)&&!x.roles?.some(y=>y!=='retrieved')&&bytes-estimate(x)+cost<=maxPreviewBytes&&(!competitive||(()=>{const incoming=sharedStrong(question,proposed.searchText??proposed.text),outgoing=sharedStrong(question,x.searchText??x.text);return incoming>outgoing||(incoming===outgoing&&incoming>0);})()));
     if(evict<0){rejected.push(proposed.turn);continue;}replaced.push(cands[evict].turn);bytes+=cost-estimate(cands[evict]);c=proposed;cands.splice(evict,1,c);}
   }
   c.roles=[...new Set([...(c.roles??[c.role]),'related'])];c.anchorIdxs=[...new Set([...(c.anchorIdxs??[]),anchor])];
   seenPairs.add(pair);globallyUsed.add(r.idx);protectedIds.add(r.idx);counts.set(anchor,(counts.get(anchor)??0)+1);
   related.push({idx:r.idx,anchor,score:r.score,cos:r.cos??null,lex:r.lex,slot:r.slot,relation:r.relation??'possible_supplement'});break;
  }
 }
 if(cands.length>max)throw Error('candidate budget exceeded');return {related,replaced,added,rejected};
}
