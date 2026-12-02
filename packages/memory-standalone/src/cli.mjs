// [V6 ARCH-NOTE] 命令行适配层：构造/加载 Profile，经 openSession 调用业务接口并输出结果。
// V6 的 CLI init/reset 默认与 SDK defaultProfile 目前不完全相同。CLI 不应维护第二套知识状态或任务进度。
import {formatQueueProgress} from './runtime/queue.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { canonicalSourceId } from '../../memory-filestore/src/trust.mjs';
import { importOwnerFiles, writeTakeoverReceipt } from '../../memory-filestore/src/storage/owner.mjs';
import { acquireWriterLock } from '../../memory-filestore/src/storage/lock.mjs';
import { restoreSnapshot, verifySnapshot } from '../../memory-filestore/src/storage/backup.mjs';
import { BUILTIN_VIEWS } from '../../memory-filestore/src/domain/definitions.mjs';
import { defaultProfile, writeProfile, loadProfile, authorityFor } from './profile.mjs';
import { openSession } from './session.mjs';
import { endpointFor } from './model.mjs';
import { nativeTieredOptions, nativeSemanticOptions } from './cognition/tiered-ledger.mjs';
import { explainFeatures, describeFeatures, parseOverrides } from './runtime/feature-registry.mjs';
import { resolveRanking } from './runtime/config-r4.mjs';
import { readExportDir, verifyExport, diffExports } from './cognition/export-verify.mjs';

/**
 * che-memory — standalone CHE-Memory R3.1 CLI (A7). One process = one command = one Writer session.
 * stdout: exactly one JSON envelope. Exit codes: 0 ok · 2 domain rejection (6 frozen codes) ·
 * 3 usage/input error · 4 runtime/storage error (ledger integrity, lock, fence, I/O).
 */
const require = createRequire(import.meta.url);
export const { version: VERSION } = require('../../../package.json');
const DOMAIN = new Set(['VERSION_CONFLICT', 'DANGLING_RELATION', 'WORLD_PROMOTION_DENIED', 'AUTHORITY_REJECTED', 'SCOPE_MISMATCH', 'ADMISSION_REJECTED']);
const sha = text => createHash('sha256').update(text).digest('hex');
class UsageError extends Error { constructor(message) { super(message); this.code = 'USAGE'; this.phase = 'cli.args'; } }

export function parseArgs(argv) {
  const positional = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (inline !== undefined) flags[k] = inline;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}
const parseRef = text => {
  const m = String(text ?? '').match(/^(.+)@(\d+)$/);
  if (!m) throw new UsageError(`expected <id>@<version>, got ${text}`);
  return { id: m[1], version: Number(m[2]) };
};
async function readInput(flags) {
  if (flags.data) { try { return JSON.parse(flags.data); } catch (e) { throw new UsageError(`--data is not JSON: ${e.message}`); } }
  if (!flags.input) return undefined;
  const text = flags.input === '-' ? await new Promise((resolve, reject) => { let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => (b += c)); process.stdin.on('end', () => resolve(b)); process.stdin.on('error', reject); })
    : await fs.readFile(path.resolve(flags.input), 'utf8');
  try { return JSON.parse(text); } catch (e) { throw new UsageError(`--input is not JSON: ${e.message}`); }
}
const profilePath = flags => flags.profile ?? process.env.CHE_MEMORY_PROFILE ?? path.join(process.cwd(), 'che-memory-home', 'profile.json');

/** CLI template defaults: fill ONLY absent fields of a ChangeDraft from the profile (documented in docs/CLI.md). */
function fillDraft(draft, auth, store, profile, scopeId) {
  const scope = auth.scopeObject(store, scopeId);
  const scopeFor = s => (s && typeof s === 'object' ? s : auth.scopeObject(store, typeof s === 'string' ? s : scopeId));
  return { draftId: draft.draftId ?? `draft-${randomUUID()}`, actorId: draft.actorId ?? profile.subjectId, authorityRef: draft.authorityRef ?? '',
    expectedVersions: draft.expectedVersions ?? [], sourceEvidence: draft.sourceEvidence ?? [], purpose: draft.purpose ?? 'create',
    recordChanges: (draft.recordChanges ?? []).map(r => ({ subjectId: profile.subjectId, world: 'reported', sourceRefs: [], valid: {}, commitSequence: 0, ...r, scope: scopeFor(r.scope) })),
    relationChanges: (draft.relationChanges ?? []).map(r => ({ evidenceRefs: [], valid: {}, status: 'active', ...r, scope: scopeFor(r.scope) })),
    ...Object.fromEntries(Object.entries(draft).filter(([k]) => !['draftId', 'actorId', 'authorityRef', 'expectedVersions', 'sourceEvidence', 'purpose', 'recordChanges', 'relationChanges'].includes(k))),
    _scope: scope };
}

function enabledFlag(flags) {
  if (Boolean(flags.enable) === Boolean(flags.disable)) throw new UsageError('choose --enable or --disable');
  return Boolean(flags.enable);
}

async function editProfile(profile, edit) {
  const lock = await acquireWriterLock(path.join(profile.base, '.profile-control'), { recoverStale: true, waitMs: 5000 });
  try {
    const current = await loadProfile(profile.file);
    if (current.principal.admin !== true) throw new UsageError('profile administration requires a local owner');
    const { file, base, dataRootAbs, anchorPathAbs, abs, ...stored } = current;
    const result = edit(stored);
    await writeProfile(profile.file, stored);
    return result;
  } finally { await lock.release(); }
}

