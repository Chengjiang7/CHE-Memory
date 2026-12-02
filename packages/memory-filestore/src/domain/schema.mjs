import { issue } from '../storage/fsio.mjs';

/**
 * One-time structural validation of R2.5.2 DTOs at the MemoryPort / admin entry (A2).
 * Field-for-field port of r3_1/recovered-original/src/validators.ts (Zod 4) without a runtime
 * dependency. Top-level DTOs are strict: unknown keys (e.g. a smuggled "execution" or
 * "authorizedScope") are rejected instead of silently trusted. Internal code relies on these shapes.
 */
const fail = (errs, path, message) => { errs.push({ path, message }); return false; };
const str = (min = 0) => (v, p, e) => (typeof v === 'string' && v.length >= min) || fail(e, p, `expected string${min ? ` (min ${min})` : ''}`);
const num = (v, p, e) => (typeof v === 'number' && Number.isFinite(v)) || fail(e, p, 'expected number');
const nonneg = (v, p, e) => (typeof v === 'number' && Number.isFinite(v) && v >= 0) || fail(e, p, 'expected non-negative number');
const int = (min = -Infinity) => (v, p, e) => (Number.isInteger(v) && v >= min) || fail(e, p, `expected integer >= ${min}`);
const bool = (v, p, e) => typeof v === 'boolean' || fail(e, p, 'expected boolean');
const lit = x => (v, p, e) => v === x || fail(e, p, `expected ${JSON.stringify(x)}`);
const oneOf = list => (v, p, e) => list.includes(v) || fail(e, p, `expected one of ${list.join('|')}`);
const any = () => true;
const opt = check => (v, p, e) => v === undefined || check(v, p, e);
const arr = check => (v, p, e) => {
  if (!Array.isArray(v)) return fail(e, p, 'expected array');
  let ok = true; v.forEach((x, i) => { ok = check(x, `${p}[${i}]`, e) && ok; }); return ok;
};
const rec = check => (v, p, e) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(e, p, 'expected object');
  let ok = true; for (const [k, x] of Object.entries(v)) ok = check(x, `${p}.${k}`, e) && ok; return ok;
};
const obj = (shape, { strict = false } = {}) => (v, p, e) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(e, p, 'expected object');
  let ok = true;
  for (const [k, check] of Object.entries(shape)) ok = check(v[k], `${p}.${k}`, e) && ok;
  if (strict) for (const k of Object.keys(v)) if (!(k in shape)) ok = fail(e, `${p}.${k}`, 'unknown field (not part of the R2.5.2 DTO)') && ok;
  return ok;
};
const union = (checks, label) => (v, p, e) => {
  for (const check of checks) { const probe = []; if (check(v, p, probe)) return true; }
  return fail(e, p, `does not match any ${label} variant`);
};
const byKey = (key, map, label) => (v, p, e) => {
  if (!v || typeof v !== 'object') return fail(e, p, 'expected object');
  const check = map[v[key]];
  return check ? check(v, p, e) : fail(e, `${p}.${key}`, `unknown ${label} ${JSON.stringify(v[key])}`);
};

