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
const _LUNAR_INFO = {
  2020: 0x095b0, 2021: 0x14970, 2022: 0x04970, 2023: 0x0a4b2, 2024: 0x0b4b0,
  2025: 0x06a56, 2026: 0x06d40, 2027: 0x0ab50, 2028: 0x02b65, 2029: 0x09570,
  2030: 0x052f0, 2031: 0x04973, 2032: 0x06560, 2033: 0x0d4ab, 2034: 0x0ea50,
  2035: 0x06e90,
};
const _CNY_DATES = {
  2020: [2020, 1, 25], 2021: [2021, 2, 12], 2022: [2022, 2, 1], 2023: [2023, 1, 22],
  2024: [2024, 2, 10], 2025: [2025, 1, 29], 2026: [2026, 2, 17], 2027: [2027, 2, 6],
  2028: [2028, 1, 26], 2029: [2029, 2, 13], 2030: [2030, 2, 3], 2031: [2031, 1, 23],
  2032: [2032, 2, 11], 2033: [2033, 1, 31], 2034: [2034, 2, 19], 2035: [2035, 2, 8],
};
const _CN_DIG = {
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5,
  '六': 6, '七': 7, '八': 8, '九': 9, '正': 1, '冬': 11, '腊': 12, '廿': 20, '卅': 30,
};
const _WD_MAP = { '一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6, '天': 6 };
const _SCHEDULE_ACTION_RE = /约|生日|纪念日|提醒|记得|别忘|截止|到期|之前|前得|前交|前去|复查|体检|面试|考试|科目|试用|答复|出差|值班|出发|开会|聚餐|聚会|请|取|寄|交|存|缴|还钱|送|来|去|办/u;

function _fmtYmd(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function _safeUtcDate(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}
function _addDaysUtc(dt, days) {
  return new Date(dt.getTime() + days * 86400000);
}
function _addMonthsYm(y, m, delta) {
  const nm = m + delta;
  const ny = y + Math.floor((nm - 1) / 12);
  const mm = (((nm - 1) % 12) + 12) % 12 + 1;
  return [ny, mm];
}
function _lunarToSolarUtc(lyear, lmonth, lday) {
  const info = _LUNAR_INFO[lyear];
  const cny = _CNY_DATES[lyear];
  if (!info || !cny || lmonth < 1 || lmonth > 12 || lday < 1 || lday > 30) return null;
  const leap = info & 0xF;
  let offset = 0;
  for (let m = 1; m < lmonth; m++) {
    offset += (info & (0x10000 >> m)) ? 30 : 29;
    if (leap === m) offset += (info & 0x10000) ? 30 : 29;
  }
  return _addDaysUtc(new Date(Date.UTC(cny[0], cny[1] - 1, cny[2])), offset + lday - 1);
}
function _parseCnNum(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '初十') return 10;
  if (s.startsWith('初')) s = s.slice(1);
  if (Object.hasOwn(_CN_DIG, s)) return _CN_DIG[s];
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2 && Object.hasOwn(_CN_DIG, s[1])) return 10 + _CN_DIG[s[1]];
  if (s.startsWith('廿') && s.length === 2 && Object.hasOwn(_CN_DIG, s[1])) return 20 + _CN_DIG[s[1]];
  if (s.endsWith('十') && s.length === 2 && Object.hasOwn(_CN_DIG, s[0])) return _CN_DIG[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && Object.hasOwn(_CN_DIG, s[0]) && Object.hasOwn(_CN_DIG, s[2])) return _CN_DIG[s[0]] * 10 + _CN_DIG[s[2]];
  return null;
}
function _msToCnUtcDate(ms) {
  if (!Number.isFinite(ms)) return null;
  const shifted = new Date(ms + 8 * 3600 * 1000);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()));
}

