/**
 * Trial vs MemoryUse (A3 / T05, FIX-09). Sparse, independent observations:
 *  - a `prepared`/`submitted` MemoryUse proves delivery, NOT adoption; adoption needs choice_reported adopt|adapt
 *  - trialId ≠ assessmentId: one trial may have many assessments (revisions, several bases)
 *  - `decline` is a choice, never an execution failure
 *  - outcomeByBasis counts each basis at most once per trial (latest revision wins)
 *  - simulation outcomes never enter the actual-world outcome distribution
 */
const OUTCOMES = ['success', 'failure', 'partial', 'unknown', 'disputed'];
const BASES = ['receipt', 'user_report', 'model_assessment', 'simulation'];
const BASIS_PRIORITY = ['receipt', 'user_report', 'model_assessment'];
const sameRef = (a, b) => a && b && a.id === b.id && a.version === b.version;
const zero = () => Object.fromEntries(OUTCOMES.map(o => [o, 0]));

export function methodEvidenceView(methodRef, assessments, { criterionRef, effectWorld = 'actual', contextSchemaVersion } = {}) {
  const relevant = assessments.filter(a => sameRef(a.methodRef, methodRef) && (!criterionRef || sameRef(a.criterionRef, criterionRef)));
  const latest = new Map(); // (trialId, criterion, basis) → latest revision
  for (const a of relevant) {
    const key = JSON.stringify([a.trialId, a.criterionRef.id, a.criterionRef.version, a.basis]);
    if (!latest.has(key) || latest.get(key).revision < a.revision) latest.set(key, a);
  }
  const trials = new Map();
  for (const a of latest.values()) { const list = trials.get(a.trialId) ?? []; list.push(a); trials.set(a.trialId, list); }
  const outcomeDistribution = zero();
  const outcomeByBasis = Object.fromEntries(BASES.map(b => [b, zero()]));
  let executedTrials = 0, declinedChoices = 0, unassessedTrials = 0, knownContextCount = 0, unknownContextCount = 0;
  const excludedReasons = new Set(); const excludedTrialIds = [];
  for (const [trialId, list] of trials) {
    const newest = list.reduce((x, y) => (y.revision > x.revision ? y : x));
    if (newest.choice === 'decline') { declinedChoices++; excludedReasons.add('decline_is_choice_not_failure'); continue; }
    for (const a of list) outcomeByBasis[a.basis][a.outcome]++;
    const executed = list.some(a => a.executionConfirmed && (effectWorld !== 'actual' || a.effectWorld === 'actual'));
    if (!executed) {
      excludedTrialIds.push(trialId);
      excludedReasons.add(list.some(a => a.executionConfirmed) ? 'non_actual_world_execution' : 'execution_not_confirmed');
      continue;
    }
    executedTrials++;
    if (list.some(a => a.contextClass)) knownContextCount++; else unknownContextCount++;
    const usable = list.filter(a => a.basis !== 'simulation' && (effectWorld !== 'actual' || a.effectWorld === 'actual'));
    if (list.some(a => a.basis === 'simulation')) excludedReasons.add('simulation_basis_not_actual_outcome');
    const chosen = BASIS_PRIORITY.map(b => usable.find(a => a.basis === b)).find(Boolean);
    if (chosen) outcomeDistribution[chosen.outcome]++; else unassessedTrials++;
  }
  return { methodRef, criterionRef: criterionRef ?? relevant[0]?.criterionRef, effectWorld,
    contextSchemaVersion: contextSchemaVersion ?? relevant[0]?.contextSchemaVersion ?? 'unknown',
    executedTrials, declinedChoices, outcomeDistribution, unassessedTrials, outcomeByBasis, knownContextCount, unknownContextCount,
    excludedReasons: [...excludedReasons].sort(), excludedTrialIds };
}

/** What is actually known about the use of one memory ref. prepared/submitted never imply adoption. */
export function useState(memoryRef, observations) {
  const touches = o => (o.fragments ?? []).some(f => sameRef(f.memoryRef, memoryRef));
  const prepared = observations.filter(o => o.kind === 'prepared' && touches(o));
  const submitted = observations.filter(o => o.kind === 'submitted' && touches(o));
  const choices = observations.filter(o => o.kind === 'choice_reported' && sameRef(o.memoryRef, memoryRef))
    .sort((a, b) => (a.observedAt < b.observedAt ? -1 : 1));
  const latestChoice = choices.at(-1)?.choice;
  return { memoryRef, prepared: prepared.length > 0, submitted: submitted.length > 0, choiceReported: choices.length > 0,
    latestChoice, adopted: latestChoice === 'adopt' || latestChoice === 'adapt',
    basis: choices.length ? 'choice_reported' : submitted.length ? 'submitted_only' : prepared.length ? 'prepared_only' : 'no_observation' };
}
