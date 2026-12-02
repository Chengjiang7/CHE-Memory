// [V6 ARCH-NOTE] Standalone 持久文件任务队列；处理任务合并、运行恢复、重试、进度与 drain。
// 队列状态是运行状态，不是认知权威；业务处理结果由 task-settlement 解释，不能因为 handler 返回就视为成功。
// 进度统计以已结算与未结算任务为单位，注意同类后继任务和动态新增工作。
import {settleTask,MAX_EPOCH_ATTEMPTS} from './task-settlement.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeAtomic, readJSONIfExists, safeName } from '../../../memory-filestore/src/storage/fsio.mjs';
import { acquireWriterLock } from '../../../memory-filestore/src/storage/lock.mjs';

const QUEUE_SCHEMA = 'che.memory.task-queue/v5';
// Canonical JSON is the task payload contract, not object insertion order.
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const taskIdentity=(kind,payload)=>safeName(JSON.stringify([kind,canonical(payload)]));
const scopeOf=t=>t.payload?.scopeId??null;
const bucketOf=t=>JSON.stringify([scopeOf(t),t.kind]);
const emptyCounts=()=>({completed:0,pending:0,running:0,failed:0});
const validGeneration=g=>g&&Number.isSafeInteger(g.inputCut)&&g.inputCut>=0&&typeof g.now==='string'&&Number.isFinite(Date.parse(g.now))&&(g.units===null||Array.isArray(g.units)&&new Set(g.units.map(u=>u.id)).size===g.units.length&&g.units.every(u=>typeof u.id==='string'&&['pending','completed','superseded','partial'].includes(u.status)&&(u.progress===undefined||Array.isArray(u.progress)&&u.progress.every(x=>typeof x==='string')&&new Set(u.progress).size===u.progress.length)));
const validScope=s=>s===null||typeof s==='string'&&s.length>0;
function checkedQueue(disk){
 if(disk===undefined||disk===null)return undefined;
 const valid=disk.schema===QUEUE_SCHEMA&&Array.isArray(disk.tasks)&&disk.completedIdentities&&typeof disk.completedIdentities==='object'&&!Array.isArray(disk.completedIdentities)&&disk.completedCounts&&typeof disk.completedCounts==='object'&&!Array.isArray(disk.completedCounts);
 if(!valid)throw new Error('invalid task queue baseline; rebuild development runtime state');
 const seen=new Set(),keys=new Set();for(const [k,v] of Object.entries(disk.completedIdentities)){if(!k||typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))throw Error('invalid completed task identity');keys.add(k);}for(const t of disk.tasks){if(!t||typeof t.id!=='string'||seen.has(t.id)||typeof t.kind!=='string'||!t.kind||!t.payload||typeof t.payload!=='object'||Array.isArray(t.payload)||!Number.isSafeInteger(t.attempts)||t.attempts<0||!validScope(scopeOf(t))||!['pending','running','failed'].includes(t.status))throw new Error('invalid persisted task');seen.add(t.id);if(t.idempotencyKey){if(keys.has(t.idempotencyKey))throw Error('duplicate persisted task identity');keys.add(t.idempotencyKey);}}
 for(const [k,v] of Object.entries(disk.completedCounts)){let tuple;try{tuple=JSON.parse(k);}catch{throw new Error('invalid progress bucket');}if(!Array.isArray(tuple)||tuple.length!==2||!validScope(tuple[0])||typeof tuple[1]!=='string'||!tuple[1]||!Number.isSafeInteger(v)||v<0)throw new Error('invalid progress bucket');}
 for(const field of ['captureAdmissions','reconcileCursors','settledGenerations'])if(!disk[field]||typeof disk[field]!=='object'||Array.isArray(disk[field]))throw Error('invalid task queue reconciliation state');
 for(const t of disk.tasks)if(t.generation&&!validGeneration(t.generation))throw Error('invalid task generation');
 for(const [k,v] of Object.entries(disk.settledGenerations))if(v.id!==k||v.status!=='completed'||!validScope(v.scopeId)||typeof v.kind!=='string'||!validGeneration(v))throw Error('invalid settled generation');
 for(const [k,v] of Object.entries(disk.captureAdmissions))if(!k||typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))throw Error('invalid capture admission');
 for(const [k,v] of Object.entries(disk.reconcileCursors))if(!k||!v||!Number.isSafeInteger(v.cut)||v.cut<0||!Number.isSafeInteger(v.sequence)||v.sequence<0||v.sequence>v.cut||typeof v.ref!=='string'||typeof v.complete!=='boolean')throw Error('invalid reconciliation checkpoint');
 return disk;
}
// One authoritative persisted snapshot. Units count admitted jobs, not unknown
// future work, time or tokens. New work can expand or restart a scope cohort.
export function queueProgress(disk,eligible=()=>true){
 disk=checkedQueue(disk);
 const scopes=new Map();
 const add=(scope,kind,status,count=1)=>{const k=JSON.stringify(scope);if(!scopes.has(k))scopes.set(k,{scopeId:scope,kinds:new Map()});const m=scopes.get(k).kinds;if(!m.has(kind))m.set(kind,emptyCounts());m.get(kind)[status]+=count;};
 for(const [key,n] of Object.entries(disk?.completedCounts??{})){const [scope,kind]=JSON.parse(key);if(eligible({kind,payload:scope===null?{}:{scopeId:scope}}))add(scope,kind,'completed',n);}
 for(const task of disk?.tasks??[])if(eligible(task))add(scopeOf(task),task.kind,task.status);
 const summary=c=>{const total=c.completed+c.pending+c.running+c.failed;return {...c,total,settled:c.completed+c.failed,completion:total?c.completed/total:null,status:c.running?'running':c.pending?'pending':c.failed?'blocked':total?'completed':'idle'};};
 const sum=xs=>xs.reduce((c,x)=>{for(const k of Object.keys(c))c[k]+=x[k];return c;},emptyCounts());
 const rows=[...scopes.values()].map(({scopeId,kinds})=>({scopeId,...summary(sum([...kinds.values()])),kinds:[...kinds].map(([kind,c])=>({kind,...summary(c)}))}));
 return {schema:'che.memory.progress/v1',unit:'admitted_task',dynamicTotal:true,updatedAt:disk?.updatedAt??null,...summary(sum(rows)),scopes:rows};
}
export function formatQueueProgress(p,width=24){
 const n=p.completion===null?0:Math.floor(p.completion*width);
 return `[${'█'.repeat(n)}${'░'.repeat(width-n)}] ${p.completed}/${p.total} ${p.completion===null?'--':(p.completion*100).toFixed(1)+'%'} | ${p.status} | running ${p.running} | pending ${p.pending} | failed ${p.failed}`;
}
const AGING_MS = 5 * 60 * 1000;
// A finite priority advantage, not a permanently privileged lane. Waiting time
// ages from the last service attempt; partial/retry jobs yield to older jobs.
export function maintenanceOrder(a,b,now=Date.now()){
 const ready=t=>Date.parse(t.lastAttemptAt??t.createdAt);
 const time=t=>Number.isFinite(ready(t))?Math.min(now,ready(t)):now;
 const score=t=>(t.priority??0)+(now-time(t))/AGING_MS;
 return score(b)-score(a)||time(a)-time(b);
}

