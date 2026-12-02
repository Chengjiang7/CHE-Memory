import { refKey } from '../storage/ledger.mjs';

/**
 * correct / change / conflict (A2 / T03).
 *  - correct : the previous version was wrong; it disappears from current knowledge at EVERY validAt,
 *              but remains visible to asKnownAt earlier than the correction commit.
 *  - change  : the world changed; the previous version stays true until the new version's valid.start
 *              (or, when absent, until the change was recorded).
 *  - conflict: unresolved dispute; previous and new versions are both current and flagged conflicted.
 * ChangeDraft.purpose carries the kind ("correct" | "change" | "conflict"); any other purpose (P3 "amend")
 * on an existing record is treated as "change", which is exactly P3's historical behaviour.
 */
export function revisionKind(purpose, prev) {
  if (!prev) return 'create';
  const p = String(purpose ?? '').trim().toLowerCase();
  if (p === 'correct' || p === 'correction' || p.startsWith('correct:')) return 'correct';
  if (p === 'conflict' || p === 'dispute' || p.startsWith('conflict:')) return 'conflict';
  return 'change';
}

const ms = text => (text === undefined || text === null || text === '' ? undefined : Date.parse(text));
const validOf = value => {
  const own = value?.valid ?? {};
  if (own.start || own.end) return own;
  return value?.payload?.kind === 'statement' ? (value.payload.valid ?? {}) : own;
};

/** All versions of an id known at asKnownAt, with effective validity intervals. */
export function knownVersions(state, kind, id, { asKnownAt } = {}) {
  const versions = (kind === 'relation' ? state.relationVersions : state.recordVersions).get(id) ?? [];
  const store = kind === 'relation' ? state.relations : state.records;
  const cutoff = ms(asKnownAt);
  const out = [];
  for (const version of versions) {
    const key = refKey({ id, version });
    const history = state.histories.get(key);
    if (cutoff !== undefined && !(history && Date.parse(history.recordedAt) <= cutoff)) continue;
    out.push({ ref: { id, version }, value: store.get(key), history, revision: history?.revision ?? { kind: 'create' } });
  }
  return withEffectiveIntervals(out);
}

function withEffectiveIntervals(list) {
  // Group consecutive versions joined by 'conflict' revisions: they are concurrently current.
  const groups = [];
  for (const item of list) {
    if (groups.length && item.revision.kind === 'conflict') groups[groups.length - 1].push(item);
    else groups.push([item]);
  }
  for (let g = 0; g < groups.length; g++) {
    const next = groups[g + 1]?.[0];
    for (const item of groups[g]) {
      const own = validOf(item.value);
      let start = ms(own.start), end = ms(own.end), hidden = false;
      if (next?.revision.kind === 'correct') hidden = true;
      else if (next) {
        const nextStart = ms(validOf(next.value).start) ?? ms(next.history?.recordedAt);
        if (nextStart !== undefined) end = end === undefined ? nextStart : Math.min(end, nextStart);
      }
      item.effective = { start, end, hidden };
      item.conflicted = groups[g].length > 1;
      item.supersededBy = next ? next.ref : undefined;
    }
  }
  return list;
}

/** Versions current at validAt (default: now) for knowledge cut asKnownAt. Deleted ids are never visible. */
export function visibleVersions(state, kind, id, { asKnownAt, validAt, now = Date.now() } = {}) {
  if (state.deletedIds.has(id)) return [];
  const at = ms(validAt) ?? now;
  return knownVersions(state, kind, id, { asKnownAt }).filter(v => !v.effective.hidden && v.value &&
    (v.effective.start === undefined || v.effective.start <= at) && (v.effective.end === undefined || at < v.effective.end) &&
    !(kind === 'relation' && v.value.status === 'superseded') && !state.deleted.has(refKey(v.ref)));
}

/** Current head ref (latest version) — used by CAS / ReadBasis staleness checks. */
export function headRef(state, kind, id) {
  const list = (kind === 'relation' ? state.relationVersions : state.recordVersions).get(id);
  return list?.length ? { id, version: list[list.length - 1] } : undefined;
}
