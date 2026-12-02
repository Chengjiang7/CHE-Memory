import fs from 'node:fs/promises';
import path from 'node:path';
import { json, readJSONIfExists, writeAtomic, storageError } from './fsio.mjs';
import { policyKey } from './state.mjs';

/**
 * Independent policy fence ("anchor"), stored OUTSIDE the backed-up data directory.
 * It records the newest (subjectId, scopeId) policyVersion / authorizationEpoch / deletionEpoch,
 * so restoring an older data directory cannot resurrect content behind a newer barrier.
 * v1 (P3) anchors are keyed by scopeId only and are read as legacy entries.
 */
export async function readAnchor(anchorPath) {
  const raw = await readJSONIfExists(anchorPath);
  const out = { policies: new Map(), legacyScopes: new Map(), raw };
  if (!raw) return out;
  if (raw.schema === 'che.memory.policy-fence/v1')
    for (const [scopeId, p] of Object.entries(raw.scopes ?? {})) out.legacyScopes.set(scopeId, p);
  else if (raw.schema === 'che.memory.policy-fence/v2')
    for (const p of raw.policies ?? []) out.policies.set(policyKey(p.subjectId, p.scopeId), p);
  else throw storageError('POLICY_FENCE_UNKNOWN', 'anchor.read', `${anchorPath} schema=${raw.schema}`);
  return out;
}

const lags = (now, saved) => !now || (now.deletionEpoch ?? 0) < (saved.deletionEpoch ?? 0) ||
  now.policyVersion < saved.policyVersion || (now.authorizationEpoch ?? 0) < (saved.authorizationEpoch ?? 0);

/** Throw when the ledger state is older than the fence; return true when the fence must advance. */
export function checkAnchor(state, anchor) {
  for (const [scopeId, saved] of anchor.legacyScopes) {
    const candidates = [...state.policies.values()].filter(p => p.scopeId === scopeId);
    const now = candidates.sort((a, b) => (b.deletionEpoch ?? 0) - (a.deletionEpoch ?? 0))[0];
    if (lags(now, saved))
      throw storageError('STALE_BACKUP_POLICY_FENCE', 'anchor.check', `scope=${scopeId} savedEpoch=${now?.deletionEpoch ?? -1} anchorEpoch=${saved.deletionEpoch}`);
  }
  for (const [key, saved] of anchor.policies) {
    const now = state.policies.get(key);
    if (lags(now, saved))
      throw storageError('STALE_BACKUP_POLICY_FENCE', 'anchor.check',
        `subject=${saved.subjectId} scope=${saved.scopeId} savedEpoch=${now?.deletionEpoch ?? -1} anchorEpoch=${saved.deletionEpoch} savedPolicy=${now?.policyVersion ?? -1} anchorPolicy=${saved.policyVersion}`);
  }
  if (anchor.raw?.schema !== 'che.memory.policy-fence/v2') return state.policies.size > 0 || anchor.legacyScopes.size > 0;
  for (const [key, p] of state.policies) {
    const saved = anchor.policies.get(key);
    if (!saved || lags(saved, p)) return true;
  }
  return false;
}

export async function publishAnchor(anchorPath, policies, extra = {}) {
  if (!anchorPath) throw storageError('POLICY_ANCHOR_REQUIRED', 'anchor.publish', 'configure an independently preserved anchorPath');
  await fs.mkdir(path.dirname(anchorPath), { recursive: true });
  const list = [...policies.values()].map(p => ({ subjectId: p.subjectId, scopeId: p.scopeId, policyVersion: p.policyVersion,
    authorizationEpoch: p.authorizationEpoch ?? 0, deletionEpoch: p.deletionEpoch ?? 0 }))
    .sort((a, b) => policyKey(a.subjectId, a.scopeId) < policyKey(b.subjectId, b.scopeId) ? -1 : 1);
  await writeAtomic(anchorPath, json({ schema: 'che.memory.policy-fence/v2', policies: list, ...extra }));
}
