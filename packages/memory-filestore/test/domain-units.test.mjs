import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRelative, findRelativeDay, isValidTimeZone } from '../src/domain/temporal.mjs';
import { assertValid, changeDraft, recallNeed, ingestRequest } from '../src/domain/schema.mjs';
import { revisionKind, knownVersions, visibleVersions } from '../src/domain/revisions.mjs';
import { retentionDecision } from '../src/domain/retention.mjs';
import { newState, applyCommit } from '../src/storage/state.mjs';

test('domain-temporal: source zone, Chinese numerals, DST day length, unknown without zone', () => {
  const sh = resolveRelative('明天', { occurredAt: '2026-11-08T23:30:00+08:00', timeZone: 'Asia/Shanghai' });
  assert.deepEqual([sh.start, sh.end], ['2026-11-08T16:00:00.000Z', '2026-11-09T16:00:00.000Z']);
  assert.equal(findRelativeDay('十二天后见').days, 12);
  assert.equal(findRelativeDay('两天以后').days, 2);
  const dst = resolveRelative('tomorrow', { occurredAt: '2026-03-07T12:00:00-08:00', timeZone: 'America/Los_Angeles' });
  assert.equal(Date.parse(dst.end) - Date.parse(dst.start), 23 * 3600e3);
  assert.equal(resolveRelative('明天', { occurredAt: '2026-11-08T23:30:00+08:00' }).precision, 'unknown');
  assert.equal(isValidTimeZone('Mars/Base'), false);
});

test('domain-schema: validated once at entry, strict top level, precise paths', () => {
  const draft = { draftId: 'd', actorId: 'a', authorityRef: '', expectedVersions: [], sourceEvidence: [], recordChanges: [], relationChanges: [], purpose: 'x' };
  assert.equal(assertValid('ChangeDraft', changeDraft, draft), draft);
  assert.throws(() => assertValid('ChangeDraft', changeDraft, { ...draft, execution: {} }), e => e.code === 'ADMISSION_REJECTED' && /execution: unknown field/.test(e.message));
  assert.throws(() => assertValid('ChangeDraft', changeDraft, { ...draft, recordChanges: [{ ref: { id: 'x', version: -1 } }] }), e => e.details.some(d => d.path.includes('recordChanges[0].ref.version')));
  assert.throws(() => assertValid('RecallNeed', recallNeed, { rawQuestion: 1 }), e => e.code === 'ADMISSION_REJECTED');
  assert.throws(() => assertValid('IngestRequest', ingestRequest, { capture: { mode: 'binary' } }), /capture.mode/);
});

function stateWith(versions) {
  const s = newState();
  versions.forEach((v, i) => applyCommit(s, { sequence: i + 1, committedAt: v.at, records: [{ path: 'r' }], revisions: [{ ref: { id: 'x', version: i + 1 }, kind: v.kind }], objects: [] },
    new Map([['r', Buffer.from(JSON.stringify({ ref: { id: 'x', version: i + 1 }, subjectId: 's', scope: { subjectId: 's', memoryScopeId: 'm' }, valid: v.valid ?? {}, payload: { kind: 'statement' } }))]])));
  return s;
}
test('domain-revisions: correct hides at every validAt, change splits, conflict keeps both', () => {
  assert.equal(revisionKind('correct', {}), 'correct'); assert.equal(revisionKind('amend', {}), 'change'); assert.equal(revisionKind('x', undefined), 'create');
  const c = stateWith([{ at: '2026-01-01T00:00:00Z', kind: 'create' }, { at: '2026-02-01T00:00:00Z', kind: 'correct' }]);
  assert.deepEqual(visibleVersions(c, 'record', 'x', { validAt: '2025-01-01T00:00:00Z' }).map(v => v.ref.version), [2]);
  assert.deepEqual(visibleVersions(c, 'record', 'x', { asKnownAt: '2026-01-15T00:00:00Z' }).map(v => v.ref.version), [1]);
  const ch = stateWith([{ at: '2026-01-01T00:00:00Z', kind: 'create', valid: { start: '2025-01-01T00:00:00Z' } }, { at: '2026-02-01T00:00:00Z', kind: 'change', valid: { start: '2025-06-01T00:00:00Z' } }]);
  assert.deepEqual(visibleVersions(ch, 'record', 'x', { validAt: '2025-03-01T00:00:00Z' }).map(v => v.ref.version), [1]);
  assert.deepEqual(visibleVersions(ch, 'record', 'x', { validAt: '2025-07-01T00:00:00Z' }).map(v => v.ref.version), [2]);
  const cf = stateWith([{ at: '2026-01-01T00:00:00Z', kind: 'create' }, { at: '2026-02-01T00:00:00Z', kind: 'conflict' }]);
  const both = visibleVersions(cf, 'record', 'x', {});
  assert.deepEqual(both.map(v => v.ref.version), [1, 2]); assert.ok(both.every(v => v.conflicted));
  assert.equal(knownVersions(cf, 'record', 'x', {}).length, 2);
});

test('domain-retention: hot window is not deletion; only owned media expire', () => {
  const at = '2026-11-01T00:00:00Z'; const now = Date.parse('2026-11-09T00:00:00Z');
  assert.equal(retentionDecision({ captureMode: 'inline_text', mediaType: 'image/png', receivedAt: at }, now).action, 'expire');
  assert.equal(retentionDecision({ captureMode: 'inline_text', mediaType: 'text/markdown', receivedAt: at }, now).reason, 'text_archive_long_term');
  assert.equal(retentionDecision({ captureMode: 'source_reference_only', mediaType: 'video/mp4', receivedAt: at }, now).action, 'retain');
  assert.equal(retentionDecision({ captureMode: 'inline_text', mediaType: 'audio/x', receivedAt: at, result: { ref: { id: 'h' } } }, now, undefined, new Set(['h'])).reason, 'retention_hold');
});
