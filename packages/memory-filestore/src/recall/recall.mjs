// [V6 ARCH-NOTE] 底层确定性召回、预算和证据候选组合。与 standalone Champion 属不同层次的检索能力；删除或重构前确认显式实验和 Host 的依赖。
import { createHash } from 'node:crypto';
import { refKey } from '../storage/ledger.mjs';
import { policyKey } from '../storage/state.mjs';
import { documentText, displayText } from '../index/doc-text.mjs';
import { SEMANTIC_CLASS, semanticIndexRaw } from '../domain/semantic-record.mjs';
import { termFrequencies, analyzeQuery } from '../index/tokenizer.mjs';
import { deriveEvidence, publicEvidenceState } from '../semantics/evidence.mjs';
import { analyzeExpression, evaluatePremise } from '../semantics/expression.mjs';
import { authorizedScopes, assertPurpose, makeReadView } from './read-view.mjs';
import { codepointSelector } from '../semantics/discourse.mjs';
import { fitText, textCost } from './budget.mjs';
import { graphRetrieve, visibleEndpoints } from './graph-retrieval.mjs';
import { buildReadBasis } from './read-basis.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const RRF_K = 60;
export const HOT_WINDOW_MS = 48 * 3600 * 1000;
const HARD_KEYS = new Set(['kind', 'world', 'class', 'entity', 'speaker', 'predicate', 'source', 'ref', 'processClass', 'modality']);

/** hardConstraints convention (internal, documented in docs/RECALL.md): "key:value[,value]". */
function parseHard(list) {
  const filters = new Map(); const unsupported = [];
  for (const raw of list) {
    const m = String(raw).match(/^\s*([A-Za-z]+)\s*[:=]\s*(.+)$/);
    if (!m || !HARD_KEYS.has(m[1])) { unsupported.push(String(raw)); continue; }
    filters.set(m[1], new Set(m[2].split(',').map(x => x.trim()).filter(Boolean)));
  }
  return { filters, unsupported };
}
function passesHard(record, filters, read) {
  const p = record.payload ?? {};
  for (const [key, values] of filters) {
    const ok = key === 'kind' ? values.has(p.kind) : key === 'world' ? values.has(record.world)
      : key === 'class' ? values.has(p.class) : key === 'entity' ? values.has(p.stableEntityId) || entityLinked(record, values, read)
      : key === 'speaker' ? values.has(p.speakerId) : key === 'source' ? (record.sourceRefs ?? []).some(s => values.has(s.sourceId))
      : key === 'ref' ? values.has(record.ref.id) : key === 'processClass' ? values.has(p.processClass)
      : key === 'modality' ? values.has(p.modality) : key === 'predicate' ? read.relationsOf(record.ref.id).some(r => values.has(r.predicate)) : true;
    if (!ok) return false;
  }
  return true;
}
function entityLinked(record, entityIds, read) {
  for (const rel of read.relationsOf(record.ref.id))
    for (const v of Object.values(rel.roles ?? {}).flatMap(x => Array.isArray(x) ? x : [x]))
      if (v && typeof v === 'object' && entityIds.has(read.current(v.id)?.payload?.stableEntityId)) return true;
  return false;
}
const rrf = lists => {
  const score = new Map();
  for (const list of lists) list.forEach((key, i) => score.set(key, (score.get(key) ?? 0) + 1 / (RRF_K + i + 1)));
  return score;
};
const relDisplay = rel => `${rel.predicate}(${Object.entries(rel.roles ?? {}).map(([k, v]) => `${k}=${(Array.isArray(v) ? v : [v]).map(x => (typeof x === 'object' ? `${x.id}@${x.version}` : x)).join(',')}`).join('; ')}) [${rel.status}]`;

/**
 * R3.1 Recall (A5 / T07). Returns {view (R2.5.2 MemoryView), coverageFive, readBasis, evidence}.
 */