async function updateModelConfig(flags, profile, key) {
  const enabled = enabledFlag(flags);
  const isEmbed = key === 'embeddings';
  const previous = profile[key] ?? {};
  const endpoint = flags.endpoint ?? previous.endpoint;
  const model = flags.model ?? previous.model;
  const apiKeyEnv = flags['api-key-env'] ?? previous.apiKeyEnv;
  const timeoutMs = Number(flags['timeout-ms'] ?? previous.timeoutMs ?? (isEmbed ? 2000 : 20000));
  if (enabled) {
    if (typeof endpoint !== 'string' || typeof model !== 'string' || !model.trim())
      throw new UsageError('use --endpoint and --model to enable the provider');
    endpointFor(endpoint, isEmbed ? 'embeddings' : 'chat/completions');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000)
      throw new UsageError('--timeout-ms must be from 100 to 120000');
    if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new UsageError('--api-key-env expects an environment variable name');
  }
  return editProfile(profile, stored => {
    const deepRounds=flags['deep-rounds']===undefined?previous.deepRounds:Number(flags['deep-rounds']);
    if(deepRounds!==undefined&&(!Number.isSafeInteger(deepRounds)||deepRounds<1||deepRounds>6))throw new UsageError('--deep-rounds 1..6');
    const models={...previous.models,...(flags['fast-model']?{fast:flags['fast-model']}:{}),...(flags['reasoning-model']?{reasoning:flags['reasoning-model']}:{}),...(flags['audit-model']?{audit:flags['audit-model']}:{})};
    stored[key] = { ...previous,enabled, endpoint, model, ...(apiKeyEnv ? { apiKeyEnv } : {}), timeoutMs,...(Object.keys(models).length?{models}:{}),...(['memoryAgent','dreamingModel'].includes(key)&&(flags.audit||flags['no-audit'])?{audit:!!flags.audit}:{}),...(key==='dreamingModel'&&deepRounds!==undefined?{deepRounds}:{}) };
    return stored[key];
  });
}

async function updateModelScope(flags, profile, key) {
  const enabled = enabledFlag(flags);
  if (typeof flags.scope !== 'string') throw new UsageError('set an explicit --scope');
  return editProfile(profile, stored => {
    const grant = stored.grants.find(item => item.scopeId === flags.scope);
    if (!grant) throw new UsageError(`unknown scope ${flags.scope}`);
    grant[key] = enabled;
    return { scopeId: grant.scopeId, [key]: enabled };
  });
}

