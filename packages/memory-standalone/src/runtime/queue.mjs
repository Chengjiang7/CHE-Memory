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
 */
export class FileTaskQueue {
  constructor(filePath) {
    this.filePath = filePath;
    this.lockDir = path.join(path.dirname(filePath), '.queue-lock');
    this.workerLockDir = path.join(path.dirname(filePath), '.queue-worker-lock');
    this.tasks = new Map();
    this.activeKeys = new Map();
    this.completedKeys = new Set();
    this.loaded = false;
  }

  async load(force = false, recoverRunning = false) {
    if (this.loaded && !force) return;
    this.tasks.clear();
    this.activeKeys.clear();
    this.completedKeys.clear();
    const disk = await readJSONIfExists(this.filePath);
    if (disk && (!Array.isArray(disk.tasks) || !Array.isArray(disk.completedKeys))) throw new Error('invalid persistent memory task queue');
    if (Array.isArray(disk?.completedKeys)) {
      for (const k of disk.completedKeys.slice(-MAX_COMPLETED_KEYS)) this.completedKeys.add(k);
    }
    if (Array.isArray(disk?.tasks)) {
      for (const task of disk.tasks) {
        if (task?.id && task.status !== 'completed') {
          const recovered = { ...task, status: recoverRunning && task.status === 'running' ? 'pending' : task.status };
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
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const lock=await acquireWriterLock(this.lockDir,{recoverStale:true,waitMs:5000});
    try { await this.load(true);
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
    } finally { await lock.release(); }
  }

  async pending() {
    const disk=await readJSONIfExists(this.filePath);
    return (disk?.tasks??[]).filter(t=>t.status==='pending'||t.status==='running').map(t=>({...t,status:'pending'}));
  }

  async list(eligible=()=>true) {const disk=await readJSONIfExists(this.filePath);return (disk?.tasks??[]).filter(eligible);}
  async retry(id,eligible=()=>true) {
    await fs.mkdir(path.dirname(this.filePath),{recursive:true});const lock=await acquireWriterLock(this.lockDir,{recoverStale:true,waitMs:5000});
    try{await this.load(true);const task=this.tasks.get(id);if(!task||!eligible(task)||task.status!=='failed')throw new Error('failed task unavailable');task.status='pending';task.attempts=0;task.retryCount=(task.retryCount??0)+1;task.updatedAt=new Date().toISOString();delete task.lastError;await this.persist();return task;}finally{await lock.release();}
  }

  // R6: worker ownership is separate from the short queue state lock. An enqueue can
  // commit while a model call is in progress. Recover running tasks only after obtaining
  // the worker lock; an enqueue never reclaims an active task. Local single-worker design.
  // EverOS background queue is a design reference; this code is CHE-native.
  async withQueueLock(fn, recoverRunning=false) {
    const lock=await acquireWriterLock(this.lockDir,{recoverStale:true,waitMs:5000});
    try{await this.load(true,recoverRunning);return await fn();}finally{await lock.release();}
  }
  async drain(handlers, { maxTasks = 16, eligible = () => true } = {}) {
    await fs.mkdir(path.dirname(this.filePath), {recursive:true});
    const worker=await acquireWriterLock(this.workerLockDir,{recoverStale:true,waitMs:5000});
    try {
      const ids=await this.withQueueLock(async()=>{
        await this.persist(); // publish recovered running tasks before claiming
        return [...this.tasks.values()].filter(t=>t.status==='pending'&&eligible(t)&&typeof handlers[t.kind]==='function').map(t=>t.id);
      },true);
      const results=[];
      for(const id of ids){
        if(results.length>=maxTasks)break;
        const task=await this.withQueueLock(async()=>{
          const current=this.tasks.get(id);
          if(!current||current.status!=='pending'||!eligible(current))return undefined;
          current.status='running';current.attempts++;current.updatedAt=new Date().toISOString();
          await this.persist();return structuredClone(current);
        });
        if(!task)continue;
        let output,error,failed=false;
        try{output=await handlers[task.kind](task.payload,task);}catch(e){failed=true;error=e?.code??e?.message??String(e);}
        const result=await this.withQueueLock(async()=>{
          const current=this.tasks.get(id);
          if(!current||current.status!=='running'||current.attempts!==task.attempts)throw new Error('queue claim changed during execution');
          current.updatedAt=new Date().toISOString();
          if(failed){current.status=current.attempts>=3?'failed':'pending';current.lastError=error;}
          else if(['retryable','partial','configuration_changed','paused','needs_review','disabled'].includes(output?.status)){
            current.status=output.status==='partial'?'pending':(current.attempts>=3?'failed':'pending');
            if(output.status==='partial')current.attempts=0;
          }else{
            current.status='completed';this.tasks.delete(id);
            if(current.idempotencyKey){this.activeKeys.delete(current.idempotencyKey);this.completedKeys.add(current.idempotencyKey);}
          }
          await this.persist();
          return {id,kind:current.kind,status:current.status,...(failed?{error}:{output})};
        });
        results.push(result);
      }
      return results;
    }finally{await worker.release();}
  }
}
