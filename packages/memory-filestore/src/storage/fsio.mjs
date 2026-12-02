// [V6 ARCH-NOTE] 文件 I/O 公共工具。单文件原子替换不等于多文件事务，也不保证读-比较-写之间的 CAS 原子性；工作区和索引尤其要区分。
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';

/** File primitives shared by the Ledger writer, recovery, backups and derived stores. */
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
export const seqName = seq => String(seq).padStart(18, '0');
export const safeName = id => sha(Buffer.from(id, 'utf8'));

/** P-F: durability switch. Bench runs can trade crash-durability for ingest speed;
 *  a crash is recoverable because the embed cache + contexts.jsonl replay the work.
 *  Default stays 1 (fsync on) so library users keep the old behaviour. */
export const FSYNC = process.env.CHE_FILESTORE_FSYNC !== '0';

export async function syncDirectory(directory) {
  if (!FSYNC) return;
  try {
    const handle = await fs.open(directory, 'r');
    try { if (FSYNC) await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    // Node cannot open or flush directory handles on some Windows filesystems.
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  }
}

export async function renameAtomic(from, to) {
  for (const wait of [0, 25, 75, 150, 300]) {
    if (wait) await delay(wait);
    try { await fs.rename(from, to); return; }
    catch (error) {
      // Sharing violations can be transient while antivirus releases the path.
      if (process.platform !== 'win32' || wait === 300 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    }
  }
}

/** Exclusive create + fsync. Used for immutable commit objects. */
export async function writeSynced(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const handle = await fs.open(file, 'wx');
  try { await handle.writeFile(bytes); if (FSYNC) await handle.sync(); }
  finally { await handle.close(); }
}

/** Replace a mutable metadata file atomically: temp write, fsync, rename, directory fsync. */
export async function writeAtomic(file, bytes) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeSynced(temp, bytes);
  await renameAtomic(temp, file);
  await syncDirectory(path.dirname(file));
}

export async function readJSON(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }

export async function readJSONIfExists(file) {
  try { return await readJSON(file); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

export async function pathExists(file) {
  try { await fs.access(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** Recursively list files (relative POSIX paths) under a directory. */
export async function listFiles(root, base = root) {
  const out = [];
  let entries;
  try { entries = await fs.readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return out; throw error; }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

/** fsync every directory below root (inclusive), used before publishing a copied tree. */
export async function syncTree(root) {
  if (!FSYNC) return;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) if (entry.isDirectory()) await syncTree(path.join(root, entry.name));
  await syncDirectory(root);
}

/** Copy a file and fsync the copy. */
export async function copySynced(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.copyFile(from, to, fs.constants?.COPYFILE_EXCL ?? 1);
  const handle = await fs.open(to, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Domain/store error carrying code/phase/cause, never a bare "operation failed". */
export const issue = (code, phase, message, cause, extra) => Object.assign(new Error(message), {
  name: 'MemoryDomainError', code, phase, ...(cause === undefined ? {} : { cause }), ...(extra ?? {}),
});
/** Storage/runtime error (not one of the six public domain codes). */
export const storageError = (code, phase, message, extra) => Object.assign(new Error(`${code} ${message}`), {
  name: 'MemoryStorageError', code, phase, ...(extra ?? {}),
});
