import { randomUUID } from 'node:crypto';
import { planWork } from './planner.mjs';
import { l1Deterministic, snapshotFor } from './processors.mjs';

const MAX_ATTEMPTS = 2;
const MAX_TRANSIENT_NETWORK_ATTEMPTS = 3;
const RAW_PREVIEW_MAX_LEN = 500;

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'FETCH_FAILED', 'ABORT_ERR', 'NETWORK_ERROR', 'TRANSIENT_NETWORK', 'RATE_LIMITED',
]);

function extractFinishReason(error) {
  return error?.finishReason
    ?? error?.details?.finishReason
    ?? error?.cause?.finishReason
    ?? null;
}

function extractRawPreview(error) {
  const raw = error?.rawPreview
    ?? error?.details?.rawPreview
    ?? error?.raw
    ?? error?.details?.raw
    ?? error?.cause?.rawPreview
    ?? null;
  if (typeof raw !== 'string' || !raw.length) return null;
  return raw.length > RAW_PREVIEW_MAX_LEN ? `${raw.slice(0, RAW_PREVIEW_MAX_LEN)}…` : raw;
}

/**
 * Classify maintenance failure by error nature (D06):
 * - OUTPUT_TRUNCATED: immediate needs_review (retrying the identical cut wastes tokens; needs split/budget adjustment).
 * - STALE_CUT / STALE_CUT_POLICY: immediate needs_review (cut is stale; needs replanning on fresh cut/policy).
 * - MEMORY_MODEL_FORMAT / PROCESSOR_OUTPUT_INVALID: bounded retry (up to 2 attempts) then needs_review.
 * - Transient network errors (timeouts, 429, 5xx, socket resets): higher retry budget (up to 3 attempts) then needs_review.
 */
export function classifyMaintenanceError(error) {
  const rawCode = String(error?.code ?? error?.cause?.code ?? '');
  const status = Number(error?.status ?? error?.statusCode ?? error?.details?.status ?? 0);
  const finishReason = extractFinishReason(error);
  const rawPreview = extractRawPreview(error);
  const message = String(error?.message ?? '');

  if (
    rawCode === 'OUTPUT_TRUNCATED'
    || finishReason === 'length'
    || finishReason === 'max_tokens'
    || finishReason === 'MAX_TOKENS'
  ) {
    return {
      code: rawCode || 'OUTPUT_TRUNCATED',
      category: 'output_truncated',
      maxAttempts: 1,
      retryable: false,
      recoveryAction: 'split_batch_or_increase_budget',
      finishReason: finishReason ?? 'length',
      rawPreview,
    };
  }
  if (rawCode.startsWith('STALE_CUT')) {
    return {
      code: rawCode,
      category: 'stale_cut',
      maxAttempts: 1,
      retryable: false,
      recoveryAction: rawCode === 'STALE_CUT_POLICY' ? 'verify_policy_and_replan' : 'replan_on_fresh_cut',
      finishReason,
      rawPreview,
    };
  }
  if (rawCode === 'MEMORY_MODEL_FORMAT' || rawCode === 'PROCESSOR_OUTPUT_INVALID') {
    return {
      code: rawCode,
      category: 'model_format',
      maxAttempts: MAX_ATTEMPTS,
      retryable: true,
      recoveryAction: 'retry_with_strict_format_then_review',
      finishReason,
      rawPreview,
    };
  }
  if (
    TRANSIENT_NETWORK_CODES.has(rawCode)
    || status === 429
    || (status >= 500 && status <= 599)
    || /\b(timeout|timed out|rate limit|429|502|503|504|econnreset|socket hang up|network)\b/i.test(message)
  ) {
    return {
      code: rawCode || (status ? `HTTP_${status}` : 'TRANSIENT_NETWORK'),
      category: 'transient_network',
      maxAttempts: MAX_TRANSIENT_NETWORK_ATTEMPTS,
      retryable: true,
      recoveryAction: 'retry_transient_backoff',
      finishReason,
      rawPreview,
    };
  }
  return {
    code: rawCode || 'PROCESSOR_FAILED',
    category: 'processor_error',
    maxAttempts: MAX_ATTEMPTS,
    retryable: true,
    recoveryAction: 'retry_then_review',
    finishReason,
    rawPreview,
  };
}

