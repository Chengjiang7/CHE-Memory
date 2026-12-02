// [V6 ARCH-NOTE] 权威备份与恢复。运行目录中的队列、工作区和派生索引不等同于权威知识；恢复后不能沿用未来运行状态。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha, json, listFiles, copySynced, syncTree, readJSON, readJSONIfExists, writeSynced, writeAtomic, storageError, syncDirectory, pathExists, renameAtomic } from './fsio.mjs';
import { resolveGeneration, listCommitDirs, readVerifiedCommit } from './ledger.mjs';
import { newState, applyCommit } from './state.mjs';
import { readAnchor, checkAnchor, publishAnchor } from './anchor.mjs';
import { acquireWriterLock } from './lock.mjs';
import { coordinationDir, ownerFenceFile, restoreJournalFile } from './coordination.mjs';
import { readOwnerFence, checkOwnerFence, reconcileOwnerFence, adoptImportedOwnerFence } from './owner-fence.mjs';

/**
 * Backup / restore (A1 / T04, FST-13/14). A backup holds the authoritative minimum: FORMAT.json,
 * the generation pointer and every commit of the current generation, plus a policy snapshot. Indexes,
 * runtime state and views are excluded (rebuildable). Restore verifies every SHA, then replays the
 * ledger and checks it against the CURRENT independent fence BEFORE the directory is published, so a
 * backup older than a deletion/revocation barrier is refused and never becomes readable.
 */
export const EXCLUDED = ['indexes/', 'runtime/', 'views/', 'exports/', 'edits/', 'ledger/staging/', 'ledger/writer.lock', 'ledger/recovery.guard'];

async function snapshotFiles(root) {
  const { generation, commitsDir } = await resolveGeneration(root);
  const rel = p => path.relative(root, p).split(path.sep).join('/');
  const files = ['FORMAT.json'];
  if (generation > 1) files.push('ledger/CURRENT.json');
  for (const f of await listFiles(commitsDir)) files.push(`${rel(commitsDir)}/${f}`);
  return { generation, files };
}

export async function writeSnapshot(store, outDir, manifestName, header) {
  const { generation, files } = await snapshotFiles(store.root);
  const target = path.join(outDir, 'memory', store.instanceId);
  const entries = [];
  for (const file of files) {
    await copySynced(path.join(store.root, file), path.join(target, file));
    const bytes = await fs.readFile(path.join(target, file));
    entries.push({ path: `memory/${store.instanceId}/${file}`, sha256: sha(bytes), size: bytes.length });
  }
  const policies = [...store.state.policies.values()].map(p => ({ subjectId: p.subjectId, scopeId: p.scopeId, policyVersion: p.policyVersion,
    authorizationEpoch: p.authorizationEpoch ?? 0, deletionEpoch: p.deletionEpoch ?? 0, revoked: p.revoked }));
  const manifest = { ...header, instanceId: store.instanceId, createdAt: new Date().toISOString(), sequence: store.state.sequence,
    ledgerGeneration: generation, policies, excluded: EXCLUDED, files: entries,
    contentDigest: sha(Buffer.from(entries.map(e => `${e.path}:${e.sha256}`).join('\n'), 'utf8')) };
  const sealed = json(manifest);
  await writeSynced(path.join(outDir, manifestName), sealed);
  await writeSynced(path.join(outDir, manifestName.replace(/\.json$/, '.sha256')), Buffer.from(sha(sealed) + '\n', 'utf8'));
  await syncTree(outDir);
  return manifest;
}

