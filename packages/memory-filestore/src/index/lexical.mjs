import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha, json, readJSONIfExists, writeAtomic } from '../storage/fsio.mjs';
import { refKey } from '../storage/ledger.mjs';
import { policyKey } from '../storage/state.mjs';
import { TOKENIZER_ID, termFrequencies, analyzeQuery } from './tokenizer.mjs';
import { documentText } from './doc-text.mjs';
import { semanticIndexRaw } from '../domain/semantic-record.mjs';

export const BM25 = { k1: 1.2, b: 0.75 };
export const INDEX_FORMAT = 'che.memory.lexical-index/v1';

/**
 * Derived, deletable, rebuildable BM25 index (A4 / T07).
 * Partitioned by (subjectId, scopeId); each partition keeps its own N, df, avgdl, so statistics of
 * one Scope never influence (or reveal) another. It only consumes committed Ledger state, never
 * writes authority, and carries generation + watermark (last commit sequence folded in).
 * Layout: <instance>/indexes/lexical/CURRENT.json → <generation>/{meta.json, p-<sha(partition)>.json}
 */
export class LexicalIndex {
  constructor(root, ledgerGeneration, semanticRaw = false) {
    this.root = root; this.dir = path.join(root, 'indexes', 'lexical');
    this.ledgerGeneration = ledgerGeneration;
    this.semanticRaw = semanticRaw === true; // F2: the raw-record indexing switch the persisted docs were built with
    this.reset();
  }
  reset(reason) {
    this.generation = `lx-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    this.watermark = 0; this.partitions = new Map(); this.docPartition = new Map(); this.dirty = new Set();
    this.loadedFrom = undefined; this.discardedReason = reason;
  }
  static async open(root, { ledgerGeneration, semanticRaw = false }) {
    const index = new LexicalIndex(root, ledgerGeneration, semanticRaw);
    await index.load();
    return index;
  }
  partition(key) {
    let p = this.partitions.get(key);
    if (!p) { p = { N: 0, totalLen: 0, docs: new Map(), df: new Map(), postings: new Map() }; this.partitions.set(key, p); }
    return p;
  }
  addDoc(key, partitionKey, tf, length) {
    this.removeDoc(key);
    const p = this.partition(partitionKey);
    p.docs.set(key, { len: length, tf }); p.N++; p.totalLen += length;
    for (const term of tf.keys()) {
      p.df.set(term, (p.df.get(term) ?? 0) + 1);
      let posting=p.postings.get(term);if(!posting){posting=new Set();p.postings.set(term,posting);}posting.add(key);
    }
    this.docPartition.set(key, partitionKey); this.dirty.add(partitionKey);
  }
  removeDoc(key) {
    const partitionKey = this.docPartition.get(key);
    if (partitionKey === undefined) return false;
    const p = this.partitions.get(partitionKey); const doc = p.docs.get(key);
    p.docs.delete(key); p.N--; p.totalLen -= doc.len;
    for (const term of doc.tf.keys()) { const n = p.df.get(term) - 1; if (n > 0) p.df.set(term, n); else p.df.delete(term); const posting=p.postings.get(term);posting?.delete(key);if(posting?.size===0)p.postings.delete(term); }
    this.docPartition.delete(key); this.dirty.add(partitionKey);
    return true;
  }
  /** Feed an already committed change to the in-memory index. Disk is flushed at session close. */
  foldCommit(state, change) {
    for (const record of change.records ?? []) {
      const key = refKey(record.ref);
      const { tf, length } = termFrequencies(documentText(record, state.bodies.get(key), { semanticRaw: semanticIndexRaw(state) }));
      this.addDoc(key, policyKey(record.subjectId, record.scope.memoryScopeId), tf, length);
    }
    for (const ref of change.deletedRefs ?? [])
      for (const version of state.recordVersions.get(ref.id) ?? []) this.removeDoc(refKey({ id: ref.id, version }));
    for (const expired of change.retentionPurges ?? []) {
      const key = refKey(expired.ref);
      const record = state.records.get(key);
      const { tf, length } = termFrequencies(documentText(record, undefined, { semanticRaw: semanticIndexRaw(state) }));
      this.addDoc(key, policyKey(record.subjectId, record.scope.memoryScopeId), tf, length);
    }
    this.watermark = state.sequence;
  }
  /** Fold committed state into the index up to state.sequence (L0 deterministic work). */
  catchUp(state, { upTo = state.sequence } = {}) {
    if (upTo <= this.watermark) return { added: 0, removed: 0, watermark: this.watermark };
    let added = 0, removed = 0;
    for (const [key, record] of state.records) {
      const deleted = state.deletedIds.has(record.ref.id);
      if (deleted) { if (this.removeDoc(key)) removed++; continue; }
      const expired = state.expiredBodies.get(key);
      const fresh = record.commitSequence > this.watermark && record.commitSequence <= upTo;
      if (!fresh && !(expired && expired.sequence > this.watermark)) continue;
      const { tf, length } = termFrequencies(documentText(record, state.bodies.get(key), { semanticRaw: semanticIndexRaw(state) }));
      this.addDoc(key, policyKey(record.subjectId, record.scope.memoryScopeId), tf, length);
      added++;
    }
    for (const id of state.deletedIds.keys()) for (const v of state.recordVersions.get(id) ?? []) if (this.removeDoc(refKey({ id, version: v }))) removed++;
    this.watermark = Math.max(this.watermark, upTo);
    return { added, removed, watermark: this.watermark };
  }
  idf(p, term) { const df = p.df.get(term) ?? 0; return Math.log(1 + (p.N - df + 0.5) / (df + 0.5)); }
  scoreDoc(p, doc, query) {
    const avgdl = p.N ? p.totalLen / p.N : 1;
    let score = 0, matchedStrong = 0; const matched = [];
    for (const term of query.terms) {
      const f = doc.tf.get(term);
      if (!f) continue;
      matched.push(term);
      if (query.strong.has(term)) matchedStrong++;
      const weight = query.strong.has(term) ? 1 : 0.3;
      score += weight * this.idf(p, term) * (f * (BM25.k1 + 1)) / (f + BM25.k1 * (1 - BM25.b + BM25.b * doc.len / Math.max(avgdl, 1)));
    }
    return { score, matchedStrong, matched };
  }
  /** BM25 over the given partitions ONLY (authorization hard filter happens before this call). */
  search(partitionKeys, text, { limit = 200, minStrong = 1, eligible = () => true, within = () => true } = {}) {
    const query = analyzeQuery(text);
    if (!query.terms.length) return { hits: [], query };
    const hits = [];
    partitions: for (const partitionKey of partitionKeys) {
      const p = this.partitions.get(partitionKey);
      if (!p) continue;
      // R6: inverted posting lists restrict the BM25 candidate scan. Same tokenizer,
      // partition-local statistics, eligibility filter and ranking as R5. No on-disk migration.
      const matching=new Set();
      for(const term of (query.strong.size?query.strong:query.terms))for(const key of p.postings.get(term)??[]){
        if(!within())break partitions;
        matching.add(key);
      }
      for (const key of matching) {
        if (!within()) break partitions;
        if (!eligible(key)) continue;
        const doc=p.docs.get(key);
        const s = this.scoreDoc(p, doc, query);
        if (s.score > 0 && s.matchedStrong >= Math.min(minStrong, query.strong.size || 1) && (query.strong.size ? s.matchedStrong > 0 : true))
          hits.push({ refKey: key, partitionKey, ...s });
      }
    }
    hits.sort((a, b) => b.score - a.score || (a.refKey < b.refKey ? -1 : 1));
    return { hits: hits.slice(0, limit), query, considered: hits.length };
  }
  /** Score documents not yet folded into the index (authoritative tail scan). */
  scoreTail(partitionKey, docs, text) {
    const query = analyzeQuery(text);
    const p = this.partitions.get(partitionKey) ?? { N: 0, totalLen: 0, docs: new Map(), df: new Map() };
    const stats = { N: p.N + docs.length, totalLen: p.totalLen + docs.reduce((a, d) => a + d.len, 0), df: new Map(p.df) };
    for (const d of docs) for (const term of d.tf.keys()) stats.df.set(term, (stats.df.get(term) ?? 0) + 1);
    return docs.map(d => ({ refKey: d.refKey, partitionKey, ...this.scoreDoc(stats, d, query) }))
      .filter(h => h.score > 0 && (query.strong.size ? h.matchedStrong > 0 : true));
  }
  digest() {
    const rows = [];
    for (const [pk, p] of [...this.partitions].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
      for (const [key, doc] of [...p.docs].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
        rows.push(`${pk}|${key}|${[...doc.tf].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, n]) => `${t}:${n}`).join(',')}`);
    return sha(Buffer.from(rows.join('\n'), 'utf8'));
  }
  status() {
    let docs = 0; for (const p of this.partitions.values()) docs += p.N;
    return { indexId: 'lexical', format: INDEX_FORMAT, tokenizer: TOKENIZER_ID, bm25: BM25, generation: this.generation, watermark: this.watermark,
      ledgerGeneration: this.ledgerGeneration, partitions: this.partitions.size, docs, loadedFrom: this.loadedFrom, discardedReason: this.discardedReason };
  }
  async load() {
    const current = await readJSONIfExists(path.join(this.dir, 'CURRENT.json'));
    if (!current) return;
    const genDir = path.join(this.dir, current.generation);
    const meta = await readJSONIfExists(path.join(genDir, 'meta.json'));
    if (!meta) return this.reset('meta_missing');
    if (meta.format !== INDEX_FORMAT || meta.tokenizer !== TOKENIZER_ID) return this.reset(`tokenizer_or_format_changed:${meta.tokenizer}`);
    if (meta.ledgerGeneration !== this.ledgerGeneration) return this.reset(`ledger_generation_changed:${meta.ledgerGeneration}->${this.ledgerGeneration}`);
    if ((meta.semanticRaw === true) !== this.semanticRaw) return this.reset(`semantic_raw_changed:${meta.semanticRaw === true}->${this.semanticRaw}`);
    try {
      for (const entry of meta.partitions) {
        const bytes = await fs.readFile(path.join(genDir, entry.file));
        
        const data = JSON.parse(bytes.toString('utf8'));
        for (const [key, doc] of Object.entries(data.docs)) this.addDoc(key, entry.partitionKey, new Map(doc.tf), doc.len);
      }
    } catch (error) { return this.reset(`load_failed:${error.code ?? error.message}`); }
    this.generation = current.generation; this.watermark = meta.watermark; this.loadedFrom = current.generation; this.dirty.clear();
  }
  async flush() {
    if (this.dirty.size) await this.save(true);
  }
  async save(force = false) {
    if (this.deferSave && !force) return;
    const genDir = path.join(this.dir, this.generation);
    await fs.mkdir(genDir, { recursive: true });
    const metaPath = path.join(genDir, 'meta.json');
    const previous = await readJSONIfExists(metaPath);
    const entries = new Map((previous?.partitions ?? []).map(e => [e.partitionKey, e]));
    for (const partitionKey of this.dirty) {
      const p = this.partitions.get(partitionKey);
      const file = `p-${sha(Buffer.from(partitionKey, 'utf8')).slice(0, 32)}.json`;
      if (!p || p.N === 0) { entries.delete(partitionKey); await fs.rm(path.join(genDir, file), { force: true }); continue; }
      const bytes = json({ partitionKey, N: p.N, docs: Object.fromEntries([...p.docs].map(([k, d]) => [k, { len: d.len, tf: [...d.tf] }])) });
      await writeAtomic(path.join(genDir, file), bytes);
      entries.set(partitionKey, { partitionKey, file });
    }
    await writeAtomic(metaPath, json({ format: INDEX_FORMAT, tokenizer: TOKENIZER_ID, bm25: BM25, generation: this.generation,
      watermark: this.watermark, ledgerGeneration: this.ledgerGeneration, semanticRaw: this.semanticRaw, savedAt: new Date().toISOString(), partitions: [...entries.values()] }));
    await writeAtomic(path.join(this.dir, 'CURRENT.json'), json({ generation: this.generation }));
    this.dirty.clear();
    for (const entry of await fs.readdir(this.dir, { withFileTypes: true }))
      if (entry.isDirectory() && entry.name !== this.generation) await fs.rm(path.join(this.dir, entry.name), { recursive: true, force: true });
  }
  /** Drop everything and rebuild from the Ledger (rebuild-index / purge). */
  async rebuild(state) {
    await fs.rm(this.dir, { recursive: true, force: true });
    this.reset('rebuilt');
    this.discardedReason = undefined;
    const r = this.catchUp(state);
    for (const key of this.partitions.keys()) this.dirty.add(key);
    await this.save();
    return { ...this.status(), added: r.added, digest: this.digest() };
  }
}
