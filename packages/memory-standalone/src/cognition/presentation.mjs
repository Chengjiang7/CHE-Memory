// Presentation is a host observation, never inferred from candidate selection.
// Identity is exact source version + UTF-16 date span + civil occurrence day.
import {parseTemporal,dueDateCandidates} from './temporal-parser.mjs';
import {localDay} from './structured-r4.mjs';
export const occurrenceKey=(ref,span,day)=>JSON.stringify([ref.sourceId,ref.sourceVersion,span[0],span[1],day]);
export function actionableOccurrences(text,recordedAt,zone,now){
 const base=localDay(recordedAt,zone),day=localDay(now,zone);if(!base||!day||Date.parse(recordedAt)>Date.parse(now))return [];
 return dueDateCandidates(parseTemporal(text,base),day,{conservative:true}).filter(x=>!x.record.uncertain).map(({record:r})=>({span:r.span,quote:r.rawText,day}));
}
export function presentationObservations(events){const map=new Map();for(const e of events.filter(e=>e.kind==='source_presented').sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||a.sequence-b.sequence))map.set(occurrenceKey(e,[e.start,e.end],e.day),e);return map;}