export const ref = obj({ id: str(1), version: int(0) });
const timeRange = obj({ start: opt(str()), end: opt(str()) });
export const scope = obj({
  subjectId: str(1), readGrantIds: arr(str()), computeDestinations: arr(str()), publishAudiences: arr(str()),
  policyVersion: int(0), memoryUsePolicy: opt(oneOf(['enabled', 'read_only', 'no_memory'])), memoryScopeId: str(1),
});
const selector = obj({ selectorType: str(1), selectorSchema: str(1), selectorVersion: str(1), coordinates: rec(any) });
export const sourceRef = obj({ sourceId: str(1), sourceVersion: str(1), contentHash: opt(str()), mediaType: str(1), selector: opt(selector) });
const WORLDS = ['actual', 'reported', 'hypothetical', 'simulated', 'internal'];
const world = oneOf(WORLDS);
const act = oneOf(['assert', 'report', 'ask', 'request', 'promise', 'hypothesize', 'correct']);
export const expression = (v, p, e) => byKey('kind', {
  ref: obj({ kind: lit('ref'), referent: ref }),
  literal: obj({ kind: lit('literal'), value: (x, q, z) => ['string', 'number', 'boolean'].includes(typeof x) || fail(z, q, 'expected literal') }),
  proposition: obj({ kind: lit('proposition'), predicate: str(1), arguments: rec(union([expression, arr(expression)], 'expression')) }),
  operator: obj({ kind: lit('operator'), op: oneOf(['not', 'and', 'or', 'if', 'quotes', 'possible', 'required']), children: arr(expression) }),
}, 'expression kind')(v, p, e);
const trialBinding = obj({ trialId: str(1), criterionRef: ref, contextSchemaVersion: str(), effectWorld: world, variantRef: opt(ref), executionRefs: arr(str()) });
const processPayload = (v, p, e) => v?.processClass === 'method-use'
  ? obj({ kind: lit('process'), processClass: lit('method-use'), methodRef: ref, choice: oneOf(['adopt', 'adapt', 'decline']), label: str(),
    situation: opt(str()), adjustment: opt(str()), externalTaskRef: opt(str()), trial: opt(trialBinding) })(v, p, e)
  : obj({ kind: lit('process'), processClass: oneOf(['thread', 'scene', 'event', 'experience', 'activity', 'task-history']),
    externalTaskRef: opt(str()), label: str() })(v, p, e);
export const payload = byKey('kind', {
  source: obj({ kind: lit('source'), sourceRef, sourceSystem: str(), sourceKey: str(), speakerId: opt(str()), addresseeIds: opt(arr(str())) }),
  referent: obj({ kind: lit('referent'), class: str(), stableEntityId: str(), displayNames: arr(str()), attributes: rec(any) }),
  statement: obj({ kind: lit('statement'), expression, utteranceAct: act, speakerId: str(), reportedHolderId: opt(str()), modality: opt(str()),
    valid: timeRange, interpretationStatus: oneOf(['proposed', 'resolved', 'disputed']) }),
  process: processPayload,
  method: obj({ kind: lit('method'), label: str(), prerequisites: arr(str()), steps: arr(str()), evidenceRefs: arr(ref) }),
}, 'payload kind');
export const memoryRecord = obj({ ref, subjectId: str(), world, scope, sourceRefs: arr(sourceRef), payload, valid: timeRange, commitSequence: int(0) });
export const memoryRelation = obj({
  ref, predicate: str(1), family: oneOf(['identity', 'provenance', 'process', 'epistemic', 'association', 'procedural']),
  roles: rec(union([ref, arr(ref), str()], 'role value')), evidenceRefs: arr(sourceRef), scope, valid: timeRange,
  status: oneOf(['candidate', 'active', 'disputed', 'superseded']),
});
export const changeDraft = obj({
  draftId: str(1), actorId: str(1), authorityRef: str(), expectedVersions: arr(ref), sourceEvidence: arr(sourceRef),
  recordChanges: arr(memoryRecord), relationChanges: arr(memoryRelation), purpose: str(),
}, { strict: true });
const sourceAvailability = obj({
  sourceSystem: str(), sourceNamespaceId: str(), sourcePartitionId: str(), queryRange: opt(timeRange),
  retention: obj({ mode: oneOf(['provider_managed', 'fixed_until', 'unknown']), until: opt(str()) }),
  supportsHistoricalVersions: bool, supportsClosedEnumeration: bool,
  availability: oneOf(['online', 'offline', 'partial', 'expired', 'unknown']), assessedAt: str(), proofRef: opt(str()),
});
export const ingestRequest = obj({
  capture: byKey('mode', {
    inline_text: obj({ mode: lit('inline_text'), text: str(), contentHash: str() }),
    durable_artifact: obj({ mode: lit('durable_artifact'), artifact: obj({ provider: obj({ instanceId: str(), portId: str() }), key: str(), lifetime: lit('persistent') }),
      contentHash: str(), durabilityEvidenceRef: str() }),
    source_reference_only: obj({ mode: lit('source_reference_only'), availability: sourceAvailability }),
  }, 'capture.mode'),
  source: sourceRef, subjectId: str(), scope, sourceSystem: str(), sourceKey: str(),
  intent: opt(oneOf(['policy', 'explicit-save', 'promote'])),
}, { strict: true });
const sourceCut = obj({ sourceSystem: str(), partitionId: str(), epoch: str(), cutToken: str(), manifestDigest: str(), scopeDigest: str(),
  attestationRef: str(), revisionPolicy: oneOf(['sealed-versions', 'changes-through-cut']) });
