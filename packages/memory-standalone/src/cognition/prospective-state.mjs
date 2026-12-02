// Materialized event projection from audited Tiered Dream objects. The Ledger
// remains the source of truth; no second store or response-feedback is needed.
import {parseTemporal,dateMatches} from './temporal-parser.mjs';
const STATES=new Set(['open','completed','cancelled','rescheduled','conflict','unknown','historical']);
const terminal=new Set(['completed','cancelled','historical','conflict']);
const kinds=new Set(['event','commitment','goal','state']);
const shift=(day,n)=>new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
export function validateIntent(intent,quote){
 if(intent===undefined)return undefined;
 if(!intent||typeof intent!=='object'||Array.isArray(intent)||Object.keys(intent).some(k=>!['state','timing','trigger'].includes(k))||!STATES.has(intent.state)||typeof intent.timing!=='string'||typeof intent.trigger!=='string'||intent.timing.length>128||intent.trigger.length>256||typeof quote!=='string'||(intent.timing&&!quote.includes(intent.timing))||(intent.trigger&&!quote.includes(intent.trigger)))throw new Error('invalid source-grounded intention');
 return {state:intent.state,timing:intent.timing,trigger:intent.trigger};
}
function status(e){return e.intent?.state??(terminal.has(e.status)?e.status:'unknown');}
// Date math is performed on verbatim evidence, never on the generated summary.
function dates(e){if(!e.intent?.timing)return [];return parseTemporal(e.quote,e.day).filter(r=>!r.invalid&&!r.ambiguous&&!r.referenceAmbiguous&&!r.contextOnly&&r.roleHint!=='previous'&&r.rawText===e.intent.timing);}
export function projectIntention(entry,tier,day){
 if(!kinds.has(entry.kind)&&!entry.intent)return null;
 const evolution=tier==='archive'?entry.evolution:[entry];if(!evolution?.length)return null;
 // Stable archive ID represents the audited same-event relationship. Do not
 // merge independently-created objects simply because their names look alike.
 const chain=[...evolution].sort((a,b)=>a.day.localeCompare(b.day)||(Date.parse(a.recordedAt??a.day)-Date.parse(b.recordedAt??b.day)));
 const last=chain.at(-1);let state=entry.intent?.state??status(last);
 if(tier==='archive'&&terminal.has(entry.status))state=entry.status;
 if(tier==='archive'&&entry.status==='updated'&&!last.intent)state='unknown';
 if(chain.some(e=>e!==last&&e.day===last.day&&(!e.recordedAt||!last.recordedAt||e.recordedAt===last.recordedAt)&&e.intent&&last.intent&&e.intent.state!==last.intent.state))state='conflict';
 const dated=chain.filter(e=>e.intent?.timing);const lastDated=dated.at(-1);
 // A verified completion/cancellation is not an open obligation. A revision
 // without a new grounded date does not inherit an obsolete date.
 const activeDates=terminal.has(state)||state==='unknown'||state==='rescheduled'&&!last.intent?.timing?[]:lastDated?dates(lastDated):[];
 const today=activeDates.some(r=>dateMatches(r,day));const tomorrow=activeDates.some(r=>dateMatches(r,shift(day,1)));
 const pending=state==='open'||state==='rescheduled';
 const current=terminal.has(state)?'closed':today?'today':tomorrow?'tomorrow':pending&&!activeDates.length?'followup':'none';
 const obsolete=chain.flatMap((step,i)=>(['completed','cancelled','historical'].includes(state)||state!=='conflict'&&chain.slice(i+1).some(x=>x.intent?.state==='rescheduled'))?dates(step).filter(r=>!r.recurrence).map(r=>({turn:step.quoteTurn,role:step.sourceRole??'user',quote:step.quote,expression:r.rawText})):[]);
 return {id:entry.id,tier,state,current,day,entity:entry.entity,topic:entry.topic,turns:[...entry.turns],latestTurns:[...last.turns],oldTurns:chain.slice(0,-1).flatMap(x=>x.turns),dateSourceTurns:lastDated?.turns??[],authority:'audited_source_hypothesis',dateExpressions:activeDates.map(r=>r.rawText),obsolete,text:entry.summary??entry.text};
}
export function rankIntentions(rows,limit=8){
 const rank={today:4,tomorrow:3,followup:2,closed:0,none:0};return rows.filter(Boolean).filter(r=>rank[r.current]>0).sort((a,b)=>rank[b.current]-rank[a.current]||a.id.localeCompare(b.id)).slice(0,limit);
}
export function visibleIntentions({daily=[],archive=[],day,visible}){
 const out=[];for(const [tier,entries] of [['daily',daily],['archive',archive]])for(const e of entries){if(!e.turns?.length||!e.turns.every(visible))continue;const row=projectIntention(e,tier,day);if(row)out.push(row);}return out;
}

// A closure may suppress only the precise earlier date occurrence in the same
// audited event, never every date in a source or a similar event.
export function obsoleteDate(rows,turn,role,raw,record){
 return rows.some(e=>e.obsolete.some(o=>{if(o.turn!==turn||o.role!==role||o.expression!==record.rawText)return false;const start=raw.indexOf(o.quote);return start>=0&&raw.indexOf(o.quote,start+1)<0&&record.span[0]>=start&&record.span[1]<=start+o.quote.length;}));
}
