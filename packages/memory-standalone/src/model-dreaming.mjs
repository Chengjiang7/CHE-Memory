// [V6 ARCH-NOTE] 模型驱动的 processor 及解析校验，与 native semantic Telegraph 路径不同。显式旧研究路径或 deep processor 仍可能调用此处。删除前必须核查 profile、Session 和实验引用。
import {compileObject,objectView,auditObjectContract} from './cognition/object-identity.mjs';
import {DREAMING_INSTRUCTIONS} from './runtime/dreaming-instructions.mjs';
import {buildLevels} from './cognition/summary-store.mjs';
import { definitionHash } from '../../memory-filestore/src/r31-domain.mjs';
import { specRefOf } from '../../memory-filestore/src/domain/definitions.mjs';
import { L1_SPEC, l1Deterministic } from '../../memory-filestore/src/maintenance/processors.mjs';
import { issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { MemoryRuntime } from './runtime/runtime.mjs';
import { termFrequencies } from '../../memory-filestore/src/index/tokenizer.mjs';
import { buildRawPreview, isLikelyTruncatedJson, assertCompletionNotTruncated } from './runtime/llm-client.mjs';

export { DREAMING_INSTRUCTIONS } from './runtime/dreaming-instructions.mjs';

const LOW_SURPRISAL_GREETING = /^(?:你好|您好|早安|晚安|嗨|哈喽|在吗|谢谢|好的|嗯嗯?|哈哈+|ok|hi|hello|thanks)[！!。.~～\s]*$/iu;
const HIGH_SURPRISAL_SIGNAL = /(?:喜欢|偏好|习惯|讨厌|约定|答应|计划|决定|改成|其实|纠正|不是|以前|现在|提醒|到期|生日|工作|朋友|家人|同事)/u;
const DEFAULT_MAX_BATCH_CHARS = 32000;
const MIN_SPLIT_BATCH_SIZE = 10;
const MAX_RETRY_TOKENS = 8192;

export function parseMemoryJson(content) {
  if (typeof content !== 'string' || !content.trim())
    throw issue('MEMORY_MODEL_FORMAT', 'memory.model', '记忆模型输出为空');
  const trimmed = content.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1].trim() : trimmed;
  const attempt = text => { try { return JSON.parse(text); } catch { return undefined; } };
  const direct = attempt(raw);
  if (direct !== undefined) return direct;
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const sliced = raw.slice(first, last + 1);
    const ok = attempt(sliced);
    if (ok !== undefined) return ok;
    const repaired = attempt(sliced.replace(/,\s*([}\]])/g, '$1'));
    if (repaired !== undefined) {
      console.warn('[sanitize] dreaming/model: JSON 尾逗号已自动修复');
      return repaired;
    }
  }
  const err = issue('MEMORY_MODEL_FORMAT', 'memory.model', '记忆模型输出须为 JSON 对象');
  if (isLikelyTruncatedJson(trimmed)) {
    err.truncatedJson = true;
    err.rawPreview = buildRawPreview(trimmed, 200);
  }
  throw err;
}

/**
 * Compute the effective original-source watermark of a committed L1 projection.
 * Priority:
 * 1) `entry.projection?.sourceThroughSequence ?? entry.projection?.payload?.sourceThroughSequence`
 * 2) Max sequence of referenced `sourceRefs` in `store.state.records` (or `store.state.sources`),
 *    or `entry.projection?.payload?.inputCut?.throughSequence`
 * 3) Fallback to physical commit `entry.sequence`.
 */
export function projectionSourceWatermark(entry, store) {
  const proj = entry?.projection;
  const direct = proj?.sourceThroughSequence ?? proj?.payload?.sourceThroughSequence;
  if (Number.isSafeInteger(direct) && direct >= 0) return direct;

  const allSourceRefs = [
    ...(Array.isArray(proj?.sourceRefs) ? proj.sourceRefs : []),
    ...(Array.isArray(proj?.payload?.memories)
      ? proj.payload.memories.flatMap(m => [
          ...(Array.isArray(m?.sourceRefs) ? m.sourceRefs : []),
          ...(Array.isArray(m?.object?.sourceRefs) ? m.object.sourceRefs : []),
        ])
      : []),
  ].filter(r => r && typeof r.sourceId === 'string');

  let maxSeq = -1;
  if (allSourceRefs.length && store?.state) {
    const wanted = new Set(allSourceRefs.map(r => JSON.stringify([r.sourceId, r.sourceVersion ?? ''])));
    if (store.state.records instanceof Map) {
      for (const rec of store.state.records.values()) {
        const sr = rec?.payload?.sourceRef;
        if (sr && wanted.has(JSON.stringify([sr.sourceId, sr.sourceVersion ?? '']))) {
          const seq = rec.commitSequence ?? rec.sequence;
          if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
        }
      }
    }
    if (maxSeq < 0 && store.state.sources instanceof Map) {
      for (const binding of store.state.sources.values()) {
        const sr = binding?.source;
        if (sr && wanted.has(JSON.stringify([sr.sourceId, sr.sourceVersion ?? '']))) {
          const seq = binding.recordedCommit;
          if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
        }
      }
    }
  }
  if (maxSeq >= 0) return maxSeq;

  const cutSeq = proj?.payload?.inputCut?.throughSequence ?? entry?.checkpoint?.inputCut?.throughSequence;
  if (Number.isSafeInteger(cutSeq) && cutSeq >= 0) return cutSeq;

  return Number.isSafeInteger(entry?.sequence) ? entry.sequence : Infinity;
}

