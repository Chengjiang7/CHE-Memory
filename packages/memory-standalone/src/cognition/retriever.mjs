import { refKey } from '../../../memory-filestore/src/storage/ledger.mjs';
import { LexicalIndex } from '../../../memory-filestore/src/index/lexical.mjs';
import { termFrequencies } from '../../../memory-filestore/src/index/tokenizer.mjs';
import { parseMemoryJson, collectSupersededRefs } from '../model-dreaming.mjs';
import { StateGraph, END } from '../runtime/graph.mjs';
import { RETRIEVAL_SYSTEM_PROMPT, PromptRegistry } from '../runtime/prompts.mjs';
import { reconstructMemory, KIND_LABELS } from './reconstructor.mjs';

export { RETRIEVAL_SYSTEM_PROMPT, PromptRegistry };

/**
 * General-purpose Chinese linguistic lexicon for schedule, commitment, and reminder intents.
 * Domain-agnostic and customizable via retriever options.
 */
export const DEFAULT_REMINDER_LEXICON = [
  '约好', '约定', '约了', '约见', '预约', '答应', '说好',
  '提醒', '记得', '别忘', '到期', '截止', 'ddl',
  '打算', '计划', '安排', '准备', '要去', '得去', '要办', '要交', '要开', '要考', '要见',
  '生日', '纪念日', '复查', '体检', '面试', '考试', '出差', '值班', '出发', '开会', '聚餐', '聚会', '小聚',
];

const EXPLICIT_QUESTION_RE = /[？?]|(?:吗|呢|什么|啥|哪|几|谁|多少|是不是|有没有|记得|上次|之前|当时|说过)/u;
const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];
const ONE_DAY_MS = 24 * 3600 * 1000;

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildReminderRegex(lexicon = DEFAULT_REMINDER_LEXICON) {
  const list = Array.isArray(lexicon) && lexicon.length ? lexicon : DEFAULT_REMINDER_LEXICON;
  return new RegExp(`(?:${list.map(escapeRegex).join('|')})`, 'iu');
}

