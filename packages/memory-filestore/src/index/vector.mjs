// [V6 ARCH-NOTE] 底层记录向量索引，与 standalone Champion 的 semantic-catalogue 持久索引不同。前者按记录召回，后者按知识目录文本生成向量；都不是第二个权威库。
import {TIERED_CLASS,tieredReadable} from '../domain/tiered-dream.mjs';
import {SEMANTIC_CLASS,semanticReadable,semanticIndexRaw} from '../domain/semantic-record.mjs';
import {annCandidates,invalidateANN} from './usearch-backend.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeName, json, readJSONIfExists, writeAtomic } from '../storage/fsio.mjs';
import { refKey } from '../storage/ledger.mjs';
import { scopeMemberKey } from '../storage/state.mjs';
import { documentText } from './doc-text.mjs';

function normalized(vector) {
  if (!Array.isArray(vector) || !vector.length || vector.length > 8192 || !vector.every(Number.isFinite)) return undefined;
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) sumSq += vector[i] * vector[i];
  const length = Math.sqrt(sumSq);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / length;
  return out;
}

function dotFloat32(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/**
 * Optional local/remote semantic index (EverOS-inspired disposable derived view).
 * Uses append-only NDJSON log + in-memory Float32Array vectors to avoid O(N) full-file
 * rewrites on every incremental refresh, while remaining 100% rebuildable from the ledger.
 */
export class VectorIndex {
  constructor(root, { fingerprint, scopeIds, embed, queryTimeoutMs = 2000, refreshTimeoutMs = 15000 }) {
    this.dir = path.join(root, 'indexes', 'vectors');
    this.fingerprint = fingerprint;
    this.scopeIds = new Set(scopeIds);
    this.embed = embed;
    this.queryTimeoutMs = queryTimeoutMs;
    this.refreshTimeoutMs = refreshTimeoutMs;
    this.partitions = new Map();
    this.refreshLocks = new Map();
  }

  async partition(subjectId, scopeId, generation) {
    const partition = scopeMemberKey(subjectId, scopeId);
    const cached = this.partitions.get(partition);
    if (cached?.generation === generation) return cached;

    const base = safeName(partition);
    const ndjsonFile = path.join(this.dir, base + '.ndjson');
    const legacyFile = path.join(this.dir, base + '.json');
    const docs = new Map();
    let revision = 'empty';
    let staleCount = 0;
    let dim = null;

    let loadedFromLog = false;
    try {
      const raw = await fs.readFile(ndjsonFile, 'utf8');
      const lines = raw.split('\n').filter(l => l.trim());
      if (lines.length) {
        const header = JSON.parse(lines[0]);
        if (header?.type === 'header' && header.fingerprint === this.fingerprint && header.generation === generation) {
          loadedFromLog = true;
          revision = header.revision ?? 'log';
          dim = Number.isInteger(header.dim) ? header.dim : null;
          for (let i = 1; i < lines.length; i++) {
            try {
              const entry = JSON.parse(lines[i]);
              if (entry?.op === 'put' && typeof entry.key === 'string' && Array.isArray(entry.vector)) {
                const vec = normalized(entry.vector);
                if (vec && (dim === null || vec.length === dim)) {
                  if (dim === null) dim = vec.length;
                  if (docs.has(entry.key)) staleCount++;
                  docs.set(entry.key, { key: entry.key, vector: vec });
                }
                if (entry.revision) revision = entry.revision;
              } else if (entry?.op === 'del' && typeof entry.key === 'string') {
                if (docs.delete(entry.key)) staleCount++;
                if (entry.revision) revision = entry.revision;
              }
            } catch {
              // Ignore truncated trailing line after crash; derived index will self-heal on next refresh
              staleCount++;
            }
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }

    // Backward compatibility with legacy single-JSON snapshots
    if (!loadedFromLog) {
      let disk;
      try { disk = await readJSONIfExists(legacyFile); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (disk?.fingerprint === this.fingerprint && disk?.generation === generation && Array.isArray(disk.docs)) {
        revision = disk.revision ?? 'legacy';
        for (const doc of disk.docs) {
          if (typeof doc?.key === 'string' && Array.isArray(doc.vector)) {
            const vec = normalized(doc.vector);
            if (vec) docs.set(doc.key, { key: doc.key, vector: vec });
          }
        }
      }
    }

    const value = { scopeId, file: ndjsonFile, legacyFile, generation, revision, dim, docs, staleCount, hasHeader: loadedFromLog };
    this.partitions.set(partition, value);
    return value;
  }

  async compact(partition) {
    await fs.mkdir(this.dir, { recursive: true });
    const revision = randomUUID();
    const lines = [JSON.stringify({
      type: 'header', fingerprint: this.fingerprint, generation: partition.generation, revision, dim: partition.dim,
    })];
    for (const doc of partition.docs.values()) {
      lines.push(JSON.stringify({ op: 'put', key: doc.key, vector: Array.from(doc.vector) }));
    }
    await writeAtomic(partition.file, lines.join('\n') + '\n');
    partition.revision = revision;
    partition.staleCount = 0;
    partition.hasHeader = true;
  }

  // Freeze record-version identities, not the growing size of the partition.
  *documents(store, subjectId, scopeId) {
    const state=store.state;
    if(!this.scopeIds.has(scopeId))return;
    for(const id of state.scopeMembers.get(scopeMemberKey(subjectId,scopeId))??[]){
      if(state.deletedIds.has(id))continue;
      for(const version of state.recordVersions.get(id)??[]){
        const key=refKey({id,version}),record=state.records.get(key);
        if(!record||state.expiredBodies.has(key)||record.redacted||record.payload?.class===TIERED_CLASS&&!tieredReadable(state,record)||record.payload?.class===SEMANTIC_CLASS&&!semanticReadable(state,record))continue;
        const text=documentText(record,state.bodies.get(key),{semanticRaw:semanticIndexRaw(state)}).trim().slice(0,2400);
        if(text)yield {key,text};
      }
    }
  }
  planRefresh(store,subjectId,scopeId){
    return [...this.documents(store,subjectId,scopeId)].map(({key})=>({id:key,key,generation:store.generation,model:this.fingerprint}));
  }
  async observeRefresh(store,subjectId,scopeId,units){
    const generation=store.generation,partition=await this.partition(subjectId,scopeId,generation),eligible=new Set([...this.documents(store,subjectId,scopeId)].map(x=>x.key));
    return new Map(units.map(u=>[u.id,u.generation!==generation||u.model!==this.fingerprint||!eligible.has(u.key)?'superseded':partition.docs.has(u.key)?'completed':'pending']));
  }
  async refresh(store, subjectId, scopeId, limit, options={}) {
    if (!this.scopeIds.has(scopeId)) return { status: 'disabled', indexed: 0 };
    const lockKey = scopeMemberKey(subjectId, scopeId);
    const prev = this.refreshLocks.get(lockKey) ?? Promise.resolve();
    const next = prev.then(() => this._refreshLocked(store, subjectId, scopeId, limit,options));
    const tail=next.then(() => {}, () => {});this.refreshLocks.set(lockKey,tail);
    tail.then(()=>{if(this.refreshLocks.get(lockKey)===tail)this.refreshLocks.delete(lockKey);});
    return next;
  }

  async _refreshLocked(store, subjectId, scopeId, limit,{keys:requested,generation,model}={}) {
    if(generation!==undefined&&generation!==store.generation||model!==undefined&&model!==this.fingerprint)return {status:'ready',indexed:0,total:0,eligible:0,superseded:true};
    const partitionKey=scopeMemberKey(subjectId,scopeId),old=await this.partition(subjectId,scopeId,store.generation);
    // Readers continue to see the previous committed partition until persistence succeeds.
    const keys=new Set(),selected=new Set(),todo=[],requestedSet=requested===undefined?null:new Set(requested);
    for(const doc of this.documents(store,subjectId,scopeId)){
      keys.add(doc.key);if(requestedSet&&!requestedSet.has(doc.key))continue;
      selected.add(doc.key);if(!old.docs.has(doc.key)&&todo.length<limit)todo.push(doc);
    }
    const removed=[...old.docs.keys()].filter(k=>!keys.has(k)),added=[];
    let batchDimSeen=null,dim=old.dim,reset=false;
    for(let start=0;start<todo.length;start+=16){
      const batch=todo.slice(start,start+16),vectors=await this.embed(batch.map(x=>x.text),this.refreshTimeoutMs,[scopeId]),embedded=vectors.map(normalized);
      if(embedded.length!==batch.length||embedded.some(v=>!v||v.length!==embedded[0].length))throw Error('Invalid local embedding vectors');
      const batchDim=embedded[0].length;
      if(batchDimSeen!==null&&batchDim!==batchDimSeen)throw Error('Embedding dimension changed during refresh');
      batchDimSeen=batchDim;
      if(dim!==null&&dim!==batchDim){if(requestedSet)throw Error('Embedding dimension changed within frozen model generation; change model fingerprint and rebuild');reset=true;}
      dim=batchDim;
      batch.forEach(({key},i)=>added.push({key,vector:embedded[i]}));
    }
    // Defer the full map copy until a nonempty delta has actually succeeded.
    // In-flight and failed embedding batches keep the committed partition untouched.
    let partition=old;let copiedDocs=0;
    if(added.length||removed.length){
      if(store.generation!==old.generation)return {status:'ready',indexed:0,total:0,eligible:0,superseded:true};
      partition={...old,dim,hasHeader:reset?false:old.hasHeader,docs:reset?new Map():new Map(old.docs)};copiedDocs=reset?0:old.docs.size;
      for(const doc of added)partition.docs.set(doc.key,doc);for(const key of removed)partition.docs.delete(key);
      partition.staleCount+=removed.length;
      if(!partition.hasHeader||partition.staleCount>Math.max(64,partition.docs.size*0.3))await this.compact(partition);
      else{
        await fs.mkdir(this.dir,{recursive:true});const revision=randomUUID(),delta=[];
        for(const key of removed)delta.push(JSON.stringify({op:'del',key,revision}));
        for(const doc of added)delta.push(JSON.stringify({op:'put',key:doc.key,vector:Array.from(doc.vector),revision}));
        // Separate a torn prior trailing line from new complete entries.
        await fs.appendFile(partition.file,'\n'+delta.join('\n')+'\n','utf8');partition.revision=revision;
      }
      if(store.generation!==partition.generation)return {status:'ready',indexed:0,total:0,eligible:0,superseded:true};
      invalidateANN(old);this.partitions.set(partitionKey,partition);
    }
    return {status:'ready',indexed:added.length,removed:removed.length,total:[...selected].filter(k=>partition.docs.has(k)).length,eligible:selected.size,copiedDocs};
  }

  async stamps(store, subjectId, scopeIds) {
    const partitions = await Promise.all(scopeIds.filter(id => this.scopeIds.has(id)).map(id => this.partition(subjectId, id, store.generation)));
    return partitions.map(({ scopeId, generation, revision }) => ({ scopeId, generation, revision, model: this.fingerprint }));
  }

  async search(store, subjectId, scopeIds, query, deadline, {queryVector, eligibleKeys} = {}) {
    const result = { keys: [], stamps: [] };
    if (!query.trim()) return result;
    const active = scopeIds.filter(id => this.scopeIds.has(id));
    if (!active.length) return result;
    const partitions = await Promise.all(active.map(scopeId => this.partition(subjectId, scopeId, store.generation)));
    result.stamps = partitions.map(({ scopeId, generation, revision }) => ({ scopeId, generation, revision, model: this.fingerprint }));
    if (!partitions.some(p => p.docs.size)) return result;
    const remaining = Math.floor(deadline - performance.now());
    const available = Math.min(this.queryTimeoutMs, Math.floor(remaining * 0.75));
    if (available <= 0) return result;
    const vector = queryVector instanceof Float32Array ? queryVector : normalized((await this.embed([query.slice(0, 2400)], available, active))[0]);
    if (!vector) return result;
    const hits = [];
    done: for (const partition of partitions) for (const doc of (eligibleKeys ? partition.docs.values() : (annCandidates(partition,vector,deadline)??partition.docs.values()))) {
      if (performance.now() >= deadline) break done;
      if (eligibleKeys && !eligibleKeys.has(doc.key)) continue;
      if (doc.vector.length !== vector.length) continue;
      const score = dotFloat32(doc.vector, vector);
      if (score > 0.25) hits.push({ key: doc.key, score });
    }
    result.keys = hits.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).map(hit => hit.key);
    return result;
  }
}
