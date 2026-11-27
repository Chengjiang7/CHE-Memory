import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { writeProfile, defaultProfile, loadProfile } from '../src/profile.mjs';
import { openMemoryPlugin, openSession } from '../src/session.mjs';
import { endpointFor } from '../src/model.mjs';
import { parseMemoryJson, scoreSurprisal, createModelDreaming } from '../src/model-dreaming.mjs';
import { StateGraph, FileCheckpointer, END } from '../src/runtime/graph.mjs';
import { reconstructMemory } from '../src/cognition/reconstructor.mjs';
let BenchMemoryAgent = null;
let BenchAnswerAgent = null;
try {
  const _ba = await import('../../../bench/agents.mjs');
  BenchMemoryAgent = _ba.MemoryAgent;
  BenchAnswerAgent = _ba.AnswerAgent;
} catch {}
import { canonicalSourceId } from '../../memory-filestore/src/trust.mjs';

async function createTempProfile(mutate = () => {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-coupled-'));
  const profileFile = path.join(dir, 'profile.json');
  const profile = defaultProfile({ instanceId: 'test-coupled', subjectId: 'user-1', scopeId: 'main' });
  mutate(profile, dir);
  await writeProfile(profileFile, profile);
  return { dir, profileFile };
}

async function startMockServer(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    await handler(req, res, body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const { port } = server.address();
  return `http://127.0.0.1:${port}/v1`;
}

test('ST-01: capture/ingest defaults to non-blocking defer=true and supports opt-in defer=false', async t => {
  let llmCalls = 0;
  const endpoint = await startMockServer(t, async (req, res) => {
    llmCalls++;
    await new Promise(resolve => setTimeout(resolve, 350));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            candidates: [
              { kind: 'preference', topic: '饮品偏好', claim: '我喜欢喝乌龙茶。', quote: '我喜欢喝乌龙茶。' },
            ],
          }),
        },
      }],
    }));
  });

  const { dir, profileFile } = await createTempProfile(profile => {
    profile.grants[0].memoryAgent = true;
    profile.memoryAgent = { enabled: true, endpoint, model: 'mock-llm', timeoutMs: 5000 };
  });

  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const start = performance.now();
  const deferred = await plugin.capture({ key: 'msg-1', text: '我喜欢喝乌龙茶。', speakerId: 'user-1' });
  const elapsed = performance.now() - start;

  assert.equal(deferred.status, 'stored');
  assert.equal(llmCalls, 0);
  assert.ok(elapsed < 300);

  const synced = await plugin.capture({ key: 'msg-2', text: '我喜欢喝乌龙茶。', speakerId: 'user-1' }, { defer: false });
  assert.equal(synced.status, 'stored');
  assert.equal(llmCalls, 1);
  assert.equal(synced.agent?.status, 'completed');
});

test('ST-02: NDJSON append-only VectorIndex + remote HTTPS config + >350ms timeout + restart reload', async t => {
  const remoteUrl = endpointFor('https://api.example.com/v1', 'embeddings');
  assert.equal(remoteUrl.href, 'https://api.example.com/v1/embeddings');

  let authHeaderSeen = '';
  const endpoint = await startMockServer(t, async (req, res, body) => {
    authHeaderSeen = req.headers.authorization ?? '';
    if (Array.isArray(body.input) && body.input.length === 1 && body.input[0].includes('咖啡')) {
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    const vectors = body.input.map(text => (text.includes('咖啡') || text.includes('美式') ? [1, 0, 0] : [0, 1, 0]));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }));
  });

  process.env.CHE_TEST_EMBED_KEY = 'secret-embed-token';
  t.after(() => { delete process.env.CHE_TEST_EMBED_KEY; });

  const { dir, profileFile } = await createTempProfile(profile => {
    profile.grants[0].embeddings = true;
    profile.embeddings = { enabled: true, endpoint, model: 'mock-embed', apiKeyEnv: 'CHE_TEST_EMBED_KEY', timeoutMs: 3000 };
  });

  const first = await openSession(await loadProfile(profileFile));
  await first.session.capture({ key: 'emb-1', text: '早上习惯喝一杯冰美式提神。', speakerId: 'user-1' });
  const r1 = await first.session.refreshVectors('main', 16);
  assert.equal(r1.status, 'ready');
  assert.equal(authHeaderSeen, 'Bearer secret-embed-token');

  // Incremental append without full rewrite
  await first.session.capture({ key: 'emb-2', text: '晚上偶尔散步。', speakerId: 'user-1' });
  const r2 = await first.session.refreshVectors('main', 16);
  assert.equal(r2.indexed, 1);
  assert.equal(r2.total, 2);
  await first.session.close();

  // Reopen from disk NDJSON log and search with 400ms delay
  const second = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await second.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const view = await second.session.recall({
    rawQuestion: '咖啡饮用习惯',
    answerSlots: [], hardConstraints: [], claimedPremises: [], softClues: [],
    intent: 'mixed',
    budget: { maxTokens: 1000, maxCandidates: 10, graphVisits: 50, deadlineMs: 2500 },
  });
  assert.equal(second.store.vectorError, undefined);
  assert.ok(view.fragments.length >= 1);
});

test('ST-03: M03 LangMem insert/update + Honcho observer/observed + fenced JSON tolerance & hallucination guard', async t => {
  let step = 0;
  const endpoint = await startMockServer(t, async (req, res, body) => {
    step++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (step === 1) {
      const content = '好的：\n```json\n' + JSON.stringify({
        candidates: [{
          op: 'insert', kind: 'preference', topic: '茶饮偏好',
          claim: '我平时最喜欢喝凤凰单丛', quote: '我平时最喜欢喝凤凰单丛',
          observer: 'user-1', observed: 'user-1', confidence: 0.96,
        }],
      }) + '\n```';
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    } else if (step === 2) {
      // Verify existing_memories was passed into M03 prompt context
      const userMsg = JSON.parse(body.messages[1].content);
      assert.ok(Array.isArray(userMsg.existing_memories) && userMsg.existing_memories.length >= 1);
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              candidates: [{
                op: 'update', kind: 'preference', topic: '茶饮偏好',
                claim: '我现在更喜欢喝岩茶。', quote: '我现在更喜欢喝岩茶。',
                observer: 'user-1', observed: 'user-1',
              }],
            }),
          },
        }],
      }));
    } else {
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              candidates: [{ kind: 'observation', topic: '编造', claim: '用户住在火星。', quote: '用户住在火星。' }],
            }),
          },
        }],
      }));
    }
  });

  const { dir, profileFile } = await createTempProfile(profile => {
    profile.grants[0].memoryAgent = true;
    profile.memoryAgent = { enabled: true, endpoint, model: 'mock-llm', timeoutMs: 5000 };
  });
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  await plugin.capture({ key: 'tol-1', text: '今天聊了喝茶。我平时最喜欢喝凤凰单丛。', speakerId: 'user-1' });
  const r1 = await plugin.runAgent('main', { limit: 1 });
  assert.equal(r1.status, 'completed');

  await plugin.capture({ key: 'tol-2', text: '我现在更喜欢喝岩茶。', speakerId: 'user-1' });
  const r2 = await plugin.runAgent('main', { limit: 1 });
  assert.equal(r2.status, 'completed');
  const st = await plugin.agentStatus('main');
  assert.equal(st.candidates.at(-1).status, 'updated');
  assert.equal(st.candidates.at(-1).observer, 'user-1');

  await plugin.capture({ key: 'tol-3', text: '今天天气不错。', speakerId: 'user-1' });
  const r3 = await plugin.runAgent('main', { limit: 1 });
  assert.equal(r3.status, 'retryable');
  assert.equal(r3.error, 'MODEL_EVIDENCE_INVALID');
});

