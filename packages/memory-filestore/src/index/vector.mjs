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

  async refresh(store, subjectId, scopeId, limit) {
    if (!this.scopeIds.has(scopeId)) return { status: 'disabled', indexed: 0 };
    const lockKey = scopeMemberKey(subjectId, scopeId);
    const prev = this.refreshLocks.get(lockKey) ?? Promise.resolve();
    const next = prev.then(() => this._refreshLocked(store, subjectId, scopeId, limit));
    this.refreshLocks.set(lockKey, next.then(() => {}, () => {}));
    return next;
  }

  async _refreshLocked(store, subjectId, scopeId, limit) {
    const state = store.state;
    const partition = await this.partition(subjectId, scopeId, store.generation);
    const todo = [];
    const keys = new Set();
    for (const id of state.scopeMembers.get(scopeMemberKey(subjectId, scopeId)) ?? []) {
      if (state.deletedIds.has(id)) continue;
      for (const version of state.recordVersions.get(id)) {
        const key = refKey({ id, version });
        const record = state.records.get(key);
        if (state.expiredBodies.has(key) || record.redacted) continue;
        keys.add(key);
        if (partition.docs.has(key) || todo.length >= limit) continue;
        const text = documentText(record, state.bodies.get(key)).trim().slice(0, 2400);
        if (text) todo.push({ key, text });
      }
    }

    const removed = [];
    for (const key of partition.docs.keys()) {
      if (!keys.has(key)) removed.push(key);
    }

    const added = [];
    // Invalidate before mutating vectors, including a refresh interrupted before persistence.
    if(todo.length||removed.length)invalidateANN(partition);
    for (let start = 0; start < todo.length; start += 16) {
      const batch = todo.slice(start, start + 16);
      const vectors = await this.embed(batch.map(item => item.text), this.refreshTimeoutMs, [scopeId]);
      const embedded = vectors.map(normalized);
      if (embedded.length !== batch.length || embedded.some(vector => !vector || vector.length !== embedded[0].length))
        throw new Error('Invalid local embedding vectors');
      invalidateANN(partition); // A concurrent search may have rebuilt while awaiting embeddings.
      const batchDim = embedded[0]?.length ?? null;
      if (batchDim && partition.dim !== null && partition.dim !== batchDim) {
        // Model dimension changed: discard stale vectors and force clean compaction
        partition.docs.clear();
        partition.hasHeader = false;
      }
      if (batchDim) partition.dim = batchDim;
      batch.forEach(({ key }, index) => {
        const doc = { key, vector: embedded[index] };
        partition.docs.set(key, doc);
        added.push(doc);
      });
    }

    if(removed.length)invalidateANN(partition);
    for (const key of removed) partition.docs.delete(key);

    if (added.length || removed.length) {
      partition.staleCount += removed.length;
      const shouldCompact = !partition.hasHeader || partition.staleCount > Math.max(64, partition.docs.size * 0.3);
      if (shouldCompact) {
        await this.compact(partition);
      } else {
        await fs.mkdir(this.dir, { recursive: true });
        const revision = randomUUID();
        const delta = [];
        for (const key of removed) delta.push(JSON.stringify({ op: 'del', key, revision }));
        for (const doc of added) delta.push(JSON.stringify({ op: 'put', key: doc.key, vector: Array.from(doc.vector), revision }));
        await fs.appendFile(partition.file, delta.join('\n') + '\n', 'utf8');
        partition.revision = revision;
      }
    }

    return { status: 'ready', indexed: added.length, removed: removed.length, total: partition.docs.size, eligible: keys.size };
  }

  async stamps(store, subjectId, scopeIds) {
    const partitions = await Promise.all(scopeIds.filter(id => this.scopeIds.has(id)).map(id => this.partition(subjectId, id, store.generation)));
    return partitions.map(({ scopeId, generation, revision }) => ({ scopeId, generation, revision, model: this.fingerprint }));
  }

  async search(store, subjectId, scopeIds, query, deadline) {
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
    const [embedding] = await this.embed([query.slice(0, 2400)], available, active);
    const vector = normalized(embedding);
    if (!vector) return result;
    const hits = [];
    done: for (const partition of partitions) for (const doc of (annCandidates(partition,vector,deadline)??partition.docs.values())) {
      if (performance.now() >= deadline) break done;
      if (doc.vector.length !== vector.length) continue;
      const score = dotFloat32(doc.vector, vector);
      if (score > 0.25) hits.push({ key: doc.key, score });
    }
    result.keys = hits.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).map(hit => hit.key);
    return result;
  }
}
