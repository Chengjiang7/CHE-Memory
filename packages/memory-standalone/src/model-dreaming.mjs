import {DREAMING_INSTRUCTIONS} from './runtime/dreaming-instructions.mjs';
import {buildLevels} from './cognition/summary-store.mjs';
import { definitionHash } from '../../memory-filestore/src/r31-domain.mjs';
import { specRefOf } from '../../memory-filestore/src/domain/definitions.mjs';
import { L1_SPEC, l1Deterministic } from '../../memory-filestore/src/maintenance/processors.mjs';
import { issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { MemoryRuntime } from './runtime/runtime.mjs';
import { termFrequencies } from '../../memory-filestore/src/index/tokenizer.mjs';

export { DREAMING_INSTRUCTIONS } from './runtime/dreaming-instructions.mjs';


const LOW_SURPRISAL_GREETING = /^(?:你好|您好|早安|晚安|嗨|哈喽|在吗|谢谢|好的|嗯嗯?|哈哈+|ok|hi|hello|thanks)[！!。.~～\s]*$/iu;
const HIGH_SURPRISAL_SIGNAL = /(?:喜欢|偏好|习惯|讨厌|约定|答应|计划|决定|改成|其实|纠正|不是|以前|现在|秘密|别告诉|提醒|到期|生日|工作|朋友|家人|同事)/u;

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
  throw issue('MEMORY_MODEL_FORMAT', 'memory.model', '记忆模型输出须为 JSON 对象');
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
  for (const entry of projections.values()) {
    const proj = entry?.projection;
    if (!proj || (subjectId && proj.subjectId !== subjectId) || (scopeId && proj.scopeId !== scopeId)) continue;
    for (const ref of proj.payload?.supersededRefs ?? []) dead.add(ref);
  }
  return dead;
}

function collectPriorMemories(snapshot, subjectId, scopeId, batchText = '', topK = 24) {
  const prior = [];
  const projections = snapshot?.state?.projections;
  if (!projections) return prior;
  const supersededSet = collectSupersededRefs(projections, subjectId, scopeId);
  const qTerms = new Set(termFrequencies(batchText).tf.keys());
  for (const [projId, entry] of projections.entries()) {
    const proj = entry?.projection;
    if (!proj || proj.subjectId !== subjectId || proj.scopeId !== scopeId) continue;
    const memories = proj.payload?.memories;
    if (!Array.isArray(memories)) continue;
    memories.forEach((mem, index) => {
      const ref = `${projId}:${index}`;
      if (mem?.superseded === true || supersededSet.has(ref)) return;
      let score = 0;
      if (qTerms.size) {
        const dTerms = termFrequencies(String(mem.text ?? '')).tf;
        for (const t of qTerms) if (dTerms.has(t)) score++;
      }
      prior.push({ ref, projId, index, memory: mem, _score: score });
    });
  }
  if (prior.length <= topK) return prior;
  const recent = prior.slice(-6);
  const recentSet = new Set(recent.map(x => x.ref));
  const relevant = prior
    .filter(x => !recentSet.has(x.ref))
    .sort((a, b) => b._score - a._score)
    .slice(0, Math.max(0, topK - recent.length));
  return [...relevant, ...recent];
}

/**
 * A model-backed L1 Dreaming processor that integrates:
 * - Honcho Surprisal filtering & Peer Card impressions
 * - EverOS cross-batch consolidation & superseding of stale notes
 * - Hindsight Mental Model updates
 */