const commands = {
  async init(flags) {
    const home = path.resolve(flags.home ?? path.dirname(profilePath(flags)));
    const file = path.join(home, 'profile.json');
    try { await fs.access(file); if (!flags.force) throw new UsageError(`profile already exists: ${file}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const profile = defaultProfile({ instanceId: flags.instance ?? 'memory', subjectId: flags.subject ?? 'self', scopeId: flags.scope ?? 'main',
      principalId: flags.principal ?? 'local-owner', admin: flags['read-only'] ? false : true });
    if(flags.preset===true)throw new UsageError('--preset needs a value');
    profile.features={preset:String(flags.preset??'V6')};
    try{explainFeatures({profile});nativeSemanticOptions(profile);resolveRanking(profile);}catch(error){throw new UsageError(error.message);}
    if (flags['data-root']) profile.dataRoot = path.resolve(flags['data-root']);
    if (flags['anchor-path']) profile.anchorPath = path.resolve(flags['anchor-path']);
    if (flags['no-auto-index']) profile.index.auto = false;
    if (flags.processor) profile.processors.push({ id: undefined, module: path.resolve(flags.processor) });
    await writeProfile(file, profile);
    await fs.mkdir(path.join(home, 'sources'), { recursive: true });
    const loaded = await loadProfile(file);
    if (flags['import-only']) return { profile: file, home, initialized: false, note: 'profile created for an owner import; no ledger written' };
    const initializing = flags['read-only']
      ? { ...loaded, principal: { ...loaded.principal, admin: true, readOnly: false } }
      : loaded;
    const { store, auth } = await openSession(initializing);
    try {
      const ctx = auth.context(store);
      const scope = await store.admin.openScope({ scopeId: loaded.defaultScopeId }, ctx);
      const builtins = await store.admin.installBuiltins(auth.context(store));
      return { profile: file, home, instanceId: loaded.instanceId, dataRoot: loaded.dataRootAbs, anchorPath: loaded.anchorPathAbs,
        subjectId: loaded.subjectId, scope: scope.policy, builtins, status: store.admin.status() };
    } finally { await store.close(); }
  },
  async status(flags, env) { return env.store.admin.status(); },
  async verify(flags, env) { return env.store.admin.verify(); },
  async ingest(flags, env) {
    const { store, auth, profile, session } = env;
    const scopeId = flags.scope ?? profile.defaultScopeId;
    let input = await readInput(flags);
    let ingress;
    if (!input) {
      if (flags.text === undefined && !flags.file) throw new UsageError('ingest needs --input <IngestRequest.json> or --text/--file with --key');
      const text = flags.file ? await fs.readFile(path.resolve(flags.file), 'utf8') : String(flags.text);
      const key = flags.key ?? (flags.file ? path.basename(flags.file) : `msg-${sha(text).slice(0, 12)}`);
      const sourceSystem = flags['source-system'] ?? profile.source.sourceSystem;
      ingress = { sourceSystem, sourceNamespaceId: flags.namespace ?? profile.source.sourceNamespaceId, sourcePartitionId: flags.partition ?? profile.source.sourcePartitionId,
        sourceKey: key, sourceVersion: flags.version ?? 'v1', subjectId: profile.subjectId, conversationRef: flags.conversation ?? 'cli',
        conversationKind: 'private', participation: 'participating', verificationRef: `local-profile:${profile.principal.id}` };
      const mode = flags.mode ?? 'inline_text';
      const contentHash = sha(text);
      const source = { sourceId: canonicalSourceId(ingress), sourceVersion: ingress.sourceVersion, contentHash, mediaType: flags['media-type'] ?? 'text/markdown' };
      const capture = mode === 'inline_text' ? { mode, text, contentHash }
        : { mode: 'source_reference_only', availability: { sourceSystem, sourceNamespaceId: ingress.sourceNamespaceId, sourcePartitionId: ingress.sourcePartitionId,
          retention: { mode: 'provider_managed' }, supportsHistoricalVersions: false, supportsClosedEnumeration: false, availability: 'online',
          assessedAt: new Date().toISOString(), proofRef: `cli:${key}` } };
      input = { capture, source, subjectId: profile.subjectId, scope: auth.scopeObject(store, scopeId), sourceSystem, sourceKey: key };
    } else {
      input = { ...input, scope: input.scope ?? auth.scopeObject(store, scopeId), subjectId: input.subjectId ?? profile.subjectId };
      if (flags.namespace || flags.partition || flags['source-system']) ingress = { sourceSystem: input.sourceSystem, sourceNamespaceId: flags.namespace,
        sourcePartitionId: flags.partition, sourceKey: input.sourceKey, sourceVersion: input.source.sourceVersion, subjectId: profile.subjectId,
        conversationRef: 'cli', conversationKind: 'private', participation: 'participating', verificationRef: `local-profile:${profile.principal.id}` };
    }
    if (ingress) Object.assign(ingress, flags['occurred-at'] ? { occurredAt: flags['occurred-at'] } : {}, flags['time-zone'] ? { sourceTimeZone: flags['time-zone'] } : {},
      (flags.speaker || flags.text !== undefined) ? { speakerId: flags.speaker ?? profile.subjectId } : {}, flags['event-anchor'] ? { sourceEventAnchor: flags['event-anchor'] } : {});
    return session.ingest(input, { scopeId, ingress, defer: flags['sync-processing'] ? false : true });
  },
  async 'ingest-batch'(flags, env) {
    if (!flags.input) throw new UsageError('ingest-batch needs --input <history.ndjson|->');
    const input = flags.input === '-' ? process.stdin : createReadStream(path.resolve(flags.input), { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let lineNumber = 0;
    const scopes = new Set();
    const counts = {};
    try {
      for await (const line of lines) {
        lineNumber++;
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch (error) { throw new UsageError(`line ${lineNumber}: ${error.message}`); }
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new UsageError(`line ${lineNumber}: expected an event object`);
        const scopeId = event.scopeId ?? flags.scope ?? env.profile.defaultScopeId;
        const receipt = await env.session.capture({ ...event, scopeId }, { defer: true });
        counts[receipt.status] = (counts[receipt.status] ?? 0) + 1;
        scopes.add(scopeId);
      }
    } catch (error) {
      error.details = { ...error.details, line: lineNumber, counts };
      throw error;
    } finally { lines.close(); }
    const dreaming = [];
    if (!flags['defer-processing'])
      for (const scopeId of scopes) dreaming.push({ scopeId, result: await env.session.dreaming(scopeId) });
    return { lines: lineNumber, counts, dreaming };
  },
  async agent(flags, { positional, profile, session }) {
    const [action = 'status', candidateId] = positional;
    const scopeId = flags.scope ?? profile.defaultScopeId;
    if (action === 'status') return session.agentStatus(scopeId);
    if (action === 'run') return session.runAgent(scopeId, { limit: Number(flags.limit ?? 1), ...(flags.source ? { sourceRef: parseRef(flags.source) } : {}) });
    if (action === 'decide' && candidateId)
      return session.review(candidateId, { scopeId, action: flags.action, expected: flags.expected ? parseRef(flags.expected) : undefined });
    throw new UsageError('agent status|run [--limit N]|decide <candidateId> --action retain|replace|promote|dismiss');
  },
  async 'retrieval-config'(flags,env){return updateModelConfig(flags,env.profile,'retrievalModel');},
  async 'retrieval-scope'(flags,env){return updateModelScope(flags,env.profile,'retrievalModel');},
  async 'reconstruction-config'(flags,env){return updateModelConfig(flags,env.profile,'reconstructionModel');},
  async 'reconstruction-scope'(flags,env){return updateModelScope(flags,env.profile,'reconstructionModel');},
  async 'tiered-config'(flags,env){
    const settings=await readInput(flags)??{};
    if(!settings||typeof settings!=='object'||Array.isArray(settings))throw new UsageError('tiered settings must be an object');
    const enabled=enabledFlag(flags);
    return editProfile(env.profile,stored=>{const next={...stored.tieredDream,...settings,enabled};try{nativeTieredOptions({...stored,tieredDream:next});}catch(error){throw new UsageError(error.message);}stored.tieredDream=next;return next;});
  },
  // Semantic Ledger engine settings (keys of SEMANTIC_DEFAULTS); mutually exclusive with an enabled tieredDream.
  async 'semantic-config'(flags,env){
    const settings=await readInput(flags)??{};
    if(!settings||typeof settings!=='object'||Array.isArray(settings))throw new UsageError('semantic settings must be an object');
    const enabled=enabledFlag(flags);
    return editProfile(env.profile,stored=>{const next={...stored.semanticLedger,...settings,enabled};try{nativeSemanticOptions({...stored,semanticLedger:next});}catch(error){throw new UsageError(error.message);}stored.semanticLedger=next;return next;});
  },
  // F1-B3 unified feature registry: the resolved switch table of this profile (value, source, rules) plus its digest.
  async features(flags,env){
    let e;try{e=explainFeatures({profile:env.profile});}catch(error){throw new UsageError(error.message);}
    return {optedIn:env.profile.features!==undefined,preset:e.preset,digest:e.digest,features:e.features,
      table:describeFeatures().map(r=>({key:r.key,layer:r.layer,value:e.features[r.key],source:e.sources[r.key],type:r.type,...(r.values?{values:r.values}:{}),...(r.min!==undefined?{min:r.min,max:r.max}:{}),default:r.default,presets:r.presets,requires:r.requires,description:r.description}))};
  },
  // features-config [--preset A|B|C|D] [--set k=v,k=v] [--unset k,k] [--reset]: writes profile.features
  // ({preset, overrides}). The registry becomes authoritative: an existing semanticLedger.enabled is synced to the
  // resolved knowledge.formation so the legacy flag can never contradict it.
  async 'features-config'(flags,env){
    for(const k of ['preset','set','unset'])if(flags[k]===true)throw new UsageError(`--${k} needs a value`);
    return editProfile(env.profile,stored=>{
      // Reset restores the current development baseline, not an implicit legacy engine.
      const prev=flags.reset?{preset:'V6'}:(stored.features??{preset:'V6'});
      const next={...(prev.preset!==undefined?{preset:prev.preset}:{}),overrides:{...(prev.overrides??{})}};
      if(flags.preset!==undefined)next.preset=String(flags.preset);
      for(const k of String(flags.unset??'').split(',').map(x=>x.trim()).filter(Boolean))delete next.overrides[k];
      let resolved;
      try{
        Object.assign(next.overrides,parseOverrides(flags.set===undefined?undefined:String(flags.set)));
        resolved=explainFeatures({profile:{features:next}});
      }catch(error){throw new UsageError(error.message);}
      for(const k of Object.keys(next.overrides))next.overrides[k]=resolved.features[k]; // store typed values
      if(!Object.keys(next.overrides).length)delete next.overrides;
      const candidate={...stored,features:next,...(stored.semanticLedger?{semanticLedger:{...stored.semanticLedger,enabled:resolved.features['knowledge.formation']}}:{})};
      try{explainFeatures({profile:candidate});nativeSemanticOptions(candidate);resolveRanking(candidate);}catch(error){throw new UsageError(error.message);}
      stored.features=next;if(candidate.semanticLedger)stored.semanticLedger=candidate.semanticLedger;
      return {features:next,preset:resolved.preset,digest:explainFeatures({profile:candidate}).digest};
    });
  },
  // Obsidian export of the committed Semantic Ledger snapshot (export only; never read back).
  async 'export-encyclopedia'(flags,{profile,session}){
    const through=flags.through===undefined?undefined:Number(flags.through);
    if(through!==undefined&&!Number.isSafeInteger(through))throw new UsageError('--through must be a Ledger sequence');
    const mode=flags.mode===undefined?'current':String(flags.mode);
    if(!['current','evolution','diagnostic'].includes(mode))throw new UsageError('--mode must be current, evolution or diagnostic');
    return session.exportEncyclopedia({scopeId:flags.scope??profile.defaultScopeId,mode,...(through!==undefined?{throughSequence:through}:{}),...(flags.now?{now:String(flags.now)}:{})});
  },
  // F4-B3/B4 (D06): pure checks over an export directory (no profile, no store, no model). export-verify exits non-zero
  // with the JSON report when any check fails; export-diff compares two exports (older first).
  async 'export-verify'(flags,{positional}){
    if(positional.length!==1)throw new UsageError('export-verify <dir>');
    const report=verifyExport(await readExportDir(path.resolve(positional[0])));
    if(!report.ok){const error=new Error(`export verification failed: ${report.failed.join(', ')}`);error.code='EXPORT_VERIFY_FAILED';error.details=report;throw error;}
    return report;
  },
  async 'export-diff'(flags,{positional}){
    if(positional.length!==2)throw new UsageError('export-diff <dirA> <dirB>');
    try{return diffExports(await readExportDir(path.resolve(positional[0])),await readExportDir(path.resolve(positional[1])));}
    catch(error){if(error.code==='ENOENT'||/manifest/u.test(error.message))throw new UsageError(error.message);throw error;}
  },
  // F1-A3: semantic-reform [--scope]: discard the derived semantic state of a scope (soft delete, new epoch); the next
  // formation pass re-forms it from the raw history. F1-A1: semantic-retry [--scope]: retry failed/abandoned windows now.
  async 'semantic-reform'(flags,{profile,session}){return session.semanticReform({scopeId:flags.scope??profile.defaultScopeId});},
  async 'semantic-retry'(flags,{profile,session}){return session.semanticRetry({scopeId:flags.scope??profile.defaultScopeId,...(flags.now?{now:String(flags.now)}:{})});},
  async 'dreaming-config'(flags,env){return updateModelConfig(flags,env.profile,'dreamingModel');},
  async 'dreaming-scope'(flags,env){return updateModelScope(flags,env.profile,'dreamingModel');},
  async 'agent-config'(flags, env) {
    return updateModelConfig(flags, env.profile, 'memoryAgent');
  },
  async 'embedding-config'(flags, env) {
    return updateModelConfig(flags, env.profile, 'embeddings');
  },
  async 'agent-scope'(flags, env) {
    return updateModelScope(flags, env.profile, 'memoryAgent');
  },
  async 'embedding-scope'(flags, env) {
    return updateModelScope(flags, env.profile, 'embeddings');
  },
  async apply(flags, env) {
    const { store, auth, profile } = env;
    const raw = await readInput(flags);
    if (!raw) throw new UsageError('apply needs --input <ChangeDraft.json>');
    const scopeId = flags.scope ?? profile.defaultScopeId;
    const { _scope, ...draft } = flags['no-template'] ? raw : fillDraft(raw, auth, store, profile, scopeId);
    return env.session.apply(draft, { scopeId });
  },
  async recall(flags, env) {
    const { store, auth, profile } = env;
    const scopeId = flags.scope ?? profile.defaultScopeId;
    let need = await readInput(flags);
    if (!need) {
      if (flags.question === undefined && !flags.hard) throw new UsageError('recall needs --input <RecallNeed.json> or --question');
      need = { rawQuestion: String(flags.question ?? ''), answerSlots: flags.slots ? String(flags.slots).split(',') : [],
        hardConstraints: flags.hard ? String(flags.hard).split(';') : [], softClues: flags.clues ? String(flags.clues).split(',') : [],
        claimedPremises: flags.premise ? [JSON.parse(flags.premise)] : [], intent: flags.exact ? 'exact' : (flags.intent ?? 'mixed'),
        budget: { maxTokens: Number(flags['max-tokens'] ?? 4000), maxCandidates: Number(flags.max ?? 8), graphVisits: Number(flags['graph-visits'] ?? 16), deadlineMs: Number(flags['deadline-ms'] ?? 5000) },
        completeness: flags.exhaustive ? 'exhaustive_if_possible' : 'best_effort',
        ...(flags['valid-at'] ? { validAt: flags['valid-at'] } : {}), ...(flags['as-known-at'] ? { asKnownAt: flags['as-known-at'] } : {}),
        ...(flags.scopes ? { additionalScopeIds: String(flags.scopes).split(',') } : {}) };
    }
    need = { ...need, scope: need.scope ?? auth.scopeObject(store, scopeId) };
    const view = await store.port.recall(need, auth.context(store, { scopeId }));
    const last = store.lastRecall;
    await store.preparedWrite;
    return { view, diagnostics: { preparationId: last?.readBasis.preparationId, coverageFive: last?.coverageFive,
      evidence: last?.evidence?.map(e => ({ key: e.key, state: e.state, independentRootCount: e.independentRootCount, branches: e.branches.map(b => ({ branchId: b.branchId, satisfied: b.satisfied, missing: b.missing.map(m => m.reason), roots: b.rootSources.length })) })) } };
  },
  async deliver(flags, env) {
    if (!flags.preparation) throw new UsageError('deliver needs --preparation <prep-id>');
    return env.store.admin.deliverPrepared(String(flags.preparation), env.auth.context(env.store, { scopeId: flags.scope ?? env.profile.defaultScopeId }));
  },
  async open(flags, env) {
    const { store, auth, profile } = env;
    const scopeId = flags.scope ?? profile.defaultScopeId;
    let request = await readInput(flags);
    if (!request) {
      if (flags.ref) request = { requestId: `open-${randomUUID()}`, memory: parseRef(flags.ref), purpose: { kind: 'read', destinationId: profile.principal.id }, maxTokens: Number(flags['max-tokens'] ?? 100000) };
      else if (flags['source-id']) request = { requestId: `open-${randomUUID()}`, operation: flags.operation ?? 'source.read',
        source: { sourceId: String(flags['source-id']), sourceVersion: String(flags['source-version'] ?? 'v1'), mediaType: flags['media-type'] ?? 'text/markdown',
          ...(flags['content-hash'] ? { contentHash: flags['content-hash'] } : {}), ...(flags.selector ? { selector: JSON.parse(flags.selector) } : {}) } };
      else throw new UsageError('open needs --ref <id@v> | --source-id <id> | --input');
    }
    request = { ...request, scope: request.scope ?? auth.scopeObject(store, scopeId) };
    return store.port.open(request, auth.context(store, { scopeId }));
  },
  async maintain(flags, env) {
    const { store, auth, profile } = env;
    const ctx = auth.context(store, { scopeId: flags.scope ?? profile.defaultScopeId });
    if (flags.deep) return env.session.dreaming(ctx.authorizedScope.memoryScopeId,{mode:'deep',maxBatches:1});
    if (flags.auto) return env.session.dreaming(ctx.authorizedScope.memoryScopeId);
    if (flags.list) return { work: await store.admin.listWork(), projections: store.admin.listProjections().map(({ projection, ...p }) => ({ ...p, scopeId: projection.scopeId, level: projection.level })) };
    if (flags.retention) return store.admin.applyRetention({ now: flags.now ? Date.parse(flags.now) : Date.now(), holds: flags.hold ? String(flags.hold).split(',') : [] }, ctx);
    if (flags['resume-purges']) return store.admin.resumePurges(ctx);
    if (flags.accept) return store.admin.acceptPrepared(String(flags.accept), ctx);
    const level = String(flags.level ?? 'L1');
    if (!['L1', 'L2'].includes(level)) throw new UsageError('--level must be L1 or L2');
    return store.admin.maintain({ level, scopeId: flags.scope ?? profile.defaultScopeId, processorId: flags.processor, prepareOnly: !!flags['prepare-only'],
      leaseMs: Number(flags['lease-ms'] ?? 30000), triggerReason: flags.trigger ?? 'explicit' }, ctx);
  },
  async projections(flags, env) {
    const list = env.store.admin.listProjections();
    return flags.id ? list.filter(p => p.projectionId === flags.id) : list;
  },
  async 'rebuild-index'(flags, env) { return env.store.admin.rebuildIndex(env.auth.context(env.store)); },
  async index(flags, env) {
    if (env.positional[0] === 'vectors') return env.session.refreshVectors(flags.scope ?? env.profile.defaultScopeId, Number(flags.limit ?? 128));
    if (env.positional[0] === 'catch-up') return env.store.admin.catchUpIndex(env.auth.context(env.store));
    return env.store.admin.indexStatus();
  },
  async 'clean-original'(flags, env) {
    const scopeId = flags.scope ?? env.profile.defaultScopeId;
    let target;
    if (flags.record) target = { kind: 'record', record: parseRef(flags.record) };
    else if (flags['source-id']) target = { kind: 'source', source: { sourceId: String(flags['source-id']),
      sourceVersion: String(flags['source-version'] ?? 'v1'), mediaType: 'text/plain' } };
    else throw new UsageError('clean-original needs --record <id@version> or --source-id <id>');
    return env.session.cleanupOriginal(target, { scopeId, requestId: flags['request-id'] ?? `cleanup-${randomUUID()}`,
      expectedVersions: target.kind === 'record' ? [target.record] : [] });
  },
  async backup(flags, env) {
    if (!flags.out) throw new UsageError('backup needs --out <dir>');
    return env.store.admin.backup({ outDir: path.resolve(flags.out), ...(flags.id ? { backupId: flags.id } : {}) }, env.auth.context(env.store));
  },
  async restore(flags, env) {
    if (!flags.from) throw new UsageError('restore needs --from <backupDir>');
    const r = await restoreSnapshot({ dir: path.resolve(flags.from), manifestName: 'BACKUP-MANIFEST.json', dataRoot: env.profile.dataRootAbs,
      instanceId: env.profile.instanceId, anchorPath: env.profile.anchorPathAbs, replace: !!flags.replace,
      lockWaitMs: flags['lock-wait-ms'] !== undefined ? Number(flags['lock-wait-ms']) : (env.profile.lockWaitMs ?? 5000), faultAt: env.faultAt });
    const { store } = await openSession(env.profile); // rebuild derived index from the restored ledger
    try { return { ...r, indexAfterRestore: store.admin.indexStatus(), status: store.admin.status() }; } finally { await store.close(); }
  },
  async 'verify-backup'(flags) { return verifySnapshot(path.resolve(flags.from), flags.export ? 'EXPORT-MANIFEST.json' : 'BACKUP-MANIFEST.json'); },
  async export(flags, env) {
    if (!flags.out) throw new UsageError('export needs --out <dir>');
    return env.store.admin.exportOwner({ outDir: path.resolve(flags.out), ...(flags['migration-id'] ? { migrationId: flags['migration-id'] } : {}) }, env.auth.context(env.store));
  },
  async import(flags, env) {
    if (!flags.from) throw new UsageError('import needs --from <exportDir>');
    const manifest = await verifySnapshot(path.resolve(flags.from), 'EXPORT-MANIFEST.json');
    const r = await importOwnerFiles({ exportDir: path.resolve(flags.from), dataRoot: env.profile.dataRootAbs, instanceId: env.profile.instanceId, anchorPath: env.profile.anchorPathAbs });
    if (env.faultAt) await env.faultAt('owner.import:before-activate');
    const { store, auth } = await openSession(env.profile);
    try {
      const owner = await store.admin.activateImportedOwner({ migrationId: manifest.migrationId, fromInstanceId: manifest.fromInstanceId, finalCommit: manifest.finalCommit,
        importedDigest: manifest.contentDigest }, auth.context(store));
      await writeTakeoverReceipt(path.resolve(flags.from), { migrationId: manifest.migrationId, newInstanceId: env.profile.instanceId,
        newOwnerEpoch: owner.ownerEpoch, activatedAtCommit: store.state.sequence });
      return { ...r, owner: { state: owner.state, ownerEpoch: owner.ownerEpoch, importedFrom: owner.importedFrom }, status: store.admin.status() };
    } finally { await store.close(); }
  },
  async owner(flags, env) {
    const action = env.positional[0];
    if (action === 'status') return env.store.admin.status().owner;
    const state = { finalize: 'finalized', thaw: 'active', freeze: 'frozen' }[action];
    if (!state) throw new UsageError('owner finalize|thaw [--abort-export <exportDir>]|freeze|status');
    return env.store.admin.setOwnerState({ state, migrationId: flags['migration-id'], ...(flags['abort-export'] ? { abortExportDir: path.resolve(flags['abort-export']) } : {}) }, env.auth.context(env.store));
  },
  async policy(flags, env) {
    const { store, auth, profile } = env;
    const action = env.positional[0]; const scopeId = String(flags.scope ?? profile.defaultScopeId);
    const p = store.policyFor(profile.subjectId, scopeId);
    if (!p) throw new UsageError(`unknown scope ${scopeId}`);
    if (action === 'revoke' || action === 'grant')
      return store.admin.updatePolicy({ scopeId, policyVersion: p.policyVersion + 1, deletionEpoch: p.deletionEpoch, revoked: action === 'revoke' }, auth.context(store, { scopeId }));
    if (action === 'show') return p;
    throw new UsageError('policy revoke|grant|show --scope <id>');
  },
  async scope(flags, env) {
    const { store, auth, profile } = env;
    if (env.positional[0] !== 'add' || !flags.scope) throw new UsageError('scope add --scope <id> [--purposes read,compute]');
    const scopeId = String(flags.scope);
    if (!profile.grants.some(g => g.scopeId === scopeId)) await editProfile(profile, stored => {
      if (!stored.grants.some(g => g.scopeId === scopeId))
        stored.grants.push({ scopeId, purposes: flags.purposes ? String(flags.purposes).split(',') : ['read'] });
    });
    const reloaded = await loadProfile(profile.file);
    const a2 = authorityFor(reloaded, auth.trust);
    const opened = await store.admin.openScope({ scopeId }, a2.context(store, { scopeId: reloaded.defaultScopeId }));
    await store.admin.installBuiltins(a2.context(store, { scopeId }));
    return { scopeId, ...opened, grants: reloaded.grants };
  },
  async definitions(flags, env) {
    const { store, auth } = env;
    const ctx = auth.context(store, { scopeId: flags.scope ?? env.profile.defaultScopeId });
    const action = env.positional[0];
    if (action === 'list') return [...store.state.definitions.values()].map(d => ({ ...d.ref, specKind: d.definition.specKind, description: d.definition.description,
      active: !!store.state.activations.get(JSON.stringify([env.profile.subjectId, ctx.authorizedScope.memoryScopeId, d.ref.id]))?.enabled }));
    if (action === 'register') { const spec = await readInput(flags); const ref = await store.admin.registerDefinition(spec, ctx);
      return flags.activate ? { ref, activation: await store.admin.activateDefinition({ subjectId: ctx.subjectId, scopeId: ctx.authorizedScope.memoryScopeId, definitionRef: ref, enabled: true }, ctx) } : { ref }; }
    if (action === 'strict') return store.admin.setStrictPredicates(env.positional[1] === 'on', ctx);
    if (action === 'install-builtins') return store.admin.installBuiltins(ctx);
    throw new UsageError('definitions list|register --input spec.json [--activate]|strict on|off|install-builtins');
  },
  async views(flags, env) {
    const { store, auth, profile } = env;
    const scopeId = flags.scope ?? profile.defaultScopeId;
    const ctx = auth.context(store, { scopeId });
    const action = env.positional[0];
    if (action === 'list') return BUILTIN_VIEWS.map(v => ({ id: v.id, description: v.description, layout: v.layout, editable: v.fields.filter(f => f.editable).map(f => f.name) }));
    if (action === 'query') return store.admin.queryView(String(flags.view), ctx, { scopeId });
    if (action === 'export') {
      const dir = path.join(store.root, 'views');
      await fs.mkdir(dir, { recursive: true });
      const out = [];
      for (const v of flags.view ? [{ id: String(flags.view) }] : BUILTIN_VIEWS) {
        const view = await store.admin.queryView(v.id, ctx, { scopeId });
        const md = [`<!-- DERIVED VIEW: editing this file does NOT change memory. Use edits/inbox + \`che-memory edits import\`. generatedAtCommit=${view.generatedAtCommit} -->`,
          `# ${view.description} (${view.viewId}@${view.version})`, '', ...view.rows.map(r => `- \`${r.ref.id}@${r.ref.version}\` ${JSON.stringify(r.fields)}`), ''].join('\n');
        await fs.writeFile(path.join(dir, `${v.id}.md`), md); await fs.writeFile(path.join(dir, `${v.id}.json`), JSON.stringify(view, null, 2));
        out.push({ viewId: v.id, rows: view.rows.length, file: path.join(dir, `${v.id}.md`) });
      }
      return { exported: out };
    }
    if (action === 'edit') {
      const value = flags.value === undefined ? undefined : (() => { try { return JSON.parse(flags.value); } catch { return flags.value; } })();
      return store.admin.editView({ viewId: String(flags.view), ref: parseRef(flags.ref), field: String(flags.field), value, purpose: flags.purpose, scopeId }, ctx);
    }
    throw new UsageError('views list|query --view <id>|export [--view <id>]|edit --view --ref id@v --field --value <json>');
  },
  async edits(flags, env) {
    if (env.positional[0] !== 'import' || !flags.file) throw new UsageError('edits import --file <edits/inbox/x.md|json>');
    const text = await fs.readFile(path.resolve(flags.file), 'utf8');
    const m = text.match(/```json\s*([\s\S]*?)```/) ?? [null, text];
    let edit; try { edit = JSON.parse(m[1]); } catch (e) { throw new UsageError(`edit file has no JSON edit block: ${e.message}`); }
    const scopeId = edit.scopeId ?? env.profile.defaultScopeId;
    return env.store.admin.editView({ ...edit, ref: typeof edit.ref === 'string' ? parseRef(edit.ref) : edit.ref, scopeId }, env.auth.context(env.store, { scopeId }));
  },
  async observe(flags, env) { const input = await readInput(flags); if (!input) throw new UsageError('observe needs --input'); return env.store.admin.observe(input, env.auth.context(env.store)); },
  async 'method-evidence'(flags, env) {
    return env.store.admin.methodEvidence(parseRef(flags.method), { ...(flags.criterion ? { criterionRef: parseRef(flags.criterion) } : {}) }, env.auth.context(env.store));
  },
  async 'use-state'(flags, env) { return env.store.admin.useState(parseRef(flags.ref), env.auth.context(env.store)); },
  async time(flags, env) {
    if (env.positional[0] !== 'resolve') throw new UsageError('time resolve --ref id@v --expr 明天 | --occurred-at ISO --time-zone Zone --expr');
    return env.store.admin.resolveTime({ ...(flags.ref ? { ref: parseRef(flags.ref) } : { occurredAt: flags['occurred-at'], timeZone: flags['time-zone'] }), expression: String(flags.expr) }, env.auth.context(env.store));
  },
  async retrieve(flags, { profile, session }) {
    if (!flags.question) throw new UsageError('retrieve needs --question <text> [--level L0|L1|L2] [--flush-pending]');
    const scopeId = flags.scope ?? profile.defaultScopeId;
    return session.retrieve({
      question: String(flags.question),
      scopeId,
      level: flags.level ? String(flags.level).toUpperCase() : 'L1',
      candidatesLimit: flags.candidates ? Number(flags.candidates) : 16,
      rawOnly: !!flags['raw-only'],
      ...(flags['reconstruction-path']?{reconstructionPath:String(flags['reconstruction-path'])}:{}),
      ...(flags.semantic?{semantic:true}:flags['no-semantic']?{semantic:false}:{}),
      autoFastPath: !flags['deep'] && !flags['no-auto-fast-path'],
      ...(flags.ranking?{ranking:JSON.parse(String(flags.ranking))}:{}),
      ...(flags['programmatic']?{programmatic:true}:{}),
      ...(flags['max-bytes']?{maxBytes:Number(flags['max-bytes'])}:{}),
      maxRounds: flags['max-rounds'] ? Number(flags['max-rounds']) : flags.deep ? 2 : 1,
      ...(flags['thread-id']?{threadId:String(flags['thread-id'])}:{}),
      flushPending: !!flags['flush-pending'],
      ...(flags['token-budget']?{tokenBudget:Number(flags['token-budget'])}:{}),
    });
  },
  async impressions(flags, { positional, profile, session }) {
    const action = positional[0] ?? 'list';
    const scopeId = flags.scope ?? profile.defaultScopeId;
    if (action === 'list') return session.impressions.list(scopeId, { kind: flags.kind, observer: flags.observer, observed: flags.observed });
    if (action === 'query') return session.impressions.query(String(flags.question ?? flags.q ?? ''), scopeId, flags.limit ? Number(flags.limit) : 5);
    if (action === 'history') return session.impressions.history(flags.id, scopeId);
    if (action === 'rebuild') return session.impressions.rebuild(scopeId);
    if (action === 'upsert') {
      if (!flags.summary) throw new UsageError('impressions upsert needs --summary <text> [--topic <t>] [--kind peer_card|mental_model|self_block]');
      return session.impressions.upsert({
        id: flags.id,
        kind: flags.kind ?? 'peer_card',
        topic: flags.topic ?? 'general',
        observer: flags.observer,
        observed: flags.observed,
        summary: String(flags.summary),
        readOnly: !!flags['read-only'],
        expectedVersion: flags['expected-version'] !== undefined ? Number(flags['expected-version']) : undefined,
      }, scopeId);
    }
    throw new UsageError('impressions list|query|upsert|history|rebuild');
  },
  async queue(flags, { positional, session }) {
    const action = positional[0] ?? 'pending';
    if (action === 'pending') return session.queue.pending();
    if (action === 'list') return session.queue.list();
    if (action === 'progress') {const p=await session.queue.progress();return flags.bar?{...p,bar:formatQueueProgress(p)}:p;}
    if (action === 'retry') {if(!flags.id)throw new UsageError('queue retry --id ID');return session.queue.retry(String(flags.id));}
    if (action === 'drain') return session.queue.drain({ maxTasks: flags.limit ? Number(flags.limit) : 32, ...(flags.progress?{onProgress:p=>process.stderr.write(formatQueueProgress(p)+'\n')}: {}) });
    if(action==='worker'){
      // Hold the owner session open until SIGINT/SIGTERM; no separate service dependency.
      session.startBackground({intervalMs:Number(flags['interval-ms']??5000),maxTasks:Number(flags.limit??8)});
      await new Promise(resolve=>{const keepAlive=setInterval(()=>{},1000);const stop=()=>{clearInterval(keepAlive);process.off('SIGINT',stop);process.off('SIGTERM',stop);resolve();};process.once('SIGINT',stop);process.once('SIGTERM',stop);});
      await session.stopBackground();return session.backgroundStatus();
    }
    throw new UsageError('queue pending|list|progress|retry|drain [--limit N]');
  },
  async 'model-usage'(flags,{session}){return session.modelUsage();},
  async version() { return { version: VERSION, edition: 'lite', node: process.version, databaseDependency: false, graphBackend: 'native', vectorBackend: 'native' }; },
};
const PROFILE_ONLY = new Set(['restore', 'import', 'agent-config', 'agent-scope', 'embedding-config', 'embedding-scope','retrieval-config','retrieval-scope','reconstruction-config','reconstruction-scope','dreaming-config','dreaming-scope','tiered-config','semantic-config','features','features-config']);
const NO_STORE = new Set(['init', 'version', 'verify-backup', 'export-verify', 'export-diff', ...PROFILE_ONLY]);

