// [V6 ARCH-NOTE] 分支输入投影：只暴露经来源校验的 NOTE 原文片段及本分支关系/知识组，再使用共享 Champion。
// Shared branchView admits only local dependency-closed knowledge; no global rows are copied back.
// Branch-qualified Champion catalogue lane. Whole-turn lanes cannot be safely reused:
// one raw turn may contain multiple worlds. All delivered snippets are classified, verified excerpts.
import {exactEvidence,uniqueQuoteEvidence,sourceIdentity} from '../../cognition/source-evidence.mjs';
import {textWindows} from '../../cognition/text-granularity.mjs';
import {branchView,publicKnowledgeView} from '../../cognition/knowledge-query.mjs';
export function verifiedBranchProjection(snap,worldId,noteBranch){
 const initial=branchView(publicKnowledgeView(snap.read.view),worldId,noteBranch,{read:snap.read}),byId=new Map(),evidence=new Map();
 if(!initial.noteBranches.length)throw Error('knowledge branch unavailable');
 const excerpts=new Map();
 for(const o of initial.objects){if(typeof o.quote!=='string'||!o.quote.trim())continue;
  const role=o.sourceRole??'user',anchor=snap.read.quoteEvidenceOf?.(o);let e;
  if(snap.read.quoteEvidenceOf){if(!anchor)continue;const source=(snap.refs.get(o.quoteTurn)??[]).find(r=>sourceIdentity(r)===sourceIdentity(anchor)&&r.role===role&&r.scopeId===anchor.scopeId);e=source&&exactEvidence(snap,source,anchor.span);}
  else e=uniqueQuoteEvidence(snap,{turn:o.quoteTurn,role,quote:o.quote});
  if(!e||e.text!==o.quote)continue;
  const source=(snap.refs.get(o.quoteTurn)??[]).find(r=>sourceIdentity(r)===sourceIdentity(e)&&r.role===role);if(!source)continue;
  byId.set(o.id,o);evidence.set(o.id,[source]);excerpts.set(o.id,{source,span:e.span,text:e.text});
 }
 // Semantic text from a mixed source is not authoritative branch evidence. Only classified excerpts enter scoring.
 const view=branchView(publicKnowledgeView(snap.read.view),worldId,noteBranch,{read:snap.read,verifiedIds:new Set(byId.keys())}),allowed=view;
 return {view,allowed,byId,evidence,excerpts};
}
// Read adapter for the SAME Champion runtime: keep ordinal slots, but replace the
// source universe before any lexical, temporal, vector, planning or selection step.
// A projected source is not a whole original turn. No global raw vector/adjacency
// or presentation occurrence offsets are valid for these projected snippets.
export function branchChampionSnapshot(snap,worldId,noteBranch){
 const {view,byId,evidence,excerpts}=verifiedBranchProjection(snap,worldId,noteBranch);
 const turns=snap.turns.map(t=>({turn:t.turn,time:null,user:'',assistant:''})),refs=new Map(),seen=new Map();
 const objects=[],branchExcerpts=new Map(),localObjects=new Map(view.objects.map(o=>[o.id,o]));
 for(const o of byId.values()){
  const n=o.quoteTurn,role=o.sourceRole??'user',t=turns[n-1];if(!t||!snap.turns[n-1]?.time||!['user','assistant'].includes(role))continue;
  const excerpt=excerpts.get(o.id),k=JSON.stringify([sourceIdentity(excerpt.source),role,excerpt.span]);if(!seen.has(k)){seen.set(k,true);t[role]+=(t[role]?'\n':'')+o.quote;const rows=branchExcerpts.get(n)??[];rows.push(excerpt);branchExcerpts.set(n,rows);}
  t.time=snap.turns[n-1].time;const rows=refs.get(n)??[];refs.set(n,[...new Map([...rows,...evidence.get(o.id)].map(r=>[JSON.stringify([r.sourceId,r.sourceVersion,r.role]),r])).values()]);
  // Only original excerpt, local member identity and locally supported links are
  // exposed. Never pass arbitrary text/subjects/context from a mixed-source turn.
  objects.push({...localObjects.get(o.id),id:o.id,kind:'note',quote:o.quote,text:o.quote,quoteTurn:n,sourceRole:role,turns:[n],recordedTurn:n});
 }
 const projection={...view,objects};
 const ledger={view:()=>projection,version:()=>snap.read.ledger?.version()??0,coverage:()=>new Map(),uncoveredTurns:()=>[],objects:()=>objects};
 return {...snap,turns,refs,branchExcerpts,recordTurns:new Map(),read:{...snap.read,view:projection,ledger,project:()=>({view:projection}),identityEvents:[],organizationEvents:[]},branch:{worldId,noteBranch,head:view.noteBranches[0].head,eligible:view.noteBranches[0].members.length,verified:objects.length,wholeTurnExcluded:true,typeCoverage:view.branchCoverage,coverage:{eligible:view.noteBranches[0].members.length,verified:objects.length,semanticCompleteness:'unknown'}}};
}

export function branchTurnDocuments(snap){return [...snap.branchExcerpts].flatMap(([turn,rows])=>rows.flatMap((r,j)=>textWindows(r.text).map((w,i)=>({id:'branch-turn:'+snap.branch.head+':'+turn+':'+j+':'+i,kind:'turn',handle:String(turn-1),text:w.text,span:w.span.map(n=>n+r.span[0])}))));}
