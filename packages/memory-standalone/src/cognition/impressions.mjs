import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeName, issue } from '../../../memory-filestore/src/storage/fsio.mjs';
import { termFrequencies } from '../../../memory-filestore/src/index/tokenizer.mjs';
import { impressionEntry, impressionDraft } from '../../../memory-filestore/src/domain/impression.mjs';
import { assertValid, changeDraft } from '../../../memory-filestore/src/domain/schema.mjs';
export const MAX_SELF_BLOCK_CHARS = 2000;

/** Ledger-backed facade. Legacy paths are import sources only, never authority for new writes. */
export class ImpressionStore {
  constructor(dataRoot, subjectId, store, auth) {
    this.dir = path.join(dataRoot, 'impressions'); this.subjectId = subjectId;
    this.store = store; this.auth = auth; this.cache = new Map();
  }
  fileFor(scopeId) { return path.join(this.dir, safeName(`${this.subjectId}:${scopeId}`) + '.json'); }
  eventsFileFor(scopeId) { return path.join(this.dir, safeName(`${this.subjectId}:${scopeId}`) + '.events.ndjson'); }
  authorize(scopeId, write = false) {
    const e = this.auth.context(this.store, { scopeId });
    this.store.checked(e,e.authorizedScope,write?'apply':'recall',write);
    this.store.validateScope(e.authorizedScope,e,write?'apply':'recall');
    return e;
  }
  async history(scopeId, id) {
    const e = this.authorize(scopeId);
    await this.store.tail;
    this.authorize(scopeId);
    const out = [];
    for (const r of this.store.state.records.values()) {
      if (!this.store.canReadRecord(r,e,e.authorizedScope)) continue;
      const entry = impressionEntry(r);
      if (entry && (!id || entry.id === id)) out.push(entry);
    }
    return out;
  }
  async load(scopeId) {
    const entries = new Map();
    for (const entry of await this.history(scopeId)) if ((entries.get(entry.id)?.version??0)<entry.version) entries.set(entry.id,entry);
    return { schema:'che.memory.impressions/v2', subjectId:this.subjectId,scopeId,entries:[...entries.values()] };
  }
  async rebuild(scopeId) { return this.load(scopeId); }
  async list(scopeId, {kind,observer,observed}={}) {
    return (await this.load(scopeId)).entries.filter(e=>(!kind||e.kind===kind)&&(!observer||e.observer===observer)&&(!observed||e.observed===observed));
  }
  async upsert(scopeId, entry) {
    const e=this.authorize(scopeId,true);
    return this.store.enqueue(async()=>{
      const {draft,result}=impressionDraft(this.store,e,[entry],`impression:${randomUUID()}`);
      await this.store.apply(assertValid('ChangeDraft',changeDraft,draft,'impression.apply'),e); return result[0];
    });
  }
  // Opt-in migration: replay legacy events in order, never trust a stale snapshot over the log.
  async importLegacy(scopeId) {
    this.authorize(scopeId,true);
    let raw; try {raw=await fs.readFile(this.eventsFileFor(scopeId),'utf8');} catch(e){if(e.code==='ENOENT')return {imported:0};throw e;}
    let imported=0; const errors=[];
    for(const line of raw.split('\n').filter(Boolean)) {
      let row;try{row=JSON.parse(line).entry;}catch{errors.push('invalid legacy event');continue;}
      if(!row?.id)continue;
      try {
        const prior=(await this.history(scopeId,row.id)).at(-1);
        if((prior?.version??0)>=row.version)continue;
        await this.upsert(scopeId,{...row,expectedVersion:row.version-1});imported++;
      }catch(e){errors.push(`${row.id}@${row.version}: ${e.code??e.message}`);}
    }
    return {imported,errors};
  }
  async query(scopeId, queryText, limit = 5) {
    const state = await this.load(scopeId);
    if (!state.entries.length) return [];
    const qTerms = new Set(termFrequencies(String(queryText ?? '')).tf.keys());
    if (!qTerms.size) return state.entries.slice(0, limit);
    const qChars = new Set(Array.from(String(queryText ?? '').replace(/[\s\p{P}]+/gu, '')));
    const scored = state.entries.map(entry => {
      const text = `${entry.topic} ${entry.observed} ${entry.summary}`;
      const docTerms = termFrequencies(text).tf;
      let bigramOverlap = 0;
      for (const t of qTerms) if (docTerms.has(t)) bigramOverlap++;
      const dChars = new Set(Array.from(text.replace(/[\s\p{P}]+/gu, '')));
      let charOverlap = 0;
      for (const ch of qChars) if (dChars.has(ch)) charOverlap++;
      const score = (bigramOverlap / Math.max(1, qTerms.size)) * 0.75 + (charOverlap / Math.max(1, qChars.size)) * 0.25;
      return { entry, score };
    }).filter(x => x.score >= 0.15);
    return scored
      .sort((a, b) => b.score - a.score || b.entry.version - a.entry.version)
      .slice(0, limit)
      .map(x => x.entry);
  }
}
