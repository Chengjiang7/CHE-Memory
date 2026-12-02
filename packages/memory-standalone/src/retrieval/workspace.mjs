// [V6 ARCH-NOTE] 查询工作区/候选的共享组织接口；与持久 activity-workspace 区分。候选、查询扩展及临时关联不自动成为长期知识。
// F2-C2 (W5): RetrievalWorkspace — one place that assembles the shared retrieval indexes over a visible snapshot and
// exposes candidate DISCOVERY to its consumers (the bridge's query pipeline, ledger formation / evolution, gap-fill).
// Assembly only: every ranking signal is an existing one (VisibleLexical BM25, ClaimIndex, rankRelated anchor
// association, the host's vectors), fused with the existing weightedRrf. Program-found candidates are candidates
// (FD3): the workspace never creates links, states or facts.
//
//   new RetrievalWorkspace({turns, times, eligible, temporal, signals, vectors:{scoreTurns?, scoreTexts?},
//                           ledger:{view, version, visibleWindows}|null, budget, purpose, snapshotKey, root?, cache?,
//                           lexical?, claims?})
//   .lexical        shared VisibleLexical over the eligible turns (synced incrementally; a host may pass its own)
//   .claims         shared ClaimIndex (same)
//   .objects        lexical partition over the ledger view's objects (key = object id; text = display text plus the
//                   canonical names and aliases of its subject / counterparties / participants); rebuilt only when
//                   (version, visibleWindows) changes (the host keeps `cache` across workspaces)
//   .turnToObjects  Map turn -> object ids (quoteTurn and turns)
//   discover(mode, input) -> Promise<{turns:[{i,score,via}], objects:[{id,score,via}], coverage:{complete, truncated,
//                   budgetHit?}, readSnapshot, diagnostics}>
//     formation | evolution | gapfill: input {texts, anchorTurns?, allowedObjectIds, limit?}; results are filtered to
//       allowedObjectIds (the ledger's determinism contract: window k sees only objects of waves < floor(k/W)).
//     query: lexical + claim turn candidates for a text (exposed for F3; the bridge's query pipeline is unchanged).
// QueryContext (DREAM-D01): snapshotKey = eligible-prefix hash + ledger visibleWindows + day (querySnapshotKey). A
// budget stop is reported in coverage.budgetHit (never as an empty result).
import os from 'node:os';
import {createHash} from 'node:crypto';
import {LexicalIndex} from '../../../memory-filestore/src/index/lexical.mjs';
import {termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {VisibleLexical} from './retrieval-v53.mjs';
import {ClaimIndex} from './claim-index.mjs';
import {rankRelated} from './association.mjs';
import {associationText} from './due-association-v51.mjs';
import {weightedRrf} from './query-context.mjs';

export const DISCOVER_MODES = Object.freeze(['formation', 'evolution', 'gapfill', 'query']);
export const WORKSPACE_PURPOSES = Object.freeze(['query', 'formation', 'evolution', 'gapfill']);
export const DEFAULT_BUDGET = Object.freeze({maxTexts: 32, maxAnchors: 8, perLane: 32, limit: 30});
const RRF_K = 60;

/** QueryContext snapshot identity: which turns are visible, how many ledger windows the view shows, which day. */
export function querySnapshotKey({turns = [], eligible = new Set(), visibleWindows = null, day = null, version = null, features = null} = {}) {
  const ids = [...eligible].map(i => turns[i]?.turn ?? i + 1).sort((a, b) => a - b);
  const h = createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 16);
  // F3-CC3: the ledger version and the feature digest are part of the snapshot (a forget/import changes the view
  // without changing the visible prefix or the window count; a different feature set reads differently).
  return `${h}|w${visibleWindows ?? '-'}|${day ?? '-'}` + (version !== null && version !== undefined ? `|v${version}` : '') + (features ? `|f${String(features).slice(0, 12)}` : '');
}

/** weightedRrf order (the shared fusion) plus its scores and the lanes that contributed, for diagnostics. */
function fuse(lanes) {
  const order = weightedRrf(lanes.map(l => ({ranking: l.ranking, weight: l.weight ?? 1})), RRF_K);
  const score = new Map(), via = new Map();
  for (const l of lanes) {
    const seen = new Set();
    l.ranking.forEach((id, r) => {
      if (seen.has(id)) return;
      seen.add(id);
      score.set(id, (score.get(id) ?? 0) + (l.weight ?? 1) / (RRF_K + r + 1));
      if (!via.has(id)) via.set(id, []);
      via.get(id).push(l.name);
    });
  }
  return order.map(id => ({id, score: Math.round(score.get(id) * 1e6) / 1e6, via: via.get(id)}));
}