export function exitCodeFor(error) {
  if (error?.code === 'USAGE' || error?.code?.startsWith?.('PROFILE_')) return 3;
  if (DOMAIN.has(error?.code)) return 2;
  return 4;
}
export function errorEnvelope(error) {
  return { code: error.storageCode ?? error.code ?? 'UNEXPECTED', phase: error.phase ?? 'cli', message: error.message,
    ...(error.txId ? { txId: error.txId } : {}), ...(error.sequence ? { sequence: error.sequence } : {}), ...(error.ref ? { ref: error.ref } : {}),
    ...(error.details ? { details: error.details } : {}), ...(error.holder ? { holder: error.holder } : {}), ...(error.closeError ? { closeError: error.closeError } : {}),
    ...(error.cause ? { cause: { code: error.cause.code, message: error.cause.message ?? String(error.cause) } } : {}) };
}

export async function main(argv, { faultAt } = {}) {
  const { positional, flags } = parseArgs(argv);
  const command = positional.shift();
  if (!command || command === 'help' || flags.help) return { exitCode: command ? 0 : 3, output: { ok: !!command, usage: 'che-memory <command> --profile <profile.json> …', commands: Object.keys(commands).sort(), docs: 'packages/memory-standalone/docs/CLI.md' } };
  const handler = commands[command];
  if (!handler) return { exitCode: 3, output: { ok: false, command, error: { code: 'USAGE', phase: 'cli.args', message: `unknown command ${command}` } } };
  let session;
  try {
    let env = { positional, flags, faultAt };
    if (!NO_STORE.has(command) || PROFILE_ONLY.has(command)) {
      const profile = await loadProfile(profilePath(flags));
      env = { ...env, profile };
      if (!NO_STORE.has(command)) { const opened = await openSession(profile, { persistPrepared: ['recall','deliver'].includes(command), autoIndex: flags['no-auto-index'] ? false : undefined, faultAt, lockWaitMs: flags['lock-wait-ms'] !== undefined ? Number(flags['lock-wait-ms']) : undefined }); session = opened.session; env = { ...env, ...opened }; }
    }
    const result = await handler(flags, env);
    if (session) { await session.close(); session = undefined; }
    return { exitCode: 0, output: { ok: true, command, result } };
  } catch (error) {
    if (session) {
      try { await session.close(); }
      catch (closeError) { if (closeError !== error) error.closeError = errorEnvelope(closeError); }
    }
    return { exitCode: exitCodeFor(error), output: { ok: false, command, error: errorEnvelope(error) } };
  }
}
