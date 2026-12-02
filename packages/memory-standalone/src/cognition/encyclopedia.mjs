import {annotateKnowledgeState} from './knowledge-state.mjs';
// [V6 ARCH-NOTE] 认知投影到 Markdown 百科的渲染。视图由账本派生，不能在导出中独立发明事实或修订知识；与 vault-export（物理输出）及 export-verify（校验）分工。
// Living encyclopedia (V6/1.1): a deterministic, rebuildable projection over verified
// TieredDream atoms (daily staging + archive). It is NOT a fourth authority: it is rebuilt from
// the ledger-backed TieredDream state, never written back, and every row keeps its atom id,
// source turns and verbatim quote so delivery can always return to the original words.
//
//  - entity pages : canonical entity -> atoms (aliases are optional, never guessed)
//  - topic hubs   : lexicon-classified atoms; a hub page is a compact row list
//                   "对象 | 关键量 | 日期 | 状态 | 档案 [T轮次]"
//  - time edges   : archive evolution steps get valid_at / invalid_at (soft invalidation,
//                   nothing is overwritten; the old side stays replayable)
//  - money rows   : deterministic amount + direction extraction; sums only over rows whose
//                   direction is unambiguous, counted once per atom
//  - associate    : entity/hub/term personalised PageRank (2-hop) over the atom graph
import {analyzeQuery} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {projectConfirmedGroups} from './knowledge-groups.mjs';
import {createHash} from 'node:crypto';
import {parseNumeral, readQuantities, CN_DIGIT_V as CN_DIGIT} from './numerals.mjs';
// DEPRECATED (encyclopedia plan S9/S10): HUBS, hubsOf, buildEncyclopedia, Encyclopedia and hubRows are the legacy
// regex-classified TieredDream projection (fixed topic hubs are an anti-pattern per D15). They remain only for the
// benchmark's legacy encyclopedia mode and TieredDream; new code uses the Semantic Ledger view and renderVault().
// cnInteger / moneyLiterals / canonicalEntity / moneyDirection are shared helpers and stay.

export const COLD_STATUSES = new Set(['completed', 'cancelled', 'historical']);

// Hubs calibrated on the Benchmark 2.2 dev evidence turns (aggregate + implicit failures).
// Membership is a retrieval hint (which atoms to enumerate), never a fact. Excluded phrases are
// removed BEFORE matching (哈欠/欠觉/靠垫/垫两口/借调/份子…), so they cannot flood collection slots.
const EXCLUDE = /哈欠|借调|借住|借你吉言|借鉴|借口|借光|借助|借此|凭借|借题|欠费|欠(?:人情|[^，。]{0,2}饭|的觉|觉)|跟我欠它似的|(?:靠|护腰|肉|磨爪|床|地|鞋|座|鼠标)垫|垫子|铺垫|垫(?:两|一)口|垫垫|垫高|垫铁片|预支[^，。]{0,3}懒觉/gu;
/** @deprecated legacy fixed hubs (regex topic classification); see renderVault for the S9 export. */
export const HUBS = Object.freeze([
  {id: 'money', label: '钱款往来', needsAmount: true, test: /借|垫|欠|还(?:我|她|他|清|上|了|钱)|补上|去补|下[次回]来?补|结了|转(?:给|了|过去)|AA|对半分|平摊|统一收钱|报销|预支|只收现金|忘带/u},
  {id: 'lending', label: '物品借还', test: /借给|借走|借我|借她|借他|拿回来|还书|还她就行/u},
  {id: 'shift', label: '补休替班加班', test: /补休|调休|还班|换班|顶班|替(?:我|她|他).{0,4}(?:盯|值|顶|就行)|盯.{0,2}(?:窗口|一整天|半天)|值半天|加班到|休一整天/u},
  {id: 'career', label: '工作经历', test: /毕业|学徒|当过|客服|跳去|跳槽|跑去当|辞职|入职|换工作/u},
  {id: 'reading', label: '阅读书目', test: /《[^》]+》[^，。]{0,20}(?:读到|读完|全书|页|章)|(?:读到|读完|全书)[^，。]{0,12}(?:页|章)|绘本/u},
  {id: 'repair', label: '维修记录', test: /修好|没修成|送去?修|拿去?修|返修|维修|保修|报修|配件还没到|调货|拆开?(?:修|装|清)|坏了[^，。]{0,12}(?:修|换|配|弄好|凑合|将就)|(?:修|拆|装|换|磨|配)[^，。]{0,20}(?:零件|配件|电池|屏幕|主板|轴承|垫圈|电容|弹簧|开关|灯泡|滤芯|内胎|拉链|丝杠|螺母|滑轮|龙头|水龙头|台钟|虎钳|台钳|收音机|晾衣架|塞尺|游丝|吊簧|簧片|摆轮)/u},
  {id: 'promise', label: '承诺人情', test: /答应|说好|请(?:他|她)(?:吃|喝)|欠(?:我|你)[^，。]{0,6}(?:人情|顿饭|一顿|顿|杯|个|份|次|文案|桥)|记在账上|利息翻倍/u},
]);
const clean = t => String(t ?? '').replace(EXCLUDE, '');

const COLLECTION_RE = /一共|总共|合计|加起来|总额|总计|分别|有哪些|哪几|几次|多少次|多少笔|几笔|清单|列一下|盘点|哪边大|哪个多|最多|最少|最厚|最贵|最便宜|还有谁没还|都还清/u;
export const isCollectionQuery = q => COLLECTION_RE.test(String(q ?? ''));

/** Chinese integer -> number, or null. R13: delegates to the shared numeral grammar (numerals.mjs parseNumeral), so a
 *  colloquial range (两三千 / 一两百) is no number here either. "十八"=18, "一百二"=120, "二百一"=210, "两千零五"=2005. */
export function cnInteger(s) {
  const str = String(s ?? '');
  if (/^\d+$/.test(str)) return Number(str);
  if (!str || /[^零〇一二两三四五六七八九十百千万]/u.test(str)) return null;
  return parseNumeral(str);
}

const NUM = String.raw`((?:0|[1-9]\d{0,7})(?:\.\d{1,2})?|[零〇一二两三四五六七八九十百千万]{1,8})`;
const GAP = String.raw`[^，。！？；\d零〇一二两三四五六七八九十百千万]{0,4}`;
// With a unit: 120块 / 五块五 / 十八元.  Without a unit (the common case in history): only right
// after a money verb or a priced measure word (借了他五十, 找我借了一百二, 一碗加蛋十八).
const MONEY_UNIT_RE = new RegExp(NUM + String.raw`\s*(?:元|块钱|块)(?:([一二三四五六七八九1-9])(?:毛|角)?)?`, 'gu');
const MONEY_VERB_RE = new RegExp(String.raw`(?:借(?:了|给)?|找我借了?|问我借了?|把|还(?:了|清)?|垫(?:了)?|帮我(?:刷|付|垫|出)了?|欠|转(?:了|给)?|补(?:上|了)?|一(?:碗|份|杯|顿)(?:加蛋)?)` + GAP + NUM + String.raw`(?=$|[，,。！？!?；;、\s)）】」”"'了吧呢啊的给还到就也转补])`, 'gu');
const ESTIMATE_BEFORE = /(?:预估|大概|大约|约莫|估计|差不多)[^，。]{0,6}$/u;
/** Money literals in a text: [{value, literal, index}] (yuan). Estimates (…左右) are ignored. */
export function moneyLiterals(text) {
  // 欠的觉 / 垫两口 … removed first; 1,200 -> 1200; 2万 / 3万5 / 1.5万 -> plain digits.
  const t = clean(text).replace(/(\d),(?=\d{3}(?!\d))/gu, '$1').replace(/(\d+(?:\.\d+)?)万(\d)?(?![\d零一二两三四五六七八九十百千])/gu, (m, a, b) => String(Math.round(Number(a) * 10000 + (b ? Number(b) * 1000 : 0)))), out = [];
  // F1-A12: a literal counts only where the shared grammar reads an EXACT phrase (no range, approximation, digit string).
  const phrases = readQuantities(t), exactAt = (index, end) => !phrases.some(p => p.kind !== 'exact' && p.kind !== 'ordinal' && p.start < end && index < p.end);
  const push = (raw, jiaoCh, literal, index) => {
    if (!exactAt(index, index + literal.length)) return;
    const base = /^\d/.test(raw) ? Number(raw) : cnInteger(raw);
    if (!Number.isFinite(base) || base <= 0) return;
    const end = index + literal.length;
    if (/^\s*(?:左右|上下|来块)/u.test(t.slice(end)) || ESTIMATE_BEFORE.test(t.slice(Math.max(0, index - 10), index))) return;
    if (out.some(o => o.index < end && index < o.index + o.literal.length)) return;
    const jiao = jiaoCh ? (/\d/.test(jiaoCh) ? Number(jiaoCh) : CN_DIGIT[jiaoCh]) / 10 : 0;
    out.push({value: Math.round((base + jiao) * 100) / 100, literal, index});
  };
  for (const m of t.matchAll(MONEY_UNIT_RE)) push(m[1], m[2], m[0], m.index);
  for (const m of t.matchAll(MONEY_VERB_RE)) { const lit = m[1]; push(lit, null, lit, m.index + m[0].lastIndexOf(lit)); }
  return out.sort((x, y) => x.index - y.index);
}