/**
 * EverOS-inspired file-backed persistent background task queue.
 * - Survives process restarts (interrupted `running` tasks recover to `pending`)
 * - Idempotency key deduplication prevents duplicate writes on crash-restart
 * - Process-level writer lock prevents multi-process race conditions during drain()
 */
export class FileTaskQueue {
  constructor(filePath,{clock=Date.now}={}) {
    this.clock=clock;
    this.filePath = filePath;
    this.lockDir = path.join(path.dirname(filePath), '.queue-lock');
    this.workerLockDir = path.join(path.dirname(filePath), '.queue-worker-lock');
    this.tasks = new Map();
    this.activeKeys = new Map();
    this.completedIdentities = new Map();
    this.completedCounts = new Map();
    this.captureAdmissions=new Map();this.reconcileCursors=new Map();this.settledGenerations=new Map();
    this.loaded = false;
  }

  async load(force = false, recoverRunning = false) {
    if (this.loaded && !force) return;
    this.tasks.clear();
    this.activeKeys.clear();
    this.completedIdentities.clear();
    this.completedCounts.clear();
    this.captureAdmissions.clear();this.reconcileCursors.clear();this.settledGenerations.clear();
    const disk = checkedQueue(await readJSONIfExists(this.filePath));
    // Retain a compact comparison snapshot of committed data, before recovery mutates tasks.
    this.persistedPayload=disk?JSON.stringify({...disk,updatedAt:undefined}):null;
    for(const [k,v] of Object.entries(disk?.settledGenerations??{}))this.settledGenerations.set(k,v);
    for(const [k,v] of Object.entries(disk?.captureAdmissions??{}))this.captureAdmissions.set(k,v);
    for(const [k,v] of Object.entries(disk?.reconcileCursors??{}))this.reconcileCursors.set(k,v);
    for(const [k,v] of Object.entries(disk?.completedCounts??{}))this.completedCounts.set(k,v);
    for(const [k,v] of Object.entries(disk?.completedIdentities??{}))this.completedIdentities.set(k,v);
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
    const payload={schema:QUEUE_SCHEMA,completedCounts:Object.fromEntries(this.completedCounts),
      settledGenerations:Object.fromEntries(this.settledGenerations),captureAdmissions:Object.fromEntries(this.captureAdmissions),reconcileCursors:Object.fromEntries(this.reconcileCursors),
      completedIdentities:Object.fromEntries(this.completedIdentities),tasks:[...this.tasks.values()]};
    const serialized=JSON.stringify(payload);
    if(serialized===this.persistedPayload)return false; // no work changed; do not rewrite all history
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await writeAtomic(this.filePath,JSON.stringify({...payload,updatedAt:new Date(this.clock()).toISOString()})+'\n');
    this.persistedPayload=serialized;
    return true;
  }

