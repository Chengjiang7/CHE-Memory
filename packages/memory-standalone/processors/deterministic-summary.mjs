import { definitionHash } from '../../memory-filestore/src/r31-domain.mjs';

/**
 * Example explicit L2 Processor (deterministic, offline): builds a ConsolidatedMemoryProjection that only
 * re-states committed labels/names/expressions and cites every input. It is the "test Processor" used to
 * prove the L2 acceptance path; it is NOT a language model and invents no text.
 */
const spec = { specKind: 'processor', id: 'che.l2.deterministic-summary', version: '1', description: 'deterministic L2 consolidation (labels + names + statements, cited)',
  requires: [], accepts: ['referent', 'statement', 'process', 'method', 'source'], implementation: 'local-module', bindingAlias: 'local',
  inputSchemaRef: 'che.memory.l2-input/v1', outputSchemaRef: 'che.memory.consolidated-projection/v1', dependencyRule: 'version-and-membership',
  budgetDefaults: { maxConcurrent: 1, maxItems: 500, maxModelCalls: 0, maxInputTokens: 500000, maxOutputTokens: 0, deadlineMs: 60000 } };
spec.contentHash = definitionHash(spec);

const lit = e => (!e ? '' : e.kind === 'literal' ? String(e.value) : e.kind === 'proposition' ? `${e.predicate}(${Object.values(e.arguments ?? {}).flat().map(lit).join(',')})`
  : e.kind === 'operator' ? `${e.op}[${(e.children ?? []).map(lit).join(' ')}]` : e.kind === 'ref' ? `@${e.referent.id}` : '');

export default {
  spec,
  async run({ plan, snapshot }) {
    const lines = []; const supportingRefs = []; const counterEvidenceRefs = []; const sourceRefs = [];
    for (const ref of plan.work.inputRefs) {
      const r = snapshot.record(ref);
      if (!r) continue;
      if (r.predicate) { if (r.predicate === 'contradicts') counterEvidenceRefs.push(ref); continue; }
      const p = r.payload ?? {};
      const text = p.kind === 'referent' ? `${(p.displayNames ?? []).join('/')} [${p.class}]` : p.kind === 'statement' ? `${p.speakerId}: ${lit(p.expression)}`
        : p.kind === 'process' ? p.label : p.kind === 'method' ? p.label : p.kind === 'source' ? `source ${p.sourceKey}` : '';
      if (text) { lines.push(`- ${text} (${ref.id}@${ref.version}, world=${r.world})`); supportingRefs.push(ref); }
      sourceRefs.push(...(r.sourceRefs ?? []));
    }
    return {
      projections: [{ projectionId: `l2:${plan.work.subjectId}:${plan.work.scopeId}:${plan.inputCut.throughSequence}:${plan.workKey.slice(0, 12)}`,
        projectionKind: 'consolidated', level: 'L2', subjectId: plan.work.subjectId, scopeId: plan.work.scopeId, topicRefs: supportingRefs,
        summaryText: lines.join('\n'), supportingRefs, counterEvidenceRefs, sourceRefs, coverageProjectionIds: [], basedOnCommit: plan.inputCut.throughSequence,
        generatorVersion: `${spec.id}@${spec.version}`, generatedAt: new Date().toISOString(), valid: {}, state: 'fresh', outstandingChanges: [], derivedFrom: supportingRefs }],
      definitionRefs: [{ id: spec.id, version: spec.version, contentHash: spec.contentHash }],
      algorithmFingerprint: `${spec.id}@${spec.version}:${spec.contentHash}`,
    };
  },
};