/**
 * Honcho-inspired Surprisal scoring: prioritizes entries containing preferences,
 * corrections, commitments, relationships, or high lexical novelty while skipping pure phatic greetings.
 */
export function scoreSurprisal(entry, seenTerms) {
  const text = String(entry.text ?? '').trim();
  if (!text || LOW_SURPRISAL_GREETING.test(text)) return 0;
  const terms = [...termFrequencies(text).tf.keys()];
  const novel = terms.filter(t => !seenTerms.has(t)).length;
  const noveltyRatio = terms.length ? novel / terms.length : 0;
  const signalBonus = HIGH_SURPRISAL_SIGNAL.test(text) ? 0.5 : 0;
  const lengthBonus = Math.min(0.3, text.length / 200);
  for (const t of terms) seenTerms.add(t);
  return Number((noveltyRatio + signalBonus + lengthBonus).toFixed(3));
}

/**
 * Collect active (non-superseded) memories from prior L1 projections in the same scope
 * so Dreaming can consolidate/merge/supersede instead of blindly accumulating duplicates.
 */
export function collectSupersededRefs(projections, subjectId, scopeId) {
  const dead = new Set();
  if (!projections) return dead;
  const groups=new Map();
  for(const [pid,entry] of projections){const proj=entry?.projection;if(!proj||(subjectId&&proj.subjectId!==subjectId)||(scopeId&&proj.scopeId!==scopeId))continue;
    const key=JSON.stringify([proj.subjectId,proj.scopeId]);const g=groups.get(key)??{rows:[],legacy:[],notes:new Map()};groups.set(key,g);
    for(const [i,m] of (proj.payload?.memories??[]).entries()){const revision=`${pid}:${i}`;g.notes.set(revision,m);if(m.object?.id&&Number.isSafeInteger(entry.sequence))g.rows.push({...m.object,revision,sequence:entry.sequence,text:m.text});}
    for(const ref of proj.payload?.supersededRefs??[])g.legacy.push(ref);
  }
  for(const g of groups.values()){
    // Legacy summaries without object identities retain their original behavior.
    for(const ref of g.legacy)if(!g.notes.get(ref)?.object?.id)dead.add(ref);
    // Modern summaries follow the same revision graph as recallObjects. Do not
    // retire conflicting branches, cross-object proposals or missing parents.
    for(const o of objectView(g.rows))if(!o.identityUncertain)for(const v of o.versions)if(!o.heads.includes(v.revision))dead.add(v.revision);
  }
  return dead;
}

/**
 * Targeted entity/keyword retrieval of prior active objects and memories for Dreaming context.
 * Uses IDF-weighted lexical overlap over text, verbatim claims, and dates so relevant priorObjects
 * are prioritized while keeping unrelated old noise out of the prompt.
 */
export function collectPriorObjects(snapshot, subjectId, scopeId, batchInput = '', topK = 24) {
  const prior = [];
  const projections = snapshot?.state?.projections;
  if (!projections) return prior;
  const supersededSet = collectSupersededRefs(projections, subjectId, scopeId);

  const batchText = typeof batchInput === 'string'
    ? batchInput
    : (Array.isArray(batchInput)
        ? batchInput.map(e => [e?.text ?? '', e?.speaker ?? '', String(e?.time ?? '').slice(0, 10)].join(' ')).join(' ')
        : '');
  const qTerms = new Set(termFrequencies(batchText).tf.keys());
  const dateMatches = batchText.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  for (const d of dateMatches) qTerms.add(d);

  const rawItems = [];
  const df = new Map();
  let order = 0;
  for (const [projId, entry] of projections.entries()) {
    const proj = entry?.projection;
    if (!proj || proj.subjectId !== subjectId || proj.scopeId !== scopeId) continue;
    const memories = proj.payload?.memories;
    if (!Array.isArray(memories)) continue;
    memories.forEach((mem, index) => {
      const ref = `${projId}:${index}`;
      if (mem?.superseded === true || supersededSet.has(ref)) return;
      const claimText = Array.isArray(mem.object?.claims) ? mem.object.claims.map(c => c?.quote ?? '').join(' ') : '';
      const dateText = Array.isArray(mem.dates) ? mem.dates.join(' ') : '';
      const combined = `${mem.text ?? ''} ${claimText} ${dateText}`;
      const dTerms = new Set(termFrequencies(combined).tf.keys());
      for (const d of (Array.isArray(mem.dates) ? mem.dates : [])) dTerms.add(d);
      for (const t of dTerms) df.set(t, (df.get(t) ?? 0) + 1);
      rawItems.push({ ref, projId, index, memory: mem, _dTerms: dTerms, _order: order++ });
    });
  }

  const totalDocs = Math.max(1, rawItems.length);
  const meaningfulQueryTerms = [...qTerms].filter(t => t.length >= 2);
  const activeQueryTerms = meaningfulQueryTerms.length ? meaningfulQueryTerms : [...qTerms];
  for (const item of rawItems) {
    let score = 0;
    let matchedTerms = 0;
    if (activeQueryTerms.length) {
      for (const t of activeQueryTerms) {
        if (!item._dTerms.has(t)) continue;
        const docFreq = df.get(t) ?? 0;
        if (totalDocs >= 8 && docFreq / totalDocs > 0.6) continue;
        matchedTerms++;
        const idf = Math.log(1 + totalDocs / (1 + docFreq));
        score += idf * (t.length >= 2 ? 1.2 : 0.6);
      }
    }
    if (matchedTerms > 0 && item.memory.object?.id) {
      score += 0.35;
      if (item.memory.object.status === 'pending' || item.memory.object.status === 'conflict') {
        score += 0.25;
      }
    }
    prior.push({
      ref: item.ref,
      projId: item.projId,
      index: item.index,
      memory: item.memory,
      _score: Number(score.toFixed(4)),
      _order: item._order,
    });
  }

  if (prior.length <= 12) return prior;
  const recentCap = Math.min(6, topK);
  const recent = prior.slice(-recentCap);
  const recentSet = new Set(recent.map(x => x.ref));
  const relevantBudget = Math.max(0, topK - recent.length);
  const relevant = prior
    .filter(x => !recentSet.has(x.ref) && x._score >= 0.5)
    .sort((a, b) => b._score - a._score || b._order - a._order)
    .slice(0, relevantBudget);
  return [...relevant, ...recent];
}

