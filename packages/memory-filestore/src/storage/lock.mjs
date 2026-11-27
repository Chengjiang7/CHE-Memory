import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { json, readJSON, syncDirectory, issue } from './fsio.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Stable per-instance Writer lock (`.memory-control/<hash>/writer.lock`, O_EXCL create).
 * - busy and not recoverable  -> error.code 'EEXIST' (P3 contract), phase 'writer-lock', holder info
 * - recoverStale: only when the holder is on this host and its PID is gone (ESRCH)
 * - waitMs: bounded retry for CLI processes that serialise on the same dataRoot
 */
export async function acquireWriterLock(controlDir, { recoverStale = false, waitMs = 0 } = {}) {
  await fs.mkdir(controlDir, { recursive: true });
  const lockFile = path.join(controlDir, 'writer.lock');
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    let handle;
    try { handle = await fs.open(lockFile, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const recovered = recoverStale ? await recoverStaleLock(controlDir, lockFile) : undefined;
      if (recovered) { handle = recovered; }
      else if (Date.now() < deadline) { await sleep(25 + Math.floor(Math.random() * 50)); continue; }
      else {
        let holder;
        try { holder = await readJSON(lockFile); } catch { holder = undefined; }
        throw Object.assign(new Error(`WRITER_LOCKED ${lockFile} held by pid=${holder?.pid ?? 'unknown'} host=${holder?.host ?? 'unknown'}`),
          { code: 'EEXIST', phase: 'writer-lock', path: lockFile, holder, storageCode: 'WRITER_LOCKED' });
      }
    }
    const token = randomUUID();
    await handle.writeFile(json({ pid: process.pid, host: os.hostname(), token, openedAt: new Date().toISOString() }));
    await handle.sync();
    await syncDirectory(controlDir);
    return {
      token, path: lockFile,
      async release() {
        await handle.close();
        await fs.unlink(lockFile);
        await syncDirectory(controlDir);
      },
      async closeHandleOnly() { await handle.close(); },
    };
  }
}

async function recoverStaleLock(controlDir, lockFile) {
  const guard = path.join(controlDir, 'recovery.guard');
  try { await fs.mkdir(guard); } // atomic: only one recovery contender can enter
  catch (error) { if (error.code === 'EEXIST') return undefined; throw error; }
  try {
    let owner;
    try { owner = await readJSON(lockFile); }
    catch (error) {
      // Concrete failure: the holder died between O_EXCL create and writing its PID (empty file).
      if (error.code === 'ENOENT') return undefined;
      if (!(error instanceof SyntaxError)) throw error;
      const stat = await fs.stat(lockFile);
      if (Date.now() - stat.mtimeMs < 5000) return undefined;
      owner = { pid: -1, host: os.hostname() };
    }
    if (owner.host && owner.host !== os.hostname())
      throw issue('AUTHORITY_REJECTED', 'writer-lock', `Writer lock held by another host ${owner.host}; refusing PID-based recovery`);
    let alive = false;
    if (owner.pid > 0) {
      try { process.kill(owner.pid, 0); alive = true; }
      catch (checkError) { if (checkError.code !== 'ESRCH') throw checkError; }
    }
    // A live holder (another process, or a second open in this process) is never displaced:
    // the caller waits up to waitMs and then reports WRITER_LOCKED with the holder's identity.
    if (alive) return undefined;
    await fs.unlink(lockFile);
    return await fs.open(lockFile, 'wx');
  } finally { await fs.rmdir(guard); }
}