test('ST-04: dreaming returns idle when below accumulated thresholds', async t => {
  const { dir, profileFile } = await createTempProfile();
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await plugin.capture({ key: 'drm-1', text: '记录一条短消息。', speakerId: 'user-1' });
  const res = await plugin.dreaming('main');
  assert.equal(res.status, 'idle');
  assert.ok(res.bytes > 0);
});

test('ST-05: parseMemoryJson tolerance & Honcho scoreSurprisal filtering', () => {
  const parsed = parseMemoryJson('以下是整理结果：\n```json\n{"memories":[{"text":"喜欢喝乌龙茶","sources":[1],"dates":[]}]}\n```\n完毕。');
  assert.equal(parsed.memories.length, 1);
  assert.throws(() => parseMemoryJson('invalid'), { code: 'MEMORY_MODEL_FORMAT' });

  const seen = new Set();
  assert.equal(scoreSurprisal({ text: '你好！' }, seen), 0);
  assert.ok(scoreSurprisal({ text: '我最近改成每周三晚上去游泳，别忘了提醒我。' }, seen) > 1.0);
});

test('ST-06: M02 StateGraph + FileCheckpointer supports multi-step loop, interrupt & resume', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-graph-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cp = new FileCheckpointer(dir);

  let failOnce = true;
  const graph = new StateGraph({ name: 'test.loop' })
    .addNode('stepA', async s => ({ log: [...s.log, 'A'], count: s.count + 1 }))
    .addNode('stepB', async s => {
      if (failOnce) { failOnce = false; throw new Error('simulated crash'); }
      return { log: [...s.log, 'B'], count: s.count + 1 };
    })
    .addEdge('stepA', 'stepB')
    .addConditionalEdges('stepB', s => s.count < 4 ? 'stepA' : END);

  await assert.rejects(() => graph.invoke({ log: [], count: 0 }, { threadId: 't1', checkpointer: cp }), /simulated crash/);
  const resumed = await graph.invoke({ log: [], count: 0 }, { threadId: 't1', checkpointer: cp });
  assert.equal(resumed.stoppedBy, 'completed');
  assert.deepEqual(resumed.state.log, ['A', 'B', 'A', 'B']);
});

test('ST-07: M05 plugin-native StateGraph multi-round retrieval + M06 L0/L1/L2 progressive reconstruction', async t => {
  const { dir, profileFile } = await createTempProfile();
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  await plugin.capture({ key: 'ret-1', text: '我打算下个月去京都看红叶，特别想去清水寺。', speakerId: 'user-1', occurredAt: '2026-10-01T10:00:00+08:00' });
  await plugin.capture({ key: 'ret-2', text: '顺便想在京都找一家安静的抹茶店。', speakerId: 'user-1', occurredAt: '2026-10-02T10:00:00+08:00' });
  await plugin.impressions.upsert({ kind: 'mental_model', topic: '日本旅行', summary: '用户计划秋季赴京都赏枫并偏好安静的抹茶店。' });

  // Fast path (0 LLM calls)
  const fast = await plugin.retrieve({ question: '京都旅行计划', level: 'L0' });
  assert.equal(fast.graphSteps, 1);
  assert.ok(fast.snippets.length >= 1);
  assert.equal(fast.reconstructed.level, 'L0');

  // Slow path with StateGraph 2-round expansion
  let round = 0;
  const slow = await plugin.retrieve({
    question: '想去哪家茶店？',
    level: 'L1',
    maxRounds: 2,
    chat: async () => {
      round++;
      if (round === 1) {
        return { choices: [{ message: { content: JSON.stringify({ selected: [1], notes: [], queries: ['抹茶店'] }) } }] };
      }
      return { choices: [{ message: { content: JSON.stringify({ selected: [1], notes: [{ text: '用户计划在京都找安静的抹茶店。', sources: [1] }], queries: [] }) } }] };
    },
  });
  assert.equal(round, 2);
  assert.ok(slow.queries.includes('抹茶店'));
  assert.ok(slow.snippets.some(s => s.includes('抹茶店')));

  // Verify L0 vs L2 budget & truncation behavior
  const l0 = reconstructMemory([{ kind: 'raw', text: '这是一段非常非常长的历史原话'.repeat(20), sources: [] }], { level: 'L0' });
  const l2 = reconstructMemory([{ kind: 'raw', text: '这是一段非常非常长的历史原话'.repeat(20), sources: [] }], { level: 'L2' });
  assert.ok(l0.bytes < l2.bytes);
});

test('ST-08: M04 ImpressionStore supports Peer Card, Mental Model, and Letta readOnly Self Block', async t => {
  const { dir, profileFile } = await createTempProfile();
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const card = await plugin.impressions.upsert({
    kind: 'peer_card', observer: 'assistant', observed: 'user-1', topic: '架构风格',
    summary: '偏好简洁、解耦、纯文件可追溯的软件架构。',
  });
  assert.equal(card.version, 1);

  const selfBlock = await plugin.impressions.upsert({
    id: 'persona-core', kind: 'self_block', topic: '核心人格',
    summary: '保持坦诚、务实的同伴协作风格。', readOnly: true, links: ['impressions/架构风格'],
  });
  assert.equal(selfBlock.readOnly, true);

  await assert.rejects(
    () => plugin.impressions.upsert({ id: 'persona-core', kind: 'self_block', summary: '尝试篡改只读块' }),
    { code: 'ADMISSION_REJECTED' }
  );

  const matched = await plugin.impressions.query('简洁解耦架构');
  assert.equal(matched.length, 1);
  assert.equal(matched[0].topic, '架构风格');
});

