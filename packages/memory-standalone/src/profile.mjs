// [V6 ARCH-NOTE] 配置与技术授权入口。loadProfile/defaultProfile/authorityFor 负责配置解析、路径和可信执行上下文；不承担语义判断。
// 正式入口默认值必须与 feature-registry 及 CLI 对照；新建 SDK 与 CLI Profile 默认 V6；显式 null 仅供历史研究夹具。
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { validInstanceId } from '../../memory-filestore/src/storage/coordination.mjs';
import { renameAtomic, syncDirectory } from '../../memory-filestore/src/storage/fsio.mjs';
import { createMemoryTrust } from '../../memory-filestore/src/trust.mjs';

/**
 * Local owner profile = the ONLY authority source of the standalone CLI (A7 / T01-T02).
 * Business JSON (--input) can never grant itself scopes, admin or purposes: the VerifiedOperationContext
 * is issued here from the protected profile through the WeakMap trust issuer.
 * Protection (POSIX): the profile must be owned by the invoking user and not readable/writable by
 * group/others (mode & 0o077 === 0). On Windows ACLs are not checked (documented NOT RUN).
 */
export const PROFILE_SCHEMA = 'che.memory.standalone-profile/v1';

export class ProfileError extends Error {
  constructor(code, message) { super(message); this.code = code; this.phase = 'profile'; this.name = 'ProfileError'; }
}

export async function writeProfile(file, profile) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(profile, null, 2) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  await renameAtomic(temp,file);
  await syncDirectory(path.dirname(file));
}

export function defaultProfile({ instanceId = 'memory', subjectId = 'self', scopeId = 'main', principalId = 'local-owner', admin = true, preset = 'V6' } = {}) {
  return {
    schema: PROFILE_SCHEMA, ...(preset===null?{}:{features:{preset}}), instanceId, dataRoot: './data', anchorPath: './policy-anchor/fence.json',
    principal: { id: principalId, admin, promote: admin, readOnly: !admin }, subjectId, defaultScopeId: scopeId, grantRef: `local:${principalId}`,
    grants: [{ scopeId, purposes: ['read'] }], computeDestinations: [], publishAudiences: [],
    source: { sourceSystem: 'local-cli', sourceNamespaceId: `ns-${randomUUID()}`, sourcePartitionId: 'default' },
    sourceProviders: [{ sourceSystem: 'local-files', type: 'directory', root: './sources' }],
    processors: [], index: { auto: true }, summaryCache: 'lazy', strictPredicates: false, lockWaitMs: 5000, createdAt: new Date().toISOString(),
  };
}

export async function loadProfile(file) {
  const resolved = path.resolve(file);
  let stat;
  try { stat = await fs.stat(resolved); } catch (e) { throw new ProfileError('PROFILE_NOT_FOUND', `profile ${resolved}: ${e.code}`); }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      throw new ProfileError('PROFILE_UNPROTECTED', `profile ${resolved} is owned by uid ${stat.uid}, not the invoking user`);
    if (stat.mode & 0o077) throw new ProfileError('PROFILE_UNPROTECTED', `profile ${resolved} mode ${(stat.mode & 0o777).toString(8)} is accessible by group/others; chmod 600`);
  }
  let profile;
  try { profile = JSON.parse(await fs.readFile(resolved, 'utf8')); } catch (e) { throw new ProfileError('PROFILE_INVALID', `profile ${resolved}: ${e.message}`); }
  if (profile.schema !== PROFILE_SCHEMA || !profile.subjectId || !validInstanceId(profile.instanceId) || !Array.isArray(profile.grants) || !profile.grantRef || !profile.principal?.id || typeof profile.dataRoot !== 'string' || typeof profile.anchorPath !== 'string')
    throw new ProfileError('PROFILE_INVALID', `profile ${resolved} is not a ${PROFILE_SCHEMA} document`);
  const base = path.dirname(resolved);
  const abs = p => (path.isAbsolute(p) ? p : path.join(base, p));
  return { ...profile, file: resolved, base, dataRootAbs: abs(profile.dataRoot), anchorPathAbs: abs(profile.anchorPath), abs };
}

/** One authorization identity across raw ports, tools and provider routes. */
export const authorityIdentity=p=>JSON.stringify([p.subjectId,p.instanceId,p.dataRootAbs,p.anchorPathAbs,p.grantRef,p.principal,p.grants,p.computeDestinations??[],p.publishAudiences??[],p.source,p.sourceProviders??[]]);
/** Authority issuer bound to one loaded profile. */
export function authorityFor(profile, trust = createMemoryTrust()) {
  const scopes = profile.grants.map(g => g.scopeId);
  const scopeObject = (store, scopeId) => {
    const p = store?.policyFor(profile.subjectId, scopeId);
    return { subjectId: profile.subjectId, readGrantIds: [profile.grantRef], computeDestinations: profile.computeDestinations ?? [],
      publishAudiences: profile.publishAudiences ?? [], policyVersion: p?.policyVersion ?? 1, memoryScopeId: scopeId };
  };
  const context = (store, { scopeId = profile.defaultScopeId, ingress, purpose, admin = true } = {}) => {
    if (!scopes.includes(scopeId)) throw Object.assign(new Error(`scope ${scopeId} is not granted by profile ${profile.file}`), { code: 'SCOPE_MISMATCH', phase: 'profile.scope' });
    const purposes = profile.grants.find(grant => grant.scopeId === scopeId)?.purposes ?? [];
    const operationScopes = purpose && purpose.kind !== 'read' ? [scopeId] : scopes;
    return trust.issue({ caller: { instanceId: profile.principal.id, portId: 'cli' }, invocationId: randomUUID(), correlationId: randomUUID(),
      subjectId: profile.subjectId, authorizedScope: scopeObject(store, scopeId), grantRef: profile.grantRef,
      deliveryPurpose: purpose ?? { kind: 'read', destinationId: profile.principal.id }, ...(ingress ? { ingress } : {}) },
    { scopes: operationScopes, admin: admin && profile.principal.admin === true, purposes, promote: profile.principal.promote === true, readOnly: profile.principal.readOnly === true });
  };
  return { trust, context, scopeObject, scopes };
}

export const hostName = () => os.hostname();
