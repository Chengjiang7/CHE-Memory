import { createHash } from 'node:crypto';
import { issue } from '../storage/fsio.mjs';
import { scopeMemberKey } from '../storage/state.mjs';
import { visibleVersions } from './revisions.mjs';
import { activeDefinition, BUILTIN_VIEWS } from './definitions.mjs';

/**
 * Headless first-party views (A2/A7, T08, FIX-17/P08). A view is a read-only JSON projection over current
 * authorized records/relations; it never owns rows. An edit compiles to a ChangeDraft (expectedVersions =
 * the row version shown) that the caller submits through Owner.apply.
 */
const get = (obj, p) => p.replace(/\[(\d+)\]/g, '.$1').split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);
const asList = v => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

export function viewDefinition(state, subjectId, scopeId, viewId) {
  const active = activeDefinition(state, subjectId, scopeId, viewId);
  if (active?.specKind === 'view') return active;
  return BUILTIN_VIEWS.find(v => v.id === viewId);
}

function matches(selector, record) {
  const p = record.payload ?? {};
  const kinds = asList(selector.payloadKind);
  if (kinds && !kinds.includes(p.kind)) return false;
  if (selector.class && !asList(selector.class).includes(p.class)) return false;
  if (selector.processClass && !asList(selector.processClass).includes(p.processClass)) return false;
  if (selector.modality && !asList(selector.modality).includes(p.modality)) return false;
  if (selector.excludeModality && asList(selector.excludeModality).includes(p.modality)) return false;
  return true;
}

export function queryView(store, viewId, execution, { scopeId = execution.authorizedScope.memoryScopeId } = {}) {
  const privilege = store.checked(execution, execution.authorizedScope, 'view.query');
  if (!privilege.scopes.has(scopeId)) throw issue('SCOPE_MISMATCH', 'view.query', `scope ${scopeId} not granted`);
  const p = store.policyFor(execution.subjectId, scopeId);
  if (p?.revoked) throw issue('SCOPE_MISMATCH', 'view.query', `scope ${scopeId} revoked`);
  const s = store.state;
  const def = viewDefinition(s, execution.subjectId, scopeId, viewId);
  if (!def) throw issue('ADMISSION_REJECTED', 'view.query', `unknown view ${viewId}`);
  const rows = [];
  const row = (value, kind) => ({ ref: value.ref, expectedVersion: value.ref, kind, scopeId,
    fields: Object.fromEntries(def.fields.filter(f => f.readable).map(f => [f.name, get(value, f.sourcePath)])),
    editable: def.fields.filter(f => f.editable).map(f => f.name), sourceRefs: value.sourceRefs ?? value.evidenceRefs ?? [] });
  if (def.selector.relationFamily) {
    for (const [id] of s.relationVersions) for (const v of visibleVersions(s, 'relation', id)) {
      const rel = v.value;
      if (rel.scope?.subjectId === execution.subjectId && rel.scope?.memoryScopeId === scopeId && asList(def.selector.relationFamily).includes(rel.family)) rows.push(row(rel, 'relation'));
    }
  } else {
    for (const id of s.scopeMembers.get(scopeMemberKey(execution.subjectId, scopeId)) ?? []) for (const v of visibleVersions(s, 'record', id))
      if (matches(def.selector, v.value)) rows.push(row(v.value, 'record'));
  }
  rows.sort((a, b) => (a.ref.id < b.ref.id ? -1 : 1));
  return { viewId: def.id, version: def.version, contentHash: def.contentHash, description: def.description, layout: def.layout,
    aiExposure: def.aiExposure, generatedAtCommit: s.sequence, scopeId, derived: true, rows };
}

/** edit: {viewId, ref:{id,version}, field, value, purpose?} → ChangeDraft (not applied here). */
export function compileViewEdit(store, edit, execution) {
  const s = store.state;
  const scopeId = edit.scopeId ?? execution.authorizedScope.memoryScopeId;
  const def = viewDefinition(s, execution.subjectId, scopeId, edit.viewId);
  if (!def) throw issue('ADMISSION_REJECTED', 'view.edit', `unknown view ${edit.viewId}`);
  const field = def.fields.find(f => f.name === edit.field);
  const ownerPath = def.editMap[edit.field];
  if (!field?.editable || !ownerPath) throw issue('ADMISSION_REJECTED', 'view.edit', `field ${edit.field} of view ${def.id} is not editable`);
  const isRelation = ownerPath.startsWith('relation.');
  const versions = (isRelation ? s.relationVersions : s.recordVersions).get(edit.ref.id) ?? [];
  const head = versions[versions.length - 1];
  if (head !== edit.ref.version) throw issue('VERSION_CONFLICT', 'view.edit', `view row ${edit.ref.id}@${edit.ref.version} is stale; head is ${head ?? 0}`, undefined, { ref: edit.ref });
  const current = (isRelation ? s.relations : s.records).get(JSON.stringify([edit.ref.id, head]));
  const next = structuredClone(current);
  delete next.commitSequence; next.commitSequence = 0;
  next.ref = { id: edit.ref.id, version: head + 1 };
  next.scope = { ...current.scope, policyVersion: execution.authorizedScope.memoryScopeId === current.scope.memoryScopeId ? execution.authorizedScope.policyVersion : current.scope.policyVersion,
    readGrantIds: execution.authorizedScope.readGrantIds };
  switch (ownerPath) {
    case 'referent.attributes':
      if (!edit.value || typeof edit.value !== 'object' || Array.isArray(edit.value)) throw issue('ADMISSION_REJECTED', 'view.edit', 'attributes edit needs an object');
      next.payload.attributes = { ...next.payload.attributes, ...edit.value }; break;
    case 'statement.expression': next.payload.expression = typeof edit.value === 'string' ? { kind: 'literal', value: edit.value } : edit.value; break;
    case 'statement.valid': next.payload.valid = edit.value; next.valid = edit.value; break;
    case 'process.label': next.payload.label = String(edit.value); break;
    case 'method.steps': next.payload.steps = asList(edit.value).map(String); break;
    case 'relation.roles': next.roles = edit.value; break;
    case 'relation.valid': next.valid = edit.value; break;
    default: throw issue('ADMISSION_REJECTED', 'view.edit', `unsupported ownerPath ${ownerPath}`);
  }
  const digest = createHash('sha256').update(JSON.stringify([edit.viewId, edit.ref, edit.field, edit.value])).digest('hex').slice(0, 16);
  return { draftId: `view-edit:${def.id}:${edit.ref.id}@${head + 1}:${digest}`, actorId: execution.subjectId, authorityRef: `view:${def.id}@${def.version}`,
    expectedVersions: [edit.ref], sourceEvidence: [], recordChanges: isRelation ? [] : [next], relationChanges: isRelation ? [next] : [], purpose: edit.purpose ?? 'correct' };
}
