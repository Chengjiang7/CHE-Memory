// V5.1 / A3. Read-only, bounded local association, no model calls or persisted event objects.
import { LexicalIndex } from '../../../memory-filestore/src/index/lexical.mjs';
import { termFrequencies } from '../../../memory-filestore/src/index/tokenizer.mjs';

export const ASSOCIATION_LIMIT = 4;
export const PER_ANCHOR = 2;
export const PROTECT_PRIMARY = 12;
const SEARCH_LIMIT = 32;
const PARTITION = 'visible-history';
export function associationText(turn) {
  return `${turn?.user ?? ''}\n${turn?.assistant ?? ''}`;
}

export class AnchorLexical {
  constructor(root) {
    this.index = new LexicalIndex(root, 'v51-derived-turns');
    this.count = 0;
  }
  // Permanent prefix only. Recreated on slow rewind / init; never writes to disk.
  sync(turns) {
    for (; this.count < turns.length; this.count++) {
      const { tf, length } = termFrequencies(associationText(turns[this.count]));
      this.index.addDoc(String(this.count), PARTITION, tf, length);
    }
  }
  top(anchor, turns, eligible) {
    const result = this.index.search([PARTITION], associationText(turns[anchor]), {
      limit: SEARCH_LIMIT, eligible: key => eligible.has(Number(key)),
    });
    return result.hits.map(h => Number(h.refKey));
  }
}

export function rankAssociations(anchor, lexical, vector, eligible, k = 60) {
  const scores = new Map();
  for (const ranking of [lexical, vector]) {
    const seen = new Set();
    for (const [rank, idx] of (Array.isArray(ranking) ? ranking : []).slice(0, SEARCH_LIMIT).entries()) {
      if (!Number.isInteger(idx) || !eligible.has(idx) || seen.has(idx)) continue;
      seen.add(idx);
      scores.set(idx, (scores.get(idx) ?? 0) + 1 / (k + rank + 1));
    }
  }
  // Direction and proximity are soft preferences, not hard time windows.
  const weight = idx => 1 + (idx > anchor ? 0.10 : 0) + (Math.abs(idx - anchor) <= 2 ? 0.05 : 0);
  return [...scores].sort((a, b) => b[1] * weight(b[0]) - a[1] * weight(a[0]) || a[0] - b[0]).map(([idx]) => idx);
}

// Replace only the lowest ranked unprotected ordinary hits, one-for-one. If an
// association is already present, annotate it, without eviction. Round robin
// gives distinct anchors a chance before spending their second slot.
export function applyAssociations(cands, anchorRanks, makeCandidate) {
  const baselineCount = cands.length;
  const planned = [];
  const protectedIds = new Set();
  const primaryProtectedIds = new Set(
    cands.filter(c => c.role === 'retrieved').slice(0, PROTECT_PRIMARY).map(c => c.idx)
  );
  const dueIds = new Set(cands.filter(c => c.role === 'due_anchor').map(c => c.idx));
  for (let round = 0; round < PER_ANCHOR && planned.length < ASSOCIATION_LIMIT; round++) {
    for (const { anchor, ranked } of anchorRanks) {
      if (planned.length >= ASSOCIATION_LIMIT) break;
      // Only the top two ranked candidates per anchor: do not fill slots with
      // progressively weaker matches simply because the strongest already exist.
      const idx = ranked.slice(0, PER_ANCHOR).find(i => !protectedIds.has(i) && i !== anchor && !dueIds.has(i));
      if (idx === undefined) continue;
      protectedIds.add(idx);
      planned.push({ idx, anchor });
    }
  }
  const related = [], replaced = [];
  for (const { idx, anchor } of planned) {
    const existing = cands.find(c => c.idx === idx);
    if (existing) {
      existing.anchorIdx = anchor;
      if (existing.role === 'retrieved') existing.role = 'due_related';
    } else {
      const evict = cands.findLastIndex(c => c.role === 'retrieved' && !protectedIds.has(c.idx) && !primaryProtectedIds.has(c.idx));
      if (evict < 0) continue;
      replaced.push(cands[evict].turn);
      cands.splice(evict, 1, { ...makeCandidate(idx), role: 'due_related', anchorIdx: anchor });
    }
    related.push({ idx, anchor });
  }
  if (cands.length !== baselineCount) throw new Error('A3 candidate budget changed');
  return { related, replaced };
}