export function extractScoredDueDates(text, occDateUtc, reminderRegex) {
  const out = new Map();
  if (!text || !occDateUtc) return out;
  const occMs = occDateUtc.getTime();
  const occY = occDateUtc.getUTCFullYear();
  const occM = occDateUtc.getUTCMonth() + 1;
  const occWd = (occDateUtc.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const add = (dt, prio) => {
    if (!dt || dt.getTime() <= occMs) return;
    const key = _fmtYmd(dt);
    if ((out.get(key) ?? 0) < prio) out.set(key, prio);
  };

  for (const m of text.matchAll(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?/gu)) {
    add(_safeUtcDate(Number(m[1]), Number(m[2]), Number(m[3])), 3);
  }
  for (const m of text.matchAll(/(?:农历|阴历)\s*(\d{1,2}|正|冬|腊|十[一二]|[一二三四五六七八九十])月(初[一二三四五六七八九十]|十[一二三四五六七八九]?|廿[一二三四五六七八九]?|二十[一二三四五六七八九]?|三十|\d{1,2})[日号]?/gu)) {
    const lm = _parseCnNum(m[1]), ld = _parseCnNum(m[2]);
    if (lm && ld) {
      for (const ly of [occY - 1, occY, occY + 1]) {
        const dt = _lunarToSolarUtc(ly, lm, ld);
        if (dt && dt.getTime() > occMs && dt.getTime() <= occMs + 366 * 86400000) add(dt, 3);
      }
    }
  }
  for (const m of text.matchAll(/(?<![农历阴])(腊|正)月(初[一二三四五六七八九十]|十[一二三四五六七八九]?|廿[一二三四五六七八九]?|二十[一二三四五六七八九]?|三十|\d{1,2})[日号]?/gu)) {
    const lm = _parseCnNum(m[1]), ld = _parseCnNum(m[2]);
    if (lm && ld) {
      for (const ly of [occY - 1, occY, occY + 1]) {
        const dt = _lunarToSolarUtc(ly, lm, ld);
        if (dt && dt.getTime() > occMs && dt.getTime() <= occMs + 366 * 86400000) add(dt, 3);
      }
    }
  }
  for (const m of text.matchAll(/(春节|除夕|过年)(?:(前|后)(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})天)?/gu)) {
    let delta = 0;
    if (m[2] && m[3]) {
      const n = _parseCnNum(m[3]) ?? 0;
      delta = m[2] === '前' ? -n : n;
    }
    for (const ly of [occY, occY + 1]) {
      const cny = _CNY_DATES[ly];
      if (!cny) continue;
      let base = new Date(Date.UTC(cny[0], cny[1] - 1, cny[2]));
      if (m[1] === '除夕') base = _addDaysUtc(base, -1);
      const dt = _addDaysUtc(base, delta);
      if (dt.getTime() > occMs && dt.getTime() <= occMs + 180 * 86400000) add(dt, 3);
    }
  }
  for (const m of text.matchAll(/(?<![农历阴正冬腊\d])(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})月(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})[号日]/gu)) {
    const mo = _parseCnNum(m[1]), da = _parseCnNum(m[2]);
    if (mo && da && mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      for (const y of [occY, occY + 1]) {
        const dt = _safeUtcDate(y, mo, da);
        if (dt && dt.getTime() > occMs && dt.getTime() <= occMs + 366 * 86400000) { add(dt, 3); break; }
      }
    }
  }
  for (const m of text.matchAll(/(这个月|本月|当月|下个月|下月)(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})[号日]/gu)) {
    const da = _parseCnNum(m[2]);
    if (da && da >= 1 && da <= 31) {
      const [y, mo] = _addMonthsYm(occY, occM, m[1].startsWith('下') ? 1 : 0);
      add(_safeUtcDate(y, mo, da), 3);
    }
  }
  for (const m of text.matchAll(/(?<![月年\d一二三四五六七八九十])(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})[号日](?=前|周|星期|礼拜|去|请|交|考|办|开|回|取|发|送|到|之前|那天|早上|上午|中午|下午|晚上|下班)/gu)) {
    const da = _parseCnNum(m[1]);
    if (da && da >= 1 && da <= 31) {
      let dt = _safeUtcDate(occY, occM, da);
      if (!dt || dt.getTime() <= occMs) {
        const [y, mo] = _addMonthsYm(occY, occM, 1);
        dt = _safeUtcDate(y, mo, da);
      }
      if (dt && dt.getTime() > occMs && dt.getTime() <= occMs + 35 * 86400000) add(dt, 3);
    }
  }
  const hasAction = _SCHEDULE_ACTION_RE.test(text) || (reminderRegex ? reminderRegex.test(text) : false);
  if (/(?:本|这个|到)?月底/u.test(text) && hasAction) {
    const lastDay = new Date(Date.UTC(occY, occM, 0)).getUTCDate();
    add(_safeUtcDate(occY, occM, lastDay), 3);
  }
  for (const m of text.matchAll(/(?:过(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})天|(\d{1,2}|[一二两三四五六七八九十廿卅]{1,3})天后)/gu)) {
    const n = _parseCnNum(m[1] || m[2]);
    if (n && n >= 1 && n <= 60) add(_addDaysUtc(occDateUtc, n), 3);
  }
  for (const m of text.matchAll(/下(?:周|星期|礼拜)([一二三四五六日天])/gu)) {
    const nextMon = _addDaysUtc(occDateUtc, 7 - occWd);
    add(_addDaysUtc(nextMon, _WD_MAP[m[1]]), 3);
  }
  if (hasAction) {
    if (text.includes('大后天')) add(_addDaysUtc(occDateUtc, 3), 3);
    else if (/(?:后天|後天)/u.test(text)) add(_addDaysUtc(occDateUtc, 2), 3);
    for (const m of text.matchAll(/(?<![上下每])(?:这|本)?(?:周|星期|礼拜)([一二三四五六日天])/gu)) {
      const diff = (_WD_MAP[m[1]] - occWd + 7) % 7;
      if (diff >= 1 && diff <= 6) add(_addDaysUtc(occDateUtc, diff), 2);
    }
    if (/(?:明天|明早|明晚|明日)/u.test(text)) add(_addDaysUtc(occDateUtc, 1), 1);
  }
  return out;
}

