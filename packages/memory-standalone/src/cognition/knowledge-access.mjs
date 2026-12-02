import {knowledgeEligible} from './knowledge-state.mjs';
import {relevantWindow} from './text-granularity.mjs';
// [V6 ARCH-NOTE] 语义知识索引和检索增强：实体/别名/关系/状态/账户/情境等入口与知识包组装。
// 区别于 knowledge-query 的显式机器分页 API；本文件的候选/交付限额只应约束本次处理，不能决定知识是否存在。
// Knowledge access v3 (R5 §D): a zero-LLM, pure read path over the Semantic Ledger's derived view (v3).
//
// Ownership: formation states semantics in typed rows, the ledger `view()` derives state ONCE, and this module
// only SELECTS and RENDERS. It never recomputes settlement, closure, identity or money direction, and it never
// guesses query semantics from the wording of the question: what a question asks for (a total, its scope, the
// premises it asserts) is stated by the per-question demand call and arrives here as `collection`, `scope` and
// `claims`. There is no category/domain logic, no cue regex and no classifier list.
//
// Reads, per object: kind, subject, from/to, participants, attribute/value/item, context(s) (境), nature, turns,
// quoteTurn, quote, sourceRole, recordedTurn/Day, currentFact, superseded, closed, closedHow, closedBy, cluster,
// representative, due/effectiveDue/dueText, eventTime/timeText, forwardDate, outcome, trigger; per view: links,
// aliases, mentions, clusters, accounts, possibleDuplicates, unallocatedRepayments (when present).
//
// Entry:
//   - entity-first: an entity named in the question, the needs, scope.entity or a claim subject gets a card with
//     its open accounts (balance, due) and their 比喻/属于 related lines, recent closures, 境 constraints and
//     current facts -- regardless of word overlap. When none of these names an entity (a pronoun or elided
//     subject), entities named in `recent` stand in: an unresolved scope/claim subject resolves to them, and a
//     recent entity gets a card when one of its objects is content-hit.
//   - events (and every other non-state object) enter only on content evidence: a literal attribute/item/type
//     (>= 2 chars) in question+needs, df-weighted 2-gram overlap, a 境/context gram overlap, or a vector hit.
//   - content entry respects the named subject: when the question names entities, an object that structurally
//     names only someone else (incl. 用户) is not entered by content evidence.
//   - aggregates only on `collection`, computed from `view.accounts` ONLY, filtered by scope.role/scope.entity.
//   - premise conflicts only from `claims`.
//
//   buildKnowledgeIndex(view, {aliases, coverage, uncoveredTurns}) -> KnowledgeIndex  (pure; cache by ledger version)
//   index.access({question, day, recent, needs, collection, scope, claims, recentTurns, vectorHits, visible, limits}) -> pack
//   renderKnowledgePack(pack) -> {sections:[{title, notes, lines:[{text, turns, quoteTurn, quote, sourceRole, id}]}], sourceTurns, text, chars}
//
// The pack is delivered as its own block (not a Top-K candidate). Prospective items are returned separately for
// the selector and are never rendered. The renderer enforces KNOWLEDGE_LIMITS, which the compiler mirrors.
//
// Out of scope by design (documented, not coded around):
//   - ordinal / max / min / comparison questions over collections; the aggregate enumerates and sums only.
//   - kin roles without a stated alias ("我爸" vs an entity "老爷子"); no kin tables.
//   - date wording in the question is never parsed here: the bridge resolves it into `dates` ([{from, to}]); short
//     ranges are a lookup lane, every range filters list aggregates (R8-B2).
//   - a claim subject that is a pronoun compound ("她爸") is matched only when the demand call resolves it to a
//     ledger surface; a bare unresolvable subject falls back to the entities named in `recent`.
import {readQuantities} from './numerals.mjs';
// F2-BF1: object ids are ordered by the ledger's own comparator (commit order), never as strings.
import {compareObjectIds} from './semantic-ledger.mjs';
// F4-BC1: card titles, ids and labels name an entity by its PUBLIC name only (the vault's rule).
import {publicEntityNames} from './encyclopedia.mjs';

/** Shape limits shared with the compiler (evidence_compiler_v54.py KNOWLEDGE_LIMITS). */
export const KNOWLEDGE_LIMITS = Object.freeze({maxSections: 6, maxLinesPerSection: 12, maxNotesPerSection: 4, maxHistoryVersions: 3, maxChars: 2400});
/** perEntity = max item groups on one entity card; quota = first-pass groups per card tier (the rest fills in tier order). */
export const DEFAULT_LIMITS = Object.freeze({
  maxCards: KNOWLEDGE_LIMITS.maxSections, maxChars: KNOWLEDGE_LIMITS.maxChars, perEntity: 8, aggregateRows: KNOWLEDGE_LIMITS.maxLinesPerSection,
  contextHits: 6, maxHistoryVersions: KNOWLEDGE_LIMITS.maxHistoryVersions, recentLines: 2, packageHops: 2, relatedPerAccount: 3, maxClaims: 3,
  quota: Object.freeze({open: 3, closed: 2, constraint: 4, unadmitted: 2, hit: Infinity, fact: 3, experience: 3, advice: 2, valued: 2}),
  dateHitDays: 14, staleDays: 7, situationMembers: 6,
});

/** Generic words are never entity surfaces (ledger-side name hygiene, not a query gate). */
export const GENERIC_ENTRY = new Set(['用户', '我', '你', '他', '她', '它', '我们', '你们', '大家', '同事', '朋友', '家里', '家人', '自己', '别人', '对方', '他们', '她们', '助手']);
const USER = '用户';
/** The user's self-reference in a stated claim subject (B1): resolves to the 用户 entity. */
const USER_SELF = new Set(['我', '用户', '自己', '本人', '我自己', '用户本人']);
/** Kin-word normal forms (B3): "一诺她爸" / "一诺的爸爸" / "一诺父亲" -> "一诺爸爸". Entity-name normalisation only. */
const KIN = {爸: '爸爸', 爸爸: '爸爸', 父亲: '爸爸', 老爸: '爸爸', 妈: '妈妈', 妈妈: '妈妈', 母亲: '妈妈', 老妈: '妈妈', 老公: '丈夫', 丈夫: '丈夫',
  老婆: '妻子', 妻子: '妻子', 儿子: '儿子', 女儿: '女儿', 哥: '哥哥', 哥哥: '哥哥', 姐: '姐姐', 姐姐: '姐姐', 弟: '弟弟', 弟弟: '弟弟', 妹: '妹妹', 妹妹: '妹妹',
  爷爷: '爷爷', 奶奶: '奶奶', 外公: '外公', 外婆: '外婆'};
