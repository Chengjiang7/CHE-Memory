// [V6 ARCH-NOTE] 百科导出的文件写入、目录与元数据。处理输出文件而非权威认知；重建不应该修改 Ledger。
// Obsidian vault writer (encyclopedia plan S9). Export only — nothing under exports/ is ever read back.
// The rendered files are written to a temporary sibling directory and moved into place with one rename, so a
// reader never sees a half-written seq-<n> export. Older seq-* exports of the same vault are removed afterwards:
// an export rendered before a source deletion must not keep the deleted content alive (it is regenerable).
// F1-A6 (X2/X3): leftover `.tmp-*` / `.old-*` directories of a crashed export are removed first (they may hold derived
// text and are never a vault); pruning removes only OLDER seq-* exports (an export `--through` an old sequence never
// deletes a newer one); a failure to remove an old directory after the successful rename (Windows EBUSY / EPERM) is a
// warning, never an error.
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {renameAtomic, syncDirectory, writeSynced} from '../../../memory-filestore/src/storage/fsio.mjs';

// F4-B1: an export directory is seq-<n> (mode current, unchanged) or seq-<n>-evolution / seq-<n>-diagnostic; pruning only
// removes OLDER exports of the SAME mode.
const exists = async p => { try { await fs.lstat(p); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
const EXPORT_NAME = /^seq-(\d+)(?:-(evolution|diagnostic))?$/u;
const seqOf = name => Number(EXPORT_NAME.exec(name)?.[1] ?? NaN);
const modeOf = name => EXPORT_NAME.exec(name)?.[2] ?? 'current';
/** Directory name of an export of `mode` at Ledger sequence `sequence`. */
export const exportDirName = (sequence, mode = 'current') => (mode === 'current' ? `seq-${sequence}` : `seq-${sequence}-${mode}`);
const sha256 = text => createHash('sha256').update(text).digest('hex');
const stableJson = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
/** F4-B2: the manifest inputs of an export, derived from a readNativeSemantic() result only (no model, no I/O):
 *  prefix-safe coverage / evolution / gap-fill, the visible range, and digests of the visible history (source identities
 *  only), the formation settings (never names, keys or model config), the committed ledger state and the index. */
export function exportMetaOf(read, {scopeId = null, featureDigest = null, generatedAt = null} = {}) {
  const ledger = read?.ledger, visibleWindows = Number.isSafeInteger(read?.visibleWindows) ? read.visibleWindows : 0;
  let last = Number.isSafeInteger(read?.lastVisibleTurn) ? read.lastVisibleTurn : null;
  if (last === null && typeof read?.evidence === 'function') {   // fallback: scan the evidence of the formed range
    const cov = ledger ? [...ledger.coverage().values()] : [];
    const bound = Math.max(0, ...cov.map(c => c.lastTurn ?? 0), ...(read.view?.objects ?? []).flatMap(o => o.turns ?? []));
    last = 0;
    for (let n = 1; n <= bound; n++) if (read.evidence(n).length) last = n;
  }
  const W = ledger?.opts?.wave ?? 1;
  const coverage = ledger ? new Map([...ledger.coverage()].filter(([k]) => k < visibleWindows)) : null;
  const evolution = ledger && typeof ledger.evolution === 'function' ? new Map([...ledger.evolution()].filter(([w]) => (w + 1) * W <= visibleWindows)) : null;
  const gapFill = ledger && typeof ledger.gapFillState === 'function' ? ledger.gapFillState({visibleWindows}) : null;
  const uncoveredTurns = ledger ? ledger.uncoveredTurns().filter(n => last !== null && n <= last) : [];
  const history = [];
  if (typeof read?.evidence === 'function' && last) for (let n = 1; n <= last; n++) history.push([n, read.evidence(n).map(r => `${r?.sourceId}@${r?.sourceVersion}`)]);
  const {selfNames, ...settings} = ledger?.opts ?? {};
  // Same visible projection => same export revision, whether current or replayed.
  const ledgerRevision=ledger?sha256(stableJson({schema:'visible-semantic-projection/v1',view:read.view,coverage:[...coverage],evolution:[...evolution],gapFill,uncoveredTurns})):null;
  const day = read?.view?.day ?? null;
  return {scopeId, visibleWindows, lastVisibleTurn: last, coverage, evolution, gapFill, uncoveredTurns,
    visibleHistoryDigest: typeof read?.evidence === 'function' ? sha256(JSON.stringify(history)) : null, formationConfigDigest: ledger ? sha256(stableJson(settings)) : null,
    featureDigest, ledgerRevision, indexRevision: ledgerRevision ? sha256(`${ledgerRevision}|${visibleWindows}|${day}`) : null, generatedAt};
}
/** Remove a directory after the export is in place; busy/locked directories are reported, not thrown. */
async function removeLater(dir, warnings, rm) {
  try { await rm(dir, {recursive: true, force: true}); return true; }
  catch (error) { if (['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code)) { warnings.push(`${path.basename(dir)}: ${error.code}`); return false; } throw error; }
}
export async function writeVault(root, name, files, {prune = true, rm = fs.rm} = {}) {
  if (!EXPORT_NAME.test(name)) throw new Error('invalid export name');
  await fs.mkdir(root, {recursive: true});
  const warnings = [], cleaned = [];
  for (const d of await fs.readdir(root)) if (/^\.(?:tmp|old)-/u.test(d) && await removeLater(path.join(root, d), warnings, rm)) cleaned.push(d);
  const tmp = path.join(root, `.tmp-${randomUUID()}`), final = path.join(root, name);
  let old = null;
  try {
    for (const [rel, text] of files) {
      const parts = String(rel).split('/');
      if (path.isAbsolute(rel) || parts.some(p => !p || p === '.' || p === '..' || /[\\:]/u.test(p))) throw new Error(`unsafe export path ${rel}`);
      await writeSynced(path.join(tmp, ...parts), Buffer.from(text, 'utf8'));
    }
    await syncDirectory(tmp);
    if (await exists(final)) { old = path.join(root, `.old-${randomUUID()}`); await renameAtomic(final, old); }
    await renameAtomic(tmp, final);
    await syncDirectory(root);
  } catch (error) {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
    if (old && !(await exists(final))) await renameAtomic(old, final).catch(() => {});
    throw error;
  }
  if (old) await removeLater(old, warnings, rm);
  const removed = [], current = seqOf(name), mode = modeOf(name);
  if (prune) for (const d of (await fs.readdir(root)).sort()) if (EXPORT_NAME.test(d) && modeOf(d) === mode && seqOf(d) < current && await removeLater(path.join(root, d), warnings, rm)) removed.push(d);
  return {path: final, files: files.size, removed, ...(cleaned.length ? {cleaned} : {}), ...(warnings.length ? {warnings} : {})};
}
