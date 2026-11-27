import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { deriveEvidence } from '../src/semantics/evidence.mjs';
import { evaluatePremise, renderExpression } from '../src/semantics/expression.mjs';
import { segmentDiscourse, sliceBySelector } from '../src/semantics/discourse.mjs';
import { methodEvidenceView, useState } from '../src/semantics/trial.mjs';
import { tokenize, analyzeQuery, termFrequencies } from '../src/index/tokenizer.mjs';
import { LexicalIndex } from '../src/index/lexical.mjs';
import { workKey, demandGroupKey } from '../src/maintenance/workkey.mjs';
import { WorkQueue } from '../src/maintenance/queue.mjs';

const lit = value => ({ kind: 'literal', value });
const prop = (predicate, args) => ({ kind: 'proposition', predicate, arguments: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, lit(v)])) });
const st = (expression, extra = {}) => ({ world: 'reported', payload: { kind: 'statement', expression, speakerId: 'self', utteranceAct: 'assert', valid: {}, interpretationStatus: 'resolved' }, ...extra });

test('semantic-expression: negation and quotation scope survive text similarity', () => {
  const premise = prop('approve', { agent: 'self', object: 'A' });
  assert.equal(evaluatePremise(premise, st(premise), 'self'), 'supports');
  assert.equal(evaluatePremise(premise, st({ kind: 'operator', op: 'not', children: [premise] }), 'self'), 'contradicts');
  assert.equal(evaluatePremise(premise, st({ kind: 'operator', op: 'quotes', children: [premise] }), 'self'), 'reported_other');
  assert.equal(evaluatePremise(premise, st({ kind: 'operator', op: 'possible', children: [premise] }), 'self'), 'hypothetical');
  assert.equal(evaluatePremise(premise, st(premise, { world: 'simulated' }), 'self'), 'hypothetical');
  assert.equal(evaluatePremise(premise, { ...st(premise), payload: { ...st(premise).payload, speakerId: 'li' } }, 'self'), 'reported_other');
  assert.match(renderExpression({ kind: 'operator', op: 'not', children: [premise] }), /^NOT\[approve/);
});

test('semantic-evidence: AND within branch, OR across branches, single root for same-source summaries', () => {
  const src = id => ({ sourceId: id, sourceVersion: 'v1', mediaType: 't' });
  const recs = { C: { world: 'reported', payload: { kind: 'statement' }, sourceRefs: [] }, A: { world: 'reported', payload: {}, sourceRefs: [src('s1')] },
    B: { world: 'reported', payload: {}, sourceRefs: [] }, S1: { world: 'reported', payload: {}, sourceRefs: [src('s1')] }, S2: { world: 'reported', payload: {}, sourceRefs: [src('s1')] } };
  const rels = [{ ref: { id: 'b1', version: 1 }, predicate: 'supports', status: 'active', roles: { conclusion: { id: 'C', version: 1 }, premises: [{ id: 'A', version: 1 }, { id: 'B', version: 1 }] } },
    { ref: { id: 'b2', version: 1 }, predicate: 'supports', status: 'active', roles: { conclusion: { id: 'C', version: 1 }, premises: [{ id: 'S1', version: 1 }, { id: 'S2', version: 1 }] } }];
  const read = { current: id => recs[id], relationsOf: id => rels.filter(r => JSON.stringify(r.roles).includes(`"${id}"`)) };
  const ev = deriveEvidence(read, { id: 'C', version: 1 });
  assert.equal(ev.branches.find(b => b.branchId === 'b1').satisfied, false); // B has no root → AND fails
  assert.equal(ev.branches.find(b => b.branchId === 'b2').satisfied, true);
  assert.equal(ev.state, 'supported'); assert.equal(ev.independentRootCount, 1);
});

test('semantic-discourse: every unit selector slices back to the verbatim text', () => {
  const text = 'A：你好？\nB：你好。我会准时到。';
  const d = segmentDiscourse({ payload: { kind: 'source', sourceRef: { sourceId: 's', sourceVersion: 'v1', mediaType: 't' } } }, text);
  assert.deepEqual(d.units.map(u => sliceBySelector(text, u.sourceRef.selector)), ['你好？', '你好。', '我会准时到。']);
  assert.deepEqual(d.units.map(u => u.utteranceAct), ['ask', 'assert', 'promise']);
  assert.equal(d.links[0].predicate, 'answers');
  assert.equal(sliceBySelector(text, { selectorType: 'text.codepoint', coordinates: { start: 0, end: 999 } }), undefined);
});

test('semantic-trial: latest revision per basis, decline separate, prepared not adoption', () => {
  const M = { id: 'm', version: 1 }, C = { id: 'c', version: 1 };
  const a = (id, rev, trial, x) => ({ assessmentId: id, revision: rev, trialId: trial, methodRef: M, criterionRef: C, contextSchemaVersion: '1', effectWorld: 'actual', choice: 'adopt', executionConfirmed: true, outcome: 'success', basis: 'user_report', sourceRefs: [], ...x });
  const v = methodEvidenceView(M, [a('1', 1, 't', { outcome: 'failure' }), a('1', 2, 't'), a('2', 1, 'u', { choice: 'decline' })]);
  assert.equal(v.executedTrials, 1); assert.equal(v.outcomeDistribution.success, 1); assert.equal(v.declinedChoices, 1); assert.equal(v.outcomeByBasis.user_report.failure, 0);
  assert.equal(useState(M, [{ kind: 'prepared', fragments: [{ memoryRef: M }] }]).adopted, false);
});

test('index-tokenizer: CJK bigrams strong, function bigrams weak, single char not a match for 红茶', () => {
  assert.ok(tokenize('红茶').strong.has('红茶'));
  assert.ok(!analyzeQuery('怎么').strong.has('怎么'));
  assert.ok(analyzeQuery('CHE 接口').strong.has('che'));
  const { tf } = termFrequencies('喜欢绿茶');
  assert.ok(!tf.has('红茶') && tf.has('茶'));
});

test('index-lexical: partitions isolated, BM25 ordering, persisted generation, corrupt file discarded', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-idx-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const idx = new LexicalIndex(dir, 1);
  const add = (key, pk, text) => { const { tf, length } = termFrequencies(text); idx.addDoc(key, pk, tf, length); };
  add('a', 'P1', '纯文件存储 纯文件存储'); add('b', 'P1', '纯文件 一次'); add('c', 'P2', '纯文件存储 纯文件存储 纯文件存储');
  const hits = idx.search(['P1'], '纯文件存储').hits.map(h => h.refKey);
  assert.deepEqual(hits, ['a', 'b']); // P2 never scored
  idx.watermark = 3; for (const k of idx.partitions.keys()) idx.dirty.add(k);
  await idx.save();
  const loaded = await LexicalIndex.open(dir, { ledgerGeneration: 1 });
  assert.equal(loaded.watermark, 3); assert.equal(loaded.digest(), idx.digest());
  assert.equal((await LexicalIndex.open(dir, { ledgerGeneration: 2 })).watermark, 0); // ledger generation changed → rebuild
  const gen = (await fs.readdir(path.join(dir, 'indexes/lexical'))).find(n => n !== 'CURRENT.json');
  const f = (await fs.readdir(path.join(dir, 'indexes/lexical', gen))).find(n => n.startsWith('p-'));
  await fs.writeFile(path.join(dir, 'indexes/lexical', gen, f), '{}');
  const bad = await LexicalIndex.open(dir, { ledgerGeneration: 1 });
  assert.match(bad.discardedReason, /partition_hash_mismatch/);
});

