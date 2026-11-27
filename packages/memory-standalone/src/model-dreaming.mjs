import { definitionHash } from '../../memory-filestore/src/r31-domain.mjs';
import { specRefOf } from '../../memory-filestore/src/domain/definitions.mjs';
import { L1_SPEC, l1Deterministic } from '../../memory-filestore/src/maintenance/processors.mjs';
import { issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { termFrequencies } from '../../memory-filestore/src/index/tokenizer.mjs';

const instructions = '你是长期聊天记忆系统的历史整理模块（Dreaming）。输入包含两类材料：1) existing_memories（之前已整理出的记忆编号与内容）；2) history（本批新增的真实对话历史）。请结合已有记忆进行跨批演绎、归纳、去重与状态演化：提炼有条件的偏好、人物关系、约定、事件时间线、变更和纠错、隐私边界、未完成的事。用原语言中的关键名词与常见别称表述。若新历史更新、更正或合并了 existing_memories 中的某条旧记忆，请在 supersedes 中列出被取代的旧记忆编号，并在 memories 中写入合并后的最新版。每条新记忆必须附支撑它的本批材料编号 sources，具体到期或约定日期填 dates（YYYY-MM-DD）。材料里出现过的精确日期（如 2024-03-15 或明确换算后的公历日）必须原样保留在 dates 中，并在 text 里带出该日期或可定位到该日期的时间锚点，不得用“前段时间/最近”之类模糊说法替换。可选在 impressions 中输出主体印象（peer_card）或专题认知（mental_model）更新并附 sources。以纯 JSON 对象返回，格式 {"memories":[{"text":"简洁的记忆内容","sources":[1,2],"dates":[],"supersedes":[]}],"supersedes":[],"impressions":[{"kind":"peer_card","topic":"general","summary":"...","sources":[1]}]}。确实没有可用内容时返回 {"memories":[],"supersedes":[],"impressions":[]}。';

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
export function createModelDreaming(generate, { impressionsStore, store } = {}) {
  const { contentHash: previousHash, ...base } = L1_SPEC;
  const spec = { ...base, id: 'che.l1.history-memory', version: '1',
    description: 'L1 discourse and source-grounded history memories with cross-batch consolidation',
    outputSchemaRef: 'che.memory.l1-history-memory/v1',
    budgetDefaults: { ...base.budgetDefaults, maxModelCalls: 1 } };
  spec.contentHash = definitionHash(spec);
  const buildProcessor = (ctx) => ({
    spec, level: 'L1',
    forSession({ store: s, impressionsStore: imp } = {}) {
      return buildProcessor({ store: s ?? ctx.store, impressionsStore: imp ?? ctx.impressionsStore });
    },
    bindContext({ store: s, impressionsStore: imp } = {}) { if (s) ctx.store = s; if (imp) ctx.impressionsStore = imp; },
    async run({ plan, snapshot, level }) {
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
      const priorMemories = collectPriorMemories(ctx.store ? { state: ctx.store.state } : snapshot, subjectId, scopeId, batchText, 24);

      let memories = [];
      let supersededRefs = [];
      let impressionUpdates = [];

      if (entries.length) {
        const transcript = entries.map(({ sourceRef, surprisal, ...entry }) => entry);
        const existingForPrompt = priorMemories.map((p, idx) => ({
          existing_id: idx + 1,
          text: p.memory.text,
          dates: p.memory.dates ?? [],
        }));
        const userPayload = existingForPrompt.length
          ? { subject: subjectId, existing_memories: existingForPrompt, history: transcript }
          : { subject: subjectId, history: transcript };
        const messages = [
          { role: 'system', content: instructions },
          { role: 'user', content: JSON.stringify(userPayload) },
        ];

        const rawOutput = await generate({
          messages,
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
                supersedes: (Array.isArray(row?.supersedes) ? row.supersedes : []).map(coercePrior).filter(Number.isInteger),
                dates: Array.isArray(row?.dates)
                  ? row.dates.filter(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
                  : [],
              }))
              .filter(row => row.text && row.sources.length);
            if (rawList.length !== extracted.length) {
              console.warn(`[sanitize] dreaming: 丢弃 ${rawList.length - extracted.length}/${rawList.length} 条非法记忆`);
            }
            const supersedes = Array.isArray(value.supersedes)
              ? value.supersedes.map(coercePrior).filter(Number.isInteger)
              : [];
            const impressions = Array.isArray(value?.impressions)
              ? value.impressions
                  .filter(imp => typeof imp?.summary === 'string' && imp.summary.trim())
                  .map(imp => ({ ...imp, sources: (Array.isArray(imp.sources) ? imp.sources : []).map(coerceEntry).filter(Number.isInteger) }))
              : [];
            // Preserve backward compatibility when callers expect extracted array directly
            const result = extracted;
            result._supersedes = supersedes;
            result._impressions = impressions;
            return result;
          },
        });

        const dedupeRefs = refs => [...new Map(refs.filter(Boolean).map(r => [JSON.stringify([r.sourceId, r.sourceVersion]), r])).values()];
        const supIds = [...new Set([
          ...(rawOutput?._supersedes ?? []),
          ...((Array.isArray(rawOutput) ? rawOutput : []).flatMap(r => r?.supersedes ?? [])),
        ])];
        const batchInheritedRefs = [];
        for (const id of supIds) {
          const target = priorMemories[id - 1];
          if (target) {
            target.memory.superseded = true;
            supersededRefs.push(target.ref);
            batchInheritedRefs.push(...(target.memory.sourceRefs ?? []));
          }
        }

        const extractedList = Array.isArray(rawOutput) ? rawOutput : (rawOutput?.memories ?? []);
        memories = extractedList.map(row => {
          const currentRefs = [...new Set(row.sources)].map(id => entries[id - 1].sourceRef);
          const specificSup = (row.supersedes ?? [])
            .map(id => priorMemories[id - 1])
            .filter(Boolean)
            .flatMap(t => t.memory.sourceRefs ?? []);
          const inherited = specificSup.length ? specificSup : batchInheritedRefs;
          return {
            text: row.text.trim(),
            dates: [...new Set(row.dates ?? [])],
            sourceRefs: dedupeRefs([...inherited.slice(0, 6), ...currentRefs]),
          };
        });

        impressionUpdates = rawOutput?._impressions ?? [];
        if (ctx.impressionsStore && impressionUpdates.length) {
          const fallbackRefs = dedupeRefs(memories.flatMap(m => m.sourceRefs ?? []));
          for (const imp of impressionUpdates) {
            const impRefs = (imp.sources ?? []).length
              ? dedupeRefs(imp.sources.map(id => entries[id - 1]?.sourceRef))
              : (fallbackRefs.length ? fallbackRefs : dedupeRefs(entries.map(e => e.sourceRef)));
            await ctx.impressionsStore.upsert(scopeId, {
              kind: ['peer_card', 'mental_model', 'self_block'].includes(imp.kind) ? imp.kind : 'peer_card',
              topic: imp.topic ?? 'general',
              observer: imp.observer ?? 'assistant',
              observed: imp.observed ?? subjectId,
              summary: imp.summary,
              sourceRefs: impRefs,
            }).catch(() => {});
          }
        }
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
  return buildProcessor({ impressionsStore, store });
}