// Direction from the user's perspective, calibrated on evidence turns. Order matters:
// non-debts first (AA, gifts, reimbursement, hypotheticals) -> repayment -> "X找我借" (lent)
// -> paid-for-me / borrowed -> generic lending.
// Negated or third-party statements are never a direction: 他还没还我200 / 没借给他 / 他欠着房东3000.
const NEGATED = /(?:还没|没有?|不|未|别)[^，。]{0,3}(?:还|借|把|转|给)|我没借|(?:他|她|[^\s，。我]{1,3})[^，。]{0,2}欠(?:着)?(?!我)[^，。]{0,4}(?:房东|银行|店|公司|别人)/u;
const NON_DEBT = /AA|对半分|平摊|每人|一人[^，。]{0,3}(?:块|元|十|百)|份子|红包|随礼|报销|统一报|也行|的话|要是|如果|假如|万一|打算|等[^，。]{0,6}就还/u;
// Future/planned repayment clauses (e.g. "下周还我", "发工资还你") are NOT completed repayments.
const FUTURE_REPAY = /(?:下周|下个?月|明天|后天|过[两几]天|回头|下[次回]|月底|年底|发(?:了)?工资|到时候|说好|答应|准备|打算|要)[^，。！？；]{0,5}(?:还(?:了|清)?(?:我|给我|你|他|她|钱)?|补上?|转给|结了?)/gu;
const DIRECTIONS = [
  ['repaid_to_me', /还(?:了|清)?(?:我|给我)|把[^，。]{0,6}(?:钱|账)?还(?:我|给我)|把欠我的[^，。]{0,6}结了|还钱给我/u, true],
  ['i_repaid', /去补了|补上了|(?:^|我|已|早上|今天|昨天|刚)把[^，。]{0,8}(?:转给|还给)(?!我)|还清了|我[^，。]{0,4}还(?:了|给)(?!我)/u, true],
  ['borrowed', /借给我/u, false],
  ['lent', /(?:找|问|向|跟)我借|(?:他|她)借(?:了)?我(?!的)|借给(?!我)|我借了?(?:他|她)|^借(?:他|她)|欠我/u, false],
  ['borrowed', /(?:先)?(?:帮|替|给)我(?:垫|刷|付|出|买单)|垫付给我|先垫着|下[次回]来?补|还欠|欠(?:她|他|[^，。我]{1,3}?)的?(?:钱|\d|[零一二两三四五六七八九十百])|(?:向|跟|找)(?!我)[^，。]{1,6}借(?!给)/u, false],
  ['lent', /借(?:了)?(?:他|她|小\S|老\S)|(?:我|帮|替)[^，。]{0,6}垫(?:付|了)|给[^，。]{0,6}垫/u, false],
];
function parseMoneyDirection(text) {
  const t = clean(text);
  if (NON_DEBT.test(t) || NEGATED.test(t)) return {direction: null, blocked: true};
  const tSettled = t.replace(FUTURE_REPAY, '');
  for (const [dir, re, stripFuture] of DIRECTIONS) {
    if (re.test(stripFuture ? tSettled : t)) return {direction: dir, blocked: false};
  }
  return {direction: null, blocked: false};
}
export function moneyDirection(text) {
  return parseMoneyDirection(text).direction;
}
/** Hubs for an atom text (money requires an amount) or, with forQuery, for a question. */
/** @deprecated legacy hub classification. */
export function hubsOf(text, {forQuery = false, hasAmount = false} = {}) {
  const t = clean(text);
  return HUBS.filter(h => h.test.test(t) && (forQuery || !h.needsAmount || hasAmount)).map(h => h.id);
}

const GENERIC_ENTITIES = new Set(['用户', '我们', '大家', '同事', '朋友', '家里', '家人', '自己', '别人', '对方', '他们', '她们', '助手', '借钱', '钱款']);

export function canonicalEntity(name) {
  const s = String(name ?? '').normalize('NFKC').replace(/\s+/gu, '').replace(/^(?:我的|我家的?|用户的)/u, '');
  return s || '用户';
}

const strongTerms = s => analyzeQuery(String(s ?? '')).strong;
const stripDay = (text, day) => (day && String(text).startsWith(day) ? String(text).slice(day.length).trim() : String(text ?? '').trim());

/**
 * Build the projection. atoms: verified, visible TieredDream entries (see TieredDreamEngine#atoms).
 * Each atom: {id, tier, kind, entity, topic, text, status, day, turns, quote, quoteTurn, sourceRole, evolution?}
 * aliases: optional Map<alias, canonical> supplied by a trusted source (never inferred here).
 */
/** @deprecated legacy TieredDream projection. */
export function buildEncyclopedia(atoms, {aliases = null} = {}) {
  const byId = new Map(), entities = new Map(), hubs = new Map(HUBS.map(h => [h.id, []])), terms = new Map();
  const resolve = name => { const k = canonicalEntity(name); return aliases?.get(k) ?? k; };
  for (const raw of atoms ?? []) {
    if (!raw?.id || !Array.isArray(raw.turns) || !raw.turns.length) continue;
    const body = stripDay(raw.text ?? raw.summary ?? '', raw.day ?? raw.maxDay);
    const status = raw.status ?? raw.intent?.state ?? 'active';
    const evolution = Array.isArray(raw.evolution) ? raw.evolution : [];
    const timeline = evolution.map((s, i) => ({day: s.day, status: s.status ?? 'active', text: stripDay(s.text, s.day), turns: [...s.turns], quote: s.quote, valid_at: s.day, invalid_at: evolution[i + 1]?.day ?? null}));
    const searchText = `${raw.entity ?? ''} ${raw.topic ?? ''} ${body} ${raw.quote ?? ''} ${timeline.map(s => s.text).join(' ')}`;
    // Amounts and direction come from the verbatim quote first; the model summary only as fallback.
    const money = (moneyLiterals(raw.quote).length ? moneyLiterals(raw.quote) : moneyLiterals(body)).slice(0, 4);
    const qDir = parseMoneyDirection(raw.quote);
    const direction = qDir.blocked ? null : (qDir.direction ?? parseMoneyDirection(body).direction);
    const atom = Object.freeze({
      id: raw.id, tier: raw.tier, kind: raw.kind ?? 'fact', entity: resolve(raw.entity), topic: String(raw.topic ?? ''),
      text: body, status, cold: COLD_STATUSES.has(status), day: raw.day ?? raw.maxDay, turns: [...raw.turns],
      quote: raw.quote, quoteTurn: raw.quoteTurn, sourceRole: raw.sourceRole ?? 'user', timeline,
      money, direction, hubs: hubsOf(searchText, {hasAmount: money.length > 0}),
      searchText,
    });
    byId.set(atom.id, atom);
    if (!entities.has(atom.entity)) entities.set(atom.entity, []);
    entities.get(atom.entity).push(atom.id);
    for (const h of atom.hubs) hubs.get(h).push(atom.id);
    for (const t of strongTerms(searchText)) { if (!terms.has(t)) terms.set(t, []); terms.get(t).push(atom.id); }
  }
  return new Encyclopedia(byId, entities, hubs, terms, resolve, aliases);
}

/** @deprecated legacy TieredDream projection. */
export class Encyclopedia {
  constructor(byId, entities, hubs, terms, resolve, aliases = null) { Object.assign(this, {byId, entities, hubs, terms, resolve, aliases}); Object.freeze(this); }
  get size() { return this.byId.size; }