export function createModelDreaming(generate, { impressionsStore, store, runtime = new MemoryRuntime(), mode: defaultMode = 'daily', deepRounds = 2, audit = false } = {}) {
  if(!Number.isSafeInteger(deepRounds)||deepRounds<1||deepRounds>6)throw issue('ADMISSION_REJECTED','dreaming','deepRounds must be 1..6');
  const { contentHash: previousHash, ...base } = L1_SPEC;
  const spec = { ...base, id: defaultMode==='deep'?'che.l1.deep-history-memory':'che.l1.history-memory', version: `3-${defaultMode==='deep'?'d'+deepRounds:'daily'}-a${audit?1:0}`,
    description: 'L1 discourse and source-grounded history memories with cross-batch consolidation',
    outputSchemaRef: 'che.memory.l1-history-memory/v1',
    budgetDefaults: { ...base.budgetDefaults, maxModelCalls: defaultMode==='deep'?deepRounds+1+(audit?1:0):1+(audit?1:0) } };
  spec.contentHash = definitionHash(spec);
  const buildProcessor = (ctx) => ({
    spec, level: 'L1',
    deepVariant(){return createModelDreaming(generate,{store:ctx.store,runtime:ctx.runtime,mode:'deep',deepRounds,audit});},
    forSession({ store: s, impressionsStore: imp, runtime: rt } = {}) {
      return buildProcessor({ store: s ?? ctx.store, impressionsStore: imp ?? ctx.impressionsStore, runtime:rt??ctx.runtime });
    },
    bindContext({ store: s, impressionsStore: imp } = {}) { if (s) ctx.store = s; if (imp) ctx.impressionsStore = imp; },
    async run({ plan, snapshot, level, mode = defaultMode }) {
      const local = await l1Deterministic.run({ plan, snapshot, level });
      const projection = local.projections[0];
      const rawEntries = [];
      for (const ref of plan.work.inputRefs) {
        const record = snapshot.record(ref);
        const body = snapshot.body(ref);
        if (record?.payload?.kind !== 'source' || !body?.length) continue;
        const binding = snapshot.binding(ref);
        rawEntries.push({
          speaker: record.payload.speakerId ?? 'unknown',
          time: binding?.occurredAt,
          timeZone: binding?.sourceTimeZone,
          text: body.toString('utf8'),
          sourceRef: record.payload.sourceRef,
        });
      }

      // Surprisal pre-filtering (keeps all entries if batch is small; drops pure greetings when large)
      const seenTerms = new Set();
      const scored = rawEntries.map(e => ({ ...e, surprisal: scoreSurprisal(e, seenTerms) }));
      const filtered = scored.length > 12 ? scored.filter(e => e.surprisal > 0) : scored;
      const entries = (filtered.length ? filtered : scored).map((e, i) => ({ ...e, index: i + 1 }));

      const { subjectId, scopeId } = plan.work;
      const batchText = entries.map(e => e.text).join(' ');
      const priorSnapshot=ctx.store?{state:{projections:new Map([...ctx.store.state.projections].filter(([,p])=>p.sequence<=plan.inputCut.throughSequence&&p.projection.subjectId===subjectId&&p.projection.scopeId===scopeId&&ctx.store.projectionFreshness(p)==='fresh'))}}:snapshot;
      const priorMemories = collectPriorMemories(priorSnapshot, subjectId, scopeId, batchText, 24);
      for(const prior of priorMemories)for(const ref of prior.memory.sourceRefs??[]) snapshot.trackSource?.(ref);
      const meter=ctx.runtime.budget('che.memory.dreaming/v3',{maxSteps:mode==='deep'?deepRounds+1:1});
      const checkpointKey=JSON.stringify([plan.work.inputRefs,plan.policyEpoch,subjectId,scopeId,mode]);

      let memories = [];
      let supersededRefs = [];
      let impressionUpdates = [];

      if (entries.length) {
        const transcript = () => entries.map(({ sourceRef, surprisal, recordRef, ...entry }) => entry);
        const existingForPrompt = priorMemories.map((p, idx) => ({
          existing_id: idx + 1,
          text: p.memory.text,
          dates: p.memory.dates ?? [],
        }));
        const userPayload = existingForPrompt.length
          ? { subject: subjectId, existing_memories: existingForPrompt, history: transcript() }
          : { subject: subjectId, history: transcript() };
        if(mode==='deep' && (snapshot.searchHistory||snapshot.openHistory)) {
          const keyOf=s=>JSON.stringify([s.sourceId,s.sourceVersion]);
          const seen=new Set(entries.map(e=>keyOf(e.sourceRef)));
          const usedQueries=new Set();
          for(let step=0;step<deepRounds;step++) {
            const planningInput={...userPayload,history:transcript()};
            ctx.runtime.validate('che.memory.dreaming.plan/v1','input',planningInput);
            const decision=await meter.call({checkpointKey:checkpointKey+`:plan:${step}`,subjectId,scopeId,sourceRefs:entries.map(e=>e.sourceRef),messages:[
              {role:'system',content:ctx.runtime.contract('che.memory.dreaming.plan/v1').instructions},
              {role:'user',content:JSON.stringify(planningInput)}
            ],validate(value){
              const normalized={queries:Array.isArray(value?.queries)?value.queries.filter(q=>typeof q==='string'&&q.trim()).map(q=>q.trim().slice(0,500)).slice(0,2):[],open_prior:Array.isArray(value?.open_prior)?value.open_prior.filter(id=>Number.isSafeInteger(id)&&id>=1&&id<=priorMemories.length).slice(0,3):[]};
              return ctx.runtime.validate('che.memory.dreaming.plan/v1','output',normalized);
            }},generate,ctx.runtime.contract('che.memory.dreaming.plan/v1'));
            if(!decision?.queries?.length&&!decision?.open_prior?.length)break;
            let added=0;const hits=[];
            for(const q of decision.queries??[])if(snapshot.searchHistory&&!usedQueries.has(q)){
              usedQueries.add(q);hits.push(...await ctx.runtime.tool('che.memory.dreaming.plan/v1','searchHistory',{query:q,limit:6},({query,limit})=>snapshot.searchHistory(query,limit)));
            }
            for(const id of decision.open_prior??[])if(snapshot.openHistory)for(const source of (priorMemories[id-1]?.memory?.sourceRefs??[]).slice(0,4)){
              if(seen.has(keyOf(source)))continue;
              const hit=await ctx.runtime.tool('che.memory.dreaming.plan/v1','openHistory',{source},({source})=>snapshot.openHistory(source));if(hit)hits.push(hit);
            }
            for(const hit of hits.slice(0,24)){
              const k=keyOf(hit.sourceRef);if(seen.has(k))continue;seen.add(k);
              entries.push({...hit,index:entries.length+1});added++;
              projection.sourceRefs.push(hit.sourceRef);
              if(hit.recordRef)projection.derivedFrom=[...projection.derivedFrom,hit.recordRef];
            }
            if(!added)break;
          }
          userPayload.history=transcript();
        }
        ctx.runtime.validate('che.memory.dreaming/v3','input',userPayload);
        const messages = [
          { role: 'system', content: ctx.runtime.contract('che.memory.dreaming/v3').instructions??DREAMING_INSTRUCTIONS },
          { role: 'user', content: JSON.stringify(userPayload) },
        ];

        const rawOutput = await meter.call({
          messages,checkpointKey:checkpointKey+":synthesis",
          subjectId,
          scopeId,
          sourceRefs: entries.map(entry => entry.sourceRef),
          validate(value) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
              throw issue('MEMORY_MODEL_FORMAT', 'memory.dreaming', '整理结果须为 JSON 对象');
            }
            const rawList = Array.isArray(value.memories) ? value.memories : [];
            const coerceEntry = v => {
              const n = typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : v;
              return Number.isInteger(n) && n >= 1 && n <= entries.length ? n : null;
            };
            const coercePrior = v => {
              const n = typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : v;
              return Number.isInteger(n) && n >= 1 && n <= priorMemories.length ? n : null;
            };
            const extracted = rawList
              .map(row => ({
                text: typeof row?.text === 'string' ? row.text.trim() : '',
                sources: (Array.isArray(row?.sources) ? row.sources : []).map(coerceEntry).filter(Number.isInteger),
                supersedes: Array.isArray(row?.supersedes)?row.supersedes.map(coercePrior):[],
                reason: typeof row?.reason==='string'?row.reason.trim():'',
                reasoning: row?.reasoning,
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
            const claimed=new Set();
            for(const row of extracted){
              if(row.supersedes.length&&(!row.reason||row.supersedes.some(id=>id===null||claimed.has(id))||new Set(row.supersedes).size!==row.supersedes.length))throw issue('MEMORY_MODEL_FORMAT','dreaming.supersedes','invalid or ambiguous successor mapping');
              for(const id of row.supersedes)claimed.add(id);
              if(row.reasoning!==undefined){const r=row.reasoning;if(!r||!['direct','deduction','induction'].includes(r.kind)||(r.kind!=='direct'&&typeof r.explanation==='string'&&!r.explanation.trim())||!Array.isArray(r.prior)||r.prior.some(id=>!Number.isSafeInteger(id)||id<1||id>priorMemories.length)||typeof r.explanation!=='string'||(r.kind==='induction'&&new Set(row.sources).size<2))throw issue('MEMORY_MODEL_FORMAT','dreaming.reasoning','invalid reasoning basis');}
            }
            const supersedes=[];
            const impressions = Array.isArray(value?.impressions)
              ? value.impressions.filter(imp => typeof imp?.summary === 'string' && imp.summary.trim()).map(imp=>({...imp,sources:(Array.isArray(imp.sources)?imp.sources:[]).map(coerceEntry).filter(Number.isInteger)})).filter(imp=>imp.sources.length)
              : [];
            ctx.runtime.validate('che.memory.dreaming/v3','output',{memories:extracted,supersedes,impressions});
            // Preserve backward compatibility when callers expect extracted array directly
            const result = extracted;
            result._supersedes = supersedes;
            result._impressions = impressions;
            return result;
          },
        }, generate);

        let extractedList = Array.isArray(rawOutput) ? rawOutput : (rawOutput?.memories ?? []);
        let proposedImpressions=rawOutput?._impressions??[];
        if(audit&&(extractedList.length||proposedImpressions.length)){
          const items=[...extractedList.map((row,i)=>({id:i+1,kind:'memory',...row})),...proposedImpressions.map((row,i)=>({id:extractedList.length+i+1,candidateKind:'impression',...row}))];
          const auditInput={history:transcript(),existing_memories:existingForPrompt,candidates:items};
          const ac=ctx.runtime.contract('che.memory.dreaming.audit/v1');
          const am=ctx.runtime.budget('che.memory.dreaming.audit/v1');
          const verdict=await am.call({checkpointKey:checkpointKey+':audit',subjectId,scopeId,messages:[{role:'system',content:ac.instructions},{role:'user',content:JSON.stringify(auditInput)}],validate(value){ctx.runtime.validate('che.memory.dreaming.audit/v1','output',value);if(value.decisions.some(d=>d.action==='hold'))throw issue('MEMORY_MODEL_REVIEW','dreaming.audit','held consolidation requires review or rerun');if(value.decisions.length!==items.length||new Set(value.decisions.map(d=>d.id)).size!==items.length||value.decisions.some(d=>d.id<1||d.id>items.length))throw issue('MEMORY_MODEL_FORMAT','dreaming.audit','every candidate needs one decision');return value;}},generate,ac);
          const decisions=new Map(verdict.decisions.map(d=>[d.id,d.action]));
          if([...decisions.values()].includes('hold'))throw issue('MEMORY_MODEL_REVIEW','dreaming.audit','held consolidation requires review or rerun');
          const count=extractedList.length;
          extractedList=extractedList.filter((_,i)=>decisions.get(i+1)==='pass');
          proposedImpressions=proposedImpressions.filter((_,i)=>decisions.get(count+i+1)==='pass');
        }
        memories = extractedList.map(row => ({
          text: row.text.trim(),levels:buildLevels(row.text),
          dates: [...new Set(row.dates ?? [])],
          sourceRefs: [...new Set(row.sources)].map(id => entries[id - 1].sourceRef),
          ...(row.supersedes?.length?{supersedes:row.supersedes.map(id=>priorMemories[id-1].ref),replacementReason:row.reason}:{}),
          ...(row.reasoning?{reasoning:{kind:row.reasoning.kind,priorRefs:row.reasoning.prior.map(id=>priorMemories[id-1].ref),explanation:row.reasoning.explanation,evidenceRefs:[...new Map(row.reasoning.prior.flatMap(id=>priorMemories[id-1].memory.sourceRefs??[]).filter(ref=>snapshot.trackSource?.(ref)===true).map(ref=>[JSON.stringify(ref),ref])).values()]}}:{}),
        }));

        supersededRefs=[...new Set(memories.flatMap(row=>row.supersedes??[]))];
        impressionUpdates=proposedImpressions;
        projection.payload.impressionUpdates = impressionUpdates.filter(imp=>['peer_card','mental_model'].includes(imp.kind)&&imp.sources?.length).map(imp=>({
          kind:imp.kind,topic:imp.topic??'general',observer:imp.observer??'assistant',observed:imp.observed??subjectId,summary:imp.summary,
          sourceRefs:[...new Set(imp.sources)].map(id=>entries[id-1].sourceRef)
        }));
      }

      projection.payload.memories = memories;
      if (supersededRefs.length) projection.payload.supersededRefs = supersededRefs;
      projection.processorVersion = `${spec.id}@${spec.version}`;
      return {
        projections: [projection],
        definitionRefs: [specRefOf(spec)],
        algorithmFingerprint: `${spec.id}@${spec.version}:${spec.contentHash}`,
      };
    },
   });
  return buildProcessor({ impressionsStore, store, runtime });
}