export function evaluateRecall(store, need, execution, { vectors = [], vectorStamps = [], deadline = performance.now() + need.budget.deadlineMs } = {}) {
  let timeLimited = false;
  const within = () => {
    if (performance.now() < deadline) return true;
    timeLimited = true;
    return false;
  };
  const s = store.state;
  const privilege = store.checked(execution, need.scope, 'recall');
  assertPurpose(execution, need.scope, privilege);
  const { checked, denied } = authorizedScopes(store, need, execution, privilege);
  const read = makeReadView(store, execution, checked, { asKnownAt: need.asKnownAt, validAt: need.validAt });
  const { filters, unsupported } = parseHard(need.hardConstraints);
  within();
  const universe = read.universe(within).filter(v => within() && passesHard(v.value, filters, read));
  const byKey = new Map(universe.map(v => [refKey(v.ref), v]));
  const question = need.rawQuestion.trim();
  const qLower = question.toLocaleLowerCase();
  const excerptTerms = [...analyzeQuery(question).strong].sort((a, b) => b.length - a.length);
  const methods = [];
  const index = store.index;
  const partitionKeys = checked.map(scopeId => policyKey(execution.subjectId, scopeId));
  const targetCommit = universe.reduce((m, v) => Math.max(m, v.value.commitSequence ?? 0), 0);
  const indexReady = !!index && index.watermark >= Math.max(targetCommit, 0);
  let indexReplacedByScan = false; let indexPendingRelevant = false;

  // 1) exact-id (decidable)
  const exactIdKeys = universe.filter(v => v.ref.id === question || filters.get('ref')?.has(v.ref.id)).map(v => refKey(v.ref));
  if (exactIdKeys.length || filters.has('ref')) methods.push('exact_id');
  const exact = need.intent === 'exact';
  const structuredOnly = !question && filters.size > 0;
  const rawRag = s.features?.['retrieval.rawRag'] === true && need.intent === 'mixed' && need.hardConstraints.includes('kind:source');
  let lists = []; let decidable = false; let predicateMode;
  if (exact) {
    // 2a) exact-source-text: authoritative full scan of the visible snapshot (decidable)
    const contains = v => {
      if (!within()) return false;
      const body = read.body(v.ref);
      // F1-A5 (I3): a semantic record is scanned by its index text only, never its JSON (rejection examples, coverage).
      const text = body !== undefined ? body.toString('utf8') : v.value.payload?.class === SEMANTIC_CLASS ? documentText(v.value, undefined, { semanticRaw: semanticIndexRaw(s) }) : `${documentText(v.value)} ${JSON.stringify(v.value.payload)}`;
      return v.ref.id.toLocaleLowerCase() === qLower || text.toLocaleLowerCase().includes(qLower);
    };
    lists.push(exactIdKeys, universe.filter(contains).map(v => refKey(v.ref)));
    methods.push('committed_ledger_full_scan');
    decidable = true; predicateMode = exactIdKeys.some(key => byKey.get(key).ref.id === question) ? 'exact-id' : 'exact-source-text';
    indexReplacedByScan = true;
  } else if (structuredOnly) {
    lists.push(universe.map(v => refKey(v.ref)));
    methods.push('structured_owner_scan');
    decidable = true; predicateMode = 'stored-structured'; indexReplacedByScan = true;
  } else if (rawRag) {
    const keys = vectors.filter(key => byKey.has(key)).slice(0, 100);
    lists.push(keys); methods.push('local_embedding_cosine');
    if (!keys.length) { methods.push('raw_rag_no_vector_candidates'); indexPendingRelevant = universe.length > 0; }
  } else {
    // 2b) structured: entity names mentioned in the question/soft clues, then 1-hop relations
    const clueText = [question, ...need.softClues].join(' ').toLocaleLowerCase();
    const entityKeys = universe.filter(v => within() && v.value.payload?.kind === 'referent' &&
      [...(v.value.payload.displayNames ?? []), v.value.payload.stableEntityId].some(n => n && n.length >= 2 && clueText.includes(n.toLocaleLowerCase())))
      .map(v => refKey(v.ref));
    const linked = [];
    // R6: relational requests expand through the single budgeted graph path below.
    // Legacy mixed retrieval may use one-hop hints, but cannot cross an invisible endpoint.
    if(need.intent!=='relational'){
      let hintVisits=0;
      relations: for (const key of entityKeys) for (const rel of read.relationsOf(byKey.get(key).ref.id)) {
        if (!within() || hintVisits++ >= need.budget.graphVisits) break relations;
        const endpoints=visibleEndpoints(rel,byKey);
        if(endpoints.includes(key))linked.push(...endpoints.filter(k=>k!==key));
      }
    }
    if (entityKeys.length) methods.push('structured_entity_index');
    // 2c) lexical BM25 over authorized partitions only
    const lexical = [];
    if (index) {
      const query = [question, ...need.softClues].join(' ');
      const { hits } = index.search(partitionKeys, query, { limit: 500, within, eligible: key => byKey.has(key) });
      for (const h of hits) if (byKey.has(h.refKey)) lexical.push(h);
      methods.push(`bm25:${index.status().tokenizer}`);
      const tail = universe.filter(v => (v.value.commitSequence ?? 0) > index.watermark);
      if (tail.length) {
        if (need.completeness === 'exhaustive_if_possible') {
          for (const pk of partitionKeys) {
            const docs = tail.filter(v => within() && policyKey(v.value.subjectId, v.value.scope.memoryScopeId) === pk)
              .map(v => { const { tf, length } = termFrequencies(documentText(v.value, read.body(v.ref), { semanticRaw: semanticIndexRaw(s) })); return { refKey: refKey(v.ref), tf, len: length }; });
            lexical.push(...index.scoreTail(pk, docs, query));
          }
          lexical.sort((a, b) => b.score - a.score);
          methods.push('authoritative_tail_scan'); indexReplacedByScan = true;
        } else indexPendingRelevant = true;
      }
    } else indexPendingRelevant = universe.length > 0;
    lists.push(exactIdKeys, [...new Set([...entityKeys, ...linked])], lexical.map(h => h.refKey));
    const vectorKeys = vectors.filter(key => byKey.has(key)).slice(0, 100);
    if (vectorKeys.length) { lists.push(vectorKeys); methods.push('local_embedding_cosine'); }
  }
  // 3) claimed premises: decidable structural evaluation over visible statements
  const premiseResults = [];
  if (need.claimedPremises.length) {
    for (const v of universe) {
      if (!within()) break;
      if (v.value.payload?.kind !== 'statement') continue;
      for (const premise of need.claimedPremises) {
        const verdict = evaluatePremise(premise, v.value, execution.subjectId);
        if (verdict !== 'unrelated') premiseResults.push({ key: refKey(v.ref), verdict });
      }
    }
    lists.push(premiseResults.map(r => r.key));
    methods.push('premise_structural_match');
  }
  // R6: bounded graph activation seeded by existing recall channels. Only relational needs,
  // preserving exact/structured/absence semantics and the zero-graph raw-only path.
  const initialFused=rrf(lists);
  const graph=need.intent==='relational'&&!structuredOnly&&need.budget.graphVisits>0
    ?graphRetrieve({seeds:[...initialFused].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(x=>x[0]),byKey,read,maxVisits:need.budget.graphVisits,within})
    :{keys:[],paths:new Map(),visits:0,pruned:false};
  if(graph.keys.length){lists.push(graph.keys);methods.push('weighted_graph_activation_r6');}
  const fused = rrf(lists);
  const now = Date.now();
  const scored = [...fused].map(([key, score]) => {
    const h = read.history(byKey.get(key).ref);
    const hot = !rawRag && h && now - Date.parse(h.recordedAt) <= HOT_WINDOW_MS ? 1e-4 : 0; // recency affects ranking only
    return { key, score: score + hot };
  }).sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1));

  // 4) budget-bounded selection
  const maxCandidates = Math.max(0, need.budget.maxCandidates);
  const premiseVerdict = new Map(premiseResults.map(r => [r.key, r.verdict]));
  const fragments = []; const readVersions = new Map(); const omissions = [];
  let tokens = 0, truncated = false;
  const evidenceByKey = new Map();
  const relationRead = new Map();
  const fragmentOf = (v, role, extraLimitations = []) => {
    const body = read.body(v.ref);
    const text = displayText(v.value, body, { semanticRaw: semanticIndexRaw(s) });
    const key = refKey(v.ref);
    const limitations = [...extraLimitations];
    if (v.value.payload?.kind === 'source' && body === undefined) limitations.push(s.expiredBodies.has(key) ? 'original_expired_by_retention' : 'inline_body_absent');
    if (v.conflicted) limitations.push('conflicting_versions');
    const ev = evidenceByKey.get(key);
    if (ev) limitations.push(...ev.limitations);
    return { fragmentId: key, memoryRef: v.ref, scopeId: v.value.scope.memoryScopeId, role, content: { kind: 'text', text },
      representation: v.value.payload?.kind === 'source' && body !== undefined ? 'full' : 'summary', renderedHash: digest(text),
      sourceRefs: v.value.sourceRefs, world: v.value.world, valid: v.value.valid, limitations,
      proofBranchRefs: ev ? ev.branches.filter(b => b.satisfied).map(b => b.relationRef) : [], estimatedTokens: textCost(text) };
  };
  const push = fragment => {
    if (!within()) return false;
    const remaining = Math.floor(need.budget.maxTokens - tokens);
    if (remaining <= 0 || fragment.estimatedTokens > remaining) {
      if (!truncated) omissions.push({ reason: 'budget' });
      truncated = true;
      if (remaining <= 0) return false;
      const original = fragment.content.text;
      const normalized = original.toLocaleLowerCase();
      const hit = [qLower, ...excerptTerms].filter(Boolean).map(term => normalized.indexOf(term)).find(index => index >= 0) ?? -1;
      let start = hit > 0 && fragment.representation === 'full' ? Math.max(0, hit - Math.floor(remaining / 4)) : 0;
      if (start > 0 && /[\uDC00-\uDFFF]/u.test(original[start])) start--;
      const excerpt = fitText(original, remaining, start);
      if (!excerpt.text) return false;
      const sourceRefs = fragment.representation === 'full'
        ? fragment.sourceRefs.map(source => {
          const offset = Array.from(original.slice(0, start)).length;
          return { ...source, selector: codepointSelector(offset, offset + Array.from(excerpt.text).length) };
        })
        : fragment.sourceRefs;
      fragment = { ...fragment, sourceRefs, representation: 'excerpt', content: { kind: 'text', text: excerpt.text },
        renderedHash: digest(excerpt.text), estimatedTokens: excerpt.cost, limitations: [...fragment.limitations, 'truncated_by_maxTokens'] };
    }
    fragments.push(fragment);
    tokens += fragment.estimatedTokens;
    readVersions.set(fragment.fragmentId, fragment.memoryRef);
    return true;
  };
  const answers = [];
  for (const { key } of scored) {
    if (!within()) break;
    if (answers.length >= maxCandidates) { truncated = true; break; }
    const v = byKey.get(key);
    const ev = deriveEvidence(read, v.ref, { maxVisits: Math.max(8, need.budget.graphVisits * 4), within });
    evidenceByKey.set(key, ev);
    const verdict = premiseVerdict.get(key);
    const eventLike = v.value.payload?.kind === 'process' && ['event', 'experience', 'scene'].includes(v.value.payload.processClass);
    const role = verdict === 'contradicts' ? 'counterevidence' : verdict === 'reported_other' || verdict === 'hypothetical' ? 'context'
      : need.intent === 'relational' && eventLike ? 'timeline' : 'answer';
    const extra = verdict === 'reported_other' ? ['reported_by_other_holder_not_subject_assertion'] : verdict === 'hypothetical' ? ['non_actual_modality_or_world'] : [];
    if(graph.paths.has(key))extra.push('graph_related_candidate_not_proof');
    if (!push(fragmentOf(v, role, extra))) break;
    answers.push(v);
  }
  if (scored.length > answers.length && answers.length >= maxCandidates) truncated = true;

  // 5) bounded graph / evidence closure
  let visits = graph.visits, pruned = graph.pruned;
  const seen = new Set(fragments.map(f => f.fragmentId));
  const conflicts = new Map();
  // Deliver traversed relation paths as ordinary, separately budgeted context fragments.
  // They do not become proofBranchRefs (which represent independent evidence derivation).
  for(const v of answers){
    const path=graph.paths.get(refKey(v.ref));if(!path)continue;
    for(const rel of path.relations){
      const key=refKey(rel.ref);if(seen.has(key))continue;
      if(!within()){pruned=true;break;}
      const text=relDisplay(rel);
      if(!push({fragmentId:key,memoryRef:rel.ref,scopeId:rel.scope.memoryScopeId,role:'context',content:{kind:'text',text},representation:'summary',renderedHash:digest(text),sourceRefs:rel.evidenceRefs??[],world:'reported',valid:rel.valid,limitations:['graph_path_not_proof',...(rel.status==='disputed'?['disputed_relation']:[])],proofBranchRefs:[],estimatedTokens:textCost(text)})){pruned=true;break;}
      relationRead.set(key,rel);seen.add(key);
    }
  }
  for (const v of answers) {
    if (!within()) break;
    for (const rel of read.relationsOf(v.ref.id)) {
      if (relationRead.has(refKey(rel.ref))) continue;
      if (!within() || visits >= need.budget.graphVisits) { pruned = true; break; }
      visits++;
      if(need.intent==='relational'&&!visibleEndpoints(rel,byKey).length)continue;
      relationRead.set(refKey(rel.ref), rel);
      const roleFor = rel.predicate === 'contradicts' ? 'counterevidence' : ['supports', 'derived_from', 'decided'].includes(rel.predicate) ? 'support' : 'context';
      if (rel.predicate === 'contradicts') for (const x of Object.values(rel.roles).flatMap(y => Array.isArray(y) ? y : [y])) if (x?.id) conflicts.set(`${x.id}@${x.version}`, x);
      for (const x of Object.values(rel.roles ?? {}).flatMap(y => Array.isArray(y) ? y : [y])) {
        if (!x || typeof x !== 'object' || x.id === v.ref.id) continue;
        for (const other of read.versionsOf(x.id)) {
          const key = refKey(other.ref);
          if (seen.has(key)) continue;
          seen.add(key);
          const role = other.value.payload?.kind === 'process' && ['event', 'experience', 'scene'].includes(other.value.payload.processClass) ? 'timeline' : roleFor;
          if (!push(fragmentOf(other, role))) break;
        }
      }
      if (need.intent === 'relational'&&!seen.has(refKey(rel.ref))) {
        const text = relDisplay(rel);
        push({ fragmentId: refKey(rel.ref), memoryRef: rel.ref, scopeId: rel.scope.memoryScopeId, role: 'context', content: { kind: 'text', text },
          representation: 'summary', renderedHash: digest(text), sourceRefs: rel.evidenceRefs, world: 'reported', valid: rel.valid,
          limitations: rel.status === 'disputed' ? ['disputed_relation'] : [], proofBranchRefs: [], estimatedTokens: textCost(text) });
      }
    }
    if (pruned) break;
  }
  if (pruned) omissions.push({ reason: 'budget' });
  for (const v of answers) {
    if (v.conflicted) for (const other of read.versionsOf(v.ref.id)) conflicts.set(`${other.ref.id}@${other.ref.version}`, other.ref);
    for (const c of evidenceByKey.get(refKey(v.ref))?.counterRefs ?? []) conflicts.set(`${c.id}@${c.version}`, c);
  }

  // context fill (mixed/experience only): recent records as context, never as evidence
  if (!answers.length && !timeLimited && ['mixed', 'experience'].includes(need.intent) && maxCandidates > 0) {
    const recent = universe.filter(v => { const h = read.history(v.ref); return h && now - Date.parse(h.recordedAt) <= HOT_WINDOW_MS; })
      .sort((a, b) => (read.history(b.ref).recordedCommit - read.history(a.ref).recordedCommit)).slice(0, Math.min(3, maxCandidates));
    for (const v of recent) if (!push(fragmentOf(v, 'context', ['recency_context_not_evidence']))) break;
  }

  if (timeLimited && !omissions.length) omissions.push({ reason: 'budget' });

  // 6) answer slots
  const records = fragments.map(f => byKey.get(f.fragmentId)?.value ?? read.current(f.memoryRef.id)).filter(Boolean);
  const slotOk = slot => records.some(r => {
    const p = r.payload ?? {};
    if (slot === 'source') return (r.sourceRefs ?? []).length > 0;
    if (slot === 'time') return !!(r.valid?.start || p.valid?.start || read.history(r.ref)?.occurredAt);
    if (slot === 'speaker') return !!p.speakerId;
    return slot === p.kind || slot === p.class || slot === p.processClass || slot === p.modality || slot in (p.attributes ?? {}) ||
      (p.kind === 'statement' && analyzeExpression(p.expression).some(x => x.predicate === slot || slot in x.args));
  }) || [...relationRead.values()].some(r => r.predicate === slot);
  const missingSlots = need.answerSlots.filter(slot => !slotOk(slot));

  // 7) five coverages
  const sourceBound = universe.filter(v => v.value.payload?.kind === 'source' && read.body(v.ref) === undefined);
  const sourceGap = (exact || decidable) && sourceBound.length > 0;
  const answerCount = answers.length;
  const accessLimited = denied > 0;
  const coverageFive = {
    source: need.target?.universe === 'source_snapshot'
      ? need.target.cuts.map(cut => ({ cut, closed: false, reason: 'source_cut_attestation_unverified_in_standalone' }))
      : sourceBound.map(v => ({ source: v.value.payload.sourceRef, closed: false, reason: s.expiredBodies.has(refKey(v.ref)) ? 'owned_original_expired' : 'source_bound' })),
    received: read.memberships().map(m => ({ partitionId: m.rangeId, manifestDigest: digest(`${m.rangeId}|${m.generation}`), state: 'complete', receiptProofRef: `ledger:${s.sequence}` })),
    representation: (exact ? universe.filter(v => v.value.payload?.kind === 'source') : []).map(v => ({ source: v.value.payload.sourceRef, needed: 'text',
      state: read.body(v.ref) !== undefined ? 'ready' : 'unavailable' })),
    index: checked.map(scopeId => ({ scopeId, generation: index?.generation ?? 'none', watermark: index?.watermark ?? 0, targetCommit,
      state: indexReplacedByScan ? 'replaced_by_authoritative_scan' : indexReady ? 'ready' : index ? 'pending' : 'unavailable' })),
    query: { checkedScopeIds: checked, methods, exhaustive: !truncated && !timeLimited && !accessLimited && !pruned && (decidable || indexReady || indexReplacedByScan),
      budgetTruncated: truncated || timeLimited || pruned, accessLimited, unsupportedConstraints: unsupported.length },
  };
  const indexPending = !decidable && !indexReplacedByScan && !indexReady && indexPendingRelevant;
  let status, stopReason;
  if (answerCount) {
    status = accessLimited || truncated || timeLimited || missingSlots.length || pruned ? 'partial' : 'found';
    stopReason = accessLimited ? 'access_limited' : truncated || timeLimited || pruned ? 'budget_exhausted' : missingSlots.length ? 'diminishing_returns' : 'sufficient_evidence';
  } else if (accessLimited) { status = 'partial'; stopReason = 'access_limited'; }
  else if (timeLimited) { status = 'not_found'; stopReason = 'budget_exhausted'; }
  else if (indexPending) { status = 'not_found'; stopReason = 'index_pending'; }
  else if (sourceGap) { status = 'not_found'; stopReason = 'source_coverage_unknown'; }
  else if (need.target?.universe === 'source_snapshot') { status = 'not_found'; stopReason = 'source_gap'; }
  else if (truncated) { status = 'not_found'; stopReason = 'budget_exhausted'; }
  else if (unsupported.length) { status = 'not_found'; stopReason = 'invalid_coverage'; }
  else if (decidable && need.completeness === 'exhaustive_if_possible') { status = 'absent_in_scope'; stopReason = 'exhausted_closed_scope'; }
  else { status = 'not_found'; stopReason = decidable ? 'exhausted_closed_scope' : 'diminishing_returns'; }

  // 8) evidence state
  const states = answers.map(v => evidenceByKey.get(refKey(v.ref))?.state ?? 'unknown');
  const verdicts = new Set(premiseResults.map(r => r.verdict));
  let evidence = 'unassessed';
  if (answerCount) {
    if (conflicts.size || states.includes('conflicted') || (verdicts.has('supports') && verdicts.has('contradicts'))) evidence = 'conflicted';
    else if (need.claimedPremises.length && !verdicts.has('supports') && !verdicts.has('contradicts')) evidence = 'uncertain';
    else if (states.every(x => x === 'supported')) evidence = 'supported';
    else evidence = publicEvidenceState(states.find(x => x !== 'supported') ?? 'uncertain');
  }
  const unresolved = [...(timeLimited ? ['deadline_exceeded'] : []), ...(accessLimited ? ['access_limited'] : []), ...(sourceGap ? ['source_unavailable'] : []),
    ...(indexPending ? ['index_pending'] : []), ...missingSlots.map(x => `slot:${x}`), ...unsupported.map(x => `unsupported_constraint:${x}`),
    ...(verdicts.has('contradicts') && !verdicts.has('supports') ? ['premise_refuted'] : []),
    ...(need.claimedPremises.length && !verdicts.has('supports') && !verdicts.has('contradicts') ? ['premise_not_asserted_by_subject'] : []),
    ...(!answerCount && !accessLimited && !sourceGap && !indexPending ? ['no_candidate'] : [])];
  for (const rel of relationRead.values()) readVersions.set(refKey(rel.ref), rel.ref);
  const coverage = {
    universe: need.target?.universe ?? 'ledger_snapshot', representationCoverage: exact ? (sourceGap ? 'pending' : 'ready') : 'not_required',
    scopeId: need.scope.memoryScopeId,
    queryKind: exactIdKeys.length && exact ? 'exact-id' : exact ? 'lexical' : structuredOnly ? 'structured' : lists.filter(l => l.length).length > 1 ? 'hybrid' : 'lexical',
    corpusClosed: !sourceGap, catalogCommit: s.sequence, indexWatermark: index?.watermark ?? 0,
    checkedPartitions: checked, excludedOrUncheckedPartitions: [], completedMethods: methods,
    exhaustive: coverageFive.query.exhaustive && !sourceGap, budgetTruncated: truncated || timeLimited || pruned, providerUnavailable: false, accessLimited,
  };
  const scopeDigest = digest(JSON.stringify(checked.map(id => policyKey(execution.subjectId, id))));
  if (status === 'absent_in_scope') coverage.absenceProof = { universe: 'ledger_snapshot', scopeDigest, predicateDigest: digest(JSON.stringify([question, need.hardConstraints])),
    predicateMode, catalogCommit: s.sequence, sourceProofRefs: [], representationProofRefs: [], evaluatedBy: 'ledger_scan' };
  const searchFingerprint = digest(JSON.stringify([question.normalize('NFKC'), need.hardConstraints, need.softClues, execution.subjectId, checked, need.validAt, need.asKnownAt,
    s.sequence, index?.generation, index?.watermark, read.policyEpochs(), read.memberships(), fragments.map(f => f.renderedHash)]));
  // A result is index-sensitive when its candidate set (or its index_pending conclusion) came from the derived
  // lexical index rather than an authoritative scan: a later index generation/watermark can change it (A-03).
  const indexSensitive = !!index && !decidable && !indexReplacedByScan;
  const readBasis = buildReadBasis(store, { execution, checked, read, readVersions: [...readVersions.values()], need, searchFingerprint, indexSensitive, vectorStamps,
    state: coverage.exhaustive || answerCount ? 'stable' : 'incomplete' });
  const view = {
    fragments, deliveryStatus: fragments.length ? (status === 'found' ? 'ready' : 'partial') : 'empty', deliveryOmissions: [...(accessLimited ? [{ reason: 'access_limited' }] : []), ...omissions],
    evidenceRefs: answers.map(v => v.ref), sourceRefs: [...new Map(fragments.flatMap(f => f.sourceRefs ?? []).map(x => [`${x.sourceId}@${x.sourceVersion}`, x])).values()],
    discourseClosure: timeLimited ? [] : discourseClosureFor(store, answers, execution.subjectId, checked), coverageRefs: checked, conflicts: [...conflicts.values()], missing: unresolved,
    estimatedTokens: tokens, projectionWatermark: s.projectionWatermark,
    assessment: { status, evidence, stopReason, coverage, answerable: answerCount > 0 && status !== 'not_found', unresolved,
      suggestedExtensions: indexPending ? [{ method: 'rebuild-index', reason: 'index behind ledger' }] : sourceGap ? [{ method: 'open-source', reason: 'source-bound originals not in ledger' }] : [],
      searchFingerprint },
    currentSynthesisRefs: timeLimited ? [] : freshProjectionIds(store, execution, checked),
    requestedCoverage: { status, complete: coverage.exhaustive, checkedScopeIds: checked, blockers: accessLimited ? ['access_limited'] : indexPending ? ['incomplete'] : [] },
    readConsistency: { preparationId: readBasis.preparationId, readVersions: readBasis.versions, candidateSetHash: digest(scored.map(x => x.key).join('|')), state: readBasis.state },
  };
  return { view, coverageFive, readBasis, evidence: [...evidenceByKey.entries()].map(([key, ev]) => ({ key, ...ev })) };
}