function toCnDayKey(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function cnDayDiff(nowMs, occMs) {
  const dNow = Date.parse(`${toCnDayKey(nowMs)}T00:00:00Z`);
  const dOcc = Date.parse(`${toCnDayKey(occMs)}T00:00:00Z`);
  return Math.round((dNow - dOcc) / ONE_DAY_MS);
}

/**
 * 0-LLM temporal & schedule anchor matcher.
 * Supports:
 *  - Exact date match (YYYY-MM-DD, MM-DD, M月D日/号)
 *  - Weekday match within 14 days with negative lookbehind (?<!上) + reminder intent cue
 *  - Relative date match: yesterday + 明天/明早/明晚, 2 days ago + 后天, 4-12 days ago + 下周X/下星期X/下礼拜X
 */
export function matchesDueAnchor(text, nowMs, occMs, { reminderRegex, exactDateTokens, wdChar } = {}) {
  if (!text || !Number.isFinite(nowMs)) return false;
  if (exactDateTokens?.some(tok => tok && text.includes(tok))) return true;
  if (!Number.isFinite(occMs) || occMs > nowMs) return false;
  const diffDays = cnDayDiff(nowMs, occMs);
  if (diffDays < 0 || diffDays > 14) return false;

  const hasCue = reminderRegex ? reminderRegex.test(text) : true;

  // Relative date cues: yesterday -> 明天/明早/明晚; 2 days ago -> 后天
  if (diffDays === 1 && /(?:明天|明早|明晚|明日)/u.test(text) && hasCue) return true;
  if (diffDays === 2 && /(?:后天|後天)/u.test(text) && hasCue) return true;

  // Next-week weekday cue: 4..12 days ago + 下周X / 下星期X / 下礼拜X
  if (wdChar && diffDays >= 4 && diffDays <= 12) {
    const nextWdRe = new RegExp(`下(?:周|星期|礼拜)${wdChar}`, 'u');
    if (nextWdRe.test(text) && hasCue) return true;
  }

  // Same-window weekday cue (excluding "上周X" / "上星期X" / "上礼拜X")
  if (wdChar && diffDays >= 1 && diffDays <= 14) {
    const wdRe = new RegExp(`(?<!上)(?:周|星期|礼拜)${wdChar}`, 'u');
    if (wdRe.test(text) && hasCue) return true;
  }

  return false;
}

const sourceKey = ref => JSON.stringify([ref.sourceId, ref.sourceVersion]);

function evidenceError(message) {
  return Object.assign(new Error(message), { code: 'HISTORY_LEAK' });
}

function extractSourceKey(b) {
  if (b.sourceKey) return b.sourceKey;
  if (b.identity?.sourceKey) return b.identity.sourceKey;
  if (typeof b.source?.sourceId === 'string' && b.source.sourceId.startsWith('che-source:')) {
    try { return JSON.parse(b.source.sourceId.slice('che-source:'.length))[3]; } catch {}
  }
  return undefined;
}

/**
 * M05 Memory Retrieval (Plugin-native).
 * Houses incremental source cache (O(delta) for 7000+ turns), projectionIndex (Dreaming BM25),
 * notesByDate (due-date recall), subject impressions lookup, and a LangGraph-style StateGraph
 * multi-round autonomous retrieval loop.
 */
export class MemoryRetriever {
  constructor(session, store, { impressions, auth, reminderLexicon, retrievalPrompt } = {}) {
    this.session = session;
    this.store = store;
    this.impressions = impressions;
    this.auth = auth;
    this.reminderRegex = buildReminderRegex(reminderLexicon);
    this.retrievalPrompt = retrievalPrompt || RETRIEVAL_SYSTEM_PROMPT;
    this.notes = new Map();
    this.projectionIndex = new LexicalIndex('', 1);
    this.indexedProjections = new Set();
    this.notesByDate = new Map();

    // Incremental source caches (avoids O(N) full scan on 7000+ turn histories)
    this._cachedSources = new Map();      // store map key -> cached entry
    this._byScopeTurnKey = new Map();     // `${scopeId}::${sk}` -> cached entry
    this._byScopeSourceId = new Map();    // `${scopeId}::${sourceId}` -> cached entry
    this._byScopeList = new Map();        // scopeId -> Map(key -> cached entry)
  }

  /**
   * Incrementally synchronize source metadata caches with store.state.sources.
   * Only processes newly added or newly deleted bindings -> <1ms per retrieve at 7000+ turns.
   */
  _syncSourceCache() {
    const sourcesMap = this.store.state.sources;
    for (const [k, b] of sourcesMap.entries()) {
      const prev = this._cachedSources.get(k);
      if (prev && prev.binding === b && prev.deleted === Boolean(b.deletedBy)) continue;
      if (prev) {
        this._byScopeTurnKey.delete(`${prev.scopeId}::${prev.sk}`);
        if (prev.sourceId) this._byScopeSourceId.delete(`${prev.scopeId}::${prev.sourceId}`);
        this._byScopeList.get(prev.scopeId)?.delete(k);
      }
      if (b.deletedBy) {
        this._cachedSources.set(k, { binding: b, deleted: true, scopeId: b.scopeId, sk: '' });
        continue;
      }
      const sk = extractSourceKey(b);
      if (!sk) {
        this._cachedSources.set(k, { binding: b, deleted: false, scopeId: b.scopeId, sk: '' });
        continue;
      }
      const m = sk.match(/^(.*\/)(\d+)\/(user|assistant)$/);
      const entry = {
        binding: b,
        deleted: false,
        scopeId: b.scopeId,
        sk,
        sourceId: b.source?.sourceId ?? '',
        prefix: m ? m[1] : null,
        turnStr: m ? m[2] : null,
        role: m ? m[3] : null,
      };
      this._cachedSources.set(k, entry);
      this._byScopeTurnKey.set(`${b.scopeId}::${sk}`, entry);
      if (entry.sourceId) this._byScopeSourceId.set(`${b.scopeId}::${entry.sourceId}`, entry);
      if (!this._byScopeList.has(b.scopeId)) this._byScopeList.set(b.scopeId, new Map());
      this._byScopeList.get(b.scopeId).set(k, entry);
    }
  }

  cite(refs, { sourceCatalog, visibility } = {}) {
    const sources = [...new Map(refs.filter(Boolean).map(ref => [sourceKey(ref), ref])).values()];
    if (sourceCatalog && visibility) {
      return sources.map(ref => {
        const source = sourceCatalog.get(sourceKey(ref));
        if (!source) throw evidenceError('检索结果引用了当前回放中未登记的来源版本');
        if (!visibility.allowedScopes.has(source.scopeId) || source.turn > visibility.visibleUntil || Date.parse(source.time) > Date.parse(visibility.now))
          throw evidenceError(`来源第 ${source.turn} 轮或所属会话超出当前题的可见历史`);
        return { ...source, ...(ref.selector ? { selector: ref.selector } : {}) };
      }).sort((a, b) => a.turn - b.turn || a.role.localeCompare(b.role));
    }
    this._syncSourceCache();
    const allowedScopes = visibility?.allowedScopes ?? (this.auth ? new Set(this.auth.scopes) : null);
    const byKey = new Map();
    for (const b of this.store.state.sources.values()) {
      if (allowedScopes && !allowedScopes.has(b.scopeId)) continue;
      byKey.set(sourceKey(b.source), b);
    }
    return sources
      .map(ref => {
        const b = byKey.get(sourceKey(ref));
        if (allowedScopes && !b) return null;
        return {
          sourceId: ref.sourceId,
          sourceVersion: ref.sourceVersion,
          scopeId: b?.scopeId,
          time: b?.occurredAt ?? b?.receivedAt,
          role: b?.identity?.speakerId ?? 'unknown',
          ...(ref.selector ? { selector: ref.selector } : {}),
        };
      })
      .filter(Boolean);
  }

  sourceRefs(ref, seen = new Set()) {
    const key = refKey(ref);
    if (seen.has(key)) return [];
    seen.add(key);
    const { records, relations } = this.store.state;
    const record = records.get(key);
    if (record) return record.sourceRefs ?? [];
    const relation = relations.get(key);
    if (!relation) return [];
    const endpoints = Object.values(relation.roles ?? {}).flatMap(role => Array.isArray(role) ? role : [role]);
    return [...(relation.evidenceRefs ?? []), ...endpoints.filter(x => typeof x === 'object' && x?.id).flatMap(x => this.sourceRefs(x, seen))];
  }

  findDreamingNotes(projectionIds, query, day, limit = 16) {
    const activeProj = new Set(projectionIds);
    const partitions = new Set();
    const visibleProjections = new Map(projectionIds.map(id => [id, this.store.state.projections.get(id)]).filter(([, v]) => !!v));
    const supersededSet = collectSupersededRefs(visibleProjections);
    for (const id of projectionIds) {
      const projection = this.store.state.projections.get(id)?.projection;
      const memories = projection?.payload?.memories;
      if (!memories?.length) continue;
      partitions.add(projection.scopeId);
      if (this.indexedProjections.has(id)) continue;
      this.indexedProjections.add(id);
      memories.forEach((memory, index) => {
        const key = id + ':' + index;
        if (memory.superseded === true || supersededSet.has(key)) return;
        this.notes.set(key, { projectionId: id, memory });
        const { tf, length } = termFrequencies(memory.text);
        this.projectionIndex.addDoc(key, projection.scopeId, tf, length);
        for (const date of memory.dates ?? []) {
          if (!this.notesByDate.has(date)) this.notesByDate.set(date, []);
          this.notesByDate.get(date).push(key);
        }
      });
    }
    const eligible = key => {
      const entry = this.notes.get(key);
      return !!entry && activeProj.has(entry.projectionId) && entry.memory.superseded !== true && !supersededSet.has(key);
    };
    const due = day ? (this.notesByDate.get(day) ?? []).filter(eligible) : [];
    const matched = partitions.size
      ? this.projectionIndex.search([...partitions], query, { limit, eligible }).hits
      : [];
    return [...new Set([...due, ...matched.map(hit => hit.refKey)])]
      .slice(0, limit)
      .map(key => this.notes.get(key).memory);
  }

  async collectCandidates(query, {
    now,
    scopeId,
    baseScope = scopeId,
    candidatesLimit = 16,
    rawOnly = false,
    sourceCatalog,
    visibility,
    authorizedScopes,
  }) {
    const allowedScopes = visibility?.allowedScopes ?? authorizedScopes ?? (this.auth ? new Set(this.auth.scopes) : null);
    if (allowedScopes && !allowedScopes.has(scopeId)) {
      throw Object.assign(new Error(`scope ${scopeId} is not authorized`), { code: 'SCOPE_MISMATCH', phase: 'retrieve.scope' });
    }
    if (allowedScopes && !allowedScopes.has(baseScope)) {
      throw Object.assign(new Error(`baseScope ${baseScope} is not authorized`), { code: 'SCOPE_MISMATCH', phase: 'retrieve.scope' });
    }
    const effectiveVisibility = allowedScopes
      ? { ...(visibility ?? {}), allowedScopes }
      : visibility;
    const view = await this.session.recall({
      rawQuestion: query,
      answerSlots: [],
      hardConstraints: rawOnly ? ['kind:source'] : [],
      softClues: [],
      claimedPremises: [],
      intent: rawOnly ? 'mixed' : 'relational',
      ...(now ? { validAt: now } : {}),
      ...(scopeId === baseScope ? {} : { additionalScopeIds: [baseScope] }),
      budget: {
        maxTokens: Number.MAX_SAFE_INTEGER,
        maxCandidates: candidatesLimit,
        graphVisits: rawOnly ? 0 : candidatesLimit,
        deadlineMs: 30000,
      },
    }, { scopeId });

    const candidates = [];
    for (const fragment of view.fragments) {
      const record = this.store.state.records.get(refKey(fragment.memoryRef));
      const kind = record?.payload.kind === 'source' ? 'raw' : 'record';
      const refs = [...(fragment.sourceRefs ?? []), ...(kind === 'record' ? this.sourceRefs(fragment.memoryRef) : [])];
      const sources = this.cite(refs, { sourceCatalog, visibility: effectiveVisibility });
      if (!sources.length) continue;
      if (visibility?.recentTurns && kind === 'raw' && sources.every(s => visibility.recentTurns.has(s.turn) && s.scopeId === scopeId))
        continue;
      const args = record?.payload?.expression?.arguments;
      candidates.push({
        kind,
        text: fragment.content.text,
        sources,
        status: fragment.limitations,
        world: fragment.world,
        valid: fragment.valid,
        role: fragment.role,
        ...(args?.observer?.value ? { observer: args.observer.value } : {}),
        ...(args?.observed?.value ? { observed: args.observed.value } : {}),
      });
    }

    // Sync incremental source cache (O(delta))
    this._syncSourceCache();
    const activeScopes = (scopeId === baseScope ? [scopeId] : [scopeId, baseScope]).filter(sc => !allowedScopes || allowedScopes.has(sc));

    // Sibling Turn Expansion using O(1) incremental lookup
    const existingRawKeys = new Set(candidates.filter(c => c.kind === 'raw').flatMap(c => (c.sources ?? []).map(s => `${s.scopeId}::${s.turn ?? s.sourceId}::${s.role}`)));
    const siblings = [];
    for (const cand of candidates) {
      if (cand.kind !== 'raw') continue;
      for (const ref of cand.sources ?? []) {
        let matched = ref.sourceId ? this._byScopeSourceId.get(`${ref.scopeId}::${ref.sourceId}`) : null;
        if (!matched && Number.isInteger(ref.turn) && ref.role) {
          const scopeEntries = this._byScopeList.get(ref.scopeId);
          if (scopeEntries) {
            const suffix = `/${ref.turn}/${ref.role}`;
            for (const item of scopeEntries.values()) {
              if (item.sk.endsWith(suffix)) { matched = item; break; }
            }
          }
        }
        if (!matched || !matched.prefix || !matched.turnStr || !matched.role) continue;
        const otherRole = matched.role === 'user' ? 'assistant' : 'user';
        const sibEntry = this._byScopeTurnKey.get(`${matched.scopeId}::${matched.prefix}${matched.turnStr}/${otherRole}`);
        const sibBinding = sibEntry?.binding;
        if (!sibBinding) continue;
        const body = this.store.state.bodies.get(refKey(sibBinding.result.ref));
        if (!body?.length) continue;
        let sibSources = [];
        try {
          sibSources = this.cite([sibBinding.source], { sourceCatalog, visibility: effectiveVisibility });
        } catch {
          continue;
        }
        if (!sibSources.length) continue;
        const dedupeId = `${sibSources[0].scopeId}::${sibSources[0].turn ?? sibSources[0].sourceId}::${sibSources[0].role}`;
        if (existingRawKeys.has(dedupeId)) continue;
        if (visibility?.recentTurns && sibSources.every(s => visibility.recentTurns.has(s.turn) && s.scopeId === scopeId)) continue;
        existingRawKeys.add(dedupeId);
        siblings.push({
          kind: 'raw',
          text: body.toString('utf8'),
          sources: sibSources,
          status: [],
          world: 'reported',
          valid: {},
          role: 'sibling_turn',
        });
      }
    }
    if (siblings.length) candidates.push(...siblings);

    // 0-LLM temporal anchors (24h recent_anchor + exact/weekday/relative-date due_anchor)
    // Appended AFTER primary candidates so they never displace semantic/lexical recall hits.
    if (typeof now === 'string' && now.length >= 10) {
      const nowMs = Date.parse(now);
      const day = now.slice(0, 10);
      const mDate = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const monthNum = mDate ? Number(mDate[2]) : null;
      const dayNum = mDate ? Number(mDate[3]) : null;
      const mdShort = mDate ? `${mDate[2]}-${mDate[3]}` : '';
      const exactDateTokens = [
        day,
        mdShort,
        ...(monthNum && dayNum ? [`${monthNum}月${dayNum}日`, `${monthNum}月${dayNum}号`] : []),
      ].filter(Boolean);
      const tzDate = Number.isFinite(nowMs) ? new Date(nowMs + 8 * 3600 * 1000) : null;
      const wdChar = tzDate ? WEEKDAY_NAMES[tzDate.getUTCDay()] : '';

      const recentEligible = [];
      const dueEligible = [];
      for (const sc of activeScopes) {
        const scopeEntries = this._byScopeList.get(sc);
        if (!scopeEntries) continue;
        for (const { binding: b } of scopeEntries.values()) {
          const body = this.store.state.bodies.get(refKey(b.result.ref));
          if (!body?.length) continue;
          let srcs = [];
          try { srcs = this.cite([b.source], { sourceCatalog, visibility: effectiveVisibility }); } catch { continue; }
          if (!srcs.length) continue;
          const dedupeId = `${srcs[0].scopeId}::${srcs[0].turn ?? srcs[0].sourceId}::${srcs[0].role}`;
          if (existingRawKeys.has(dedupeId)) continue;
          if (visibility?.recentTurns && srcs.every(s => visibility.recentTurns.has(s.turn) && s.scopeId === scopeId)) continue;

          const text = body.toString('utf8');
          const occ = srcs[0].time ?? b.occurredAt;
          const occMs = typeof occ === 'string' ? Date.parse(occ) : NaN;
          const turnNum = Number.isInteger(srcs[0].turn) ? srcs[0].turn : 0;

          if (Number.isFinite(nowMs) && Number.isFinite(occMs) && occMs <= nowMs && (nowMs - occMs) <= ONE_DAY_MS) {
            recentEligible.push({ dedupeId, text, srcs, turnNum, occMs });
          }

          if (matchesDueAnchor(text, nowMs, occMs, { reminderRegex: this.reminderRegex, exactDateTokens, wdChar })) {
            dueEligible.push({ dedupeId, text, srcs, turnNum, occMs: Number.isFinite(occMs) ? occMs : 0 });
          }
        }
      }

      recentEligible.sort((a, b) => b.occMs - a.occMs || b.turnNum - a.turnNum);
      for (const item of recentEligible.slice(0, 2)) {
        if (existingRawKeys.has(item.dedupeId)) continue;
        existingRawKeys.add(item.dedupeId);
        candidates.push({
          kind: 'raw',
          text: item.text,
          sources: item.srcs,
          status: [],
          world: 'reported',
          valid: {},
          role: 'recent_anchor',
        });
      }

      dueEligible.sort((a, b) => b.turnNum - a.turnNum || b.occMs - a.occMs);
      for (const item of dueEligible.slice(0, 3)) {
        if (existingRawKeys.has(item.dedupeId)) continue;
        existingRawKeys.add(item.dedupeId);
        candidates.push({
          kind: 'raw',
          text: item.text,
          sources: item.srcs,
          status: [],
          world: 'reported',
          valid: {},
          role: 'due_anchor',
        });
      }
    }

    if (!rawOnly) {
      const day = typeof now === 'string' ? now.slice(0, 10) : undefined;
      for (const note of this.findDreamingNotes(view.currentSynthesisRefs ?? [], query, day, candidatesLimit)) {
        const sources = this.cite(note.sourceRefs ?? [], { sourceCatalog, visibility: effectiveVisibility });
        if (sources.length) {
          candidates.push({
            kind: note.kind === 'mental_model' ? 'mental_model' : 'dreaming',
            text: note.text,
            sources,
            dates: note.dates,
          });
        }
      }

      if (this.impressions && (!allowedScopes || allowedScopes.has(scopeId))) {
        const cards = await this.impressions.query(scopeId, query, 3).catch(() => []);
        for (const card of cards) {
          let sources = [];
          if (sourceCatalog && visibility) {
            if (!card.sourceRefs?.length) continue;
            try { sources = this.cite(card.sourceRefs, { sourceCatalog, visibility: effectiveVisibility }); }
            catch { continue; }
            if (!sources.length) continue;
          } else if (card.sourceRefs?.length) {
            sources = this.cite(card.sourceRefs, { visibility: effectiveVisibility });
            if (allowedScopes && !sources.length) continue;
          }
          candidates.push({
            kind: card.kind === 'mental_model' ? 'mental_model' : 'impression',
            text: card.summary,
            sources,
            observer: card.observer,
            observed: card.observed,
          });
        }
      }
    }

    return { candidates, assessment: view.assessment.status };
  }

  async retrieve({
    question,
    now,
    scopeId,
    baseScope = scopeId,
    candidatesLimit = 16,
    rawOnly = false,
    recent = [],
    chat,
    trace = {},
    sourceCatalog,
    visibility,
    authorizedScopes,
    maxRounds = 2,
    tokenBudget = 64000,
    autoFastPath = false,
    includeSynthesis = false,
    level = 'L1',
    maxBytes = 24000,
    checkpointer,
    threadId,
    signal,
  }) {
    const dedupeKey = entry => JSON.stringify([
      entry.kind,
      entry.text,
      (entry.sources ?? []).map(s => [s.scopeId, s.turn ?? s.sourceId, s.role]),
    ]);

    const qText = String(question ?? '');
    const qTerms = [...termFrequencies(qText).tf.keys()];
    const hasExplicitQuestion = EXPLICIT_QUESTION_RE.test(qText);
    const overlapOf = text => {
      if (!qTerms.length) return 0;
      const dTerms = termFrequencies(String(text ?? '')).tf;
      let hit = 0;
      for (const t of qTerms) if (dTerms.has(t)) hit++;
      return hit / qTerms.length;
    };

    const runCollect = async (collected, query) => {
      const res = await this.collectCandidates(query, {
        now, scopeId, baseScope, candidatesLimit, rawOnly, sourceCatalog, visibility, authorizedScopes,
      });
      res.candidates.forEach((entry, rank) => {
        const k = dedupeKey(entry);
        const recencyBonus = entry.role === 'due_anchor' ? 0.0025 : (entry.role === 'recent_anchor' ? 0.0015 : 0);
        const rrf = 1 / (60 + rank + 1) + recencyBonus;
        const ov = overlapOf(entry.text);
        const prev = collected.get(k);
        if (prev) {
          prev._rrf = (prev._rrf ?? 0) + rrf;
          prev._overlap = Math.max(prev._overlap ?? 0, ov);
        } else {
          collected.set(k, { ...entry, _rrf: rrf, _overlap: ov });
        }
      });
      return res.assessment;
    };

    const callDecide = async (candidates, allowSearch, round) => {
      const listed = candidates.map((entry, index) => ({ id: index + 1, ...entry }));
      let lastErr;
      for (const attempt of [1, 2, 3]) {
        const suffix = round > 1 ? '/expanded' : '';
        const tag = `${trace.tag ?? 'retrieve'}${suffix}${attempt > 1 ? '#' + attempt : ''}`;
        const data = await chat({
          phase: 'retrieve',
          ...trace,
          tag,
          messages: [
            { role: 'system', content: this.retrievalPrompt },
            { role: 'user', content: JSON.stringify({
              now, question, current_conversation: recent, allow_search: allowSearch, candidates: listed,
            }) },
          ],
        });
        try {
          const parsed = parseMemoryJson(data.choices[0].message.content);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(new Error('记忆 AI 的取材结果须为 JSON 对象'), { code: 'MEMORY_MODEL_FORMAT' });
          }
          const coerce = value => {
            const n = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value;
            return Number.isInteger(n) && n >= 1 && n <= candidates.length ? n : null;
          };
          const coerceIds = list => (Array.isArray(list) ? list.map(coerce).filter(Number.isInteger) : []);
          const selectedInput = Array.isArray(parsed.selected) ? parsed.selected : [];
          const notesInput = Array.isArray(parsed.notes) ? parsed.notes : [];
          const selectedRaw = coerceIds(selectedInput);
          const notesRaw = notesInput
            .map(note => ({ text: typeof note?.text === 'string' ? note.text.trim() : '', sources: coerceIds(note?.sources) }))
            .filter(note => note.text && note.sources.length);
          const droppedSelected = selectedInput.length - selectedRaw.length;
          const droppedNotes = notesInput.length - notesRaw.length;
          if (droppedSelected || droppedNotes) {
            console.warn(`[sanitize] ${tag}: 丢弃越界候选编号 selected=${droppedSelected} notes=${droppedNotes}`);
          }
          const queries = (Array.isArray(parsed.queries) ? parsed.queries : [])
            .filter(q => typeof q === 'string').map(q => q.trim()).filter(Boolean);
          const selectedIds = [...new Set([...selectedRaw, ...notesRaw.flatMap(n => n.sources)])];
          const synthNotes = includeSynthesis
            ? notesRaw.map(note => ({
              kind: 'synthesis',
              text: note.text,
              sources: [...new Map(note.sources.flatMap(id => candidates[id - 1].sources ?? [])
                .map(s => [JSON.stringify([s.scopeId, s.turn ?? s.sourceId, s.role]), s])).values()],
            }))
            : [];
          const hadInput = selectedInput.length > 0 || notesInput.length > 0;
          if (hadInput && !selectedIds.length && !synthNotes.length) {
            throw Object.assign(new Error('记忆 AI 的取材结果清洗后无可用候选'), { code: 'MEMORY_MODEL_RECOVER' });
          }
          const tokensUsed = (data?.usage?.total_tokens ?? ((data?.usage?.prompt_tokens ?? 0) + (data?.usage?.completion_tokens ?? 0))) || 0;
          return {
            selected: [...selectedIds.map(id => candidates[id - 1]), ...synthNotes],
            queries: [...new Set(queries)].slice(0, 4),
            tokensUsed,
          };
        } catch (error) {
          if (error.code !== 'MEMORY_MODEL_FORMAT' && error.code !== 'MEMORY_MODEL_RECOVER') throw error;
          lastErr = error;
          if (attempt === 3) break;
        }
      }
      const fallback = [...candidates].sort((a, b) => (b._rrf ?? 0) - (a._rrf ?? 0)).slice(0, 6);
      console.warn(`[sanitize] 取材连续 3 次不可用(${lastErr?.code ?? 'unknown'}), 降级 RRF Top-${fallback.length} 原始片段`);
      return { selected: fallback, queries: [] };
    };

    const toMap = entries => new Map(Array.isArray(entries) ? entries : []);
    const graph = new StateGraph({ name: 'che.retrieval' })
      .addNode('search', async state => {
        const collected = toMap(state.collectedEntries);
        const queriesToRun = state.pendingQueries.length ? state.pendingQueries : [question];
        let assessment = state.assessment;
        for (const q of queriesToRun) {
          const a = await runCollect(collected, q);
          if (!assessment) assessment = a;
        }
        return {
          assessment,
          pendingQueries: [],
          round: state.round + 1,
          collectedEntries: [...collected.entries()],
          selected: [...collected.values()].sort((a, b) => (b._rrf ?? 0) - (a._rrf ?? 0)),
        };
      })
      .addNode('decide', async state => {
        const collected = toMap(state.collectedEntries);
        const allowSearch = state.round < maxRounds;
        const decision = await callDecide([...collected.values()], allowSearch, state.round);
        return {
          selected: decision.selected,
          pendingQueries: allowSearch ? decision.queries : [],
          allQueries: [...state.allQueries, ...decision.queries],
          _tokensUsed: (state._tokensUsed ?? 0) + (decision.tokensUsed ?? 0),
        };
      })
      .addConditionalEdges('search', state => {
        if (rawOnly || typeof chat !== 'function') return END;
        const collected = toMap(state.collectedEntries);
        if (autoFastPath && hasExplicitQuestion && state.round === 1 && state.assessment !== 'not_found' && collected.size > 0) {
          const overlaps = [...collected.values()].map(entry => entry._overlap ?? 0).sort((a, b) => b - a);
          const topOv = overlaps[0] ?? 0;
          const secondOv = overlaps[1] ?? 0;
          const clearHit = qTerms.length >= 3 && topOv >= 0.55 && (topOv - secondOv) >= 0.15;
          if (clearHit) {
            state.selected = [...collected.values()]
              .sort((a, b) => ((b._overlap ?? 0) - (a._overlap ?? 0)) || ((b._rrf ?? 0) - (a._rrf ?? 0)))
              .slice(0, 4);
            return END;
          }
        }
        return 'decide';
      })
      .addConditionalEdges('decide', state => state.pendingQueries.length > 0 ? 'search' : END);

    const { state, steps, trace: graphTrace } = await graph.invoke(
      { round: 0, assessment: '', pendingQueries: [question], allQueries: [], collectedEntries: [], selected: [] },
      { recursionLimit: maxRounds * 2 + 1, tokenBudget, checkpointer, threadId, signal }
    );
    const collected = toMap(state.collectedEntries);

    const selected = state.selected;
    const reconstructed = reconstructMemory(selected, { level, maxBytes });
    const usedTurns = [...new Set(selected.flatMap(e => (e.sources ?? []).map(s => s.turn).filter(Number.isInteger)))]
      .sort((a, b) => a - b);

    const materialCounts = {};
    for (const kind of Object.keys(KIND_LABELS)) {
      materialCounts[kind] = {
        candidates: [...collected.values()].filter(e => e.kind === kind).length,
        delivered: selected.filter(e => e.kind === kind).length,
      };
    }

    return {
      snippets: reconstructed.snippets,
      reconstructed,
      usedTurns,
      assessment: state.assessment,
      queries: state.allQueries,
      materialCounts,
      materials: selected.map(({ kind, sources }) => ({ kind, sources })),
      graphSteps: steps,
      graphTrace,
    };
  }
}