const nameIndex = view => {
  const byId = new Map();
  for (const e of view?.entities ?? []) if (e && typeof e.id === 'string') byId.set(e.id, [e.name, ...(e.aliases ?? [])].filter(n => typeof n === 'string' && n));
  return byId;
};

/** Display text of an object for the objects partition: its own text plus every name it is known by. */
export function objectSearchText(o, names = new Map()) {
  const own = [o.subject, o.from, o.to, o.item, o.text, o.attribute, o.value, ...(o.contexts ?? [])];
  const people = [...(o.participants ?? []).map(p => (typeof p === 'string' ? p : p?.entity))];
  const ids = [o.subjectId, o.fromId, o.toId, ...(o.participantIds ?? [])].filter(x => typeof x === 'string');
  const known = ids.flatMap(id => names.get(id) ?? []);
  return [...new Set([...own, ...people, ...known].filter(x => typeof x === 'string' && x.trim()))].join('\n');
}

function objectPartition(view, root) {
  const index = new LexicalIndex(root, 'f2-objects'), names = nameIndex(view), turnToObjects = new Map(), ids = [];
  for (const o of view?.objects ?? []) {
    if (!o || typeof o.id !== 'string') continue;
    const {tf, length} = termFrequencies(objectSearchText(o, names));
    if (length) index.addDoc(o.id, 'objects', tf, length);
    ids.push(o.id);
    for (const t of new Set([o.quoteTurn, ...(o.turns ?? [])].filter(Number.isSafeInteger))) {
      if (!turnToObjects.has(t)) turnToObjects.set(t, []);
      turnToObjects.get(t).push(o.id);
    }
  }
  return {index, turnToObjects, ids};
}

export class RetrievalWorkspace {
  constructor({turns = [], times = null, eligible = new Set(), temporal = null, signals = [], vectors = {}, ledger = null,
    budget = {}, purpose = 'query', snapshotKey = null, root = null, cache = null, lexical = null, claims = null, synced = false} = {}) {
    if (!WORKSPACE_PURPOSES.includes(purpose)) throw Error(`unknown workspace purpose ${purpose}`);
    if (!(eligible instanceof Set)) throw Error('eligible must be a Set of turn indices');
    Object.assign(this, {turns, times, eligible, temporal, signals, vectors: vectors ?? {}, ledger, purpose, snapshotKey});
    this.budget = Object.freeze({...DEFAULT_BUDGET, ...(budget ?? {})});
    this.root = root ?? os.tmpdir();
    this.cache = cache ?? {};
    this._lexical = lexical;
    this._claims = claims;
    // synced: the host already synced the indexes it passed for exactly these turns / eligible (the bridge does).
    this._synced = {lexical: !!(synced && lexical), claims: !!(synced && claims)};
    this.stats = {lexical: {calls: 0, memo: 0}, claims: {calls: 0, memo: 0}};
    this._memo = {lexical: new Map(), claims: new Map()};
  }
  /** Memoised turn BM25 for this workspace (the index does not change during a workspace's life): the same (query,
   *  limit) is searched once per request however many lanes ask for it. Callers get fresh copies. */
  searchTurns(q, limit = 32) {
    const key = `${limit}\u0000${q}`, memo = this._memo.lexical;
    this.stats.lexical.calls++;
    if (memo.has(key)) this.stats.lexical.memo++;
    else memo.set(key, this.lexical.search(q, limit));
    return memo.get(key).map(h => ({...h}));
  }
  /** The shared ClaimIndex seen through a memoising view (boundary() and other methods reuse the memoised search). */
  get claimIndex() {
    if (this._claimView) return this._claimView;
    const base = this.claims, memo = this._memo.claims, stats = this.stats.claims;
    this._claimView = Object.create(base, {search: {value(q, limit = 16) {
      const key = `${limit}\u0000${q}`;
      stats.calls++;
      if (memo.has(key)) stats.memo++;
      else memo.set(key, base.search(q, limit));
      return memo.get(key).map(h => ({...h}));
    }}});
    return this._claimView;
  }
  /** Shared turn BM25 over the eligible turns (a host-provided index is synced incrementally, never rebuilt). */
  get lexical() {
    if (!this._lexical) this._lexical = new VisibleLexical(this.root);
    if (!this._synced.lexical) { this._lexical.sync(this.turns, this.eligible); this._synced.lexical = true; }
    return this._lexical;
  }
  get claims() {
    if (!this._claims) this._claims = new ClaimIndex(this.root);
    if (!this._synced.claims) { this._claims.sync(this.turns, this.eligible); this._synced.claims = true; }
    return this._claims;
  }
  /** Object partition over the ledger view, or (F3-CC1) over the ALLOWED objects only: documents, df and avgdl then
   *  come from the allowed set alone, so a result never depends on objects the caller may not see (later waves). Cache
   *  key = (ledger version, visibleWindows, allowed-set hash); `builds` counts rebuilds. */
  _partition(allowed = null) {
    const view = this.ledger?.view;
    if (!view) return null;
    const ah = allowed instanceof Set ? createHash('sha256').update([...allowed].sort().join(',')).digest('hex').slice(0, 16) : 'all';
    const key = `${this.ledger.version ?? '?'}|${this.ledger.visibleWindows ?? '?'}|${ah}`;
    const parts = this.cache.partitions ??= new Map();
    if (!parts.has(key)) {
      const v = allowed instanceof Set ? {...view, objects: (view.objects ?? []).filter(o => o && allowed.has(o.id))} : view;
      if (parts.size >= 8) parts.delete(parts.keys().next().value);
      this.cache.builds = (this.cache.builds ?? 0) + 1;
      parts.set(key, {key, ...objectPartition(v, this.root)});
    }
    this.cache.objects = parts.get(key);
    return this.cache.objects;
  }
  /** Lexical partition over the ledger view's objects (null without a ledger). */
  get objects() {
    const p = this._partition();
    return p ? {search: (text, limit = this.budget.perLane) => p.index.search(['objects'], text, {limit}).hits.map(h => ({id: h.refKey, score: h.score, matchedStrong: h.matchedStrong})), ids: p.ids, key: p.key} : null;
  }
  get turnToObjects() { return this._partition()?.turnToObjects ?? new Map(); }

