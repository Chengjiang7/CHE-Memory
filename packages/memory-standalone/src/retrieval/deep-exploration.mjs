// [V6 ARCH-NOTE] 按需深度探索的候选排序/范围收窄/访问去重。局部探索预算必须明确报告范围与覆盖，不能破坏快照约束。
// Request-local evidence exploration. Never a source of facts or permissions.
// Explicit conversation IDs take precedence; otherwise a gap > 30 min or invisible turn
// terminates a chronological segment. No segment may cross the supplied visibility boundary.
const key=q=>q.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
const isoDay=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(s)&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString().slice(0,10)===s;
export function searchWindows(raw,queries,day){
 const out=new Map();if(!Array.isArray(raw))return out;
 for(const w of raw.slice(0,2)){if(!w||typeof w.query!=='string'||!queries.includes(w.query)||!isoDay(w.from)||!isoDay(w.to)||w.from>w.to||w.to>day)continue;
  if(!out.has(w.query))out.set(w.query,{from:w.from,to:w.to});}
 return out;
}
export class DeepExploration {
 constructor({turns,times,eligible,dayOf,rounds=3}){
  this.turns=turns;this.times=times;this.eligible=new Set(eligible);this.dayOf=dayOf;this.rounds=rounds;this.visited=new Set();this.queries=new Set();this.trace=[];this.segments=new Map();this.members=new Map();this.turnRanks=new Map();this.sessionRanks=new Map();
  let prev=null,segment=null;for(const i of [...this.eligible].sort((a,b)=>a-b)){
   const t=turns[i],p=prev===null?null:turns[prev];const id=t?.sessionId??t?.conversationId??null,prior=p?.sessionId??p?.conversationId??null;
   if(prev===null||i!==prev+1||id!==prior||!Number.isFinite(times[i])||times[i]<times[prev]||times[i]-times[prev]>1800000)segment=i;
   this.segments.set(i,segment);if(!this.members.has(segment))this.members.set(segment,[]);this.members.get(segment).push(i);prev=i;
  }
 }
 mark(indices){for(const i of indices)if(this.eligible.has(i))this.visited.add(i);}
 accept(queries){const out=[];for(const q of queries){if(typeof q!=='string'||!q.trim()||q.length>240)continue;const k=key(q);if(this.queries.has(k)||this.queries.size>=this.rounds*2)continue;this.queries.add(k);out.push(q);if(out.length>=2)break;}return out;}
 rank({query,lex=[],vector=[],reranked=[],window=null,limit=4}){
  const visible=i=>this.eligible.has(i)&&(!window||(this.dayOf(this.times[i])>=window.from&&this.dayOf(this.times[i])<=window.to));
  const lanes=[lex,vector,reranked].map(l=>[...new Set(l.filter(visible))]);const candidates=new Set(lanes.flat());const currentTurn=new Map(),currentSession=new Map();
  for(const lane of lanes){const seen=new Set();let sr=0;for(const [r,i] of lane.entries()){
    const add=1/(60+r+1),s=this.segments.get(i);currentTurn.set(i,(currentTurn.get(i)??0)+add);
    if(!seen.has(s)){seen.add(s);currentSession.set(s,(currentSession.get(s)??0)+1/(60+(++sr)));}
  }}
  for(const [i,v] of currentTurn)this.turnRanks.set(i,(this.turnRanks.get(i)??0)+v);
  for(const [i,v] of currentSession)this.sessionRanks.set(i,(this.sessionRanks.get(i)??0)+v);
  const score=i=>(currentTurn.get(i)??0)+0.25*(currentSession.get(this.segments.get(i))??0)+0.15*(this.turnRanks.get(i)??0)+0.05*(this.sessionRanks.get(this.segments.get(i))??0);
  const ranked=[...candidates].sort((a,b)=>score(b)-score(a)||a-b),fresh=ranked.filter(i=>!this.visited.has(i));
  // Allocate direct hits first, then at most two visible neighbours of the best hit.
  const out=fresh.slice(0,Math.max(1,limit-2));for(const a of fresh.slice(0,2)){for(const offset of [-1,1,-2,2]){const i=a+offset;if(out.length>=limit)break;if(visible(i)&&this.segments.get(i)===this.segments.get(a)&&!this.visited.has(i)&&!out.includes(i))out.push(i);}if(out.length>=limit)break;}
  for(const i of fresh)if(out.length<limit&&!out.includes(i))out.push(i);
  this.trace.push({query,window,ranked:ranked.slice(0,32).map(i=>i+1),proposed:out.map(i=>i+1),sessions:[...currentSession.keys()].map(i=>i+1),visited:this.visited.size});
  return out;
 }
}
