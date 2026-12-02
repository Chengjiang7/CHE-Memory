// [V6 ARCH-NOTE] A retry epoch is bounded; distinct observed fingerprints are not proof of distinct work.
// Preserve the entire bounded epoch history and require a work fingerprint for partial progress.
// Runtime settlement contract. Completion is an explicit positive acknowledgement,
// not the absence of an exception. Domain outcomes remain available to callers.
const done=new Set(['completed','idle','skipped','ready']);
const retry=new Set(['retryable','blocked','configuration_changed','configuration_mismatch','paused','needs_review','needs_reform','disabled','queued','running','prepared','source_changed']);
export const MAX_STALLED_ATTEMPTS=3;
export const MAX_EPOCH_ATTEMPTS=256;
export function taskDisposition(output){
 const status=output?.status;
 if(output?.taskTerminal===true||['failed','abandoned','rejected'].includes(status))return {kind:'failed',status:String(status??'failed'),reason:output?.reason??'terminal_failure'};
 if(status==='partial'||done.has(status)&&output?.morePending===true||status==='ready'&&Number.isSafeInteger(output.eligible)&&Number.isSafeInteger(output.total)&&output.total<output.eligible)return {kind:'partial',status:'partial',reason:output?.reason??'remaining_work',progress:typeof output.taskProgress==='string'?output.taskProgress.slice(0,256):undefined};
 if(done.has(status))return {kind:'done',status};
 if(retry.has(status))return {kind:'retry',status,reason:output?.reason??output?.error??status};
 return {kind:'retry',status:'invalid_outcome',reason:'unrecognized task outcome: '+String(status??'missing')};
}
// A finite retry epoch cannot be kept alive by rotating fingerprints or fabricated counts.
// Explicit retry begins a new epoch; a terminal result is sticky otherwise.
export function settleTask(task,output,error){
 if(task.status==='failed')return {status:'failed',lastOutcome:task.lastOutcome};
 const d=error!==undefined?{kind:'retry',status:'exception',reason:error}:taskDisposition(output);
 if(d.kind==='done')return {status:'completed',clear:true};
 const last=task.lastOutcome??{},history=task.progressHistory??(last.progress===undefined?[]:[last.progress]);
 const attempts=(task.settlementAttempts??0)+1;
 const advanced=d.kind==='partial'&&d.progress!==undefined&&d.progress.length>0&&!history.includes(d.progress);
 const progressHistory=advanced?[...history,d.progress]:history;
 const stalled=advanced?0:(task.stalledAttempts??0)+1;
 const exhausted=attempts>=MAX_EPOCH_ATTEMPTS;
 return {status:d.kind==='failed'||stalled>=MAX_STALLED_ATTEMPTS||exhausted?'failed':'pending',settlementAttempts:attempts,stalledAttempts:stalled,progressHistory,lastOutcome:{status:d.status,reason:exhausted?'retry_epoch_budget_exhausted':String(d.reason??'').slice(0,256),...(d.progress!==undefined?{progress:d.progress}:last.progress!==undefined?{progress:last.progress}:{})},...(error!==undefined?{lastError:String(error).slice(0,256)}:{})};
}
