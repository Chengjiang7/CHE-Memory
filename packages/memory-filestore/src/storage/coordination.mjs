import path from 'node:path';
import { safeName } from './fsio.mjs';

export const validInstanceId = id => typeof id === 'string' &&
  /^[a-zA-Z0-9_.-]+$/.test(id) && !id.endsWith('.') &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id);

/** Stable per-instance metadata, deliberately outside memory/<instanceId> and its backup/swap domain. */
export function coordinationDir(dataRoot, instanceId) {
  return path.join(path.resolve(dataRoot), '.memory-control', safeName(instanceId));
}
export const ownerFenceFile = (dataRoot, instanceId) => path.join(coordinationDir(dataRoot, instanceId), 'owner-fence.json');
export const restoreJournalFile = (dataRoot, instanceId) => path.join(coordinationDir(dataRoot, instanceId), 'restore.json');
