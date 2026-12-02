/**
 * EvidenceFormula = OR(branches), branch = AND(all premises)  (A3 / T05, FIX-06).
 * Branches come from active `supports` relations {conclusion, premises[], branch?}.
 * Root sources are followed through record.sourceRefs and `derived_from` {derived, from[]} edges back
 * to physical `sourceId@sourceVersion`; three summaries of one source count as ONE independent root.
 * A conclusion with no traceable root is `unknown` (public: 'uncertain'), never 'supported'.
 * Simulated-only evidence cannot support an actual-world conclusion.
 */
const asList = v => (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter(x => x && typeof x === 'object' && typeof x.id === 'string');
const rootKey = s => `${s.sourceId}@${s.sourceVersion}`;

/**
 * read: { current(id) → visible record|undefined, relationsOf(id) → visible relations touching id }
 */
export function deriveEvidence(read, conclusionRef, { maxVisits = 64, within = () => true } = {}) {
  let visits = 0, pruned = false;
  const available = source => read.sourceAvailable ? read.sourceAvailable(source) : true;
  const exact = ref => read.versionsOf
    ? read.versionsOf(ref.id).find(v => v.ref.version === ref.version)?.value
    : read.current(ref.id);
  const memo = new Map();
  const rootsOf = (ref, stack = new Set()) => {
    const { id } = ref;
    const key = JSON.stringify([id, ref.version]);
    if (memo.has(key)) return memo.get(key);
    if (stack.has(key)) return [];
    if (!within() || ++visits > maxVisits) { pruned = true; return []; }
    const record = exact(ref);
    if (!record) return [];
    stack.add(key);
    const roots = new Map();
    if (record.payload?.kind === 'source' && available(record.payload.sourceRef)) roots.set(rootKey(record.payload.sourceRef), record.payload.sourceRef);
    for (const s of record.sourceRefs ?? []) if (available(s)) roots.set(rootKey(s), s);
    for (const rel of read.relationsOf(id)) {
      if (rel.predicate !== 'derived_from' || !asList(rel.roles?.derived).some(r => r.id === id && r.version === ref.version)) continue;
      for (const from of asList(rel.roles?.from)) for (const r of rootsOf(from, stack)) roots.set(rootKey(r), r);
    }
    stack.delete(key);
    const list = [...roots.values()];
    memo.set(key, list);
    return list;
  };
  const conclusion = exact(conclusionRef);
  const relations = conclusion ? read.relationsOf(conclusionRef.id) : [];
  const branches = [];
  for (const rel of relations) {
    if (!within()) { pruned = true; break; }
    if (rel.predicate !== 'supports' || !asList(rel.roles?.conclusion).some(r => r.id === conclusionRef.id && r.version === conclusionRef.version) || rel.status !== 'active') continue;
    const premises = asList(rel.roles?.premises);
    const missing = []; const roots = new Map(); const worlds = new Set();
    for (const premise of premises) {
      const record = exact(premise);
      if (!record) { missing.push({ ref: premise, reason: 'premise_unavailable' }); continue; }
      const r = rootsOf(premise);
      if (!r.length) missing.push({ ref: premise, reason: 'root_source_unknown' });
      for (const s of r) roots.set(rootKey(s), s);
      worlds.add(record.world);
    }
    const evidenceWorld = worlds.size && [...worlds].every(w => w === 'simulated') ? 'simulated'
      : worlds.size && [...worlds].every(w => w === 'hypothetical' || w === 'simulated') ? 'hypothetical' : 'actual';
    branches.push({ branchId: typeof rel.roles?.branch === 'string' ? rel.roles.branch : rel.ref.id, relationRef: rel.ref,
      premiseRefs: premises, satisfied: premises.length > 0 && missing.length === 0, missing, rootSources: [...roots.values()],
      evidenceWorld, status: rel.status });
  }
  const referenced = conclusion ? (conclusion.payload?.kind === 'source' ? [conclusion.payload.sourceRef] : (conclusion.sourceRefs ?? [])) : [];
  const direct = referenced.filter(available);
  const derived = conclusion ? rootsOf(conclusionRef).filter(s => !direct.some(d => rootKey(d) === rootKey(s))) : [];
  const satisfied = branches.filter(b => b.satisfied);
  const independent = new Map();
  for (const s of [...direct, ...derived, ...satisfied.flatMap(b => b.rootSources)]) independent.set(rootKey(s), s);
  const counterRefs = relations.filter(r => r.predicate === 'contradicts' && r.status !== 'superseded')
    .flatMap(r => [...asList(r.roles?.claim), ...asList(r.roles?.counter)]).filter(ref => ref.id !== conclusionRef.id);
  const limitations = referenced.length > direct.length ? ['source_evidence_unavailable'] : [];
  let state;
  if (!conclusion) state = 'unknown';
  else if (satisfied.length || direct.length || derived.length) {
    const actualSupport = satisfied.some(b => b.evidenceWorld === 'actual') || direct.length || derived.length;
    if (conclusion.world === 'actual' && !actualSupport) { state = 'uncertain'; limitations.push('simulated_evidence_only'); }
    else state = 'supported';
  } else state = 'unknown'; // no satisfied branch and no traceable root: never promoted to supported
  if (conclusion?.payload?.interpretationStatus === 'proposed') { state = 'uncertain'; limitations.push('proposed_inference'); }
  if (counterRefs.length || conclusion?.payload?.interpretationStatus === 'disputed') state = 'conflicted';
  if (pruned) limitations.push('evidence_graph_pruned');
  return { conclusion: conclusionRef, branches, directRoots: direct, independentRoots: [...independent.values()],
    independentRootCount: independent.size, counterRefs, state, limitations, visits, pruned };
}

/** Public EvidenceState mapping. */
export const publicEvidenceState = state => (state === 'unknown' ? 'uncertain' : state);
