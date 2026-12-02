// [V6 ARCH-NOTE] 语义 Ledger 记录在 FileStore 中的持久化协议。semanticId/epoch/gen 表达记录身份，quoteSpan 等用于来源校验；不要与上层对象 ID 或模型语义推断混淆。
// semanticReadable 等检查真实来源是否仍可使用，和对一条推断是否成立的语义复核是两件事。
// Semantic Ledger persistence (encyclopedia plan S6): the Ledger-native record class of the product's
// authoritative knowledge objects. No alternate store: one immutable, append-only record per
//   meta        engine scalars (id counters, stats, transient retry budget), window/wave size, formation frontier;
//   win:<k>     formation window k as ONE atomic transaction: its turn -> source mapping (sourceRefs), coverage,
//               uncovered turns and every object/link/S row/alias the window committed;
//   evo:<w>     the evolution step of wave w (status + its links/S rows/aliases/version objects).
// Quotes are never copied: quoteSpan binds a record-local source index and UTF-16 offsets in that exact
// source version. The index is interpreted only within the immutable record sourceRefs and turn mapping.
// A record is readable only while every cited source is readable (deletion/retention hide it at once); the
// writer then drops the citing objects in a version+1 record and never re-forms them.
import {createHash} from 'node:crypto';
import {issue} from '../storage/fsio.mjs';
import {refKey} from '../storage/ledger.mjs';
import {headVersion} from '../storage/state.mjs';
import {tieredSource} from './tiered-dream.mjs';

export const SEMANTIC_CLASS = 'che.memory.semantic-ledger';
export const SEMANTIC_PREFIX = 'semantic-ledger:';
export const SEMANTIC_RECORD_SCHEMA = 'che.semantic-ledger.record/v2';
const hash = x => createHash('sha256').update(x).digest('hex');
export const quoteHash = text => hash(String(text));
// F1-A3/A4/A8: ids carry an epoch (bumped when the meta record is deleted: scope/meta deletion or semantic-reform) and a
// per-key generation (bumped when a window/evolution record is deleted, e.g. semantic_forget), so a deleted ledger or
// window can be rebuilt under fresh ids while every tombstone stays valid. Epoch 0 / generation 0 keep the original ids.
export const semanticId = (subject, scope, key, {epoch = 0, gen = 0} = {}) =>
  SEMANTIC_PREFIX + hash(JSON.stringify(epoch || gen ? ['semantic-ledger', subject, scope, key, epoch, gen] : ['semantic-ledger', subject, scope, key]));
/** Current epoch of a scope: the first epoch whose meta id is not behind a deletion barrier. */
export function semanticEpoch(state, subject, scope) {
  let e = 0;
  while (state.deletedIds.has(semanticId(subject, scope, 'meta', {epoch: e}))) e++;
  return e;
}
/** Current generation of a record key in an epoch: the first generation whose id is not deleted. */
export function semanticGen(state, subject, scope, key, epoch = 0) {
  let g = 0;
  while (state.deletedIds.has(semanticId(subject, scope, key, {epoch, gen: g}))) g++;
  return g;
}
const epochOf = a => (Number.isSafeInteger(a?.epoch) ? a.epoch : 0), genOf = a => (Number.isSafeInteger(a?.gen) ? a.gen : 0);
export const semanticAttributes = r => (r?.payload?.class === SEMANTIC_CLASS ? r.payload.attributes : null);
/** F1-A5 (FD5): registry key knowledge.indexRawRecords (default false). The store attaches its host configuration
 *  (FileMemory.config.features, set at open) to every state object it installs, so `state.features` survives purge and
 *  recover; unset means false. Off: raw semantic-ledger records get no index text and are not
 *  recallable at all (knowledge reaches queries only through view -> knowledge-access). */