const KIN_RE = new RegExp(`^(.+?)(?:她的|他的|的|她|他)?(${Object.keys(KIN).sort((a, b) => b.length - a.length).join('|')})$`, 'u');
export function kinNorm(name) {
  const s = norm(name);
  if (KIN[s]) return KIN[s];
  const m = s.match(KIN_RE);
  if (m && USER_SELF.has(m[1])) return KIN[m[2]];   // R9-B2: 我爸 / 我的妈妈 / 用户的父亲 -> the user's kin (爸爸 / 妈妈)
  return m && m[1] && !KIN[m[1]] ? `${m[1]}${KIN[m[2]]}` : s;
}
/** Third-person pronoun heads: the only claim subjects that may fall back to the entities named in `recent`. */
const RECENT_FALLBACK_HEADS = new Set(['他', '她', '它']);
/** "一诺爸爸" -> {name: '一诺', kin: '爸爸'} (normal forms), else null. */
const kinParts = name => { const k = kinNorm(name), m = k.match(KIN_RE); return m && m[1] && !KIN[m[1]] ? {name: m[1], kin: KIN[m[2]]} : null; };
/** A kin phrase right after a name in a text ("一诺她爸要…" -> 她爸). Built from the kin table, not a cue list. */
const KIN_AFTER_RE = new RegExp(`^(?:她的|他的|的|她|他)?(${Object.keys(KIN).sort((a, b) => b.length - a.length).join('|')})`, 'u');
const ISO_DAY = new RegExp('^\\d{4}-\\d{2}-\\d{2}$', 'u');
const dayMinus = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
const daySpan = r => Math.round((Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86400000) + 1;

/** Formation enums (R5 §A), read as stated values. Only obligation roles create money/item accounts. */
const OBLIGATION_ROLES = new Set(['借', '垫付', '借出', '借入']);
const UNREAL = new Set(['guess', 'joke', 'hypothetical', '猜测', '玩笑', '假设']);
const PLAN = new Set(['plan', '计划']);
/** Demand v2 scope roles (R5 §C). */
export const SCOPE_ROLES = Object.freeze(['借出', '借入', '别人欠我', '我欠别人', '物品', '全部']);
const SCOPE_FILTER = {
  借出: a => a.userSide === 'owed_to_user', 别人欠我: a => a.userSide === 'owed_to_user',
  借入: a => a.userSide === 'user_owes', 我欠别人: a => a.userSide === 'user_owes',
  物品: a => a.kind === 'item', 全部: () => true,
};
const SIDE = {owed_to_user: '别人欠我', user_owes: '我欠别人', third_party: '他人之间'};
/** Link relations: the view's label (Chinese or canonical English) -> canonical name. */
const REL_CANON = {
  同一: 'same', same: 'same', refers_to: 'same', 比喻: 'metaphor', metaphor: 'metaphor', alludes: 'metaphor', 属于: 'part_of', part_of: 'part_of',
  矛盾: 'contradicts', contradicts: 'contradicts', 完成: 'completes', completes: 'completes', 取消: 'cancels', cancels: 'cancels', 改期: 'reschedules',
  reschedules: 'reschedules', 更新: 'updates', updates: 'updates', 还清: 'settles', settles: 'settles', 还款: 'repays', repays: 'repays',
  履行: 'fulfils', fulfils: 'fulfils', 因果: 'causes', causes: 'causes',
};
const REL_LABEL = {same: '同一', metaphor: '比喻', part_of: '属于', contradicts: '矛盾', completes: '完成', cancels: '取消', reschedules: '改期', updates: '更新', settles: '还清', repays: '还款', fulfils: '履行', causes: '因果'};
/** Association relations an event package follows (never state). */
const PACKAGE_RELS = new Set(['metaphor', 'part_of', 'contradicts', 'repays', 'completes', 'fulfils', 'causes']);
const CLOSED_HOW = {settled: '已结清', done: '已完成', cancelled: '已取消', rescheduled: '已改期', superseded: '已更正', updated: '已更正', expired: '已失效', denied: '已否认'};
const NATURE = {reported: '转述', guess: '猜测', plan: '计划', hypothetical: '假设', joke: '玩笑', 转述: '转述', 猜测: '猜测', 计划: '计划', 玩笑: '玩笑'};
/** Document-frequency weighting: a gram present in more than max(FREQUENT_MIN, FREQUENT_SHARE * N) of the N visible
 *  objects carries no entry weight (the 今天/公司-like grams of a busy ledger). */
const FREQUENT_MIN = 3, FREQUENT_SHARE = 0.2;
/** Unit normal forms for STATED quantities (claim values, fact values). */
const UNIT_NORM = {块: '元', 块钱: '元', 千克: '公斤'};
const UNIT_SCALE = {公斤: ['斤', 2]};   // compatible units: 1公斤 = 2斤

const norm = s => String(s ?? '').normalize('NFKC').trim();
const asArray = v => (v == null ? [] : Array.isArray(v) ? v : v instanceof Set ? [...v] : [v]);
const asMap = v => (v instanceof Map ? v : v && typeof v === 'object' ? new Map(Object.entries(v)) : new Map());
const idOf = x => (x && typeof x === 'object' ? x.id : x);
const round2 = v => Math.round(v * 100) / 100;
const byTurn = (a, b) => (a.recordedTurn ?? 0) - (b.recordedTurn ?? 0) || compareObjectIds(String(a.id), String(b.id));
const lastTurn = x => Math.max(0, ...asArray(x?.turns).filter(Number.isFinite), Number.isFinite(x?.recordedTurn) ? x.recordedTurn : 0);
const relOf = l => REL_CANON[norm(l?.rel)] ?? norm(l?.rel);
const unreal = o => UNREAL.has(o?.nature);
const roleOf = o => norm(o?.role ?? o?.transfer);
const isTransfer = o => ['transfer', 'money', 'move', 'M'].includes(o?.kind);
const amountN = a => (a == null ? null : Number.isFinite(Number(a.n ?? a.value)) ? Number(a.n ?? a.value) : null);
const amountText = a => (amountN(a) === null ? '' : `${round2(amountN(a))}${a.unit ?? ''}`);
/** 境 / applicable situations of an object, as a list of strings. */
const contextsOf = o => [...asArray(o?.contexts), ...asArray(o?.context), ...asArray(o?.situation)].map(norm).filter(Boolean);
/** B5: every fact value not closed or superseded by an explicit S row is current (multi-valued attributes coexist). */
/** R11-A5 fact class (类:事实/偏好/规矩/建议), read as stated. */
const factClass = o => norm(o?.fclass ?? o?.category);
const CONSTRAINT_CLASSES = new Set(['偏好', '规矩', 'preference', 'rule']);
const isAdvice = o => o?.kind === 'fact' && (o.advice === true || ['建议', 'advice'].includes(factClass(o)));
const isCurrentFact = o => o.kind === 'fact' && knowledgeEligible(o,'objects','fact') && !unreal(o) && o.closed !== true && !o.superseded && !isAdvice(o);
/** B4: a transfer the program did not admit (unparsable, direction conflict, plan/negated...) is shown only as 原话. */
const unadmitted = o => isTransfer(o) && o.admitted === false && o.reason !== 'org_counterparty';
/** F1 (A14 方:机构): a transfer with a shop/platform/bank is never an interpersonal account, but it is a real payment or
 *  obligation: rendered as an ordinary line, listed on cards and in lists, never counted in a money total. */
const orgRow = o => isTransfer(o) && (o.reason === 'org_counterparty' || o.partyKind === 'org');
const factKey = o => `${o.subject}|${o.attribute ?? ''}|${o.item ?? ''}`;   // fact identity = (subject, attribute, item)
const isPlanned = o => PLAN.has(o.nature) || o.effectiveStatus === 'planned' || o.status === 'planned';
/** Expression modes (stated by formation as fields/enum values, never guessed from text):
 *  constraint (preference, prohibition) ->
 *  "[适用条件]"; all entries remain ordinary evidence. */
const CONSTRAINT_MODES = new Set(['constraint', 'preference', 'prohibition', '偏好', '禁忌', '约束']);
/** R11-B1: the [适用条件] label comes only from a stated class/flag (类:偏好/规矩, constraint, mode) -- never inferred from
 *  having 境 and never removed by value shape. A fact with 境 that is not a rule stays card-eligible, unlabelled. */
const isConstraint = o => !!o && (CONSTRAINT_CLASSES.has(factClass(o)) || o.constraint === true || CONSTRAINT_MODES.has(norm(o.mode)) || CONSTRAINT_MODES.has(norm(o.nature)));
const modePrefix = o => (isConstraint(o) ? '[适用条件] ' : isAdvice(o) ? '[建议] ' : '');
/** Past due and not stated done: the view's outcome 'unknown' (fallback: due before `day` while still open). */
const unconfirmed = (x, day) => x?.outcome === 'unknown' || (!!day && typeof x?.due === 'string' && ISO_DAY.test(x.due) && x.due < day);

/** 2-grams of CJK runs (and whole latin/digit words). 用户 is the ledger's structural name for the user, not evidence. */
export function grams(text) {
  const out = new Set();
  for (const run of norm(text).match(/[㐀-鿿]+|[a-z0-9]+/giu) ?? []) {
    if (!/[㐀-鿿]/u.test(run)) { if (run.length >= 2) out.add(run.toLowerCase()); continue; }
    for (let i = 0; i + 1 < run.length; i++) { const g = run.slice(i, i + 2); if (g !== USER) out.add(g); }
  }
  return out;
}

/** Every EXACT stated quantity in a ledger text or value ("放两个支架" -> [{n:2, unit:'个', literal:'两个', noun:'支架'}]),
 *  read with the shared money/quantity grammar (numerals.mjs readQuantities). F2-B2: approximate (大概三百块, 十几斤,
 *  一百二十斤左右), range (两三斤, 三四个), ordinal (周三, 第二) and digit-string quantities never become a premise, and a
 *  quantity must carry a unit. Two value-format conventions are applied on the grammar's tokens: 斤 followed by 半 or by
 *  one bare digit (六斤半 = 6.5, 九斤二 = 9.2), and a ¥/￥ prefix read as 元. `noun` is the word right after the
 *  quantity (what it counts). */
export function statedQuantities(text) {
  const s = norm(text).replace(/[¥￥]\s*(\d+(?:\.\d+)?)/gu, '$1元'), qs = readQuantities(s), out = [];
  for (let k = 0; k < qs.length; k++) {
    const q = qs[k];
    if (q.kind !== 'exact' || !q.unit || !Number.isFinite(q.value)) continue;
    let n = q.value, literal = q.literal, end = q.end;
    if (q.unit === '斤') {
      const nx = qs[k + 1];
      if (s[end] === '半') { n += 0.5; literal += '半'; end += 1; }
      else if (nx && nx.start === end && nx.kind === 'exact' && nx.unit === null && nx.literal.length === 1 && Number.isInteger(nx.value) && nx.value > 0 && nx.value < 10) { n += nx.value / 10; literal += nx.literal; end = nx.end; k++; }
    }
    const noun = s.slice(end).match(/^的?([㐀-鿿]{1,4})/u)?.[1] ?? '';
    out.push({n: round2(n), unit: UNIT_NORM[q.unit] ?? q.unit, literal, noun});
  }
  return out;
}
/** Parse a STATED quantity value ("九斤", "九斤二", "150元", "¥120", "两个") -> {n, unit, literal} | null. A bare number
 *  counts only when it is the whole value and exact. */
export function parseQuantity(text) {
  const s = norm(text), q = statedQuantities(s)[0];
  if (q) return {n: q.n, unit: q.unit, literal: q.literal};
  const all = readQuantities(s);
  const bare = all.length === 1 && all[0].start === 0 && all[0].end === s.length && all[0].kind === 'exact' && all[0].unit === null ? all[0] : null;
  return bare && Number.isFinite(bare.value) ? {n: round2(bare.value), unit: null, literal: s} : null;
}
/** Two stated quantities in compatible units -> [a, b] in one unit; a missing unit is compatible with any. */
function sameScale(a, b) {
  if (!a.unit || !b.unit || a.unit === b.unit) return [a.n, b.n];
  const conv = (x, to) => (UNIT_SCALE[x.unit]?.[0] === to ? x.n * UNIT_SCALE[x.unit][1] : null);
  if (conv(a, b.unit) !== null) return [conv(a, b.unit), b.n];
  if (conv(b, a.unit) !== null) return [a.n, conv(b, a.unit)];
  return null;
}

function aliasPairs(src) {
  if (!src) return [];
  if (src instanceof Map) return [...src.entries()].map(([alias, entity]) => ({alias, entity}));
  if (Array.isArray(src)) return src.map(a => (Array.isArray(a) ? {alias: a[0], entity: a[1]} : a)).filter(a => a?.alias && a?.entity);
  if (typeof src === 'object') return Object.entries(src).map(([alias, entity]) => ({alias, entity}));
  return [];
}

function coverageStats(cov, uncovered) {
  const entries = cov instanceof Map ? [...cov.values()] : Array.isArray(cov) ? cov.map(x => (Array.isArray(x) ? x[1] : x)) : cov && typeof cov === 'object' ? Object.values(cov) : [];
  // F2-BF2: a window that is not formed -- failed (retryable), abandoned (retries exhausted) or deleted -- leaves the
  // ledger incomplete; every such window keeps the "结果可能不完整" note.
  const stats = {windows: entries.length, failed: 0, abandoned: 0, deleted: 0, partial: 0, uncoveredTurns: uncovered ? (uncovered.size ?? uncovered.length ?? 0) : 0};
  for (const c of entries) { if (Object.hasOwn(stats, c?.status) && c.status !== 'windows' && c.status !== 'uncoveredTurns') stats[c.status]++; }
  return stats;
}

/** Structural names of an object (subject, from/to, participants), raw. */
const rawNames = o => [o.subject, o.from, o.to, o.creditor, o.debtor, ...(Array.isArray(o.participants) ? o.participants.map(p => p?.entity ?? p) : [])].map(norm).filter(Boolean);

/** Build the (pure, cacheable) index over a Semantic Ledger `view()`. */
export function buildKnowledgeIndex(view, {aliases = null, coverage = null, uncoveredTurns = null} = {}) {
  const objects = (view?.objects ?? []).filter(o => o?.id && Array.isArray(o.turns) && o.turns.length).slice().sort(byTurn);
  const byId = new Map(objects.map(o => [o.id, o]));
  // Entity surfaces: structural names, explicit aliases (-> canonical), and the view's mention-index surfaces.
  const surfaces = new Map();
  const addSurface = (s, canon = s) => { s = norm(s); if (s.length >= 2 && !GENERIC_ENTRY.has(s) && !surfaces.has(s)) surfaces.set(s, norm(canon)); };
  for (const o of objects) for (const n of rawNames(o)) addSurface(n);
  const accounts = (view?.accounts ?? []).filter(a => a?.id && Array.isArray(a.turns) && a.turns.length);
  for (const a of accounts) for (const n of [a.counterparty, a.creditor, a.debtor]) addSurface(n);
  // view.entities (program-assigned stable ids): name and aliases resolve exactly to the entity's name.
  const viewEntities = asArray(view?.entities).filter(e => e && norm(e.name));
  for (const e of viewEntities) {
    const name = norm(e.name);
    if (!GENERIC_ENTRY.has(name) && name.length >= 2) surfaces.set(name, name);
    for (const al of asArray(e.aliases).map(norm)) if (al.length >= 2 && !GENERIC_ENTRY.has(al)) surfaces.set(al, name);
  }
  for (const {alias, entity} of [...aliasPairs(view?.aliases), ...aliasPairs(aliases)]) {
    const canon = norm(entity);
    addSurface(canon);
    const al = norm(alias);
    if (al.length >= 2 && !GENERIC_ENTRY.has(al)) surfaces.set(al, surfaces.get(canon) ?? canon);
  }
  const canonOf = n => surfaces.get(norm(n)) ?? norm(n);
  const mentionIds = new Map();
  for (const [surface, ids] of asMap(view?.mentions)) {
    const s = norm(surface);
    if (s.length < 2 || GENERIC_ENTRY.has(s)) continue;
    addSurface(s);
    const canon = canonOf(s);
    if (!mentionIds.has(canon)) mentionIds.set(canon, new Set());
    for (const id of asArray(ids)) if (byId.has(id)) mentionIds.get(canon).add(id);
  }
  const involvedOf = new Map(), entities = new Map();
  for (const o of objects) {
    const names = [...new Set(rawNames(o).filter(n => !GENERIC_ENTRY.has(n)).map(canonOf))];
    involvedOf.set(o.id, names);
    for (const e of names) { if (!entities.has(e)) entities.set(e, []); entities.get(e).push(o.id); }
  }
  for (const e of viewEntities) {
    const name = norm(e.name), ids = asArray(e.objectIds).map(idOf).filter(id => byId.has(id));
    if (!ids.length) continue;
    if (!entities.has(name)) entities.set(name, []);
    for (const id of ids) {
      if (!entities.get(name).includes(id)) entities.get(name).push(id);
      if (!involvedOf.get(id).includes(name)) involvedOf.get(id).push(name);
    }
  }
  // Links (association + state, display only here) indexed per endpoint.
  const linksOf = new Map(), links = [];
  for (const l of view?.links ?? []) {
    if (!byId.has(l?.from) || !byId.has(l?.to)) continue;
    links.push(l);
    for (const end of new Set([l.from, l.to])) { if (!linksOf.has(end)) linksOf.set(end, []); linksOf.get(end).push(l); }
  }
  // Fact versions per (subject, attribute, item); text and context grams.
  const groups = new Map(), ctx = new Map(), textGrams = new Map(), docGrams = new Map();
  for (const o of objects) {
    if (o.kind === 'fact') { const k = factKey(o); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(o); }
    const cg = contextsOf(o).map(grams).filter(g => g.size);
    if (cg.length) ctx.set(o.id, cg);
    const tg = grams([o.text, o.attribute, o.value, o.item, o.quote].filter(Boolean).join('\n'));
    textGrams.set(o.id, tg);
    docGrams.set(o.id, new Set([...tg, ...cg.flatMap(g => [...g])]));
  }
  // Identity clusters exactly as the view states them (root -> member ids); objects outside any cluster are singletons.
  const rootOf = new Map(), members = new Map();
  for (const [root, ids] of asMap(view?.clusters)) {
    const known = asArray(ids).filter(id => byId.has(id));
    if (!known.length) continue;
    members.set(root, known);
    for (const id of known) rootOf.set(id, root);
  }
  for (const o of objects) {
    if (rootOf.has(o.id)) continue;
    const root = o.cluster ?? o.id;
    rootOf.set(o.id, root);
    if (!members.has(root)) members.set(root, []);
    members.get(root).push(o.id);
  }
  // Accounts (the view's single derivation of money/item/intent state): object id -> account.
  const accountOf = new Map();
  for (const a of accounts) {
    for (const id of [a.id, ...asArray(a.members).map(idOf)]) if (!accountOf.has(id)) accountOf.set(id, a);
  }
  for (const a of accounts) for (const id of [...asArray(a.repayments), ...asArray(a.updates)].map(idOf)) if (!accountOf.has(id)) accountOf.set(id, a);
  const dupPairs = [];
  for (const p of asArray(view?.possibleDuplicates)) {
    const pair = Array.isArray(p) ? p : asArray(p?.ids ?? p?.pair ?? [p?.a ?? p?.from, p?.b ?? p?.to]);
    // R13: the later account of the pair was stated as a new loan (事:新) -- kept separate, flagged for an alternative total.
    // F1-A10: flags live in view.possibleDuplicateFlags["<earlier>|<later>"] = {laterStatedNew, later}; the array
    // own-property and the object form stay as compatibility readers for one round. `later` comes from the ledger
    // (pairs are [earlier, later] in ledger order), never from quoteTurn.
    const flag = view?.possibleDuplicateFlags?.[`${pair[0]}|${pair[1]}`] ?? null;
    const laterStatedNew = !!(flag?.laterStatedNew ?? p?.laterStatedNew ?? p?.laterNew);
    const later = flag?.later ?? p?.later ?? pair[1];
    if (pair.length >= 2 && pair[0] !== pair[1]) dupPairs.push(Object.assign([pair[0], pair[1]], {laterStatedNew, later}));
  }
  const unallocated = asArray(view?.unallocatedRepayments).map(idOf).filter(id => byId.has(id));
  const cov = coverageStats(coverage ?? view?.coverage, uncoveredTurns ?? view?.uncoveredTurns);
  // Possible aliases (ungrounded, never merged): each surface stays its own entity; the pair is symmetric.
  const partners = new Map(), pair = (x, y) => { if (!partners.has(x)) partners.set(x, new Set()); partners.get(x).add(y); };
  for (const e of viewEntities) for (const raw of asArray(e.possibleAliases)) {
    const pa = norm(raw?.alias ?? raw?.name ?? raw);
    if (pa.length < 2 || GENERIC_ENTRY.has(pa)) continue;
    if (!surfaces.has(pa)) surfaces.set(pa, pa);
    const x = norm(e.name), y = surfaces.get(pa);
    if (x !== y) { pair(x, y); pair(y, x); }
  }
  // Possible-duplicate groups over accounts (union of the view's pairs); the oldest member is the counted one.
  const dupParent = new Map(), dFind = a => { while (dupParent.get(a) && dupParent.get(a) !== a) a = dupParent.get(a); return a; };
  // Ledger order (object ids are assigned in commit order); the earliest account of a group is the counted one.
  const older = (x, y) => compareObjectIds(x.id, y.id);
  for (const [x, y] of dupPairs) {
    const ax = accountOf.get(x), ay = accountOf.get(y);
    if (!ax || !ay || ax === ay || ax.kind === 'intent' || ay.kind === 'intent') continue;
    const rx = dFind(ax), ry = dFind(ay);
    if (rx !== ry) { const [keep, drop] = older(rx, ry) <= 0 ? [rx, ry] : [ry, rx]; dupParent.set(drop, keep); }
  }
  const dupFirst = new Map();
  for (const a of accounts) if (dupParent.has(a)) dupFirst.set(a.id, dFind(a));
  const laterNew = new Set();
  for (const pr of dupPairs) {
    if (!pr.laterStatedNew) continue;
    const ax = accountOf.get(pr[0]), ay = accountOf.get(pr[1]);
    const lat = accountOf.get(pr.later);
    if (ax && ay && ax !== ay) laterNew.add((lat === ax || lat === ay ? lat : older(ax, ay) <= 0 ? ay : ax).id);
  }
  const kinSurfaces = new Map();
  for (const [surf, canon] of surfaces) { const k = kinNorm(surf); if (!kinSurfaces.has(k)) kinSurfaces.set(k, canon); }
  const surfaceOrder = [...surfaces.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
  // R11-A6 view.situations: key (the 境 text) -> {kind, inferred, members [{id, kind, inferred}]}.
  const situations = new Map();
  for (const x of asArray(view?.situations)) {
    const key = norm(x?.key ?? x?.text);
    if (!key) continue;
    const members = asArray(x.entries ?? x.members ?? x.objectIds ?? x.ids).map(m => (m && typeof m === 'object' ? {id: m.id, kind: norm(m.kind), inferred: !!m.inferred} : {id: m, kind: '', inferred: false})).filter(m => byId.has(m.id));
    situations.set(key, {key, kind: norm(x.kind ?? (asArray(x.kinds).length === 1 ? x.kinds[0] : '')), inferred: !!x.inferred, members});
  }
  // F2-B1: confirmed alias rows (AKA, with their quote turns) and the program-assigned entity records.
  const aliasRowOf = possible => a => ({entity: canonOf(a.entity), rawEntity: norm(a.entity), alias: norm(a.alias), turns: asArray(a.turns), quoteTurn: a.quoteTurn ?? null, possible});
  const aliasRows = asArray(view?.aliases).filter(a => a && norm(a.entity) && norm(a.alias)).map(aliasRowOf(false));
  aliasRows.push(...asArray(view?.possibleAliases).filter(a => a && norm(a.entity) && norm(a.alias)).map(aliasRowOf(true)));
  const entityRecords = new Map(viewEntities.map(e => [norm(e.name), {id: e.id ?? null, name: norm(e.name), aliases: asArray(e.aliases).map(norm).filter(Boolean)}]));
  // Canonical entity display names.
  const pubNames = publicEntityNames(view), displayNames = new Map(), publicSurfaces = new Set();
  for (const e of viewEntities.filter(x => x.id)) {
    const pub = pubNames.get(e.id) ?? null;
    for (const n of [e.name, ...asArray(e.aliases)].map(x => norm(x)).filter(Boolean)) if (!displayNames.has(n)) displayNames.set(n, pub ? norm(pub.name) : null);
    if (pub) for (const n of [pub.name, ...pub.aliases, ...pub.possibleAliases]) publicSurfaces.add(norm(n));
  }
  const ambiguity=new Map();
  for(const r of asArray(view?.identityReviews)){
    const ids=new Set([...asArray(r.groups).map(g=>g.id),...viewEntities.filter(e=>e.id?.startsWith('pending:')&&e.objectIds?.some(id=>r.pending?.includes(id))).map(e=>e.id)]);
    const candidates=viewEntities.filter(e=>ids.has(e.id)&&pubNames.has(e.id)).map(e=>norm(e.name));
    if(candidates.length){const surface=norm(r.surface);ambiguity.set(surface,candidates);if(!surfaceOrder.includes(surface))surfaceOrder.push(surface);
      for(const g of asArray(r.groups)){const e=viewEntities.find(e=>e.id===g.id);if(e&&pubNames.has(g.id)){const qualified=norm(g.label+r.surface);if(!surfaces.has(qualified)&&!ambiguity.has(qualified)){surfaces.set(qualified,norm(e.name));surfaceOrder.push(qualified);}}}
    }
  }
  surfaceOrder.sort((a,b)=>b.length-a.length||a.localeCompare(b));
  const topics=asArray(view?.topics).filter(t=>t?.status==='active'&&knowledgeEligible(t,'topics')&&asArray(t.members).length).map(t=>({names:[t.name,...asArray(t.aliases)].map(norm).filter(n=>n.length>=2),members:asArray(t.members),anchors:asArray(t.anchors)}));
  return new KnowledgeIndex({topics,ambiguity,aliasRows, entityRecords, displayNames, publicSurfaces, situations, viewDay: typeof view?.day === 'string' ? view.day : null, kinSurfaces, objects, byId, links, linksOf, entities, involvedOf, groups, ctx, textGrams, docGrams, surfaces, surfaceOrder, rootOf, members,
    mentionIds, accounts, accountOf, dupPairs, dupFirst, laterNew, partners, unallocated, coverage: cov});
}

export class KnowledgeIndex {
  constructor(parts) { Object.assign(this, parts); Object.freeze(this); }
  get size() { return this.objects.length; }
  /** F4-BC1: the name a card may show for canonical entity / surface `e`: its public name, null when it has none. */
  displayName(e) { return this.displayNames?.has(e) ? this.displayNames.get(e) : e; }
  #surfaceShown(n) { return !this.displayNames?.has(n) || this.publicSurfaces.has(n); }

  /** Canonical entities named in a text (longest surface first, masked so a longer name never also yields its prefix). */
  findEntities(text) { return this.#scanEntities(text).entities; }

  /** Name composition: a surface that directly follows another surface (optionally joined by 的) is a relation of the
   *  preceding entity ("X妈妈" / "X的妈妈" = X's mother), not the ledger entity of that name; it is masked, not named. */
  #scanEntities(text) {
    const s = norm(text), used = new Array(s.length).fill(false), spans = [];
    for (const surf of this.surfaceOrder) {
      for (let i = s.indexOf(surf); i >= 0; i = s.indexOf(surf, i + 1)) {
        if (used.slice(i, i + surf.length).some(Boolean)) continue;
        used.fill(true, i, i + surf.length);
        spans.push({start: i, end: i + surf.length, canon: this.surfaces.get(surf), ambiguous: this.ambiguity?.get(surf)});
      }
    }
    spans.sort((a, b) => a.start - b.start);
    const named = [], heads = [];let ambiguous=false;
    for (let k = 0; k < spans.length; k++) {
      const prev = spans[k - 1], sp = spans[k];
      if (prev && (sp.start === prev.end || (sp.start === prev.end + 1 && s[prev.end] === '的'))) continue;
      if(sp.ambiguous){ambiguous=true;for(const n of sp.ambiguous)if(!named.includes(n))named.push(n);continue;}
      if (!named.includes(sp.canon)) named.push(sp.canon);
      heads.push(sp);
    }
    const masked = [...s].map((ch, i) => (used[i] ? ' ' : ch)).join('');
    // Kin compounds after a named entity ("一诺她爸" -> 一诺爸爸): used only to resolve the subject of a stated quantity.
    const kinSubjects = heads.map(sp => { const m = s.slice(sp.end).match(KIN_AFTER_RE); return m ? `${sp.canon}${KIN[m[1]]}` : null; }).filter(Boolean);
    return {entities: named, masked, kinSubjects, ambiguous};
  }

  /** First-person kin in a text ("我爸" / "我的妈妈") -> the user's kin entities (R9-B2 normal forms through kinSurfaces). */
  #firstPersonKin(text) {
    const s = norm(text), out = [];
    for (let i = s.indexOf('我'); i >= 0; i = s.indexOf('我', i + 1)) {
      const m = s.slice(i + 1).match(KIN_AFTER_RE);
      const canon = m ? this.kinSurfaces.get(KIN[m[1]]) : null;
      if (canon && !out.includes(canon)) out.push(canon);
    }
    return out;
  }

  /** A stated name (scope.entity, claim subject) -> canonical entities: exact surface, else the entities it names. */
  #resolve(name) {
    const s = norm(name);
    if (USER_SELF.has(s)) return [USER];   // B1: the user's own facts
    if (!s || GENERIC_ENTRY.has(s)) return [];
    if(this.ambiguity?.has(s))return this.ambiguity.get(s);
    if (this.surfaces.has(s)) return [this.surfaces.get(s)];
    if (this.kinSurfaces.has(kinNorm(s))) return [this.kinSurfaces.get(kinNorm(s))];
    return this.#scanEntities(s).entities;
  }

  /** The view's mention index puts `o` under `e`, and the mention is not part of a longer structural name ("X妈妈"). */
  #mentionBelongs(o, e) {
    return !!o && !!this.mentionIds.get(e)?.has(o.id) && !(this.involvedOf.get(o.id) ?? []).some(x => x !== e && x.includes(e));
  }
  #belongs(o, list) { return (this.involvedOf.get(o.id) ?? []).some(e => list.includes(e)) || list.some(e => this.#mentionBelongs(o, e)); }
  /** An account concerns `e` when e is its counterparty/creditor/debtor or one of its members structurally names e. */
  #party(a, e) {
    if ([a.counterparty, a.creditor, a.debtor].some(n => n && (this.surfaces.get(norm(n)) ?? norm(n)) === e)) return true;
    return asArray(a.members).map(idOf).some(id => { const o = this.byId.get(id); return o && this.#belongs(o, [e]); });
  }

  access({question = '', day = null, recent = '', needs = [], collection = false, scope = null, claims = [], dates = [], situationHits = [], recentTurns = [], protectedRecent = [], vectorHits = [], visible = () => true, limits = {}, exactDateMembers = true} = {}) {
    const L = {...DEFAULT_LIMITS, ...limits, quota: {...DEFAULT_LIMITS.quota, ...(limits.quota ?? {})}};
    const q = norm(question), rec = norm(recent), laneCoverage={};
    const needTexts = asArray(needs).map(norm).filter(Boolean);
    const claimList = asArray(claims).filter(c => c && typeof c === 'object').slice(0, L.maxClaims)
      .map(c => ({subject: norm(c.subject), attribute: norm(c.attribute), value: norm(c.value)}));
    const scopeIn = scope && typeof scope === 'object' && (norm(scope.role) || norm(scope.entity)) ? {role: SCOPE_ROLES.includes(norm(scope.role)) ? norm(scope.role) : null, entity: norm(scope.entity)} : null;
    // R8-B2: date ranges resolved by the bridge from the question ([{from, to}] ISO days).
    const ranges = asArray(dates).map(r => ({from: norm(r?.from), to: norm(r?.to || r?.from), text: norm(r?.text ?? r?.rawText ?? r?.source ?? '')})).filter(r => ISO_DAY.test(r.from) && ISO_DAY.test(r.to) && r.from <= r.to);
    const inRanges = (d, rs = ranges) => typeof d === 'string' && d.length >= 10 && rs.some(r => d.slice(0, 10) >= r.from && d.slice(0, 10) <= r.to);
    const now = day ?? this.viewDay;
    const visMemo = new Map();
    const vis = o => {
      if (!o) return false;
      if (!visMemo.has(o.id)) visMemo.set(o.id, o.turns.every(t => visible(t)));
      return visMemo.get(o.id);
    };
    const accVis = a => !!a && asArray(a.turns).every(t => visible(t));
    const linkVis = l => vis(this.byId.get(l.from)) && vis(this.byId.get(l.to)) && asArray(l.turns).every(t => visible(t));
    const linksOf = id => (this.linksOf.get(id) ?? []).filter(linkVis);
    const visibleObjects = this.objects.filter(vis);
    const visibleAccounts = this.accounts.filter(accVis);
    const accountOf = o => { const a = this.accountOf.get(o?.id ?? o); return accVis(a) ? a : null; };

    // ---- identity: the view's clusters; one representative per cluster ----
    const clusterOf = o => this.rootOf.get(o.id) ?? o.id;
    const membersOf = root => (this.members.get(root) ?? [root]).map(id => this.byId.get(id)).filter(vis);
    const repMemo = new Map();
    const repOf = o => {
      const root = clusterOf(o);
      if (repMemo.has(root)) return repMemo.get(root);
      const ms = membersOf(root);
      let rep = ms.find(m => m.representative === true || m.representative === m.id) ?? null;
      if (!rep) rep = [...ms].sort(byTurn).filter(m => !m.superseded).at(-1) ?? [...ms].sort(byTurn).at(-1) ?? o;
      repMemo.set(root, rep);
      return rep;
    };

    // ---- entities: question / needs / scope / claims; `recent` only stands in when none of them names one ----
    const scan = this.#scanEntities(q);
    const needScans = needTexts.map(t => this.#scanEntities(t));
    // R11-B2/R12-B5: the date phrases the bridge resolved (dates[].text) are not content words, in the question or needs.
    for (const r of ranges) if (r.text) for (const x of [scan, ...needScans]) x.masked = x.masked.split(r.text).join(' '.repeat(r.text.length));
    const recentEntities = this.findEntities(rec);
    const scopeEntities = scopeIn?.entity ? this.#resolve(scopeIn.entity) : [];
    const claimSubjects = claimList.map(c => this.#resolve(c.subject));
    const identityAmbiguous=!!(scan.ambiguous||needScans.some(x=>x.ambiguous)||scopeEntities.length>1&&this.ambiguity?.has(norm(scopeIn?.entity))||claimList.some(c=>this.ambiguity?.has(norm(c.subject))));
    const statedNamed = [...new Set([...scan.entities, ...needScans.flatMap(s => s.entities), ...scopeEntities, ...claimSubjects.flat()])].filter(e => e !== USER);
    const userClaim = claimSubjects.some(x => x.includes(USER));
    const pronounMode = !statedNamed.length && !userClaim;   // nobody named in this message: `recent` resolves the subject
    const named = statedNamed;
    // R8-B4: with no demand claims, a quantity stated in the question becomes a claim only for a resolved subject (a named
    // entity, its kin compound, or the user) and only via its counted noun; #conflicts then requires that noun to match
    // the record's attribute/item/text ("猫粮还剩五斤" has no counted noun and never becomes a claim).
    if (!claimList.length) {
      const subjects = [...new Set([...scan.kinSubjects, ...scan.entities, ...(q.includes('我') ? [USER] : [])])];
      for (const qq of statedQuantities(q)) {
        if (!qq.noun) continue;
        for (const subj of subjects) {
          if (claimList.length >= L.maxClaims) break;
          claimList.push({subject: subj, attribute: qq.noun, value: qq.literal, derived: true});
          claimSubjects.push(subj === USER ? [USER] : [subj]);
        }
      }
    }
    const objsOf = e => {
      const ids = new Set([...(this.entities.get(e) ?? []), ...[...(this.mentionIds.get(e) ?? [])].filter(id => this.#mentionBelongs(this.byId.get(id), e))]);
      return [...ids].map(id => this.byId.get(id)).filter(vis);
    };
    // Content entry respects the named subject: an object that structurally names only others (incl. 用户) is foreign.
    const foreign = o => {
      if (!named.length || this.#belongs(o, named)) return false;
      return rawNames(o).some(n => n === USER || !GENERIC_ENTRY.has(n));
    };

    // ---- content evidence (object level): literal, df-weighted grams, 境/context grams, vector ----
    // R10-B2: literal entry reads the question/needs with entity names masked (a name selects the card, it does not make
    // each of the entity's objects a hit), and only the object's own attribute/item: the row-kind label in `type`
    // (事项 / 笔记 / a money role) is shared by every row of that kind and is never evidence.
    const qAll = [scan.masked, ...needScans.map(x => x.masked), ...claimList.map(c => c.attribute)].join('\n');
    const literal = w => { const s = norm(w); return s.length >= 2 && !this.surfaces.has(s) && qAll.includes(s); };
    const literalHit = o => literal(o.attribute) || literal(o.item);
    const qGrams = new Set([...grams(scan.masked), ...needScans.flatMap(s => [...grams(s.masked)]), ...claimList.flatMap(c => [...grams(c.attribute)])]);
    const df = new Map();
    for (const o of visibleObjects) for (const g of this.docGrams.get(o.id) ?? []) df.set(g, (df.get(g) ?? 0) + 1);
    const freqCut = Math.max(FREQUENT_MIN, FREQUENT_SHARE * visibleObjects.length);
    const weighty = g => qGrams.has(g) && (df.get(g) ?? 0) <= freqCut;
    const hitScore = new Map(), hitSrc = new Map();
    const bump = (id, v, src) => { hitScore.set(id, (hitScore.get(id) ?? 0) + v); if (!hitSrc.has(id)) hitSrc.set(id, new Set()); hitSrc.get(id).add(src); };
    const eligible = visibleObjects.filter(o => !foreign(o));
    for (const o of eligible) {
      if (literalHit(o)) bump(o.id, 40, 'literal');
      const shared = [...(this.textGrams.get(o.id) ?? [])].filter(weighty).length;
      if (shared >= 2) bump(o.id, 10 + Math.min(shared, 6) * 2, 'gram');
      else if (shared === 1 && named.length && this.#belongs(o, named)) bump(o.id, 12, 'gram');   // named entity + one rare gram
    }
    // Confirmed topic membership is an entry hint, never proof of a collection predicate.
    if(!collection){const text=[q,...needTexts].join('\n');const topicMembers=new Set(),eligibleMembers=new Set();
      for(const t of this.topics??[]){if(!t.names.some(n=>text.includes(n))||![...t.members,...t.anchors].every(id=>{const o=this.byId.get(id);return vis(o);}))continue;
        const members=t.members.map(id=>this.byId.get(id)).filter(o=>vis(o)&&!foreign(o)&&!unreal(o));for(const o of members)eligibleMembers.add(o.id);
        for(const o of members.sort((a,b)=>(hitScore.get(b.id)??0)-(hitScore.get(a.id)??0)||b.recordedTurn-a.recordedTurn).slice(0,12))topicMembers.add(o.id);
      }const chosen=[...topicMembers].slice(0,24);for(const id of chosen)bump(id,45,'topic');laneCoverage.topic={eligible:eligibleMembers.size,selected:chosen.length,complete:chosen.length===eligibleMembers.size};}
    const ctxScore = new Map();
    for (const o of eligible) {
      const best = Math.max(0, ...(this.ctx.get(o.id) ?? []).map(g => [...g].filter(weighty).length));
      if (best >= 2) ctxScore.set(o.id, best);
    }
    const ctxHit = new Map([...ctxScore].sort((a, b) => b[1] - a[1] || (this.byId.get(b[0]).recordedTurn - this.byId.get(a[0]).recordedTurn)).slice(0, L.contextHits));
    laneCoverage.context={eligible:ctxScore.size,selected:ctxHit.size,complete:ctxScore.size===ctxHit.size};
    for (const [id, n] of ctxHit) bump(id, 50 + Math.min(n, 8) * 5, 'context');
    const vecHit = new Map();
    for (const h of vectorHits ?? []) {
      const id = typeof h === 'string' ? h : h?.id, score = typeof h === 'string' ? 1 : Number(h?.score ?? 1);
      const o = this.byId.get(id);
      if (vis(o) && !foreign(o) && !vecHit.has(id)) { vecHit.set(id, score); bump(id, 50 + Math.min(Math.max(score, 0), 1) * 20, 'vector'); }
    }
    // R8-B2: a date lookup ("下周三") hits objects whose event time / due / prospective date falls in a short range,
    // whoever their subject is. Long ranges ("从九月到现在") only filter list aggregates.
    const dateHit = new Set(), lookup = collection ? [] : ranges.filter(r => daySpan(r) <= L.dateHitDays);
    // A cluster's effective date is a navigation hint, not the member's own evidence date.
    // An actual event without an explicit date can use its own recording day; a plan cannot.
    const ownDate = o => {
      if (o.kind === 'intent') return o.due ?? (o.dateLive ? o.effectiveDue : null);
      if (o.kind === 'event' || isTransfer(o)) return o.eventTime ?? (o.dateLive ? o.effectiveTime : null) ?? (!isPlanned(o) && !o.timeText ? o.recordedDay : null);
      return o.eventTime ?? o.due ?? null;
    };
    const dateMembers = new Map();
    if (lookup.length) for (const o of visibleObjects) {
      if (unreal(o) || o.superseded || ['cancelled', 'denied'].includes(o.closedHow)) continue;
      const a = accountOf(o);
      if (!exactDateMembers) {
        if ([o.eventTime, o.effectiveTime, o.effectiveDue, o.due, o.prospectiveDate, o.forwardDate, a?.kind === 'intent' ? a.due : null].some(d => inRanges(d, lookup))) { dateHit.add(o.id); bump(o.id, 45, 'date'); }
        continue;
      }
      const d = ownDate(o);
      if (!inRanges(d, lookup)) continue;
      // A completed event with no explicit date on a later retelling must not be treated as a new occurrence
      // when its confirmed identity cluster contains a different explicit date.
      if (!o.eventTime && !o.due && !o.dateLive && membersOf(clusterOf(o)).some(m => m.eventTime && m.eventTime !== d)) continue;
      const key = JSON.stringify([clusterOf(o), d]);
      const prev = dateMembers.get(key);
      const priority = x => (x.recordedDay === d ? 2 : 0) + (x.sourceRole === 'user' ? 1 : 0);
      if (!prev || priority(o) > priority(prev) || (priority(o) === priority(prev) && byTurn(o, prev) < 0)) dateMembers.set(key, o);
    }
    if (exactDateMembers) for (const o of dateMembers.values()) { dateHit.add(o.id); bump(o.id, 45, 'date'); }
    // R11-B3: situation hits -- the bridge scores view.situations keys against the question; the situation's member
    // objects are content hits (subject rule as for vectors) and render under 〔适用情境：key〕.
    const sitHits = [];
    for (const h of [...asArray(situationHits)].sort((x, y) => Number(y?.score ?? 0) - Number(x?.score ?? 0))) {
      const sit = this.situations.get(norm(h?.key ?? h));
      if (!sit || sitHits.some(x => x.sit === sit)) continue;
      const score = Math.min(Math.max(Number(h?.score ?? 1), 0), 1);
      // R12-B2: closed/superseded/unreal members never; at most situationMembers per key, ranked by the member's own
      // evidence (vector/gram/literal) then recency.
      const members = sit.members.filter(m => { const o = this.byId.get(m.id); return vis(o) && !unreal(o) && !foreign(o) && !o.superseded && o.closed !== true; })
        .sort((x, y) => (hitScore.get(y.id) ?? 0) - (hitScore.get(x.id) ?? 0) || this.byId.get(y.id).recordedTurn - this.byId.get(x.id).recordedTurn)
        .slice(0, L.situationMembers);
      if (!members.length) continue;
      for (const m of members) bump(m.id, 50 + score * 20, 'situation');
      sitHits.push({sit, members});
    }
    const hit = id => (hitScore.get(id) ?? 0) > 0;
    // R8-B3/R9-B3: relevance gate -- nothing named, no scope / demand claims / dates and no object evidence. A gated
    // pack does not open on question-derived claims alone.
    const gated = !scan.entities.length && !needScans.some(x => x.entities.length) && !scopeIn && !claimList.some(c => !c.derived) && !ranges.length && !hitScore.size;
    const accountHit = a => [a.id, ...asArray(a.members).map(idOf), ...asArray(a.repayments).map(idOf), ...asArray(a.updates).map(idOf)].some(hit);

    // ---- prospective (returned, never rendered): open intents due today or triggered, planned events due today ----
    const prospective = [];
    for (const o of visibleObjects) {
      if (o.superseded || o.closed === true || o.outcome === 'unknown' || unreal(o) || repOf(o) !== o) continue;
      let reason = null, due = null;
      if (o.kind === 'intent') {
        const a = accountOf(o);
        if (a && a.open === false) continue;
        due = a?.due ?? o.effectiveDue ?? o.due ?? null;
        const tg = o.trigger ? grams(o.trigger) : new Set();
        reason = day && due === day ? 'due' : (o.trigger && (q.includes(norm(o.trigger)) || [...tg].filter(g => qGrams.has(g)).length >= 2)) ? 'trigger' : null;
      } else if (o.kind === 'event' && isPlanned(o)) {
        due = o.forwardDate !== undefined ? o.forwardDate : o.eventTime ?? null;
        reason = day && due === day ? 'planned_today' : null;
      }
      if (reason) prospective.push({id: o.id, kind: o.kind, reason, text: o.text, due, trigger: o.trigger ?? null, turns: [...o.turns], quoteTurn: o.quoteTurn, quote: o.quote, sourceRole: o.sourceRole ?? 'user'});
    }
    const prospIds = new Set(prospective.map(p => p.id));

    // ---- premise conflicts: only from the demand call's claims ----
    const claimed = new Set();
    const conflicts = gated || identityAmbiguous ? [] : this.#conflicts({claimList, claimSubjects, recentEntities, visibleObjects, recentTurns, visible, claimed});
    const seen = new Set();
    for (const c of conflicts) seen.add(c.id);

    // ---- aggregate (B2): only on `collection`. Money/item accounts only for a stated scope role or when the evidence
    // hits money/item accounts; otherwise the hit records are listed with a program count (no money summary).
    let moneySummary = null, listAggregate = null;
    if (collection && !gated && !identityAmbiguous) {
      // R12-D3: content evidence on a money/item account, or a stated scope naming a party of one; a specific money role
      // (借出/借入/别人欠我/我欠别人/物品) is itself a stated money question, but 全部 alone opens nothing.
      const moneyAccts = visibleAccounts.filter(a => a.kind === 'money' || a.kind === 'item');
      const moneyEvidence = moneyAccts.some(accountHit) || (scopeEntities.length > 0 && moneyAccts.some(a => scopeEntities.some(e => this.#party(a, e))));
      // R13-B1: scope 全部 asks for everything: the evidence list (when it has members) AND the money summary (when any
      // admitted money/item account exists), list first. A specific money role opens the summary; no role opens the
      // summary on money evidence, else the list.
      const all = scopeIn?.role === '全部';
      const moneyAgg = () => this.#aggregate({scopeIn, scopeEntities, accounts: visibleAccounts, L, day, ranges, inRanges, dupFirst: new Map([...this.dupFirst].filter(([id, f]) => accVis(this.accountOf.get(id)) && accVis(f)))});
      if (all || (scopeIn?.role && scopeIn.role !== '全部') || moneyEvidence) moneySummary = moneyAgg();
      if (all || (!moneySummary && !scopeIn?.role)) {
        // R11-B2: members = objects with the same hit() evidence as cards (>= 2 rare grams, a literal, a context, a vector or
        // situation hit), whose subject is a resolved subject of the question (scope / named entities / first-person kin /
        // 用户 when the question says 我), filtered by the date ranges. The list is evidence-derived: it never states a count.
        const listSubjects = [...new Set([...scopeEntities, ...scan.entities, ...this.#firstPersonKin(q)])];
        const userSubject = q.includes('我') || claimList.some(c => USER_SELF.has(c.subject));
        const bySubject = o => (!listSubjects.length && !userSubject) || this.#belongs(o, listSubjects) || (userSubject && rawNames(o).includes(USER));
        // R12-B2: a situation hit alone is not member-level evidence.
        const ownHit = o => [...(hitSrc.get(o.id) ?? [])].some(x => x !== 'situation');
        const items = [...new Set(eligible.filter(o => ownHit(o) && ((!isTransfer(o) && ['event', 'fact', 'note'].includes(o.kind)) || orgRow(o)) && !accountOf(o)).map(o => (o.kind === 'fact' ? o : repOf(o))))]
          .filter(o => vis(o) && !unreal(o) && !o.superseded && !['cancelled', 'denied'].includes(o.closedHow) && bySubject(o)
            && (!ranges.length || inRanges(o.eventTime ?? o.effectiveTime ?? o.recordedDay)));
        if (items.length) {
          const cap = Math.min(L.aggregateRows, KNOWLEDGE_LIMITS.maxLinesPerSection);
          const picked = items.length <= cap ? [...items].sort(byTurn)
            : [...items].sort((x, y) => (hitScore.get(y.id) ?? 0) - (hitScore.get(x.id) ?? 0) || y.recordedTurn - x.recordedTurn).slice(0, cap).sort(byTurn);
          listAggregate = {kind: 'list', label: (scopeEntities[0] && this.displayName(scopeEntities[0])) || '相关记录', families: ['记录'], sums: {listed: picked.length, matched: items.length}, ranges, scope: scopeIn ? {...scopeIn, entities: scopeEntities} : null,
            shown: picked.map(o => o.id), rowsShown: picked, rows: items.length, truncated: items.length > picked.length, coverage: {...this.coverage}};
        }
      }
    }
    const aggregates = [listAggregate, moneySummary].filter(Boolean);
    const aggregate = moneySummary ?? listAggregate;   // primary (diagnostics / compatibility); render order is `aggregates`
    for (const agg of aggregates) for (const a of agg.rowsShown) for (const id of [`acct:${a.id}`, a.id, ...asArray(a.members).map(idOf), ...asArray(a.repayments).map(idOf), ...asArray(a.updates).map(idOf)]) seen.add(id);

    // ---- items ----
    const historyFor = o => {
      if (o.kind !== 'fact' || !isCurrentFact(o)) return [];
      const wanted = hit(o.id) || claimed.has(o.id) || linksOf(o.id).some(l => relOf(l) === 'contradicts');
      if (!wanted) return [];
      const hist = (this.groups.get(factKey(o)) ?? []).filter(x => x !== o && !unreal(x) && vis(x) && (x.superseded || x.closed) && x.recordedTurn <= o.recordedTurn);
      return hist;
    };
    const objItem = (o, role, rel = null) => {const history=historyFor(o),n=Math.max(0,L.maxHistoryVersions);return {id:o.id,role,rel,obj:o,history:n?history.slice(-n):[],historyTotal:history.length};};
    const acctObj = a => {
      const src = this.byId.get(a.id) ?? asArray(a.members).map(id => this.byId.get(idOf(id))).find(Boolean) ?? null;
      const open = a.open !== false && !a.closedHow;
      const first = this.dupFirst.get(a.id);
      return {id: `acct:${a.id}`, kind: 'account', account: a, source: src, unconfirmed: open && (unconfirmed(a, day) || src?.outcome === 'unknown'),
        duplicateOf: first && first !== a && accVis(first) ? {id: first.id, quoteTurn: first.quoteTurn} : null,
        repaidUnknownTurns: a.repaidUnknown ? asArray(a.repayments).map(id => this.byId.get(idOf(id))?.quoteTurn).filter(Number.isFinite) : null,
        turns: [...a.turns], quoteTurn: a.quoteTurn, quote: a.quote, sourceRole: src?.sourceRole ?? 'user', recordedDay: src?.recordedDay ?? null};
    };
    const accountKey = a => `acct:${a.id}`;
    const markAccount = a => { seen.add(accountKey(a)); for (const id of [a.id, ...asArray(a.members).map(idOf), ...asArray(a.repayments).map(idOf), ...asArray(a.updates).map(idOf)]) seen.add(id); };
    const usable = o => !!o && vis(o) && !seen.has(o.id) && !prospIds.has(o.id);
    // Related lines of an account: its 比喻/属于 ids (view) + association links touching its members, then repayments.
    const relatedOf = a => {
      const own = new Set([a.id, ...asArray(a.members).map(idOf)]);
      const out = [], add = (id, rel) => { const o = this.byId.get(id); if (o && vis(o) && !own.has(id) && !out.some(x => x.o === o)) out.push({o, rel}); };
      for (const id of asArray(a.related).map(idOf)) {
        const l = [...own].flatMap(m => linksOf(m)).find(x => x.from === id || x.to === id);
        add(id, l ? relOf(l) : 'related');
      }
      for (const m of own) for (const l of linksOf(m)) if (['metaphor', 'part_of'].includes(relOf(l))) add(l.from === m ? l.to : l.from, relOf(l));
      for (const id of asArray(a.repayments).map(idOf)) add(id, 'repays');
      return out;
    };
    /** One account group: the account line, then up to relatedPerAccount related lines. */
    const accountGroup = (a, role) => {
      if (seen.has(accountKey(a))) return null;
      markAccount(a);
      const group = [{id: accountKey(a), role, rel: null, obj: acctObj(a), history: []}];
      for (const {o, rel} of relatedOf(a)) {
        if (group.length > L.relatedPerAccount) break;
        const ra = accountOf(o);
        if (ra === a && asArray(a.repayments).map(idOf).includes(o.id) && vis(o)) { group.push(objItem(o, 'linked', rel)); continue; }   // its own repayment
        if (!usable(o)) continue;
        if (ra && ra !== a) { if (!seen.has(accountKey(ra))) { markAccount(ra); group.push({id: accountKey(ra), role: 'linked', rel, obj: acctObj(ra), history: []}); } continue; }
        seen.add(o.id);
        group.push(objItem(o, 'linked', rel));
      }
      return group;
    };
    /** One object group: the object (its account when it belongs to one), then its association package. */
    const objectGroup = (o0, role) => {
      const a = accountOf(o0);
      if (a) return accountGroup(a, role);
      const o = o0.kind === 'fact' ? o0 : repOf(o0);
      if (!usable(o)) return null;
      const group = [objItem(o, role)];
      seen.add(o.id);
      if (o.kind === 'fact') return group;   // B5: each current value of a multi-valued attribute is its own line
      for (const m of membersOf(clusterOf(o))) seen.add(m.id);
      if (unadmitted(o)) return group;
      let frontier = [o];
      for (let hop = 1; hop <= L.packageHops && frontier.length; hop++) {
        const next = [];
        for (const x of frontier) for (const m of membersOf(clusterOf(x))) for (const l of linksOf(m.id)) {
          if (group.length >= 4) return group;
          const rel = relOf(l);
          if (!PACKAGE_RELS.has(rel)) continue;
          const other = this.byId.get(l.from === m.id ? l.to : l.from);
          if (!other || !usable(repOf(other))) continue;
          const oa = accountOf(other);
          if (oa) { if (!seen.has(accountKey(oa))) { markAccount(oa); group.push({id: accountKey(oa), role: 'linked', rel, obj: acctObj(oa), history: []}); } continue; }
          const ro = repOf(other);
          group.push(objItem(ro, 'linked', rel)); seen.add(ro.id); next.push(ro);
        }
        frontier = next;
      }
      return group;
    };
    const rank = o => (hitScore.get(o.id) ?? 0) + (o.recordedTurn ?? 0) / 1e9;
    // Money/item accounts before promises (a promise usually belongs to a loan and is shown beside it), newest first.
    const isDup = a => { const f = this.dupFirst.get(a.id); return !!f && f !== a; };
    const parentsFirst = (x, y) => Number(x.kind === 'intent') - Number(y.kind === 'intent') || Number(isDup(x)) - Number(isDup(y)) || newestAcct(x, y);
    const newestAcct = (x, y) => lastTurn(y) - lastTurn(x) || compareObjectIds(String(y.id), String(x.id));

    // R10-B3: each account line of the money collection carries its linked 比喻/属于 rows (at most 2), as on cards.
    if (moneySummary) {
      const order = {metaphor: 0, part_of: 1};
      aggregate.related = Object.fromEntries(aggregate.rowsShown.map(a => [a.id, relatedOf(a).filter(x => x.rel in order && !accountOf(x.o) && usable(x.o))
        .sort((x, y) => order[x.rel] - order[y.rel] || x.o.recordedTurn - y.o.recordedTurn).slice(0, 2)]));
      for (const xs of Object.values(aggregate.related)) for (const x of xs) seen.add(x.o.id);
    }

    // ---- entity-first cards ----
    const cards = [], budget = Math.max(0, L.maxCards - (conflicts.length ? 1 : 0) - aggregates.length);
    const entityHead = e => {
      const shown = this.displayName(e);
      return {id: `entity:${shown??e}`, title: `实体：${shown??e}`};
    };
    /** Constraints and boundaries of an entity in scope are always on its card (first, outside the perEntity cap). */
    // Always-on-card layer (R12-B1): boundaries, stated constraints (类 偏好/规矩) and advice. A fact that merely has 境 is a
    // plain fact (fact tier, unlabelled): it never takes a constraint slot and never enters a gated pack.
    const inLayer = o => isConstraint(o) || isAdvice(o);
    const modeObjs = objs => [...new Set(objs.map(o => (o.kind === 'fact' ? o : repOf(o))))].filter(o => vis(o) && !unreal(o) && inLayer(o) && (o.kind === 'fact' && !isAdvice(o) ? isCurrentFact(o) : !o.superseded && o.closed !== true));
    const buildCard = (e, constraintsOnly = false, {perEntity = L.perEntity, withPartners = true} = {}) => {
      const accts = visibleAccounts.filter(a => this.#party(a, e));
      const objs = objsOf(e);
      const facts = [...new Set(objs)].filter(o => isCurrentFact(o) && vis(o) && !inLayer(o));
      // B5: values of one (subject, attribute, item) stay together, latest first; groups ordered by evidence then recency.
      const keyLatest = new Map();
      for (const o of objs) if (o.kind === 'fact') keyLatest.set(factKey(o), Math.max(keyLatest.get(factKey(o)) ?? 0, o.recordedTurn ?? 0));
      const factRank = (x, y) => Number(hit(y.id)) - Number(hit(x.id)) || (keyLatest.get(factKey(y)) ?? 0) - (keyLatest.get(factKey(x)) ?? 0)
        || factKey(x).localeCompare(factKey(y)) || y.recordedTurn - x.recordedTurn || compareObjectIds(String(y.id), String(x.id));
      // R8-B1 ranking by evidence: content hits (any kind) first; then open accounts; then constraints/boundaries; then
      // current facts; then closures and unadmitted quotes. A stale open intent (due more than staleDays ago) or an
      // assistant-said intent appears only when it is itself content-hit.
      const staleCut = now ? dayMinus(now, L.staleDays) : null;
      const quiet = a => a.kind === 'intent' && !accountHit(a) && (acctObj(a).sourceRole === 'assistant' || (!!staleCut && typeof a.due === 'string' && ISO_DAY.test(a.due) && a.due < staleCut));
      const hitObjs = [...new Set(objs.filter(o => hit(o.id)).map(o => (o.kind === 'fact' ? o : repOf(o))))].filter(o => o.kind !== 'fact' || isCurrentFact(o)).sort((x, y) => rank(y) - rank(x));
      const tierDefs = [
        {key: 'hit', make: () => hitObjs.map(o => () => objectGroup(o, o.kind === 'fact' ? 'state' : 'primary'))},
        {key: 'open', make: () => accts.filter(a => a.open !== false && !a.closedHow && !quiet(a)).sort(parentsFirst).map(a => () => accountGroup(a, 'obligation'))},
        // R11-B3: a compact index of the entity's important experiences: past stated events that name participants.
        {key: 'experience', fill: false, make: () => [...new Set(objs.filter(o => o.kind === 'event' && !isPlanned(o) && !unreal(o) && !o.superseded && asArray(o.participants).length).map(repOf))]
          .sort((x, y) => y.recordedTurn - x.recordedTurn).map(o => () => { const g = objectGroup(o, 'experience'); if (g?.length) g[0] = {...g[0], tag: '重要经历·'}; return g; })},
        {key: 'fact', fill: false, make: () => facts.filter(o => !hit(o.id)).sort(factRank).map(o => () => objectGroup(o, 'state'))},
        {key: 'closed', make: () => accts.filter(a => (a.open === false || a.closedHow) && !quiet(a)).sort(parentsFirst).map(a => () => accountGroup(a, 'closure'))},
        // B4: the entity's unadmitted transfers appear as quotes only (未核实，未入账), never as program conclusions.
        {key: 'unadmitted', fill: false, make: () => objs.filter(o => (unadmitted(o) || orgRow(o)) && !unreal(o)).sort((x, y) => y.recordedTurn - x.recordedTurn).map(o => () => objectGroup(o, 'unadmitted'))},
      ];
      const tiers = (constraintsOnly ? [] : tierDefs).map(t => ({...t, pending: t.make(), groups: []}));
      let total = 0;
      const take = (t, max) => {
        while (t.pending.length && t.groups.length < max && total < perEntity) {
          const g = t.pending.shift()();
          if (g?.length) { t.groups.push(g); total++; }
        }
      };
      // Hits and open accounts are taken before the constraint layer is built (a hit constraint stays in the hit tier).
      for (const t of tiers.slice(0, 2)) take(t, L.quota[t.key] ?? 0);
      // Boundaries always; constraints up to quota.constraint so habits cannot flood the card.
      const modes = modeObjs(objs).filter(o => !hit(o.id)).sort((x, y) => factRank(x, y));
      // R12-D1b: the entity's latest stated events that carry a value of their own (statedQuantities on the row text) are
      // current state too, at most 2, unlabelled -- robust to a measurement written as an E row instead of an F row.
      const valuedEvents = [...new Set(objs.filter(o => o.kind === 'event' && !isPlanned(o) && !unreal(o) && !o.superseded && o.closed !== true && !hit(o.id)
        && statedQuantities(o.text).length).map(repOf))].sort((x, y) => y.recordedTurn - x.recordedTurn).slice(0, L.quota.valued ?? 2);
      // ... and current facts whose own value is a stated quantity (体重：九斤二), with or without 境.
      const valuedFacts = objs.filter(o => isCurrentFact(o) && !inLayer(o) && !hit(o.id) && statedQuantities(o.value).length).sort((x, y) => y.recordedTurn - x.recordedTurn).slice(0, L.quota.valued ?? 2);
      // R13-B3: only on the card of an entity the message names (question / needs / scope / claims), never on recent,
      // partner or gated cards, and after the boundaries and constraints.
      const valued = constraintsOnly || !named.includes(e) ? [] : [...valuedFacts, ...valuedEvents];
      const always = [...modes.filter(isConstraint).slice(0, L.quota.constraint ?? 4), ...valued,
        ...(constraintsOnly ? [] : modes.filter(isAdvice).slice(0, L.quota.advice ?? 2))].map(o => objectGroup(o, isAdvice(o) ? 'advice' : o.kind === 'event' ? 'state' : 'constraint')).filter(g => g?.length);
      for (const t of tiers.slice(2)) take(t, L.quota[t.key] ?? 0);
      for (const t of tiers) if (t.fill !== false) take(t, Infinity);
      // R11-B3 condition views: values of one (subject, attribute) that state different 境 are shown as conditions.
      const condKeys = new Map();
      for (const o of objs) if (o.kind === 'fact' && isCurrentFact(o) && contextsOf(o).length) { const k = `${o.subject}|${o.attribute}`; if (!condKeys.has(k)) condKeys.set(k, new Set()); condKeys.get(k).add(contextsOf(o).join('；')); }
      const condTag = it => { const o = it.obj; return o?.kind === 'fact' && contextsOf(o).length > 0 && (condKeys.get(`${o.subject}|${o.attribute}`)?.size ?? 0) >= 2 && !it.tag ? {...it, tag: `条件视图（${o.attribute}：${contextsOf(o).join('；')}→${o.value}）·`} : it; };
      const items = [...tiers.slice(0, 2).flatMap(t => t.groups.flat()), ...always.flat(), ...tiers.slice(2).flatMap(t => t.groups.flat())].map(condTag);
      // Possible aliases (never merged): the other surface's lines join this card, each marked as unconfirmed.
      if (withPartners) for (const p of this.partners.get(e) ?? []) {
        // B6: only when the named entity has fewer than 2 own objects, or the alias itself is in the question/needs.
        if (objs.length >= 2 && ![q, ...needTexts].some(t => t.includes(p))) continue;
        const sub = buildCard(p, constraintsOnly, {perEntity: Math.max(2, Math.floor(L.perEntity / 2)), withPartners: false});
        items.push(...sub.items.map(it => ({...it, tag: this.#surfaceShown(p) ? `（可能是同一人：${p}，未确认）` : '（可能是同一人，未确认）'})));
      }
      return {kind: 'entity', ...entityHead(e), entity: e, items};
    };
    // R10-B1: the objects scheduled on the asked date(s) form the first section, titled with the date.
    if (dateHit.size && cards.length < budget) {
      const when = o => [o.eventTime, o.effectiveTime, o.effectiveDue, o.due, o.prospectiveDate, o.forwardDate, accountOf(o)?.due].find(d => inRanges(d, lookup)) ?? '';
      const dated = [...new Set([...dateHit].map(id => this.byId.get(id)).map(o => exactDateMembers || o.kind === 'fact' ? o : repOf(o)))].sort((x, y) => (exactDateMembers ? ownDate(x).localeCompare(ownDate(y)) : when(x).localeCompare(when(y))) || byTurn(x, y));
      const items = [];
      for (const o of dated) {
        if (items.length >= L.perEntity) break;
        if (!exactDateMembers) { const g = objectGroup(o, 'date'); if (g?.length) items.push(...g); continue; }
        // Do not expand to account totals, cluster representatives, linked rows or history here.
        // Other cards can still present those independently; this card is a dated evidence list.
        if (!vis(o)) continue;
        const d = ownDate(o);
        const obj = {...o, ...(o.kind === 'intent' ? {effectiveDue: d} : {eventTime: d})};
        items.push({id: o.id, role: 'date', rel: null, obj, history: []});
        seen.add(o.id);
        const a = accountOf(o);
        if (a?.kind === 'intent' && a.id === o.id) seen.add(accountKey(a));
      }
      const label = lookup.map(r => (r.from === r.to ? md(r.from) : `${md(r.from)}至${md(r.to)}`)).join('、');
      if (items.length) cards.push({kind: 'date', id: `date:${lookup.map(r => `${r.from}..${r.to}`).join(',')}`, title: `所问日期 ${label} 的安排`, items});
    }
    for (const {sit, members} of sitHits.slice(0, 2)) {
      if (cards.length >= budget) break;
      const items = [];
      for (const m of members) {
        if (items.length >= L.perEntity) break;
        const g = objectGroup(this.byId.get(m.id), 'situation');
        if (!g?.length) continue;
        g[0] = {...g[0], tag: `[${m.kind || sit.kind || '相关'}${m.inferred || sit.inferred ? '（推断适用）' : ''}] `};
        items.push(...g);
      }
      if (items.length) cards.push({kind: 'situation', id: `situation:${sit.key}`, title: `适用情境：${sit.key}`, items});
    }
    // Pronoun mode: a recent entity with content hits gets a full card; the last two entities named in `recent`
    // always bring their constraints/boundaries (an elided subject still has to respect them).
    let cardEntities = named;
    const fullCard = new Set(named);
    if (pronounMode) {
      const hitRecent = recentEntities.filter(e => objsOf(e).some(o => hit(o.id)) || visibleAccounts.some(a => this.#party(a, e) && accountHit(a)));
      for (const e of hitRecent) fullCard.add(e);
      const withModes = recentEntities.slice(-2).filter(e => !fullCard.has(e) && modeObjs(objsOf(e)).length);
      cardEntities = [...hitRecent, ...withModes];
    }
    if (gated) cardEntities = recentEntities;
    const lastTwo = new Set(recentEntities.slice(-2));
    for (const e of cardEntities) {
      if (cards.length >= budget) break;
      // Gated: boundaries of every recent entity; constraints too for the last two (the pronoun-mode set).
      const card = gated ? (lastTwo.has(e) ? buildCard(e, true) : {items:[]}) : buildCard(e, !fullCard.has(e));
      if (card.items.length) cards.push(card);
    }
    // Content hits not on an entity card: event packages get their own card, the rest share one "related" card.
    const seeds = gated ? [] : [...new Set(visibleObjects.filter(o => hit(o.id) && (!foreign(o) || dateHit.has(o.id)) && (o.kind !== 'fact' || isCurrentFact(o))).map(o => (o.kind === 'fact' ? o : repOf(o))))].filter(o => usable(o) || (accountOf(o) && !seen.has(accountKey(accountOf(o))))).sort((a, b) => rank(b) - rank(a));
    let related = null;
    for (const o of seeds) {
      const g = objectGroup(o, 'primary');
      if (!g?.length) continue;
      if (g.length > 1 && cards.length < budget) { cards.push({kind: 'event', id: `event:${o.id}`, title: unadmitted(o) ? '相关原话（未核实）' : `事件：${o.type ?? (o.subject && this.displayName(o.subject)) ?? ''}`, items: g}); continue; }
      if (!related) { if (cards.length >= budget) continue; related = {kind: 'related', id: 'related', title: '相关知识', items: []}; cards.push(related); }
      if (related.items.length + g.length <= L.perEntity) related.items.push(...g);
    }

    // ---- working memory: raw eligible USER turns after the last formed window that name a card entity. Shown next
    // to the ledger lines, never instead of them (only an explicit ledger correction overrides a current fact); a
    // turn already quoted in the pack is not repeated.
    const quoted = new Set([...conflicts.flatMap(c => c.turns), ...(aggregate?.rowsShown ?? []).flatMap(a => a.turns),
      ...cards.flatMap(c => c.items.flatMap(i => [...i.obj.turns, ...i.history.flatMap(h => h.turns)]))]);
    const workingMemory = gated ? [] : this.#workingMemory({named: pronounMode ? cardEntities : named, recentTurns, visible, max: L.recentLines, skip: quoted});
    for (const w of workingMemory) {
      let card = cards.find(c => c.kind === 'entity' && c.entity === w.entity);
      if (!card) {
        if (cards.length >= budget) continue;
        card = {kind: 'entity', ...entityHead(w.entity), entity: w.entity, items: []};
        cards.push(card);
      }
      const obj = {id: `recent:${w.turn}`, kind: 'recent', turns: [w.turn], quoteTurn: w.turn, quote: w.quote, sourceRole: w.sourceRole, text: w.quote};
      card.items.push({id: obj.id, role: 'recent', rel: null, obj, history: []});
    }

    // A bounded, entity-independent working-memory card. Only the caller's eligible unformed tail is admitted.
    // Raw evidence remains raw: no assertion that it supersedes an established fact.
    const alreadyRecent = new Set();
    const eligibleRecent=new Set(protectedRecent.filter(t=>Number.isSafeInteger(t.turn)&&visible(t.turn)&&typeof t.user==='string'&&t.user.trim()).map(t=>t.turn));
    const protectedItems = [];
    for (const t of [...protectedRecent].sort((a,b)=>b.turn-a.turn)) {
      if (protectedItems.length >= 4) break;
      if (!Number.isSafeInteger(t.turn) || !visible(t.turn) || alreadyRecent.has(t.turn) || typeof t.user !== 'string' || !t.user.trim()) continue;
      const body=t.user.trim(),quote=relevantWindow(body,question,420)?.text??body;
      const obj = {id:`recent:${t.turn}`,kind:'recent',turns:[t.turn],quoteTurn:t.turn,quote,sourceRole:'user',text:quote,excerpt:quote!==t.user};
      protectedItems.push({id:obj.id,role:'recent',obj,history:[]});alreadyRecent.add(t.turn);
    }
    laneCoverage.protectedRecent={eligible:eligibleRecent.size,selected:protectedItems.length,complete:protectedItems.length===eligibleRecent.size&&!protectedItems.some(i=>i.obj.excerpt)};
    if (protectedItems.length) {
      // Promote the original evidence even when a named working-memory card already contains it.
      for (const c of cards) c.items = c.items.filter(i => i.role !== 'recent' || !alreadyRecent.has(i.obj.quoteTurn));
      for (let i = cards.length - 1; i >= 0; i--) if (!cards[i].items.length) cards.splice(i, 1);
      cards.push({kind:'recent',id:'recent:protected',title:'近期原话（待整理）',items:protectedItems});
    }

    const coverageNote = aggregate ? coverageText(this.coverage) : null;
    const turns = new Set([...conflicts.map(c => c.quoteTurn), ...cards.flatMap(c => c.items.flatMap(i => [i.obj.quoteTurn, ...i.history.map(h => h.quoteTurn)]))]);
    for (const agg of aggregates) for (const r of agg.rowsShown) turns.add(r.quoteTurn);
    // F3-B2: every candidate card (before the render budget) with the ids renderKnowledgePack will use. Card ids are
    // made unique on the cards themselves first, so both passes see the same ids.
    const idCount = new Map();
    for (const c of cards) { const n = (idCount.get(c.id) ?? 0) + 1; idCount.set(c.id, n); if (n > 1) c.id = `${c.id}#${n}`; }
    const cardRefs = rawCards({cards, conflicts, aggregates, coverageNote}, Math.min(L.maxHistoryVersions ?? KNOWLEDGE_LIMITS.maxHistoryVersions, KNOWLEDGE_LIMITS.maxHistoryVersions))
      .map(r => ({id: r.id, kind: r.kind, label: r.label, memberTurns: memberTurnsOf(r.groups.flat()), aggregate: r.aggregate}));
    for (const c of cards) { const ref = cardRefs.find(r => r.id === c.id); if (ref) { c.label = ref.label; c.memberTurns = [...ref.memberTurns]; } }
    return {
      cards, cardRefs, conflicts, aggregate, aggregates, prospective, coverageNote, workingMemory, laneCoverage,
      sourceTurns: [...turns].filter(Number.isFinite).sort((a, b) => a - b),
      entry: {entities: cardEntities, named, recentEntities, pronounMode, gated, needs: needTexts, collection: !!collection, scope: scopeIn, claims: claimList, dates: ranges,
        hits: [...hitScore.keys()], hitSources: Object.fromEntries([...hitSrc].map(([id, s]) => [id, [...s]])), contextHits: [...ctxHit.keys()], vectorHits: [...vecHit.keys()]},
      limits: L,
    };
  }

  /** Up to `max` most recent raw USER turns naming a card entity (verbatim, surrogate-safe excerpt). */
  // ---------------------------------------------------------------- F2-B1 knowledge-feedback helpers (W6 prep)
  // Pure query helpers over the index (no state, no I/O). Each returns [{turn, reason, sourceId, ...}]
  #feedbackOut(visible) {
    const vis = o => !!o && asArray(o.turns).every(t => visible(t));
    const out = [], seen = new Set();
    const emit = (o, item) => {
      if (!o || !vis(o) || unreal(o)) return;
      const turn = item.turn ?? o.quoteTurn;
      if (!Number.isFinite(turn)) return;
      const key = turn + '|' + o.id;   // one entry per (turn, object): the first (strongest) reason wins
      if (seen.has(key)) return;
      seen.add(key); out.push({turn, sourceId: o.id, ...item});
    };
    return {vis, out, emit};
  }
  #objsOfEntity(e, vis) {
    const ids = new Set([...(this.entities.get(e) ?? []), ...[...(this.mentionIds.get(e) ?? [])].filter(id => this.#mentionBelongs(this.byId.get(id), e))]);
    return [...ids].map(id => this.byId.get(id)).filter(vis);
  }
  #entitiesOf(input) {
    if (Array.isArray(input)) return [...new Set(input.flatMap(x => (USER_SELF.has(norm(x)) ? [USER] : this.#resolve(x))))];
    const q = norm(input), scan = this.#scanEntities(q);
    return [...new Set([...scan.entities, ...this.#firstPersonKin(q), ...(q.includes('我') ? [USER] : [])])];
  }

  /** Confirmed aliases of the entities named in the question (query expansion); possible aliases are candidate:true. */
  aliasQueriesFor(question, {visible = () => true} = {}) {
    const out = [], q = norm(question), seen = new Set();
    // record as its only evidence).
    const clean = row => [...row.turns, row.quoteTurn].filter(Number.isFinite).every(t => visible(t));
    for (const e of this.#scanEntities(q).entities) {
      const rec = this.entityRecords.get(e) ?? null, entityId = rec?.id ?? null;
      const evidence = (s, possible) => this.aliasRows.filter(r => r.possible === possible
        && ((r.entity === e && r.alias === s) || (r.rawEntity === s && (r.entity === e || r.alias === e)) || (r.rawEntity === e && r.alias === s)));
      const add = (query, reason, candidate) => {
        if (!query || query === e || seen.has(query) || q.includes(query)) return;   // nothing the question already says
        const rows = evidence(query, candidate), row = rows.find(clean);
        if (rows.length && !row) return;   // every evidence row is outside the visible cut
        seen.add(query);
        out.push({query, entity: e, entityId, reason, candidate, sourceId: entityId ?? e, turn: row?.quoteTurn ?? null});
      };
      for (const row of this.aliasRows.filter(r => r.entity === e && !r.possible)) add(row.alias, 'alias', false);
      for (const a of rec?.aliases ?? []) add(a, 'alias', false);
      for (const p of this.partners.get(e) ?? []) add(p, 'possible_alias', true);
    }
    return out;
  }

  /** Turns of objects linked by confirmed links (同一/属于/履行/因果/修订) to the objects quoted at the anchor turns, plus
   *  up to `siblings` identity-cluster siblings of each anchor object. Anchor turns themselves are not returned. */
  confirmedRelationTurns(anchorTurns, {visible = () => true, siblings = 3} = {}) {
    const anchors = new Set(asArray(anchorTurns).filter(Number.isFinite));
    const {vis, out, emit} = this.#feedbackOut(visible);
    const anchorObjs = this.objects.filter(o => vis(o) && (anchors.has(o.quoteTurn) || asArray(o.turns).some(t => anchors.has(t))));
    const anchorIds = new Set(anchorObjs.map(o => o.id));
    const RELS = new Set(['same', 'part_of', 'fulfils', 'causes', 'updates']);
    const confirmed = l => l.confidence === undefined || l.confidence === 'explicit';
    const push = (o, item) => { if (o && !anchorIds.has(o.id) && !anchors.has(o.quoteTurn)) emit(o, item); };
    for (const a of anchorObjs) {
      for (const l of this.linksOf.get(a.id) ?? []) {
        const rel = relOf(l);
        if (!RELS.has(rel) || !confirmed(l) || !asArray(l.turns).every(t => visible(t))) continue;
        push(this.byId.get(l.from === a.id ? l.to : l.from), {reason: rel === 'updates' ? 'revision' : rel, via: a.id});
      }
      for (const v of [a.versionOf, a.supersededBy, ...this.objects.filter(o => o.versionOf === a.id).map(o => o.id)]) if (v) push(this.byId.get(v), {reason: 'revision', via: a.id});
      const root = this.rootOf.get(a.id) ?? a.id;
      const sibs = (this.members.get(root) ?? []).map(id => this.byId.get(id)).filter(o => o && o.id !== a.id && vis(o)).sort((x, y) => y.recordedTurn - x.recordedTurn).slice(0, siblings);
      for (const o of sibs) push(o, {reason: 'cluster', via: a.id});
    }
    return out;
  }

  /** quoteTurn of the current fact versions of the entities in the question (or of the given entity names); the user's
   *  facts when the question says 我 (or the names include 我/用户). */
  currentStateTurns(input, {visible = () => true} = {}) {
    const {vis, out, emit} = this.#feedbackOut(visible);
    for (const e of this.#entitiesOf(input)) {
      const objs = e === USER ? this.objects.filter(o => vis(o) && o.kind === 'fact' && norm(o.subject) === USER) : this.#objsOfEntity(e, vis);
      for (const o of objs.filter(isCurrentFact).sort((x, y) => y.recordedTurn - x.recordedTurn)) emit(o, {reason: 'current_fact', entity: e, attribute: o.attribute ?? null});
    }
    return out;
  }

  /** Member (and repayment) quote turns of the admitted money/item accounts relevant to a collection question: the
   *  stated scope ({role, entity}, as input or option) when given, else the entities named in the question, else every
   *  money/item account. */
  accountMemberTurns(input, {visible = () => true, scope = null} = {}) {
    const {out, emit} = this.#feedbackOut(visible);
    const sc = input && typeof input === 'object' && !Array.isArray(input) ? input : scope;
    const accVis = a => asArray(a.turns).every(t => visible(t));
    let pool = this.accounts.filter(a => (a.kind === 'money' || a.kind === 'item') && accVis(a));
    if (sc?.role && SCOPE_FILTER[norm(sc.role)]) pool = pool.filter(SCOPE_FILTER[norm(sc.role)]);
    const ents = sc?.entity ? this.#resolve(sc.entity) : typeof input === 'string' ? this.#scanEntities(norm(input)).entities : [];
    if (ents.length) pool = pool.filter(a => ents.some(e => this.#party(a, e)));
    for (const a of pool) {
      for (const id of asArray(a.members).map(idOf)) emit(this.byId.get(id), {reason: 'account_member', accountId: a.id});
      for (const id of asArray(a.repayments).map(idOf)) emit(this.byId.get(id), {reason: 'repayment', accountId: a.id});
    }
    return out;
  }

  /** Member quote turns of the situations the bridge scored ([{key, score}]): closed, superseded and unreal members
   *  never, at most `perKey` per key (newest first). */
  situationTurns(situationHits, {visible = () => true, perKey = DEFAULT_LIMITS.situationMembers} = {}) {
    const {vis, out, emit} = this.#feedbackOut(visible);
    for (const h of [...asArray(situationHits)].sort((x, y) => Number(y?.score ?? 0) - Number(x?.score ?? 0))) {
      const sit = this.situations.get(norm(h?.key ?? h));
      if (!sit) continue;
      const members = sit.members.map(m => ({m, o: this.byId.get(m.id)})).filter(({o}) => vis(o) && !o.superseded && o.closed !== true)
        .sort((x, y) => y.o.recordedTurn - x.o.recordedTurn).slice(0, perKey);
      for (const {m, o} of members) emit(o, {reason: 'situation', key: sit.key, kind: m.kind || sit.kind || null});
    }
    return out;
  }

  #workingMemory({named, recentTurns, visible, max, skip = new Set()}) {
    if (!named.length || !Array.isArray(recentTurns) || !recentTurns.length || max <= 0) return [];
    const surfacesOf = e => [...new Set([e, ...[...this.surfaces].filter(([, c]) => c === e).map(([s]) => s)])];
    const out = [];
    const turns = recentTurns.filter(t => Number.isFinite(t?.turn) && visible(t.turn) && !skip.has(t.turn) && typeof t.user === 'string' && t.user).sort((a, b) => b.turn - a.turn);
    for (const t of turns) {
      if (out.length >= max) break;
      for (const e of named) {
        const surf = surfacesOf(e);
        if (!surf.some(s => norm(t.user).includes(s))) continue;
        out.push({entity: e, turn: t.turn, sourceRole: 'user', quote: excerpt(t.user, surf)});
        break;
      }
    }
    return out.reverse();
  }

  /** Premise conflicts from the demand call's claims only. Subject: entity/alias resolution with kin normalisation
   *  (我/用户 -> 用户; an unresolved third-person subject -> the entities named in `recent`). Compared against E/F/I
   *  objects of that subject carrying a number: facts by attribute/item (latest numeric value per (subject, attribute,
   *  item)); events/intents by item, the counted noun of the quantity, or the text (equality, containment of >= 2
   *  chars, or >= 2 shared grams). A numeric mismatch in compatible units -> 前提核对. A claimed value already stated
   *  in an unformed recent user turn is a new statement, not a premise. */
  #conflicts({claimList, claimSubjects, recentEntities, visibleObjects, recentTurns, visible, claimed}) {
    if (!claimList.length) return [];
    const unformed = (Array.isArray(recentTurns) ? recentTurns : []).filter(t => Number.isFinite(t?.turn) && visible(t.turn) && typeof t.user === 'string').map(t => norm(t.user));
    const attrMatch = (a, b) => {
      a = norm(a); b = norm(b);
      if (!a || !b) return false;
      if (a === b) return true;
      const [s, l] = a.length <= b.length ? [a, b] : [b, a];
      if (s.length >= 2 && l.includes(s)) return true;
      return [...grams(a)].filter(g => grams(b).has(g)).length >= 2;
    };
    const subjOf = o => kinNorm(this.surfaces.get(norm(o.subject)) ?? norm(o.subject));
    // A kin subject also matches an E/I row whose subject is the named person and whose text names that kin
    // ("一诺爸爸" vs E 一诺 "她爸手术要放两个支架"): the reporter's row about her father.
    const subjectIs = (o, ents) => ents.includes(subjOf(o)) || (o.kind !== 'fact' && ents.some(e => {
      const kp = kinParts(e);
      return !!kp && subjOf(o) === kp.name && Object.keys(KIN).some(k => KIN[k] === kp.kin && String(o.text ?? '').includes(k));
    }));
    const live = visibleObjects.filter(o => ['fact', 'event', 'intent'].includes(o.kind) && !unreal(o) && !o.superseded && o.closed !== true);
    const latestFact = new Map();
    for (const f of live) if (f.kind === 'fact' && parseQuantity(f.value)) { const k = factKey(f), cur = latestFact.get(k); if (!cur || byTurn(cur, f) < 0) latestFact.set(k, f); }
    // R9-B1: a claim derived from the question compares only against facts and not-yet-happened items (intents, planned
    // or future-dated events); a past event is an occurrence that a new statement cannot contradict.
    const future = o => o.kind === 'intent' || isPlanned(o) || (typeof o.eventTime === 'string' && typeof o.recordedDay === 'string' && o.eventTime > o.recordedDay);
    const others = live.filter(o => o.kind !== 'fact');
    // R9-B2: `recent` stands in only for a third-person pronoun subject (她 / 她爸 -> <recent entity>爸爸); a stated
    // first-person or named subject that does not resolve has no fallback.
    const pronounFallback = subject => {
      const t = norm(subject);
      if (!RECENT_FALLBACK_HEADS.has(t[0])) return [];
      const rest = t.slice(1).startsWith('的') ? t.slice(2) : t.slice(1);
      return rest ? (KIN[rest] ? recentEntities.map(e => `${e}${KIN[rest]}`) : []) : recentEntities;
    };
    const out = [], done = new Set();
    const push = (o, recorded, c) => {
      if (done.has(o.id)) return;
      done.add(o.id);
      out.push({id: o.id, subject: o.subject, attribute: o.attribute ?? o.item ?? c.attribute, recorded, recordedTurn: o.recordedTurn, claimed: c.value, note: '无明确更新',
        turns: [...o.turns], quoteTurn: o.quoteTurn, quote: o.quote, sourceRole: o.sourceRole ?? 'user'});
    };
    claimList.forEach((c, k) => {
      const claimQ = parseQuantity(c.value);
      if (!claimQ || !c.attribute) return;
      if (unformed.some(u => u.includes(c.value))) return;
      const ents = (claimSubjects[k].length ? claimSubjects[k] : pronounFallback(c.subject)).map(kinNorm);
      if (!ents.length) return;
      for (const f of latestFact.values()) {
        if (!subjectIs(f, ents) || (!attrMatch(c.attribute, f.attribute) && !attrMatch(c.attribute, f.item))) continue;
        const pair = sameScale(claimQ, parseQuantity(f.value));
        if (!pair) continue;
        claimed.add(f.id);
        if (Math.abs(pair[0] - pair[1]) >= 1e-9) push(f, f.value, c);
      }
      for (const o of others) {
        if (c.derived && !future(o)) continue;
        if (!subjectIs(o, ents)) continue;
        const qs = statedQuantities(o.text).filter(x => sameScale(claimQ, x));
        if (!qs.length) continue;
        const topical = qs.filter(x => attrMatch(c.attribute, x.noun) || attrMatch(c.attribute, o.item) || attrMatch(c.attribute, o.text));
        if (!topical.length) continue;
        claimed.add(o.id);
        if (topical.some(x => { const pr = sameScale(claimQ, x); return Math.abs(pr[0] - pr[1]) < 1e-9; })) continue;
        push(o, topical[0].literal, c);
      }
    });
    return out.sort((a, b) => a.recordedTurn - b.recordedTurn);
  }

  /** Collection aggregate from view.accounts ONLY (money and item accounts of obligation roles), filtered by the
   *  stated scope. No scope -> every money account grouped by the user's side, side by side, plus item accounts. */
  #aggregate({scopeIn, scopeEntities, accounts, L, day, dupFirst, ranges = [], inRanges = () => true}) {
    const eligibleAcct = a => (a.kind === 'money' || a.kind === 'item') && (!a.role || OBLIGATION_ROLES.has(roleOf(a))) && (!scopeIn?.role || SCOPE_FILTER[scopeIn.role](a));
    const all = accounts.filter(eligibleAcct);
    let pool = all;
    // R9-B4: a stated date range keeps the accounts opened in it (origin event time, else its recorded day).
    if (ranges.length) pool = pool.filter(a => { const o = this.byId.get(a.id) ?? this.byId.get(idOf(asArray(a.members)[0])); return inRanges(o?.eventTime ?? o?.recordedDay); });
    if (scopeIn?.entity) pool = pool.filter(a => scopeEntities.some(e => this.#party(a, e)));
    if (!pool.length) return null;
    // Possible aliases are never merged: accounts filed under a possible alias of the scope entity are only disclosed.
    const partnerNames = [...new Set(scopeEntities.flatMap(e => [...(this.partners.get(e) ?? [])]))].filter(p => !scopeEntities.includes(p));
    const inPool = new Set(pool.map(a => a.id));
    const partnerAccts = scopeIn?.entity ? all.filter(a => !inPool.has(a.id) && partnerNames.some(p => this.#party(a, p))) : [];
    // Possible-duplicate groups (view.possibleDuplicates, display only): the oldest member is counted, the others are
    // listed but kept out of the totals; the "if they are different" total is stated next to the counted one.
    const dupOf = new Map();
    for (const a of pool) { const f = dupFirst.get(a.id); if (f && f !== a && inPool.has(f.id)) dupOf.set(a.id, f); }
    const sums = {};
    const unsure = new Set();
    const groupOf = a => (a.kind === 'item' ? `item:${a.userSide ?? 'third_party'}` : a.userSide ?? 'third_party');
    for (const a of pool) {
      const g = (sums[groupOf(a)] ??= {count: 0, open: 0, closed: 0, unknownPrincipal: 0, unknownBalance: 0, unconfirmed: 0, repaidUnknown: 0, duplicates: 0, units: {}, ifSeparate: {}});
      const dup = dupOf.has(a.id);
      const open = a.open !== false && !a.closedHow;
      if (dup) g.duplicates++;
      else { g.count++; if (open) g.open++; else g.closed++; }
      const src = this.byId.get(a.id);
      const isUnsure = open && (unconfirmed(a, day) || src?.outcome === 'unknown');
      if (isUnsure) { unsure.add(a.id); if (!dup) g.unconfirmed++; }
      if (a.kind === 'item') continue;
      const p = amountN(a.principal);
      if (p === null) { if (!dup) g.unknownPrincipal++; continue; }
      const unit = a.principal.unit ?? '元';
      for (const [bucket, take] of [[g.ifSeparate, true], [g.units, !dup]]) {
        if (!take) continue;
        const u = (bucket[unit] ??= {principal: 0, repaid: 0, balance: 0, unconfirmed: 0, repaidUnknown: 0});
        u.principal = round2(u.principal + p);
        if (bucket === g.units) { const c = ((g.unitCounts ??= {})[unit] ??= {count: 0, ru: 0}); c.count++; if (open && a.repaidUnknown) c.ru++; }
        const repaid = amountN(a.repaid);
        if (!open && a.closedHow === 'settled') { u.repaid = round2(u.repaid + (repaid ?? p)); continue; }
        if (repaid !== null && (!a.repaid.unit || a.repaid.unit === unit)) u.repaid = round2(u.repaid + repaid);
        if (!open) continue;   // cancelled / superseded: not outstanding
        // R8-B5: a repayment exists but its amount/clearance was not stated: a separate bucket, never 未还.
        if (a.repaidUnknown) { if (bucket === g.units) g.repaidUnknown++; u.repaidUnknown = round2(u.repaidUnknown + p); continue; }
        const bal = amountN(a.balance);
        if (bal === null) { if (bucket === g.units) g.unknownBalance++; }
        else if (isUnsure) u.unconfirmed = round2(u.unconfirmed + bal);   // past due, not stated repaid: never called 未还
        else u.balance = round2(u.balance + bal);
      }
    }
    for (const g of Object.values(sums)) if (!g.duplicates) delete g.ifSeparate;
    // R13: a suspected duplicate whose own row was stated as a new loan gets an explicit alternative: the confirmed total
    // still excludes it, and "if they are two loans" states the total with it.
    // F1-B6: every hypothesis is computed once, per side and unit, with principal AND outstanding:
    //   confirmed (no suspected duplicate) · confirmed + the unflagged duplicates ("若不是同一笔")
    //   · confirmed + each flagged one ("若是两笔") · all separate (when two or more duplicates include a flagged one).
    const alternatives = [], duplicateTotals = {};
    const plus = (t, p, b) => ({principal: round2(t.principal + p), balance: t.balance === null || b === null ? null : round2(t.balance + b)});
    for (const a of pool) {
      if (!dupOf.has(a.id) || a.kind === 'item') continue;
      const n = amountN(a.principal);
      if (n === null) continue;
      const unit = a.principal.unit ?? '元', side = groupOf(a), g = sums[side];
      const open = a.open !== false && !a.closedHow;
      const bal = open ? amountN(a.balance) : 0;   // a closed account has nothing outstanding
      const d = ((duplicateTotals[side] ??= {})[unit] ??= {confirmed: {principal: g.units[unit]?.principal ?? 0, balance: g.units[unit]?.balance ?? 0}, plainCount: 0, plain: null, flagged: [], all: null});
      d.plain ??= {...d.confirmed}; d.all ??= {...d.confirmed};
      if (this.laterNew.has(a.id)) {
        const alt = {side, id: a.id, quoteTurn: a.quoteTurn, firstTurn: dupOf.get(a.id).quoteTurn, amount: n, balance: bal, unit, ...plus(d.confirmed, n, bal)};
        alt.total = alt.principal;
        d.flagged.push(alt); alternatives.push(alt);
      } else { d.plainCount++; d.plain = plus(d.plain, n, bal); }
      d.all = plus(d.all, n, bal);
    }
    for (const units of Object.values(duplicateTotals)) for (const d of Object.values(units)) d.showAll = d.flagged.length >= 2 || (d.flagged.length >= 1 && d.plainCount >= 1);
    const newestFirst = (x, y) => lastTurn(y) - lastTurn(x) || compareObjectIds(String(y.id), String(x.id));
    const cap = Math.min(L.aggregateRows, KNOWLEDGE_LIMITS.maxLinesPerSection);
    const counted = pool.filter(a => !dupOf.has(a.id)), dups = pool.filter(a => dupOf.has(a.id));
    // Never hide either account of a suspected-duplicate pair: both rows are listed before any other row is truncated.
    const pairRows = new Set([...dups, ...dups.map(a => dupOf.get(a.id))]);
    const picked = [...[...pairRows].sort(newestFirst), ...counted.filter(a => !pairRows.has(a)).sort(newestFirst)].slice(0, cap).sort((x, y) => (x.quoteTurn ?? 0) - (y.quoteTurn ?? 0) || compareObjectIds(String(x.id), String(y.id)));
    const families = Object.keys(sums).map(k => (k.startsWith('item:') ? '物品' : SIDE[k] ?? k)).filter((v, i, xs) => xs.indexOf(v) === i);
    const entity = scopeEntities[0] ? this.displayName(scopeEntities[0]) : null;   // F4-BC1: public name only
    const label = [entity, scopeIn?.role ?? '钱物往来'].filter(Boolean).join('·');
    return {
      ranges, unconfirmed: [...unsure], label, families, scope: scopeIn ? {...scopeIn, entities: scopeEntities} : null, sums,
      duplicateOf: Object.fromEntries([...dupOf].map(([id, f]) => [id, {id: f.id, quoteTurn: f.quoteTurn}])), alternatives, duplicateTotals,
      repaidUnknownTurns: Object.fromEntries(pool.filter(a => a.repaidUnknown).map(a => [a.id, asArray(a.repayments).map(id => this.byId.get(idOf(id))?.quoteTurn).filter(Number.isFinite)])),
      possibleAliasAccounts: partnerAccts.map(a => ({id: a.id, name: (n => (n && this.#surfaceShown(n) ? n : '未公开的名字'))(partnerNames.find(p => this.#party(a, p))), quoteTurn: a.quoteTurn})),
      shown: picked.map(a => a.id), rowsShown: picked, sources: picked.map(a => this.byId.get(a.id) ?? asArray(a.members).map(id => this.byId.get(idOf(id))).find(Boolean) ?? null), rows: pool.length, truncated: pool.length > picked.length, coverage: {...this.coverage},
      unallocated: this.unallocated.filter(id => !scopeEntities.length || scopeEntities.some(e => this.#belongs(this.byId.get(id), [e]))).map(id => this.byId.get(id)),
    };
  }
}

/** F2-B1 exported helpers (pure; same contracts as the KnowledgeIndex methods). */
export const aliasQueriesFor = (index, question, opts) => index.aliasQueriesFor(question, opts);
export const confirmedRelationTurns = (index, anchorTurns, opts) => index.confirmedRelationTurns(anchorTurns, opts);
export const currentStateTurns = (index, input, opts) => index.currentStateTurns(input, opts);
export const accountMemberTurns = (index, input, opts) => index.accountMemberTurns(input, opts);
export const situationTurns = (index, situationHits, opts) => index.situationTurns(situationHits, opts);

/** A verbatim excerpt of a raw turn around the first entity mention (whole text when short). Counts code points,
 *  so a surrogate pair is never split (the excerpt stays a verbatim substring). */
function excerpt(text, surfaces, n = 160) {
  const s = String(text ?? ''), cps = Array.from(s);
  if (cps.length <= n) return s;
  const at16 = Math.min(...surfaces.map(x => s.indexOf(x)).filter(i => i >= 0), s.length);
  const at = Array.from(s.slice(0, at16)).length;
  const start = Math.max(0, Math.min(at - 40, cps.length - n));
  return cps.slice(start, start + n).join('');
}

function coverageText(c) {
  const gaps = [c.failed ? `${c.failed}个窗口整理失败` : '', c.abandoned ? `${c.abandoned}个窗口多次失败已放弃` : '', c.deleted ? `${c.deleted}个窗口的来源已删除` : '',
    c.partial ? `${c.partial}个窗口部分未收录` : ''].filter(Boolean);
  return gaps.length ? `合计仅基于已整理的记录；语义整理有${gaps.join('、')}，结果可能不完整` : '合计基于已整理的记录';
}

// ---------------- rendering ----------------
/** Formatting only: a YYYY-MM-DD date shown as MM-DD. */
const md = d => (typeof d === 'string' && ISO_DAY.test(d) ? d.slice(5) : d || '?');
/** A resolved date, or the unresolved relative wording anchored to the day it was recorded. */
const anchored = (resolved, text, recordedDay) => resolved || (text ? `记于${md(recordedDay)}，原话说‘${text}’` : null);
const natureText = o => (NATURE[o.nature] && !(o.kind === 'intent' && PLAN.has(o.nature)) && !(o.kind === 'event' && PLAN.has(o.nature)) ? `（${NATURE[o.nature]}）` : '');

/** One phrase per transfer role, stated direction (出方 -> 入方). */
function flowPhrase(role, from, to) {
  const f = from || '?', t = to || '?';
  return {借: `${f}借给${t}`, 借出: `${f}借给${t}`, 借入: `${f}借给${t}`, 垫付: `${f}替${t}垫付`, 还: `${f}还给${t}`, 还款: `${f}还给${t}`, 付款: `${f}付给${t}`, 赠与: `${f}送给${t}`, 分摊: `${f}与${t}分摊`}[role] ?? `${role} ${f}→${t}`;
}

function accountBody(a, src, unsure = false, repaidUnknownTurns = null) {
  if (a.kind === 'intent') {
    const due = anchored(a.due, a.dueText, src?.recordedDay) ?? '未定';
    const old = asArray(a.dueSuperseded).length ? `（原定${asArray(a.dueSuperseded).map(d => md(d?.due ?? d?.date ?? d)).join('、')}，已改期）` : '';
    const status = a.open !== false && !a.closedHow ? (possibly(a) ?? possibly(src) ?? (unsure ? '已过期限，未确认是否已办' : '未完成')) : CLOSED_HOW[a.closedHow] ?? '已关闭';
    return `待办：${src?.text ?? a.item ?? ''}｜到期${due}${old}｜${status}${src ? natureText(src) : ''}`;
  }
  const side = SIDE[a.userSide] ? `${SIDE[a.userSide]}｜` : '';
  const what = a.kind === 'item' ? (a.item ? ` ${a.item}` : '') : amountN(a.principal) !== null ? ` ${amountText(a.principal)}` : '（金额未说明）';
  const open = a.open !== false && !a.closedHow;
  let status;
  if (a.kind === 'item') status = open ? (unsure ? '已过约定日期，未确认是否已还' : '未归还') : a.closedHow === 'settled' ? '已归还' : CLOSED_HOW[a.closedHow] ?? '已关闭';
  else if (!open) status = CLOSED_HOW[a.closedHow] ?? '已关闭';
  else if (a.repaidUnknown) status = `有还款记录（${(repaidUnknownTurns ?? []).map(t => `[T${t}]`).join('') || '见记录'}，金额/是否还清未说明）`;
  else if (unsure) status = `已过约定日期，未确认是否已还${amountN(a.repaid) ? `（记录中已还${amountText(a.repaid)}）` : ''}`;
  else if (amountN(a.balance) !== null) status = amountN(a.repaid) ? `未结清：已还${amountText(a.repaid)}，未还${amountText(a.balance)}` : `未结清：未还${amountText(a.balance)}`;
  else status = amountN(a.repaid) ? `未结清：已还${amountText(a.repaid)}，余额未知` : '未结清';
  const due = a.due || a.dueText ? `｜约定${anchored(a.due, a.dueText, src?.recordedDay)}` : '';
  const old = asArray(a.dueSuperseded).length ? `（原定${asArray(a.dueSuperseded).map(d => md(d?.due ?? d?.date ?? d)).join('、')}，已改期）` : '';
  const upd = asArray(a.updates).length ? '｜金额按更正' : '';
  return `${side}${a.owes ? `${a.debtor ?? '?'}欠${a.creditor ?? '?'}` : flowPhrase(roleOf(a), a.creditor, a.debtor)}${what}｜${status}${due}${old}${upd}`;
}

/** R11-A2: an evolution-inferred completion/cancellation/move is shown as unverified, never as closed. */
const possibly = o => {
  if (o?.possiblyDone) return '可能已完成（未核实）';
  if (o?.possiblyCancelled) return '可能已取消（未核实）';
  if (!o?.possiblyMoved) return null;
  const to = o.possiblyMoved.date ? md(o.possiblyMoved.date) : o.possiblyMoved.dateText;   // R12-B3: show the new date
  return to ? `可能已改期至${to}（未核实）` : '可能已改期（未核实）';
};
function objectStatus(o) {
  if (o.closed === true || o.closedHow) return CLOSED_HOW[o.closedHow] ?? '已关闭';
  if (possibly(o)) return possibly(o);
  if (o.outcome === 'unknown') return isTransfer(o) ? '未确认是否已还' : '已过期限，未确认是否已办';
  if (o.kind === 'intent') return '未完成';
  if (isPlanned(o)) return '计划中';
  return '';
}

function body(o) {
  if (o.kind === 'account') return `${o.duplicateOf ? `疑似与[T${o.duplicateOf.quoteTurn}]为同一笔（未确认，未计入合计）｜` : ''}${accountBody(o.account, o.source, !!o.unconfirmed, o.repaidUnknownTurns)}`;
  if(o.identityUncertain)return `${o.subject??''}：身份待确认，以下仅为原话，不用于状态或账目合并`;
  const nat = natureText(o);
  if (o.kind === 'note') return `${o.subject ? `${o.subject}：` : ''}${o.text ?? ''}${nat}（记于${o.recordedDay ?? '?'}）`;
  if (o.kind === 'fact') {
    const head = o.attribute && o.value != null ? `${o.subject}·${o.attribute}${o.item && !String(o.attribute).includes(o.item) ? `（${o.item}）` : ''}：${o.value}` : o.text ?? '';
    const ctx = contextsOf(o).length ? `｜适用：${contextsOf(o).join('；')}` : '';
    return `${head}${nat}${ctx}（记于${o.recordedDay ?? '?'}）`;
  }
  if (o.kind === 'intent') {
    const due = anchored(o.effectiveDue ?? o.due, o.dueText, o.recordedDay) ?? '未定';
    return `待办：${o.text}｜到期${due}｜${objectStatus(o)}${nat}`;
  }
  if (isTransfer(o)) {
    const when = anchored(o.eventTime, o.timeText, o.recordedDay) ?? o.recordedDay ?? '';
    const what = [amountText(o.amount), o.item].filter(Boolean).join(' ');
    const clr = {full: '（全部）', partial: '（部分）', 全部: '（全部）', 部分: '（部分）'}[o.clearance] ?? '';
    const st = objectStatus(o);
    return `${when} ${o.owes ? `${o.to ?? '?'}欠${o.from ?? '?'}` : flowPhrase(roleOf(o), o.from, o.to)}${what ? ` ${what}` : ''}${clr}${st ? `｜${st}` : ''}${nat}`.trim();
  }
  const when = anchored(o.eventTime, o.timeText, o.recordedDay) ?? o.recordedDay ?? '';
  const st = objectStatus(o);
  return `${when} ${o.text ?? ''}${st ? `｜${st}` : ''}${nat}`.trim();
}

function line(o, prefix = '') {
  const role = (o.sourceRole ?? 'user') === 'assistant' ? '（助手所说）' : '';
  // B4: never the model's direction text or role for a row the program did not admit.
  if (unadmitted(o)) return {text: `[T${o.turns.join(',')}] ${prefix}原话：「${String(o.quote ?? '')}」（未核实，未入账）${role}`, turns: [...o.turns], quoteTurn: o.quoteTurn, quote: o.quote, sourceRole: o.sourceRole ?? 'user', id: o.id};
  return {
    text: `[T${o.turns.join(',')}] ${modePrefix(o)}${prefix}${body(o)} 原话${JSON.stringify(String(o.quote ?? ''))}${role}`,
    turns: [...o.turns], quoteTurn: o.quoteTurn, quote: o.quote, sourceRole: o.sourceRole ?? 'user', id: o.id,
  };
}

function recentLine(o) {
  const role = o.sourceRole === 'assistant' ? '（助手所说）' : '';
  return {text: `[T${o.turns.join(',')}] 近期原话（尚未整理）：原话${JSON.stringify(String(o.quote ?? ''))}${o.excerpt?'（原文截取）':''}${role}`, turns: [...o.turns], quoteTurn: o.quoteTurn, quote: o.quote, sourceRole: o.sourceRole, id: o.id,excerpt:o.excerpt===true};
}

const clip = (s, n = 240) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function listSection(agg, coverageNote) {
  const misc = [(coverageNote ?? '').replace('合计', '计数')].filter(Boolean);
  // R11-B2: membership is evidence-derived, so no program count is ever stated for a list.
  const notes = [`列出${agg.shown.length}条相关记录${agg.truncated ? '（未全部列出）' : ''}；按证据检出，不是程序计数；是否属于所问的集合、有几样由回答判断`];
  if (misc.length) notes.push(clip(`口径：${misc.join('；')}`));
  return {title: `集合·${agg.label}（程序列出相关记录）`, notes, groups: agg.rowsShown.map(o => [line(o)])};
}

function aggregateSection(agg, coverageNote) {
  if (agg.kind === 'list') return listSection(agg, coverageNote);
  const notes = [], misc = [];
  // R9-B5: accounts with a repayment of unstated amount are a separate statement, never folded into 已还/未还 figures.
  const unitsText = g => Object.entries(g.units).map(([u, x]) => {
    const c = g.unitCounts?.[u] ?? {count: 0, ru: 0}, ruText = c.ru ? `${c.ru}笔有还款记录、金额未说明` : '';
    if (c.ru && c.ru === c.count) return `本金合计${x.principal}${u}；${ruText}，未还金额未知`;
    const known = `本金合计${x.principal}${u}，已还${x.repaid}${u}，未还${x.balance}${u}${x.unconfirmed ? `，另有${x.unconfirmed}${u}已过约定日期、未确认是否已还` : ''}`;
    return c.ru ? `${known}；另有${ruText}（本金${x.repaidUnknown}${u}），未计入已还/未还` : known;
  }).join('；');
  const sides = agg.scope?.role && agg.scope.role !== '全部' ? Object.keys(agg.sums).filter(k => !k.startsWith('item:')) : ['owed_to_user', 'user_owes', ...Object.keys(agg.sums).filter(k => k === 'third_party')];
  for (const side of sides) {
    const g = agg.sums[side];
    if (side === 'third_party') { if (g) misc.push(`他人之间${g.count}笔（与用户无直接借贷，不计入用户合计）`); continue; }
    if (!g) { if (!agg.scope?.role || agg.scope.role === '全部') notes.push(`[程序计算] ${SIDE[side]}：0笔`); continue; }
    const extra = [g.closed ? `其中${g.closed}笔已结清/关闭` : '', g.unknownPrincipal ? `${g.unknownPrincipal}笔金额未说明，未计入合计` : '', g.unknownBalance ? `${g.unknownBalance}笔余额未知，未计入未还` : ''].filter(Boolean).join('；');
    // F1-B6: the renderer only prints the totals computed in #aggregate (principal and outstanding together).
    const tot = (t, u) => `${t.principal}${u}（未还${t.balance === null ? '金额未知' : `${t.balance}${u}`}）`;
    const dupText = Object.entries(agg.duplicateTotals?.[side] ?? {}).map(([u, d]) =>
      (d.plainCount ? `；另有${d.plainCount}笔疑似与已列记录为同一笔，未计入；若不是同一笔，合计为${tot(d.plain, u)}` : '')
      + d.flagged.map(x => `；另有一笔${x.amount}${u}[T${x.quoteTurn}]被标为新借款，可能与先前一笔[T${x.firstTurn}]重复，未计入；若是两笔则合计${tot(x, u)}`).join('')
      + (d.showAll ? `；若以上${d.plainCount + d.flagged.length}笔都是不同的借款，合计为${tot(d.all, u)}` : '')).join('');
    notes.push(`[程序计算] ${SIDE[side]}：${g.count}笔${unitsText(g) ? `，${unitsText(g)}` : ''}${extra ? `（${extra}）` : ''}${dupText}`);
  }
  const items = Object.entries(agg.sums).filter(([k]) => k.startsWith('item:'));
  if (items.length) notes.push(`[程序计算] 物品：${items.map(([k, g]) => `${SIDE[k.slice(5)] ?? k.slice(5)}${g.count}件（未归还${g.open}件）`).join('；')}`);
  if (agg.possibleAliasAccounts?.length) misc.push(`另有${agg.possibleAliasAccounts.length}笔记在可能是同一人的${[...new Set(agg.possibleAliasAccounts.map(x => x.name))].join('、')}名下（未确认是否同一人），未计入`);
  if (agg.unallocated?.length) misc.push(`另有${agg.unallocated.length}笔还款未对应具体借款（未用于结清）：${agg.unallocated.map(o => `[T${o.quoteTurn}]${flowPhrase(roleOf(o), o.from, o.to)}${amountText(o.amount)}`).join('、')}`);
  if (agg.truncated) misc.push(`仅展示${agg.shown.length}/${agg.rows}笔（取最新），合计按全部账目计算`);
  if (agg.ranges?.length) misc.push(`仅统计${agg.ranges.map(r => (r.from === r.to ? r.from : `${r.from}至${r.to}`)).join('、')}发生的账目`);
  misc.push('付款、赠与、分摊不是欠款，不计入');
  if (coverageNote) misc.push(coverageNote);
  if (notes.length >= KNOWLEDGE_LIMITS.maxNotesPerSection) notes.length = KNOWLEDGE_LIMITS.maxNotesPerSection - 1;
  notes.push(clip(`口径：${misc.join('；')}`));
  let spare = KNOWLEDGE_LIMITS.maxLinesPerSection - agg.rowsShown.length;
  const groups = agg.rowsShown.map((a, k) => {
    const src = agg.sources?.[k] ?? null;
    const rel = (agg.related?.[a.id] ?? []).slice(0, Math.max(0, spare));
    spare -= rel.length;
    return [line({id: `acct:${a.id}`, kind: 'account', account: a, source: src, unconfirmed: asArray(agg.unconfirmed).includes(a.id), duplicateOf: agg.duplicateOf?.[a.id] ?? null, repaidUnknownTurns: agg.repaidUnknownTurns?.[a.id] ?? null, turns: [...a.turns], quoteTurn: a.quoteTurn, quote: a.quote, sourceRole: src?.sourceRole ?? 'user'}),
      ...rel.map(x => line(x.o, `关联(${REL_LABEL[x.rel] ?? x.rel})·`))];
  });
  return {title: `集合·${agg.label}（程序按账目逐一计算）`, notes, groups};
}

function cardLine(it, maxHist) {
  if (it.role === 'recent') return [recentLine(it.obj)];
  const hist = maxHist>0?(it.history ?? []).slice(-maxHist):[];
  const prefix = `${it.tag ?? ''}${it.rel ? `关联(${REL_LABEL[it.rel] ?? it.rel})·` : ''}${!it.rel && hist.length ? '当前·' : ''}`;
  return [...hist.map(h => ({...line(h, '历史版本·'),historyVersion:true})), line(it.obj, prefix)];
}

/** Render a pack into sections that always satisfy KNOWLEDGE_LIMITS; every line carries turns, quoteTurn, verbatim quote and sourceRole. */
export function renderKnowledgePack(pack) {
  if (!pack) return {sections: [], sourceTurns: [], text: '', chars: 0};
  const lim = pack.limits ?? {};
  const maxSections = Math.min(lim.maxCards ?? KNOWLEDGE_LIMITS.maxSections, KNOWLEDGE_LIMITS.maxSections);
  const maxChars = Math.min(lim.maxChars ?? KNOWLEDGE_LIMITS.maxChars, KNOWLEDGE_LIMITS.maxChars);
  const maxHist = Math.min(lim.maxHistoryVersions ?? KNOWLEDGE_LIMITS.maxHistoryVersions, KNOWLEDGE_LIMITS.maxHistoryVersions);
  const raw = rawCards(pack, maxHist);
  const sections = [], turns = new Set();
  // R12-D6/R13-B2: dedupe across sections by object id only (distinct objects sharing one quote are kept).
  let si = -1;
  const delivered = new Map(), lineKey = ln => `id:${ln.id}`;
  let chars = 0;
  const sep = () => (sections.length ? 1 : 0);   // newline between sections
  for (const sec of raw) {
    si++;
    if (sections.length >= maxSections) break;
    const notes = sec.notes.slice(0, KNOWLEDGE_LIMITS.maxNotesPerSection);
    const head = sep() + sec.title.length + 2 + notes.reduce((s, n) => s + n.length + 3, 0);
    if (chars + head > maxChars) continue;
    const out = {title: sec.title, notes, lines: [], id: sec.id, kind: sec.kind, label: sec.label, memberTurns: [], aggregate: sec.aggregate};
    let used = head;
    for (const g0 of sec.groups) {
      const dup = ln => delivered.has(lineKey(ln));
      const fresh = g0.filter(ln => !dup(ln));
      if (!fresh.length || fresh[0] !== g0[0] && delivered.has(lineKey(g0[0]))) continue;   // the group's head was already shown
      const g = fresh;
      if (out.lines.length + g.length > KNOWLEDGE_LIMITS.maxLinesPerSection) continue;
      const cost = g.reduce((s, ln) => s + ln.text.length + 3, 0);
      if (chars + used + cost > maxChars) continue;
      out.lines.push(...g); used += cost;
      for (const ln of g) delivered.set(lineKey(ln), si);
    }
    if (!out.lines.length) continue;
    for (const ln of out.lines) turns.add(ln.quoteTurn);
    out.coverage={unit:'evidence_line',shown:out.lines.length,total:sec.groups.flat().length,complete:out.lines.length===sec.groups.flat().length&&!out.lines.some(l=>l.excerpt===true)&&notes.length===sec.notes.length&&sec.historyEligible===sec.historyPrepared,history:{eligible:sec.historyEligible??0,prepared:sec.historyPrepared??0,delivered:out.lines.filter(l=>l.historyVersion===true).length},semanticCompleteness:'unknown'};
    out.memberTurns = memberTurnsOf(out.lines);   // F3-B2: delivered members only
    sections.push(out); chars += used;
  }
  const text = sections.map(s => [`〔${s.title}〕`, ...s.notes.map(n => `· ${n}`), ...s.lines.map(l => `- ${l.text}`)].join('\n')).join('\n');
  return {sections, cards: sections.map(cardRef), sourceTurns: [...turns].filter(Number.isFinite).sort((a, b) => a - b), text, chars: text.length,coverage:{unit:'section',eligible:raw.length,selected:sections.length,complete:sections.length===raw.length&&sections.every(s=>s.coverage.complete)&&Object.values(pack.laneCoverage??{}).every(x=>x.complete),lanes:pack.laneCoverage??{},selectionPolicy:'bounded_candidate_and_card_quotas',history:{eligible:raw.reduce((n,s)=>n+(s.historyEligible??0),0),prepared:raw.reduce((n,s)=>n+(s.historyPrepared??0),0),delivered:sections.reduce((n,s)=>n+(s.coverage.history?.delivered??0),0)},continuation:{operation:'history',kind:'objects',id:'knowledge or revision handle'},semanticCompleteness:'unknown'}};
}

// ---------------------------------------------------------------- F3-B2 card identity
// Every renderable card (date/situation cards, the premise check, program aggregates, the other cards -- render
// order) gets a stable id derived from its content, never from budget or position: entity:<name>,
// date:<from>..<to>[,...], situation:<key>, event:<object id>, related, conflicts, aggregate:<money|list>; a repeated
// id gets #2, #3. The selector references cards by these ids (object_groups) and the compiler reads them back.
const memberTurnsOf = lines => [...new Set(lines.flatMap(ln => [...(Array.isArray(ln.turns) ? ln.turns : []), ln.quoteTurn]))].filter(Number.isFinite).sort((a, b) => a - b);
const cardRef = s => ({id: s.id, kind: s.kind, label: s.label, memberTurns: [...s.memberTurns], aggregate: s.aggregate});
const cardLabel = title => (title.length > 24 ? `${title.slice(0, 23)}…` : title);
function rawCards(pack, maxHist) {
  const raw = [];   // {id, kind, label, aggregate, title, notes, groups: [[line...]]}: a group (an item with its history) is kept or dropped whole
  const card = c => { const groups=c.items.map(it=>cardLine(it,maxHist)),historyEligible=c.items.reduce((n,it)=>n+(it.historyTotal??it.history?.length??0),0),historyPrepared=c.items.reduce((n,it)=>n+Math.min(maxHist,it.history?.length??0),0);return {id:c.id??`${c.kind}:${c.entity??c.title}`,kind:c.kind,aggregate:false,title:c.title,notes:[],groups,historyEligible,historyPrepared};};
  // budget evicts aggregates and ordinary cards before the premise check or recent evidence.
  const rest = (pack.cards ?? []).filter(x => x.kind !== 'date' && x.kind !== 'situation').map(card);
  for (const c of (pack.cards ?? []).filter(x => x.kind === 'date' || x.kind === 'situation')) raw.push(card(c));
  if (pack.conflicts?.length) {
    raw.push({id: 'conflicts', kind: 'conflicts', aggregate: false, title: '前提核对', notes: [], groups: pack.conflicts.map(c => [{
      text: `[T${c.turns.join(',')}] 记录：${c.subject}·${c.attribute ?? ''}为${JSON.stringify(String(c.recorded))}；当前说法：${JSON.stringify(String(c.claimed))}；${c.note} 原话${JSON.stringify(String(c.quote ?? ''))}`,
      turns: [...c.turns], quoteTurn: c.quoteTurn, quote: c.quote, sourceRole: c.sourceRole, id: c.id,
    }])});
  }
  raw.push(...rest.filter(c => c.kind === 'recent'));
  for (const agg of pack.aggregates ?? (pack.aggregate ? [pack.aggregate] : [])) raw.push({id: `aggregate:${agg.kind === 'list' ? 'list' : 'money'}`, kind: 'aggregate', aggregate: true, ...aggregateSection(agg, pack.coverageNote)});
  raw.push(...rest.filter(c => c.kind !== 'recent'));
  const seen = new Map();
  for (const r of raw) {
    const n = (seen.get(r.id) ?? 0) + 1;
    seen.set(r.id, n);
    if (n > 1) r.id = `${r.id}#${n}`;
    r.label = cardLabel(r.title);
  }
  return raw;
}
