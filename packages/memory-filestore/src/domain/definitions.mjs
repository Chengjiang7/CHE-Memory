import { definitionHash, specKey, activationKey } from '../r31-domain.mjs';
import { refKey } from '../storage/ledger.mjs';

/**
 * Built-in R3.1 definitions (A2/T08). Spec snapshots are Memory business dictionary entries;
 * they are frozen as (id, version, contentHash) in the Ledger and drive behaviour:
 *  - PredicateSpec  → role signature validation in apply
 *  - CategorySpec   → required-field checks for referents of that class
 *  - ViewSpec       → headless first-party views (views.mjs), edits compile to ChangeDraft
 *  - ProcessorSpec  → WorkKey operator identity + projection CAS (maintenance)
 */
const seal = spec => ({ ...spec, contentHash: definitionHash(spec) });
const role = (name, cardinality, allowedKinds, endpoint = 'record-ref') => ({ name, cardinality, endpoint, ...(allowedKinds ? { allowedKinds } : {}) });
const predicate = (id, family, roles, extra = {}) => seal({ specKind: 'predicate', id, version: '1', description: extra.description ?? id, requires: [],
  family, roles, temporalSemantics: extra.temporal ?? 'timeless', evidenceSemantics: extra.evidence ?? 'optional',
  symmetry: extra.symmetry ?? 'directed', structuralConstraints: extra.constraints ?? [] });

export const BUILTIN_PREDICATES = [
  predicate('supports', 'epistemic', [role('conclusion', 'one'), role('premises', 'one-or-more'), role('branch', 'zero-or-one', undefined, 'id')],
    { description: 'one AND-branch of evidence: all premises jointly support the conclusion; several supports relations are OR alternatives', evidence: 'required' }),
  predicate('derived_from', 'provenance', [role('derived', 'one'), role('from', 'one-or-more')], { description: 'provenance edge used to fold summaries back to independent root sources' }),
  predicate('contradicts', 'epistemic', [role('claim', 'one'), role('counter', 'one')], { description: 'counter-evidence / unresolved conflict', symmetry: 'symmetric' }),
  predicate('corrects', 'epistemic', [role('corrected', 'one'), role('correction', 'one')], { description: 'explicit correction link (keeps the wrong statement for history)' }),
  predicate('mentions', 'association', [role('from', 'one', undefined, 'either'), role('to', 'one', undefined, 'either')], { description: 'loose mention link (legacy-compatible role names)' }),
  predicate('knows', 'association', [role('a', 'one', ['referent']), role('b', 'one', ['referent']), role('since', 'zero-or-one', ['process'])],
    { description: 'two people know each other', symmetry: 'symmetric', temporal: 'interval' }),
  predicate('participated_in', 'process', [role('participant', 'one-or-more', ['referent']), role('event', 'one', ['process'])], { description: 'participation in a shared event/experience', temporal: 'event' }),
  predicate('about', 'association', [role('subject', 'one'), role('topic', 'one')], { description: 'record is about a topic/referent' }),
  predicate('decided', 'procedural', [role('decision', 'one', ['statement']), role('project', 'zero-or-one', ['referent']), role('source', 'zero-or-more', ['source'])],
    { description: 'an adopted decision (vs. an open option/guess)', evidence: 'required' }),
  predicate('has_preference', 'association', [role('holder', 'one', ['referent']), role('preference', 'one', ['statement'])], { description: 'person holds a preference statement', temporal: 'interval' }),
];

export const BUILTIN_CATEGORIES = [
  seal({ specKind: 'category', id: 'person', version: '1', description: 'a person (referent.class=person)', requires: [], baseKinds: ['referent'],
    fields: { relationship: { valueSchema: { type: 'string' }, ownerPath: 'referent.attributes', required: false } }, broaderCategories: [], defaultViewRefs: [], policyRefs: [] }),
  seal({ specKind: 'category', id: 'project', version: '1', description: 'a project (referent.class=project)', requires: [], baseKinds: ['referent'],
    fields: { status: { valueSchema: { type: 'string' }, ownerPath: 'referent.attributes', required: false } }, broaderCategories: [], defaultViewRefs: [], policyRefs: [] }),
];

const view = (id, description, selector, layout, fields, editMap) => seal({ specKind: 'view', id, version: '1', description, requires: [],
  selector, layout, fields, editMap, aiExposure: 'authorized-context' });