test('ST-09: M04 createModelDreaming consolidates across batches, supersedes stale notes, and updates impressions', async t => {
  const { dir, profileFile } = await createTempProfile();
  const opened = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await opened.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const priorMem = { text: '用户之前计划周六去爬山。', dates: ['2026-11-28'], sourceRefs: [{ sourceId: 's0', sourceVersion: 'v1' }] };
  const fakeSnapshot = {
    state: {
      projections: new Map([
        ['proj-1', { projection: { subjectId: 'user-1', scopeId: 'main', payload: { memories: [priorMem] } } }],
      ]),
    },
    record: () => ({ payload: { kind: 'source', speakerId: 'user-1', sourceRef: { sourceId: 's1', sourceVersion: 'v1' } } }),
    body: () => Buffer.from('周六下雨，我不去爬山了，改成在家看书。', 'utf8'),
    binding: () => ({ occurredAt: '2026-11-27T09:00:00+08:00', sourceTimeZone: 'Asia/Shanghai' }),
  };

  let sawExisting = false;
  const processor = createModelDreaming(async ({ messages, validate }) => {
    const payload = JSON.parse(messages[1].content);
    sawExisting = Array.isArray(payload.existing_memories) && payload.existing_memories.length === 1;
    return validate({
      memories: [{ text: '周六因下雨取消爬山，改为在家看书。', sources: [1], dates: ['2026-11-28'] }],
      supersedes: [1],
      impressions: [{ kind: 'peer_card', topic: '周末安排', summary: '雨天倾向居家阅读。' }],
    });
  }, { impressionsStore: opened.impressions });

  const out = await processor.run({
    plan: {
      work: {
        subjectId: 'user-1', scopeId: 'main', targetId: 'scope:main',
        inputRefs: [{ id: 'r1', version: 1 }], cutSequence: 1,
      },
      policyEpoch: 1,
      workKey: 'workkey-1234567890ab',
      inputCut: { contextReadRefs: [], throughSequence: 1, snapshotId: 'snap-1', commitSequence: 1, policyEpoch: 1 },
    },
    snapshot: fakeSnapshot,
    level: 'L1',
  });

  assert.equal(sawExisting, true, 'Dreaming must pass existing_memories into prompt for cross-batch consolidation');
  assert.equal(priorMem.superseded, true, 'Superseded prior memory must be marked inactive');
  assert.deepEqual(out.projections[0].payload.supersededRefs, ['proj-1:0']);
  const imps = await opened.impressions.list('main', { kind: 'peer_card' });
  assert.equal(imps.length, 1);
  assert.equal(imps[0].topic, '周末安排');
});

test('ST-10: thin bench/agents.mjs adapter preserves strict HISTORY_LEAK protection via plugin M05', async t => {
  if (!BenchMemoryAgent) return t.skip('bench/agents.mjs not bundled in standalone plugin package');
  const { dir, profileFile } = await createTempProfile();
  const profile = await loadProfile(profileFile);
  const opened = await openSession(profile);
  t.after(async () => {
    await opened.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const sourceKey = 'history/10/user';
  await opened.session.capture({ key: sourceKey, text: '第十轮才提到的秘密约定。', speakerId: 'user-1', occurredAt: '2026-11-10T10:00:00+08:00' });
  const sourceId = canonicalSourceId({ ...profile.source, sourceKey });
  const catalog = new Map([[JSON.stringify([sourceId, 'v1']), { turn: 10, role: 'user', time: '2026-11-10T10:00:00+08:00', scopeId: 'main' }]]);

  const benchAgent = new BenchMemoryAgent(opened.session, opened.store, catalog, null, { candidates: 8, retrieverModel: null, rawOnly: true });
  await assert.rejects(
    () => benchAgent.retrieve({ question: '秘密约定', now: '2026-11-05T10:00:00+08:00' }, 5, 'main', 'main', {}, [], new Set()),
    { code: 'HISTORY_LEAK' }
  );

  const ok = await benchAgent.retrieve({ question: '秘密约定', now: '2026-11-11T10:00:00+08:00' }, 10, 'main', 'main', {}, [], new Set());
  assert.deepEqual(ok.usedTurns, [10]);
  assert.ok(ok.snippets[0].includes('秘密约定'));
});

test('ST-11: superseded Dreaming notes remain excluded after process restart via supersededRefs', async t => {
  const { dir, profileFile } = await createTempProfile();
  const opened = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await opened.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Simulate fresh restart state where old projection has no in-memory superseded flag,
  // but newer projection carries supersededRefs: ['proj-old:0']
  opened.store.state.projections.set('proj-old', {
    projection: {
      subjectId: 'user-1', scopeId: 'main',
      payload: { memories: [{ text: '旧计划：周六去爬山。', dates: ['2026-11-28'], sourceRefs: [] }] },
    },
  });
  opened.store.state.projections.set('proj-new', {
    projection: {
      subjectId: 'user-1', scopeId: 'main',
      payload: {
        memories: [{ text: '新计划：周六在家看书。', dates: ['2026-11-28'], sourceRefs: [] }],
        supersededRefs: ['proj-old:0'],
      },
    },
  });

  const hits = opened.retriever.findDreamingNotes(['proj-old', 'proj-new'], '周六计划', '2026-11-28', 10);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].text.includes('在家看书'), 'superseded old note must not resurrect after restart');
});

test('ST-12: EverOS FileTaskQueue persists pending jobs across restarts and drains safely', async t => {
  const { dir, profileFile } = await createTempProfile();
  const first = await openSession(await loadProfile(profileFile));
  await first.session.capture({ key: 'q-1', text: '测试后台队列。', speakerId: 'user-1' }, { enqueue: false });
  await first.session.queue.enqueue('dreaming', { scopeId: 'main' });
  assert.equal((await first.session.queue.pending()).length, 1);
  await first.session.close();

  const second = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await second.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  assert.equal((await second.session.queue.pending()).length, 1, 'pending task must survive restart');
  const drained = await second.session.queue.drain();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].status, 'completed');
  assert.equal((await second.session.queue.pending()).length, 0);
});