  enqueueLoaded(kind, payload = {}, { idempotencyKey, coalesceKey, priority=0 } = {}) {
    if(typeof kind!=='string'||!kind||!payload||typeof payload!=='object'||Array.isArray(payload)||!validScope(scopeOf({payload}))||idempotencyKey!==undefined&&(typeof idempotencyKey!=='string'||!idempotencyKey||idempotencyKey.length>4096))throw Error('invalid task identity');
    payload=JSON.parse(JSON.stringify(payload));const identity=taskIdentity(kind,payload);
    if(!Number.isSafeInteger(priority)||priority<0||priority>3||coalesceKey!==undefined&&(typeof coalesceKey!=='string'||!coalesceKey||coalesceKey.length>512||idempotencyKey))throw new Error('invalid maintenance scheduling settings');
    if (idempotencyKey) {
      if (this.completedIdentities.has(idempotencyKey)) {
        if(this.completedIdentities.get(idempotencyKey)!==identity)throw Error('task identity conflict');
        return { id: null, kind, idempotencyKey, status: 'duplicate_completed' };
      }
      const existingId = this.activeKeys.get(idempotencyKey);
      if (existingId && this.tasks.has(existingId)) {
        if(taskIdentity(this.tasks.get(existingId).kind,this.tasks.get(existingId).payload)!==identity)throw Error('task identity conflict');
        return { ...this.tasks.get(existingId), status: 'duplicate_pending' };
      }
    }
    // Scope-wide jobs recalculate their input from the Ledger when executed.
    // Never merge individual source extraction, a running job or a failed job.
    if(coalesceKey){const related=[...this.tasks.values()].filter(t=>t.coalesceKey===coalesceKey);if(related.some(t=>taskIdentity(t.kind,t.payload)!==identity))throw Error('coalesced job payload mismatch');const existing=related.find(t=>t.status==='pending'&&!t.generation&&t.attempts===0);
      if(existing){const nextP=Math.max(existing.priority??0,priority);if(nextP!==(existing.priority??0)){existing.priority=nextP;}return {...existing,status:'coalesced_pending'};}}
    // A new scope cohort starts only after all admitted jobs in that scope settled successfully.
    // Failed jobs stay visible and prevent a misleading 100% completion.
    const scope=scopeOf({payload});
    if(![...this.tasks.values()].some(t=>scopeOf(t)===scope)){for(const k of this.completedCounts.keys())if(JSON.parse(k)[0]===scope)this.completedCounts.delete(k);}
    const task = {
      id: `task-${randomUUID()}`,
      kind,
      payload,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(coalesceKey ? {coalesceKey} : {}),priority,
      status: 'pending',
      attempts: 0,
      createdAt: new Date(this.clock()).toISOString(),
      updatedAt: new Date(this.clock()).toISOString(),
    };
    this.tasks.set(task.id, task);
    if (idempotencyKey) this.activeKeys.set(idempotencyKey, task.id);
    
    return task;
  }

