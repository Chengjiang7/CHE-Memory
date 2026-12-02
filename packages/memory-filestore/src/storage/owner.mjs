import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { writeSnapshot, restoreSnapshot, verifySnapshot, verifyLedgerDir } from './backup.mjs';
import { issue, storageError, json, writeAtomic, readJSONIfExists, pathExists, syncDirectory, renameAtomic } from './fsio.mjs';

/** The export package is invisible until the old Owner has durably entered exported. */
export async function exportOwner(store, { outDir, migrationId } = {}, execution) {
  store.checked(execution, execution.authorizedScope, 'owner.export', true);
  const current = store.state.owner;
  const id = migrationId ?? (current.exportIntent ? current.migrationId : undefined) ?? `mig-${randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw storageError('MIGRATION_ID_INVALID', 'owner.export', id);
  if (!['active', 'frozen', 'exported'].includes(current.state) ||
      (current.exportIntent && current.migrationId !== id))
    throw issue('AUTHORITY_REJECTED', 'owner.export', `owner state ${current.state} migration=${current.migrationId ?? 'none'} cannot export ${id}`);
  const parent = path.resolve(outDir);
  const dir = path.join(parent, id);
  const preparing = path.join(parent, `.preparing-${id}`);
  await fs.mkdir(parent, { recursive: true });
  if (current.state === 'exported') {
    // Crash after the exported Ledger commit but before atomic publication: finish the same export.
    if (!await pathExists(dir)) {
      const saved = await verifySnapshot(preparing, 'EXPORT-MANIFEST.json');
      if (saved.migrationId !== id || saved.contentDigest !== current.exportDigest)
        throw storageError('EXPORT_RECOVERY_MISMATCH', 'owner.export', `export ${id} staging does not match committed digest`);
      await renameAtomic(preparing, dir);
      await syncDirectory(parent);
    }
    const manifest = await verifySnapshot(dir, 'EXPORT-MANIFEST.json');
    if (manifest.contentDigest !== current.exportDigest)
      throw storageError('EXPORT_RECOVERY_MISMATCH', 'owner.export', `export ${id} published digest differs from Ledger`);
    return { migrationId: id, path: dir, finalCommit: manifest.finalCommit, contentDigest: manifest.contentDigest, files: manifest.files.length };
  }
  if (await pathExists(dir)) throw storageError('EXPORT_EXISTS', 'owner.export', dir);
  if (current.state === 'active' || !current.exportIntent)
    await store.commitOwner({ state: 'frozen', migrationId: id, exportIntent: true, frozenAt: new Date().toISOString() }, execution);
  // A failed/partial prepared snapshot contains no authority; it can be rebuilt while the Owner is frozen.
  await fs.rm(preparing, { recursive: true, force: true });
  const manifest = await writeSnapshot(store, preparing, 'EXPORT-MANIFEST.json', { schema: 'che.memory.owner-export/v1', migrationId: id,
    fromInstanceId: store.instanceId, ownerEpoch: store.state.owner.ownerEpoch, finalCommit: store.state.sequence });
  await store.commitOwner({ state: 'exported', migrationId: id, exportIntent: false,
    exportDigest: manifest.contentDigest, finalCommit: manifest.finalCommit }, execution);
  if (store.faultAt) await store.faultAt('owner.export:before-publish');
  await renameAtomic(preparing, dir);
  await syncDirectory(parent);
  return { migrationId: id, path: dir, finalCommit: manifest.finalCommit, contentDigest: manifest.contentDigest, files: manifest.files.length };
}

export const CLAIM_FILE = 'MIGRATION-CLAIM.json';

/** A shared export package has exactly one durable import-or-abort claim. */
async function claimExport(exportDir, role, detail, { resumeOwnClaim = false } = {}) {
  const file = path.join(exportDir, CLAIM_FILE);
  try {
    const handle = await fs.open(file, 'wx');
    try { await handle.writeFile(json({ schema: 'che.memory.migration-claim/v1', role, ...detail, at: new Date().toISOString() })); await handle.sync(); }
    finally { await handle.close(); }
    await syncDirectory(exportDir);
    return { file, created: true };
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const existing = (await readJSONIfExists(file)) ?? { role: 'unknown' };
    if (resumeOwnClaim && existing.role === role &&
        ((role === 'revoked' && existing.migrationId === detail.migrationId && existing.revokedBy === detail.revokedBy) ||
         (role === 'imported' && existing.newInstanceId === detail.newInstanceId && existing.targetRoot === detail.targetRoot)))
      return { file, resumed: true };
    return { lost: existing };
  }
}
export const readClaim = exportDir => readJSONIfExists(path.join(exportDir, CLAIM_FILE));

/** Import claims are durable; a crashed importer can resume only at the SAME canonical target. */
export async function importOwnerFiles({ exportDir, dataRoot, instanceId, anchorPath, lockWaitMs = 0 }) {
  const target = path.join(path.resolve(dataRoot), 'memory', instanceId);
  const manifest = await verifySnapshot(exportDir, 'EXPORT-MANIFEST.json');
  if (await pathExists(path.join(target, 'FORMAT.json'))) {
    const current = await verifyLedgerDir(target, anchorPath);
    if (current.sequence > 0) {
      const priorClaim = await readClaim(exportDir);
      const unfinishedOwnImport = priorClaim?.role === 'imported' && priorClaim.targetRoot === target &&
        current.owner.state === 'frozen' && current.owner.migrationId === manifest.migrationId;
      if (!unfinishedOwnImport) throw storageError('IMPORT_TARGET_NOT_EMPTY', 'owner.import', `${target} already holds ${current.sequence} commits`);
    }
  }
  const claim = await claimExport(exportDir, 'imported', { newInstanceId: instanceId, targetRoot: target, migrationId: manifest.migrationId }, { resumeOwnClaim: true });
  if (claim.lost) throw storageError(claim.lost.role === 'revoked' ? 'EXPORT_REVOKED' : 'EXPORT_ALREADY_CLAIMED', 'owner.import',
    `${exportDir} already claimed (${claim.lost.role}${claim.lost.newInstanceId ? ` by ${claim.lost.newInstanceId}` : ''})`);
  if (claim.resumed && await pathExists(path.join(target, 'FORMAT.json'))) {
    const existing = await verifyLedgerDir(target, anchorPath);
    if (existing.owner.migrationId === manifest.migrationId &&
        (existing.owner.state === 'frozen' || (existing.owner.state === 'active' && existing.owner.importedFrom?.migrationId === manifest.migrationId)))
      return { restoredTo: target, sequence: existing.sequence, resumed: true, manifest: { ...manifest, files: manifest.files.length } };
    if (existing.sequence > 0)
      throw storageError('IMPORT_RESUME_CONFLICT', 'owner.import', `${target} has a different Owner history`);
  }
  try {
    return await restoreSnapshot({ dir: exportDir, manifestName: 'EXPORT-MANIFEST.json', dataRoot, instanceId,
      anchorPath, adoptFence: true, requireEmptyTarget: true, lockWaitMs });
  } catch (error) {
    // This process owns only a newly created claim. A prior crashed claim must not be revoked here.
    if (claim.created) await fs.rm(claim.file, { force: true });
    throw error;
  }
}

export async function writeTakeoverReceipt(exportDir, receipt) {
  await writeAtomic(path.join(exportDir, CLAIM_FILE), json({ schema: 'che.memory.migration-claim/v1', role: 'imported', ...receipt, at: new Date().toISOString() }));
}

/** State transitions are checked as an entire (source, target) edge; no terminal-state detours. */
export async function setOwnerState(store, { state, migrationId, abortExportDir }, execution) {
  store.checked(execution, execution.authorizedScope, `owner.${state}`, true);
  const current = store.state.owner;
  if (migrationId && current.migrationId && migrationId !== current.migrationId)
    throw issue('VERSION_CONFLICT', `owner.${state}`, `migration ${migrationId} != ${current.migrationId}`);
  if (current.state === state) return current;
  if (state === 'frozen' && current.state === 'active')
    return store.commitOwner({ state: 'frozen', migrationId: null, exportIntent: false, frozenAt: new Date().toISOString() }, execution);
  if (state === 'active' && current.state === 'frozen' && !current.exportIntent)
    return store.commitOwner({ state: 'active', migrationId: null, exportIntent: false }, execution);
  if (state === 'finalized' && current.state === 'exported')
    return store.commitOwner({ state: 'finalized', migrationId: current.migrationId, exportIntent: false }, execution);
  if (state === 'active' && current.state === 'exported' && abortExportDir) {
    const manifest = await verifySnapshot(abortExportDir, 'EXPORT-MANIFEST.json');
    if (manifest.migrationId !== current.migrationId || manifest.fromInstanceId !== store.instanceId ||
        manifest.contentDigest !== current.exportDigest)
      throw issue('AUTHORITY_REJECTED', 'owner.thaw', `${abortExportDir} is not the committed export package of ${current.migrationId}`);
    const claim = await claimExport(abortExportDir, 'revoked', { migrationId: current.migrationId, revokedBy: store.instanceId }, { resumeOwnClaim: true });
    if (claim.lost) throw issue('AUTHORITY_REJECTED', 'owner.thaw',
      `migration ${current.migrationId} was already ${claim.lost.role === 'imported' ? `imported by ${claim.lost.newInstanceId ?? 'another owner'}` : claim.lost.role}; the old owner stays fenced`);
    return store.commitOwner({ state: 'active', migrationId: null, exportIntent: false,
      abortedMigration: current.migrationId, revokedExport: manifest.contentDigest }, execution);
  }
  throw issue('AUTHORITY_REJECTED', `owner.${state}`, `forbidden owner transition ${current.state} -> ${state}`);
}