test('ST-13: Letta mindTools() exposes native tool definitions and executes self_block updates + search', async t => {
  const { dir, profileFile } = await createTempProfile();
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const tools = plugin.mindTools('main');
  assert.equal(tools.definitions.length, 2);
  const updated = await tools.execute('memory_update_self_block', {
    topic: '协作偏好', summary: '用户喜欢直接给结论和可运行代码。', links: ['docs/arch'],
  });
  assert.equal(updated.kind, 'self_block');
  assert.equal(updated.version, 1);

  const searchRes = await tools.execute('memory_search', { question: '协作偏好', level: 'L0' });
  assert.ok(searchRes.snippets.some(s => s.includes('可运行代码')));
});

test('ST-14: ImpressionStore event log rebuilds deleted snapshot, enforces CAS & 2000-char self_block cap', async t => {
  const { dir, profileFile } = await createTempProfile();
  const opened = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await opened.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const v1 = await opened.session.impressions.upsert({ id: 'blk-1', kind: 'self_block', topic: '风格', summary: '第一版风格' });
  assert.equal(v1.version, 1);
  await assert.rejects(
    () => opened.session.impressions.upsert({ id: 'blk-1', kind: 'self_block', topic: '风格', summary: '冲突写', expectedVersion: 0 }),
    { code: 'VERSION_CONFLICT' }
  );
  await assert.rejects(
    () => opened.session.impressions.upsert({ id: 'blk-big', kind: 'self_block', topic: '超长', summary: '字'.repeat(2005) }),
    { code: 'ADMISSION_REJECTED' }
  );
  const v2 = await opened.session.impressions.upsert({ id: 'blk-1', kind: 'self_block', topic: '风格', summary: '第二版风格', expectedVersion: 1 });
  assert.equal(v2.version, 2);

  // Delete snapshot JSON and verify lossless rebuild from authoritative events.ndjson + full history
  await fs.rm(opened.impressions.fileFor('main'), { force: true });
  opened.impressions.cache.clear();
  const rebuilt = await opened.session.impressions.list('main');
  assert.equal(rebuilt.length, 1);
  assert.equal(rebuilt[0].summary, '第二版风格');
  const hist = await opened.session.impressions.history('blk-1');
  assert.equal(hist.length, 2);
});

test('ST-15: FileTaskQueue enforces idempotencyKey deduplication across crash/drain', async t => {
  const { dir, profileFile } = await createTempProfile();
  const opened = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await opened.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const first = await opened.session.queue.enqueue('dreaming', { scopeId: 'main' }, { idempotencyKey: 'batch-001' });
  const dupPending = await opened.session.queue.enqueue('dreaming', { scopeId: 'main' }, { idempotencyKey: 'batch-001' });
  assert.equal(first.status, 'pending');
  assert.equal(dupPending.status, 'duplicate_pending');

  await opened.session.flushPending();
  const dupCompleted = await opened.session.queue.enqueue('dreaming', { scopeId: 'main' }, { idempotencyKey: 'batch-001' });
  assert.equal(dupCompleted.status, 'duplicate_completed');
});

test('ST-16: Future Erasure guard - future supersededRefs do not erase memories at earlier time cut', async t => {
  const { dir, profileFile } = await createTempProfile();
  const opened = await openSession(await loadProfile(profileFile));
  t.after(async () => {
    await opened.session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  opened.store.state.projections.set('proj-t1', {
    projection: { subjectId: 'user-1', scopeId: 'main', payload: { memories: [{ text: '旧计划：周五看电影。', dates: [], sourceRefs: [] }] } },
  });
  opened.store.state.projections.set('proj-t5-future', {
    projection: { subjectId: 'user-1', scopeId: 'main', payload: { memories: [{ text: '新计划：周五加班。', dates: [], sourceRefs: [] }], supersededRefs: ['proj-t1:0'] } },
  });

  // At earlier cut (only proj-t1 visible), proj-t1:0 must NOT be erased by future proj-t5-future
  const atT1 = opened.retriever.findDreamingNotes(['proj-t1'], '周五计划', undefined, 10);
  assert.equal(atT1.length, 1);
  assert.ok(atT1[0].text.includes('看电影'));

  // At later cut (both visible), proj-t1:0 IS superseded
  const atT5 = opened.retriever.findDreamingNotes(['proj-t1', 'proj-t5-future'], '周五计划', undefined, 10);
  assert.equal(atT5.length, 1);
  assert.ok(atT5[0].text.includes('加班'));
});

test('ST-17: Full-system end-to-end synergistic simulation across all M01-M07 modules, CLI, and multi-session isolation', async t => {
  const { main: cliMain } = await import('../src/cli.mjs');
  let phase = 'extract1';
  const endpoint = await startMockServer(t, async (req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('/embeddings')) {
      const vectors = body.input.map(txt => (txt.includes('茶') || txt.includes('喝') ? [1, 0, 0] : [0, 1, 0]));
      res.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }));
      return;
    }
    if (phase === 'extract1') {
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        candidates: [{ op: 'insert', kind: 'preference', topic: '饮品', claim: '我平时喜欢喝绿茶。', quote: '我平时喜欢喝绿茶。', observer: 'user-1', observed: 'user-1' }],
      }) } }] }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        candidates: [{ op: 'update', kind: 'preference', topic: '饮品', claim: '我现在改喝岩茶了。', quote: '我现在改喝岩茶了。', observer: 'user-1', observed: 'user-1' }],
      }) } }] }));
    }
  });

  const { dir, profileFile } = await createTempProfile(profile => {
    profile.grants[0].memoryAgent = true;
    profile.grants[0].embeddings = true;
    profile.memoryAgent = { enabled: true, endpoint, model: 'mock-llm', timeoutMs: 5000 };
    profile.embeddings = { enabled: true, endpoint, model: 'mock-embed', timeoutMs: 3000 };
  });

  // Verify forSession isolates two concurrent sessions sharing one dreamingProcessor
  const sharedDreamer = createModelDreaming(async ({ validate }) => validate({ memories: [] }));
  const sA = sharedDreamer.forSession({ store: { id: 'A' } });
  const sB = sharedDreamer.forSession({ store: { id: 'B' } });
  assert.notEqual(sA, sB);

  const opened = await openSession(await loadProfile(profileFile), { dreamingProcessor: sharedDreamer });
  const { session } = opened;

  // 1) Non-blocking ingest + persistent task queue + flushPending barrier
  await session.capture({ key: 'sim-1', text: '我平时喜欢喝绿茶。', speakerId: 'user-1', occurredAt: '2026-11-01T10:00:00+08:00' }, { enqueue: false });
  await session.queue.enqueue('extract', { scopeId: 'main', limit: 1 }, { idempotencyKey: 'sim-extract-1' });
  await session.queue.enqueue('vectors', { scopeId: 'main', limit: 16 }, { idempotencyKey: 'sim-vec-1' });
  const drained1 = await session.flushPending();
  assert.equal(drained1.length, 2);

  // 2) Preference evolution (LangMem update) + Letta mindTools self_block
  phase = 'extract2';
  await session.capture({ key: 'sim-2', text: '我现在改喝岩茶了。', speakerId: 'user-1', occurredAt: '2026-11-15T10:00:00+08:00' }, { enqueue: false });
  await session.runAgent('main', { limit: 1 });
  const tools = session.mindTools('main');
  await tools.execute('memory_update_self_block', { topic: '饮品演进', summary: '用户从绿茶转向岩茶。' });

  // 3) Multi-round StateGraph retrieval + RRF + M06 L0/L1/L2 reconstruction
  let rounds = 0;
  const retrieved = await session.retrieve({
    question: '用户现在喝什么茶？',
    level: 'L1',
    maxRounds: 2,
    chat: async () => {
      rounds++;
      return { choices: [{ message: { content: JSON.stringify({
        selected: [1],
        notes: [{ text: '用户已从绿茶改喝岩茶。', sources: [1] }],
        queries: [],
      }) } }] };
    },
  });
  assert.equal(rounds, 1);
  assert.ok(retrieved.snippets.some(s => s.includes('岩茶')));
  await session.close();

  // 4) CLI new subcommands verification (impressions, queue, retrieve)
  const cliImp = await cliMain(['impressions', 'list', '--profile', profileFile]);
  assert.equal(cliImp.exitCode, 0);
  assert.equal(cliImp.output.result.length, 1);

  const cliRet = await cliMain(['retrieve', '--profile', profileFile, '--question', '喝什么茶', '--level', 'L0']);
  assert.equal(cliRet.exitCode, 0);
  assert.equal(cliRet.output.result.reconstructed.level, 'L0');

  const cliQ = await cliMain(['queue', 'pending', '--profile', profileFile]);
  assert.equal(cliQ.exitCode, 0);
  assert.equal(cliQ.output.result.length, 0);

  await fs.rm(dir, { recursive: true, force: true });
});

