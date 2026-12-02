// [V6 ARCH-NOTE] Bounded scheduling feedback. Inputs are observed pending tasks,
// foreground waits, and model budget. No unvalidated optimality or hidden rate changes.
export function backgroundBatch({maxTasks,progress,resources,usage={},limits={},previous}){
 if(!Number.isSafeInteger(maxTasks)||maxTasks<1||maxTasks>64)throw Error('invalid feedback maximum');
 const pending=progress.pending??0;
 if(!pending)return {maxTasks:0,reason:'idle',pending,failures:(resources.failed??0)+(resources.rejected??0)};
 const exhausted=[['maxCalls','calls'],['maxTokens','tokens'],['maxCostUsd','estimatedCostUsd']].some(([k,v])=>limits[k]!==undefined&&(usage[v]??0)>=limits[k]);
 const foregroundPressure=(resources.waiting?.foreground??0)>0||(resources.oldestWaitMs?.foreground??0)>500;
 const failures=(resources.failed??0)+(resources.rejected??0),newFailure=previous!==undefined&&failures>previous.failures;
 const cap=Math.min(maxTasks,pending);
 const result=exhausted||foregroundPressure||newFailure?1:Math.min(cap,Math.max(1,(previous?.maxTasks??0)+1));
 return {maxTasks:result,reason:exhausted?'budget_pressure':foregroundPressure?'foreground_pressure':newFailure?'failure_pressure':'bounded_backlog',pending,failures};
}