  async enqueue(kind,payload={},opts={}){
    await fs.mkdir(path.dirname(this.filePath),{recursive:true});
    return this.withQueueLock(async()=>{const task=this.enqueueLoaded(kind,payload,opts);await this.persist();return task;});
  }
  // Capture admission and execution-directory changes commit together. A capture key
  // records admission only, not semantic completion. The authoritative source remains FileStore.
  async admitCaptures(units,{checkpointKey,expectedCheckpoint,nextCheckpoint}={}){
    if(!Array.isArray(units)||units.some(u=>!u||typeof u.key!=='string'||!u.key||!Array.isArray(u.jobs)))throw Error('invalid capture admissions');
    if(checkpointKey!==undefined&&(typeof checkpointKey!=='string'||!checkpointKey||!nextCheckpoint||!Number.isSafeInteger(nextCheckpoint.cut)||nextCheckpoint.cut<0||!Number.isSafeInteger(nextCheckpoint.sequence)||nextCheckpoint.sequence<0||nextCheckpoint.sequence>nextCheckpoint.cut||typeof nextCheckpoint.ref!=='string'||typeof nextCheckpoint.complete!=='boolean'))throw Error('invalid reconciliation checkpoint');
    await fs.mkdir(path.dirname(this.filePath),{recursive:true});
    return this.withQueueLock(async()=>{
      if(checkpointKey&&JSON.stringify(this.reconcileCursors.get(checkpointKey)??null)!==JSON.stringify(expectedCheckpoint??null))throw Error('capture reconciliation checkpoint changed');
      const results=[];
      for(const unit of units){
        const digest=safeName(JSON.stringify(canonical(unit.jobs)));const prior=this.captureAdmissions.get(unit.key);
        if(prior!==undefined){if(prior!==digest)throw Error('capture admission identity conflict');results.push([]);continue;}
        const jobs=unit.jobs.map(j=>this.enqueueLoaded(j.kind,j.payload,j.options));
        this.captureAdmissions.set(unit.key,digest);results.push(jobs);
      }
      if(checkpointKey)this.reconcileCursors.set(checkpointKey,nextCheckpoint);
      await this.persist();return results;
    });
  }
  // Authority-derived obligations deduplicate active (including failed) generations,
  // not historical completed keys: a formerly superseded revision may reappear.
  async admitDerived(kind,scopeId,units,{priority=1}={}){
    if(typeof kind!=='string'||!validScope(scopeId)||!Array.isArray(units)||new Set(units.map(u=>u.id)).size!==units.length||units.some(u=>typeof u.id!=='string'||!u.id))throw Error('invalid derived obligations');
    await fs.mkdir(path.dirname(this.filePath),{recursive:true});
    return this.withQueueLock(async()=>{
      const existing=new Map([...this.tasks.values()].filter(t=>t.kind===kind&&scopeOf(t)===scopeId&&t.payload.unit).map(t=>[t.payload.unit.id,t]));
      const jobs=[];
      for(const unit of units){const prior=existing.get(unit.id);if(prior){if(taskIdentity(kind,{scopeId,unit})!==taskIdentity(kind,prior.payload))throw Error('derived obligation identity conflict');continue;}jobs.push(this.enqueueLoaded(kind,{scopeId,unit},{priority}));}
      if(jobs.length)await this.persist();return jobs;
    });
  }
  async reconciliationCheckpoint(key){const disk=checkedQueue(await readJSONIfExists(this.filePath));return disk?.reconcileCursors?.[key]??null;}

  async pending() {
    const disk=checkedQueue(await readJSONIfExists(this.filePath));
    return (disk?.tasks??[]).filter(t=>t.status==='pending'||t.status==='running').map(t=>({...t}));
  }