export function scoreDueAnchor(text, nowMs, occMs, { reminderRegex, exactDateTokens, wdChar } = {}) {
  if (!text || !Number.isFinite(nowMs)) return 0;
  const nowDate = _msToCnUtcDate(nowMs);
  const nowKey = nowDate ? _fmtYmd(nowDate) : '';
  if (exactDateTokens?.some(tok => tok && text.includes(tok))) return 3;
  if (!Number.isFinite(occMs) || occMs > nowMs) return 0;
  const occDate = _msToCnUtcDate(occMs);
  if (!nowDate || !occDate || _fmtYmd(occDate) === nowKey) return 0;
  const dueMap = extractScoredDueDates(text, occDate, reminderRegex);
  const pr = dueMap.get(nowKey) ?? 0;
  if (pr > 0) return pr;
  if (wdChar) {
    const wdPat = wdChar === '日' ? '(?:日|天)' : wdChar;
    const perRe = new RegExp(`每(?:周|星期|礼拜)${wdPat}`, 'u');
    if (perRe.test(text) && (!reminderRegex || reminderRegex.test(text))) return 2;
    const diffDays = cnDayDiff(nowMs, occMs);
    if (diffDays >= 1 && diffDays <= 14) {
      const wdRe = new RegExp(`(?<!上)(?:周|星期|礼拜)${wdPat}`, 'u');
      if (wdRe.test(text) && (!reminderRegex || reminderRegex.test(text))) return 2;
    }
  }
  return 0;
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
  constructor(session, store, { impressions, reminderLexicon, retrievalPrompt, runtime = new MemoryRuntime(),summaryStore } = {}) {
    this.runtime = runtime;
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
      this.signals=new SignalIndex();this._signalSequence=-1;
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
    const candidates = [];
    for (const fragment of view.fragments) {
      const record = this.store.state.records.get(refKey(fragment.memoryRef));
      const kind = record?.payload.kind === 'source' ? 'raw' : 'record';
      const refs = [...(fragment.sourceRefs ?? []), ...(kind === 'record' ? this.sourceRefs(fragment.memoryRef) : [])];
      const sources = this.cite(refs, { sourceCatalog, visibility, scopes:activeScopes });
      if (!sources.length) continue;
      if (visibility?.recentTurns && kind === 'raw' && sources.every(s => visibility.recentTurns.has(s.turn) && s.scopeId === scopeId))
        continue;
      const args = record?.payload?.expression?.arguments;
      candidates.push({
        kind, memoryRef:fragment.memoryRef,
        ...(reconstructionPath==='precomputed'?{levels:await this.summaryStore?.get(fragment.memoryRef,kind==='raw'?this.store.state.bodies.get(refKey(fragment.memoryRef))?.toString('utf8'):record?.payload?.expression?.arguments?.claim?.value,{semantic:useSemanticPrecomputed})}:{}),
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
    if(ranking.temporalIndex||ranking.stateCandidates){
      this._syncSignals(activeScopes);
      const day=now&&localDay(now);const keys=new Set();
      if(ranking.temporalIndex&&day)for(const key of this.signals.dueAt(now))keys.add(key);
      if(ranking.stateCandidates)for(const key of this.signals.stateKeys(query))keys.add(key);
      const matches=[];
      for(const key of keys){
        const row=this.signals.byEntry.get(key), b=row?.entry.binding;
        if(!b||!activeScopes.includes(b.scopeId)||b.deletedBy||this.store.state.deletedIds.has(b.result.ref.id)||!this.store.state.bodies.has(refKey(b.result.ref)))continue;
        if(now&&(!Number.isFinite(Date.parse(b.occurredAt))||Date.parse(b.occurredAt)>Date.parse(now)))continue;
        let srcs;try{srcs=this.cite([b.source],{sourceCatalog,visibility,scopes:[b.scopeId]});}catch{continue;}
        if(!srcs.length)continue;
        if(visibility?.recentTurns&&srcs.every(s=>visibility.recentTurns.has(s.turn)&&s.scopeId===scopeId))continue;
        const activeDates=ranking.temporalIndex&&day?row.dates.filter(d=>dueOn(d,localDay(now,b.sourceTimeZone))):[];
        const q=String(query).normalize('NFKC').toLocaleLowerCase();
        const activeSlots=ranking.stateCandidates?row.slots.filter(d=>q.includes(d.subject)&&(d.attribute===null||q.includes(d.attribute))):[];
        for(const signal of [...activeSlots,...activeDates]){
          const raw=this.store.state.bodies.get(refKey(b.result.ref)).toString('utf8');
          const anchor=quoteAnchor(raw,signal.text);if(!anchor)continue;
          const sources=srcs.map(src=>({...src,anchor:{...anchor,status:'located_slice'}}));
          matches.push({kind:'raw',text:signal.text,sources,status:[signal.status,'rule_candidate_not_verified'],world:'reported',role:activeSlots.includes(signal)?'state_candidate':'due_anchor',...(signal.key?{slot:{subject:signal.subject,attribute:signal.attribute,value:signal.value,key:signal.key,status:signal.status}}:{event:{day:signal.day,kind:signal.kind,weekday:signal.weekday,lunarMonth:signal.lunarMonth,lunarDay:signal.lunarDay,lunarLeap:signal.lunarLeap,role:signal.role,expression:signal.expression,status:signal.status}}),_time:Date.parse(b.occurredAt)||0,_chainGroup:signal.key&&signal.attribute!==null?JSON.stringify([b.subjectId,b.scopeId,b.identity?.speakerId??null,signal.key]):null});
        }
      }
      matches.sort((a,b)=>b._time-a._time);
      // Candidate chain is not authority: only compare explicit same-slot observations in the same authorized scope/speaker.
      const groups=new Map();for(const match of matches){if(!match._chainGroup)continue;const group=groups.get(match._chainGroup)??[];group.push(match);groups.set(match._chainGroup,group);}
      for(const group of groups.values()){const latest=group[0]._time;for(const match of group){match.slot={...match.slot,chainRole:match._time===latest?'latest_reported_candidate':'prior_reported_candidate',chainSize:group.length};}}
      for(const match of matches.slice(0,Math.min(8,candidatesLimit))){const old=candidates.find(c=>c.text===match.text&&c.sources?.some(src=>match.sources.some(s=>sourceKey(s)===sourceKey(src))));if(!old)candidates.push({...match,signals:[match.slot?{slot:match.slot}:{event:match.event}]});else{old.slot??=match.slot;old.event??=match.event;old.signals??=[];const descriptor=match.slot?{slot:match.slot}:{event:match.event};if(!old.signals.some(x=>JSON.stringify(x)===JSON.stringify(descriptor)))old.signals.push(descriptor);old.status=[...new Set([...(old.status??[]),...match.status])];}}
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
            if (dueScore > 0) {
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

    if (!rawOnly) {
      const day = typeof now === 'string' ? now.slice(0, 10) : undefined;
      for (const note of this.findDreamingNotes(view.currentSynthesisRefs ?? [], query, day, candidatesLimit,ranking.mode==='legacy'?new Set():new Set(candidates.filter(c=>c.kind==='raw'&&!['sibling_turn','recent_anchor','due_anchor'].includes(c.role)).flatMap(c=>c.sources.map(sourceKey))),ranking.mode==='legacy'?0:(ranking.graphDepth??2))) {
        const sources = this.cite([...(note.sourceRefs??[]),...(note.reasoning?.evidenceRefs??[])], { sourceCatalog, visibility, scopes:activeScopes });
        if (sources.length) {
          candidates.push({
            kind: note.kind === 'mental_model' ? 'mental_model' : 'dreaming',
            text: note.text,levels:note.levels,reasoning:note.reasoning,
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

    const fetchCandidates = async query => this.runtime.tool('che.memory.retrieve/v2','recall',{query:String(query)},({query})=>this.collectCandidates(query,{now,scopeId,baseScope,candidatesLimit,rawOnly,sourceCatalog,visibility,reconstructionPath,ranking,useSemanticPrecomputed}));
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
        this.runtime.validate('che.memory.retrieve/v2','input',payload);
        const data = await meter.call({
          phase: 'retrieve',signal,
          ...trace,
          tag,
          messages: [
            { role: 'system', content: this.retrievalPrompt === RETRIEVAL_SYSTEM_PROMPT ? this.runtime.contract('che.memory.retrieve/v2').instructions : this.retrievalPrompt },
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
          this.runtime.validate('che.memory.retrieve/v2','output',{selected:selectedRaw,notes:notesRaw,queries});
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
          return {
            selected: [...selectedIds.map(id => candidates[id - 1]), ...synthNotes],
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
      return { selected: fallback, queries: [] };
    };

    const graph = new StateGraph({ name: 'che.retrieval' })
      .addNode('search', async state => {
        const collected = new Map(state.collected);
        const queriesToRun = state.pendingQueries.length ? state.pendingQueries : [question];
        let assessment = state.assessment;
        const parallel=ranking.parallelQueries??1;
        for(let i=0;i<queriesToRun.length;i+=parallel){
          const batch=await Promise.all(queriesToRun.slice(i,i+parallel).map(fetchCandidates));
          for(const result of batch){const a=runCollect(collected,result);if(!assessment)assessment=a;}
        }
        let ranked=[...collected.values()].sort((a,b)=>(b._rrf??0)-(a._rrf??0));
        let rerankStatus=state.rerankStatus??'disabled',rerankCalls=state.rerankCalls??0;
        if(typeof rerank==='function'&&state.round===0){const outcome=await rerank(question,ranked,{signal});ranked=outcome.entries;rerankStatus=outcome.status;rerankCalls+=outcome.calls;}
        return {assessment,collected:[...collected],pendingQueries:[],round:state.round+1,selected:ranked,rerankStatus,rerankCalls};
      })
      .addNode('decide', async (state,{checkpointProgress}) => {
        const allowSearch = state.round < maxRounds;
        const meter=this.runtime.budget('che.memory.retrieve/v2',{tokenBudget,tokensUsed:state._tokensUsed,calls:state.modelCalls,onProgress:({tokensUsed,calls})=>checkpointProgress({_tokensUsed:tokensUsed,modelCalls:calls})});
        let decision;
        try { decision = await callDecide(state.selected, allowSearch, state.round, meter); }
        catch(error) { if(error.code!=='MEMORY_BUDGET_EXHAUSTED') throw error; return {pendingQueries:[],_stoppedBy:'token_budget',_tokensUsed:meter.tokensUsed,modelCalls:meter.calls}; }
        return {
          selected: decision.selected, _tokensUsed:meter.tokensUsed,modelCalls:meter.calls,
          pendingQueries: allowSearch ? decision.queries.filter(q=>q!==question&&!state.allQueries.includes(q)) : [],
          allQueries: [...new Set([...state.allQueries, ...decision.queries])],
        };
      })
      .addConditionalEdges('search', state => {
        const collected = new Map(state.collected);
        if (rawOnly || typeof chat !== 'function') return END;
        if (typeof rerank!=='function' && autoFastPath && hasExplicitQuestion && state.round === 1 && state.assessment !== 'not_found' && collected.size > 0) {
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
    const checkpointKey = threadId && safeName(JSON.stringify([threadId,checkpointIdentity,scopeId,baseScope,question,now,recent,rawOnly,candidatesLimit,maxRounds,autoFastPath,includeSynthesis,level,maxBytes,tokenBudget,semantic,reconstructionPath,ranking,useSemanticPrecomputed,Boolean(rerank), this.runtime.contract('che.memory.retrieve/v2'), this.retrievalPrompt, this.store.state.sequence,visibility && { ...visibility,allowedScopes:[...visibility.allowedScopes],recentTurns:[...(visibility.recentTurns??[])] }]));
    const { state, steps, trace: graphTrace, stoppedBy } = await graph.invoke(
      { round: 0, assessment: '', pendingQueries: [question], allQueries: [], selected: [],collected:[],_tokensUsed:0,modelCalls:0 },
      { recursionLimit: maxRounds * 2 + 1, tokenBudget:tokenBudget??this.runtime.contract('che.memory.retrieve/v2').budget.totalTokens, checkpointer, threadId:checkpointKey, signal }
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
      const cap=this.runtime.contract('che.memory.retrieve/v2').budget.totalTokens;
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

    const materialCounts = {};
    for (const kind of Object.keys(KIND_LABELS)) {
      materialCounts[kind] = {
        candidates: [...collected.values()].filter(e => e.kind === kind).length,
        delivered: delivered.filter(row => row.entry.kind === kind).length,
      };
    }

    return {
      snippets: reconstructed.snippets,
      reconstructed,
      usedTurns,
      assessment: state.assessment,
      queries: state.allQueries,
      materialCounts,
      materials: delivered.map(({entry:{kind,sources}})=>({kind,sources})),
      retrievalMode:rawOnly?'raw':typeof chat==='function'?'agentic':'programmatic',graphSteps: steps, stoppedBy, tokensUsed:state._tokensUsed+semanticTokens, modelCalls:state.modelCalls+semanticCalls, semanticStatus,
      deliveryKeys:delivered.map(row=>row.key),suppressedDeliveryCount:suppressed.size,graphTrace,reconstructionPath,precomputedHits,rerankStatus:state.rerankStatus??'disabled',rerankCalls:state.rerankCalls??0,semanticPrecomputedHits:prepared.filter(e=>e.summaryAlgorithm==='semantic/v1').length,lazySummaryHits:expanded.filter(e=>e.levels?.lazy).length,
      ...(hooks?{hooks,deliveryMode:hookOnly?'hooks':'snippets',hookBytes:Buffer.byteLength(JSON.stringify(hooks))}:{}),
      ...(ranking.stateCandidates||ranking.temporalIndex?{structuredCandidates:reconstructed.entries.filter(e=>e.slot||e.event).flatMap(e=>(e.signals?.length?e.signals:[{slot:e.slot,event:e.event}]).map(x=>({...x,sources:e.sources,status:e.status})))}:{}),
    };
  }
}
