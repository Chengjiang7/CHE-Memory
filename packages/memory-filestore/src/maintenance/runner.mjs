import { planWork } from './planner.mjs';
import { l1Deterministic, snapshotFor } from './processors.mjs';

const MAX_ATTEMPTS = 2;

/**
 * Run one maintenance unit (A6): plan fixed cut → upsert durable row → lease → run processor OUTSIDE
 * the Owner transaction → prepared → Owner CAS acceptance (projection + checkpoint in one commit).
 * L2 without an explicitly provided Processor pauses with `capability_unavailable` (no fabricated text).
 */
export async function runMaintenance(store, request, execution) {
  const { level = 'L1', scopeId = execution.authorizedScope.memoryScopeId, processorId, leaseMs = 30000, prepareOnly = false, triggerReason = 'explicit' } = request;
  const subjectId = execution.subjectId;
  const processor = level === 'L1' ? (processorId ? store.processors.get(processorId) : l1Deterministic) : processorId ? store.processors.get(processorId) : undefined;
  const operator = processor
    ? { id: processor.spec.id, version: processor.spec.version, configFingerprint: processor.spec.contentHash }
    : { id: processorId ?? `l2:unconfigured`, version: 'none', configFingerprint: 'none' };
  const plan = planWork(store, { subjectId, scopeId, level, operator, triggerReason, maxItems: request.maxItems ?? processor?.spec.budgetDefaults?.maxItems ?? 500 });
  if (plan.state === 'completed') return { status: 'completed', reason: plan.reason, level, scopeId, afterSequence: plan.afterSequence, throughSequence: plan.throughSequence };
  const accepted = store.state.checkpoints.get(plan.workKey);
  if (accepted) return { status: 'completed', reason: 'already_accepted', workKey: plan.workKey, checkpoint: accepted, morePending: plan.truncated };
  let row = await store.workQueue.upsert(plan, triggerReason);
  if (row.state === 'completed') return { status: 'completed', reason: 'already_completed', workKey: row.workKey, outputCommit: row.outputCommit };
  if (!processor) {
    if (row.state !== 'paused') row = await store.workQueue.transition(row.workKey, 'paused', { lastError: { code: 'capability_unavailable', phase: `maintenance.${level}`,
      cause: `no ${level} Processor configured${processorId ? ` (${processorId})` : ''}; manual L2 needs an explicit Processor` } });
    return { status: 'paused', reason: 'capability_unavailable', level, workKey: row.workKey, demandGroupKey: row.demandGroupKey, inputCut: row.inputCut };
  }
  if (row.state === 'paused' || row.state === 'needs_review') row = await store.workQueue.transition(row.workKey, 'queued');
  if (row.state === 'prepared') return prepareOnly ? { status: 'prepared', workKey: row.workKey, demandGroupKey: row.demandGroupKey, inputCut: row.inputCut } : accept(store, row, execution);
  if (!['queued', 'retryable'].includes(row.state)) return { status: row.state, workKey: row.workKey, reason: 'row_busy' };
  await store.enqueue(() => store.ensureDefinition(processor.spec, execution));
  row = await store.workQueue.lease(row.workKey, `pid:${process.pid}`, leaseMs);
  row = await store.workQueue.transition(row.workKey, 'running', { attempt: row.attempt + 1 });
  if (store.faultAt) await store.faultAt('maintenance:running');
  let result;
  const snapshot=snapshotFor(store,plan);
  try {
    result = await processor.run({ plan: { ...plan, workKey: row.workKey }, snapshot, level, mode:request.mode });
    if (!Array.isArray(result?.projections) || !result.projections.length || result.projections.some(p => typeof p.projectionId !== 'string'))
      throw Object.assign(new Error('processor returned no valid projections'), { code: 'PROCESSOR_OUTPUT_INVALID' });
  } catch (error) {
    const next = row.attempt >= MAX_ATTEMPTS ? 'needs_review' : 'retryable';
    await store.workQueue.transition(row.workKey, next, { lastError: { code: error.code ?? 'PROCESSOR_FAILED', phase: `maintenance.${level}.run`, cause: error.message } });
    return { status: next, workKey: row.workKey, error: { code: error.code ?? 'PROCESSOR_FAILED', message: error.message } };
  }
  row = await store.workQueue.transition(row.workKey, 'prepared', { readVersions:[...new Map([...row.readVersions,...snapshot.additionalReadVersions()].map(r=>[`${r.id}@${r.version}`,r])).values()], result: { projections: result.projections, definitionRefs: result.definitionRefs ?? [],
    algorithmFingerprint: result.algorithmFingerprint }, lease: undefined });
  if (store.faultAt) await store.faultAt('maintenance:prepared');
  if (prepareOnly) return { status: 'prepared', workKey: row.workKey, demandGroupKey: row.demandGroupKey, inputCut: row.inputCut };
  return accept(store, row, execution);
}

export async function accept(store, row, execution) {
  row = await store.workQueue.transition(row.workKey, 'accepting');
  try {
    const checkpoint = await store.enqueue(() => store.acceptProjection({ workKey: row.workKey, demandGroupKey: row.demandGroupKey, targetKey: row.targetKey, level: row.level,
      subjectId: row.work.subjectId, scopeId: row.work.scopeId, inputCut: row.inputCut, actualReadVersions: row.readVersions,
      actualMemberships: row.inputCut.membershipVersions, policy: row.policy, definitionRefs: row.result.definitionRefs,
      algorithmFingerprint: row.result.algorithmFingerprint, projections: row.result.projections, expectedCheckpointVersion: row.expectedCheckpointVersion }, execution));
    await store.workQueue.transition(row.workKey, 'completed', { outputCommit: checkpoint.sequence ?? store.state.sequence });
    return { status: 'completed', workKey: row.workKey, checkpoint, projectionIds: row.result.projections.map(p => p.projectionId), morePending: row.truncated === true };
  } catch (error) {
    if (!String(error.code).startsWith('STALE_CUT')) { await store.workQueue.transition(row.workKey, 'prepared', {}); throw error; }
    await store.workQueue.transition(row.workKey, 'needs_review', { lastError: { code: error.code, phase: error.phase, cause: error.message } });
    return { status: 'needs_review', workKey: row.workKey, error: { code: error.code, message: error.message, details: error.details } };
  }
}

/** Accept a previously prepared row (e.g. `maintain --accept <workKey>` in a later process). */
export async function acceptPrepared(store, workKey, execution) {
  const row = await store.workQueue.get(workKey);
  if (!row) return { status: 'missing', workKey };
  if (store.state.checkpoints.has(workKey)) return { status: 'completed', reason: 'already_accepted', workKey, checkpoint: store.state.checkpoints.get(workKey) };
  if (row.state !== 'prepared') return { status: row.state, workKey, reason: 'not_prepared' };
  return accept(store, row, execution);
}
