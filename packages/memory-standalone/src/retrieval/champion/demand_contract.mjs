// A request-local semantic plan; only search hints, never evidence or user facts.
import {defaultPromptRegistry} from '../../runtime/prompts.mjs';
const registered=defaultPromptRegistry.get('che.memory.demand/v1');
export const DEMAND_CONTRACT=Object.freeze({version:registered.version,system:registered.instructions,maxTokens:registered.budget.maxTokens});
// R5-C: semantic mode states the query's collection scope and asserted premises in the same per-question call.
const registeredV2=defaultPromptRegistry.get('che.memory.demand/v2');
export const DEMAND_CONTRACT_V2=Object.freeze({version:registeredV2.version,system:registeredV2.instructions,maxTokens:registeredV2.budget.maxTokens});
const kinds=new Set(['fact','state','condition','collection','action','followup']);
export function semanticDemand(raw){if(!raw||!Array.isArray(raw.needs))return [];const out=[];for(const n of raw.needs.slice(0,3)){if(!n||!kinds.has(n.kind)||typeof n.query!=='string'||!n.query.trim()||n.query.length>240)continue;const query=n.query.trim();if(!out.some(x=>x.kind===n.kind&&x.query===query))out.push({kind:n.kind,query});}return out;}
export function augmentDemand(query,needs){const d=query.demand;const tags=[...new Set([...d.kinds,...needs.map(n=>n.kind).filter(k=>k!=='fact')])];return {...query,demand:{...d,kinds:tags,...Object.fromEntries(tags.map(k=>[k,true]))},semanticNeeds:needs};}

// ---- strict v2 parsers: unknown fields dropped, invalid values dropped, lengths capped (code points) ----
export const SCOPE_ROLES=Object.freeze(['借出','借入','别人欠我','我欠别人','物品','全部']);
const ROLE_SET=new Set(SCOPE_ROLES);
const EMPTY_ENTITY=new Set(['空','无','没有','不限','全部','所有','-','?','？','null','none']);
export const CLAIM_LIMITS=Object.freeze({max:3,subject:24,attribute:24,value:40,entity:24});
// One physical line of plain text: control/separator characters removed, whitespace collapsed.
function cleanText(x,max){
 if(typeof x!=='string')return '';
 const s=x.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\ufeff]/gu,' ').replace(/\s+/gu,' ').trim();
 const cps=[...s];return cps.length>max?'':s; // over-long values are not truncated into a different claim: dropped
}
const plainObject=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
/** {role, entity?} or null. Role must be one of the six stated roles; entity optional (empty/"空" = none). */
export function semanticScope(raw){
 const s=raw?.scope;if(!plainObject(s))return null;
 const role=typeof s.role==='string'?s.role.trim():'';if(!ROLE_SET.has(role))return null;
 const entity=cleanText(s.entity,CLAIM_LIMITS.entity);
 return Object.freeze(entity&&!EMPTY_ENTITY.has(entity.toLowerCase())?{role,entity}:{role});
}
/** Up to 3 {subject, attribute, value}; every field required and non-empty; duplicates dropped. */
export function semanticClaims(raw){
 const list=Array.isArray(raw?.claims)?raw.claims:[];const out=[];const seen=new Set();
 for(const c of list.slice(0,8)){
  if(out.length>=CLAIM_LIMITS.max)break;if(!plainObject(c))continue;
  const subject=cleanText(c.subject,CLAIM_LIMITS.subject),attribute=cleanText(c.attribute,CLAIM_LIMITS.attribute),value=cleanText(c.value,CLAIM_LIMITS.value);
  if(!subject||!attribute||!value)continue;
  const k=JSON.stringify([subject,attribute,value]);if(seen.has(k))continue;seen.add(k);
  out.push(Object.freeze({subject,attribute,value}));
 }
 return Object.freeze(out);
}
/** Semantic-mode collection flag: a stated collection need or a stated scope (never the lexical memoryDemand regex). */
export function semanticCollection(needs,scope){return !!scope||(needs??[]).some(n=>n?.kind==='collection');}