  async progress(eligible=()=>true){return queueProgress(await readJSONIfExists(this.filePath),eligible);}
  async generationProgress(eligible=()=>true){
    const disk=checkedQueue(await readJSONIfExists(this.filePath));const active=(disk?.tasks??[]).filter(t=>t.generation&&eligible(t)).map(t=>({id:t.id,kind:t.kind,scopeId:scopeOf(t),status:t.status,...t.generation}));
    const settled=Object.values(disk?.settledGenerations??{}).filter(t=>eligible({kind:t.kind,payload:{scopeId:t.scopeId}}));
    const rows=[...active,...settled].map(({units,...r})=>{const counts={total:units?.length??null,completed:0,superseded:0,partial:0,failed:0,pending:0};for(const u of units??[])counts[u.status==='pending'&&r.status==='failed'?'failed':u.status]++;const byUnitType={};for(const u of units??[]){if(!u.unitType)continue;const c=byUnitType[u.unitType]??={total:0,completed:0,superseded:0,partial:0,failed:0,pending:0};c.total++;c[u.status==='pending'&&r.status==='failed'?'failed':u.status]++;}return {...r,counts,...(Object.keys(byUnitType).length?{byUnitType}:{}),observedSubsteps:(units??[]).reduce((n,u)=>n+(u.progress?.length??0),0)};});
    return {schema:'che.memory.work-generations/v1',unit:'domain_specific',generations:rows};
  }
  async list(eligible=()=>true) {const disk=checkedQueue(await readJSONIfExists(this.filePath));return (disk?.tasks??[]).filter(eligible);}
  async retry(id,eligible=()=>true) {
    await fs.mkdir(path.dirname(this.filePath),{recursive:true});const lock=await acquireWriterLock(this.lockDir,{recoverStale:true,waitMs:5000});
    try{await this.load(true);const task=this.tasks.get(id);if(!task||!eligible(task)||task.status!=='failed')throw new Error('failed task unavailable');task.status='pending';task.attempts=0;task.stalledAttempts=0;delete task.lastOutcome;delete task.progressHistory;delete task.settlementAttempts;task.retryCount=(task.retryCount??0)+1;task.updatedAt=new Date(this.clock()).toISOString();delete task.lastError;await this.persist();return task;}finally{await lock.release();}
  }

