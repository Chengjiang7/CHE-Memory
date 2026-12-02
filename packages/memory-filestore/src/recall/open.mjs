import {TIERED_CLASS,tieredReadable} from '../domain/tiered-dream.mjs';
import {CONTROL_CLASS} from '../domain/cognition-control.mjs';
import {SEMANTIC_CLASS,semanticReadable} from '../domain/semantic-record.mjs';
import { createHash } from 'node:crypto';
import { refKey } from '../storage/ledger.mjs';
import { displayText } from '../index/doc-text.mjs';
import { sliceBySelector } from '../semantics/discourse.mjs';
import { fitText } from './budget.mjs';
import { assertPurpose } from './read-view.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
export const OWNED_PROVIDER_ID = 'memory.owned-snapshot';

/** canonical source id 'che-source:["system","ns","partition","key"]' → sourceSystem */
export function sourceSystemOf(sourceId) {
  const m = String(sourceId).match(/^che-source:(\[.*\])$/);
  if (!m) return undefined;
  try { return JSON.parse(m[1])[0]; } catch { return undefined; }
}

/**
 * open (A5 / T07, FIX-14):
 *  - MemoryOpenRequest → exact record version; unauthorized → access_denied (checked BEFORE revealing deletion)
 *  - SourceOpenRequest on Memory-owned bytes → verbatim slice by selector (text.codepoint / text.line)
 *  - otherwise route to the SourceProvider registered for the source system:
 *      no provider / operation unsupported → capability_unavailable;  provider offline → source_unavailable
 */
export async function openFromLedger(store, request, execution) {
  const s = store.state;
  const privilege = store.checked(execution, request.scope, 'open');
  const scopeActive = scopeId => { const p = store.policyFor(execution.subjectId, scopeId); return !p || !p.revoked; };
  if ('memory' in request) {
    assertPurpose(execution, request.scope, privilege, request.purpose);
    const ref = request.memory;
    const key = refKey(ref);
    const record = s.records.get(key);
    if (!record) return { status: 'memory_unavailable', memory: ref, reason: 'missing' };
    if (record.subjectId !== execution.subjectId || record.scope.subjectId !== execution.subjectId ||
        !privilege.scopes.has(record.scope.memoryScopeId) || !scopeActive(record.scope.memoryScopeId))
      return { status: 'memory_unavailable', memory: ref, reason: 'access_denied' };
    if (s.deletedIds.has(ref.id) || s.deleted.has(key)) return { status: 'memory_unavailable', memory: ref, reason: 'deleted' };
    if(record.payload?.class===TIERED_CLASS&&!tieredReadable(s,record))return {status:'memory_unavailable',memory:ref,reason:'source_unavailable_or_retired'};
    if(record.payload?.class===CONTROL_CLASS&&['semantic_topic','semantic_identity','semantic_organization'].includes(record.payload.attributes?.kind))return {status:'memory_unavailable',memory:ref,reason:'host_control_only'};
    if(record.payload?.class===SEMANTIC_CLASS&&!semanticReadable(s,record))return {status:'memory_unavailable',memory:ref,reason:'source_unavailable_or_superseded'};
    const body = s.bodies.get(key);
    const full = displayText(record, body);
    const limitations = [];
    if (record.payload?.kind === 'source' && body === undefined)
      limitations.push(s.expiredBodies.has(key) ? 'original_expired_by_retention' : 'inline_body_absent_open_source_instead');
    const { text, cost } = fitText(full, request.maxTokens);
    if (text !== full) limitations.push('truncated_by_maxTokens');
    const fragment = { fragmentId: `open:${ref.id}@${ref.version}`, memoryRef: ref, scopeId: record.scope.memoryScopeId, role: 'answer',
      content: { kind: 'text', text }, representation: body !== undefined && text === full ? 'full' : text !== full ? 'excerpt' : 'summary',
      renderedHash: digest(text), sourceRefs: record.sourceRefs, world: record.world, valid: record.valid, limitations,
      proofBranchRefs: [], estimatedTokens: cost };
    return { status: 'memory', fragment, incomplete: limitations.length > 0 };
  }
  const source = request.source;
  // Only sources admitted into an authorized, active scope of this subject can be opened.
  const bindings = [...s.sources.values()].filter(b => b.source.sourceId === source.sourceId && b.source.sourceVersion === source.sourceVersion &&
    b.subjectId === execution.subjectId && privilege.scopes.has(b.scopeId) && scopeActive(b.scopeId));
  if (!bindings.length) return { status: 'access_denied', source, reason: 'source_not_admitted_in_authorized_scope' };
  const live = bindings.filter(b => !b.deletedBy && !s.deletedIds.has(b.result?.ref?.id));
  if (!live.length) return { status: 'source_unavailable', source, reason: 'deleted_by_owner_barrier' };
  for (const b of live) {
    const ref = b.result?.ref;
    const body = ref ? s.bodies.get(refKey(ref)) : undefined;
    if (body !== undefined && request.operation === 'source.read') {
      if (source.contentHash && source.contentHash !== (b.contentHash ?? b.source.contentHash))
        return { status: 'failed', source, code: 'SOURCE_VERSION_MISMATCH', phase: 'open.source', message: 'requested hash differs from the admitted source' };
      const text = sliceBySelector(body.toString('utf8'), source.selector);
      if (text === undefined) return { status: 'failed', source, code: 'SELECTOR_UNSUPPORTED_OR_OUT_OF_RANGE', phase: 'open.selector',
        message: `selector ${source.selector?.selectorType} not applicable to owned text of ${source.sourceId}@${source.sourceVersion}` };
      const bytes = fitText(text, Math.min(request.maxBytes ?? Infinity, request.maxTokens ?? Infinity)).text;
      return { status: 'ok', parts: [{ kind: 'text', text: bytes, source }], providerId: OWNED_PROVIDER_ID, provenance: [b.source], ...(bytes !== text ? { incomplete: true } : {}) };
    }
    if (ref && s.expiredBodies.has(refKey(ref)) && b.captureMode === 'inline_text')
      return { status: 'source_unavailable', source, reason: 'owned_original_expired_by_retention_policy' };
  }
  const system = live[0].identity?.sourceSystem ?? sourceSystemOf(source.sourceId);
  const provider = store.sourceProviders?.get(system) ?? store.sourceProvider;
  if (!provider) return { status: 'capability_unavailable', requiredOperation: request.operation, source };
  const descriptor = typeof provider.describe === 'function' ? await provider.describe() : undefined;
  if (descriptor && !descriptor.operations.includes(request.operation)) return { status: 'capability_unavailable', requiredOperation: request.operation, source };
  const health = typeof provider.status === 'function' ? await provider.status() : 'online';
  if (health !== 'online') return { status: 'source_unavailable', source, reason: `provider_${health}` };
  return provider.openSource(request, execution);
}
