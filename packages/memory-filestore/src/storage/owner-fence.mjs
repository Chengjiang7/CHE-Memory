import { randomUUID } from 'node:crypto';
import { json, readJSONIfExists, writeAtomic, storageError } from './fsio.mjs';

const SCHEMA = 'che.memory.owner-fence/v1';
export const ownerAuthority = owner => ({
  state: owner.state,
  authorityRevision: owner.authorityRevision ?? 0,
  ownerEpoch: owner.ownerEpoch ?? 1,
  migrationId: owner.migrationId ?? null,
  lineageId: owner.lineageId ?? null,
});
const same = (a, b) => a.state === b.state && a.authorityRevision === b.authorityRevision &&
  a.ownerEpoch === b.ownerEpoch && a.migrationId === b.migrationId &&
  (!a.lineageId || !b.lineageId || a.lineageId === b.lineageId);

function fenceFor(owner, lineageId = owner.lineageId ?? randomUUID()) {
  return { schema: SCHEMA, ...ownerAuthority(owner), lineageId, updatedAt: new Date().toISOString() };
}

export async function readOwnerFence(file) {
  const fence = await readJSONIfExists(file);
  if (fence && fence.schema !== SCHEMA)
    throw storageError('OWNER_FENCE_UNKNOWN', 'owner-fence.read', `invalid fence format ${file}`);
  return fence;
}

export function checkOwnerFence(owner, fence, phase = 'owner-fence.check') {
  if (!fence) return;
  if (fence.pending) throw storageError('OWNER_TRANSITION_PENDING', phase,
    `authority change ${fence.pending.transitionId} must be recovered under the instance lock`);
  if (!same(ownerAuthority(owner), fence)) throw storageError('STALE_BACKUP_OWNER_FENCE', phase,
    `ledger owner=${owner.state} revision=${owner.authorityRevision ?? 0} epoch=${owner.ownerEpoch ?? 1}; ` +
    `external owner=${fence.state} revision=${fence.authorityRevision} epoch=${fence.ownerEpoch}`);
}

/** Run only while holding the stable instance Writer lock, after verified Ledger replay. */
export async function reconcileOwnerFence(file, owner) {
  let fence = await readOwnerFence(file);
  if (!fence) {
    fence = fenceFor(owner);
    await writeAtomic(file, json(fence));
    return fence;
  }
  if (fence.pending) {
    const from = fence.pending.from;
    const to = fence.pending.to;
    if (same(ownerAuthority(owner), to)) fence = fenceFor(to, fence.lineageId);
    else if (same(ownerAuthority(owner), from)) fence = fenceFor(from, fence.lineageId);
    else throw storageError('OWNER_FENCE_CONFLICT', 'owner-fence.recover',
      `ledger does not match either side of transition ${fence.pending.transitionId}`);
    await writeAtomic(file, json(fence));
  }
  checkOwnerFence(owner, fence, 'owner-fence.recover');
  return fence;
}

/** Fence is pending before Ledger commit, so a crash cannot leave an unprotected writable old copy. */
export async function prepareOwnerChange(file, current, desired) {
  const fence = await readOwnerFence(file);
  checkOwnerFence(current, fence, 'owner-fence.prepare');
  const next = { ...desired, authorityRevision: fence.authorityRevision + 1, lineageId: fence.lineageId };
  const from = ownerAuthority(current);
  const to = ownerAuthority(next);
  await writeAtomic(file, json({ ...fence, pending: { transitionId: randomUUID(), from, to }, updatedAt: new Date().toISOString() }));
  return next;
}

/** Complete a committed owner transition. Reconcile also handles crash-after-commit on next open. */
export async function finishOwnerChange(file, owner) {
  return reconcileOwnerFence(file, owner);
}

/** Only a verified, empty import destination can adopt another lineage's authority. */
export async function adoptImportedOwnerFence(file, owner) {
  await writeAtomic(file, json(fenceFor(owner, owner.lineageId ?? randomUUID())));
}