  async discover(mode, input = {}) {
    if (!DISCOVER_MODES.includes(mode)) throw Error(`unknown discover mode ${mode}`);
    return mode === 'query' ? this._discoverQuery(input) : this._discoverObjects(mode, input);
  }

  _envelope(turns, objects, coverage, diagnostics) {
    return {turns, objects, coverage: Object.freeze({complete: !coverage.truncated && !coverage.budgetHit && !coverage.partial, truncated: !!coverage.truncated, ...(coverage.budgetHit ? {budgetHit: coverage.budgetHit} : {})}),
      readSnapshot: this.snapshotKey, diagnostics};
  }

  async _discoverQuery({text = '', limit = this.budget.limit} = {}) {
    const lex = this.searchTurns(String(text), this.budget.perLane).filter(r => this.eligible.has(r.idx)).map(r => r.idx);
    const claim = this.claimIndex.search(String(text), this.budget.perLane).filter(r => this.eligible.has(r.idx)).map(r => r.idx);
    const fused = fuse([{name: 'lexical', ranking: lex}, {name: 'claims', ranking: claim, weight: 0.5}]);
    return this._envelope(fused.slice(0, limit).map(x => ({i: x.id, score: x.score, via: x.via})), [], {truncated: fused.length > limit}, {lanes: {lexical: lex.length, claims: claim.length}});
  }

