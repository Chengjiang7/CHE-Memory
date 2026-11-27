import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { openFileMemory } from '../../memory-filestore/src/file-store.mjs';
import { safeName, issue } from '../../memory-filestore/src/storage/fsio.mjs';
import { authorityFor, loadProfile } from './profile.mjs';
import { directoryProvider } from './providers.mjs';
import { MemoryAgent } from './agent.mjs';
import { runDreaming } from './dreaming.mjs';
import { endpointFor, modelPost } from './model.mjs';
import { captureSource } from './capture.mjs';
import { FileCheckpointer } from './runtime/graph.mjs';
import { FileTaskQueue } from './runtime/queue.mjs';
import { defaultPromptRegistry } from './runtime/prompts.mjs';
import { ImpressionStore } from './cognition/impressions.mjs';
import { MemoryRetriever } from './cognition/retriever.mjs';
import { reconstructMemory } from './cognition/reconstructor.mjs';

function configuredEmbeddings(profile) {
  const config = profile.embeddings;
  if (config?.enabled !== true) return undefined;
  const url = endpointFor(config.endpoint, 'embeddings');
  const configuredTimeout = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 2000;
  return {
    fingerprint: safeName(JSON.stringify([url.href, config.model])),
    scopeIds: profile.grants.filter(grant => grant.embeddings === true).map(grant => grant.scopeId),
    queryTimeoutMs: Math.min(Math.max(configuredTimeout, 200), 15000),
    refreshTimeoutMs: Math.max(configuredTimeout, 15000),
    async embed(input, timeoutMs, scopes) {
      const current = await loadProfile(profile.file);
      const selected = current.embeddings;
      if (current.subjectId !== profile.subjectId || current.instanceId !== profile.instanceId ||
          current.dataRootAbs !== profile.dataRootAbs || selected?.enabled !== true ||
          selected.endpoint !== config.endpoint || selected.model !== config.model ||
          selected.apiKeyEnv !== config.apiKeyEnv ||
          scopes.some(scope => !current.grants.some(grant => grant.scopeId === scope && grant.embeddings === true)))
        throw issue('EMBEDDING_SCOPE_DISABLED', 'model.embeddings', 'embedding profile or scope changed');
      const result = await modelPost(url, { model: config.model, input }, { keyEnv: config.apiKeyEnv, timeoutMs });
      return result.data.slice().sort((a, b) => a.index - b.index).map(item => item.embedding);
    },
  };
}