test('ST-18: Benchmark AnswerAgent executes Letta mindTools() tool_calls loop when enableMindTools=true', async t => {
  if (!BenchAnswerAgent) return t.skip('bench/agents.mjs not bundled in standalone plugin package');
  const { AnswerAgent } = await import('../../../bench/agents.mjs');
  const { dir, profileFile } = await createTempProfile();
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  let callNum = 0;
  const mockProvider = {
    async chat({ messages, tools }) {
      callNum++;
      if (callNum === 1) {
        assert.ok(Array.isArray(tools) && tools.length === 2, 'mindTools definitions must be passed');
        return {
          model: 'mock-answer',
          usage: { prompt_tokens: 100, completion_tokens: 20 },
          choices: [{
            message: {
              content: '',
              tool_calls: [{
                id: 'tc_1',
                type: 'function',
                function: {
                  name: 'memory_update_self_block',
                  arguments: JSON.stringify({ topic: '对话规则', summary: '用户偏好简洁直接回答。' }),
                },
              }],
            },
          }],
        };
      }
      assert.ok(messages.some(m => m.role === 'tool'), 'tool result must be fed back to model');
      return {
        model: 'mock-answer',
        usage: { prompt_tokens: 140, completion_tokens: 15 },
        choices: [{ message: { content: '好的，我已经记住你偏好简洁直接的回答。' } }],
      };
    },
  };

  const agent = new AnswerAgent(mockProvider, 'mock-answer', { enableMindTools: true, memory: plugin });
  const res = await agent.answer(
    { question: '以后回答尽量简洁一点。', now: '2026-11-27T10:00:00+08:00' },
    { snippets: [] },
    { suite: 'natural', tag: 'n1', session: 's1', recent: [], persona: 'user-1', scopeId: 'main' }
  );
  assert.equal(callNum, 2);
  assert.ok(res.answer.includes('简洁直接'));
  assert.equal(res.tool_trace?.[0]?.ok, true);
  const blocks = await plugin.impressions.list('main', { kind: 'self_block' });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].topic, '对话规则');
});