  /** Entities named in a text (canonical names + explicit aliases, longest match first; '用户' is never a seed). */
  mentionedEntities(text) {
    const s = String(text ?? '').normalize('NFKC');
    const hits = new Map();
    for (const k of this.entities.keys()) {
      if (!GENERIC_ENTITIES.has(k) && k.length >= 2 && s.includes(k)) hits.set(k, Math.max(hits.get(k) ?? 0, k.length));
    }
    if (this.aliases) {
      for (const [alias, target] of this.aliases.entries()) {
        const a = canonicalEntity(alias), canon = canonicalEntity(target);
        if (!GENERIC_ENTITIES.has(a) && !GENERIC_ENTITIES.has(canon) && a.length >= 2 && this.entities.has(canon) && s.includes(a)) {
          hits.set(canon, Math.max(hits.get(canon) ?? 0, a.length));
        }
      }
    }
    return [...hits.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  }

  hubsFor(text) { return hubsOf(text, {forQuery: true}); }

  /** Entity page: all atoms about one entity, hot first, newest first. */
  entityPage(name) {
    return (this.entities.get(this.resolve(name)) ?? []).map(id => this.byId.get(id)).sort((a, b) => Number(a.cold) - Number(b.cold) || String(b.day).localeCompare(String(a.day)));
  }

  /** Bi-temporal replay: the state of an archive atom on a given day (invalid_at exclusive). */
  stateAt(id, day) {
    const a = this.byId.get(id); if (!a) return null;
    if (!a.timeline.length) return a.day <= day ? {status: a.status, text: a.text} : null;
    const step = a.timeline.filter(s => s.valid_at <= day && (s.invalid_at === null || day < s.invalid_at)).at(-1);
    return step ? {status: step.status, text: step.text, turns: step.turns} : null;
  }

  /**
   * Collection bypass: every atom of the hubs the question points to (optionally narrowed to
   * named entities), as compact rows plus deterministic per-direction money sums.
   */
  collect(question, {limit = 24, includeCold = true} = {}) {
    const hubIds = this.hubsFor(question).filter(h => this.hubs.get(h)?.length);
    if (!hubIds.length) return null;
    const named = new Set(this.mentionedEntities(question));
    const seen = new Set(), rows = [];
    // Optional explicit year/month scope filter in the question (e.g. "11月一共借出多少钱").
    const qText = String(question ?? '');
    const ymMatch = qText.match(/(\d{4})年(\d{1,2})月/u);
    const yMatch = !ymMatch && qText.match(/(\d{4})年/u);
    const mMatch = !ymMatch && qText.match(/(?<!\d)(\d{1,2})月(?:份)?/u);
    const unresolvedTimeScope = !ymMatch && !yMatch && !mMatch && /(?:上个?月|去年|这周|上周|最近[一两三]周)/u.test(qText);
    const inScope = day => {
      const d = String(day ?? '');
      if (ymMatch) return d.startsWith(`${ymMatch[1]}-${String(Number(ymMatch[2])).padStart(2, '0')}`);
      if (yMatch) return d.startsWith(`${yMatch[1]}-`);
      if (mMatch) return Number(d.slice(5, 7)) === Number(mMatch[1]);
      return true;
    };
    for (const h of hubIds) for (const id of this.hubs.get(h)) {
      if (seen.has(id)) continue; seen.add(id);
      const a = this.byId.get(id);
      if (!includeCold && a.cold) continue;
      if (!inScope(a.day)) continue;
      if (named.size && !named.has(a.entity) && ![...named].some(n => a.searchText.includes(n))) continue;
      rows.push(a);
    }
    rows.sort((a, b) => String(a.day).localeCompare(String(b.day)) || a.turns[0] - b.turns[0]);
    const kept = rows.slice(0, limit);
    const dayNum = d => Date.parse(String(d) + 'T00:00:00Z') / 86400000;
    // Deduplicate repayments within 31 days per (named counterparty, side, amount), skipping cancelled.
    const repaid = {lent: new Map(), borrowed: new Map()}, repaidSeen = new Map();
    for (const a of rows) {
      if (a.status === 'cancelled') continue;
      const side = a.direction === 'repaid_to_me' ? 'lent' : a.direction === 'i_repaid' ? 'borrowed' : null;
      if (!side || GENERIC_ENTITIES.has(a.entity) || a.money.length !== 1) continue;
      const rKey = `${a.entity}|${side}|${a.money[0].value}`;
      const last = repaidSeen.get(rKey);
      if (last !== undefined && Math.abs(dayNum(a.day) - last) <= 31) continue;
      repaidSeen.set(rKey, dayNum(a.day));
      if (!repaid[side].has(a.entity)) repaid[side].set(a.entity, []);
      repaid[side].get(a.entity).push({day: a.day, remaining: a.money[0].value});
    }
    // Deduplicate loans within 31 days (skipping cancelled), then consume repayments FIFO so one
    // repayment can never settle multiple loans beyond its own value. Only status==='completed'
    // (never 'cancelled' or generic 'historical') counts as settled without a repayment record.
    const settled = new Set(), partial = new Set();
    const sums = {}, counted = new Map(), unparsed = {lent: 0, borrowed: 0};
    const add = (k, v) => { sums[k] = Math.round(((sums[k] ?? 0) + v) * 100) / 100; };
    if (!unresolvedTimeScope) {
      for (const a of rows) {
        if (a.status === 'cancelled') continue;
        if (!['lent', 'borrowed'].includes(a.direction)) continue;
        if (a.money.length !== 1) { unparsed[a.direction]++; continue; }
        const key = GENERIC_ENTITIES.has(a.entity) ? 'id:' + a.id : `${a.entity}|${a.direction}|${a.money[0].value}`;
        const last = counted.get(key);
        if (last !== undefined && Math.abs(dayNum(a.day) - last) <= 31) continue;
        counted.set(key, dayNum(a.day));
        const amt = a.money[0].value;
        add(a.direction, amt);
        if (a.status === 'completed') {
          settled.add(a.id);
          add(a.direction + '_settled', amt);
          continue;
        }
        let need = amt, allocated = 0;
        for (const r of (repaid[a.direction].get(a.entity) ?? [])) {
          if (need <= 0) break;
          if (String(r.day) < String(a.day) || r.remaining <= 0) continue;
          const take = Math.min(need, r.remaining);
          r.remaining = Math.round((r.remaining - take) * 100) / 100;
          need = Math.round((need - take) * 100) / 100;
          allocated = Math.round((allocated + take) * 100) / 100;
        }
        if (allocated >= amt) {
          settled.add(a.id);
          add(a.direction + '_settled', amt);
        } else if (allocated > 0) {
          partial.add(a.id);
        }
      }
      for (const k of ['lent', 'borrowed']) if (unparsed[k] && sums[k] !== undefined) sums[k + '_unparsed'] = unparsed[k];
    }
    return {hubs: hubIds.map(h => HUBS.find(x => x.id === h).label), rows: kept, truncated: rows.length > kept.length, sums, settled, partial};
  }

  /**
   * 2-hop association: personalised PageRank over atom <-> {entity, hub, term} nodes, seeded by
   * entities/hubs/terms in the query. Returns ranked atoms (cold atoms only when hot ones run out).
   */
  associate(query, {limit = 6, iterations = 12, damping = 0.5} = {}) {
    const seeds = new Map();
    const add = (node, w) => seeds.set(node, (seeds.get(node) ?? 0) + w);
    for (const e of this.mentionedEntities(query)) add('e:' + e, 3);
    for (const h of this.hubsFor(query)) add('h:' + h, 1);
    for (const t of strongTerms(query)) if (this.terms.has(t) && this.terms.get(t).length <= 40) add('t:' + t, 1);
    if (!seeds.size) return [];
    const adj = new Map();
    const link = (a, b) => { if (!adj.has(a)) adj.set(a, []); if (!adj.has(b)) adj.set(b, []); adj.get(a).push(b); adj.get(b).push(a); };
    for (const a of this.byId.values()) {
      const n = 'a:' + a.id;
      if (a.entity !== '用户') link(n, 'e:' + a.entity);
      for (const h of a.hubs) link(n, 'h:' + h);
    }
    for (const [t, ids] of this.terms) if (ids.length <= 40 && seeds.has('t:' + t)) for (const id of ids) link('a:' + id, 't:' + t);
    const total = [...seeds.values()].reduce((x, y) => x + y, 0);
    const restart = new Map([...seeds].filter(([k]) => adj.has(k)).map(([k, v]) => [k, v / total]));
    if (!restart.size) return [];
    let rank = new Map(restart);
    for (let it = 0; it < iterations; it++) {
      const next = new Map([...restart].map(([k, v]) => [k, (1 - damping) * v]));
      for (const [node, r] of rank) {
        const out = adj.get(node); if (!out?.length) continue;
        const share = damping * r / out.length;
        for (const m of out) next.set(m, (next.get(m) ?? 0) + share);
      }
      rank = next;
    }
    return [...rank].filter(([k]) => k.startsWith('a:')).map(([k, score]) => ({atom: this.byId.get(k.slice(2)), score}))
      .sort((x, y) => Number(x.atom.cold) - Number(y.atom.cold) || y.score - x.score || String(y.atom.day).localeCompare(String(x.atom.day)))
      .slice(0, limit);
  }
}

/** Compact hub page rows: "对象 | 关键量 | 日期 | 状态 | 档案 [T..]". */
/** @deprecated legacy hub rows. */
export function hubRows(collection) {
  if (!collection) return [];
  const dirLabel = {lent: '借出/垫出', borrowed: '借入/被垫', repaid_to_me: '已还我', i_repaid: '我已还'};
  const statusLabel = {active: '未结', updated: '有更新', completed: '已完成', cancelled: '已取消', conflict: '有冲突', historical: '已过去'};
  return collection.rows.map(a => ({
    id: a.id, turns: [...a.turns], quoteTurn: a.quoteTurn, quote: a.quote, sourceRole: a.sourceRole, day: a.day,
    line: [a.entity, a.money.map(m => m.literal).join('、') || a.topic || a.text.slice(0, 24), a.day, (a.direction ? dirLabel[a.direction] + '·' : '') + (collection.settled?.has(a.id) && !a.cold ? '已还' : collection.partial?.has(a.id) ? '部分已还' : (statusLabel[a.status] ?? a.status))].join(' | '),
  }));
}

// ---------------------------------------------------------------- Obsidian export (encyclopedia plan S9)
// renderVault(view, meta) -> Map(path -> text): a PURE, deterministic rendering of a Semantic Ledger view()
// (the authoritative knowledge objects) into an Obsidian vault. Export only: nothing here is ever read back.
// Every content line is ONE knowledge object (or one account / one contradiction link) with [[entity]] links,
// its ^oN block id, T轮次 source refs, its typed relations and program-maintained backlinks. No summaries:
// subject and the attribute label. Pages: index.md, people/<entity>.md, objects/<item>.md, current/*.md,
// timeline/<YYYY-MM>.md, plus topics/ and experience/ once the view carries view.topics / view.situations.
const VAULT_SCHEMA = 'che.encyclopedia.obsidian/v1';
const V_LETTER = {event: 'E', fact: 'F', intent: 'I', transfer: 'M', note: 'N'};
const V_REL = {same: '同一', metaphor: '比喻', part_of: '属于', contradicts: '矛盾', fulfils: '履行', causes: '因果', applies: '适用', participates: '参与', version: '修订'};
const V_CLOSED = {settled: '已结清', done: '已完成', cancelled: '已取消', rescheduled: '已改期', superseded: '已更正', expired: '已失效', denied: '已否认'};
const V_NATURE = {reported: '转述', guess: '猜测', plan: '计划', joke: '玩笑', hypothetical: '假设', negated: '否定', advice: '建议', unknown: '性质未明'};
const CURRENT_PAGES = Object.freeze([['open-accounts', '未结账目'], ['open-matters', '当前事项'], ['unconfirmed', '未确认结果'], ['contradictions', '矛盾认识'], ['constraints', '有效约束']]);
const vIdNum = id => { const n = Number(String(id).replace(/^[a-z]+/u, '')); return Number.isFinite(n) ? n : Infinity; };
const vById = (a, b) => vIdNum(a.id) - vIdNum(b.id) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
const vByTurn = (a, b) => (a.recordedTurn ?? 0) - (b.recordedTurn ?? 0) || vById(a, b);
const vArr = v => (Array.isArray(v) ? v : []);
/** One-line, link-safe text (no wiki-link or block-id syntax can leak in from object text). */
const vText = s => String(s ?? '').replace(/\s+/gu, ' ').replace(/\[\[/gu, '[ [').replace(/\]\]/gu, '] ]').replace(/\^(?=[\w-]+\s*$)/u, '^ ').trim();
const vAmount = a => (a && Number.isFinite(a.n) ? `${a.n}${a.unit ?? ''}` : null);
/** Windows/Obsidian-safe file stem. */
function vFile(name) {
  const s = String(name ?? '').normalize('NFKC').replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/gu, '_').replace(/^[.\s]+|[.\s]+$/gu, '').slice(0, 80);
  return /^(con|prn|aux|nul|com\d|lpt\d)$/iu.test(s) || !s ? `_${s}` : s;
}
const yaml = obj => ['---', ...Object.entries(obj).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${typeof v === 'number' ? v : JSON.stringify(String(v))}`), '---'].join('\n');
/** Hash of exactly what the vault renders (the visible semantic state). */
export function viewStateHash(view) {
  const groups=view?.groups??projectConfirmedGroups(view);
  const pick = {objects: view?.objects ?? [], links: view?.links ?? [], states: view?.states ?? [], aliases: view?.aliases ?? [], possibleAliases: view?.possibleAliases ?? [],
    entities: view?.entities ?? [], accounts: view?.accounts ?? [], day: view?.day ?? null, topics: view?.topics ?? null, ...(groups.length?{groups}:{}), situations: view?.situations ?? null,...(view?.experiences?.length?{experiences:view.experiences}:{}),...(view?.relationCandidates?.length?{relationCandidates:view.relationCandidates}:{}),...(view?.noteBranches?.length?{noteBranches:view.noteBranches,noteVersions:view.noteVersions??[]}:{} )};
  return createHash('sha256').update(JSON.stringify(pick)).digest('hex');
}

/** Canonical entity names and aliases from the current ledger projection. */
export function publicEntityNames(view) {
  return new Map(vArr(view?.entities).filter(e=>e?.id&&e.name).map(e=>[e.id,{name:e.name,aliases:[...new Set(vArr(e.aliases))].filter(n=>n!==e.name),possibleAliases:vArr(e.possibleAliases)}]));
}

export function renderVault(view, meta = {}) {
  view=annotateKnowledgeState({...view,groups:view?.groups??projectConfirmedGroups(view)});
  const objects = vArr(view?.objects).filter(o => o && typeof o.id === 'string').slice().sort(vById);
  const byId = new Map(objects.map(o => [o.id, o]));
  const links = vArr(view?.links).filter(l => l && byId.has(l.from) && byId.has(l.to)).slice().sort(vById);
  const accounts = vArr(view?.accounts).filter(a => a && byId.has(a.id)).slice().sort(vById);
  const stateHash = viewStateHash(view), sequence = Number.isSafeInteger(meta.sequence) ? meta.sequence : 0, day = view?.day ?? null;
  // F4-B1: current = navigable vault (people/objects/current/topics/experience); evolution = revision chains and per-wave
  // evolution; diagnostic = coverage, rejections, unresolved items (non-authoritative). Every mode carries the timeline
  // (the canonical body of each object), the index and the machine-readable _data/ files. Pure: no model, no I/O.
  const mode = ['current', 'evolution', 'diagnostic'].includes(meta.mode) ? meta.mode : 'current', nav = mode === 'current';
  // ---- page names: entities -> people/, items (物) that are not entities -> objects/, months -> timeline/.
  const taken = new Map(), claim = (dir, name, tag) => { let stem = vFile(name); const key = s => `${dir}/${s}`.toLowerCase(); if (taken.has(key(stem))) stem = `${stem}~${tag}`; taken.set(key(stem), true); return `${dir}/${stem}`; };
  const allEntities = vArr(view?.entities).filter(e => e?.id && e.name).slice().sort((a, b) => vIdNum(a.id.replace(/^ent_/u, 'e')) - vIdNum(b.id.replace(/^ent_/u, 'e')) || (a.id < b.id ? -1 : 1));
  // F3-AA4: every name the vault shows (page, file name, index, manifest, aliases, object lines) comes from publicName(),
  const publicNames = publicEntityNames(view), publicName = e => publicNames.get(e.id) ?? null;
  const entities = allEntities.filter(e => publicName(e)).map(e => ({...e, name: publicName(e).name, aliases: publicName(e).aliases, possibleAliases: publicName(e).possibleAliases}));
  const entPage = new Map(), entName = new Map(), nameToEnt = new Map();
  for (const e of allEntities) for (const n of [e.name, ...vArr(e.aliases)]) if (!nameToEnt.has(n)) nameToEnt.set(n, e.id); // lookup only, never shown
  for (const e of entities) { entPage.set(e.id, claim('people', e.name, e.id)); entName.set(e.id, e.name); }
  const itemPage = new Map();
  for (const o of objects) if (o.item && !nameToEnt.has(o.item) && !itemPage.has(o.item)) itemPage.set(o.item, null);
  for (const item of [...itemPage.keys()].sort()) itemPage.set(item, claim('objects', item, `item${itemPage.size}`));
  const monthOf = o => (typeof o.recordedDay === 'string' && /^\d{4}-\d{2}/u.test(o.recordedDay) ? o.recordedDay.slice(0, 7) : '未知日期');
  const home = o => `timeline/${vFile(monthOf(o))}`;
  const objLink = id => { const o = byId.get(id); return o ? `[[${home(o)}#^${id}|${id}]]` : id; };
  const entLink = id => (entPage.has(id) ? (nav ? `[[${entPage.get(id)}|${entName.get(id)}]]` : vText(entName.get(id))) : null);
  const partyIds = o => [...new Set([o.subjectId, o.fromId, o.toId, ...vArr(o.participants).map(p => nameToEnt.get(p?.entity ?? p))].filter(id => id && entPage.has(id)))];
  const outOf = new Map(), inOf = new Map();
  for (const l of links) { (outOf.get(l.from) ?? outOf.set(l.from, []).get(l.from)).push(l); (inOf.get(l.to) ?? inOf.set(l.to, []).get(l.to)).push(l); }
  const relLabel = l => `${V_REL[l.rel] ?? (l.rawRel ? vText(l.rawRel) : '其他关联')}${l.confidence === 'inferred' ? '(推断)' : ''}`;
  const statusTags = o => {
    const t = [];
    if (o.nature && V_NATURE[o.nature] && !(o.kind === 'intent' && o.nature === 'plan')) t.push(V_NATURE[o.nature]);
    if (o.kind === 'event' && (o.effectiveStatus ?? o.status) === 'planned' && o.nature !== 'plan') t.push('计划');
    if (o.superseded) t.push(`已被更新${o.supersededBy ? ` ${objLink(o.supersededBy)}` : ''}`);
    else if (o.closed) t.push(`${V_CLOSED[o.closedHow] ?? '已关闭'}${o.closedBy && byId.has(o.closedBy) ? ` ${objLink(o.closedBy)}` : ''}`);
    if (o.outcome === 'unknown') t.push('结果未确认');
    return t;
  };
  const relations = o => [
    ...(o.versionOf && byId.has(o.versionOf) ? [`修订自 ${objLink(o.versionOf)}`] : []),
    ...(outOf.get(o.id) ?? []).map(l => `→${relLabel(l)} ${objLink(l.to)}`),
    ...(inOf.get(o.id) ?? []).map(l => `←${relLabel(l)} ${objLink(l.from)}`),
  ];
  const refs = o => (vArr(o.turns).length ? `T${[...new Set(o.turns)].sort((a, b) => a - b).join(',')}` : null);
  /** The single object-line renderer every page uses. */
  function line(o, extra = [], tag = V_LETTER[o.kind] ?? '?') {
    const who = partyIds(o).map(entLink).join(' ');
    const parts = [vText(o.text)];
    if (o.kind === 'event' && o.timeText) parts.push(`时:${vText(o.timeText)}`);
    if (o.kind === 'intent') { const due = o.effectiveDue ?? o.due; if (due || o.dueText) parts.push(`到:${[due, o.dueText && o.dueText !== due ? vText(o.dueText) : null].filter(Boolean).join(' ')}`); if (o.trigger) parts.push(`触:${vText(o.trigger)}`); }
    if (o.kind === 'fact' && vArr(o.contexts).length) parts.push(`境:${o.contexts.map(c => vText(c?.text ?? c)).join('、')}`);
    if (o.item && o.kind !== 'transfer') parts.push(`物:${itemPage.has(o.item) && nav ? `[[${itemPage.get(o.item)}|${vText(o.item)}]]` : vText(o.item)}`);
    if (o.kind === 'transfer' && !o.admitted && o.reason) parts.push(`未入账:${o.reason}`);
    parts.push(...statusTags(o), ...extra);
    if (o.recordedDay) parts.push(`记${o.recordedDay}`);
    if (refs(o)) parts.push(refs(o));
    parts.push(...relations(o));
    return `- ${tag} ${who ? `${who} ` : ''}${parts.filter(Boolean).join(' · ')} ^${o.id}`;
  }
  /** F4-B (D06): every page other than the object's timeline home references the canonical body with a block embed
   *  plus non-body extras (status, account figures, T refs): one body per object in the whole vault. Secret lines
   *  carry no body, so they render the same everywhere. */
  function ref(o, extra = [], tag = V_LETTER[o.kind] ?? '?') {
    const who = partyIds(o).map(entLink).join(' ');
    const parts = [`![[${home(o)}#^${o.id}]]`];
    if (o.kind === 'intent') { const due = o.effectiveDue ?? o.due; if (due || o.dueText) parts.push(`到:${[due, o.dueText && o.dueText !== due ? vText(o.dueText) : null].filter(Boolean).join(' ')}`); }
    parts.push(...statusTags(o), ...extra);
    if (refs(o)) parts.push(refs(o));
    return `- ${tag} ${who ? `${who} ` : ''}${parts.filter(Boolean).join(' · ')} ^${o.id}`;
  }
  const accountExtra = a => {
    const t = [a.kind === 'intent' ? '承诺账' : a.kind === 'item' ? '物品账' : '钱款账'];
    for (const [k, v] of [['本金', vAmount(a.principal)], ['已还', vAmount(a.repaid)], ['余额', vAmount(a.balance)]]) if (v) t.push(`${k}${v}`);
    if (a.repaidUnknown) t.push('已还数额未知');
    if (a.kind !== 'intent' && (a.due || a.dueText)) t.push(`到期:${[a.due, a.dueText && a.dueText !== a.due ? vText(a.dueText) : null].filter(Boolean).join(' ')}`);
    t.push(a.open ? '未结' : (V_CLOSED[a.closedHow] ?? '已关闭'));
    const others = vArr(a.members).filter(id => id !== a.id && byId.has(id));
    if (others.length) t.push(`成员 ${others.map(objLink).join(' ')}`);
    if (vArr(a.repayments).length) t.push(`还款 ${a.repayments.filter(id => byId.has(id)).map(objLink).join(' ')}`);
    return t;
  };
  const accountLine = a => { const o = byId.get(a.id); return ref({...o, turns: vArr(a.turns).length ? a.turns : o.turns, closed: false, superseded: false, outcome: a.outcome ?? o.outcome}, accountExtra(a), a.kind === 'intent' ? 'I账' : 'M账'); };
  const pages = new Map();
  const page = (path, fm, title, sections) => {
    const body = [yaml({che_export: VAULT_SCHEMA, page: path, ledger_sequence: sequence, state_hash: stateHash, view_day: day, ...fm}), '', `# ${title}`];
    for (const [heading, lines] of sections) { body.push('', `## ${heading}`); body.push(...(lines.length ? lines : ['- （无）'])); }
    pages.set(`${path}.md`, body.join('\n') + '\n');
  };
  /** Lines of a section, each object at most once per page. */
  const once = seen => list => list.filter(([id]) => (seen.has(id) ? false : (seen.add(id), true))).map(([, l]) => l);
  // ---- derived selections over the current view
  const live = o => !o.superseded && !o.closed;
  const openAccounts = accounts.filter(a => a.kind !== 'intent' && a.open);
  const openIntents = accounts.filter(a => a.kind === 'intent' && a.open && a.outcome !== 'unknown');
  const plannedEvents = objects.filter(o => o.kind === 'event' && live(o) && (o.effectiveStatus ?? o.status) === 'planned' && o.outcome !== 'unknown' && o.representative !== false);
  const unknownAcc = accounts.filter(a => a.outcome === 'unknown'), unknownIds = new Set(unknownAcc.map(a => a.id));
  const unknownObj = objects.filter(o => o.outcome === 'unknown' && !unknownIds.has(o.id));
  const contradictions = links.filter(l => l.rel === 'contradicts');
  const constraints = objects.filter(o => (o.kind === 'fact' || o.kind === 'note') && o.constraint && live(o));
  const currentSets = {
    'open-accounts': openAccounts.map(a => [a.id, accountLine(a)]),
    'open-matters': [...openIntents.map(a => [a.id, accountLine(a)]), ...plannedEvents.map(o => [o.id, ref(o)])],
    unconfirmed: [...unknownAcc.map(a => [a.id, accountLine(a)]), ...unknownObj.map(o => [o.id, ref(o)])],
    contradictions: contradictions.map(l => [l.id, `- 矛盾 ${objLink(l.from)} ![[${home(byId.get(l.from))}#^${l.from}]] ↔ ${objLink(l.to)} ![[${home(byId.get(l.to))}#^${l.to}]]${l.confidence === 'inferred' ? ' · 推断' : ''}${refs(l) ? ` · ${refs(l)}` : ''} ^${l.id}`]),
    constraints: constraints.map(o => [o.id, ref(o)]),
  };
  const linkById = new Map(links.map(l => [l.id, l])), accountById = new Map(accounts.map(a => [a.id, a]));
  const currentIds = new Map(Object.entries(currentSets).map(([key, list]) => [key, new Set(list.flatMap(([id]) => { const l = linkById.get(id); return l ? [l.from, l.to] : [id, ...vArr(accountById.get(id)?.members)]; }))]));
  const currentIdsOf = key => currentIds.get(key);
  if (mode === 'current') for (const [key, title] of CURRENT_PAGES) page(`current/${key}`, {view: key}, title, [[title, once(new Set())(currentSets[key])]]);
  // ---- timeline (every visible object exactly once: the home of its block id)
  const months = new Map();
  for (const o of objects.slice().sort(vByTurn)) { const m = monthOf(o); if (!months.has(m)) months.set(m, []); months.get(m).push(o); }
  for (const [m, list] of [...months].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const days = new Map();
    for (const o of list) { const d = o.recordedDay ?? '未知日期'; if (!days.has(d)) days.set(d, []); days.get(d).push(o); }
    page(home(list[0]), {month: m}, `时间线 ${m}`, [...days].map(([d, os]) => [d, os.map(o => line(o))]));
  }
  // ---- people
  const involves = (o, id) => partyIds(o).includes(id);
  for (const e of nav ? entities : []) {
    const id = e.id, mine = objects.filter(o => involves(o, id)), seen = new Set(), take = once(seen);
    const facts = mine.filter(o => (o.kind === 'fact' || o.kind === 'note') && o.subjectId === id && live(o) && !o.constraint && (o.kind === 'note' || o.currentFact !== false));
    const myAccounts = accounts.filter(a => [a.counterpartyId, a.creditorId, a.debtorId].includes(id) || byId.get(a.id).subjectId === id);
    const covered = new Set(myAccounts.flatMap(a => [a.id, ...vArr(a.members), ...vArr(a.repayments), ...vArr(a.updates)]));
    const experiences = mine.filter(o => ['event', 'transfer', 'intent'].includes(o.kind) && !covered.has(o.id) && !o.superseded && o.representative !== false).sort(vByTurn);
    const bounds = mine.filter(o => (o.kind === 'fact' || o.kind === 'note') && o.constraint && live(o));
    const history = mine.filter(o => (o.kind === 'fact' || o.kind === 'note') && !live(o)).sort(vByTurn);
    const related = new Set();
    for (const o of mine) { for (const p of partyIds(o)) if (p !== id) related.add(p); for (const l of [...(outOf.get(o.id) ?? []), ...(inOf.get(o.id) ?? [])]) for (const p of partyIds(byId.get(l.from === o.id ? l.to : l.from))) if (p !== id) related.add(p); }
    const entries = [
      ...CURRENT_PAGES.filter(([key]) => mine.some(o => currentIdsOf(key).has(o.id))).map(([key, title]) => `- 当前：[[current/${key}|${title}]]`),
      ...[...new Set(mine.map(o => home(o)))].sort().map(h => `- 时间线：[[${h}|${h.slice('timeline/'.length)}]]`),
      ...[...new Set(mine.map(o => o.item).filter(i => itemPage.get(i)))].sort().map(i => `- 物品：[[${itemPage.get(i)}|${vText(i)}]]`),
      ...[...related].sort((a, b) => vIdNum(a.replace(/^ent_/u, 'e')) - vIdNum(b.replace(/^ent_/u, 'e'))).map(p => `- 相关：${entLink(p)}`),
      ...vArr(e.possibleAliases).map(n => `- 可能同一：${vText(n)}（未合并）`),
    ];
    page(entPage.get(id), {entity: id, aliases: vArr(e.aliases).join('、') || undefined}, vText(e.name), [
      ['基本认识', take(facts.sort(vByTurn).map(o => [o.id, ref(o)]))],
      ['重要经历', take([...myAccounts.map(a => [a.id, accountLine(a)]), ...experiences.map(o => [o.id, ref(o)])])],
      ['偏好与边界', take(bounds.sort(vByTurn).map(o => [o.id, ref(o)]))],
      ['历史认识', take(history.map(o => [o.id, ref(o)]))],
      ['相关入口', entries],
    ]);
  }
  // ---- objects (items)
  if (nav) for (const [item, path] of itemPage) page(path, {item}, vText(item), [['相关对象', once(new Set())(objects.filter(o => o.item === item).sort(vByTurn).map(o => [o.id, ref(o)]))]]);
  // ---- topics / experience (once the view carries them; S2-S3). Members are object ids (or objects).
  const memberIds = list => vArr(list).map(x => (typeof x === 'string' ? x : x?.id)).filter(id => byId.has(id));
  const topicPages = [];
  const candidateTopics=vArr(view?.topics).filter(t=>t&&typeof t.id==='string'&&(t.status||vArr(t.members).length)&&vArr(t.members).concat(vArr(t.anchors)).every(id=>byId.has(id)));
  let publicTopics=candidateTopics;for(;;){const ids=new Set(publicTopics.map(t=>t.id));const next=publicTopics.filter(t=>[t.parent,t.redirect,...vArr(t.splitInto),...vArr(t.related),...vArr(t.children)].filter(Boolean).every(id=>ids.has(id)));if(next.length===publicTopics.length)break;publicTopics=next;}
  const topicPaths=new Map();
  for(const t of nav?publicTopics:[]){const name=String(t.name??t.id),p=claim('topics',t.status?String(t.id).replace(/[^\w-]/gu,'_'):name,String(t.id));topicPaths.set(t.id,p);topicPages.push([p,name+(['needs_review','unsupported'].includes(t.reviewStatus)?`（${t.reviewStatus}）`: '')]);}
  const topicLink=id=>topicPaths.has(id)?`[[${topicPaths.get(id)}|${vText(publicTopics.find(t=>t.id===id)?.name??id)}]]`:vText(id);
  for(const t of nav?publicTopics:[]){const p=topicPaths.get(t.id),name=String(t.name??t.id),ids=memberIds(t.members??t.objectIds??t.objects);
    page(p,{topic:t.id,aliases:vArr(t.aliases).join('、')||undefined,status:t.status??'active',reviewStatus:t.reviewStatus},vText(name),[['定义',t.definition?[vText(t.definition)]:[]],['成员',once(new Set())(ids.map(id=>byId.get(id)).sort(vByTurn).map(o=>[o.id,ref(o)]))],['导航',[...(t.redirect?[`- 合并至：${topicLink(t.redirect)}`]:[]),...vArr(t.splitInto).map(id=>`- 拆分至：${topicLink(id)}`),...(t.parent?[`- 上级：${topicLink(t.parent)}`]:[]),...vArr(t.children).map(id=>`- 下级：${topicLink(id)}`),...vArr(t.related).map(id=>`- 相关：${topicLink(id)}`)]],['变迁',vArr(t.history).map(h=>`- ${vText(h.op)} · ${vText(h.eventId)}`)]]);
  }
  const publicGroups=(view?.groups??projectConfirmedGroups(view)).filter(g=>vArr(g.members).length>=2&&vArr(g.members).every(id=>byId.has(id)));
  const groupPages=[];
  for(const g of nav?publicGroups:[]){
    const ids=memberIds(g.members);if(ids.length<2||ids.length!==vArr(g.members).length)continue;
    const title=String(g.title??g.id),p=claim('groups',title,String(g.id).replace(/[^\w-]/gu,'_'));groupPages.push([p,title]);
    page(p,{group:g.id,revision:g.revision,status:g.status??'active'},vText(title),[['成员',once(new Set())(ids.map(id=>byId.get(id)).sort(vByTurn).map(o=>[o.id,ref(o)]))],['已确认关系',vArr(g.relationRefs).filter(l=>ids.includes(l.from)&&ids.includes(l.to)).map(l=>`- ${objLink(l.from)} → ${V_REL[l.rel]??'关联'} → ${objLink(l.to)}`)],['变迁',vArr(g.history).map(h=>`- ${vText(h.op)} · ${vText(h.eventId)}`)],['状态', [`- ${vText(g.status??'active')}${g.redirect?' → '+vText(g.redirect):''}${g.splitInto?.length?' → '+g.splitInto.map(vText).join('、'):''}`]],['未知环节',vArr(g.openQuestions).filter(q=>ids.includes(q.objectId)).map(q=>`- ${objLink(q.objectId)} · 结果未知`)]]);
  }
  const expPages = [], byKind = new Map();
  for (const s of vArr(nav ? view?.situations : null)) { const ids = memberIds(s?.objectIds ?? s?.members ?? s?.objects); if (!ids.length) continue; const kind = String(s.kind ?? '情境'); if (!byKind.has(kind)) byKind.set(kind, []); byKind.get(kind).push({key: String(s.key ?? s.name ?? s.situation ?? ''), ids, inferred: s.inferred === true || s.confidence === 'inferred'}); }
  for (const [kind, list] of [...byKind].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const path = claim('experience', kind, kind);
    expPages.push([path, kind]);
    page(path, {situation_kind: kind}, vText(kind), list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(s => [vText(s.key) || '（未命名情境）', once(new Set())(s.ids.map(id => byId.get(id)).sort(vByTurn).map(o => [o.id, ref(o, s.inferred ? ['（推断适用）'] : [])]))]));
  }
  const publicExperiences=vArr(view?.experiences).filter(e=>e.nature==='inference'&&(e.retainedAfterCleanup===true||vArr(e.members).length>=2&&[...vArr(e.members),...vArr(e.counterexamples)].every(id=>byId.has(id))));
  for(const e of nav?publicExperiences:[]){const p=claim('experience',e.situation,String(e.id).replace(/[^\w-]/gu,'_'));expPages.push([p,e.situation]);page(p,{experience:e.id,nature:'inference',revision:e.revision},vText(e.situation),[['归纳（待验证，不是既定偏好）',[vText(e.lesson)]],...(e.retainedAfterCleanup?[['来源状态',['原始历史已正常清理；保留历史归纳，不作为当前已支持结论。']]]:[]),['条件',vArr(e.conditions).map(vText)],['例外',vArr(e.exceptions).map(vText)],['来源',vArr(e.members).map(id=>ref(byId.get(id)))],['反例',vArr(e.counterexamples).map(id=>ref(byId.get(id)))]]);}
  // Branch histories are reference-only; suppress histories whose full ancestry is no longer public.
  const branchPublic=id=>byId.has(id);
  const publicVersions=[],versionIds=new Set();
  for(const v of vArr(view?.noteVersions).slice().sort((a,b)=>a.sequence-b.sequence||a.id.localeCompare(b.id))){
    if([...vArr(v.members),...vArr(v.affected)].every(branchPublic)&&vArr(v.parents).every(id=>versionIds.has(id))){publicVersions.push(v);versionIds.add(v.id);}
  }
  const publicBranches=vArr(view?.noteBranches).filter(b=>versionIds.has(b.head)&&vArr(b.members).every(branchPublic));
  const branchPages=[];
  for(const b of nav?publicBranches:[]){const p=claim('branches',`${b.world}--${b.branch}`,String(branchPages.length));branchPages.push([p,`${b.world} / ${b.branch}`]);page(p,{branch:b.id,head:b.head},`${b.world} / ${b.branch}`,[['成员',b.members.map(id=>ref(byId.get(id)))],['版本',publicVersions.filter(v=>v.branchId===b.id).map(v=>`- ${vText(v.action)} · ${v.sequence} · ${vText(v.id)}`)]]);}
  // ---- F4-B1 evolution mode: revision chains (versions, S rows, possibly-* annotations, supersession, closing) in time
  // order, and the rows the background evolution pass contributed, per window. References only (no bodies).
  const modePages = [];
  if (mode === 'evolution') {
    const states = vArr(view?.states).filter(s => s && byId.has(s.target)).slice().sort((a, b) => (a.recordedTurn ?? a.quoteTurn ?? 0) - (b.recordedTurn ?? b.quoteTurn ?? 0) || vById(a, b));
    const statesOf = new Map();
    for (const s of states) (statesOf.get(s.target) ?? statesOf.set(s.target, []).get(s.target)).push(s);
    const rootOf = o => { let r = o; for (let g = 0; r.versionOf && byId.has(r.versionOf) && g < 64; g++) r = byId.get(r.versionOf); return r.id; };
    const chains = new Map();
    for (const o of objects) { const r = rootOf(o); (chains.get(r) ?? chains.set(r, []).get(r)).push(o); }
    const turnOf = id => (byId.has(id) ? byId.get(id).recordedTurn ?? 0 : Infinity);
    const sections = [];
    for (const [root, members] of chains) {
      const evts = [];   // [turn, order, line]
      for (const o of members.slice().sort(vByTurn)) {
        evts.push([o.recordedTurn ?? 0, 0, `- ${o.versionOf ? `修订${o.versionHow ? `(${vText(o.versionHow)})` : ''}` : '初次记录'} ${objLink(o.id)}${o.recordedDay ? ` · 记${o.recordedDay}` : ''}${refs(o) ? ` · ${refs(o)}` : ''}`]);
        for (const s of statesOf.get(o.id) ?? []) evts.push([s.recordedTurn ?? s.quoteTurn ?? 0, 1, `- 状态 ${objLink(o.id)} ${stateText(s)}${s.via === 'evolution' ? ' · 后台整理' : ''}${refs(s) ? ` · ${refs(s)}` : ''}`]);
        for (const [k, label] of V_POSSIBLY) if (o[k]) evts.push([o[k].turn ?? turnOf(o[k].by), 2, `- ${label}（标注，未确认） ${objLink(o.id)}${o[k].by && byId.has(o[k].by) ? ` · 依据 ${objLink(o[k].by)}` : ''}`]);
        if (o.superseded && o.supersededBy && byId.has(o.supersededBy)) evts.push([turnOf(o.supersededBy), 3, `- 被更新 ${objLink(o.id)} → ${objLink(o.supersededBy)}`]);
        if (o.closed) evts.push([o.closedBy ? turnOf(o.closedBy) : Infinity, 4, `- 关闭 ${objLink(o.id)} ${V_CLOSED[o.closedHow] ?? '已关闭'}${o.closedBy && byId.has(o.closedBy) ? ` · 由 ${objLink(o.closedBy)}` : ''}`]);
      }
      if (evts.length > 1) sections.push([`${V_LETTER[byId.get(root).kind] ?? '?'} ${root}`, evts.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(e => e[2])]);
    }
    page('evolution/revisions', {view: 'revisions'}, '修订链（按时间）', sections.length ? sections : [['修订链', []]]);
    const evoRows = [...links.filter(l => l.via === 'evolution').map(l => [l.quoteTurn ?? 0, `- ${relLabel(l)} ${objLink(l.from)} → ${objLink(l.to)}${Number.isInteger(l.window) ? ` · 窗口${l.window}` : ''}${refs(l) ? ` · ${refs(l)}` : ''}`]),
      ...states.filter(s => s.via === 'evolution').map(s => [s.recordedTurn ?? s.quoteTurn ?? 0, `- 状态 ${objLink(s.target)} ${stateText(s)}${Number.isInteger(s.window) ? ` · 窗口${s.window}` : ''}${refs(s) ? ` · ${refs(s)}` : ''}`])];
    const waves = coverageEntries(meta.evolution).map(([w, c]) => `- 波次${w} · ${V_COVERAGE[c.status] ?? safeCode(c.status)} · 关联${c.links ?? 0} · 状态${c.states ?? 0} · 可能别名${c.possibleAliases ?? 0} · 拒绝${c.rejected ?? 0}`);
    page('evolution/waves', {view: 'waves'}, '后台整理（按波次）', [['波次', waves], ['后台整理产生的关联与状态', evoRows.sort((a, b) => a[0] - b[0]).map(r => r[1])]]);
    modePages.push(['evolution/revisions', '修订链'], ['evolution/waves', '后台整理']);
  }
  // ---- unresolved items (diagnostic page and _data/unresolved.jsonl): program-derived, ids only plus public names.
  const unresolved = unresolvedItems({view, objects, byId, accounts, publicNames, gapFill: meta.gapFill});
  // ---- F4-B1 diagnostic mode: coverage gaps, rejection reasons, unresolved items, gap-fill. Non-authoritative; reasons,
  // counts and turns only -- never a formation line, quote or model output.
  if (mode === 'diagnostic') {
    const NOTE = ['说明', ['- 非权威：以下是语义整理过程的诊断信息，不是已确认的知识；只列原因、计数和轮次，不含任何原话或行文本。']];
    const cov = coverageEntries(meta.coverage);
    const byStatus = {};
    for (const [, c] of cov) byStatus[c.status ?? 'unknown'] = (byStatus[c.status ?? 'unknown'] ?? 0) + 1;
    const gapLines = cov.filter(([, c]) => !['committed', 'empty'].includes(c.status)).map(([k, c]) => `- 窗口${k}${Number.isInteger(c.firstTurn) ? ` T${c.firstTurn}-${c.lastTurn}` : ''} · ${V_COVERAGE[c.status] ?? safeCode(c.status)}${c.failure ? ` · 原因:${safeCode(c.failure)}` : ''}${c.reason === 'truncated' ? ' · truncated' : ''}${c.tries ? ` · 尝试${c.tries}次` : ''}${vArr(c.absent).length ? ` · 未收录${c.absent.length}轮` : ''}${c.dropped ? ` · 丢弃${c.dropped}行` : ''}`);
    page('diagnostic/coverage', {view: 'coverage', authority: 'diagnostic'}, '覆盖与失败（诊断）', [NOTE,
      ['概况', [`- 窗口${cov.length}个：${Object.entries(byStatus).sort().map(([s, n]) => `${V_COVERAGE[s] ?? safeCode(s)}${n}`).join('、') || '无'}`, `- 可见窗口${Number.isSafeInteger(meta.visibleWindows) ? meta.visibleWindows : '未知'} · 未覆盖轮次${vArr(meta.uncoveredTurns).length}`]],
      ['未完整整理的窗口', gapLines]]);
    const rej = [...cov.filter(([, c]) => c.rejected).map(([k, c]) => `- 整理 窗口${k} · 拒绝${c.rejected}行${reasonsText(c.rejections?.byReason)}`),
      ...coverageEntries(meta.evolution).filter(([, c]) => c.rejected).map(([w, c]) => `- 后台整理 波次${w} · 拒绝${c.rejected}行${reasonsText(c.rejections?.byReason ?? c.rejections)}`)];
    page('diagnostic/rejections', {view: 'rejections', authority: 'diagnostic'}, '被拒绝的行（诊断）', [NOTE, ['按窗口', rej]]);
    const KIND = {unallocatedRepayment: '未对应借款的还款', unknownOutcome: '结果未确认', possibleDuplicate: '可能重复', possibleAlias: '可能同一（别名）', gapFill: '后台补全项'};
    page('diagnostic/unresolved', {view: 'unresolved', authority: 'diagnostic'}, '未解决项（诊断）', [NOTE, ...Object.entries(KIND).map(([k, title]) => [title, unresolved.filter(u => u.kind === k).map(u => unresolvedLine(u))])]);
    modePages.push(['diagnostic/coverage', '覆盖与失败'], ['diagnostic/rejections', '被拒绝的行'], ['diagnostic/unresolved', '未解决项']);
  }
  function unresolvedLine(u) {
    const ids = vArr(u.objectIds).map(objLink).join(' ');
    if (u.kind === 'possibleAlias') return `- ${vText(u.entity)} ↔ ${vText(u.alias)}（未合并）`;
    if (u.kind === 'gapFill') return `- 波次${u.wave ?? '?'} · ${u.gapKind} · ${ids || '（无可见种子）'}${u.outcome ? ` · 结果:${u.outcome}` : ''}`;
    return `- ${ids}${u.laterStatedNew ? ' · 后一笔被说成新借款' : ''}`;
  }
  // ---- index (navigation only)
  const count = p => (pages.get(`${p}.md`)?.match(/ \^[a-z]+\d+$/gmu) ?? []).length;
  page('index', {view: 'index', ...(nav ? {} : {export_mode: mode})}, '百科索引', [
    ...(nav ? [['人物与实体', entities.map(e => `- [[${entPage.get(e.id)}|${vText(e.name)}]] · ${count(entPage.get(e.id))} 条${vArr(e.aliases).length ? ` · 别名:${e.aliases.map(vText).join('、')}` : ''}`)],
      ['物品', [...itemPage].map(([item, path]) => `- [[${path}|${vText(item)}]] · ${count(path)} 条`)],
      ['当前状态', CURRENT_PAGES.map(([key, title]) => `- [[current/${key}|${title}]] · ${count(`current/${key}`)} 条`)]] : []),
    ...(topicPages.length ? [['专题', topicPages.map(([p, n]) => `- [[${p}|${vText(n)}]] · ${count(p)} 条`)]] : []),
    ...(groupPages.length ? [['知识组', groupPages.map(([p,n])=>`- [[${p}|${vText(n)}]]`)]] : []),
    ...(branchPages.length ? [['创作分支', branchPages.map(([p,n])=>`- [[${p}|${vText(n)}]]`)]] : []),
    ...(expPages.length ? [['经验与情境', expPages.map(([p, n]) => `- [[${p}|${vText(n)}]] · ${count(p)} 条`)]] : []),
    ...(modePages.length ? [[mode === 'evolution' ? '演化' : '诊断（非权威）', modePages.map(([p, n]) => `- [[${p}|${n}]]`)]] : []),
    ['时间线', [...months.keys()].sort().map(m => `- [[timeline/${vFile(m)}|${m}]] · ${months.get(m).length} 条`)],
  ]);
  const sorted = new Map([...pages].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
  const manifest = {schema: VAULT_SCHEMA, ledgerSequence: sequence, stateHash, viewDay: day, ...(meta.scopeId ? {scopeId: String(meta.scopeId)} : {}), ...(Number.isSafeInteger(meta.visibleWindows) ? {visibleWindows: meta.visibleWindows} : {}),
    objects: objects.length, pages: [...sorted].map(([p, text]) => ({path: p, sha256: createHash('sha256').update(text).digest('hex')}))};
  sorted.set('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  // ---- F4-B2 machine-readable data: objects / relations / unresolved jsonl and the D06 manifest (fileHashes cover every
  // other file). All scoped knowledge records use ordinary entity names.
  const pubName = id => publicNames.get(id)?.name ?? null;
  const accountOf = new Map(accounts.map(a => [a.id, a]));
  const records = objects.map(o => publicRecord(o, {home: `${home(o)}.md`, pubName, itemPublic: i => itemPage.has(i), account: accountOf.get(o.id) ?? null, byId}));
  const relationRecords = relationRecordsOf({view, objects, byId});
  const jsonl = list => list.map(r => JSON.stringify(r)).join('\n') + (list.length ? '\n' : '');
  sorted.set('_data/objects.jsonl', jsonl(records));
  sorted.set('_data/relations.jsonl', jsonl(relationRecords));
  sorted.set('_data/unresolved.jsonl', jsonl(unresolved));
  if(publicGroups.length)sorted.set('_data/groups.jsonl',jsonl(publicGroups));
  if(publicExperiences.length)sorted.set('_data/experiences.jsonl',jsonl(publicExperiences));
  const relationCandidates=vArr(view?.relationCandidates).filter(r=>[r.from,r.to,...vArr(r.support)].every(id=>byId.has(id)));
  if(relationCandidates.length)sorted.set('_data/relation-candidates.jsonl',jsonl(relationCandidates));
  if(publicBranches.length)sorted.set('_data/note-branches.jsonl',jsonl(publicBranches));
  if(publicVersions.length)sorted.set('_data/note-versions.jsonl',jsonl(publicVersions));
  if(publicTopics.length)sorted.set('_data/topics.jsonl',jsonl(publicTopics.map(t=>({...t,status:t.status??'active'}))));
  const d06 = {
    schemaVersion: EXPORT_SCHEMA, exportMode: mode, scope: meta.scopeId ? String(meta.scopeId) : null,
    snapshot: {sequence, viewDay: day, visibleWindows: Number.isSafeInteger(meta.visibleWindows) ? meta.visibleWindows : null, lastVisibleTurn: Number.isSafeInteger(meta.lastVisibleTurn) ? meta.lastVisibleTurn : null},
    ledgerRevision: meta.ledgerRevision ?? null, stateHash, visibleHistoryDigest: meta.visibleHistoryDigest ?? null, formationConfigDigest: meta.formationConfigDigest ?? null,
    featureDigest: meta.featureDigest ?? null, indexRevision: meta.indexRevision ?? null,
    coverage: coverageSummary(meta.coverage, meta.uncoveredTurns),
    ...exportCounts(records, relationRecords, unresolved, [...sorted.keys()]),
    fileHashes: Object.fromEntries([...sorted].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([p, text]) => [p, createHash('sha256').update(text).digest('hex')])),
    sourceAvailability: {coverage: meta.coverage ? 'present' : 'absent', evolution: meta.evolution ? 'present' : 'absent', gapFill: meta.gapFill ? 'present' : 'absent',
      visibleHistory: meta.visibleHistoryDigest ? 'present' : 'absent', lastVisibleTurn: Number.isSafeInteger(meta.lastVisibleTurn) ? 'present' : 'absent'},
    generatedAt: typeof meta.generatedAt === 'string' ? meta.generatedAt : null,
  };
  sorted.set('_data/manifest.json', JSON.stringify(d06, null, 2) + '\n');
  return sorted;
}

// ---------------------------------------------------------------- F4-B export data helpers (pure)
const EXPORT_SCHEMA = 'che.export/v1';
const V_POSSIBLY = Object.freeze([['possiblyDone', '可能已完成'], ['possiblyCancelled', '可能已取消'], ['possiblyMoved', '可能已改期']]);
const V_OP = {done: '完成', cancelled: '取消', cancel: '取消', rescheduled: '改期', moved: '改期', settled: '结清', paid: '结清', value: '新值', update: '更新', updated: '更新', denied: '否认', expired: '失效', reopen: '重新打开'};
const V_COVERAGE = {committed: '已整理', empty: '无内容', partial: '部分收录', failed: '整理失败（待重试）', abandoned: '多次失败已放弃', deleted: '来源已删除', skipped: '跳过', linked: '已关联', unknown: '未知'};
/** A program code (failure category, rejection reason, outcome, status) is shown only when it is a short ASCII label. */
const safeCode = s => (typeof s === 'string' && /^[A-Za-z][A-Za-z0-9 _:.-]{0,60}$/u.test(s) ? s : 'other');
const reasonsText = by => (by && typeof by === 'object' ? `：${Object.entries(by).map(([r, n]) => `${safeCode(r)}×${Number(n) || 0}`).sort().join('、')}` : '');
/** Map | [[k, v]] | {k: v} -> [[number, entry]] sorted by key. */
function coverageEntries(cov) {
  const list = cov instanceof Map ? [...cov] : Array.isArray(cov) ? cov.filter(x => Array.isArray(x)) : cov && typeof cov === 'object' ? Object.entries(cov) : [];
  return list.map(([k, v]) => [Number(k), v && typeof v === 'object' ? v : {}]).filter(([k]) => Number.isFinite(k)).sort((a, b) => a[0] - b[0]);
}
function coverageSummary(cov, uncovered) {
  const byStatus = {}, list = coverageEntries(cov);
  for (const [, c] of list) { const s = safeCode(c.status ?? 'unknown'); byStatus[s] = (byStatus[s] ?? 0) + 1; }
  return {windows: list.length, byStatus: Object.fromEntries(Object.entries(byStatus).sort()), uncoveredTurns: vArr(uncovered).length};
}
/** Counts recomputable from the jsonl files (export-verify recomputes them with the same function). */
export function exportCounts(records, relations, unresolved, paths) {
  const countsByKind = Object.create(null), unresolvedCounts = Object.create(null);
  for (const r of records) countsByKind[r.kind] = (countsByKind[r.kind] ?? 0) + 1;
  for (const u of unresolved) unresolvedCounts[u.kind] = (unresolvedCounts[u.kind] ?? 0) + 1;
  return {counts: {objects: records.length, relations: relations.length, unresolved: unresolved.length, pages: paths.filter(p => p.endsWith('.md')).length},
    countsByKind: Object.fromEntries(Object.entries(countsByKind).sort()), unresolvedCounts: Object.fromEntries(Object.entries(unresolvedCounts).sort())};
}
function stateText(s) {
  return [V_OP[s.op] ?? vText(s.rawOp ?? s.op ?? ''), vAmount(s.amount), typeof s.date === 'string' ? vText(s.date) : null].filter(Boolean).join(' ');
}
const sortedTurns = list => [...new Set(vArr(list).filter(Number.isSafeInteger))].sort((a, b) => a - b);
const revisionOf = rec => createHash('sha256').update(JSON.stringify(rec)).digest('hex').slice(0, 16);
/** One scoped knowledge object record. */
function publicRecord(o, {home, pubName, itemPublic, account, byId}) {
  const status = {effective: o.effectiveStatus ?? o.status ?? null, closed: !!o.closed, closedHow: o.closed ? o.closedHow ?? null : null, closedBy: o.closed && byId.has(o.closedBy) ? o.closedBy : null,
    superseded: !!o.superseded, supersededBy: o.superseded && byId.has(o.supersededBy) ? o.supersededBy : null, outcome: o.outcome ?? null,
    possibly: V_POSSIBLY.filter(([k]) => o[k]).map(([k]) => k)};
  const rec = {id: o.id, kind: o.kind, home, text: vText(o.text), type: o.type ?? null, attribute: o.attribute ?? null,
    subjectId: o.subjectId ?? null, subject: o.subjectId ? pubName(o.subjectId) : null, fromId: o.fromId ?? null, from: o.fromId ? pubName(o.fromId) : null, toId: o.toId ?? null, to: o.toId ? pubName(o.toId) : null,
    participants: vArr(o.participantIds).filter(Boolean).map(id => ({id, name: pubName(id)})).filter(p => p.name),
    item: o.item && itemPublic(o.item) ? o.item : null, amount: o.amount && Number.isFinite(o.amount.n) ? {n: o.amount.n, unit: o.amount.unit ?? null} : null,
    nature: o.nature ?? null, due: o.effectiveDue ?? o.due ?? null, versionOf: o.versionOf && byId.has(o.versionOf) ? o.versionOf : null, status, recordedDay: o.recordedDay ?? null,
    ...(o.noteContext?{noteContext:o.noteContext}:{}),
    evidence: {turns: sortedTurns(o.turns), quoteTurn: Number.isSafeInteger(o.quoteTurn) ? o.quoteTurn : null, sourceRole: o.sourceRole ?? null},
    ...(account ? {account: {kind: account.kind ?? null, open: !!account.open, principal: account.principal ?? null, repaid: account.repaid ?? null, balance: account.balance ?? null,
      members: vArr(account.members).filter(id => byId.has(id)), repayments: vArr(account.repayments).filter(id => byId.has(id)), turns: sortedTurns(account.turns)}} : {})};
  return {id: rec.id, revision: revisionOf(rec), ...rec};
}
/** Typed relations: model-stated / inferred links, version chains, closings and S rows. A target outside the visible
 *  objects is kept with invisible:true (never silently dropped). */
function relationRecordsOf({view, objects, byId}) {
  const out = [], vis = id => byId.has(id);
  const ev = x => ({turns: sortedTurns(x.turns), quoteTurn: Number.isSafeInteger(x.quoteTurn) ? x.quoteTurn : null});
  for (const l of vArr(view?.links).filter(l => l && typeof l.id === 'string' && (vis(l.from) || vis(l.to))).slice().sort(vById)) {
    out.push({id: l.id, type: 'link', rel: l.rel ?? null, rawRel: l.rawRel ? vText(l.rawRel) : null, from: l.from, to: l.to, confidence: l.confidence ?? null, via: l.via ?? 'formation',
      window: Number.isInteger(l.window) ? l.window : null, evidence: ev(l), ...(!vis(l.from) || !vis(l.to) ? {invisible: true} : {})});
  }
  for (const o of objects) {
    if (o.versionOf) out.push({id: `v:${o.id}`, type: 'version', from: o.id, to: o.versionOf, evidence: ev(o), ...(vis(o.versionOf) ? {} : {invisible: true})});
    if (o.closed && o.closedBy) out.push({id: `c:${o.id}`, type: 'closedBy', from: o.id, to: o.closedBy, closedHow: o.closedHow ?? null, evidence: ev(o), ...(vis(o.closedBy) ? {} : {invisible: true})});
  }
  for (const s of vArr(view?.states).filter(s => s && typeof s.id === 'string').slice().sort(vById)) {
    const t = byId.get(s.target);
    out.push({id: s.id, type: 'state', op: s.op ?? null, from: s.id, to: s.target,
      ...(t ? {amount: s.amount && Number.isFinite(s.amount.n) ? {n: s.amount.n, unit: s.amount.unit ?? null} : null, date: typeof s.date === 'string' ? s.date : null} : {}),
      via: s.via ?? 'formation', window: Number.isInteger(s.window) ? s.window : null, evidence: ev(s), ...(t ? {} : {invisible: true})});
  }
  return out;
}
/** Unresolved items, each with a stable id (diffable): unallocated repayments, unknown outcomes, possible duplicates,
 *  possible aliases (public names only) and gap-fill items (ledger.gapFillState). */
function unresolvedItems({view, objects, byId, accounts, publicNames, gapFill}) {
  const out = [];
  for (const id of vArr(view?.unallocatedRepayments).map(x => (typeof x === 'string' ? x : x?.id)).filter(id => byId.has(id)).sort((a, b) => vById({id: a}, {id: b}))) out.push({id: `unalloc:${id}`, kind: 'unallocatedRepayment', objectIds: [id]});
  const unknown = new Set([...accounts.filter(a => a.outcome === 'unknown').map(a => a.id), ...objects.filter(o => o.outcome === 'unknown').map(o => o.id)]);
  for (const id of [...unknown].sort((a, b) => vById({id: a}, {id: b}))) out.push({id: `outcome:${id}`, kind: 'unknownOutcome', objectIds: [id]});
  for (const p of vArr(view?.possibleDuplicates)) {
    const pair = Array.isArray(p) ? p : vArr(p?.ids ?? p?.pair);
    if (pair.length < 2 || !byId.has(pair[0]) || !byId.has(pair[1])) continue;
    out.push({id: `dup:${pair[0]}|${pair[1]}`, kind: 'possibleDuplicate', objectIds: [pair[0], pair[1]], laterStatedNew: !!view?.possibleDuplicateFlags?.[`${pair[0]}|${pair[1]}`]?.laterStatedNew});
  }
  for (const [id, pub] of [...publicNames].sort((a, b) => (a[0] < b[0] ? -1 : 1))) for (const n of vArr(pub.possibleAliases)) out.push({id: `alias:${id}|${n}`, kind: 'possibleAlias', entityId: id, entity: pub.name, alias: n});
  for (const it of vArr(gapFill?.items)) {
    const seeds = vArr(it?.seedIds).filter(id => typeof id === 'string');
    out.push({id: `gap:${safeCode(it?.kind)}:${seeds.join(',')}:${Number.isInteger(it?.wave) ? it.wave : ''}`, kind: 'gapFill', gapKind: safeCode(it?.kind), wave: Number.isInteger(it?.wave) ? it.wave : null,
      objectIds: seeds.filter(id => byId.has(id)), outcome: typeof it?.outcome === 'string' ? safeCode(it.outcome) : null});
  }
  return out;
}