export const recallNeed = obj({
  rawQuestion: str(), answerSlots: arr(str()), hardConstraints: arr(str()), softClues: arr(str()), claimedPremises: arr(expression),
  intent: oneOf(['exact', 'relational', 'experience', 'method', 'mixed']), scope, validAt: opt(str()), asKnownAt: opt(str()),
  budget: obj({ maxTokens: nonneg, maxCandidates: int(0), graphVisits: int(0), deadlineMs: nonneg }),
  completeness: opt(oneOf(['best_effort', 'exhaustive_if_possible'])), allowEscalation: opt(bool), additionalScopeIds: opt(arr(str())),
  scopeSelection: opt(byKey('mode', {
    primary_plus_additional: obj({ mode: lit('primary_plus_additional') }),
    only_selected: obj({ mode: lit('only_selected'), scopeIds: arr(str()) }),
  }, 'scopeSelection.mode')),
  target: opt(byKey('universe', {
    ledger_snapshot: obj({ universe: lit('ledger_snapshot'), catalogCommit: opt(int(0)) }),
    source_snapshot: obj({ universe: lit('source_snapshot'), cuts: arr(sourceCut) }),
  }, 'target.universe')),
}, { strict: true });
export const openRequest = (v, p, e) => (v && typeof v === 'object' && 'memory' in v)
  ? obj({ requestId: str(), memory: ref, scope, purpose: obj({ kind: oneOf(['read', 'compute', 'publish']), destinationId: str() }), maxTokens: num }, { strict: true })(v, p, e)
  : obj({ requestId: str(), source: sourceRef, operation: oneOf(['source.read', 'source.structure', 'source.render']), scope,
    computeDestination: opt(str()), publishAudience: opt(str()), maxBytes: opt(num), maxTokens: opt(num) }, { strict: true })(v, p, e);

