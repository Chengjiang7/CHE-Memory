import { refKey } from '../storage/ledger.mjs';
import { segmentDiscourse } from '../semantics/discourse.mjs';
import { termFrequencies, analyzeQuery } from '../index/tokenizer.mjs';
import { BUILTIN_PROCESSORS, specRefOf } from '../domain/definitions.mjs';

/**
 * Built-in deterministic L1 processor (A6 / T06): no model, no network. Runs OUTSIDE the Owner
 * transaction on an immutable snapshot of the planned cut and returns Projection candidates only.
 * Proposed relations stay `candidate` proposals inside the projection — adoption is a separate,
 * authorized Owner.apply (Mind / user), never automatic.
 */
export const L1_SPEC = BUILTIN_PROCESSORS[0];

export const l1Deterministic = {
  spec: L1_SPEC,
  level: 'L1',
  async run({ plan, snapshot }) {
    const units = [], links = [], temporalMentions = [], mentions = [], proposals = [];
    const keywordTf = new Map();
    const referents = plan.inputCut.contextReadRefs.concat(plan.work.inputRefs).map(ref => snapshot.record(ref)).filter(r => r?.payload?.kind === 'referent');
    const sourceRefs = [];
    for (const ref of plan.work.inputRefs) {
      const record = snapshot.record(ref);
      if (!record || record.payload?.kind !== 'source') continue;
      const body = snapshot.body(ref);
      if (body === undefined) continue;
      const text = body.toString('utf8');
      sourceRefs.push(record.payload.sourceRef);
      const d = segmentDiscourse(record, text, snapshot.binding(ref) ?? {});
      units.push(...d.units); links.push(...d.links); temporalMentions.push(...d.temporalMentions.map(t => ({ ...t, recordRef: ref })));
      for (const r of referents) {
        const hit = [...(r.payload.displayNames ?? [])].find(n => n.length >= 2 && text.includes(n));
        if (!hit) continue;
        mentions.push({ sourceRecord: ref, referent: r.ref, surface: hit });
        proposals.push({ kind: 'relation-candidate', predicate: 'mentions', family: 'association', roles: { from: ref, to: r.ref }, status: 'candidate',
          reason: `display name "${hit}" occurs in source text`, requiresApply: true });
      }
      const { tf } = termFrequencies(text);
      const strong = analyzeQuery(text).strong;
      for (const [t, n] of tf) if (strong.has(t) && t.length >= 2) keywordTf.set(t, (keywordTf.get(t) ?? 0) + n);
    }
    const keywords = [...keywordTf].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 12).map(([term, count]) => ({ term, count }));
    const projection = {
      projectionId: `l1:${plan.work.subjectId}:${plan.work.scopeId}:${plan.inputCut.throughSequence}:${plan.workKey.slice(0, 12)}`,
      projectionKind: 'l1-digest', level: 'L1', subjectId: plan.work.subjectId, scopeId: plan.work.scopeId,
      derivedFrom: plan.work.inputRefs, sourceRefs, generatedAtCommit: plan.inputCut.throughSequence,
      sourceThroughSequence: plan.inputCut.throughSequence,
      sourceInputCut: plan.inputCut,
      processorVersion: `${L1_SPEC.id}@${L1_SPEC.version}`, processingState: 'fresh',
      payload: {
        units, links, temporalMentions, mentions, keywords, proposals,
        unresolved: units.length ? [] : ['no_owned_text_in_cut'],
        sourceThroughSequence: plan.inputCut.throughSequence,
        sourceInputCut: plan.inputCut,
      },
    };
    return { projections: [projection], definitionRefs: [specRefOf(L1_SPEC)], algorithmFingerprint: `${L1_SPEC.id}@${L1_SPEC.version}:${L1_SPEC.contentHash}` };
  },
};

/** Snapshot of an authorized, exact plan cut. The processor cannot access other inputs. */
export function snapshotFor(store, plan) {
  const state = store.state;
  const inputs = new Map();
  const bindings = new Map();
  for (const binding of state.sources.values())
    if (binding.subjectId === plan.work.subjectId && binding.scopeId === plan.work.scopeId)
      bindings.set(refKey(binding.result.ref), binding);
  for (const ref of plan.readVersions) {
    const key = refKey(ref);
    inputs.set(key, { record: structuredClone(state.records.get(key) ?? state.relations.get(key)),
      body: state.bodies.get(key), binding: structuredClone(bindings.get(key)) });
  }
  const extraReads = new Map();
  const accessible = [...bindings.values()].filter(b=>!b.deletedBy&&!state.deletedIds.has(b.result.ref.id)&&b.recordedCommit<=plan.inputCut.throughSequence&&state.bodies.has(refKey(b.result.ref))&&state.recordVersions.get(b.result.ref.id)?.at(-1)===b.result.ref.version);
  return Object.freeze({
    searchHistory(query, limit=6) {
      const terms=[...termFrequencies(String(query)).tf.keys()];
      if(!terms.length)return [];
      const scored=accessible.map(b=>{const ref=b.result.ref,body=state.bodies.get(refKey(ref));if(!body)return null;
        const text=body.toString('utf8'),tf=termFrequencies(text).tf;return {b,ref,text,score:terms.filter(t=>tf.has(t)).length};}).filter(x=>x?.score>0).sort((a,b)=>b.score-a.score).slice(0,Math.min(8,Math.max(1,limit)));
      return scored.map(({b,ref,text})=>{extraReads.set(refKey(ref),ref);return {recordRef:ref,sourceRef:structuredClone(b.source),speaker:b.identity?.speakerId??'unknown',time:b.occurredAt,text:text.slice(0,2400)};});
    },
    openHistory(source){
      const b=accessible.find(b=>b.source.sourceId===source?.sourceId&&b.source.sourceVersion===source?.sourceVersion);
      if(!b)return undefined;
      const ref=b.result.ref,body=state.bodies.get(refKey(ref));if(!body)return undefined;
      extraReads.set(refKey(ref),ref);return {recordRef:ref,sourceRef:structuredClone(b.source),speaker:b.identity?.speakerId??'unknown',time:b.occurredAt,text:body.toString('utf8').slice(0,2400),truncated:body.toString('utf8').length>2400};
    },
    trackSource(source){
      const b=accessible.find(b=>b.source.sourceId===source.sourceId&&b.source.sourceVersion===source.sourceVersion);
      if(b)extraReads.set(refKey(b.result.ref),b.result.ref);
      return Boolean(b);
    },
    additionalReadVersions:()=>[...extraReads.values()],
    record: ref => inputs.get(refKey(ref))?.record,
    body: ref => {
      const bytes = inputs.get(refKey(ref))?.body;
      return bytes && Buffer.from(bytes);
    },
    binding: ref => inputs.get(refKey(ref))?.binding,
  });
}
