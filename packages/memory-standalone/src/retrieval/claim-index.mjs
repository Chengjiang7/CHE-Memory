import {LexicalIndex} from '../../../memory-filestore/src/index/lexical.mjs';
import {termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {sourceClaims,allSourceClaims} from '../cognition/memory-demand.mjs';
import {timestamp,sharedStrong} from './query-context.mjs';
// Disposable derived index, keyed by immutable source identity + visible prefix.
// It cannot create semantic facts or see outside the request eligibility set.
export class ClaimIndex {
 constructor(root){this.index=new LexicalIndex(root,'v58-user-claims');this.claims=new Map();this.ids=new Set();}
 sync(turns,eligible){for(const i of this.ids)if(!eligible.has(i)){if(this.claims.get(i)?.length)this.index.removeDoc(String(i));this.claims.delete(i);this.ids.delete(i);}for(const i of eligible)if(!this.ids.has(i)){const claims=[...sourceClaims(turns[i]).map(c=>({...c,role:'user'})),...allSourceClaims(turns[i]).filter(c=>c.role==='assistant'&&/(?:我|咱们|我替你|我帮你).{0,24}(?:提醒|记着|记下|答应|欠|补|下回|到时候|回头)/u.test(c.text)).map(c=>({...c,types:[...new Set([...c.types,'assistant_commitment','pending'])]}))];if(claims.length){const userText=claims.map(c=>c.text).join('\n');if(userText.trim()){const {tf,length}=termFrequencies(userText);this.index.addDoc(String(i),'claims',tf,length);}this.claims.set(i,claims);}this.ids.add(i);}}
 search(q,limit=16){return this.index.search(['claims'],q,{limit}).hits.map(h=>({idx:Number(h.refKey),score:h.score,matchedStrong:h.matchedStrong}));}
 boundary(q,eligible,limit=2){return this.search(q,32).filter(r=>eligible.has(r.idx)&&r.matchedStrong>=2&&this.claims.get(r.idx)?.some(c=>c.role==='user'&&c.types.includes('boundary'))).slice(0,limit).map(r=>r.idx);}
 // Non-date prospective hints are explicit original-language waiting/commitment
 // signals. A historical commitment is never automatically classified as pending.
 prospective(q,turns,eligible,now,limit=2){const at=timestamp(now);const rows=[];for(const [i,claims] of this.claims){if(!eligible.has(i))continue;const age=(at-timestamp(turns[i].time))/86400000;if(!Number.isFinite(age)||age<0||age>90)continue;
  const pending=claims.filter(c=>(c.role==='user'||c.types.includes('assistant_commitment'))&&c.types.includes('pending')&&!c.types.includes('revision'));if(!pending.length)continue;
  const overlap=Math.max(...pending.map(c=>sharedStrong(q,c.text)));if(overlap<1&&age>14)continue;rows.push({idx:i,score:overlap*3+1/(1+age/7)});}
  return rows.sort((a,b)=>b.score-a.score||b.idx-a.idx).slice(0,limit).map(r=>r.idx);
 }
}
