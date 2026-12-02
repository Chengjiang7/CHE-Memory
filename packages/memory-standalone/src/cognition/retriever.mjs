// [V6 ARCH-NOTE] Standalone Lite/原有检索器与其工作区逻辑，Session 可按明确特性进入。不是 Champion pipeline 本身；研究消融与旧功能依赖需先核实后收敛。
import {SUFFICIENCY_PROMPT,parseSufficiency} from './evidence-sufficiency.mjs';
import {memoryDemand} from './memory-demand.mjs';
import {tieredTurnId} from '../../../memory-filestore/src/domain/tiered-dream.mjs';
import {rankIntentions,obsoleteDate} from './prospective-state.mjs';
import {eventHint,rankEventAnchors,sceneQuery} from './scene-activation.mjs';
import {TIERED_CLASS} from '../../../memory-filestore/src/domain/tiered-dream.mjs';
import {actionableOccurrences,occurrenceKey} from './presentation.mjs';
import {parseTemporal,civilDay,dateMatches,dueDateCandidates} from './temporal-parser.mjs';
export {lunarToSolarUtc} from './calendar-v53.mjs';
import {LongTextIndex} from './long-text-index.mjs';
import { SignalIndex, localDay, dueOn, focusPassage, quoteAnchor } from './structured-r4.mjs';
import { refKey } from '../../../memory-filestore/src/storage/ledger.mjs';
import { LexicalIndex } from '../../../memory-filestore/src/index/lexical.mjs';
import { termFrequencies } from '../../../memory-filestore/src/index/tokenizer.mjs';
import { parseMemoryJson, collectSupersededRefs } from '../model-dreaming.mjs';
import { StateGraph, END } from '../runtime/graph.mjs';
import { RETRIEVAL_SYSTEM_PROMPT, PromptRegistry } from '../runtime/prompts.mjs';
import { MemoryRuntime } from '../runtime/runtime.mjs';
import { safeName } from '../../../memory-filestore/src/storage/fsio.mjs';
import { expandMemorySources } from './reconstructor.mjs';
import { KIND_LABELS } from './reconstructor.mjs';
import { renderKnowledgePack, aliasQueriesFor, confirmedRelationTurns, currentStateTurns, accountMemberTurns } from './knowledge-access.mjs';
import { isCollectionQuery } from './encyclopedia.mjs';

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
// 100% general-purpose Chinese lunar calendar table (2020-2035), synced with bench22_adapter/che_memory_system.py
// Compatibility entrypoints: mathematical date interpretation comes exclusively from TemporalParser.
export function extractScoredDueDates(text, occDateUtc, reminderRegex) {
 const result=new Map();if(!occDateUtc||!Number.isFinite(occDateUtc.getTime()))return result;
 for(const r of parseTemporal(text,occDateUtc.toISOString().slice(0,10),{reminderRegex}))if(r.targetDate&&r.targetDate>=r.referenceDay&&!r.invalid)result.set(r.targetDate,3);
 return result;
}
export function scoreDueAnchor(text,nowMs,occMs,{reminderRegex}={}) {
 if(!Number.isFinite(nowMs)||!Number.isFinite(occMs)||occMs>nowMs)return 0;
 const rows=dueDateCandidates(parseTemporal(text,civilDay(occMs),{reminderRegex}),civilDay(nowMs),{conservative:true});
 return rows.length?(rows[0].record.recurrence?2:3):0;
}