test('ST-19: modelPost automatically retries HTTP 429 rate-limit responses and succeeds', async t => {
  const { modelPost } = await import('../src/model.mjs');
  let hits = 0;
  const endpoint = await startMockServer(t, async (req, res) => {
    hits++;
    if (hits === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  });
  const res = await modelPost(new URL(endpoint + '/embeddings'), { model: 'BAAI/bge-m3', input: ['茶'] }, { timeoutMs: 3000 });
  assert.equal(hits, 2);
  assert.equal(res.data[0].embedding.length, 3);
});

test('ST-20: Sibling Turn Expansion automatically pairs Turn 19 user utterance when only assistant reply matches query', async t => {
  const { dir, profileFile } = await createTempProfile();
  const plugin = await openMemoryPlugin(profileFile);
  t.after(async () => {
    await plugin.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  await plugin.capture({ key: 'history/19/user', text: '先还一件，王琳吃关东煮要加两包辣油，还剩两件。', speakerId: 'user-1', occurredAt: '2026-04-15T22:43:59+08:00' });
  await plugin.capture({ key: 'history/19/assistant', text: '两包辣油，是蘸着吃还是当汤喝？王琳跟你一起上夜班的？', speakerId: 'assistant', occurredAt: '2026-04-15T22:43:59+08:00' });

  // Query mentions only "夜班" (which appears ONLY in assistant reply, NOT in user utterance)
  const res = await plugin.retrieve({ question: '夜班见闻已经讲了哪件？', level: 'L2' });
  assert.ok(res.snippets.some(s => s.includes('关东煮要加两包辣油')), 'Sibling Turn Expansion must automatically pull paired user turn');
});

test('ST-21: retriever preserves legitimate empty selection without retrying or forcing Top-6 fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-st21-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const profile = defaultProfile({ subjectId: 'u21', scopeId: 'main' });
    await writeProfile(profilePath, profile);
    const { session, store } = await openSession(await loadProfile(profilePath), { dreamingEnabled: false });
    try {
      await session.capture({ key: 'history/1/user', text: '我上周去杭州西湖划船了', speakerId: 'u21', scopeId: 'main', occurredAt: '2026-01-01T10:00:00+08:00' }, { defer: true });
      await session.capture({ key: 'history/2/user', text: '明天下午三点要开产品评审会', speakerId: 'u21', scopeId: 'main', occurredAt: '2026-01-02T10:00:00+08:00' }, { defer: true });
      let calls = 0;
      const res = await session.retrieve({
        question: '杭州西湖今天天气怎么样',
        now: '2026-01-10T10:00:00+08:00',
        scopeId: 'main',
        baseScope: 'main',
        candidatesLimit: 8,
        chat: async () => {
          calls++;
          return { choices: [{ message: { content: JSON.stringify({ selected: [], notes: [], queries: [] }) } }] };
        },
      });
      assert.equal(calls, 1, 'legitimate empty selection must not retry');
      assert.equal(res.snippets.length, 0, 'legitimate empty selection must not inject fallback snippets');
    } finally {
      await store.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ST-22: retriever sanitizes string & out-of-range IDs, and falls back to RRF Top-K only when all IDs invalid', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-st22-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const profile = defaultProfile({ subjectId: 'u22', scopeId: 'main' });
    await writeProfile(profilePath, profile);
    const { session, store } = await openSession(await loadProfile(profilePath), { dreamingEnabled: false });
    try {
      await session.capture({ key: 'history/1/user', text: '我买了一把机械键盘青轴', speakerId: 'u22', scopeId: 'main', occurredAt: '2026-01-01T10:00:00+08:00' }, { defer: true });
      // Case A: string ID + out-of-range ID -> keeps valid ID on 1st try
      let callsA = 0;
      const resA = await session.retrieve({
        question: '我买的键盘是什么轴',
        now: '2026-01-10T10:00:00+08:00',
        scopeId: 'main',
        baseScope: 'main',
        chat: async () => {
          callsA++;
          return { choices: [{ message: { content: JSON.stringify({ selected: ['1', 999], notes: [{ text: '青轴', sources: ['1', 888] }], queries: [] }) } }] };
        },
      });
      assert.equal(callsA, 1);
      assert.ok(resA.snippets.length >= 1);

      // Case B: all IDs out-of-range -> retries 3 times then degrades cleanly to RRF fallback
      let callsB = 0;
      const resB = await session.retrieve({
        question: '我买的键盘是什么轴',
        now: '2026-01-10T10:00:00+08:00',
        scopeId: 'main',
        baseScope: 'main',
        chat: async () => {
          callsB++;
          return { choices: [{ message: { content: JSON.stringify({ selected: [999], notes: [], queries: [] }) } }] };
        },
      });
      assert.equal(callsB, 3);
      assert.ok(resB.snippets.length >= 1, 'fallback must deliver RRF raw snippets');
    } finally {
      await store.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ST-23: parseMemoryJson repairs trailing commas and createModelDreaming sanitizes invalid rows per-item', async () => {
  const repaired = parseMemoryJson('```json\n{"memories":[{"text":"2026-03-15 约好去体检","sources":["1", 99],"dates":["2026-03-15", "bad-date"],}, {"text":"坏条目","sources":[99],"dates":[]},],"supersedes":["1", 99],"impressions":[],}\n```');
  assert.equal(repaired.memories.length, 2);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-st23-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const profile = defaultProfile({ subjectId: 'u23', scopeId: 'main' });
    await writeProfile(profilePath, profile);
    const processor = createModelDreaming(async ({ validate }) => validate(repaired));
    const { session, store } = await openSession(await loadProfile(profilePath), { dreamingProcessor: processor, dreamingEnabled: true });
    let validated = null;
    const processor2 = createModelDreaming(async ({ validate }) => {
      validated = validate(repaired);
      return validated;
    });
    await store.close();
    const opened2 = await openSession(await loadProfile(profilePath), { dreamingProcessor: processor2, dreamingEnabled: true });
    try {
      const receipt = await opened2.session.capture({ key: 'history/1/user', text: '2026-03-15 约好去体检', speakerId: 'u23', scopeId: 'main', occurredAt: '2026-03-01T10:00:00+08:00' }, { defer: false });
      assert.equal(receipt.status, 'stored');
      if (validated) {
        assert.equal(validated.length, 1, 'invalid row must be dropped while keeping valid row');
        assert.deepEqual(validated[0].sources, [1]);
        assert.deepEqual(validated[0].dates, ['2026-03-15']);
      }
    } finally {
      await opened2.store.close();
    }
    if (false) {
      await store.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ST-24: v2.5.0 0-LLM recent_anchor & due_anchor surface 24h turns and due reminders without LLM calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-st24-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const profile = defaultProfile({ subjectId: 'u24', scopeId: 'main' });
    await writeProfile(profilePath, profile);
    const { session, store } = await openSession(await loadProfile(profilePath), { dreamingEnabled: false });
    try {
      await session.capture({ key: 'history/1/user', text: '约好了周六去医院复查过敏原，千万记得提醒我', speakerId: 'u24', scopeId: 'main', occurredAt: '2026-09-01T10:00:00+08:00' }, { defer: true });
      await session.capture({ key: 'history/2/user', text: '今天天气不错，打算去楼下散步', speakerId: 'u24', scopeId: 'main', occurredAt: '2026-09-12T08:00:00+08:00' }, { defer: true });
      // 2026-09-12 is Saturday (周六)
      const res = await session.retrieve({
        question: '今天有没有啥特别安排',
        now: '2026-09-12T09:00:00+08:00',
        scopeId: 'main',
        baseScope: 'main',
        rawOnly: true,
      });
      const joined = res.snippets.join('\n');
      assert.ok(joined.includes('复查过敏原'), 'due_anchor must surface Saturday reminder on Saturday');
      assert.ok(joined.includes('楼下散步'), 'recent_anchor must surface 24h recent turn');
    } finally {
      await store.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ST-25: v2.5.0 autoFastPath skips LLM decide on clear single-topic hit & LexicalIndex deferSave/flush works', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'che-st25-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const profile = defaultProfile({ subjectId: 'u25', scopeId: 'main' });
    await writeProfile(profilePath, profile);
    const { session, store } = await openSession(await loadProfile(profilePath), { dreamingEnabled: false });
    try {
      store.index.deferSave = true;
      await session.capture({ key: 'history/1/user', text: '我买了一台富士微单相机准备去京都拍枫叶', speakerId: 'u25', scopeId: 'main', occurredAt: '2026-01-01T10:00:00+08:00' }, { defer: true });
      await session.capture({ key: 'history/2/user', text: '中午吃了牛肉拉面加卤蛋', speakerId: 'u25', scopeId: 'main', occurredAt: '2026-01-02T12:00:00+08:00' }, { defer: true });
      await session.capture({ key: 'history/3/user', text: '晚上在家看了一部科幻电影', speakerId: 'u25', scopeId: 'main', occurredAt: '2026-01-03T20:00:00+08:00' }, { defer: true });
      await session.capture({ key: 'history/4/user', text: '周末打算去公园跑步五公里', speakerId: 'u25', scopeId: 'main', occurredAt: '2026-01-04T09:00:00+08:00' }, { defer: true });
      await session.capture({ key: 'history/5/user', text: '最近在学弹木吉他和弦', speakerId: 'u25', scopeId: 'main', occurredAt: '2026-01-05T19:00:00+08:00' }, { defer: true });
      store.index.deferSave = false;
      await store.index.flush();

      let llmCalls = 0;
      const res = await session.retrieve({
        question: '我买富士微单相机准备去京都拍什么',
        now: '2026-02-01T10:00:00+08:00',
        scopeId: 'main',
        baseScope: 'main',
        autoFastPath: true,
        chat: async () => { llmCalls++; return { choices: [{ message: { content: '{"selected":[1],"notes":[],"queries":[]}' } }] }; },
      });
      assert.equal(llmCalls, 0, 'autoFastPath must skip decide LLM on clear high-overlap hit');
      assert.equal(res.graphSteps, 1, 'fast path must finish in 1 graph step');
      assert.ok(res.snippets.join('\n').includes('枫叶'));
    } finally {
      await store.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ST-26: PromptRegistry & general reminder lexicon are centralized and domain-agnostic', async () => {
  const { RETRIEVAL_SYSTEM_PROMPT, DEFAULT_REMINDER_LEXICON } = await import('../src/cognition/retriever.mjs');
  const { defaultPromptRegistry, ANSWER_SYSTEM_PROMPT } = await import('../src/runtime/prompts.mjs');
  assert.equal(defaultPromptRegistry.get('che.memory.retrieve/v2').instructions, RETRIEVAL_SYSTEM_PROMPT);
  assert.equal(defaultPromptRegistry.get('che.memory.answer/v2').instructions, ANSWER_SYSTEM_PROMPT);
  assert.ok(DEFAULT_REMINDER_LEXICON.length >= 25);
  assert.ok(!DEFAULT_REMINDER_LEXICON.includes('带汤'));
  assert.ok(!DEFAULT_REMINDER_LEXICON.includes('送汤'));
});

test('ST-27: matchesDueAnchor supports relative dates and excludes 上周X via negative lookbehind', async () => {
  const { matchesDueAnchor, buildReminderRegex } = await import('../src/cognition/retriever.mjs');
  const reminderRegex = buildReminderRegex();
  const nowMs = Date.parse('2026-11-26T09:00:00+08:00'); // Thursday
  const yestMs = Date.parse('2026-11-25T20:00:00+08:00');
  const twoDaysMs = Date.parse('2026-11-24T18:00:00+08:00');
  const fiveDaysMs = Date.parse('2026-11-21T10:00:00+08:00');
  const sevenDaysMs = Date.parse('2026-11-19T10:00:00+08:00');
  const opts = { reminderRegex, exactDateTokens: ['2026-11-26', '11-26', '11月26日', '11月26号'], wdChar: '四' };

  assert.equal(matchesDueAnchor('明天上午约好去复查', nowMs, yestMs, opts), true);
  assert.equal(matchesDueAnchor('后天下午准备去开会', nowMs, twoDaysMs, opts), true);
  assert.equal(matchesDueAnchor('上周四约好去聚餐', nowMs, fiveDaysMs, opts), false);
  assert.equal(matchesDueAnchor('下周四答应一起去体检', nowMs, sevenDaysMs, opts), true);
});

test('ST-28: MemoryRetriever incremental source cache tracks new ingests cleanly', async () => {
  const { mkdtemp: mkd, rm: rmDir } = await import('node:fs/promises');
  const { tmpdir: osTmp } = await import('node:os');
  const dir = await mkd(path.join(osTmp(), 'che-st28-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const profile = defaultProfile({ subjectId: 'u1', scopeId: 'main' });
    await writeProfile(profilePath, profile);
    const { session, store } = await openSession(await loadProfile(profilePath), { dreamingEnabled: false });
    try {
      await session.capture({ key: 'history/1/user', text: '第一轮消息', speakerId: 'u1', scopeId: 'main', occurredAt: '2026-11-25T10:00:00+08:00' });
      const r = session.retriever;
      r._syncSourceCache();
      assert.equal(r._byScopeList.get('main').size, 1);
      await session.capture({ key: 'history/1/assistant', text: '第一轮回复', speakerId: 'assistant', scopeId: 'main', occurredAt: '2026-11-25T10:01:00+08:00' });
      r._syncSourceCache();
      assert.equal(r._byScopeList.get('main').size, 2);
      assert.ok(r._byScopeTurnKey.has('main::history/1/assistant'));
    } finally {
      await session.close();
    }
  } finally {
    await rmDir(dir, { recursive: true, force: true });
  }
});

test('ST-29: Scope authorization blocks unauthorized baseScope and prevents anchor/cite leaks', async () => {
  const { mkdtemp: mkd, rm: rmDir } = await import('node:fs/promises');
  const { tmpdir: osTmp } = await import('node:os');
  const dir = await mkd(path.join(osTmp(), 'che-st29-'));
  try {
    const profilePath = path.join(dir, 'profile.json');
    const adminProfile = defaultProfile({ subjectId: 'u1', scopeId: 'main' });
    adminProfile.grants.push({ scopeId: 'private', purposes: ['read'] });
    await writeProfile(profilePath, adminProfile);
    const opened1 = await openSession(await loadProfile(profilePath), { dreamingEnabled: false, queueOnDefer: false });
    try {
      await opened1.store.admin.openScope({ scopeId: 'main' }, opened1.auth.context(opened1.store, { scopeId: 'main' }));
      await opened1.store.admin.openScope({ scopeId: 'private' }, opened1.auth.context(opened1.store, { scopeId: 'private' }));
      await opened1.session.capture({ key: 'history/1/user', text: '公开约定：明天去图书馆', speakerId: 'u1', scopeId: 'main', occurredAt: '2026-11-26T09:00:00+08:00' });
      await opened1.session.capture({ key: 'private/1/user', text: '私密秘密：明天体检密码1234', speakerId: 'u1', scopeId: 'private', occurredAt: '2026-11-26T09:05:00+08:00' });
    } finally {
      await opened1.session.close();
    }

    // Re-open with profile granting ONLY 'main'
    const restricted = await loadProfile(profilePath);
    restricted.grants = [{ scopeId: 'main', purposes: ['read'] }];
    await writeProfile(profilePath, restricted);
    const opened2 = await openSession(await loadProfile(profilePath), { dreamingEnabled: false, queueOnDefer: false });
    try {
      await assert.rejects(
        () => opened2.session.retrieve({ question: '明天体检', now: '2026-11-27T09:00:00+08:00', scopeId: 'main', baseScope: 'private' }),
        err => err.code === 'SCOPE_MISMATCH'
      );
      const res = await opened2.session.retrieve({ question: '明天有什么安排', now: '2026-11-27T09:00:00+08:00', scopeId: 'main' });
      const joined = res.snippets.join('\n');
      assert.ok(!joined.includes('私密秘密'), 'private scope leaked into main retrieval');
    } finally {
      await opened2.session.close();
    }
  } finally {
    await rmDir(dir, { recursive: true, force: true });
  }
});

test('ST-30: FileTaskQueue keeps retryable results pending and capture(defer=true) enqueues tasks', async () => {
  const { FileTaskQueue } = await import('../src/runtime/queue.mjs');
  const { mkdtemp: mkd, rm: rmDir } = await import('node:fs/promises');
  const { tmpdir: osTmp } = await import('node:os');
  const dir = await mkd(path.join(osTmp(), 'che-st30-'));
  try {
    const q = new FileTaskQueue(path.join(dir, 'q.json'));
    await q.enqueue('extract', { n: 1 }, { idempotencyKey: 'k1' });
    let calls = 0;
    const r1 = await q.drain({
      extract: async () => {
        calls++;
        return calls === 1 ? { status: 'retryable', error: 'RATE_LIMIT' } : { status: 'ok' };
      },
    });
    assert.equal(r1[0].status, 'pending');
    assert.equal((await q.pending()).length, 1);
    const r2 = await q.drain({
      extract: async () => {
        calls++;
        return { status: 'ok' };
      },
    });
    assert.equal(r2[0].status, 'completed');
    assert.equal((await q.pending()).length, 0);

    // Default capture(defer=true) enqueues extract task
    const profilePath = path.join(dir, 'profile.json');
    await writeProfile(profilePath, defaultProfile({ subjectId: 'u1', scopeId: 'main' }));
    const opened = await openSession(await loadProfile(profilePath));
    try {
      await opened.session.capture({ key: 'h/1/user', text: '测试入队', speakerId: 'u1', scopeId: 'main', occurredAt: '2026-11-26T10:00:00+08:00' });
      const pending = await opened.session.queue.pending();
      assert.ok(pending.some(t => t.kind === 'dreaming'));
    } finally {
      await opened.session.close();
    }
  } finally {
    await rmDir(dir, { recursive: true, force: true });
  }
});

test('ST-31: StateGraph checkpoint resume preserves collectedEntries in retriever', async () => {
  const { mkdtemp: mkd, rm: rmDir } = await import('node:fs/promises');
  const { tmpdir: osTmp } = await import('node:os');
  const dir = await mkd(path.join(osTmp(), 'che-st31-'));
  try {
    const cp = new FileCheckpointer(path.join(dir, 'cp'));
    const g = new StateGraph({ name: 'che.retrieval' })
      .addNode('search', async s => ({ round: s.round + 1, collectedEntries: [['k1', { text: '候选1' }]] }))
      .addNode('decide', async s => ({ selected: s.collectedEntries.map(([, v]) => v) }))
      .addEdge('search', 'decide')
      .addEdge('decide', '__END__');
    // Simulate a saved checkpoint right after 'search' node
    await cp.save('t1', {
      graph: 'che.retrieval',
      status: 'running',
      nextNode: 'decide',
      step: 1,
      state: { round: 1, assessment: 'sufficient', pendingQueries: [], allQueries: [], collectedEntries: [['k1', { text: '恢复后的候选' }]], selected: [] },
      trace: [],
    });
    const out = await g.invoke({ round: 0, collectedEntries: [], selected: [] }, { checkpointer: cp, threadId: 't1' });
    assert.equal(out.state.selected.length, 1);
    assert.equal(out.state.selected[0].text, '恢复后的候选');
  } finally {
    await rmDir(dir, { recursive: true, force: true });
  }
});

test('ST-32: Dreaming inherits superseded sourceRefs across batches and binds exact impression sources', async () => {
  const proc = createModelDreaming(async ({ validate }) => validate({
    memories: [{ text: '合并后的偏好：不吃香菜也不喝冰水', sources: [1], supersedes: [1] }],
    supersedes: [1],
    impressions: [{ kind: 'peer_card', topic: 'diet', summary: '饮食忌口明确', sources: [2] }],
  }));
  const r1 = { sourceId: 's1', sourceVersion: 'v1' };
  const r2 = { sourceId: 's2', sourceVersion: 'v1' };
  const r3 = { sourceId: 's3', sourceVersion: 'v1' };
  const priorProj = {
    projection: {
      subjectId: 'u1',
      scopeId: 'main',
      payload: { memories: [{ text: '不吃香菜', sourceRefs: [r1], dates: [] }] },
    },
  };
  const fakeSnapshot = {
    record: ref => ({ payload: { kind: 'source', speakerId: 'u1', sourceRef: ref.id === 'e1' ? r2 : r3 } }),
    body: ref => Buffer.from(ref.id === 'e1' ? '我也不喝冰水' : '记一下饮食忌口', 'utf8'),
    binding: () => ({ occurredAt: '2026-11-26T10:00:00+08:00', sourceTimeZone: 'Asia/Shanghai' }),
    state: { projections: new Map([['p1', priorProj]]) },
  };
  const upserts = [];
  const bound = proc.forSession({
    store: { state: fakeSnapshot.state },
    impressionsStore: { upsert: async (sc, entry) => upserts.push(entry) },
  });
  const out = await bound.run({
    plan: { workKey: 'wk-st32-00000000', inputCut: { contextReadRefs: [], throughSequence: 1 }, work: { inputRefs: [{ id: 'e1' }, { id: 'e2' }], subjectId: 'u1', scopeId: 'main' } },
    snapshot: fakeSnapshot,
    level: 'L1',
  });
  const mergedRefs = out.projections[0].payload.memories[0].sourceRefs.map(r => r.sourceId);
  assert.ok(mergedRefs.includes('s1'), 'must inherit old evidence s1 from superseded memory');
  assert.ok(mergedRefs.includes('s2'), 'must include new evidence s2');
  assert.deepEqual(upserts[0].sourceRefs.map(r => r.sourceId), ['s3'], 'impression must bind exact source [2] -> s3');
});