const specRefShape = obj({ id: str(), version: str(), contentHash: str() });
const definitionBase = { id: str(1), version: str(1), contentHash: str(1), description: str(), requires: arr(specRefShape) };
const OWNER_PATHS = ['referent.attributes', 'statement.expression', 'statement.valid', 'process.label', 'method.steps', 'relation.roles', 'relation.valid'];
export const definition = byKey('specKind', {
  category: obj({ ...definitionBase, specKind: lit('category'), baseKinds: arr(oneOf(['source', 'referent', 'statement', 'process', 'method'])),
    fields: rec(obj({ valueSchema: any, ownerPath: oneOf(OWNER_PATHS), required: bool })), broaderCategories: arr(specRefShape),
    defaultViewRefs: arr(specRefShape), policyRefs: arr(str()) }),
  predicate: obj({ ...definitionBase, specKind: lit('predicate'), family: oneOf(['identity', 'provenance', 'process', 'epistemic', 'association', 'procedural']),
    roles: arr(obj({ name: str(1), cardinality: oneOf(['one', 'one-or-more', 'zero-or-one', 'zero-or-more']), endpoint: oneOf(['record-ref', 'id', 'either']),
      allowedKinds: opt(arr(oneOf(['source', 'referent', 'statement', 'process', 'method']))) })),
    domain: opt(arr(str())), range: opt(arr(str())), temporalSemantics: oneOf(['event', 'interval', 'timeless']),
    evidenceSemantics: oneOf(['required', 'optional', 'derived']), symmetry: oneOf(['directed', 'symmetric']), structuralConstraints: arr(str()) }),
  processor: obj({ ...definitionBase, specKind: lit('processor'), accepts: arr(str()), implementation: opt(str()), bindingAlias: str(),
    inputSchemaRef: str(), outputSchemaRef: str(), dependencyRule: oneOf(['version-and-membership', 'version-only']),
    budgetDefaults: obj({ maxConcurrent: int(0), maxItems: int(0), maxModelCalls: int(0), maxInputTokens: int(0), maxOutputTokens: int(0), deadlineMs: int(0) }) }),
  view: obj({ ...definitionBase, specKind: lit('view'), selector: rec(any), layout: oneOf(['table', 'detail', 'timeline', 'graph']),
    fields: arr(obj({ name: str(), readable: bool, editable: bool, sourcePath: str() })), editMap: rec(oneOf(OWNER_PATHS)),
    aiExposure: oneOf(['none', 'authorized-context', 'authorized-full']), projectionRef: opt(str()) }),
}, 'specKind');
export const managedDelete = obj({
  requestId: str(1), subjectId: str(1), scopeIds: arr(str(1)),
  target: byKey('kind', {
    source: obj({ kind: lit('source'), source: sourceRef }),
    record: obj({ kind: lit('record'), record: ref }),
    scope: obj({ kind: lit('scope'), scopeId: str(1) }),
  }, 'target.kind'),
  mode: oneOf(['source_only', 'semantic_forget', 'original_history']), expectedVersions: arr(ref),
  cleanups: arr(oneOf(['owned_source', 'projection', 'index', 'external_source'])),
}, { strict: true });
const renderedFragment = obj({ memoryRef: ref, scopeId: str(), representation: oneOf(['full', 'excerpt', 'summary']), renderedHash: str(), selector: opt(selector) });
export const memoryUseObservation = byKey('kind', {
  prepared: obj({ observationId: str(1), kind: lit('prepared'), viewRef: str(), fragments: arr(renderedFragment), observedAt: str() }, { strict: true }),
  submitted: obj({ observationId: str(1), kind: lit('submitted'), requestId: str(), providerAttemptId: str(), fragments: arr(renderedFragment),
    providerEvidenceRef: str(), observedAt: str() }, { strict: true }),
  choice_reported: obj({ observationId: str(1), kind: lit('choice_reported'), memoryRef: ref, scopeId: str(), decisionSource: sourceRef,
    choice: oneOf(['consider', 'adopt', 'adapt', 'reject']), taskRef: opt(str()),
    requestLink: opt(obj({ requestId: str(), providerAttemptId: str() })), observedAt: str() }, { strict: true }),
  outcome_observed: obj({ observationId: str(1), kind: lit('outcome_observed'), processRef: ref, outcomeSource: sourceRef, taskRef: opt(str()), observedAt: str() }, { strict: true }),
}, 'observation kind');
export const trialAssessment = obj({
  assessmentId: str(1), revision: int(1), trialId: str(1), methodRef: ref, variantRef: opt(ref), choice: oneOf(['adopt', 'adapt', 'decline']),
  executionConfirmed: bool, criterionRef: ref, contextSchemaVersion: str(), contextClass: opt(str()), effectWorld: world,
  outcome: oneOf(['success', 'failure', 'partial', 'unknown', 'disputed']), basis: oneOf(['receipt', 'user_report', 'model_assessment', 'simulation']),
  sourceRefs: arr(sourceRef),
}, { strict: true });

/** Validate once; throw ADMISSION_REJECTED with a precise path list. */
export function assertValid(name, check, value, phase) {
  const errs = [];
  if (!check(value, name, errs)) {
    const shown = errs.slice(0, 12).map(x => `${x.path}: ${x.message}`).join('; ');
    throw issue('ADMISSION_REJECTED', phase ?? `${name}.schema`, `${name} failed structural validation: ${shown}`, undefined, { details: errs.slice(0, 50) });
  }
  return value;
}
export { WORLDS };