export function matchesDueAnchor(text, nowMs, occMs, opts = {}) {
  return scoreDueAnchor(text, nowMs, occMs, opts) > 0;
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
  constructor(session, store, { impressions, reminderLexicon, retrievalPrompt, runtime = new MemoryRuntime(),summaryStore, knowledge = null, knowledgeFeedback = {} } = {}) {
    this.runtime = runtime;
    // F3-A2 (W9): `knowledge(scopeId, now)` -> the committed Semantic Ledger read (view + knowledge index, version-cached),
    // given by the host only when knowledge.access is on. It adds a separate 'knowledge' block and feeds object quote
    // turns into the candidate lanes; raw semantic records never enter recall.
    this.knowledge = typeof knowledge === 'function' ? knowledge : null;
    this.knowledgeFeedback = {alias: true, relations: true, state: true, collection: true, ...(knowledgeFeedback ?? {})};
    this.summaryStore=summaryStore;
    this.session = session;
    this.store = store;
    this.impressions = impressions;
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
    this._byVersion = new Map();
    this._cacheSequence = -1;
    this.signals = new SignalIndex();
    this.longTextIndex=new LongTextIndex(store);
    this._signalSequence = -1;
    this._working = new Map();
  }

  /**
   * Incrementally synchronize source metadata caches with store.state.sources.
   * Only processes newly added or newly deleted bindings -> <1ms per retrieve at 7000+ turns.
   */
  _syncSourceCache() {
    const state=this.store.state;
    if(this._cacheGeneration===this.store.generation&&this._cacheSequence===state.sequence&&this._cacheState===state)return;
    if(this._cacheState!==state||this._cacheGeneration!==this.store.generation){
      for(const map of [this._cachedSources,this._byScopeTurnKey,this._byScopeSourceId,this._byScopeList,this._byVersion])map.clear();
      this.signals=new SignalIndex();this._signalSequence=-1;if(this._cacheGeneration!==this.store.generation)this._working.clear();
    }
    const sourcesMap = state.sources;
    for (const [k, b] of sourcesMap.entries()) {
      if(this.impressions&&b.subjectId!==this.impressions.subjectId)continue;
      const prev = this._cachedSources.get(k);
      if (prev && prev.binding === b && prev.deleted === Boolean(b.deletedBy)) continue;
      if (prev) {
        this._byScopeTurnKey.delete(`${prev.scopeId}::${prev.sk}`);
        if (prev.sourceId) this._byScopeSourceId.delete(`${prev.scopeId}::${prev.sourceId}`);
        this._byScopeList.get(prev.scopeId)?.delete(k);
        this._byVersion.get(sourceKey(prev.binding.source))?.delete(k);
        this.signals.remove(k);
      }
      if (b.deletedBy) {
        this._cachedSources.set(k, { binding: b, deleted: true, scopeId: b.scopeId, sk: '' });
        if(state.deletions.get(b.deletedBy)?.mode==='original_history'){const v=sourceKey(b.source);if(!this._byVersion.has(v))this._byVersion.set(v,new Map());this._byVersion.get(v).set(k,b);}
        continue;
      }
      const versionKey=sourceKey(b.source);
      if(!this._byVersion.has(versionKey))this._byVersion.set(versionKey,new Map());
      this._byVersion.get(versionKey).set(k,b);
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
    for(const [k,prev] of this._cachedSources)if(!sourcesMap.has(k)){
      this._cachedSources.delete(k);this._byScopeList.get(prev.scopeId)?.delete(k);this._byVersion.get(sourceKey(prev.binding.source))?.delete(k);this.signals.remove(k);
      const sk=`${prev.scopeId}::${prev.sk}`,sid=`${prev.scopeId}::${prev.sourceId}`;
      if(this._byScopeTurnKey.get(sk)===prev)this._byScopeTurnKey.delete(sk);
      if(this._byScopeSourceId.get(sid)===prev)this._byScopeSourceId.delete(sid);
    }
    this._cacheSequence=state.sequence;this._cacheGeneration=this.store.generation;this._cacheState=state;
  }
  _syncSignals(scopes){
    this._syncSourceCache();const signature=JSON.stringify([...scopes].sort());
    if(this._signalSignature!==signature){this.signals=new SignalIndex();this._signalSequence=-1;this._signalSignature=signature;}
    if(this._signalSequence===this.store.state.sequence&&this._signalGeneration===this.store.generation)return;
    for(const scope of scopes)for(const [key,entry] of this._byScopeList.get(scope)??[]){
      const b=entry.binding;const body=this.store.state.bodies.get(refKey(b.result.ref));
      if(!body||b.deletedBy||this.store.state.deletedIds.has(b.result.ref.id)){this.signals.remove(key);continue;}
      if(!this.signals.byEntry.has(key))this.signals.add(key,entry,body.toString('utf8'));
    }
    this._signalSequence=this.store.state.sequence;this._signalGeneration=this.store.generation;
  }

  cite(refs, { sourceCatalog, visibility, scopes } = {}) {
    const sources = [...new Map(refs.filter(Boolean).map(ref => [sourceKey(ref), ref])).values()];
    if (sourceCatalog && visibility) {
      return sources.map(ref => {
        const source = sourceCatalog.get(sourceKey(ref));
        if (!source) throw evidenceError('检索结果引用了当前回放中未登记的来源版本');
        if (!visibility.allowedScopes.has(source.scopeId) || source.turn > visibility.visibleUntil || Date.parse(source.time) > Date.parse(visibility.now))
          throw evidenceError(`来源第 ${source.turn} 轮或所属会话超出当前题的可见历史`);
        return { ...source, sourceId:ref.sourceId,sourceVersion:ref.sourceVersion, ...(ref.selector ? { selector: ref.selector } : {}) };
      }).sort((a, b) => a.turn - b.turn || a.role.localeCompare(b.role));
    }
    this._syncSourceCache();
    return sources.flatMap(ref => {
      const eligible=[...(this._byVersion.get(sourceKey(ref))?.values()??[])].filter(b=>(!scopes||scopes.includes(b.scopeId))&&(!b.deletedBy&&!this.store.state.deletedIds.has(b.result.ref.id)||this.store.state.deletions.get(b.deletedBy)?.mode==='original_history'));
      const b=eligible.length===1?eligible[0]:undefined;
      if(!b)return [];
      try{this.impressions?.authorize(b.scopeId);}catch{return [];}
      if(b.deletedBy)return [{sourceId:ref.sourceId,sourceVersion:ref.sourceVersion,scopeId:b.scopeId,sourceAvailability:'original_history_cleaned'}];
      const body=this.store.state.bodies.get(refKey(b.result.ref));
      const coordinates=ref.selector?.coordinates;
      const chars=body&&ref.selector?.selectorType==='text.codepoint'?Array.from(body.toString('utf8')):undefined;
      const quote=chars&&Number.isInteger(coordinates?.start)&&Number.isInteger(coordinates?.end)&&coordinates.start>=0&&coordinates.end<=chars.length&&coordinates.start<coordinates.end?chars.slice(coordinates.start,coordinates.end).join(''):undefined;
      const anchor=quote?quoteAnchor(quote,quote):undefined;
      return [{
        sourceId: ref.sourceId,
        sourceVersion: ref.sourceVersion,
        scopeId: b?.scopeId,
        time: b?.occurredAt ?? b?.receivedAt,
        role: b?.identity?.speakerId ?? 'unknown',
        ...(ref.selector ? { selector: ref.selector } : {}),
        ...(anchor?{anchor:{...coordinates,status:'located_slice'}}:{}),
        ...(body?{}:{sourceAvailability:'not_inline'}),
      }];
    });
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

  findDreamingNotes(projectionIds, query, day, limit = 16, matchedSources = new Set(), depth = 2) {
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
        if (memory.superseded === true) return;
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
    const evidenceMatches=[];for(const [key,entry] of this.notes)if(eligible(key)&&entry.memory.sourceRefs?.some(s=>matchedSources.has(sourceKey(s))))evidenceMatches.push(key);
    const seed=[...new Set([...due,...matched.map(hit=>hit.refKey),...evidenceMatches])].slice(0,limit);
    const seen=new Set(seed);let frontier=[...seed];for(let d=0;d<Math.min(4,Math.max(0,depth));d++){const next=[];for(const k of frontier)for(const target of this.notes.get(k)?.memory.reasoning?.priorRefs??[]){if(!seen.has(target)&&eligible(target)&&seen.size<limit){seen.add(target);next.push(target);}}frontier=next;if(!frontier.length)break;}
    return [...seen].map(key=>this.notes.get(key).memory);
  }

  async collectCandidates(query, {
    now,
    scopeId,
    baseScope = scopeId,
    candidatesLimit = 16,
    rawOnly = false,
    sourceCatalog,
    visibility,
    reconstructionPath='live',ranking={},useSemanticPrecomputed=false,
  }) {
    this.impressions?.authorize(scopeId);
    this.impressions?.authorize(baseScope);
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

    const activeScopes = scopeId === baseScope ? [scopeId] : [scopeId, baseScope];
    const presented=new Set();
    if(!ranking.rawRag&&now&&typeof this.session.recallPresentationSnapshot==='function')for(const sc of activeScopes){const snapshot=await this.session.recallPresentationSnapshot({scopeId:sc,now,...(sourceCatalog&&visibility?{sourceCatalog,visibility}:{})});for(const k of snapshot.keys)presented.add(k);}
    const candidates = [];
    for (const fragment of view.fragments) {
      const record = this.store.state.records.get(refKey(fragment.memoryRef));
      const kind = record?.payload.kind === 'source' ? 'raw' : record?.payload.class===TIERED_CLASS?'dreaming':'record';
      const refs = [...(fragment.sourceRefs ?? []), ...(kind === 'record' ? this.sourceRefs(fragment.memoryRef) : [])];
      const sources = this.cite(refs, { sourceCatalog, visibility, scopes:activeScopes });
      if (!sources.length || (record?.payload.class===TIERED_CLASS && sources.length!==new Set(refs.map(sourceKey)).size)) continue;
      if (visibility?.recentTurns && kind === 'raw' && sources.every(s => visibility.recentTurns.has(s.turn) && s.scopeId === scopeId))
        continue;
      const args = record?.payload?.expression?.arguments;
      candidates.push({
        kind, memoryRef:fragment.memoryRef,
        ...(reconstructionPath==='precomputed'?{levels:await this.summaryStore?.get(fragment.memoryRef,kind==='raw'?this.store.state.bodies.get(refKey(fragment.memoryRef))?.toString('utf8'):record?.payload?.expression?.arguments?.claim?.value,{semantic:useSemanticPrecomputed})}:{}),
        text: fragment.content.text,
        ...(record?.payload.class===TIERED_CLASS?{semantic:true,tiered:true}:{}),
        sources,
        status: fragment.limitations,
        world: fragment.world,
        valid: fragment.valid,
        role: fragment.role,
        ...(args?.observer?.value ? { observer: args.observer.value } : {}),
        ...(args?.observed?.value ? { observed: args.observed.value } : {}),
      });
    }

    if(ranking.rawRag) return {candidates: candidates.filter(c=>c.kind==='raw'), assessment: view.assessment.status};

    // Sync incremental source cache (O(delta))
    this._syncSourceCache();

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
          sibSources = this.cite([sibBinding.source], { sourceCatalog, visibility, scopes:[sibBinding.scopeId] });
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

    if(ranking.longTextIndex){
      const subject=this.impressions?.subjectId;
      if(subject){
        await this.store.enqueue(()=>this.longTextIndex.sync(this._cachedSources,activeScopes,subject));
        const hits=this.longTextIndex.search(query,subject,activeScopes,{limit:Math.min(8,candidatesLimit),eligible:key=>{
          const b=this._cachedSources.get(key)?.binding;if(!b||b.deletedBy||b.subjectId!==subject||!activeScopes.includes(b.scopeId)||this.store.state.deletedIds.has(b.result.ref.id))return false;
          if(now&&(!Number.isFinite(Date.parse(b.occurredAt))||Date.parse(b.occurredAt)>Date.parse(now)))return false;
          try{return this.cite([b.source],{sourceCatalog,visibility,scopes:[b.scopeId]}).some(s=>!visibility?.recentTurns?.has(s.turn)||s.scopeId!==scopeId);}catch{return false;}
        }});
        for(const hit of hits){
          const b=this._cachedSources.get(hit.key)?.binding;if(!b||b.source.sourceVersion!==hit.version)continue;
          const body=this.store.state.bodies.get(refKey(b.result.ref));if(!body)continue;
          const chars=Array.from(body.toString('utf8'));if(hit.end>chars.length)continue;
          let sources;try{sources=this.cite([b.source],{sourceCatalog,visibility,scopes:[b.scopeId]});}catch{continue;}
          if(!sources.length)continue;
          const text=chars.slice(hit.start,hit.end).join('');
          sources=sources.map(s=>({...s,anchor:{start:hit.start,end:hit.end,status:'located_slice'}}));
          candidates.unshift({kind:'raw',memoryRef:b.result.ref,text,sources,role:'long_text_chunk',status:['original_passage'],world:'reported',incomplete:true});
        }
      }
    }
    const materializedIntentions=[];
    if(!rawOnly&&ranking.sceneActivation&&now&&typeof this.session.recallTieredIntentions==='function'){
      for(const sc of activeScopes){
        const intentions=await this.session.recallTieredIntentions({scopeId:sc,now});
        for(const e of intentions){
          let sources;try{sources=this.cite(e.sourceRefs,{sourceCatalog,visibility,scopes:[sc]});}catch{continue;}if(sources.length===new Set(e.sourceRefs.map(sourceKey)).size)materializedIntentions.push(e);
        }
        for(const e of rankIntentions(materializedIntentions.filter(e=>e.scopeId===sc),6)){
          let sources;try{sources=this.cite(e.sourceRefs,{sourceCatalog,visibility,scopes:[sc]});}catch{continue;}
          if(sources.length!==new Set(e.sourceRefs.map(sourceKey)).size)continue;
          candidates.push({kind:'dreaming',tiered:true,semantic:true,memoryRef:e.ref,text:e.text+'\n证据原话：'+e.quote,sources,role:'prospective',event:{day:e.day,status:e.state,role:e.current},status:['audited_source_hypothesis',e.current,e.state],world:'reported'});
        }
      }
    }
    if(ranking.temporalIndex||ranking.stateCandidates){
      this._syncSignals(activeScopes);
      const day=now&&localDay(now);const keys=new Set();
      if(ranking.temporalIndex&&day)for(const key of [...this.signals.dueAt(now),...(ranking.sceneActivation?this.signals.dueAt(now,1):[])])keys.add(key);
      if(ranking.stateCandidates)for(const key of this.signals.stateKeys(query))keys.add(key);
      const matches=[];
      for(const key of keys){
        const row=this.signals.byEntry.get(key), b=row?.entry.binding;
        if(!b||!activeScopes.includes(b.scopeId)||b.deletedBy||this.store.state.deletedIds.has(b.result.ref.id)||!this.store.state.bodies.has(refKey(b.result.ref)))continue;
        if(now&&(!Number.isFinite(Date.parse(b.occurredAt))||Date.parse(b.occurredAt)>Date.parse(now)))continue;
        let srcs;try{srcs=this.cite([b.source],{sourceCatalog,visibility,scopes:[b.scopeId]});}catch{continue;}
        if(!srcs.length)continue;
        if(visibility?.recentTurns&&srcs.every(s=>visibility.recentTurns.has(s.turn)&&s.scopeId===scopeId))continue;
        const today=localDay(now,b.sourceTimeZone),tomorrow=today?new Date(Date.parse(today+'T00:00:00Z')+86400000).toISOString().slice(0,10):null;
        const activeDates=ranking.temporalIndex&&day?row.dates.filter(d=>(dueOn(d,today)||ranking.sceneActivation&&dueOn(d,tomorrow))&&(!d.temporal||!presented.has(occurrenceKey(b.source,d.temporal.span,today)))):[];
        const q=String(query).normalize('NFKC').toLocaleLowerCase();
        const activeSlots=ranking.stateCandidates?row.slots.filter(d=>q.includes(d.subject)&&(d.attribute===null||q.includes(d.attribute))):[];
        for(const signal of [...activeSlots,...activeDates]){
          const raw=this.store.state.bodies.get(refKey(b.result.ref)).toString('utf8');
          const anchor=quoteAnchor(raw,signal.text);if(!anchor)continue;
          const dueToday=dueOn(signal,today);const activation=ranking.sceneActivation&&signal.temporal?eventHint(raw,signal.temporal,{day:dueToday?today:tomorrow,recordedDay:localDay(b.occurredAt,b.sourceTimeZone)}):null;
          if(activation&&obsoleteDate(materializedIntentions.filter(e=>e.scopeId===b.scopeId),tieredTurnId(b.source),row.entry.role==='assistant'?'assistant':'user',raw,signal.temporal))continue;
          if(activation&&!activeSlots.includes(signal)&&(!activation.actionable||(row.entry.role==='assistant'&&!/我.{0,24}(?:答应|提醒|记着|记下|还欠|会帮)/u.test(raw))))continue;
          const sources=srcs.map(src=>({...src,anchor:{...anchor,status:'located_slice'}}));
          matches.push({kind:'raw',text:signal.text,sources,status:[signal.status,'rule_candidate_not_verified',...(!activeSlots.includes(signal)&&!dueToday?['tomorrow']:[])],world:'reported',role:activeSlots.includes(signal)?'state_candidate':dueToday?'due_anchor':'prospective',...(signal.key?{slot:{subject:signal.subject,attribute:signal.attribute,value:signal.value,key:signal.key,status:signal.status}}:{event:{day:signal.day,kind:signal.kind,weekday:signal.weekday,lunarMonth:signal.lunarMonth,lunarDay:signal.lunarDay,lunarLeap:signal.lunarLeap,role:signal.role,expression:signal.expression,status:signal.status}}),_activation:activation,_time:Date.parse(b.occurredAt)||0,_chainGroup:signal.key&&signal.attribute!==null?JSON.stringify([b.subjectId,b.scopeId,b.identity?.speakerId??null,signal.key]):null});
        }
      }
      matches.sort((a,b)=>b._time-a._time);
      // Candidate chain is not authority: only compare explicit same-slot observations in the same authorized scope/speaker.
      const groups=new Map();for(const match of matches){if(!match._chainGroup)continue;const group=groups.get(match._chainGroup)??[];group.push(match);groups.set(match._chainGroup,group);}
      for(const group of groups.values()){const latest=group[0]._time;for(const match of group){match.slot={...match.slot,chainRole:match._time===latest?'latest_reported_candidate':'prior_reported_candidate',chainSize:group.length};}}
      const chosen=ranking.sceneActivation?[...rankEventAnchors(matches.map((m,idx)=>({...m._activation,idx})),Math.min(6,candidatesLimit)).map(r=>matches[r.idx]),...matches.filter(m=>m.slot).slice(0,Math.min(4,candidatesLimit))].slice(0,Math.min(10,candidatesLimit)):matches.slice(0,Math.min(8,candidatesLimit));
      for(const match of chosen){const old=candidates.find(c=>c.text===match.text&&c.sources?.some(src=>match.sources.some(s=>sourceKey(s)===sourceKey(src))));if(!old)candidates.push({...match,signals:[match.slot?{slot:match.slot}:{event:match.event}]});else{old.slot??=match.slot;old.event??=match.event;old.signals??=[];const descriptor=match.slot?{slot:match.slot}:{event:match.event};if(!old.signals.some(x=>JSON.stringify(x)===JSON.stringify(descriptor)))old.signals.push(descriptor);old.status=[...new Set([...(old.status??[]),...match.status])];}}
    }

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
        const recentKeys=ranking.temporalIndex&&localDay(now)?this.signals.recentKeys(localDay(now)):null;
        const scan=recentKeys?recentKeys.map(k=>scopeEntries.get(k)).filter(Boolean):scopeEntries.values();
        for (const { binding: b } of scan) {
          const body = this.store.state.bodies.get(refKey(b.result.ref));
          if (!body?.length) continue;
          let srcs = [];
          try { srcs = this.cite([b.source], { sourceCatalog, visibility, scopes:[b.scopeId] }); } catch { continue; }
          if (!srcs.length) continue;
          const dedupeId = `${srcs[0].scopeId}::${srcs[0].turn ?? srcs[0].sourceId}::${srcs[0].role}`;
          if (existingRawKeys.has(dedupeId)) continue;
          if (visibility?.recentTurns && srcs.every(s => visibility.recentTurns.has(s.turn) && s.scopeId === scopeId)) continue;

          const text = body.toString('utf8');
          const occ = srcs[0].time ?? b.occurredAt;
          const occMs = typeof occ === 'string' ? Date.parse(occ) : NaN;
          if(Number.isFinite(nowMs)&&Number.isFinite(occMs)&&occMs>nowMs)continue;
          const turnNum = Number.isInteger(srcs[0].turn) ? srcs[0].turn : 0;

          if (Number.isFinite(nowMs) && Number.isFinite(occMs) && occMs <= nowMs && (nowMs - occMs) <= ONE_DAY_MS) {
            recentEligible.push({ dedupeId, text, srcs, turnNum, occMs });
          }

          if (!ranking.temporalIndex) {
            const dueScore = scoreDueAnchor(text, nowMs, occMs, { reminderRegex: this.reminderRegex, exactDateTokens, wdChar });
            const occurrences=presented.size?actionableOccurrences(text,b.occurredAt,b.sourceTimeZone,now):[];
            if (dueScore > 0 && (!occurrences.length||occurrences.some(d=>!presented.has(occurrenceKey(b.source,d.span,d.day))))) {
              dueEligible.push({ dedupeId, text, srcs, turnNum, occMs: Number.isFinite(occMs) ? occMs : 0, dueScore });
            }
          }
        }
      }

      recentEligible.sort((a, b) => b.occMs - a.occMs || b.turnNum - a.turnNum);
      for (const item of recentEligible.slice(0, 4)) {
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

      dueEligible.sort((a, b) => b.dueScore - a.dueScore || b.turnNum - a.turnNum || b.occMs - a.occMs);
      const pickedDueTurns = [];
      let dueCount = 0;
      for (const item of dueEligible) {
        if (dueCount >= 6) break;
        if (existingRawKeys.has(item.dedupeId)) continue;
        if (item.turnNum > 0 && pickedDueTurns.some(prev => Math.abs(prev - item.turnNum) <= 2)) continue;
        existingRawKeys.add(item.dedupeId);
        if (item.turnNum > 0) pickedDueTurns.push(item.turnNum);
        dueCount++;
        candidates.push({
          kind: 'raw',
          text: `[系统日历校验：该条原话中的目标日期恰好为今日 ${day}]\n` + item.text,
          sources: item.srcs,
          status: [],
          world: 'reported',
          valid: {},
          role: 'due_anchor',
        });
      }
    }

    if (!rawOnly && this.knowledge) {
      for (const entry of this._knowledgeCandidates(query, {now, scopeId, candidates, sourceCatalog, visibility})) candidates.push(entry);
    }

    if (!rawOnly) {
      const day = typeof now === 'string' ? now.slice(0, 10) : undefined;
      for (const note of this.findDreamingNotes(view.currentSynthesisRefs ?? [], query, day, candidatesLimit,ranking.mode==='legacy'?new Set():new Set(candidates.filter(c=>c.kind==='raw'&&!['sibling_turn','recent_anchor','due_anchor'].includes(c.role)).flatMap(c=>c.sources.map(sourceKey))),ranking.mode==='legacy'?0:(ranking.graphDepth??2))) {
        const sources = this.cite([...(note.sourceRefs??[]),...(note.priorSourceRefs??[]),...(note.object?.sourceRefs??[]),...(note.reasoning?.evidenceRefs??[])], { sourceCatalog, visibility, scopes:activeScopes });
        if (sources.length) {
          candidates.push({
            kind: note.kind === 'mental_model' ? 'mental_model' : 'dreaming',
            text: note.text,levels:note.levels,reasoning:note.reasoning,
            ...(note.object?{memoryObject:{id:note.object.id,kind:note.object.kind,status:note.object.status,statusAuthority:note.object.statusAuthority,operation:note.object.operation,lineage:note.object.lineage}}:{}),
            ...(note.reasoning&&note.reasoning.kind!=='direct'?{world:'hypothetical',status:['derived_inference']}:{}),
            sources,
            dates: note.dates,
          });
        }
      }

      if (this.impressions) {
        const cards = await this.impressions.query(scopeId, query, 3).catch(() => []);
        for (const card of cards) {
          let sources = [];
          if (sourceCatalog && visibility) {
            if (!card.sourceRefs?.length) continue;
            try { sources = this.cite(card.sourceRefs, { sourceCatalog, visibility, scopes:[scopeId] }); }
            catch { continue; }
            if (!sources.length) continue;
          } else if (card.sourceRefs?.length) {
            sources = this.cite(card.sourceRefs,{scopes:[scopeId]});
          }
          candidates.push({
            kind: card.kind === 'mental_model' ? 'mental_model' : 'impression',
            text: card.summary,levels:card.preparedLevels,
            sources,
            observer: card.observer,
            observed: card.observed,
          });
        }
      }
    }

    return { candidates, assessment: view.assessment.status };
  }

  /** F3-A2: the committed ledger read for (scope, now), or null when knowledge is off / not formed / unreadable. */
  _knowledgeRead(scopeId, now) {
    if (!this.knowledge) return null;
    try { const read = this.knowledge(scopeId, now ?? new Date().toISOString()); return read?.status === 'ok' && read.index ? read : null; } catch { return null; }
  }
  /** F3-A2: object quote turns found by the shared knowledge-feedback helpers (aliases, confirmed relations of the anchor
   *  turns already found, current fact versions, account members for collection questions) become raw candidates of role
   *  'related' / 'collection'. Only visible turns can supply evidence. */
  _knowledgeCandidates(query, {now, scopeId, candidates, sourceCatalog, visibility}) {
    const read = this._knowledgeRead(scopeId, now);
    if (!read) return [];
    const q = String(query ?? ''), index = read.index, out = [];
    const anchors = [...new Set(candidates.filter(c => c.kind === 'raw').flatMap(c => (c.sources ?? []).map(src => read.turnOfSource?.(src))).filter(Number.isSafeInteger))];
    const found = [];
    try {
      const on = this.knowledgeFeedback;
      if (on.alias) for (const a of aliasQueriesFor(index, q).filter(a => !a.candidate)) if (Number.isSafeInteger(a.turn)) found.push({turn: a.turn, reason: 'alias', sourceId: a.sourceId, role: 'related'});
      if (on.relations) for (const r of confirmedRelationTurns(index, anchors)) found.push({...r, role: 'related'});
      if (on.state) for (const r of currentStateTurns(index, q)) found.push({...r, role: 'related'});
      if (on.collection && isCollectionQuery(q)) for (const r of accountMemberTurns(index, q)) found.push({...r, role: 'collection'});
    } catch { return []; }
    const have = new Set(candidates.flatMap(c => (c.sources ?? []).map(src => `${src.scopeId}::${src.sourceId}`)));
    const done = new Set();
    for (const f of found) {
      if (done.has(f.turn) || out.length >= 12) continue;
      done.add(f.turn);
      const refs = read.evidence(f.turn);
      if (!refs.length) continue;
      let sources = [];
      try { sources = this.cite(refs, {sourceCatalog, visibility, scopes: [scopeId]}); } catch { continue; }
      if (!sources.length || sources.every(src => have.has(`${src.scopeId}::${src.sourceId}`))) continue;
      // F4-AB5: like every other lane, a turn of the current session is not injected again (it is already in the context)
      if (visibility?.recentTurns && sources.every(src => visibility.recentTurns.has(src.turn) && src.scopeId === scopeId)) continue;
      const text = refs.map(ref => { const item = this._byScopeSourceId.get(`${scopeId}::${ref.sourceId}`); const body = item ? this.store.state.bodies.get(refKey(item.binding.result.ref)) : null; return body ? body.toString('utf8') : ''; }).filter(Boolean).join('\n');
      if (!text) continue;
      for (const src of sources) have.add(`${src.scopeId}::${src.sourceId}`);
      out.push({kind: 'raw', text, sources, role: f.role, status: ['knowledge_feedback'], knowledge: {reason: f.reason, objectId: f.sourceId ?? null}});
    }
    return out;
  }
  /** F3-A2: the knowledge cards for the question, rendered by knowledge-access. */
  _knowledgeBlock(question, {now, scopeId, recent}) {
    if (!this.knowledge) return null;
    const read = this._knowledgeRead(scopeId, now);
    if (!read) return {status: 'unavailable'};
    try {
      const recentText = (Array.isArray(recent) ? recent : []).map(m => (typeof m === 'string' ? m : m?.content ?? '')).filter(Boolean).join('\n');
      const pack = read.index.access({question: String(question ?? ''), day: read.view?.day ?? null, recent: recentText, collection: isCollectionQuery(String(question ?? '')), exactDateMembers: this.knowledgeFeedback.exactDateMembers !== false});
      const rendered = renderKnowledgePack(pack);
      return {status: 'ok', text: rendered.text, sections: rendered.sections, sourceTurns: rendered.sourceTurns ?? [], visibleWindows: read.visibleWindows};
    } catch (error) { return {status: 'error', error: String(error?.message ?? error).slice(0, 160)}; }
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
    maxRounds = 2,
    autoFastPath = false,
    includeSynthesis = false,
    level = 'L1',
    maxBytes = 24000,
    checkpointer,
    threadId,
    signal,
    tokenBudget,
    semantic = false, reconstructionChat, reconstructionPath='live',ranking={},useSemanticPrecomputed=false,rerank,checkpointIdentity,seenDeliveryKeys=[],
  }) {
    if(!['live','precomputed'].includes(reconstructionPath))throw Object.assign(new Error('invalid reconstruction path'),{code:'ADMISSION_REJECTED'});
    if(!Number.isSafeInteger(maxRounds)||maxRounds<1||maxRounds>6||!Number.isSafeInteger(candidatesLimit)||candidatesLimit<1||candidatesLimit>256||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>512000||!['L0','L1','L2'].includes(level))throw Object.assign(new Error('invalid retrieval limits'),{code:'ADMISSION_REJECTED'});
    if(!Array.isArray(seenDeliveryKeys)||seenDeliveryKeys.length>1024||seenDeliveryKeys.some(k=>typeof k!=='string'||! /^[a-f0-9]{64}$/.test(k)))throw Object.assign(new Error('invalid seenDeliveryKeys'),{code:'ADMISSION_REJECTED'});
    const dedupeKey = entry => JSON.stringify([
      entry.kind,
      entry.text,
      (entry.sources ?? []).map(s => [s.scopeId, s.turn ?? s.sourceId, s.role]),
    ]);

    const sceneEnabled=ranking.sceneActivation===true&&!rawOnly&&ranking.mode!=='legacy';
    if(sceneEnabled){ranking={...ranking,temporalIndex:ranking.temporalIndex??true,stateCandidates:ranking.stateCandidates??true};if(!now&&!visibility)now=new Date().toISOString();}
    const scene=sceneEnabled?sceneQuery(question,recent):null;
    // A thread is a host-provided activity boundary, not a source capability.
    // Only pointers from returned raw evidence are cached; every reuse is reauthorized.
    this._syncSourceCache();
    const workingKey=sceneEnabled&&typeof threadId==='string'&&threadId?safeName(JSON.stringify([threadId,checkpointIdentity,scopeId,baseScope])):null;
    const oldWorking=workingKey?this._working.get(workingKey):null;
    const nowMs=Date.parse(now),working=[];
    if(workingKey&&(!recent.length||!Number.isFinite(nowMs)||!oldWorking||nowMs<oldWorking.at||nowMs-oldWorking.at>1800000))this._working.delete(workingKey);
    else if(oldWorking&&recent.length){for(const ref of oldWorking.refs){
      const b=this._byScopeSourceId.get(`${ref.scopeId}::${ref.sourceId}`)?.binding;
      if(!b||b.deletedBy||b.source.sourceVersion!==ref.sourceVersion||![scopeId,baseScope].includes(b.scopeId)||!Number.isFinite(Date.parse(b.occurredAt))||Date.parse(b.occurredAt)>nowMs)continue;
      try{const sources=this.cite([b.source],{sourceCatalog,visibility,scopes:[b.scopeId]});if(!sources.length||visibility?.recentTurns?.has(sources[0].turn))continue;
        const result=await this.runtime.tool('che.memory.reconstruct/v1','open',{source:b.source},({source})=>this.session.open({requestId:'working-'+safeName(JSON.stringify(b.source)),source,operation:'source.read',maxBytes:Math.min(2400,maxBytes)},{scopeId:b.scopeId}));
        if(result.status==='ok'){const text=result.parts.filter(p=>p.kind==='text').map(p=>p.text).join('\n');if(text)working.push({kind:'raw',text,sources,role:'working',status:['prior_delivery_recheck_applicability'],usage:ref.usage??'DIRECT',world:'reported',incomplete:!!result.incomplete});}
      }catch(e){if(e?.code==='HISTORY_LEAK')continue; /* failure is not permission */}
    }}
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

    const fetchCandidates = async query => this.runtime.tool('che.memory.retrieve/v3','recall',{query:String(query)},({query})=>this.collectCandidates(query,{now,scopeId,baseScope,candidatesLimit,rawOnly,sourceCatalog,visibility,reconstructionPath,ranking,useSemanticPrecomputed}));
    const runCollect = (collected, res) => {
      res.candidates.forEach((entry, rank) => {
        const k = dedupeKey(entry);
        const recencyBonus = entry.role === 'due_anchor' ? 0.0025 : (entry.role === 'recent_anchor' ? 0.0015 : 0);
        const ov = overlapOf(entry.text);
        const evidenceOverlap=entry.kind==='raw'?ov:Math.max(0,...(entry.sources??[]).map(src=>{const item=this._byScopeSourceId.get(`${src.scopeId}::${src.sourceId}`);if(!item||item.binding.source.sourceVersion!==src.sourceVersion)return 0;const b=this.store.state.bodies.get(refKey(item.binding.result.ref));return b?overlapOf(b.toString('utf8')):0;}));
        const w=ranking.weights??{};const weight=key=>Number.isFinite(w[key])&&w[key]>=0&&w[key]<=10?w[key]:1;
        const rrf = ranking.mode==='legacy' ? 1/(60+rank+1)+recencyBonus : (1 / (60 + rank + 1))*weight(entry.kind) + recencyBonus + (rawOnly?0:0.006*ov*weight('text')+0.003*evidenceOverlap*weight('evidence'));
        const prev = collected.get(k);
        if (prev) {
          prev._rrf = (prev._rrf ?? 0) + rrf;
          prev._overlap = Math.max(prev._overlap ?? 0, ov);
          if(entry.signals?.length)prev.signals=[...new Map([...(prev.signals??[]),...entry.signals].map(x=>[JSON.stringify(x),x])).values()];
          prev.slot??=entry.slot;prev.event??=entry.event;
        } else {
          collected.set(k, { ...entry, _rrf: rrf, _overlap: ov });
        }
      });
      return res.assessment;
    };

    const callDecide = async (candidates, allowSearch, round, meter) => {
      const listed = candidates.map((entry, index) => ({ id: index + 1, ...entry }));
      let lastErr;
      for (const attempt of [1, 2, 3]) {
        const suffix = round > 1 ? '/expanded' : '';
        const tag = `${trace.tag ?? 'retrieve'}${suffix}${attempt > 1 ? '#' + attempt : ''}`;
        const payload={now,question:String(question??''),current_conversation:recent,allow_search:allowSearch,candidates:listed};
        this.runtime.validate('che.memory.retrieve/v3','input',payload);
        const data = await meter.call({
          phase: 'retrieve',signal,
          ...trace,
          tag,
          messages: [
            { role: 'system', content: this.retrievalPrompt === RETRIEVAL_SYSTEM_PROMPT ? this.runtime.contract('che.memory.retrieve/v3').instructions : this.retrievalPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        }, chat);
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
            .filter(q => typeof q === 'string').map(q => q.trim().slice(0,500)).filter(Boolean);
          this.runtime.validate('che.memory.retrieve/v3','output',{selected:selectedRaw,notes:notesRaw,queries});
          const selectedIds = [...new Set([...selectedRaw, ...notesRaw.flatMap(n => n.sources)])];
          const uses=new Map((Array.isArray(parsed.usage)?parsed.usage:[]).filter(x=>Array.isArray(x)&&x.length===2&&selectedIds.includes(coerce(x[0]))&&['DIRECT','CONSTRAINT','VERIFY','BACKGROUND','FOLLOWUP'].includes(x[1])).map(x=>[coerce(x[0]),x[1]]));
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
          return {
            selected: [...selectedIds.map(id => ({...candidates[id - 1],...(uses.has(id)?{usage:uses.get(id)}:{})})), ...synthNotes],
            queries: [...new Set(queries)].slice(0, 4),
          };
        } catch (error) {
          if (error.code !== 'MEMORY_MODEL_FORMAT' && error.code !== 'MEMORY_MODEL_RECOVER') throw error;
          lastErr = error;
          if (attempt === 3) break;
        }
      }
      const fallback = [...candidates].sort((a, b) => (b._rrf ?? 0) - (a._rrf ?? 0)).slice(0, 6);
      console.warn(`[sanitize] 取材连续 3 次不可用(${lastErr?.code ?? 'unknown'}), 降级 RRF Top-${fallback.length} 原始片段`);
      return { selected: sceneEnabled?[]:fallback, queries: [], fallback:true };
    };

    const graph = new StateGraph({ name: 'che.retrieval' })
      .addNode('search', async (state,{checkpointProgress}) => {
        const collected = new Map(state.collected);
        let queriesToRun = state.pendingQueries.length ? [...state.pendingQueries] : [question];
        let planningStatus=state.planningStatus??'disabled',plannedNeeds=state.plannedNeeds??[],planningTokens=state._tokensUsed,planningCalls=state.modelCalls,keptWorking=working;
        if(sceneEnabled&&state.round===0&&typeof chat==='function'){
          const meter=this.runtime.budget('che.memory.retrieve/v3',{tokenBudget,tokensUsed:state._tokensUsed,calls:state.modelCalls,onProgress:({tokensUsed,calls})=>checkpointProgress({_tokensUsed:tokensUsed,modelCalls:calls})});
          try{
            const task=this.runtime.contract('che.memory.demand/v1');
            const data=await meter.call({phase:'retrieve',signal,...trace,tag:`${trace.tag??'retrieve'}/demand`,messages:[{role:'system',content:task.instructions},{role:'user',content:JSON.stringify({question:String(question??''),current_conversation:recent.slice(-4),working_evidence:working.map((e,i)=>({turn:i+1,text:e.text,mode:e.usage}))})}]},chat,task);
            const parsed=parseMemoryJson(data.choices[0].message.content);this.runtime.validate('che.memory.demand/v1','output',parsed);
            plannedNeeds=[...new Set(parsed.needs.map(n=>n.query.trim()).filter(q=>q&&q.length<=240))].slice(0,3);
            queriesToRun=[...new Set([...queriesToRun,...plannedNeeds])];
            if(Array.isArray(parsed.retain_working))keptWorking=working.filter((_,i)=>parsed.retain_working.includes(i+1));
            planningStatus='completed';
          }catch(e){planningStatus=e?.code==='MEMORY_BUDGET_EXHAUSTED'?'budget':'fallback';}
          planningTokens=meter.tokensUsed;planningCalls=meter.calls;
        }
        if(sceneEnabled&&state.round===0&&keptWorking.length)runCollect(collected,{candidates:keptWorking,assessment:""});
        let assessment = state.assessment;
        const parallel=ranking.parallelQueries??1;
        const independent=[];
        for(let i=0;i<queriesToRun.length;i+=parallel){
          const batch=await Promise.all(queriesToRun.slice(i,i+parallel).map(fetchCandidates));
          for(const [j,result] of batch.entries()){const a=runCollect(collected,result);if(!assessment)assessment=a;
            if(sceneEnabled&&queriesToRun[i+j]!==question){const sourceRows=result.candidates.filter(e=>!['due_anchor','recent_anchor','sibling_turn'].includes(e.role));
              independent.push(...sourceRows.slice(0,2).map(dedupeKey));}}
        }
        let ranked=[...collected.values()].sort((a,b)=>(b._rrf??0)-(a._rrf??0));
        let rerankStatus=state.rerankStatus??'disabled',rerankCalls=state.rerankCalls??0;
        if(typeof rerank==='function'&&(state.round===0||sceneEnabled)){const outcome=await rerank(scene||question,ranked,{signal});ranked=outcome.entries;rerankStatus=outcome.status;rerankCalls+=outcome.calls;}
        if(sceneEnabled){const reserved=ranked.filter(e=>['due_anchor','prospective','working','state_candidate'].includes(e.role)||e.event);const independentSet=new Set(independent);const cap=Math.min(64,Math.max(16,candidatesLimit+12));ranked=[...new Set([...reserved.slice(0,10),...ranked.filter(e=>independentSet.has(dedupeKey(e))).slice(0,8),...ranked])].slice(0,cap);}
        return {assessment,collected:[...collected],pendingQueries:[],round:state.round+1,selected:ranked,rerankStatus,rerankCalls,planningStatus,plannedNeeds,_tokensUsed:planningTokens,modelCalls:planningCalls,allQueries:[...new Set([...state.allQueries,...queriesToRun.filter(q=>q!==question)])]};
      })
      .addNode('decide', async (state,{checkpointProgress}) => {
        const allowSearch = state.round < maxRounds;
        const meter=this.runtime.budget('che.memory.retrieve/v3',{tokenBudget,tokensUsed:state._tokensUsed,calls:state.modelCalls,onProgress:({tokensUsed,calls})=>checkpointProgress({_tokensUsed:tokensUsed,modelCalls:calls})});
        let decision;
        try { decision = await callDecide(state.selected, allowSearch, state.round, meter); }
        catch(error) { if(error.code!=='MEMORY_BUDGET_EXHAUSTED') throw error; return {pendingQueries:[],...(sceneEnabled?{selected:state.priorDecision??[]}:{}),_stoppedBy:'token_budget',_tokensUsed:meter.tokensUsed,modelCalls:meter.calls}; }
        let sufficiency=state.sufficiency??null;
        if(sceneEnabled&&allowSearch&&!decision.fallback&&!decision.queries.length&&(state.plannedNeeds?.length||memoryDemand(question).collection)){
          try{const payload={question:String(question??''),needs:state.plannedNeeds??[],candidates:state.selected.map((e,i)=>({id:i+1,text:e.text,role:e.role})),selected:decision.selected.map(e=>({text:e.text,role:e.role}))};const data=await meter.call({phase:'retrieve',signal,...trace,tag:`${trace.tag??'retrieve'}/sufficiency`,messages:[{role:'system',content:SUFFICIENCY_PROMPT},{role:'user',content:JSON.stringify(payload)}]},chat);sufficiency=parseSufficiency(parseMemoryJson(data.choices[0].message.content),{excluded:[question,...state.allQueries]});if(sufficiency)decision.queries=sufficiency.queries;}catch{/* keep the already adjudicated evidence */}
        }
        return {
          sufficiency,selected: sceneEnabled&&decision.fallback?(state.priorDecision??[]):decision.selected, priorDecision:sceneEnabled&&decision.fallback?(state.priorDecision??[]):decision.selected, _tokensUsed:meter.tokensUsed,modelCalls:meter.calls,
          pendingQueries: allowSearch ? decision.queries.filter(q=>q!==question&&!state.allQueries.includes(q)) : [],
          allQueries: [...new Set([...state.allQueries, ...decision.queries])],
        };
      })
      .addConditionalEdges('search', state => {
        const collected = new Map(state.collected);
        if (rawOnly || typeof chat !== 'function') return END;
        if (!sceneEnabled && typeof rerank!=='function' && autoFastPath && hasExplicitQuestion && state.round === 1 && state.assessment !== 'not_found' && collected.size > 0) {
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

    // Bind checkpoints to the exact request, authorized scopes, policy and ledger cut.
    const checkpointKey = threadId && safeName(JSON.stringify([threadId,checkpointIdentity,scopeId,baseScope,question,now,recent,working.map(e=>e.sources),rawOnly,candidatesLimit,maxRounds,autoFastPath,includeSynthesis,level,maxBytes,tokenBudget,semantic,reconstructionPath,ranking,useSemanticPrecomputed,Boolean(rerank), this.runtime.contract('che.memory.retrieve/v3'), this.retrievalPrompt, this.store.state.sequence,visibility && { ...visibility,allowedScopes:[...visibility.allowedScopes],recentTurns:[...(visibility.recentTurns??[])] }]));
    const { state, steps, trace: graphTrace, stoppedBy } = await graph.invoke(
      { round: 0, assessment: '', pendingQueries: scene&&scene!==question?[question,scene]:[question], allQueries: scene&&scene!==question?[scene]:[], selected: [],collected:[],_tokensUsed:0,modelCalls:0 },
      { recursionLimit: maxRounds * 2 + 1, tokenBudget:tokenBudget??this.runtime.contract('che.memory.retrieve/v3').budget.totalTokens, checkpointer, threadId:checkpointKey, signal }
    );

    const collected=new Map(state.collected);
    const selected = state.selected;
    const visibleSource = source => (!now||!Number.isFinite(Date.parse(source.time))||Date.parse(source.time)<=Date.parse(now)) && (!visibility || (visibility.allowedScopes.has(source.scopeId) &&
      Number.isInteger(source.turn) && source.turn<=visibility.visibleUntil &&
      Number.isFinite(Date.parse(source.time)) && Date.parse(source.time)<=Date.parse(visibility.now)));
    const openSource = async source => {
      const targetScope=source.scopeId??scopeId;
      if(source.sourceAvailability==='original_history_cleaned')return;
      if(![scopeId,baseScope].includes(targetScope)||!visibleSource({...source,scopeId:targetScope}))return;
      const b=[...this.store.state.sources.values()].find(b=>(!this.impressions || b.subjectId===this.impressions.subjectId) && b.scopeId===targetScope && b.source.sourceId===source.sourceId && b.source.sourceVersion===source.sourceVersion && !b.deletedBy);
      if(!b)return;
      const result=await this.runtime.tool('che.memory.reconstruct/v1','open',{source:b.source},({source:authorizedSource})=>this.session.open({requestId:'reconstruct-'+safeName(JSON.stringify(b.source)),source:authorizedSource,operation:'source.read',maxBytes}, {scopeId:targetScope}));
      if(result.status==='ok') return {text:result.parts.filter(p=>p.kind==='text').map(p=>p.text).join('\n'),incomplete:!!result.incomplete};
    };
    const adjacentSources = source => {
      const matched=this._byScopeSourceId.get(`${source.scopeId}::${source.sourceId}`);
      if(!matched?.prefix||!matched.turnStr)return [];
      const result=[];
      for(const turn of [Number(matched.turnStr)-1,Number(matched.turnStr),Number(matched.turnStr)+1]) {
        if(turn<0)continue;
        for(const role of ['user','assistant']) {
          const candidate=this._byScopeTurnKey.get(`${matched.scopeId}::${matched.prefix}${turn}/${role}`)?.binding;
          if(!candidate||candidate.source.sourceId===source.sourceId||candidate.subjectId!==matched.binding.subjectId||candidate.identity?.conversationRef!==matched.binding.identity?.conversationRef)continue;
          try { for(const ref of this.cite([candidate.source],{sourceCatalog,visibility,scopes:[candidate.scopeId]})) if(visibleSource(ref))result.push(ref); } catch { /* outside replay visibility */ }
        }
      }
      return result;
    };
    const expanded = level==='L2' && ranking.deliveryMode!=='hooks' ? await expandMemorySources(selected,{maxBytes,openSource,adjacentSources:ranking.expandAdjacent===true?adjacentSources:undefined}) : selected;
    const precomputedHits=reconstructionPath==='precomputed'&&level!=='L2'?expanded.filter(e=>e.levels?.[level]&&!e.levels.lazy).length:0;
    let prepared=reconstructionPath==='precomputed'&&level!=='L2'?expanded.map(e=>e.levels?.[level]?{...e,text:e.levels[level],precomputed:true,semantic:e.levels.semantic===true,summaryAlgorithm:e.levels.algorithm,incomplete:e.levels[level]!==e.text}:e):expanded;
    if(ranking.focusedPassages&&level!=='L2')prepared=prepared.map(e=>{if(e.kind!=='raw'||e.precomputed)return e;const text=focusPassage(e.text,question,level==='L0'?120:420);return text===e.text?e:{...e,text,focused:true,incomplete:true};});
    const seenDelivery=new Set(seenDeliveryKeys), suppressed=new Set();
    const deliveryKey=(entry,line)=>safeName(JSON.stringify([checkpointIdentity,level,entry.sources,line]));
    const skipDelivery=(entry,line)=>{const key=deliveryKey(entry,line);if(!seenDelivery.has(key))return false;suppressed.add(key);return true;};
    const reconstructionOptions={level,maxBytes,skipDelivery};
    let reconstructed = this.runtime.reconstruct(prepared, reconstructionOptions);
    let semanticStatus=semantic?'no_evidence':'disabled',semanticTokens=0,semanticCalls=0;
    if(ranking.deliveryMode!=='hooks' && semantic && typeof reconstructionChat==='function' && reconstructed.entries.length){
      const cap=this.runtime.contract('che.memory.retrieve/v3').budget.totalTokens;
      const remaining=Math.min(tokenBudget??cap,cap)-state._tokensUsed;
      if(remaining>0){
        const meter=this.runtime.budget('che.memory.reconstruct.semantic/v1',{tokenBudget:remaining});
        try{
          const basis=reconstructed.entries;
          const output=await this.runtime.structured('che.memory.reconstruct.semantic/v1',{question:String(question),level,materials:basis.map((e,i)=>({id:i+1,text:e.renderedText,kind:e.kind,sources:e.sources}))},reconstructionChat,{meter,metadata:{phase:'reconstruct',...trace,signal,checkpointKey:JSON.stringify([checkpointKey??'auto',scopeId,baseScope,question,this.store.state.sequence,level,'semantic'])},validate(value){if(value.summaries.some(row=>!row.text.trim()||row.text.length>1200||!row.sources.length||row.sources.some(id=>id<1||id>basis.length)||!row.sources.some(id=>basis[id-1].sources?.length)))throw new Error('invalid reconstruction citation');return value;}});
          const summaries=output.summaries.slice(0,8).map(row=>{
            if(!row.text.trim()||row.text.length>1200||!row.sources.length||row.sources.some(id=>id<1||id>basis.length))throw new Error('invalid reconstruction citation');
            const sources=[...new Map(row.sources.flatMap(id=>basis[id-1].sources??[]).map(s=>[JSON.stringify(s),s])).values()];
            if(!sources.length)throw new Error('reconstruction requires evidence');
            return {kind:'synthesis',text:row.text,sources,semantic:true};
          });
          // Semantic notes are explicitly marked as AI summaries; original evidence is retained and prioritized at L2.
          const ordered=level==='L2'?[...expanded,...summaries]:[...summaries,...prepared];
          reconstructed=this.runtime.reconstruct(ordered,reconstructionOptions);semanticStatus=summaries.length?(reconstructed.entries.some(e=>e.semantic)?'completed':'not_delivered'):'empty';
        }catch(error){signal?.throwIfAborted?.();semanticStatus=error.code==='MEMORY_BUDGET_EXHAUSTED'?'budget_exhausted':'fallback';}
        semanticTokens=meter.tokensUsed;semanticCalls=meter.calls;
      }else semanticStatus='budget_exhausted';
    }
    // The host supplies keys only for material it already received; keys cannot authorize a source.
    let delivered=reconstructed.entries.map((entry,i)=>({entry,snippet:reconstructed.snippets[i],key:deliveryKey(entry,reconstructed.snippets[i])}));
    reconstructed={...reconstructed,entries:delivered.map(row=>({...row.entry,deliveryKey:row.key})),snippets:delivered.map(row=>row.snippet),bytes:delivered.reduce((n,row)=>n+Buffer.byteLength(row.snippet)+2,0)};
    // Hook-only delivery: no body is returned. Bound the serialized hook array by UTF-8 bytes.
    const hookOnly=ranking.deliveryMode==='hooks';let hooks;
    if(hookOnly||ranking.hooks){
      const pool=hookOnly?selected:reconstructed.entries;hooks=[];
      const cap=Math.min(maxBytes,ranking.hookBudgetBytes??(hookOnly?300:12000));
      const keys=new Set();
      for(const e of pool){
        if(hooks.length>=16)break;
        const sources=(e.sources??[]).filter(visibleSource).filter(s=>s.sourceId&&s.sourceVersion).slice(0,1).map(s=>({sourceId:s.sourceId,sourceVersion:s.sourceVersion,scopeId:s.scopeId,...(Number.isInteger(s.turn)?{turn:s.turn}:{})}));
        if(!sources.length&&!e.memoryRef)continue;
        const hook={kind:e.kind,title:focusPassage(e.renderedText??e.text??'',question,90),...(e.memoryRef?{ref:e.memoryRef}:{}),sources};
        while(hook.title&&Buffer.byteLength(JSON.stringify([...hooks,hook]))>cap)hook.title=Array.from(hook.title).slice(0,-1).join('');
        if(!hook.title||Buffer.byteLength(JSON.stringify([...hooks,hook]))>cap)continue;
        const key=safeName(JSON.stringify([checkpointIdentity,'hooks',hook]));if(hookOnly&&seenDelivery.has(key)){suppressed.add(key);continue;}if(keys.has(key))continue;keys.add(key);hooks.push(hook);
      }
      if(hookOnly){delivered=hooks.map(h=>({key:safeName(JSON.stringify([checkpointIdentity,'hooks',h])),entry:{kind:h.kind,sources:h.sources}}));reconstructed={level,snippets:[],entries:[],bytes:0,truncated:hooks.length<selected.length};}
    }
    const usedTurns = [...new Set((hookOnly?hooks:reconstructed.entries).flatMap(e => (e.sources ?? []).map(s => s.turn).filter(Number.isInteger)))]
      .sort((a, b) => a - b);

    if(workingKey&&Number.isFinite(nowMs)&&!hookOnly&&typeof chat==='function'){
      const refs=[...new Map(delivered.filter(row=>row.entry.kind==='raw'&&!['due_anchor','prospective','recent_anchor'].includes(row.entry.role)&&!['BACKGROUND','FOLLOWUP'].includes(row.entry.usage)).flatMap(row=>(row.entry.sources??[]).filter(s=>s.sourceId&&s.sourceVersion&&visibleSource(s)).map(s=>[JSON.stringify([s.scopeId,s.sourceId,s.sourceVersion]),{scopeId:s.scopeId,sourceId:s.sourceId,sourceVersion:s.sourceVersion,usage:row.entry.usage??'DIRECT'}]))).values()].sort((a,b)=>Number(b.usage==='CONSTRAINT')-Number(a.usage==='CONSTRAINT')).slice(0,8);
      if(refs.length){this._working.delete(workingKey);this._working.set(workingKey,{at:nowMs,refs});while(this._working.size>64)this._working.delete(this._working.keys().next().value);}else this._working.delete(workingKey);
    }
    const materialCounts = {};
    for (const kind of Object.keys(KIND_LABELS)) {
      materialCounts[kind] = {
        candidates: [...collected.values()].filter(e => e.kind === kind).length,
        delivered: delivered.filter(row => row.entry.kind === kind).length,
      };
    }

    const knowledge = rawOnly ? null : this._knowledgeBlock(question, {now, scopeId, recent});
    return {
      snippets: reconstructed.snippets,
      ...(knowledge ? {knowledge} : {}),
      reconstructed,
      usedTurns,
      assessment: state.assessment,
      queries: state.allQueries,
      materialCounts,
      materials: delivered.map(({entry:{kind,sources}})=>({kind,sources})),
      retrievalMode:rawOnly?'raw':typeof chat==='function'?'agentic':'programmatic',graphSteps: steps, stoppedBy, tokensUsed:state._tokensUsed+semanticTokens, modelCalls:state.modelCalls+semanticCalls, semanticStatus,...(sceneEnabled?{sceneActivation:{planningStatus:state.planningStatus,needs:state.plannedNeeds??[],workingCandidates:working.length,sufficiency:state.sufficiency??null}}:{}),
      deliveryKeys:delivered.map(row=>row.key),suppressedDeliveryCount:suppressed.size,graphTrace,reconstructionPath,precomputedHits,rerankStatus:state.rerankStatus??'disabled',rerankCalls:state.rerankCalls??0,semanticPrecomputedHits:prepared.filter(e=>e.summaryAlgorithm==='semantic/v1').length,lazySummaryHits:expanded.filter(e=>e.levels?.lazy).length,
      ...(hooks?{hooks,deliveryMode:hookOnly?'hooks':'snippets',hookBytes:Buffer.byteLength(JSON.stringify(hooks))}:{}),
      ...(ranking.stateCandidates||ranking.temporalIndex?{structuredCandidates:reconstructed.entries.filter(e=>e.slot||e.event).flatMap(e=>(e.signals?.length?e.signals:[{slot:e.slot,event:e.event}]).map(x=>({...x,sources:e.sources,status:e.status})))}:{}),
    };
  }
}