export const semanticIndexRaw = state => state?.features?.['knowledge.indexRawRecords'] === true;
const KEY_RE = /^(meta)$|^(win|evo):(0|[1-9]\d{0,8})$/;
/** 'meta' | 'win:<k>' | 'evo:<w>' -> {granularity, index}; null when malformed. */
export function semanticKey(key) {
  const m = typeof key === 'string' ? KEY_RE.exec(key) : null;
  return !m ? null : m[1] ? {granularity: 'meta', index: null} : {granularity: m[2], index: Number(m[3])};
}
const fail = msg => { throw issue('ADMISSION_REJECTED', 'semantic-ledger.record', msg); };
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const posInt = n => Number.isSafeInteger(n) && n >= 1;
const natInt = n => Number.isSafeInteger(n) && n >= 0;

/** Joined per-role text of each live turn of a record, re-read from its sourceRefs (null = some source unreadable). */
export function semanticTurnTexts(state, record) {
  const a = semanticAttributes(record), out = new Map();
  if (!a || !Array.isArray(a.turns)) return out;
  const src = record.sourceRefs.map(ref => tieredSource(state, record.subjectId, record.scope.memoryScopeId, ref));
  for (const t of a.turns) {
    if (!plain(t) || t.dead) continue;
    const user = t.user === null || t.user === undefined ? null : src[t.user];
    const assistants = (Array.isArray(t.assistant) ? t.assistant : []).map(i => src[i]);
    if ((t.user !== null && t.user !== undefined && !user) || assistants.some(x => !x)) { out.set(t.turn, null); continue; }
    out.set(t.turn, {user: user?.text ?? '', assistant: assistants.map(x => x.text).join('\n'), time: (user ?? assistants[0])?.time ?? null, sources:new Map([...(user?[[t.user,user]]:[]),...t.assistant.map((i,j)=>[i,assistants[j]])])});
  }
  return out;
}
/** The same UTF-16 half-open coordinate rule is used at read and write boundaries. */
export function validEvidenceSpan(text,start,end) {
  if(typeof text!=='string'||!natInt(start)||!Number.isSafeInteger(end)||end<=start||end>text.length)return false;
  const split=i=>i>0&&i<text.length&&/[\uD800-\uDBFF]/.test(text[i-1])&&/[\uDC00-\uDFFF]/.test(text[i]);
  return !split(start)&&!split(end);
}
/** A quote must be inside one exact source belonging to the declared turn and role. */
export function spanText(texts, quoteTurn, span) {
  if(!plain(span)||span.spanUnit!=='utf16'||!natInt(span.sourceIndex)||!['user','assistant'].includes(span.role))return null;
  const source=texts.get(quoteTurn)?.sources?.get(span.sourceIndex);
  if(!source||source.role!==span.role||!validEvidenceSpan(source.text,span.start,span.end))return null;
  const q=source.text.slice(span.start,span.end);
  return hash(q)===span.hash?q:null;
}
function itemTurns(x) {
  const out = Array.isArray(x.turns) ? [...x.turns] : [];
  if (x.quoteTurn !== undefined && x.quoteTurn !== null) out.push(x.quoteTurn);
  return out;
}

/** Search/open readability: head version, every cited source readable and recorded at or before `at`.
 *  An evolution record is visible only together with the last window of its wave (whole-wave visibility). */
export function semanticReadable(state, record, at) {
  const a = semanticAttributes(record), k = semanticKey(a?.key);
  if (!a || a.schema!==SEMANTIC_RECORD_SCHEMA || !k || k.granularity === 'meta' || headVersion(state, record.ref.id) !== record.ref.version || state.deletedIds.has(record.ref.id)) return false;
  // A record of an abandoned epoch (meta deleted, semantic-reform) or of an older generation is never readable.
  const subject = record.subjectId, scope = record.scope.memoryScopeId;
  if (epochOf(a) !== semanticEpoch(state, subject, scope) || genOf(a) !== semanticGen(state, subject, scope, a.key, epochOf(a))) return false;
  const limit = at === undefined ? Date.now() : Date.parse(at);
  const ok = record.sourceRefs.every(ref => {
    const src = tieredSource(state, record.subjectId, record.scope.memoryScopeId, ref);
    return src && Number.isFinite(Date.parse(src.time)) && Date.parse(src.time) <= limit;
  });
  if (!ok || k.granularity === 'win') return ok;
  const wave = a.size?.wave;
  if (!posInt(wave)) return false;
  const end = a.evolved?.provisionalEnd ?? ((k.index + 1) * wave - 1);
  if (!Number.isSafeInteger(end) || end < k.index * wave || end >= (k.index + 1) * wave) return false;
  // A switched-off provisional revision may still be present in the append-only history, but is no longer active.
  if (a.evolved?.provisionalEnd !== undefined) {
    const metaId=semanticId(subject,scope,'meta',{epoch:epochOf(a)}), mv=headVersion(state,metaId);
    const meta=mv?semanticAttributes(state.records.get(refKey({id:metaId,version:mv}))):null;
    if (!meta || meta.windows !== end+1 || !(meta.waves > k.index)) return false;
  }
  const lastKey = `win:${end}`, lastId = semanticId(subject, scope, lastKey, {epoch: epochOf(a), gen: semanticGen(state, subject, scope, lastKey, epochOf(a))});
  const head = headVersion(state, lastId), last = head ? state.records.get(refKey({id: lastId, version: head})) : null;
  return !!last && semanticReadable(state, last, at);
}

