import fs from 'node:fs/promises';
import path from 'node:path';
import { safeName, readJSONIfExists, writeAtomic, issue } from '../../../memory-filestore/src/storage/fsio.mjs';
import { termFrequencies } from '../../../memory-filestore/src/index/tokenizer.mjs';

export const MAX_SELF_BLOCK_CHARS = 2000;

/**
 * Append-only event-sourced Impression & Mental Model Store (D-STORAGE-01 compliant).
 * - Authoritative log: impressions/<scope>.events.ndjson (preserves Honcho-style evolution history)
 * - Disposable snapshot: impressions/<scope>.json (100% rebuildable from events log)
 * - Supports Honcho Peer Card, Hindsight Mental Model, and Letta Self Block (readOnly + 2000-char cap)
 * - Supports optimistic concurrency (expectedVersion CAS)
 */
export class ImpressionStore {
  constructor(dataRoot, subjectId) {
    this.dir = path.join(dataRoot, 'impressions');
    this.subjectId = subjectId;
    this.cache = new Map();
  }

  fileFor(scopeId) {
    return path.join(this.dir, safeName(`${this.subjectId}:${scopeId}`) + '.json');
  }

  eventsFileFor(scopeId) {
    return path.join(this.dir, safeName(`${this.subjectId}:${scopeId}`) + '.events.ndjson');
  }

  async rebuild(scopeId) {
    const entriesMap = new Map();
    let updatedAt = null;
    try {
      const raw = await fs.readFile(this.eventsFileFor(scopeId), 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev?.type === 'upsert' && ev.entry?.id) {
            entriesMap.set(ev.entry.id, ev.entry);
            updatedAt = ev.entry.updatedAt ?? updatedAt;
          }
        } catch { /* ignore truncated trailing line after crash */ }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const state = {
      schema: 'che.memory.impressions/v1',
      subjectId: this.subjectId,
      scopeId,
      entries: [...entriesMap.values()],
      updatedAt,
    };
    this.cache.set(scopeId, state);
    if (state.entries.length) {
      await fs.mkdir(this.dir, { recursive: true });
      await writeAtomic(this.fileFor(scopeId), JSON.stringify(state, null, 2) + '\n');
    }
    return state;
  }

  async load(scopeId) {
    if (this.cache.has(scopeId)) return this.cache.get(scopeId);
    let data;
    try { data = await readJSONIfExists(this.fileFor(scopeId)); }
    catch { data = undefined; }
    if (!data) return this.rebuild(scopeId);
    const state = {
      schema: 'che.memory.impressions/v1',
      subjectId: this.subjectId,
      scopeId,
      entries: Array.isArray(data?.entries) ? data.entries : [],
      updatedAt: data?.updatedAt ?? null,
    };
    this.cache.set(scopeId, state);
    return state;
  }

  async history(scopeId, id) {
    const out = [];
    try {
      const raw = await fs.readFile(this.eventsFileFor(scopeId), 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev?.type === 'upsert' && (!id || ev.entry?.id === id)) out.push(ev.entry);
        } catch {}
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return out;
  }

  async list(scopeId, { kind, observer, observed } = {}) {
    const state = await this.load(scopeId);
    return state.entries.filter(e =>
      (!kind || e.kind === kind) &&
      (!observer || e.observer === observer) &&
      (!observed || e.observed === observed)
    );
  }

  async upsert(scopeId, entry) {
    const {
      id,
      kind = 'peer_card',
      topic = 'general',
      observer = 'assistant',
      observed = this.subjectId,
      summary,
      links = [],
      readOnly = false,
      sourceRefs = [],
      expectedVersion,
    } = entry ?? {};
    if (!['peer_card', 'mental_model', 'self_block'].includes(kind))
      throw issue('ADMISSION_REJECTED', 'impressions.upsert', 'kind must be peer_card, mental_model, or self_block');
    if (typeof summary !== 'string' || !summary.trim())
      throw issue('ADMISSION_REJECTED', 'impressions.upsert', 'summary must be a non-empty string');
    if (kind === 'self_block' && Array.from(summary.trim()).length > MAX_SELF_BLOCK_CHARS)
      throw issue('ADMISSION_REJECTED', 'impressions.upsert', `self_block summary exceeds ${MAX_SELF_BLOCK_CHARS} characters`);

    const state = await this.load(scopeId);
    const key = id ?? safeName(JSON.stringify([kind, observer, observed, topic]));
    const idx = state.entries.findIndex(e => e.id === key);
    const prev = idx !== -1 ? state.entries[idx] : null;
    if (prev?.readOnly === true && entry.force !== true)
      throw issue('ADMISSION_REJECTED', 'impressions.upsert', `memory block ${key} is read-only`);
    if (expectedVersion !== undefined && (prev?.version ?? 0) !== expectedVersion)
      throw issue('VERSION_CONFLICT', 'impressions.upsert', `expected version ${expectedVersion}, found ${prev?.version ?? 0}`);

    const next = {
      id: key,
      kind,
      topic: String(topic).trim(),
      observer: String(observer).trim(),
      observed: String(observed).trim(),
      summary: summary.trim(),
      links: [...new Set([...(prev?.links ?? []), ...links])],
      sourceRefs: sourceRefs.length ? sourceRefs : (prev?.sourceRefs ?? []),
      readOnly: Boolean(readOnly),
      version: (prev?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };

    // 1. Append to authoritative event log first
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(this.eventsFileFor(scopeId), JSON.stringify({ type: 'upsert', entry: next }) + '\n', 'utf8');

    // 2. Update disposable snapshot atomically
    if (idx !== -1) state.entries[idx] = next;
    else state.entries.push(next);
    state.updatedAt = next.updatedAt;
    await writeAtomic(this.fileFor(scopeId), JSON.stringify(state, null, 2) + '\n');
    this.cache.set(scopeId, state);
    return next;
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
