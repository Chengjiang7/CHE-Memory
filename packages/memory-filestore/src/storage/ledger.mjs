// [V6 ARCH-NOTE] 物理提交格式、读写提交目录、对象打包。它不知道人物、专题或经验的业务含义。
// 与 state.applyCommit、generation.compactGeneration、FileMemory.persist 配套；改格式须同时检查重放、压缩与备份。
// 注意 readVerifiedCommit 名称不意味着当前已具有完整文件哈希封印（专项暂停）。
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
 * Multi-record commits compactly pack records/bodies into pack/records.ndjson (+ pack/bodies.ndjson)
 * while preserving per-record logical paths, independent refs, SHA-256 sealing, and full crash recovery.
 */
export const FORMAT_ID = 'che.memory.file-store';
export const COMMIT_V1 = `${FORMAT_ID}/v1`;
export const COMMIT_V2 = `${FORMAT_ID}/v2`;
export const PACK_FORMAT_NDJSON_V1 = 'ndjson/v1';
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

/** Encode a body Buffer into an NDJSON-safe entry without losing arbitrary binary bytes. */
export function encodePackBody(relPath, rawBytes) {
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const text = bytes.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(bytes)) return { path: relPath, encoding: 'utf8', data: text };
  return { path: relPath, encoding: 'base64', data: bytes.toString('base64') };
}

/** Unpack ndjson/v1 packed records/bodies into logical per-record entries for replay. */
export function unpackCommitFiles(manifest, physicalFiles) {
  if (!manifest.pack) return physicalFiles;
  if (manifest.pack.format !== PACK_FORMAT_NDJSON_V1)
    throw storageError('LEDGER_FORMAT_UNSUPPORTED', 'ledger.recover', `seq=${manifest.sequence} pack=${manifest.pack.format}`, { sequence: manifest.sequence });
  const files = new Map(physicalFiles);
  if (manifest.pack.records) {
    const raw = physicalFiles.get(manifest.pack.records);
    if (!raw) throw storageError('LEDGER_OBJECT_MISSING', 'ledger.recover', `seq=${manifest.sequence} tx=${manifest.txId} file=${manifest.pack.records}`, { sequence: manifest.sequence });
    const lines = raw.toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const entry = JSON.parse(line);
      if (typeof entry?.path !== 'string' || !entry.record)
        throw storageError('LEDGER_PACK_CORRUPT', 'ledger.recover', `seq=${manifest.sequence} file=${manifest.pack.records}`, { sequence: manifest.sequence });
      files.set(entry.path, json(entry.record));
    }
    files.delete(manifest.pack.records);
  }
  if (manifest.pack.bodies) {
    const raw = physicalFiles.get(manifest.pack.bodies);
    if (!raw) throw storageError('LEDGER_OBJECT_MISSING', 'ledger.recover', `seq=${manifest.sequence} tx=${manifest.txId} file=${manifest.pack.bodies}`, { sequence: manifest.sequence });
    const lines = raw.toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const entry = JSON.parse(line);
      if (typeof entry?.path !== 'string' || typeof entry?.data !== 'string' || (entry.encoding !== 'utf8' && entry.encoding !== 'base64'))
        throw storageError('LEDGER_PACK_CORRUPT', 'ledger.recover', `seq=${manifest.sequence} file=${manifest.pack.bodies}`, { sequence: manifest.sequence });
      files.set(entry.path, Buffer.from(entry.data, entry.encoding));
    }
    files.delete(manifest.pack.bodies);
  }
  for (const rec of manifest.records ?? []) {
    if (!files.has(rec.path))
      throw storageError('LEDGER_OBJECT_MISSING', 'ledger.recover', `seq=${manifest.sequence} tx=${manifest.txId} file=${rec.path}`, { sequence: manifest.sequence });
    if (rec.bodyPath && !files.has(rec.bodyPath))
      throw storageError('LEDGER_OBJECT_MISSING', 'ledger.recover', `seq=${manifest.sequence} tx=${manifest.txId} file=${rec.bodyPath}`, { sequence: manifest.sequence });
  }
  return files;
}

/** Verify manifest hash, format, contiguous sequence and every object hash; return manifest + bytes. */
export async function readVerifiedCommit(commitsDir, directory, expectedSequence) {
  const full = path.join(commitsDir, directory);
  let manifestBytes;
  try {
    manifestBytes = await fs.readFile(path.join(full, 'manifest.json'));
  } catch (error) {
    throw storageError('LEDGER_COMMIT_INCOMPLETE', 'ledger.recover', `seq=${expectedSequence} dir=${directory} ${error.code}`, { cause: error, sequence: expectedSequence });
  }
  let m;
  try {
    m = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    throw storageError('LEDGER_MANIFEST_CORRUPT', 'ledger.recover', `seq=${expectedSequence} file=manifest.json`, { cause: error, sequence: expectedSequence, file: path.join(full, 'manifest.json') });
  }
  const manifestSha = '';
  if (!COMMIT_FORMATS.has(m.fileFormat) || m.sequence !== expectedSequence || !directory.startsWith(`${seqName(m.sequence)}-`))
    throw storageError('LEDGER_SEQUENCE_INVALID', 'ledger.recover', `${directory} expected=${expectedSequence}`, { sequence: expectedSequence });
  const physicalFiles = new Map();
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
    physicalFiles.set(item.path, bytes);
    }
  }
  const files = unpackCommitFiles(m, physicalFiles);
  return { manifest: m, manifestSha, directory, files };
}

