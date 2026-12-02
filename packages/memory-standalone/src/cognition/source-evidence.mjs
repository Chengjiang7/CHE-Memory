// [V6 ARCH-NOTE] Source identity is scoped by the authorized snapshot, not by turn
// or its concatenated text. Exact evidence uses UTF-16 half-open source coordinates.
import {sourceIdentity} from '../../../memory-filestore/src/domain/cognition-control.mjs';
import {validEvidenceSpan} from '../../../memory-filestore/src/domain/semantic-record.mjs';
export {sourceIdentity};
function resolveSource(snapshot,ref){
 if(!ref||typeof ref.sourceId!=='string'||typeof ref.sourceVersion!=='string')return null;
 const matches=r=>sourceIdentity(r)===sourceIdentity(ref)&&r.role===ref.role&&(ref.scopeId===undefined||r.scopeId===ref.scopeId);
 let actual=(snapshot.refs.get(ref.turn)??[]).find(matches);
 if(!actual)for(const rows of snapshot.refs.values()){actual=rows.find(matches);if(actual)break;}
 if(!actual)return null;
 const text=snapshot.sourceTexts?.get(sourceIdentity(actual));return typeof text==='string'?{actual,text}:null;
}
export function sourceText(snapshot,ref){return resolveSource(snapshot,ref)?.text??null;}
export function exactEvidence(snapshot,ref,span){
 const found=resolveSource(snapshot,ref);if(!found)return null;const {actual,text}=found;
 if(!Array.isArray(span)||span.length!==2||!validEvidenceSpan(text,...span))return null;
 return {scopeId:actual.scopeId,sourceId:actual.sourceId,sourceVersion:actual.sourceVersion,role:actual.role,span:[...span],spanUnit:'utf16',text:text.slice(...span)};
}
// Default event-time reconstruction preserves the existing product/benchmark API.
// A strict historical-known read additionally freezes the committed prefix.
export function readCut(state,{now,through,queryMode='reconstruct'}){
 const limit=Date.parse(now);if(!Number.isFinite(limit))throw Error('invalid read time');
 if(!['reconstruct','known'].includes(queryMode))throw Error('invalid query mode');
 if(through!==undefined&&(!Number.isSafeInteger(through)||through<0||through>state.sequence))throw Error('invalid through sequence');
 if(queryMode==='reconstruct')return through;
 let cut=0;for(const [sequence,commit] of state.commitIndex){if(sequence> (through??state.sequence)||Date.parse(commit.committedAt)>limit||!Number.isFinite(Date.parse(commit.committedAt)))break;cut=sequence;}
 return cut;
}
// A derived/recent line without a persisted quote anchor can only use a unique
// exact occurrence in the authorized source universe. Ambiguity is not evidence.
export function uniqueQuoteEvidence(snapshot,{turn,role,quote}){
 if(!Number.isSafeInteger(turn)||!['user','assistant'].includes(role)||typeof quote!=='string'||!quote)return null;
 let match=null;for(const ref of snapshot.refs.get(turn)??[]){if(ref.role!==role)continue;const text=snapshot.sourceTexts?.get(sourceIdentity(ref));if(typeof text!=='string')continue;
  for(let from=0;;){const start=text.indexOf(quote,from);if(start<0)break;from=start+1;const e=exactEvidence(snapshot,ref,[start,start+quote.length]);if(!e)continue;if(match)return null;match={...e,turn};}
 }return match;
}
// Product delivery consumes the persisted quote identity first. Never substitute a
// different same-role source if the persisted reference becomes unavailable.
export function bindDeliveryLine(snapshot,line,objects){
 const {quoteTurn:turn,quote}=line,role=line.sourceRole??'user';
 if(!Array.isArray(line.turns)||!line.turns.length||!line.turns.includes(turn)||!line.turns.every(n=>snapshot.refs.has(n))||typeof quote!=='string'||!quote)return null;
 if(snapshot.branch&&!snapshot.turns[turn-1]?.[role]?.includes(quote))return null;
 const object=objects.get(line.id)??(typeof line.id==='string'&&line.id.startsWith('acct:')?objects.get(line.id.slice(5)):undefined);
 let evidence;
 if(object&&snapshot.read.quoteEvidenceOf){
  if(object.quote!==quote||object.quoteTurn!==turn||(object.sourceRole??'user')!==role)return null;
  const anchor=snapshot.read.quoteEvidenceOf(object);if(!anchor)return null;
  const actual=(snapshot.refs.get(turn)??[]).find(r=>sourceIdentity(r)===sourceIdentity(anchor)&&r.role===role&&r.scopeId===anchor.scopeId);
  if(!actual)return null;const e=exactEvidence(snapshot,actual,anchor.span);if(!e||e.text!==quote)return null;evidence={...e,turn};
 }else evidence=uniqueQuoteEvidence(snapshot,{turn,role,quote});
 if(!evidence)return null;
 if(snapshot.branch&&snapshot.branchExcerpts&&!((snapshot.branchExcerpts.get(turn)??[]).some(x=>sourceIdentity(x.source)===sourceIdentity(evidence)&&x.source.role===role&&x.span[0]<=evidence.span[0]&&x.span[1]>=evidence.span[1])))return null;
 const source=(snapshot.refs.get(turn)??[]).find(r=>sourceIdentity(r)===sourceIdentity(evidence)&&r.role===role);if(!source)return null;
 return {...line,quoteEvidence:evidence,sourceRefs:[source],contextSourceRefs:[...new Map(line.turns.flatMap(n=>snapshot.refs.get(n)??[]).map(r=>[sourceIdentity(r),r])).values()]};
}
