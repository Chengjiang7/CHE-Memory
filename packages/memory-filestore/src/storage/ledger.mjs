import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha, json, seqName, safeName, syncDirectory, writeSynced, readJSONIfExists, storageError, renameAtomic } from './fsio.mjs';

/**
 * OwnerLedger file layer (A1 / S1).
 * Commit directory = one atomic, immutable, SHA-sealed transaction. v1 (P3) commits are read
 * unchanged; new commits use v2, a strict superset of v1 manifest fields.
 * Generation 1 lives at ledger/commits (P3 layout). Later generations (created only by
 * physical purge compaction) live at ledger/generations/<g>/commits, selected by ledger/CURRENT.json.
 */
export const FORMAT_ID = 'che.memory.file-store';
export const COMMIT_V1 = `${FORMAT_ID}/v1`;
export const COMMIT_V2 = `${FORMAT_ID}/v2`;
const COMMIT_FORMATS = new Set([COMMIT_V1, COMMIT_V2]);
export const refKey = ref => JSON.stringify([ref.id, ref.version]);

export function generationDir(root, generation) {
  return generation === 1 ? path.join(root, 'ledger') : path.join(root, 'ledger', 'generations', String(generation).padStart(6, '0'));
}
export function commitsDirFor(root, generation) { return path.join(generationDir(root, generation), 'commits'); }

/** Read the generation pointer. Missing pointer means generation 1 (P3 layout). */
export async function resolveGeneration(root) {
  const pointer = await readJSONIfExists(path.join(root, 'ledger', 'CURRENT.json'));
  if (!pointer) return { generation: 1, commitsDir: commitsDirFor(root, 1), pointer: undefined };
  if (!Number.isInteger(pointer.generation) || pointer.generation < 2)
    throw storageError('LEDGER_POINTER_INVALID', 'ledger.generation', JSON.stringify(pointer));
  return { generation: pointer.generation, commitsDir: commitsDirFor(root, pointer.generation), pointer };
}

