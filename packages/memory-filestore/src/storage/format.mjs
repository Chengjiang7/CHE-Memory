import path from 'node:path';
import { json, readJSONIfExists, writeAtomic, writeSynced, syncDirectory, storageError } from './fsio.mjs';
import { FORMAT_ID } from './ledger.mjs';

/**
 * FORMAT.json versions:
 *  v1 (P2/P3): ledger/commits with v1 commits only.
 *  v2 (R3.1 standalone): adds v2 commits, ledger generations (CURRENT.json), policy-fence v2.
 * Upgrade v1 -> v2 rewrites ONLY FORMAT.json (atomic temp+rename); commit bytes stay untouched.
 */
export const CURRENT_FORMAT_VERSION = 2;

export async function ensureFormat(root, instanceId, { allowUpgrade = true } = {}) {
  const file = path.join(root, 'FORMAT.json');
  const f = await readJSONIfExists(file);
  if (!f) {
    await writeSynced(file, json({ formatId: FORMAT_ID, formatVersion: CURRENT_FORMAT_VERSION, instanceId,
      ledgerGeneration: 1, ownerEpoch: 1, createdAt: new Date().toISOString() }));
    await syncDirectory(root);
    return { created: true, upgraded: false, format: await readJSONIfExists(file) };
  }
  if (f.formatId !== FORMAT_ID || f.instanceId !== instanceId || ![1, CURRENT_FORMAT_VERSION].includes(f.formatVersion))
    throw storageError('FORMAT_INCOMPATIBLE', 'format.open', JSON.stringify(f));
  if (f.formatVersion === CURRENT_FORMAT_VERSION) return { created: false, upgraded: false, format: f };
  if (!allowUpgrade) throw storageError('FORMAT_UPGRADE_REQUIRED', 'format.open', `formatVersion=${f.formatVersion} requires upgrade to ${CURRENT_FORMAT_VERSION}`);
  const next = { ...f, formatVersion: CURRENT_FORMAT_VERSION,
    upgradeHistory: [...(f.upgradeHistory ?? []), { from: f.formatVersion, to: CURRENT_FORMAT_VERSION, at: new Date().toISOString(), commitsRewritten: false }] };
  await writeAtomic(file, json(next));
  return { created: false, upgraded: true, from: f.formatVersion, format: next };
}

export async function updateFormat(root, patch) {
  const file = path.join(root, 'FORMAT.json');
  const f = await readJSONIfExists(file);
  await writeAtomic(file, json({ ...f, ...patch }));
}