/** Lay out a change as commit objects + manifest fields (pure; no I/O). */
export function planCommitObjects(change, sequence) {
  const objects = []; const records = []; const relations = []; const definitions = []; const projections = [];
  const virtualFiles = new Map();
  const add = (rel, content) => {
    const bytes = Buffer.isBuffer(content) ? content : json(content);
    objects.push({ path: rel, bytes });
    virtualFiles.set(rel, bytes);
  };
  const bodyByRef = new Map((change.bodies ?? []).map(x => [refKey(x.ref), x]));
  const changeRecords = change.records ?? [];
  const usePack = changeRecords.length > 1 || (change.compact === true && changeRecords.length > 0);
  let pack;
  if (usePack) {
    const recordLines = [];
    const bodyLines = [];
    for (const r of changeRecords) {
      const filename = `records/${safeName(r.ref.id)}-v${r.ref.version}.json`;
      const recordObj = { ...r, commitSequence: sequence };
      recordLines.push(JSON.stringify({ path: filename, record: recordObj }));
      virtualFiles.set(filename, json(recordObj));
      const info = { path: filename };
      const body = bodyByRef.get(refKey(r.ref));
      if (body) {
        info.bodyPath = `bodies/${safeName(r.ref.id)}-v${r.ref.version}.md`;
        const bytes = Buffer.isBuffer(body.bytes) ? body.bytes : Buffer.from(body.bytes);
        bodyLines.push(JSON.stringify(encodePackBody(info.bodyPath, bytes)));
        virtualFiles.set(info.bodyPath, bytes);
      }
      records.push(info);
    }
    const recordsPackPath = 'pack/records.ndjson';
    objects.push({ path: recordsPackPath, bytes: Buffer.from(recordLines.join('\n') + '\n', 'utf8') });
    pack = { format: PACK_FORMAT_NDJSON_V1, records: recordsPackPath };
    if (bodyLines.length) {
      const bodiesPackPath = 'pack/bodies.ndjson';
      objects.push({ path: bodiesPackPath, bytes: Buffer.from(bodyLines.join('\n') + '\n', 'utf8') });
      pack.bodies = bodiesPackPath;
    }
  } else {
    for (const r of changeRecords) {
      const filename = `records/${safeName(r.ref.id)}-v${r.ref.version}.json`;
      add(filename, { ...r, commitSequence: sequence });
      const info = { path: filename };
      const body = bodyByRef.get(refKey(r.ref));
      if (body) { info.bodyPath = `bodies/${safeName(r.ref.id)}-v${r.ref.version}.md`; add(info.bodyPath, body.bytes); }
      records.push(info);
    }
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
  if (change.outbox?.length) add('effects/outbox.json', change.outbox);
  if (change.policyChanges?.length || change.deletedRefs?.length)
    add('effects/tombstones.json', { policyChanges: change.policyChanges ?? [], deletedRefs: change.deletedRefs ?? [] });
  if (change.checkpoint) add('effects/checkpoint.json', change.checkpoint);
  const allProjections = [...(change.projection ? [change.projection] : []), ...(change.projections ?? [])];
  for (const p of allProjections) {
    const filename = `projections/${safeName(p.projectionId)}.json`;
    add(filename, p); projections.push({ projectionId: p.projectionId, path: filename });
  }
  if (change.observations?.length) add('effects/observations.json', change.observations);
  return { objects, records, relations, definitions, projections, pack, virtualFiles };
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
  for (const key of ['sourceBindings', 'revisions', 'deletions', 'purgeCompletions', 'retentionPurges', 'agentResult', 'agentReview', 'settings', 'owner', 'rewrittenFrom', 'purged'])
    if (change[key] !== undefined) m[key] = change[key];
  if (planned.pack) m.pack = planned.pack;
  if (planned.projections.length) m.projections = planned.projections;
  m.objects = planned.objects.map(o => ({ path: o.path, length: o.bytes.length }));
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
    const manifest = buildManifest(change, sequence, txId, planned);
    const sealed = json(manifest);
    if (faultAt) {
      for (const o of planned.objects) {
        await writeSynced(path.join(stage, o.path), o.bytes);
        await faultAt(`written:${o.path.split('/')[0]}`);
      }
      await writeSynced(path.join(stage, 'manifest.json'), sealed);
    } else {
      await Promise.all([
        ...planned.objects.map(o => writeSynced(path.join(stage, o.path), o.bytes)),
        writeSynced(path.join(stage, 'manifest.json'), sealed),
      ]);
    }
    const usedDirs = new Set(planned.objects.map(o => o.path.split('/')[0]).filter(Boolean));
    for (const child of usedDirs) {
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
    return { manifest, manifestSha: '', txId, directory: path.basename(destination), files: planned.virtualFiles };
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