export async function listCommitDirs(commitsDir) {
  return (await fs.readdir(commitsDir, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort();
}

/** Verify manifest hash, format, contiguous sequence and every object hash; return manifest + bytes. */
export async function readVerifiedCommit(commitsDir, directory, expectedSequence) {
  const full = path.join(commitsDir, directory);
  let manifestBytes, expectedManifestHash;
  try {
    const [manifest, hash] = await Promise.all([fs.readFile(path.join(full, 'manifest.json')),fs.readFile(path.join(full, 'manifest.sha256'),'utf8')]);
    manifestBytes = manifest; expectedManifestHash = hash.trim();
  } catch (error) {
    throw storageError('LEDGER_COMMIT_INCOMPLETE', 'ledger.recover', `seq=${expectedSequence} dir=${directory} ${error.code}`, { cause: error, sequence: expectedSequence });
  }
  const manifestSha = sha(manifestBytes);
  if (manifestSha !== expectedManifestHash)
    throw storageError('LEDGER_HASH_MISMATCH', 'ledger.recover', `seq=${expectedSequence} file=manifest.json`, { sequence: expectedSequence, file: path.join(full, 'manifest.json') });
  const m = JSON.parse(manifestBytes.toString('utf8'));
  if (!COMMIT_FORMATS.has(m.fileFormat) || m.sequence !== expectedSequence || !directory.startsWith(`${seqName(m.sequence)}-`))
    throw storageError('LEDGER_SEQUENCE_INVALID', 'ledger.recover', `${directory} expected=${expectedSequence}`, { sequence: expectedSequence });
  const files = new Map();
  for (const item of m.objects) {
    if (item.path.startsWith('/') || item.path.split('/').includes('..') || item.path.includes('\\'))
      throw storageError('LEDGER_INVALID_PATH', 'ledger.recover', `tx=${m.txId} path=${item.path}`, { sequence: m.sequence });
  }
  for (let start=0;start<m.objects.length;start+=8) {
    const batch=m.objects.slice(start,start+8);
    const reads=await Promise.allSettled(batch.map(item=>fs.readFile(path.join(full,item.path))));
    for(let i=0;i<batch.length;i++){
    const item=batch[i];let bytes;
    try { if(reads[i].status==='rejected')throw reads[i].reason;bytes=reads[i].value; }
    catch (error) { throw storageError('LEDGER_OBJECT_MISSING', 'ledger.recover', `seq=${m.sequence} tx=${m.txId} file=${item.path} ${error.code}`, { sequence: m.sequence, cause: error }); }
    if (sha(bytes) !== item.sha256)
      throw storageError('LEDGER_HASH_MISMATCH', 'ledger.recover', `seq=${m.sequence} tx=${m.txId} file=${item.path}`, { sequence: m.sequence, file: item.path });
    files.set(item.path, bytes);
    }
  }
  return { manifest: m, manifestSha, directory, files };
}

/** Lay out a change as commit objects + manifest fields (pure; no I/O). */
export function planCommitObjects(change, sequence) {
  const objects = []; const records = []; const relations = []; const definitions = []; const projections = [];
  const add = (rel, content) => {
    const bytes = Buffer.isBuffer(content) ? content : json(content);
    objects.push({ path: rel, bytes });
  };
  for (const r of change.records ?? []) {
    const filename = `records/${safeName(r.ref.id)}-v${r.ref.version}.json`;
    add(filename, { ...r, commitSequence: sequence });
    const info = { path: filename };
    const body = (change.bodies ?? []).find(x => refKey(x.ref) === refKey(r.ref));
    if (body) { info.bodyPath = `bodies/${safeName(r.ref.id)}-v${r.ref.version}.md`; add(info.bodyPath, body.bytes); }
    records.push(info);
  }
  for (const r of change.relations ?? []) {
    const filename = `relations/${safeName(r.ref.id)}-v${r.ref.version}.json`;
    add(filename, r); relations.push({ path: filename });
  }
  for (const snapshot of change.definitions ?? []) {
    const filename = `definitions/${safeName(JSON.stringify([snapshot.ref.id, snapshot.ref.version]))}.json`;
    add(filename, snapshot); definitions.push({ path: filename });
  }
  if (change.activations?.length) add('effects/activations.json', change.activations);
  add('effects/outbox.json', change.outbox ?? []);
  if (change.policyChanges?.length || change.deletedRefs?.length)
    add('effects/tombstones.json', { policyChanges: change.policyChanges ?? [], deletedRefs: change.deletedRefs ?? [] });
  if (change.checkpoint) add('effects/checkpoint.json', change.checkpoint);
  const allProjections = [...(change.projection ? [change.projection] : []), ...(change.projections ?? [])];
  for (const p of allProjections) {
    const filename = `projections/${safeName(p.projectionId)}.json`;
    add(filename, p); projections.push({ projectionId: p.projectionId, path: filename });
  }
  if (change.observations?.length) add('effects/observations.json', change.observations);
  return { objects, records, relations, definitions, projections };
}

export function buildManifest(change, sequence, txId, planned) {
  const m = {
    fileFormat: COMMIT_V2, txId, sequence, committedAt: change.committedAt ?? new Date().toISOString(),
    kind: change.kind, actor: change.actor, readSet: change.readSet ?? [],
    records: planned.records, relations: planned.relations, definitions: planned.definitions,
    activations: change.activations ?? [], outbox: change.outbox ?? [], policyChanges: change.policyChanges ?? [],
    deletedRefs: change.deletedRefs ?? [], sourceBinding: change.sourceBinding,
    draftId: change.draftId, draftDigest: change.draftDigest,
    receipt: change.receipt, checkpoint: change.checkpoint,
  };
  for (const key of ['revisions', 'deletions', 'purgeCompletions', 'retentionPurges', 'agentResult', 'agentReview', 'settings', 'owner', 'rewrittenFrom', 'purged'])
    if (change[key] !== undefined) m[key] = change[key];
  if (planned.projections.length) m.projections = planned.projections;
  m.objects = planned.objects.map(o => ({ path: o.path, sha256: sha(o.bytes), length: o.bytes.length }));
  return m;
}

/**
 * Write a commit: staging -> fsync files/dirs -> rename into commits/ -> fsync commits/.
 * Fault points (test-only) are emitted at each staging object, before/after rename.
 */
export async function writeCommit({ root, commitsDir, sequence, change, faultAt }) {
  const txId = change.txId ?? randomUUID();
  const stage = path.join(root, 'ledger', 'staging', txId);
  const destination = path.join(commitsDir, `${seqName(sequence)}-${txId}`);
  const planned = planCommitObjects(change, sequence);
  await fs.mkdir(stage, { recursive: true });
  try {
    for (const o of planned.objects) {
      await writeSynced(path.join(stage, o.path), o.bytes);
      if (faultAt) await faultAt(`written:${o.path.split('/')[0]}`);
    }
    const manifest = buildManifest(change, sequence, txId, planned);
    const sealed = json(manifest);
    await writeSynced(path.join(stage, 'manifest.json'), sealed);
    await writeSynced(path.join(stage, 'manifest.sha256'), Buffer.from(sha(sealed) + '\n', 'utf8'));
    for (const child of ['effects', 'records', 'relations', 'bodies', 'projections', 'definitions']) {
      try { await syncDirectory(path.join(stage, child)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    await syncDirectory(stage);
    await syncDirectory(path.dirname(stage));
    if (faultAt) await faultAt('before-rename');
    await renameAtomic(stage, destination);
    if (faultAt) await faultAt('after-rename');
    await syncDirectory(commitsDir);
    if (faultAt) await faultAt('after-commit-dir-sync');
    const files = new Map(planned.objects.map(o => [o.path, o.bytes]));
    return { manifest, manifestSha: sha(sealed), txId, directory: path.basename(destination), files };
  } catch (error) {
    throw Object.assign(new Error(`FILESTORE_COMMIT_FAILED tx=${txId} sequence=${sequence} code=${error.code ?? error.name} path=${error.path ?? 'unknown'}: ${error.message}`, { cause: error }),
      { txId, sequence, phase: 'filestore.commit', ioCode: error.code, code: 'FILESTORE_COMMIT_FAILED' });
  }
}

/** Quarantine unpublished staging directories (never public). */
export async function quarantineStaging(root) {
  const staging = path.join(root, 'ledger', 'staging');
  const residues = await fs.readdir(staging);
  if (!residues.length) return [];
  const orphan = path.join(root, 'runtime', 'orphaned-staging');
  await fs.mkdir(orphan, { recursive: true });
  for (const d of residues) await renameAtomic(path.join(staging, d), path.join(orphan, `${Date.now()}-${randomUUID()}-${d}`));
  return residues;
}
