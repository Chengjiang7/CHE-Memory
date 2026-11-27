import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeAtomic, readJSONIfExists } from '../../../memory-filestore/src/storage/fsio.mjs';
import { acquireWriterLock } from '../../../memory-filestore/src/storage/lock.mjs';

const MAX_COMPLETED_KEYS = 2000;

/**
 * EverOS-inspired file-backed persistent background task queue.
 * - Survives process restarts (interrupted `running` tasks recover to `pending`)
 * - Idempotency key deduplication prevents duplicate writes on crash-restart
 * - Process-level writer lock prevents multi-process race conditions during drain()
 * - Retries both thrown errors AND `{ status: 'retryable' }` handler results
 */
export class FileTaskQueue {
  constructor(filePath) {
    this.filePath = filePath;
    this.lockDir = path.join(path.dirname(filePath), '.queue-lock');
    this.tasks = new Map();
    this.activeKeys = new Map();
    this.completedKeys = new Set();
    this.loaded = false;
  }

  async load(force = false) {
    if (this.loaded && !force) return;
    this.tasks.clear();
    this.activeKeys.clear();
    this.completedKeys.clear();
    let disk;
    try { disk = await readJSONIfExists(this.filePath); }
    catch { disk = undefined; }
    if (Array.isArray(disk?.completedKeys)) {
      for (const k of disk.completedKeys.slice(-MAX_COMPLETED_KEYS)) this.completedKeys.add(k);
    }
    if (Array.isArray(disk?.tasks)) {
      for (const task of disk.tasks) {
        if (task?.id && task.status !== 'completed') {
          const recovered = { ...task, status: task.status === 'running' ? 'pending' : task.status };
          this.tasks.set(recovered.id, recovered);
          if (recovered.idempotencyKey) this.activeKeys.set(recovered.idempotencyKey, recovered.id);
        }
      }
    }
    this.loaded = true;
  }

  async persist() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await writeAtomic(this.filePath, JSON.stringify({
      schema: 'che.memory.task-queue/v2',
      updatedAt: new Date().toISOString(),
      completedKeys: [...this.completedKeys].slice(-MAX_COMPLETED_KEYS),
      tasks: [...this.tasks.values()],
    }, null, 2) + '\n');
  }

  async enqueue(kind, payload = {}, { idempotencyKey } = {}) {
    await this.load();
    if (idempotencyKey) {
      if (this.completedKeys.has(idempotencyKey)) {
        return { id: null, kind, idempotencyKey, status: 'duplicate_completed' };
      }
      const existingId = this.activeKeys.get(idempotencyKey);
      if (existingId && this.tasks.has(existingId)) {
        return { ...this.tasks.get(existingId), status: 'duplicate_pending' };
      }
    }
    const task = {
      id: `task-${randomUUID()}`,
      kind,
      payload,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.tasks.set(task.id, task);
    if (idempotencyKey) this.activeKeys.set(idempotencyKey, task.id);
    await this.persist();
    return task;
  }

  async pending() {
    await this.load();
    return [...this.tasks.values()].filter(t => t.status === 'pending');
  }

  async drain(handlers, { maxTasks = 16 } = {}) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const lock = await acquireWriterLock(this.lockDir, { recoverStale: true });
    try {
      await this.load(true);
      const results = [];
      for (const task of [...this.tasks.values()].filter(t => t.status === 'pending')) {
        if (results.length >= maxTasks) break;
        const handler = handlers[task.kind];
        if (!handler) continue;
        task.status = 'running';
        task.attempts++;
        task.updatedAt = new Date().toISOString();
        await this.persist();
        try {
          const output = await handler(task.payload, task);
          if (output && (output.status === 'retryable' || output.status === 'error')) {
            const errMsg = output.error?.code ?? output.error?.message ?? output.error ?? output.status;
            task.status = task.attempts >= 3 ? 'failed' : 'pending';
            task.lastError = String(errMsg);
            task.updatedAt = new Date().toISOString();
            await this.persist();
            results.push({ id: task.id, kind: task.kind, status: task.status, error: task.lastError, output });
            continue;
          }
          this.tasks.delete(task.id);
          if (task.idempotencyKey) {
            this.activeKeys.delete(task.idempotencyKey);
            this.completedKeys.add(task.idempotencyKey);
          }
          await this.persist();
          results.push({ id: task.id, kind: task.kind, status: 'completed', output });
        } catch (error) {
          task.status = task.attempts >= 3 ? 'failed' : 'pending';
          task.lastError = error.code ?? error.message;
          task.updatedAt = new Date().toISOString();
          await this.persist();
          results.push({ id: task.id, kind: task.kind, status: task.status, error: task.lastError });
        }
      }
      return results;
    } finally {
      await lock.release();
    }
  }
}