const f = (name, sourcePath, editable = false) => ({ name, readable: true, editable, sourcePath });
const REF_FIELDS = [f('displayName', 'payload.displayNames[0]'), f('class', 'payload.class'), f('attributes', 'payload.attributes', true), f('world', 'world')];
/** The eight first-party views (V0.1 R3): 7 base tables + relationship archive. Headless only this round. */
export const BUILTIN_VIEWS = [
  view('people', '人物', { payloadKind: ['referent'], class: ['person'] }, 'table', REF_FIELDS, { attributes: 'referent.attributes' }),
  view('vehicles', '车辆', { payloadKind: ['referent'], class: ['vehicle', 'car'] }, 'table', REF_FIELDS, { attributes: 'referent.attributes' }),
  view('homes', '住所', { payloadKind: ['referent'], class: ['home', 'residence', 'place'] }, 'table', REF_FIELDS, { attributes: 'referent.attributes' }),
  view('projects', '项目', { payloadKind: ['referent'], class: ['project'] }, 'table', REF_FIELDS, { attributes: 'referent.attributes' }),
  view('events', '事件', { payloadKind: ['process'], processClass: ['event', 'experience', 'scene', 'activity', 'thread', 'task-history'] }, 'timeline',
    [f('label', 'payload.label', true), f('processClass', 'payload.processClass'), f('valid', 'valid'), f('world', 'world')], { label: 'process.label' }),
  view('opinions', '观点/偏好', { payloadKind: ['statement'], modality: ['opinion', 'preference', 'interaction-preference'] }, 'table',
    [f('expression', 'payload.expression', true), f('speakerId', 'payload.speakerId'), f('modality', 'payload.modality'), f('valid', 'payload.valid', true), f('world', 'world')],
    { expression: 'statement.expression', valid: 'statement.valid' }),
  view('knowledge', '知识', { payloadKind: ['statement', 'method'], excludeModality: ['opinion', 'preference', 'interaction-preference'] }, 'table',
    [f('expression', 'payload.expression', true), f('label', 'payload.label'), f('steps', 'payload.steps', true), f('valid', 'payload.valid', true), f('world', 'world')],
    { expression: 'statement.expression', valid: 'statement.valid', steps: 'method.steps' }),
  view('relationships', '关系档案', { relationFamily: ['association', 'identity', 'process'] }, 'graph',
    [f('predicate', 'predicate'), f('roles', 'roles', true), f('status', 'status'), f('valid', 'valid', true)], { roles: 'relation.roles', valid: 'relation.valid' }),
];

export const BUILTIN_PROCESSORS = [
  seal({ specKind: 'processor', id: 'che.l1.deterministic', version: '1', description: 'offline L1: discourse units, temporal mentions, entity mentions, keywords',
    requires: [], accepts: ['source', 'referent', 'statement', 'process', 'method'], implementation: 'builtin', bindingAlias: 'local',
    inputSchemaRef: 'che.memory.l1-input/v1', outputSchemaRef: 'che.memory.l1-digest/v1', dependencyRule: 'version-and-membership',
    budgetDefaults: { maxConcurrent: 1, maxItems: 200, maxModelCalls: 0, maxInputTokens: 200000, maxOutputTokens: 0, deadlineMs: 30000 } }),
];

export const builtinDefinitions = () => [...BUILTIN_PREDICATES, ...BUILTIN_CATEGORIES, ...BUILTIN_VIEWS, ...BUILTIN_PROCESSORS];
export const specRefOf = spec => ({ id: spec.id, version: spec.version, contentHash: spec.contentHash });

/** Active definition of a kind for (subject, scope, id), or undefined. */
export function activeDefinition(state, subjectId, scopeId, id) {
  const a = state.activations.get(activationKey(subjectId, scopeId, id));
  return a?.enabled ? state.definitions.get(specKey(a.definitionRef))?.definition : undefined;
}

/** Required-field violations of an activated CategorySpec whose id equals the referent class. */
export function categoryViolations(record, state, subjectId) {
  if (record.payload?.kind !== 'referent') return [];
  const spec = activeDefinition(state, subjectId, record.scope.memoryScopeId, record.payload.class);
  if (spec?.specKind !== 'category') return [];
  const out = [];
  if (!spec.baseKinds.includes('referent')) out.push(`category ${spec.id} does not apply to referent`);
  for (const [name, field] of Object.entries(spec.fields))
    if (field.required && field.ownerPath === 'referent.attributes' && !(name in (record.payload.attributes ?? {})))
      out.push(`category ${spec.id}@${spec.version} requires attributes.${name}`);
  return out;
}

/**
 * Strict-mode migration path (T08): synthesize versioned PredicateSpecs for predicates that exist in
 * the Ledger without an activated definition, using the role names actually observed. Endpoints are
 * 'either' and cardinality 'zero-or-more' so historical relations remain valid under the new spec.
 */
export function legacyPredicateSpecs(state, subjectId, scopeId) {
  const byPredicate = new Map();
  for (const rel of state.relations.values()) {
    if (rel.scope?.subjectId !== subjectId || rel.scope?.memoryScopeId !== scopeId) continue;
    if (activeDefinition(state, subjectId, scopeId, rel.predicate)) continue;
    const entry = byPredicate.get(rel.predicate) ?? { families: new Map(), roles: new Set(), refs: [] };
    entry.families.set(rel.family, (entry.families.get(rel.family) ?? 0) + 1);
    for (const name of Object.keys(rel.roles ?? {})) entry.roles.add(name);
    entry.refs.push(refKey(rel.ref));
    byPredicate.set(rel.predicate, entry);
  }
  return [...byPredicate].map(([id, e]) => {
    const family = [...e.families].sort((a, b) => b[1] - a[1])[0][0];
    return { spec: seal({ specKind: 'predicate', id, version: 'legacy-1', description: `migrated legacy predicate ${id} (${e.refs.length} relations)`, requires: [],
      family, roles: [...e.roles].sort().map(name => ({ name, cardinality: 'zero-or-more', endpoint: 'either' })),
      temporalSemantics: 'timeless', evidenceSemantics: 'optional', symmetry: 'directed', structuralConstraints: ['migrated-from-legacy'] }),
    mixedFamilies: e.families.size > 1, relationCount: e.refs.length };
  });
}