function sliceByCharBudget(rawEntries, maxBatchChars) {
  if (!Number.isFinite(maxBatchChars) || maxBatchChars <= 0 || rawEntries.length <= 1) {
    return { selected: rawEntries, deferred: [], totalChars: rawEntries.reduce((s, e) => s + String(e.text ?? '').length, 0) };
  }
  const selected = [];
  const deferred = [];
  let totalChars = 0;
  for (const entry of rawEntries) {
    const len = String(entry.text ?? '').length;
    if (selected.length === 0 || totalChars + len <= maxBatchChars) {
      selected.push(entry);
      totalChars += len;
    } else {
      deferred.push(entry);
    }
  }
  return { selected, deferred, totalChars };
}

function maxSequenceOfRefs(refs, store) {
  if (!Array.isArray(refs) || !refs.length || !(store?.state?.records instanceof Map)) return null;
  let maxSeq = -1;
  for (const ref of refs) {
    if (!ref) continue;
    const key = `${ref.id}@${ref.version}`;
    const rec = store.state.records.get(key);
    const seq = rec?.commitSequence ?? rec?.sequence;
    if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq >= 0 ? maxSeq : null;
}

/**
 * A model-backed L1 Dreaming processor that integrates:
 * - Honcho Surprisal filtering & Peer Card impressions
 * - EverOS cross-batch consolidation & superseding of stale notes
 * - Hindsight Mental Model updates
 */
export function createModelDreaming(generate, { impressionsStore, store, runtime = new MemoryRuntime(), mode: defaultMode = 'daily', deepRounds = 2, audit = false, objectAudit = false, maxItems = 120, maxBatchChars = DEFAULT_MAX_BATCH_CHARS } = {}) {
  if(!Number.isSafeInteger(deepRounds)||deepRounds<1||deepRounds>6)throw issue('ADMISSION_REJECTED','dreaming','deepRounds must be 1..6');
  audit=audit||objectAudit;
  const { contentHash: previousHash, ...base } = L1_SPEC;
  const spec = { ...base, id: defaultMode==='deep'?'che.l1.deep-history-memory':'che.l1.history-memory', version: `3-${defaultMode==='deep'?'d'+deepRounds:'daily'}-a${audit?1:0}-o${objectAudit?1:0}`,
    description: 'L1 discourse and source-grounded history memories with cross-batch consolidation',
    outputSchemaRef: 'che.memory.l1-history-memory/v1',
    attachStore(nextStore) {
      if (nextStore && !ctx.store) ctx.store = nextStore;
    },
    attachImpressions(nextImpressions) {
      if (nextImpressions && !ctx.impressionsStore) ctx.impressionsStore = nextImpressions;
    },
        budgetDefaults: { ...base.budgetDefaults, maxItems, maxBatchChars, maxModelCalls: defaultMode==='deep'?deepRounds+1+(audit?1:0):1+(audit?1:0) } };
  spec.contentHash = definitionHash(spec);
  const buildProcessor = (ctx) => ({
    spec, level: 'L1',
    deepVariant(){return createModelDreaming(generate,{store:ctx.store,runtime:ctx.runtime,mode:'deep',deepRounds,audit,objectAudit,maxItems,maxBatchChars});},
    forSession({ store: s, impressionsStore: imp, runtime: rt } = {}) {
      return buildProcessor({ store: s ?? ctx.store, impressionsStore: imp ?? ctx.impressionsStore, runtime:rt??ctx.runtime });
    },
    bindContext({ store: s, impressionsStore: imp } = {}) { if (s) ctx.store = s; if (imp) ctx.impressionsStore = imp; },
    async run({ plan, snapshot, level, mode = defaultMode }) {
      const local = await l1Deterministic.run({ plan, snapshot, level });
      const projection = local.projections[0];
      const allRawEntries = [];
      for (const ref of plan.work.inputRefs) {
        const record = snapshot.record(ref);
        const body = snapshot.body(ref);
        if (record?.payload?.kind !== 'source' || !body?.length) continue;
        const binding = snapshot.binding(ref);
        allRawEntries.push({
          recordRef: ref,
          speaker: record.payload.speakerId ?? 'unknown',
          time: binding?.occurredAt,
          timeZone: binding?.sourceTimeZone,
          text: body.toString('utf8'),
          sourceRef: record.payload.sourceRef,
        });
      }

      // D02: Dynamic batch slicing by character density in addition to maxItems.
      // Deferred entries are never dropped or faked as completed; they remain pending for the next batch.
      const charSlice = sliceByCharBudget(allRawEntries, maxBatchChars);
      let deferredEntries = [...charSlice.deferred];
      const rawEntries = charSlice.selected;

      // Surprisal pre-filtering (keeps all entries if batch is small; drops pure greetings when large)
      const seenTerms = new Set();
      const scored = rawEntries.map(e => ({ ...e, surprisal: scoreSurprisal(e, seenTerms) }));
      const filtered = scored.length > 12 ? scored.filter(e => e.surprisal > 0) : scored;
      let entries = (filtered.length ? filtered : scored).map((e, i) => ({ ...e, index: i + 1 }));

      const { subjectId, scopeId } = plan.work;
      // D07 + D08: Filter prior projections by effective original-source watermark rather than physical commit sequence.
      const priorSnapshot = ctx.store
        ? {
            state: {
              projections: new Map(
                [...ctx.store.state.projections].filter(
                  ([, p]) =>
                    projectionSourceWatermark(p, ctx.store) <= plan.inputCut.throughSequence &&
                    p.projection.subjectId === subjectId &&
                    p.projection.scopeId === scopeId &&
                    ctx.store.projectionFreshness(p) === 'fresh'
                )
              ),
            },
          }
        : snapshot;
      // D12: Targeted retrieval of relevant prior objects/memories based on batch entities & keywords.
      const priorMemories = collectPriorObjects(priorSnapshot, subjectId, scopeId, entries, 24).filter(
        p =>
          typeof snapshot.trackSource !== 'function' ||
          [...(p.memory.sourceRefs ?? []), ...(p.memory.object?.sourceRefs ?? []), ...(p.memory.priorSourceRefs ?? [])].every(
            ref => snapshot.trackSource(ref) === true
          )
      );
      const dreamingContract = ctx.runtime.contract('che.memory.dreaming/v3');
      const retryMaxTokensCap = Math.min(MAX_RETRY_TOKENS, dreamingContract.budget?.retryMaxTokens ?? MAX_RETRY_TOKENS);
      const maxAdaptiveRetries = 3;
      const baseSteps = mode === 'deep' ? deepRounds + 1 : 1;
      const meter = ctx.runtime.budget('che.memory.dreaming/v3', {
        maxSteps: Math.min(dreamingContract.budget?.maxSteps ?? 7, baseSteps + maxAdaptiveRetries),
      });
      const checkpointKey = JSON.stringify([
        plan.work.inputRefs,
        plan.policyEpoch,
        subjectId,
        scopeId,
        mode,
        'object-provenance-v3',
        objectAudit,
        priorMemories.map(p => [p.ref, p.memory.object?.id, p.memory.text]),
      ]);

      let memories = [];
      let supersededRefs = [];
      let impressionUpdates = [];
      const extraDeepEntries = [];
      let adaptiveSplitAttempts = 0;
      const contractMetrics = {
        total: 0,
        structured: 0,
        degraded: 0,
        missingObject: 0,
        missingClaims: 0,
        invalidKind: 0,
        invalidStatus: 0,
        invalidOp: 0,
        nonCreateMissingClaims: 0,
        opDowngraded: 0,
      };

      if (entries.length) {
        const boundEntryText = text => {
          if (typeof text !== 'string' || text.length <= 12000) return text;
          const omitted = text.length - 12000;
          return `${text.slice(0, 6000)}\n[...省略中间 ${omitted} 字，完整原文已保留在账本...]\n${text.slice(-6000)}`;
        };
        const transcript = (list = entries) => list.map(({ sourceRef, surprisal, recordRef, text, ...entry }) => ({ ...entry, text: boundEntryText(text) }));
        const existingForPrompt = priorMemories.map((p, idx) => ({
          existing_id: idx + 1,
          text: p.memory.text,
          dates: p.memory.dates ?? [],
          ...(p.memory.object ? { object: { id: p.memory.object.id, kind: p.memory.object.kind, status: p.memory.object.status } } : {}),
        }));
        let existingImpressionsForPrompt = [];
        if (ctx.impressionsStore && typeof ctx.impressionsStore.list === 'function') {
          try {
            const listed = await ctx.impressionsStore.list(scopeId);
            existingImpressionsForPrompt = (listed || [])
              .filter(im => im && (im.kind === 'peer_card' || im.kind === 'mental_model'))
              .slice(-12)
              .map(im => ({ kind: im.kind, observed: im.observed, topic: im.topic, summary: String(im.summary || '').slice(0, 260), version: im.version ?? 1 }));
          } catch {}
        }
        const buildUserPayload = (list = entries) => ({
          subject: subjectId,
          ...(existingForPrompt.length ? { existing_memories: existingForPrompt } : {}),
          ...(existingImpressionsForPrompt.length ? { existing_impressions: existingImpressionsForPrompt } : {}),
          history: transcript(list),
        });
        let userPayload = buildUserPayload(entries);

        if (mode === 'deep' && (snapshot.searchHistory || snapshot.openHistory)) {
          const keyOf = s => JSON.stringify([s.sourceId, s.sourceVersion]);
          const seen = new Set(entries.map(e => keyOf(e.sourceRef)));
          const usedQueries = new Set();
          for (let step = 0; step < deepRounds; step++) {
            const planningInput = { ...userPayload, history: transcript(entries) };
            ctx.runtime.validate('che.memory.dreaming.plan/v1', 'input', planningInput);
            const decision = await meter.call({
              checkpointKey: checkpointKey + `:plan:${step}`,
              subjectId,
              scopeId,
              sourceRefs: entries.map(e => e.sourceRef),
              messages: [
                { role: 'system', content: ctx.runtime.contract('che.memory.dreaming.plan/v1').instructions },
                { role: 'user', content: JSON.stringify(planningInput) },
              ],
              validate(value) {
                const normalized = {
                  queries: Array.isArray(value?.queries) ? value.queries.filter(q => typeof q === 'string' && q.trim()).map(q => q.trim().slice(0, 500)).slice(0, 2) : [],
                  open_prior: Array.isArray(value?.open_prior) ? value.open_prior.filter(id => Number.isSafeInteger(id) && id >= 1 && id <= priorMemories.length).slice(0, 3) : [],
                };
                return ctx.runtime.validate('che.memory.dreaming.plan/v1', 'output', normalized);
              },
            }, generate, ctx.runtime.contract('che.memory.dreaming.plan/v1'));
            if (!decision?.queries?.length && !decision?.open_prior?.length) break;
            let added = 0;
            const hits = [];
            for (const q of decision.queries ?? []) {
              if (snapshot.searchHistory && !usedQueries.has(q)) {
                usedQueries.add(q);
                hits.push(...await ctx.runtime.tool('che.memory.dreaming.plan/v1', 'searchHistory', { query: q, limit: 6 }, ({ query, limit }) => snapshot.searchHistory(query, limit)));
              }
            }
            for (const id of decision.open_prior ?? []) {
              if (snapshot.openHistory) {
                for (const source of (priorMemories[id - 1]?.memory?.sourceRefs ?? []).slice(0, 4)) {
                  if (seen.has(keyOf(source))) continue;
                  const hit = await ctx.runtime.tool('che.memory.dreaming.plan/v1', 'openHistory', { source }, ({ source }) => snapshot.openHistory(source));
                  if (hit) hits.push(hit);
                }
              }
            }
            for (const hit of hits.slice(0, 24)) {
              const k = keyOf(hit.sourceRef);
              if (seen.has(k)) continue;
              seen.add(k);
              entries.push({ ...hit, index: entries.length + 1 });
              extraDeepEntries.push(hit);
              added++;
              projection.sourceRefs.push(hit.sourceRef);
              if (hit.recordRef) projection.derivedFrom = [...projection.derivedFrom, hit.recordRef];
            }
            if (!added) break;
          }
          userPayload = buildUserPayload(entries);
        }

        // D03 + D04: Synthesis with truncation detection and adaptive batch halving + maxTokens bump.
        let rawOutput;
        let currentMaxTokens = dreamingContract.budget?.maxTokens ?? 6144;
        for (let attempt = 0; ; attempt++) {
          const activeEntries = entries;
          userPayload = buildUserPayload(activeEntries);
          ctx.runtime.validate('che.memory.dreaming/v3', 'input', userPayload);
          const messages = [
            { role: 'system', content: dreamingContract.instructions ?? DREAMING_INSTRUCTIONS },
            { role: 'user', content: JSON.stringify(userPayload) },
          ];
          const callContract = attempt === 0
            ? dreamingContract
            : { ...dreamingContract, budget: { ...dreamingContract.budget, maxTokens: currentMaxTokens } };
          const attemptCheckpointKey = attempt === 0
            ? checkpointKey + ':synthesis'
            : `${checkpointKey}:synthesis:split:${attempt}:${activeEntries.length}`;

          try {
            const response = await meter.call({
              messages,
              checkpointKey: attemptCheckpointKey,
              subjectId,
              scopeId,
              sourceRefs: activeEntries.map(entry => entry.sourceRef),
              validate(value) {
                if (!value || typeof value !== 'object' || Array.isArray(value)) {
                  throw issue('MEMORY_MODEL_FORMAT', 'memory.dreaming', '整理结果须为 JSON 对象');
                }
                const rawList = Array.isArray(value.memories) ? value.memories : [];
                const coerceEntry = v => {
                  const n = typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : v;
                  return Number.isInteger(n) && n >= 1 && n <= activeEntries.length ? n : null;
                };
                const coercePrior = v => {
                  const n = typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : v;
                  return Number.isInteger(n) && n >= 1 && n <= priorMemories.length ? n : null;
                };
                const extracted = rawList
                  .map(row => ({
                    text: typeof row?.text === 'string' ? row.text.trim() : '',
                    sources: (Array.isArray(row?.sources) ? row.sources : []).map(coerceEntry).filter(Number.isInteger),
                    supersedes: Array.isArray(row?.supersedes) ? row.supersedes.map(coercePrior) : [],
                    reason: typeof row?.reason === 'string' ? row.reason.trim() : '',
                    reasoning: row?.reasoning,
                    ...(row?.object && typeof row.object === 'object' && !Array.isArray(row.object) ? { object: row.object } : {}),
                    ...(Array.isArray(row?.claims) ? { claims: row.claims } : {}),
                    dates: Array.isArray(row?.dates)
                      ? row.dates.filter(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
                      : [],
                  }))
                  .filter(row => row.text && row.sources.length);
                if (rawList.length !== extracted.length) {
                  console.warn(`[sanitize] dreaming: 丢弃 ${rawList.length - extracted.length}/${rawList.length} 条非法记忆`);
                }
                // A global replacement list is deliberately ignored. No old memory is retired unless
                // a particular grounded successor identifies it, with a reason and valid unique prior IDs.
                const claimed = new Set();
                for (const row of extracted) {
                  if (row.supersedes.length && (!row.reason || row.supersedes.some(id => id === null || claimed.has(id)) || new Set(row.supersedes).size !== row.supersedes.length)) {
                    throw issue('MEMORY_MODEL_FORMAT', 'dreaming.supersedes', 'invalid or ambiguous successor mapping');
                  }
                  for (const id of row.supersedes) claimed.add(id);
                  if (row.reasoning !== undefined) {
                    const r = row.reasoning;
                    if (!r || !['direct', 'deduction', 'induction'].includes(r.kind) || (r.kind !== 'direct' && typeof r.explanation === 'string' && !r.explanation.trim()) || !Array.isArray(r.prior) || r.prior.some(id => !Number.isSafeInteger(id) || id < 1 || id > priorMemories.length) || typeof r.explanation !== 'string' || (r.kind === 'induction' && new Set(row.sources).size < 2)) {
                      throw issue('MEMORY_MODEL_FORMAT', 'dreaming.reasoning', 'invalid reasoning basis');
                    }
                  }
                }
                const supersedes = [];
                const impressions = Array.isArray(value?.impressions)
                  ? value.impressions
                      .filter(imp => typeof imp?.summary === 'string' && imp.summary.trim())
                      .map(imp => ({ ...imp, sources: (Array.isArray(imp.sources) ? imp.sources : []).map(coerceEntry).filter(Number.isInteger) }))
                      .filter(imp => imp.sources.length)
                  : [];
                ctx.runtime.validate('che.memory.dreaming/v3', 'output', { memories: extracted, supersedes, impressions });
                // Preserve backward compatibility when callers expect extracted array directly
                const result = extracted;
                result._supersedes = supersedes;
                result._impressions = impressions;
                return result;
              },
            }, generate, callContract);

            assertCompletionNotTruncated(response);
            rawOutput = response;
            break;
          } catch (error) {
            const isTruncated =
              error?.code === 'OUTPUT_TRUNCATED' ||
              (error?.code === 'MEMORY_MODEL_FORMAT' && error?.truncatedJson === true);
            const canShrink = activeEntries.length > MIN_SPLIT_BATCH_SIZE;
            const canRaiseTokens = currentMaxTokens < retryMaxTokensCap;
            if (!isTruncated || attempt >= maxAdaptiveRetries || (!canShrink && !canRaiseTokens)) {
              throw error;
            }
            adaptiveSplitAttempts++;
            if (canShrink) {
              const nextSize = Math.max(MIN_SPLIT_BATCH_SIZE, Math.floor(activeEntries.length / 2));
              const overflow = activeEntries.slice(nextSize);
              deferredEntries = [...overflow, ...deferredEntries];
              entries = activeEntries.slice(0, nextSize).map((e, i) => ({ ...e, index: i + 1 }));
            }
            if (canRaiseTokens) {
              currentMaxTokens = Math.min(retryMaxTokensCap, Math.max(currentMaxTokens + 1024, Math.round(currentMaxTokens * 1.25)));
            }
            console.warn(
              `[dreaming/retry] ${error.code}: 自适应拆批至 ${entries.length} 条, maxTokens=${currentMaxTokens}, 待后续处理=${deferredEntries.length}`
            );
          }
        }

        let extractedList = Array.isArray(rawOutput) ? rawOutput : (rawOutput?.memories ?? []);
        let proposedImpressions = rawOutput?._impressions ?? [];
        if (audit && (extractedList.length || proposedImpressions.length)) {
          const items = [
            ...extractedList.map((row, i) => ({ id: i + 1, kind: 'memory', ...row })),
            ...proposedImpressions.map((row, i) => ({ id: extractedList.length + i + 1, candidateKind: 'impression', ...row })),
          ];
          const auditInput = { history: transcript(entries), existing_memories: existingForPrompt, candidates: items };
          const blocked = new Set();
          if (objectAudit) {
            const priorEvidence = {}, seen = new Map();
            let remaining = 32;
            for (const [i, row] of extractedList.entries()) {
              const refs = [...new Set([...(row.supersedes ?? []), ...(Array.isArray(row.object?.prior) ? row.object.prior : []), ...(row.reasoning?.prior ?? [])])];
              for (const id of refs) {
                const p = priorMemories[id - 1];
                if (!p) { blocked.add(i + 1); continue; }
                const sourceRefs = [...new Map([...(p.memory.sourceRefs ?? []), ...(p.memory.object?.sourceRefs ?? []), ...(p.memory.priorSourceRefs ?? [])].map(r => [JSON.stringify([r.sourceId, r.sourceVersion]), r])).values()];
                if (!sourceRefs.length) { blocked.add(i + 1); continue; }
                if (!priorEvidence[id]) priorEvidence[id] = [];
                for (const ref of sourceRefs) {
                  const key = JSON.stringify([ref.sourceId, ref.sourceVersion]);
                  let hit = seen.get(key);
                  if (!hit && remaining > 0 && typeof snapshot.openHistory === 'function') {
                    remaining--;
                    hit = await snapshot.openHistory(ref);
                    if (hit) seen.set(key, hit);
                  }
                  if (!hit || hit.truncated === true || typeof hit.text !== 'string') { blocked.add(i + 1); continue; }
                  if (!priorEvidence[id].some(x => x.sourceKey === key)) {
                    priorEvidence[id].push({ sourceKey: key, text: hit.text, speaker: hit.speaker, time: hit.time });
                  }
                }
              }
            }
            auditInput.prior_evidence = priorEvidence;
            auditInput.incomplete_prior_candidates = [...blocked];
          }
          const ac = ctx.runtime.contract('che.memory.dreaming.audit/v1');
          const am = ctx.runtime.budget('che.memory.dreaming.audit/v1');
          const verdict = await am.call({
            checkpointKey: checkpointKey + ':audit:' + JSON.stringify(auditInput.prior_evidence ?? {}),
            subjectId,
            scopeId,
            messages: [
              { role: 'system', content: ac.instructions + (objectAudit ? '\nprior_evidence是旧记忆原文；审查事件身份和替代须对照新旧原文，而不是摘要。incomplete_prior_candidates必须hold。逐条独立审校，不把语义猜测当确定事实。' : '') },
              { role: 'user', content: JSON.stringify(auditInput) },
            ],
            validate(value) {
              ctx.runtime.validate('che.memory.dreaming.audit/v1', 'output', value);
              if (!objectAudit && value.decisions.some(d => d.action === 'hold')) throw issue('MEMORY_MODEL_REVIEW', 'dreaming.audit', 'held consolidation requires review or rerun');
              if (value.decisions.length !== items.length || new Set(value.decisions.map(d => d.id)).size !== items.length || value.decisions.some(d => d.id < 1 || d.id > items.length)) {
                throw issue('MEMORY_MODEL_FORMAT', 'dreaming.audit', 'every candidate needs one decision');
              }
              return value;
            },
          }, generate, ac);
          const decisions = new Map(verdict.decisions.map(d => [d.id, d.action]));
          if (!objectAudit && [...decisions.values()].includes('hold')) throw issue('MEMORY_MODEL_REVIEW', 'dreaming.audit', 'held consolidation requires review or rerun');
          if (objectAudit) {
            projection.payload.objectReview = {
              authority: 'model_review',
              decisions: items.map((item, i) => ({
                id: i + 1,
                action: blocked.has(i + 1) ? 'hold' : decisions.get(i + 1),
                reason: blocked.has(i + 1) ? 'prior original unavailable or truncated' : String(verdict.decisions.find(d => d.id === i + 1)?.reason ?? '').slice(0, 600),
                sourceRefs: [...new Map((item.sources ?? []).map(j => entries[j - 1]?.sourceRef).filter(Boolean).map(r => [JSON.stringify([r.sourceId, r.sourceVersion]), r])).values()],
              })),
            };
          }
          const count = extractedList.length;
          extractedList = extractedList.filter((_, i) => decisions.get(i + 1) === 'pass' && !blocked.has(i + 1)).map(row => objectAudit ? { ...row, identityReview: 'pass' } : row);
          proposedImpressions = proposedImpressions.filter((_, i) => decisions.get(count + i + 1) === 'pass');
        }

        // Gracefully de-conflict duplicate `revise` targeting the same prior object within one batch:
        // keep the latest row as `revise`, demote earlier intermediate duplicates to `create` instead of aborting the batch.
        const lastReviseIdxByPrior = new Map();
        for (let i = 0; i < extractedList.length; i++) {
          const obj = extractedList[i]?.object;
          if (obj?.op === 'revise' && Array.isArray(obj.prior) && Number.isSafeInteger(obj.prior[0])) {
            lastReviseIdxByPrior.set(obj.prior[0], i);
          }
        }
        for (let i = 0; i < extractedList.length; i++) {
          const obj = extractedList[i]?.object;
          if (obj?.op === 'revise' && Array.isArray(obj.prior) && Number.isSafeInteger(obj.prior[0]) && lastReviseIdxByPrior.get(obj.prior[0]) !== i) {
            extractedList[i] = { ...extractedList[i], object: { ...obj, op: 'create', prior: [] } };
          }
        }

        // D10 + D11: Compile objects and audit contract compliance so silent degradations are counted and exposed.
        memories = extractedList.map(row => {
          const compiledObject = compileObject(row, entries, priorMemories, { subjectId, scopeId });
          const auditResult = auditObjectContract(row, compiledObject);
          contractMetrics.total++;
          if (auditResult.structured) contractMetrics.structured++;
          if (auditResult.degraded) contractMetrics.degraded++;
          if (auditResult.missingObject) contractMetrics.missingObject++;
          if (auditResult.missingClaims) contractMetrics.missingClaims++;
          if (auditResult.invalidKind) contractMetrics.invalidKind++;
          if (auditResult.invalidStatus) contractMetrics.invalidStatus++;
          if (auditResult.invalidOp) contractMetrics.invalidOp++;
          if (auditResult.nonCreateMissingClaims) contractMetrics.nonCreateMissingClaims++;
          if (auditResult.opDowngraded) contractMetrics.opDowngraded++;

          return {
            text: row.text.trim(),
            levels: buildLevels(row.text),
            object: compiledObject,
            dates: [...new Set(row.dates ?? [])],
            sourceRefs: [...new Set(row.sources)].map(id => entries[id - 1].sourceRef),
            ...(row.supersedes?.length ? { priorSourceRefs: [...new Map(row.supersedes.flatMap(id => priorMemories[id - 1].memory.sourceRefs ?? []).map(ref => [JSON.stringify(ref), ref])).values()] } : {}),
            ...(row.supersedes?.length ? { supersedes: row.supersedes.map(id => priorMemories[id - 1].ref), replacementReason: row.reason } : {}),
            ...(row.reasoning ? { reasoning: { kind: row.reasoning.kind, priorRefs: row.reasoning.prior.map(id => priorMemories[id - 1].ref), explanation: row.reasoning.explanation, evidenceRefs: [...new Map(row.reasoning.prior.flatMap(id => priorMemories[id - 1].memory.sourceRefs ?? []).filter(ref => snapshot.trackSource?.(ref) === true).map(ref => [JSON.stringify(ref), ref])).values()] } } : {}),
          };
        });
        if (contractMetrics.degraded > 0) {
          console.warn(
            `[dreaming/contract] degraded=${contractMetrics.degraded}/${contractMetrics.total} missingObject=${contractMetrics.missingObject} missingClaims=${contractMetrics.missingClaims} invalidKind=${contractMetrics.invalidKind} invalidStatus=${contractMetrics.invalidStatus} opDowngraded=${contractMetrics.opDowngraded}`
          );
        }

        const oldByRef = new Map(priorMemories.map(p => [p.ref, p.memory]));
        supersededRefs = [...new Set(memories.flatMap(row => (row.supersedes ?? []).filter(ref => !oldByRef.get(ref)?.object?.id || (row.object?.operation === 'revise' && row.object.lineage.some(p => p.revision === ref && p.id === row.object.id)))))];
        impressionUpdates = proposedImpressions;
        projection.payload.impressionUpdates = impressionUpdates
          .filter(imp => ['peer_card', 'mental_model'].includes(imp.kind) && imp.sources?.length)
          .map(imp => ({
            kind: imp.kind,
            topic: imp.topic ?? 'general',
            observer: imp.observer ?? 'assistant',
            observed: imp.observed ?? subjectId,
            summary: imp.summary,
            sourceRefs: [...new Set(imp.sources)].map(id => entries[id - 1].sourceRef),
          }));
      }

      // If D02 char-budget slicing or D04 adaptive halving deferred entries, keep projection provenance
      // strictly scoped to processed entries and explicitly surface deferred items for the next batch.
      if (deferredEntries.length > 0) {
        const processedRecordRefs = [...entries, ...extraDeepEntries].map(e => e.recordRef).filter(Boolean);
        const processedSourceRefs = [...entries, ...extraDeepEntries].map(e => e.sourceRef).filter(Boolean);
        projection.derivedFrom = [...new Map(processedRecordRefs.map(r => [`${r.id}@${r.version}`, r])).values()];
        projection.sourceRefs = [...new Map(processedSourceRefs.map(r => [JSON.stringify([r.sourceId, r.sourceVersion]), r])).values()];
        projection.payload.deferredInputRefs = deferredEntries.map(e => ({
          recordRef: e.recordRef ?? null,
          sourceRef: e.sourceRef ?? null,
        }));
        projection.payload.batchControl = {
          maxBatchChars,
          processedCount: entries.length,
          deferredCount: deferredEntries.length,
          totalPlannedCount: allRawEntries.length,
          adaptiveSplitAttempts,
          morePending: true,
        };
      }

      // D07 + D08: Stamp effective original-source watermark onto L1 projection payload.
      const processedMaxSeq = deferredEntries.length > 0 ? maxSequenceOfRefs(projection.derivedFrom, ctx.store) : null;
      projection.payload.sourceThroughSequence = processedMaxSeq ?? plan.inputCut.throughSequence;
      projection.payload.contractMetrics = contractMetrics;
      projection.payload.memories = memories;
      if (supersededRefs.length) projection.payload.supersededRefs = supersededRefs;
      projection.processorVersion = `${spec.id}@${spec.version}`;
      return {
        projections: [projection],
        definitionRefs: [specRefOf(spec)],
        algorithmFingerprint: `${spec.id}@${spec.version}:${spec.contentHash}`,
        contractMetrics,
        ...(deferredEntries.length > 0 ? { deferredInputRefs: projection.payload.deferredInputRefs, morePending: true } : {}),
      };
    },
   });
  return buildProcessor({ impressionsStore, store, runtime });
}
