import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { json, readJSONIfExists, writeAtomic, storageError } from '../storage/fsio.mjs';

/**
 * Durable maintenance work rows (A6 / T06) under <instance>/runtime/work/<workKey>.json.
 * The Ledger commit feed is the durable "dirty" signal; rows carry lease/attempt/prepared result so a
 * restart resumes instead of redoing or double-accepting. Rows are runtime state, never authority:
 * the only proof of completion is a committed checkpoint for the WorkKey.
 */
export const TRANSITIONS = {
  dirty: ['queued'], queued: ['leased', 'paused'], leased: ['running', 'retryable', 'paused'],
  running: ['prepared', 'retryable', 'paused', 'needs_review'], prepared: ['accepting', 'needs_review'],
  accepting: ['completed', 'needs_review', 'prepared'], retryable: ['leased', 'needs_review', 'paused', 'queued'],
  needs_review: ['queued'], paused: ['queued'], completed: [],
};
const PENDING = new Set(['dirty', 'queued', 'paused', 'retryable']);

export class WorkQueue {
  constructor(root) { this.dir = path.join(root, 'runtime', 'work'); }
  file(key) { return path.join(this.dir, `${key}.json`); }
  async get(key) { return readJSONIfExists(this.file(key)); }
  async put(row) { await fs.mkdir(this.dir, { recursive: true }); await writeAtomic(this.file(row.workKey), json(row)); return row; }
  async list() {
    let names = [];
    try { names = await fs.readdir(this.dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const rows = [];
    for (const n of names.filter(x => x.endsWith('.json'))) { const r = await readJSONIfExists(path.join(this.dir, n)); if (r) rows.push(r); }
    return rows.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  }
  async remove(key) { await fs.rm(this.file(key), { force: true }); }
  /** Insert or reuse the row for a planned WorkKey; coalesce older pending demand of the same group. */
  async upsert(plan, triggerReason) {
    const existing = await this.get(plan.workKey);
    if (existing) {
      if (!existing.triggerReasons.includes(triggerReason)) existing.triggerReasons.push(triggerReason);
      return this.put(existing);
    }
    const merged = [];
    for (const row of await this.list())
      if (row.demandGroupKey === plan.demandGroupKey && PENDING.has(row.state)) { merged.push(row.workKey); await this.remove(row.workKey); }
    return this.put({ workKey: plan.workKey, demandGroupKey: plan.demandGroupKey, targetKey: plan.targetKey, level: plan.level, work: plan.work,
      inputCut: plan.inputCut, truncated: plan.truncated, readVersions: plan.readVersions, policy: plan.policy, expectedCheckpointVersion: plan.expectedCheckpointVersion,
      state: 'queued', triggerReasons: [triggerReason], attempt: 0, mergedFrom: merged, createdAt: new Date().toISOString(), history: [] });
  }
  async transition(key, to, patch = {}) {
    const row = await this.get(key);
    if (!row) throw storageError('WORK_ROW_MISSING', 'maintenance.queue', key);
    if (!TRANSITIONS[row.state]?.includes(to)) throw storageError('WORK_TRANSITION_INVALID', 'maintenance.queue', `${key} ${row.state}→${to}`);
    row.history.push({ from: row.state, to, at: new Date().toISOString(), ...(patch.lastError ? { error: patch.lastError.code } : {}) });
    Object.assign(row, patch, { state: to, updatedAt: new Date().toISOString() });
    return this.put(row);
  }
  async lease(key, owner, leaseMs) {
    return this.transition(key, 'leased', { lease: { owner, token: randomUUID(), expiresAt: new Date(Date.now() + leaseMs).toISOString() } });
  }
  /** Restart recovery: expired leases become retryable; an interrupted acceptance goes back to prepared. */
  async recover(now = Date.now()) {
    const changed = [];
    for (const row of await this.list()) {
      if ((row.state === 'leased' || row.state === 'running') && Date.parse(row.lease?.expiresAt ?? 0) <= now) {
        await this.transition(row.workKey, 'retryable', { lastError: { code: 'LEASE_EXPIRED', phase: `maintenance.${row.state}` }, lease: undefined });
        changed.push({ workKey: row.workKey, to: 'retryable' });
      } else if (row.state === 'accepting') {
        await this.transition(row.workKey, 'prepared', {});
        changed.push({ workKey: row.workKey, to: 'prepared' });
      }
    }
    return changed;
  }
}