  // R6: worker ownership is separate from the short queue state lock. An enqueue can
  // commit while a model call is in progress. Recover running tasks only after obtaining
  // the worker lock; an enqueue never reclaims an active task. Local single-worker design.
  // EverOS background queue is a design reference; this code is CHE-native.
  async withQueueLock(fn, recoverRunning=false) {
    const lock=await acquireWriterLock(this.lockDir,{recoverStale:true,waitMs:5000});
    try{await this.load(true,recoverRunning);return await fn();}finally{await lock.release();}
  }
  // [V6 ARCH-NOTE] 锁/任务运行/结算边界要区分；外部 handler 不能长期持有权威账本 writer，失败必须保留可追踪状态。
  async drain(handlers, { maxTasks = 16, eligible = () => true, onProgress, planGeneration, observeGeneration, signal } = {}) {
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(maxTasks)||maxTasks<1||maxTasks>10000)throw new Error('invalid maxTasks');
    if(onProgress!==undefined&&typeof onProgress!=='function')throw new Error('invalid progress observer');
    const observe=async()=>{if(onProgress)try{const snapshot=await this.progress(eligible);Promise.resolve(onProgress(snapshot)).catch(()=>{});}catch{/* Observability must not affect task settlement. */}};
    await fs.mkdir(path.dirname(this.filePath), {recursive:true});
    const worker=await acquireWriterLock(this.workerLockDir,{recoverStale:true,waitMs:5000});
    try {
      const ids=await this.withQueueLock(async()=>{
        await this.persist(); // publish recovered running tasks before claiming
        const now=this.clock();return [...this.tasks.values()].filter(t=>t.status==='pending'&&eligible(t)&&typeof handlers[t.kind]==='function').sort((a,b)=>maintenanceOrder(a,b,now)).map(t=>t.id);
      },true);
      await observe();
      const results=[];
      for(const id of ids){
        if(results.length>=maxTasks||signal?.aborted)break;
        const task=await this.withQueueLock(async()=>{
          const current=this.tasks.get(id);
          if(signal?.aborted||!current||current.status!=='pending'||!eligible(current))return undefined;
          if(current.attempts>=MAX_EPOCH_ATTEMPTS){current.status='failed';current.lastOutcome={status:'exception',reason:'retry_epoch_dispatch_budget_exhausted'};current.updatedAt=new Date(this.clock()).toISOString();await this.persist();return undefined;}
          if(!current.generation&&planGeneration){const plan=await planGeneration(structuredClone(current));if(plan){if(!Number.isSafeInteger(plan.inputCut)||plan.inputCut<0||typeof plan.now!=='string'||!Number.isFinite(Date.parse(plan.now))||plan.units!==null&&(!Array.isArray(plan.units)||new Set(plan.units.map(u=>u.id)).size!==plan.units.length||plan.units.some(u=>typeof u.id!=='string')))throw Error('invalid frozen generation');current.generation={...structuredClone(plan),units:plan.units?.map(u=>({...u,status:'pending'}))??null};}}
          current.status='running';current.attempts++;current.updatedAt=new Date(this.clock()).toISOString();current.lastAttemptAt=current.updatedAt;
          await this.persist();return structuredClone(current);
        });
        if(!task)continue;
        await observe();
        let output,error,failed=false;
        try{output=await handlers[task.kind](task.payload,task);}catch(e){failed=true;error=e?.code??e?.message??String(e);}
        const result=await this.withQueueLock(async()=>{
          const current=this.tasks.get(id);
          if(!current||current.status!=='running'||current.attempts!==task.attempts)throw new Error('queue claim changed during execution');
          current.updatedAt=new Date(this.clock()).toISOString();current.lastAttemptAt=current.updatedAt;
          // Observe only actual domain commits. The generation owns a fixed set of IDs;
          // arbitrary handler counts and new IDs cannot increase its denominator.
          if(current.generation?.units&&observeGeneration){const observed=await observeGeneration(task,output,failed?error:undefined);for(const u of current.generation.units){const value=observed?.get(u.id),status=typeof value==='string'?value:value?.status;if(['pending','partial'].includes(u.status)&&['completed','superseded','partial'].includes(status))u.status=status;
            // Substep identities come from durable domain checkpoints, not handler reports.
            if(Array.isArray(value?.progress)&&value.progress.every(x=>typeof x==='string'))u.progress=[...new Set([...(u.progress??[]),...value.progress])].sort();}}
          if(current.generation?.units&&output){
            if(['completed','idle','skipped','ready'].includes(output.status)&&current.generation.units.some(u=>u.status==='pending'))output={...output,status:'partial',reason:'unsettled_frozen_work_units'};
            if(output.status==='partial'||output.status==='retryable'){const observed=current.generation.units.filter(u=>u.status!=='pending'||u.progress?.length);const progress=observed.length?safeName(JSON.stringify(observed.map(u=>[u.id,u.status,u.progress??[]]))):undefined;
              // A retryable outcome may have committed an actual substep. Preserve the
              // original reason, but count its unique observed effect as progress.
              output={...output,...(output.status==='retryable'&&progress?{status:'partial',reason:output.reason??'retryable_after_commit'}:{}),taskProgress:progress};}
          }
          // User cancellation is not evidence of a domain failure. Keep any observed
          // effects and leave the same frozen work retryable. A positively settled
          // task is still allowed to complete if cancellation raced its commit.
          const settlement=signal?.aborted&&(failed||!['completed','idle','skipped','ready'].includes(output?.status))?{status:'pending',attempts:Math.max(0,current.attempts-1),lastOutcome:{status:'cancelled',reason:'caller_cancelled'}}:settleTask(current,output,failed?error:undefined);
          const {clear,...patch}=settlement;Object.assign(current,patch);
          if(clear){if(current.generation)this.settledGenerations.set(id,{id,kind:current.kind,scopeId:scopeOf(current),status:current.status,...current.generation});this.tasks.delete(id);const k=bucketOf(current);this.completedCounts.set(k,(this.completedCounts.get(k)??0)+1);
            if(current.idempotencyKey){this.activeKeys.delete(current.idempotencyKey);this.completedIdentities.set(current.idempotencyKey,taskIdentity(current.kind,current.payload));}
          }
          await this.persist();
          return {id,kind:current.kind,status:current.status,...(failed?{error}:{output})};
        });
        results.push(result);
        await observe();
      }
      return results;
    }finally{await worker.release();}
  }
}
