// [V6 ARCH-NOTE] 通用 Dreaming 调度包装，调用维护/processor 路径。Session 的 native semantic、native tiered 和外部 processor 仍存在分流。不要把本文件误作 V6 小/大 Dream 的唯一执行器。
import {sourceClaims} from './cognition/memory-demand.mjs';
import { refKey } from '../../memory-filestore/src/storage/ledger.mjs';
import { targetKey } from '../../memory-filestore/src/storage/state.mjs';
import { L1_SPEC } from '../../memory-filestore/src/maintenance/processors.mjs';

const MAX_ACCUMULATED_BYTES = 184 * 1024;
const MAX_LOGICAL_INTERVAL = 6.5 * 24 * 60 * 60 * 1000;

// Scheduling hint only. The actual maintenance processor still verifies sources.
export function organizationValueHint(text,speaker,subjectId){
  if(speaker!==subjectId&&speaker!=='user')return {valuable:false,revision:false,priority:0};
  const claims=sourceClaims({user:String(text??'')});
  const revision=claims.some(c=>c.types.includes('revision'));
  const valuable=revision||claims.some(c=>c.types.some(t=>['commitment','pending','boundary'].includes(t)));
  return {valuable,revision,priority:revision?3:valuable?2:0};
}

export async function runDreaming(store, execution, { maxBatches = 4, processorId, mode = 'daily', force = false, valueDriven=false } = {}) {
  const subjectId = execution.subjectId;
  const scopeId = execution.authorizedScope.memoryScopeId;
  const key = targetKey(subjectId, scopeId, `scope:${scopeId}`, processorId ?? L1_SPEC.id);
  const checkpoint = store.state.targetCheckpoints.get(key);
  const cursor = checkpoint?.cursorVersion === 1 ? checkpoint.basedOnSequence : 0;
  let bytes = 0;
  let previousTime = -Infinity;
  let first = Infinity;
  let latest = -Infinity;
  let valuableSources=0,revisionSources=0;
  for (const binding of store.state.sources.values()) {
    if (binding.subjectId !== subjectId || binding.scopeId !== scopeId || binding.deletedBy) continue;
    const text = store.state.bodies.get(refKey(binding.result.ref));
    if (!text) continue;
    const when = Date.parse(binding.occurredAt ?? binding.receivedAt);
    if (binding.recordedCommit <= cursor) {
      previousTime = Math.max(previousTime, when);
      continue;
    }
    bytes += text.length;
    if(valueDriven){const record=store.state.records.get(refKey(binding.result.ref));const hint=organizationValueHint(text.toString('utf8'),record?.payload?.speakerId,subjectId);if(hint.valuable)valuableSources++;if(hint.revision)revisionSources++;}
    first = Math.min(first, when);
    latest = Math.max(latest, when);
  }
  const elapsedMs = bytes ? latest - (Number.isFinite(previousTime) ? previousTime : first) : 0;
  const triggerReason = force || mode==='deep' ? 'explicit_deep' : checkpoint?.morePending ? 'resume_accumulated_batch'
    : bytes >= MAX_ACCUMULATED_BYTES ? 'history_bytes'
    : elapsedMs >= MAX_LOGICAL_INTERVAL ? 'logical_time'
    : valueDriven&&bytes>0&&(revisionSources>0&&cursor>0||valuableSources>=3) ? 'source_value_hint' : undefined;
  if (!triggerReason) return { status: 'idle', bytes, elapsedMs,valuableSources,revisionSources };
  const batches = [];
  for (let i = 0; i < maxBatches; i++) {
    const work = await store.admin.maintain({ level: 'L1', scopeId, triggerReason, processorId, mode }, execution);
    batches.push(work);
    if (work.status !== 'completed' || !work.morePending) return { status: work.status, triggerReason, batches };
  }
  return { status: 'partial', triggerReason, batches };
}