const amountText = a => (plain(a) && Number.isFinite(a.n) ? `${a.n}${a.unit ?? ''}` : '');
const str = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** Index text of a window record: the derived knowledge only (never a source quote). F1-A5 (I2): only when raw records
 *  are indexed at all (knowledge.indexRawRecords); then objects closed or superseded by an S row of
 *  the record, version objects and evolution records (internals) are omitted. Knowledge otherwise reaches queries only
 *  through the ledger view and knowledge-access. */
const CLOSING_OPS = new Set(['done', 'cancelled', 'settled', 'expired', 'denied', 'updated', 'rescheduled']);
export function semanticText(record) {
  const a = semanticAttributes(record);
  if (!a || a.schema!==SEMANTIC_RECORD_SCHEMA || !plain(a.items) || a.granularity === 'evo') return '';
  const lines = [], closed = new Set((a.items.states ?? []).filter(s => plain(s) && CLOSING_OPS.has(s.op)).map(s => s.target));
  for (const o of a.items.objects ?? []) {
    if (!plain(o) || o.versionOf || closed.has(o.id)) continue;
    const dir = str(o.from) && str(o.to) ? `${o.from}→${o.to}` : null;
    lines.push([str(o.recordedDay), str(o.subject), str(o.attribute), str(o.value), str(o.text), str(o.item), dir, amountText(o.amount) || null,
      str(o.timeText), str(o.dueText), ...(Array.isArray(o.contexts) ? o.contexts.map(c => str(c?.text ?? c)) : [])].filter(Boolean).join(' | '));
  }

  for (const x of a.items.aliases ?? []) if (plain(x) && str(x.entity) && str(x.alias)) lines.push(`${x.entity} = ${x.alias}`);
  for (const [field, list] of Object.entries(a.items)) {
    if (['objects', 'links', 'states', 'aliases'].includes(field) || !Array.isArray(list)) continue;
    for (const x of list) if (plain(x)) lines.push(['name', 'title', 'label', 'text', 'key'].map(f => str(x[f])).filter(Boolean).join(' | '));
  }
  return lines.filter(Boolean).join('\n');
}