export async function createBackup(store, { outDir, backupId = `bk-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}` }) {
  const dir = path.join(path.resolve(outDir), backupId);
  try { await fs.access(dir); throw storageError('BACKUP_EXISTS', 'backup.create', dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const manifest = await writeSnapshot(store, dir, 'BACKUP-MANIFEST.json', { schema: 'che.memory.backup/v1', backupId });
  const registry = path.join(store.root, 'runtime', 'backups.json');
  const list = (await readJSONIfExists(registry)) ?? [];
  list.push({ backupId, path: dir, sequence: manifest.sequence, createdAt: manifest.createdAt, ledgerGeneration: manifest.ledgerGeneration });
  await fs.mkdir(path.dirname(registry), { recursive: true });
  await writeAtomic(registry, json(list));
  return { backupId, path: dir, sequence: manifest.sequence, files: manifest.files.length, contentDigest: manifest.contentDigest, ledgerGeneration: manifest.ledgerGeneration };
}

export async function verifySnapshot(dir, manifestName) {
  const bytes = await fs.readFile(path.join(dir, manifestName));
  const expected = (await fs.readFile(path.join(dir, manifestName.replace(/\.json$/, '.sha256')), 'utf8')).trim();
  if (sha(bytes) !== expected) throw storageError('BACKUP_MANIFEST_HASH_MISMATCH', 'backup.verify', path.join(dir, manifestName));
  const manifest = JSON.parse(bytes.toString('utf8'));
  for (const f of manifest.files) {
    if (f.path.split('/').includes('..') || f.path.startsWith('/')) throw storageError('BACKUP_INVALID_PATH', 'backup.verify', f.path);
    let got;
    try { got = sha(await fs.readFile(path.join(dir, f.path))); }
    catch (e) { throw storageError('BACKUP_FILE_MISSING', 'backup.verify', `${f.path} ${e.code}`); }
    if (got !== f.sha256) throw storageError('BACKUP_HASH_MISMATCH', 'backup.verify', f.path);
  }
  return manifest;
}

/** Replay a candidate instance directory read-only and check it against the fence (no publish). */
export async function verifyLedgerDir(root, anchorPath) {
  const { commitsDir } = await resolveGeneration(root);
  const s = newState();
  for (const directory of await listCommitDirs(commitsDir)) {
    const { manifest, files } = await readVerifiedCommit(commitsDir, directory, s.sequence + 1);
    applyCommit(s, manifest, files);
  }
  if (anchorPath) checkAnchor(s, await readAnchor(anchorPath));
  return s;
}

/**
 * Settle a crash in the middle of an instance-directory replacement, with the stable
 * instance lock ALREADY held. Never let normal initialization create a fresh empty
 * final directory before inspecting this durable journal.
 */
export async function recoverInterruptedRestore({ dataRoot, instanceId, anchorPath }) {
  const finalRoot = path.join(path.resolve(dataRoot), 'memory', instanceId);
  const journal = restoreJournalFile(dataRoot, instanceId);
  const tx = await readJSONIfExists(journal);
  if (!tx) return { recovered: false };
  if (tx.schema !== 'che.memory.restore-transaction/v1' || tx.finalRoot !== finalRoot ||
      !tx.staging?.startsWith(`${finalRoot}.restoring-`) ||
      (tx.targetExisted && !tx.replaced?.startsWith(`${finalRoot}.replaced-`)))
    throw storageError('RESTORE_JOURNAL_INVALID', 'restore.recover', `unexpected pending transaction in ${journal}`);
  const hasFinal = await pathExists(finalRoot);
  const hasStage = await pathExists(tx.staging);
  const hasReplaced = tx.replaced ? await pathExists(tx.replaced) : false;
  const parent = path.dirname(finalRoot);
  if (hasReplaced && !hasFinal) {
    // Crash between the two renames: restore the exact former authoritative directory.
    await renameAtomic(tx.replaced, finalRoot);
    await syncDirectory(parent);
    if (hasStage) await fs.rm(tx.staging, { recursive: true, force: true });
    await fs.rm(journal);
    await syncDirectory(path.dirname(journal));
    return { recovered: true, action: 'rollback-old-ledger' };
  }
  const published = hasFinal && !hasStage && (hasReplaced || !tx.targetExisted);
  if (published) {
    const candidate = await verifyLedgerDir(finalRoot, anchorPath);
    if (tx.adoptFence) {
      const anchor = anchorPath ? await readAnchor(anchorPath) : undefined;
      if (anchorPath && !anchor.raw) {
        await publishAnchor(anchorPath, candidate.policies);
      }
      await adoptImportedOwnerFence(ownerFenceFile(dataRoot, instanceId), candidate.owner);
    } else {
      checkOwnerFence(candidate.owner, await readOwnerFence(ownerFenceFile(dataRoot, instanceId)), 'restore.recover');
    }
    await fs.rm(journal);
    await syncDirectory(path.dirname(journal));
    return { recovered: true, action: 'complete-published-ledger', sequence: candidate.sequence };
  }
  if (hasFinal && hasStage && !hasReplaced) {
    // Crash before the first rename. The original final path is still authoritative.
    await fs.rm(tx.staging, { recursive: true, force: true });
    await fs.rm(journal);
    await syncDirectory(path.dirname(journal));
    return { recovered: true, action: 'discard-unpublished-stage' };
  }
  if (!hasFinal && hasStage && !hasReplaced && !tx.targetExisted) {
    // First install interrupted before publication; leave the destination uninitialized.
    await fs.rm(tx.staging, { recursive: true, force: true });
    await fs.rm(journal);
    await syncDirectory(path.dirname(journal));
    return { recovered: true, action: 'discard-unpublished-initial-stage' };
  }
  throw storageError('RESTORE_RECOVERY_AMBIGUOUS', 'restore.recover',
    `journal=${journal} final=${hasFinal} staging=${hasStage} replaced=${hasReplaced}; preserve all candidates for inspection`);
}

/**
 * Stable external lock + durable rename journal + independent Policy/Owner fences.
 * The old instance remains available under .replaced-* following a successful replace.
 * A crash before the new directory is published rolls back; a crash after publication
 * completes the verified new directory before the next Memory process opens it.
 */
export async function restoreSnapshot({ dir, manifestName, dataRoot, instanceId, anchorPath, replace = false,
    adoptFence = false, requireEmptyTarget = false, lockWaitMs = 0, faultAt }) {
  const finalRoot = path.join(path.resolve(dataRoot), 'memory', instanceId);
  const controlDir = coordinationDir(dataRoot, instanceId);
  const ownerFile = ownerFenceFile(dataRoot, instanceId);
  const journal = restoreJournalFile(dataRoot, instanceId);
  const writer = await acquireWriterLock(controlDir, { recoverStale: true, waitMs: lockWaitMs });
  let transactionWritten = false;
  let staging;
  try {
    await recoverInterruptedRestore({ dataRoot, instanceId, anchorPath });
    const manifest = await verifySnapshot(dir, manifestName);
    if (manifest.instanceId !== instanceId && !adoptFence)
      throw storageError('RESTORE_INSTANCE_MISMATCH', 'restore', `${manifest.instanceId} != ${instanceId}`);
    const targetExists = await pathExists(finalRoot);
    if (targetExists && !replace && !requireEmptyTarget)
      throw storageError('RESTORE_TARGET_EXISTS', 'restore', `${finalRoot} exists; pass replace to move it aside`);
    if (targetExists && requireEmptyTarget) {
      const existing = await verifyLedgerDir(finalRoot, anchorPath);
      if (existing.sequence > 0)
        throw storageError('IMPORT_TARGET_NOT_EMPTY', 'owner.import', `${finalRoot} has ${existing.sequence} commits`);
    }
    if (targetExists && !await readOwnerFence(ownerFile)) {
      const original = await verifyLedgerDir(finalRoot, anchorPath);
      await reconcileOwnerFence(ownerFile, original.owner);
    }
    if (adoptFence && anchorPath && (await readAnchor(anchorPath)).raw)
      throw storageError('RESTORE_FENCE_EXISTS', 'restore', `refusing to overwrite existing fence ${anchorPath}`);
    // A prior crash before the durable journal leaves only uncommitted staging, never an authority.
    for (const name of await fs.readdir(path.dirname(finalRoot)).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }))
      if (name.startsWith(`${instanceId}.restoring-`))
        await fs.rm(path.join(path.dirname(finalRoot), name), { recursive: true, force: true });

    const id = randomUUID();
    staging = `${finalRoot}.restoring-${id}`;
    const movedAside = targetExists ? `${finalRoot}.replaced-${id}` : undefined;
    await fs.mkdir(staging, { recursive: true });
    const prefix = `memory/${manifest.instanceId}/`;
    for (const f of manifest.files)
      await copySynced(path.join(dir, f.path), path.join(staging, f.path.slice(prefix.length)));
    if (manifest.instanceId !== instanceId) {
      const format = await readJSON(path.join(staging, 'FORMAT.json'));
      await writeAtomic(path.join(staging, 'FORMAT.json'), json({ ...format, instanceId, ownerEpoch: (format.ownerEpoch ?? 1) + 1 }));
    }
    // A valid zero-commit snapshot has no files under commits/. Recreate the
    // empty directory in staging, without changing verification of nonempty ledgers.
    if (manifest.sequence === 0) {
      const { commitsDir } = await resolveGeneration(staging);
      await fs.mkdir(commitsDir, { recursive: true });
    }
    const state = await verifyLedgerDir(staging, anchorPath);
    if (!adoptFence) checkOwnerFence(state.owner, await readOwnerFence(ownerFile), 'restore.validate');
    await syncTree(staging);
    const tx = { schema: 'che.memory.restore-transaction/v1', id, instanceId, finalRoot,
      staging, replaced: movedAside ?? null, targetExisted: targetExists, adoptFence,
      startedAt: new Date().toISOString(), expectedSequence: state.sequence };
    await writeAtomic(journal, json(tx));
    transactionWritten = true;
    if (faultAt) await faultAt('restore:before-swap');
    if (targetExists) {
      await renameAtomic(finalRoot, movedAside);
      await syncDirectory(path.dirname(finalRoot));
    }
    if (faultAt) await faultAt('restore:after-old-moved');
    await renameAtomic(staging, finalRoot);
    await syncDirectory(path.dirname(finalRoot));
    if (faultAt) await faultAt('restore:after-publish');
    await recoverInterruptedRestore({ dataRoot, instanceId, anchorPath });
    transactionWritten = false;
    return { restoredTo: finalRoot, sequence: state.sequence, movedAside,
      manifest: { ...manifest, files: manifest.files.length } };
  } catch (error) {
    if (transactionWritten) {
      // In-process failures obey the same recovery semantics as a process crash.
      await recoverInterruptedRestore({ dataRoot, instanceId, anchorPath });
    } else if (staging) {
      await fs.rm(staging, { recursive: true, force: true });
    }
    throw error;
  } finally {
    await writer.release();
  }
}