test('maintenance-workkey/queue: trigger excluded from key; demand coalescing; invalid transitions refused', async t => {
  const w = { subjectId: 's', scopeId: 'm', targetId: 't', operatorId: 'o', operatorVersion: '1', semanticConfigFingerprint: 'f', inputRefs: [{ id: 'b', version: 1 }, { id: 'a', version: 2 }],
    membershipVersions: [{ rangeId: 'r', generation: '3' }], policyVersion: 1, deletionEpoch: 0, triggerReasons: ['x'] };
  assert.equal(workKey(w), workKey({ ...w, triggerReasons: ['other'], inputRefs: [...w.inputRefs].reverse() }));
  assert.notEqual(workKey(w), workKey({ ...w, deletionEpoch: 1 }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-q-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const q = new WorkQueue(dir);
  const g = demandGroupKey('s', 'm', 't', 'o', 'L1');
  await q.upsert({ workKey: 'k1', demandGroupKey: g, work: w, inputCut: {}, readVersions: [] }, 'a');
  await q.upsert({ workKey: 'k2', demandGroupKey: g, work: w, inputCut: {}, readVersions: [] }, 'b');
  const rows = await q.list();
  assert.deepEqual(rows.map(r => r.workKey), ['k2']); assert.deepEqual(rows[0].mergedFrom, ['k1']);
  await assert.rejects(q.transition('k2', 'completed'), /WORK_TRANSITION_INVALID/);
});