export async function openSession(profile, { autoIndex, faultAt, persistPrepared = false, lockWaitMs, dreamingProcessor, dreamingEnabled = true, queueOnDefer = true } = {}) {
  const providers = new Map((profile.sourceProviders ?? []).filter(p => p.type === 'directory')
    .map(p => [p.sourceSystem, directoryProvider({ sourceSystem: p.sourceSystem, root: profile.abs(p.root) })]));
  const processors = new Map();
  for (const p of profile.processors ?? []) {
    const mod = await import(pathToFileURL(profile.abs(p.module)).href);
    const proc = mod.default ?? mod.processor;
    processors.set(p.id ?? proc.spec.id, proc);
  }
  const impressions = new ImpressionStore(profile.dataRootAbs, profile.subjectId);
  let boundDreaming = dreamingProcessor;
  if (dreamingProcessor) {
    boundDreaming = dreamingProcessor.forSession ? dreamingProcessor.forSession({ impressionsStore: impressions }) : dreamingProcessor;
    processors.set(boundDreaming.spec.id, boundDreaming);
  }
  const dreamingOptions = { processorId: dreamingProcessor?.spec.id };
  const auth = authorityFor(profile);
  const store = await openFileMemory({ trust: auth.trust, instanceId: profile.instanceId, dataRoot: profile.dataRootAbs,
    anchorPath: profile.anchorPathAbs, recoverStaleLock: true, lockWaitMs: lockWaitMs ?? profile.lockWaitMs ?? 5000,
    autoIndex: autoIndex ?? profile.index?.auto !== false, strictPredicates: profile.strictPredicates === true,
    sourceProviders: providers, processors, persistPrepared, faultAt, embeddings: configuredEmbeddings(profile) });

  const agent = new MemoryAgent(store, profile, auth);
  boundDreaming?.bindContext?.({ store, impressionsStore: impressions });
  const checkpointer = new FileCheckpointer(path.join(profile.dataRootAbs, 'indexes', 'checkpoints'));
  const taskQueue = new FileTaskQueue(path.join(profile.dataRootAbs, 'indexes', 'task-queue.json'));
  let pending = Promise.resolve();
  let closing;

  function workflow(action) {
    if (closing) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
    const operation = pending.then(action);
    pending = operation.then(() => {}, () => {});
    return operation;
  }

  async function refreshRecentVectors(scopeId) {
    if (!store.vectors?.scopeIds.has(scopeId) || profile.principal.admin !== true) return;
    return store.admin.refreshVectors(16, auth.context(store, { scopeId })).catch(error =>
      ({ status: 'retryable', error: error.code ?? error.name }));
  }

  async function afterCapture(receipt, scopeId, { defer = true, enqueue = queueOnDefer } = {}) {
    if (!receipt.ref || (receipt.status !== 'stored' && receipt.status !== 'duplicate')) return receipt;
    if (defer) {
      if (enqueue && profile.principal.admin === true) {
        if (profile.memoryAgent?.enabled === true) {
          await taskQueue.enqueue('extract', { scopeId, sourceRef: receipt.ref, limit: 1 }, { idempotencyKey: `extract:${scopeId}:${receipt.ref.id}:${receipt.ref.version}` }).catch(() => {});
        }
        if (dreamingEnabled) {
          await taskQueue.enqueue('dreaming', { scopeId }, { idempotencyKey: `dreaming:${scopeId}:${receipt.ref.id}` }).catch(() => {});
        }
        if (store.vectors?.scopeIds.has(scopeId)) {
          await taskQueue.enqueue('vectors', { scopeId, limit: 16 }, { idempotencyKey: `vectors:${scopeId}:${receipt.ref.id}` }).catch(() => {});
        }
      }
      return receipt;
    }
    const execution = auth.context(store, { scopeId });
    if (profile.principal.admin !== true) return receipt;
    const agentStatus = await agent.run(scopeId, { sourceRef: receipt.ref }).catch(error =>
      ({ status: 'retryable', error: error.code ?? error.name }));
    const dreaming = dreamingEnabled ? await runDreaming(store, execution, dreamingOptions).catch(error =>
      ({ status: 'retryable', error: { code: error.code ?? error.name, message: error.message } })) : { status: 'idle' };
    const vectors = await refreshRecentVectors(scopeId);
    return { ...receipt,
      ...(vectors?.status === 'retryable' ? { vectors } : {}),
      ...(agentStatus.status !== 'disabled' ? { agent: agentStatus } : {}),
      ...(dreaming.status !== 'idle' ? { dreaming } : {}) };
  }

  const session = {
    ingest(input, { scopeId = input?.scope?.memoryScopeId ?? profile.defaultScopeId, ingress, defer = true, enqueue = queueOnDefer } = {}) {
      return workflow(async () => {
        const receipt = await store.port.ingest(input, auth.context(store, { scopeId, ingress }));
        return afterCapture(receipt, scopeId, { defer, enqueue });
      });
    },
    capture(event, { defer = true, enqueue = queueOnDefer } = {}) {
      const { request, ingress, scopeId } = captureSource(profile, auth, store, event);
      return session.ingest(request, { scopeId, ingress, defer, enqueue });
    },
    apply(draft, { scopeId = draft?.recordChanges?.[0]?.scope?.memoryScopeId ?? draft?.relationChanges?.[0]?.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      return workflow(async () => {
        const receipt = await store.port.apply(draft, auth.context(store, { scopeId }));
        await refreshRecentVectors(scopeId);
        return receipt;
      });
    },
    recall(need, { scopeId = need.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      if (closing) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
      return store.port.recall({ ...need, scope: need.scope ?? auth.scopeObject(store, scopeId) }, auth.context(store, { scopeId }));
    },
    open(request, { scopeId = request.scope?.memoryScopeId ?? profile.defaultScopeId } = {}) {
      if (closing) return Promise.reject(issue('WRITER_CLOSED', 'session', 'memory session is closed'));
      return store.port.open({ ...request, scope: request.scope ?? auth.scopeObject(store, scopeId) }, auth.context(store, { scopeId }));
    },
    async retrieve(options = {}) {
      if (closing) throw issue('WRITER_CLOSED', 'session', 'memory session is closed');
      const scopeId = options.scopeId ?? profile.defaultScopeId;
      const baseScope = options.baseScope ?? scopeId;
      if (!auth.scopes.includes(scopeId)) throw issue('SCOPE_MISMATCH', 'profile.scope', `scope ${scopeId} is not granted by profile`);
      if (!auth.scopes.includes(baseScope)) throw issue('SCOPE_MISMATCH', 'profile.scope', `baseScope ${baseScope} is not granted by profile`);
      if (options.flushPending === true) await session.queue.drain({ maxTasks: 32 });
      return retriever.retrieve({
        ...options,
        scopeId,
        baseScope,
        authorizedScopes: new Set(auth.scopes),
        checkpointer: options.checkpointer ?? checkpointer,
      });
    },
    flushPending() {
      return session.queue.drain({ maxTasks: 64 });
    },
    reconstruct(entries, options) {
      return reconstructMemory(entries, options);
    },
    impressions: {
      list: (scopeId = profile.defaultScopeId, filter) => {
        if (!auth.scopes.includes(scopeId)) return Promise.reject(issue('SCOPE_MISMATCH', 'profile.scope', `scope ${scopeId} is not granted by profile`));
        return impressions.list(scopeId, filter);
      },
      history: (id, scopeId = profile.defaultScopeId) => {
        if (!auth.scopes.includes(scopeId)) return Promise.reject(issue('SCOPE_MISMATCH', 'profile.scope', `scope ${scopeId} is not granted by profile`));
        return impressions.history(scopeId, id);
      },
      rebuild: (scopeId = profile.defaultScopeId) => {
        if (!auth.scopes.includes(scopeId)) return Promise.reject(issue('SCOPE_MISMATCH', 'profile.scope', `scope ${scopeId} is not granted by profile`));
        return workflow(() => impressions.rebuild(scopeId));
      },
      upsert: (entry, scopeId = profile.defaultScopeId) => {
        if (!auth.scopes.includes(scopeId)) return Promise.reject(issue('SCOPE_MISMATCH', 'profile.scope', `scope ${scopeId} is not granted by profile`));
        const safeEntry = profile.principal.admin === true ? entry : { ...entry, force: false };
        return workflow(() => impressions.upsert(scopeId, safeEntry));
      },
      query: (queryText, scopeId = profile.defaultScopeId, limit = 5) => {
        if (!auth.scopes.includes(scopeId)) return Promise.reject(issue('SCOPE_MISMATCH', 'profile.scope', `scope ${scopeId} is not granted by profile`));
        return impressions.query(scopeId, queryText, limit);
      },
    },
    prompts: defaultPromptRegistry,
    queue: {
      enqueue: (kind, payload, opts) => taskQueue.enqueue(kind, payload, opts),
      pending: () => taskQueue.pending(),
      drain: (options) => workflow(() => taskQueue.drain({
        extract: ({ scopeId = profile.defaultScopeId, limit = 1, sourceRef }) => agent.run(scopeId, { limit, sourceRef }),
        dreaming: ({ scopeId = profile.defaultScopeId }) => runDreaming(store, auth.context(store, { scopeId }), dreamingOptions),
        vectors: ({ scopeId = profile.defaultScopeId, limit = 16 }) => store.admin.refreshVectors(limit, auth.context(store, { scopeId })),
      }, options)),
    },
    mindTools(scopeId = profile.defaultScopeId) {
      return {
        definitions: [
          {
            type: 'function',
            function: {
              name: 'memory_update_self_block',
              description: 'Update a self-editable persistent memory block or peer impression.',
              parameters: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  kind: { type: 'string', enum: ['self_block', 'peer_card', 'mental_model'] },
                  topic: { type: 'string' },
                  summary: { type: 'string' },
                  links: { type: 'array', items: { type: 'string' } },
                },
                required: ['topic', 'summary'],
              },
            },
          },
          {
            type: 'function',
            function: {
              name: 'memory_search',
              description: 'Search long-term memory across history, dreaming notes, and impressions.',
              parameters: {
                type: 'object',
                properties: {
                  question: { type: 'string' },
                  level: { type: 'string', enum: ['L0', 'L1', 'L2'] },
                },
                required: ['question'],
              },
            },
          },
        ],
        async execute(name, args = {}) {
          if (name === 'memory_update_self_block') {
            return session.impressions.upsert({ kind: 'self_block', ...args }, scopeId);
          }
          if (name === 'memory_search') {
            return session.retrieve({ question: args.question, level: args.level ?? 'L1', scopeId });
          }
          throw issue('ADMISSION_REJECTED', 'mind.tools', `unknown memory tool: ${name}`);
        },
      };
    },
    runAgent(scopeId = profile.defaultScopeId, options) {
      return workflow(async () => {
        const result = await agent.run(scopeId, options);
        if (result.completed) await refreshRecentVectors(scopeId);
        return result;
      });
    },
    agentStatus(scopeId = profile.defaultScopeId) { return workflow(() => agent.status(scopeId)); },
    review(candidateId, { scopeId = profile.defaultScopeId, ...decision }) {
      return workflow(() => agent.decide(scopeId, candidateId, decision));
    },
    dreaming(scopeId = profile.defaultScopeId) {
      return workflow(() => runDreaming(store, auth.context(store, { scopeId }), dreamingOptions));
    },
    refreshVectors(scopeId = profile.defaultScopeId, limit = 128) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
        throw issue('ADMISSION_REJECTED', 'index.vectors', 'limit must be an integer from 1 to 10000');
      return workflow(() => store.admin.refreshVectors(limit, auth.context(store, { scopeId })));
    },
    cleanupOriginal(target, { scopeId = profile.defaultScopeId, requestId = `cleanup-${randomUUID()}`, expectedVersions = [] } = {}) {
      return workflow(() => store.admin.deleteManaged({ requestId, subjectId: profile.subjectId, scopeIds: [scopeId],
        target, mode: 'original_history', expectedVersions, cleanups: ['owned_source', 'projection', 'index'] }, auth.context(store, { scopeId })));
    },
    close() {
      if (!closing) closing = pending.then(() => store.close());
      return closing;
    },
  };

  const retriever = new MemoryRetriever(session, store, { impressions, auth });
  session.retriever = retriever;

  return { store, auth, session, impressions, retriever, checkpointer };
}

export async function openMemoryPlugin(profilePath) {
  const { session } = await openSession(await loadProfile(profilePath));
  return Object.freeze(session);
}