/** Admission of one record version (called from planApply; CAS is enforced there). */
export function validateSemanticRecord(store, record, prev, execution) {
  const privilege = store.checked(execution, record.scope, 'apply', true);
  if (!privilege.admin) fail('owner authority required');
  const a = semanticAttributes(record), scope = record.scope.memoryScopeId, subject = record.subjectId;
  const k = semanticKey(a?.key);
  if (a && ((a.epoch !== undefined && !natInt(a.epoch)) || (a.gen !== undefined && !natInt(a.gen)) || (k?.granularity === 'meta' && genOf(a) !== 0))) fail('invalid semantic ledger epoch/generation');
  if (!a || a.schema !== SEMANTIC_RECORD_SCHEMA || !k || a.granularity !== k.granularity || record.ref.id !== semanticId(subject, scope, a.key, {epoch: epochOf(a), gen: genOf(a)}) || record.world !== 'internal'
    || record.payload.kind !== 'referent' || record.payload.stableEntityId !== record.ref.id || record.payload.displayNames.length !== 0
    || (prev && semanticAttributes(prev)?.key !== a.key) || !plain(a.size) || !posInt(a.size.window) || !posInt(a.size.wave))
    fail('invalid semantic ledger record envelope');
  if (k.granularity === 'meta') {
    if (record.sourceRefs.length || !plain(a.state) || a.items !== undefined || a.turns !== undefined || (a.windows !== undefined && !natInt(a.windows)) || (a.waves !== undefined && !natInt(a.waves))) fail('invalid semantic ledger meta');
    if (a.frontier !== null && (!plain(a.frontier) || !Number.isFinite(a.frontier.ms) || typeof a.frontier.id !== 'number')) fail('invalid semantic ledger frontier');
    return;
  }
  if (a.index !== k.index || !Array.isArray(a.turns) || !plain(a.items) || Object.values(a.items).some(v => !Array.isArray(v))) fail('invalid semantic ledger transaction');
  const W = a.size.window, lo = k.granularity === 'win' ? W * k.index + 1 : 1;
  const end = a.evolved?.provisionalEnd;
  if (end !== undefined && (k.granularity !== 'evo' || !Number.isSafeInteger(end) || end < k.index * a.size.wave || end >= (k.index + 1) * a.size.wave - 1)) fail('invalid provisional evolution boundary');
  const hi = k.granularity === 'win' ? W * k.index + W : W * (end === undefined ? a.size.wave * (k.index + 1) : end + 1);
  if (k.granularity === 'win' && (!plain(a.coverage) || !Array.isArray(a.uncovered) || a.uncovered.some(n => !Number.isSafeInteger(n) || n < lo || n > hi))) fail('invalid window coverage');
  if (k.granularity === 'evo' && !plain(a.evolved)) fail('invalid evolution status');
  // Sources: distinct, readable participant evidence; every source belongs to exactly one turn with its own role.
  const sources = record.sourceRefs.map(ref => tieredSource(store.state, subject, scope, ref));
  if (sources.some(x => !x)) fail('source unavailable or not recognized participant evidence');
  if (new Set(record.sourceRefs.map(r => JSON.stringify([r.sourceId, r.sourceVersion]))).size !== sources.length) fail('duplicate source');
  const used = new Array(sources.length).fill(false), live = new Set();
  let last = 0;
  for (const t of a.turns) {
    if (!plain(t) || !Number.isSafeInteger(t.turn) || t.turn <= last || t.turn < lo || t.turn > hi) fail('invalid turn map');
    last = t.turn;
    if (t.dead === true) { if (t.user !== undefined || t.assistant !== undefined) fail('dead turn keeps sources'); continue; }
    const take = (i, role) => { if (!natInt(i) || i >= sources.length || used[i] || sources[i].role !== role) fail('invalid turn source'); used[i] = true; };
    if (t.user !== null) take(t.user, 'user');
    if (!Array.isArray(t.assistant) || (t.user === null && !t.assistant.length)) fail('invalid turn sources');
    for (const i of t.assistant) take(i, 'assistant');
    live.add(t.turn);
  }
  if (used.some(x => !x)) fail('source not mapped to a turn');
  // Items: provenance closed over the record's live turns; quotes only as verifiable spans, never copied text.
  const texts = semanticTurnTexts(store.state, record);
  for (const list of Object.values(a.items)) for (const x of list) {
    if (!plain(x)) fail('invalid semantic item');
    if (typeof x.quote === 'string') fail('copied quote text is not admitted (quoteSpan required)');
    const turns = itemTurns(x);
    if (turns.some(n => !live.has(n))) fail('item cites a turn outside the record');
    if (x.quoteSpan !== undefined && (spanText(texts, x.quoteTurn, x.quoteSpan) === null || (x.sourceRole!==undefined&&x.sourceRole!==x.quoteSpan.role))) fail('invalid quote span');
    if (typeof x.quoteTurn === 'number' && x.quoteSpan === undefined) fail('quote without span');
  }
}