/** Discourse units (from fresh L1 projections) that point at the answered source records. */
function discourseClosureFor(store, answers, subjectId, scopes) {
  const out = new Map();
  const sources = new Set(answers.filter(v => v.value.payload?.kind === 'source').map(v => `${v.value.payload.sourceRef.sourceId}@${v.value.payload.sourceRef.sourceVersion}`));
  if (!sources.size) return [];
  for (const entry of store.state.projections.values()) {
    const { projection } = entry;
    if (projection.projectionKind !== 'l1-digest' || projection.subjectId !== subjectId || !scopes.includes(projection.scopeId) ||
        store.projectionFreshness(entry) !== 'fresh') continue;
    for (const u of projection.payload?.units ?? []) if (sources.has(`${u.sourceRef.sourceId}@${u.sourceRef.sourceVersion}`)) {
      out.set(u.unitRef, { unitRef: u.unitRef, reason: 'source' });
      if (out.size === 64) return [...out.values()];
    }
  }
  return [...out.values()];
}
function freshProjectionIds(store, execution, checked) {
  const ids = [];
  for (const [id, entry] of store.state.projections) {
    const p = entry.projection;
    if (p.subjectId && p.subjectId !== execution.subjectId) continue;
    if (p.scopeId && !checked.includes(p.scopeId)) continue;
    if (store.projectionFreshness?.(entry) === 'fresh') ids.push(id);
  }
  return ids;
}