function upsertAttemptRecord(history, entry) {
  const list = Array.isArray(history) ? [...history] : [];
  const idx = list.findIndex(item => item?.attemptId === entry.attemptId);
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.push(entry);
  return list;
}

/**
 * Run one maintenance unit (A6 / D05 / D06): plan fixed cut → upsert durable row → lease → run processor OUTSIDE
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
      cause: `no ${level} Processor configured${processorId ? ` (${processorId})` : ''}; manual L2 needs an explicit Processor`,
      finishReason: null, rawPreview: null, inputCut: row.inputCut } });
    return { status: 'paused', reason: 'capability_unavailable', level, workKey: row.workKey, demandGroupKey: row.demandGroupKey, logicalBatchId: row.logicalBatchId, inputCut: row.inputCut };
  }
  if (row.state === 'needs_review') {
    if (request.forceRetry === true) {
      row = await store.workQueue.transition(row.workKey, 'queued', { attempt: 0, lease: undefined });
    } else {
      return {
        status: 'needs_review',
        reason: 'awaiting_review',
        workKey: row.workKey,
        logicalBatchId: row.logicalBatchId,
        lastError: row.lastError,
        inputCut: row.inputCut,
      };
    }
  } else if (row.state === 'paused') {
    row = await store.workQueue.transition(row.workKey, 'queued');
  }
  if (row.state === 'prepared') return prepareOnly ? { status: 'prepared', workKey: row.workKey, demandGroupKey: row.demandGroupKey, logicalBatchId: row.logicalBatchId, inputCut: row.inputCut } : accept(store, row, execution);
  if (!['queued', 'retryable'].includes(row.state)) return { status: row.state, workKey: row.workKey, logicalBatchId: row.logicalBatchId, reason: 'row_busy' };
  await store.enqueue(() => store.ensureDefinition(processor.spec, execution));
  row = await store.workQueue.lease(row.workKey, `pid:${process.pid}`, leaseMs);
  const attemptId = randomUUID();
  row = await store.workQueue.transition(row.workKey, 'running', { attempt: row.attempt + 1, activeAttemptId: attemptId });
  if (store.faultAt) await store.faultAt('maintenance:running');
  let result;
  const snapshot = snapshotFor(store, plan);
  try {
    result = await processor.run({ plan: { ...plan, workKey: row.workKey, logicalBatchId: row.logicalBatchId }, snapshot, level, mode: request.mode });
    if (!Array.isArray(result?.projections) || !result.projections.length || result.projections.some(p => typeof p.projectionId !== 'string'))
      throw Object.assign(new Error('processor returned no valid projections'), { code: 'PROCESSOR_OUTPUT_INVALID' });
  } catch (error) {
    const classified = classifyMaintenanceError(error);
    const next = (!classified.retryable || row.attempt >= classified.maxAttempts) ? 'needs_review' : 'retryable';
    const nowIso = new Date().toISOString();
    const lastError = {
      code: classified.code,
      category: classified.category,
      recoveryAction: classified.recoveryAction,
      phase: `maintenance.${level}.run`,
      cause: error.message,
      finishReason: classified.finishReason,
      rawPreview: classified.rawPreview,
      inputCut: row.inputCut,
      at: nowIso,
    };
    const attemptHistory = upsertAttemptRecord(row.attemptHistory, {
      attemptId,
      attempt: row.attempt,
      workKey: row.workKey,
      outcome: next,
      errorCode: classified.code,
      errorCategory: classified.category,
      finishReason: classified.finishReason,
      timestamp: nowIso,
    });
    await store.workQueue.transition(row.workKey, next, {
      lastError,
      attemptHistory,
      activeAttemptId: undefined,
      lease: undefined,
    });
    return {
      status: next,
      workKey: row.workKey,
      logicalBatchId: row.logicalBatchId,
      lastError,
      inputCut: row.inputCut,
      error: { code: classified.code, category: classified.category, message: error.message, finishReason: classified.finishReason, rawPreview: classified.rawPreview },
    };
  }
  const preparedAt = new Date().toISOString();
  const attemptHistory = upsertAttemptRecord(row.attemptHistory, {
    attemptId,
    attempt: row.attempt,
    workKey: row.workKey,
    outcome: 'prepared',
    errorCode: null,
    errorCategory: null,
    finishReason: result.finishReason ?? null,
    timestamp: preparedAt,
  });
  row = await store.workQueue.transition(row.workKey, 'prepared', {
    readVersions: [...new Map([...row.readVersions, ...snapshot.additionalReadVersions()].map(r => [`${r.id}@${r.version}`, r])).values()],
    result: { projections: result.projections, definitionRefs: result.definitionRefs ?? [], algorithmFingerprint: result.algorithmFingerprint },
    attemptHistory,
    lease: undefined,
  });
  if (store.faultAt) await store.faultAt('maintenance:prepared');
  if (prepareOnly) return { status: 'prepared', workKey: row.workKey, demandGroupKey: row.demandGroupKey, logicalBatchId: row.logicalBatchId, inputCut: row.inputCut };
  return accept(store, row, execution);
}

export async function accept(store, row, execution) {
  row = await store.workQueue.transition(row.workKey, 'accepting');
  const attemptId = row.activeAttemptId ?? randomUUID();
  try {
    const checkpoint = await store.enqueue(() => store.acceptProjection({ workKey: row.workKey, demandGroupKey: row.demandGroupKey, targetKey: row.targetKey, level: row.level,
      subjectId: row.work.subjectId, scopeId: row.work.scopeId, inputCut: row.inputCut, actualReadVersions: row.readVersions,
      actualMemberships: row.inputCut.membershipVersions, policy: row.policy, definitionRefs: row.result.definitionRefs,
      algorithmFingerprint: row.result.algorithmFingerprint, projections: row.result.projections, expectedCheckpointVersion: row.expectedCheckpointVersion }, execution));
    const completedAt = new Date().toISOString();
    const attemptHistory = upsertAttemptRecord(row.attemptHistory, {
      attemptId,
      attempt: row.attempt ?? 0,
      workKey: row.workKey,
      outcome: 'completed',
      errorCode: null,
      errorCategory: null,
      finishReason: null,
      timestamp: completedAt,
    });
    await store.workQueue.transition(row.workKey, 'completed', {
      outputCommit: checkpoint.sequence ?? store.state.sequence,
      attemptHistory,
      activeAttemptId: undefined,
    });
    return { status: 'completed', workKey: row.workKey, logicalBatchId: row.logicalBatchId, checkpoint, projectionIds: row.result.projections.map(p => p.projectionId), morePending: row.truncated === true };
  } catch (error) {
    if (!String(error.code).startsWith('STALE_CUT')) { await store.workQueue.transition(row.workKey, 'prepared', {}); throw error; }
    const classified = classifyMaintenanceError(error);
    const nowIso = new Date().toISOString();
    const lastError = {
      code: classified.code,
      category: classified.category,
      recoveryAction: classified.recoveryAction,
      phase: error.phase ?? `maintenance.${row.level}.accept`,
      cause: error.message,
      finishReason: classified.finishReason,
      rawPreview: classified.rawPreview,
      inputCut: row.inputCut,
      details: error.details,
      at: nowIso,
    };
    const attemptHistory = upsertAttemptRecord(row.attemptHistory, {
      attemptId,
      attempt: row.attempt ?? 0,
      workKey: row.workKey,
      outcome: 'needs_review',
      errorCode: classified.code,
      errorCategory: classified.category,
      finishReason: classified.finishReason,
      timestamp: nowIso,
    });
    await store.workQueue.transition(row.workKey, 'needs_review', {
      lastError,
      attemptHistory,
      activeAttemptId: undefined,
    });
    return {
      status: 'needs_review',
      workKey: row.workKey,
      logicalBatchId: row.logicalBatchId,
      lastError,
      inputCut: row.inputCut,
      error: { code: classified.code, category: classified.category, message: error.message, details: error.details },
    };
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