  /** formation / evolution / gapfill: candidate OBJECTS (and the turns that led to them) for a set of texts. */
  async _discoverObjects(mode, {texts = [], anchorTurns = [], allowedObjectIds = null, limit = this.budget.limit, maxTurn = null} = {}) {
    if (mode !== 'gapfill' && !(allowedObjectIds instanceof Set)) throw Error(`${mode} discovery needs allowedObjectIds (a Set)`);
    // F3-CC1: filter BEFORE ranking and truncation: the partition holds the allowed objects only, and every lane maps
    // turns to allowed objects before it takes its first perLane ids. Formation / evolution turns stay within the
    // window's prefix (maxTurn, default the last anchor turn); hosts build the workspace over that prefix (BM25 df).
    const part = this._partition(allowedObjectIds instanceof Set ? allowedObjectIds : null);
    const cov = {truncated: false, budgetHit: null, partial: false}, diagnostics = {mode, lanes: {}, snapshot: this.snapshotKey};
    const list = [...new Set((Array.isArray(texts) ? texts : [texts]).map(t => String(t ?? '').trim()).filter(Boolean))];
    if (list.length > this.budget.maxTexts) { cov.budgetHit = 'maxTexts'; diagnostics.textsDropped = list.length - this.budget.maxTexts; }
    const usedTexts = list.slice(0, this.budget.maxTexts);
    const anchorList = [...new Set(anchorTurns.filter(Number.isSafeInteger))];
    const bound = Number.isSafeInteger(maxTurn) ? maxTurn : mode !== 'gapfill' && anchorList.length ? Math.max(...anchorList) : Infinity;
    const inPrefix = i => this.eligible.has(i) && (this.turns[i]?.turn ?? Infinity) <= bound;
    const prefix = bound === Infinity ? this.eligible : new Set([...this.eligible].filter(inPrefix));
    const anchors = anchorList.map(t => t - 1).filter(inPrefix);
    if (anchors.length > this.budget.maxAnchors) { cov.budgetHit ??= 'maxAnchors'; diagnostics.anchorsDropped = anchors.length - this.budget.maxAnchors; }
    const usedAnchors = anchors.slice(0, this.budget.maxAnchors);
    if (!part) return this._envelope([], [], {...cov, partial: true}, {...diagnostics, ledger: 'absent'});
    const perLane = this.budget.perLane;
    const t2o = part.turnToObjects;
    // Lane 1: objects-partition BM25 (allowed documents only), one ranking per text, merged by fusion.
    const lanes = [];
    for (const [k, t] of usedTexts.entries()) {
      const hits = part.index.search(['objects'], t, {limit: perLane}).hits;
      if (hits.length >= perLane) cov.truncated = true;
      const ids = hits.map(h => h.refKey);
      lanes.push({name: 'objects', ranking: ids});
      diagnostics.lanes[`objects#${k}`] = ids.length;
    }
    // Lane 2: anchor association (rankRelated: lexical + vector + slot) -> turns -> their objects.
    const turnHits = new Map();
    let vectorRows = {};
    if (usedAnchors.length && typeof this.vectors.scoreTurns === 'function') {
      try { vectorRows = (await this.vectors.scoreTurns(usedAnchors)) ?? {}; } catch (err) { cov.partial = true; diagnostics.vectorError = String(err?.message ?? err).slice(0, 120); }
    }
    for (const a of usedAnchors) {
      const rows = rankRelated({anchor: a, lexical: this.searchTurns(associationText(this.turns[a]), 32).filter(h => prefix.has(h.idx)), vector: (vectorRows[String(a)] ?? []).filter(h => prefix.has(h?.idx)), eligible: prefix,
        turns: this.turns, signals: this.signals, question: '', times: this.times});  // queryOverlap is not a ranking input; '' avoids re-analysing long texts per row
      const ids = [];
      for (const r of rows) {
        const os = t2o.get(this.turns[r.idx]?.turn) ?? [];   // allowed objects only (the partition's own map)
        if (!os.length) continue;
        if (ids.length >= perLane) { cov.truncated = true; break; }
        if (!turnHits.has(r.idx)) turnHits.set(r.idx, {i: r.idx, score: Math.round(r.score * 1e6) / 1e6, via: ['association']});
        ids.push(...os);
      }
      lanes.push({name: 'association', ranking: ids});
      diagnostics.lanes[`association#${this.turns[a]?.turn}`] = ids.length;
    }
    // Lane 3: claim types (ClaimIndex: commitments, boundaries, revisions stated in the turns) -> turns -> objects.
    for (const [k, t] of usedTexts.entries()) {
      const ids = [], claimLimit = perLane * 4, found = this.claimIndex.search(t, claimLimit);
      for (const r of found) {
        if (!prefix.has(r.idx)) continue;
        const os = t2o.get(this.turns[r.idx]?.turn) ?? [];
        if (!os.length) continue;
        if (ids.length >= perLane) { cov.truncated = true; break; }
        const prior = turnHits.get(r.idx);
        if (prior) { if (!prior.via.includes('claims')) prior.via.push('claims'); } else turnHits.set(r.idx, {i: r.idx, score: Math.round(r.score * 1e6) / 1e6, via: ['claims']});
        ids.push(...os);
      }
      if (found.length >= claimLimit && ids.length < perLane) cov.truncated = true;
      lanes.push({name: 'claims', ranking: ids, weight: 0.5});
      diagnostics.lanes[`claims#${k}`] = ids.length;
    }
    // Lane 4 (optional): the host's vector scores of the texts against object views.
    if (usedTexts.length && typeof this.vectors.scoreTexts === 'function') {
      try {
        const rows = (await this.vectors.scoreTexts(usedTexts)) ?? [];
        const ids = rows.filter(r => r && typeof r.id === 'string' && Number.isFinite(r.score)).sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1)).map(r => r.id).filter(id => part.ids.includes(id));
        lanes.push({name: 'vectors', ranking: ids});
        diagnostics.lanes.vectors = ids.length;
      } catch (err) { cov.partial = true; diagnostics.vectorError = String(err?.message ?? err).slice(0, 120); }
    }
    const fused = fuse(lanes.filter(l => l.ranking.length));
    const objects = fused.slice(0, limit).map(x => ({id: x.id, score: x.score, via: [...new Set(x.via)]}));
    if (fused.length > limit) cov.truncated = true;
    const turns = [...turnHits.values()].sort((x, y) => y.score - x.score || x.i - y.i);
    diagnostics.candidates = fused.length;
    return this._envelope(turns, objects, cov, diagnostics);
  }
}
