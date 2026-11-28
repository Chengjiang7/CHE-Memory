import { refKey } from '../../memory-filestore/src/storage/ledger.mjs';
import { targetKey } from '../../memory-filestore/src/storage/state.mjs';
import { L1_SPEC } from '../../memory-filestore/src/maintenance/processors.mjs';

const MAX_ACCUMULATED_BYTES = 184 * 1024;
const MAX_LOGICAL_INTERVAL = 6.5 * 24 * 60 * 60 * 1000;

export async function runDreaming(store, execution, { maxBatches = 4, processorId, mode = 'daily', force = false } = {}) {
  const subjectId = execution.subjectId;
  const scopeId = execution.authorizedScope.memoryScopeId;
  const key = targetKey(subjectId, scopeId, `scope:${scopeId}`, processorId ?? L1_SPEC.id);
  const checkpoint = store.state.targetCheckpoints.get(key);
  const cursor = checkpoint?.cursorVersion === 1 ? checkpoint.basedOnSequence : 0;
  let bytes = 0;
  let previousTime = -Infinity;
  let first = Infinity;
  let latest = -Infinity;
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
    first = Math.min(first, when);
    latest = Math.max(latest, when);
  }
  const elapsedMs = bytes ? latest - (Number.isFinite(previousTime) ? previousTime : first) : 0;
  const triggerReason = force || mode==='deep' ? 'explicit_deep' : checkpoint?.morePending ? 'resume_accumulated_batch'
    : bytes >= MAX_ACCUMULATED_BYTES ? 'history_bytes'
    : elapsedMs >= MAX_LOGICAL_INTERVAL ? 'logical_time' : undefined;
  if (!triggerReason) return { status: 'idle', bytes, elapsedMs };
  const batches = [];
  for (let i = 0; i < maxBatches; i++) {
    const work = await store.admin.maintain({ level: 'L1', scopeId, triggerReason, processorId, mode }, execution);
    batches.push(work);
    if (work.status !== 'completed' || !work.morePending) return { status: work.status, triggerReason, batches };
  }
  return { status: 'partial', triggerReason, batches };
}
