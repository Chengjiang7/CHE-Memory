// [V6 ARCH-NOTE] FileStore 自身维护工作队列。区别于 standalone runtime/queue.mjs 的文件任务队列；两者状态与结算合同不能仅凭同名而等同。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { json, readJSONIfExists, writeAtomic, storageError } from '../storage/fsio.mjs';
import { logicalBatchId } from './workkey.mjs';

/**
 * Durable maintenance work rows (A6 / T06 / D05 / D06) under <instance>/runtime/work/<workKey>.json.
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
const IN_FLIGHT = new Set(['leased', 'running', 'prepared', 'accepting']);

function deriveLogicalBatchId(planOrRow) {
  if (typeof planOrRow?.logicalBatchId === 'string' && planOrRow.logicalBatchId.length > 0) {
    return planOrRow.logicalBatchId;
  }
  return logicalBatchId(planOrRow?.demandGroupKey, planOrRow?.work?.inputRefs ?? []);
}

function mergeAttemptHistory(rows) {
  const seen = new Set();
  const merged = [];
  for (const row of rows) {
    for (const entry of Array.isArray(row?.attemptHistory) ? row.attemptHistory : []) {
      if (!entry) continue;
      if (entry.attemptId) {
        if (seen.has(entry.attemptId)) continue;
        seen.add(entry.attemptId);
      }
      merged.push(entry);
    }
  }
  return merged;
}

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

  /**
   * Insert or reuse the row for a planned WorkKey; coalesce older pending demand of the same group.
   * D05/D06: When workKey changes for the SAME logicalBatchId (e.g. scopeMembershipVersion incremented
   * on new message ingest), NEVER reset attempt to 0 or discard attemptHistory/lastError; and if the
   * prior row is already in `needs_review`, preserve `needs_review` instead of rebuilding as `queued`.
   */
  async upsert(plan, triggerReason) {
    const batchId = deriveLogicalBatchId(plan);
    const existing = await this.get(plan.workKey);
    if (existing) {
      existing.logicalBatchId ??= batchId;
      if (!Array.isArray(existing.attemptHistory)) existing.attemptHistory = [];
      if (triggerReason && !existing.triggerReasons.includes(triggerReason)) existing.triggerReasons.push(triggerReason);
      return this.put(existing);
    }

    const allRows = await this.list();
    const sameBatchRows = allRows.filter(row => deriveLogicalBatchId(row) === batchId);

    // If an identical logical batch is already in-flight or completed, keep it untouched.
    const activeSameBatch = sameBatchRows.find(row => IN_FLIGHT.has(row.state) || row.state === 'completed');
    if (activeSameBatch) {
      activeSameBatch.logicalBatchId ??= batchId;
      if (!Array.isArray(activeSameBatch.attemptHistory)) activeSameBatch.attemptHistory = [];
      if (triggerReason && !activeSameBatch.triggerReasons.includes(triggerReason)) {
        activeSameBatch.triggerReasons.push(triggerReason);
      }
      return this.put(activeSameBatch);
    }

    const sameBatchReview = sameBatchRows.filter(row => row.state === 'needs_review');
    const sameBatchPending = sameBatchRows.filter(row => PENDING.has(row.state));
    const sameBatchCarry = [...sameBatchPending, ...sameBatchReview].sort((a, b) =>
      String(a.updatedAt ?? a.createdAt ?? '') < String(b.updatedAt ?? b.createdAt ?? '') ? -1 : 1
    );
    const otherGroupPending = allRows.filter(
      row => row.demandGroupKey === plan.demandGroupKey && PENDING.has(row.state) && deriveLogicalBatchId(row) !== batchId
    );

    const inheritedAttempt = sameBatchCarry.reduce((max, row) => Math.max(max, Number(row.attempt ?? 0)), 0);
    const inheritedAttemptHistory = mergeAttemptHistory(sameBatchCarry);
    const latestErrorRow = [...sameBatchCarry].reverse().find(row => row.lastError !== undefined);
    const inheritedLastError = latestErrorRow?.lastError;
    const inheritedHistory = sameBatchCarry.flatMap(row => (Array.isArray(row.history) ? row.history : []));
    const inheritedTriggers = [...new Set([
      ...sameBatchCarry.flatMap(row => (Array.isArray(row.triggerReasons) ? row.triggerReasons : [])),
      ...(triggerReason ? [triggerReason] : []),
    ])];

    const preserveNeedsReview = sameBatchReview.length > 0;
    const preserveRetryable = !preserveNeedsReview && sameBatchPending.some(row => row.state === 'retryable');
    const nextState = preserveNeedsReview ? 'needs_review' : preserveRetryable ? 'retryable' : 'queued';

    const merged = [];
    for (const row of [...sameBatchCarry, ...otherGroupPending]) {
      merged.push(row.workKey);
      await this.remove(row.workKey);
    }

    const nowIso = new Date().toISOString();
    return this.put({
      workKey: plan.workKey,
      demandGroupKey: plan.demandGroupKey,
      logicalBatchId: batchId,
      targetKey: plan.targetKey,
      level: plan.level,
      work: plan.work,
      inputCut: plan.inputCut,
      truncated: plan.truncated,
      readVersions: plan.readVersions,
      policy: plan.policy,
      expectedCheckpointVersion: plan.expectedCheckpointVersion,
      state: nextState,
      triggerReasons: inheritedTriggers,
      attempt: inheritedAttempt,
      attemptHistory: inheritedAttemptHistory,
      ...(inheritedLastError !== undefined ? { lastError: inheritedLastError } : {}),
      mergedFrom: merged,
      createdAt: sameBatchCarry[0]?.createdAt ?? nowIso,
      ...(sameBatchCarry.length ? { updatedAt: nowIso } : {}),
      history: inheritedHistory,
    });
  }

  /** Alias for upsert() to support enqueue() callers. */
  async enqueue(plan, triggerReason) {
    return this.upsert(plan, triggerReason);
  }

  async transition(key, to, patch = {}) {
    const row = await this.get(key);
    if (!row) throw storageError('WORK_ROW_MISSING', 'maintenance.queue', key);
    if (!TRANSITIONS[row.state]?.includes(to)) throw storageError('WORK_TRANSITION_INVALID', 'maintenance.queue', `${key} ${row.state}→${to}`);
    row.logicalBatchId ??= deriveLogicalBatchId(row);
    if (!Array.isArray(row.attemptHistory)) row.attemptHistory = [];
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
        const ts = new Date(now).toISOString();
        const attemptHistory = Array.isArray(row.attemptHistory) ? [...row.attemptHistory] : [];
        if (row.activeAttemptId || row.state === 'running') {
          attemptHistory.push({
            attemptId: row.activeAttemptId ?? randomUUID(),
            attempt: row.attempt ?? 0,
            workKey: row.workKey,
            outcome: 'retryable',
            errorCode: 'LEASE_EXPIRED',
            errorCategory: 'lease_expired',
            finishReason: null,
            timestamp: ts,
          });
        }
        await this.transition(row.workKey, 'retryable', {
          lastError: { code: 'LEASE_EXPIRED', phase: `maintenance.${row.state}`, finishReason: null, rawPreview: null, inputCut: row.inputCut, at: ts },
          attemptHistory,
          activeAttemptId: undefined,
          lease: undefined,
        });
        changed.push({ workKey: row.workKey, to: 'retryable' });
      } else if (row.state === 'accepting') {
        await this.transition(row.workKey, 'prepared', {});
        changed.push({ workKey: row.workKey, to: 'prepared' });
      }
    }
    return changed;
  }
}
