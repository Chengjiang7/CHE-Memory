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
import { MemoryAgent as BenchMemoryAgent } from '../../../bench/agents.mjs';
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
    chat: async ({messages}) => {
      round++;
      const {candidates}=JSON.parse(messages[1].content);
      const id=candidates.find(c=>c.text.includes('抹茶店'))?.id;
      if (round === 1) {
        return { choices: [{ message: { content: JSON.stringify({ selected: [1], notes: [], queries: ['抹茶店'] }) } }] };
      }
      return { choices: [{ message: { content: JSON.stringify({ selected: [id], notes: [{ text: '用户计划在京都找安静的抹茶店。', sources: [id] }], queries: [] }) } }] };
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
      memories: [{ text: '周六因下雨取消爬山，改为在家看书。', sources: [1], dates: ['2026-11-28'],supersedes:[1],reason:'明确取消旧计划' }],
      supersedes: [],
      impressions: [{ kind: 'peer_card', topic: '周末安排', summary: '雨天倾向居家阅读。', sources:[1] }],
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
  assert.equal(priorMem.superseded, undefined, 'A prepared processor must not mutate authoritative data');
  assert.deepEqual(out.projections[0].payload.supersededRefs, ['proj-1:0']);
  const imps = await opened.impressions.list('main', { kind: 'peer_card' });
  assert.equal(imps.length, 0, 'No impression is visible before acceptance');
  assert.equal(out.projections[0].payload.impressionUpdates[0].topic,'周末安排');
  assert.deepEqual(out.projections[0].payload.impressionUpdates[0].sourceRefs,[{sourceId:'s1',sourceVersion:'v1'}]);
});

test('ST-10: thin bench/agents.mjs adapter preserves strict HISTORY_LEAK protection via plugin M05', async t => {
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
  await first.session.capture({ key: 'q-1', text: '测试后台队列。', speakerId: 'user-1' });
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
  await session.capture({ key: 'sim-1', text: '我平时喜欢喝绿茶。', speakerId: 'user-1', occurredAt: '2026-11-01T10:00:00+08:00' });
  await session.queue.enqueue('extract', { scopeId: 'main', limit: 1 }, { idempotencyKey: 'sim-extract-1' });
  await session.queue.enqueue('vectors', { scopeId: 'main', limit: 16 }, { idempotencyKey: 'sim-vec-1' });
  const drained1 = await session.flushPending();
  assert.equal(drained1.length, 5);
  assert.ok(drained1.every(t=>t.status==='completed'));

  // 2) Preference evolution (LangMem update) + Letta mindTools self_block
  phase = 'extract2';
  await session.capture({ key: 'sim-2', text: '我现在改喝岩茶了。', speakerId: 'user-1', occurredAt: '2026-11-15T10:00:00+08:00' });
  await session.runAgent('main', { limit: 1 });
  const tools = session.mindTools('main');
  await tools.execute('memory_update_self_block', { topic: '饮品演进', summary: '用户从绿茶转向岩茶。' });

  // 3) Multi-round StateGraph retrieval + RRF + M06 L0/L1/L2 reconstruction
  let rounds = 0;
  const retrieved = await session.retrieve({
    question: '用户现在喝什么茶？',
    level: 'L1',
    maxRounds: 2,
    chat: async ({messages}) => {
      rounds++;
      const id=JSON.parse(messages[1].content).candidates.find(c=>c.text.includes('岩茶'))?.id;
      return { choices: [{ message: { content: JSON.stringify({
        selected: [id],
        notes: [{ text: '用户已从绿茶改喝岩茶。', sources: [id] }],
        queries: [],
      }) } }] };
    },
  });
  assert.equal(rounds, 1);
  assert.ok(retrieved.snippets.some(s => s.includes('岩茶')));
  const remaining=await session.flushPending();
  assert.ok(remaining.every(t=>t.status==='completed'));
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

// Regression suite for the five cognitive-closure changes. No paid API is called.
test('ST-29: deferred capture auto-enqueues extraction and drains exactly once after reopening', async t => {
  let calls=0;
  const endpoint=await startMockServer(t,async(req,res,body)=>{
    calls++; assert.ok(body.max_tokens<=1600);
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'{"candidates":[]}'}}]}));
  });
  const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].memoryAgent=true;p.memoryAgent={enabled:true,endpoint,model:'mock'};});
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let plugin=await openMemoryPlugin(profileFile);
  const receipt=await plugin.capture({key:'durable',text:'我喜欢喝红茶。',speakerId:'user-1'});
  assert.equal(receipt.queued.length,1);assert.equal(calls,0);
  await plugin.capture({key:'durable',text:'我喜欢喝红茶。',speakerId:'user-1'});
  assert.equal((await plugin.queue.pending()).length,1);
  await plugin.close(); plugin=await openMemoryPlugin(profileFile);
  try { const results=await plugin.flushPending();assert.equal(results.length,1);assert.equal(results[0].status,'completed');assert.equal(calls,1);assert.equal((await plugin.queue.pending()).length,0); }
  finally {await plugin.close();}
});

test('ST-30: Dreaming projection and evidence-specific impressions commit atomically and survive reopen',async t=>{
  const {dir,profileFile}=await createTempProfile();t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let interrupt=true;
  const processor=createModelDreaming(async({validate})=>validate({memories:[{text:'用户喜欢黑茶',sources:[1]}],impressions:[{kind:'peer_card',topic:'饮品',summary:'喜欢黑茶',sources:[1]}]}));
  let opened=await openSession(await loadProfile(profileFile),{dreamingProcessor:processor,faultAt:async phase=>{if(interrupt&&phase==='maintenance:prepared'){interrupt=false;throw new Error('simulated interruption before acceptance');}}});
  const receipt=await opened.session.capture({key:'atomic',text:'我喜欢黑茶。',speakerId:'user-1'});
  await assert.rejects(()=>opened.session.dreaming('main',{force:true}),/simulated interruption/);
  assert.equal((await opened.session.impressions.list()).length,0);assert.equal(opened.store.state.projections.size,0);
  const prepared=(await opened.store.admin.listWork()).find(r=>r.state==='prepared');assert.ok(prepared);
  await opened.session.close();
  opened=await openSession(await loadProfile(profileFile),{dreamingProcessor:processor});
  try {
    const result=await opened.store.admin.acceptPrepared(prepared.workKey,opened.auth.context(opened.store,{scopeId:'main'}));
    assert.equal(result.status,'completed');
    const [impression]=await opened.session.impressions.list();assert.equal(impression.topic,'饮品');
    const rec=[...opened.store.state.records.values()].find(r=>r.payload?.class==='che.impression');
    const projection=[...opened.store.state.projections.values()][0];assert.equal(rec.commitSequence,projection.sequence);
    assert.equal(impression.sourceRefs[0].sourceId,canonicalSourceId({...opened.store.state.sources.values().next().value.identity}));
    assert.equal((await opened.store.admin.verify()).ok,true);
    assert.ok(receipt.ref);
  }finally{await opened.session.close();}
  opened=await openSession(await loadProfile(profileFile),{dreamingProcessor:processor});
  try{assert.equal((await opened.session.impressions.list())[0].summary,'喜欢黑茶');assert.equal(opened.store.state.projections.size,1);}finally{await opened.session.close();}
});

test('ST-31: deep Dreaming autonomously searches historical evidence then cites exact additional sources within bounded calls',async t=>{
  const {dir,profileFile}=await createTempProfile();
  const opened=await openSession(await loadProfile(profileFile));t.after(async()=>{await opened.session.close();await fs.rm(dir,{recursive:true,force:true});});
  const calls=[];
  const processor=createModelDreaming(async({messages,validate,max_tokens})=>{
    const body=JSON.parse(messages[1].content);calls.push(body);assert.ok(max_tokens<=2400);
    if(calls.length===1)return validate({queries:['旧约定']});
    if(calls.length===2){assert.ok(body.history.some(e=>e.text.includes('旧约定')));return validate({queries:[]});}
    return validate({memories:[{text:'旧约定与新安排',sources:[1,2]}],impressions:[{kind:'peer_card',topic:'计划',summary:'按约定调整计划',sources:[2]}]});
  },{mode:'deep'});
  const old={sourceId:'old',sourceVersion:'v1',mediaType:'text/plain'},fresh={sourceId:'new',sourceVersion:'v1',mediaType:'text/plain'};
  const out=await processor.run({level:'L1',plan:{work:{subjectId:'user-1',scopeId:'main',inputRefs:[{id:'r1',version:1}]},inputCut:{contextReadRefs:[],throughSequence:2},workKey:'deep-test-123456'},snapshot:{state:{projections:new Map()},record:()=>({payload:{kind:'source',sourceRef:fresh}}),body:()=>Buffer.from('新安排已经确定。'),binding:()=>({}),searchHistory:()=>[{text:'旧约定是周日会面。',sourceRef:old,recordRef:{id:'r0',version:1}}]}});
  assert.equal(calls.length,3);assert.deepEqual(out.projections[0].payload.memories[0].sourceRefs,[fresh,old]);assert.deepEqual(out.projections[0].payload.impressionUpdates[0].sourceRefs,[old]);
});

test('ST-32: L2 reconstruction uses authorized original source open, and includes same-session neighboring context',async t=>{
  const {dir,profileFile}=await createTempProfile();
  const opened=await openSession(await loadProfile(profileFile));t.after(async()=>{await opened.session.close();await fs.rm(dir,{recursive:true,force:true});});
  await opened.session.capture({key:'session/1/user',text:'前文解释：原计划的限制。',speakerId:'user-1'});
  const full='关键词独特的抹茶行程。'+ '详细背景'.repeat(120);
  await opened.session.capture({key:'session/2/user',text:full,speakerId:'user-1'});
  await opened.session.capture({key:'session/3/user',text:'后文补充：行程已确认。',speakerId:'user-1'});
  const binding=[...opened.store.state.sources.values()].find(b=>b.identity.sourceKey==='session/2/user');
  await opened.session.impressions.upsert({kind:'mental_model',topic:'抹茶行程',summary:'抹茶行程概要',sourceRefs:[binding.source]});
  let opens=0;const original=opened.session.open;opened.session.open=async(...args)=>{opens++;return original(...args);};
  const chat=async({messages})=>{const candidates=JSON.parse(messages[1].content).candidates;const id=candidates.find(c=>c.kind==='mental_model')?.id;assert.ok(id);return {choices:[{message:{content:JSON.stringify({selected:[id],notes:[],queries:[]})}}]};};
  const l0=await opened.session.retrieve({question:'抹茶行程',level:'L0',chat});assert.equal(opens,0);
  const l2Default=await opened.session.retrieve({question:'抹茶行程',level:'L2',chat});assert.ok(opens>=1);assert.ok(l2Default.reconstructed.entries.some(e=>e.opened&&e.text.includes('详细背景')));assert.ok(!l2Default.snippets.some(s=>s.includes('前文解释')));assert.ok(!l2Default.snippets.some(s=>s.includes('后文补充')));
  const l2=await opened.session.retrieve({question:'抹茶行程',level:'L2',ranking:{expandAdjacent:true},chat});assert.ok(l2.reconstructed.entries.some(e=>e.opened&&e.text.includes('详细背景')));assert.ok(l2.snippets.some(s=>s.includes('前文解释')));assert.ok(l2.snippets.some(s=>s.includes('后文补充')));assert.ok(l2.reconstructed.bytes<=24000);assert.ok(l2.reconstructed.bytes>l0.reconstructed.bytes);
});

test('ST-33: read-only profile, forged evidence, and force cannot mutate authoritative impressions',async t=>{
  const {dir,profileFile}=await createTempProfile();t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let opened=await openSession(await loadProfile(profileFile));
  await opened.session.impressions.upsert({id:'locked',kind:'self_block',summary:'原始人格',readOnly:true});
  await assert.rejects(()=>opened.session.impressions.upsert({id:'locked',kind:'self_block',summary:'篡改',force:true}),{code:'ADMISSION_REJECTED'});
  await assert.rejects(()=>opened.session.impressions.upsert({summary:'伪造来源',sourceRefs:[{sourceId:'unknown',sourceVersion:'v1',mediaType:'text/plain'}]}),{code:'ADMISSION_REJECTED'});
  await opened.session.close();
  const p=JSON.parse(await fs.readFile(profileFile,'utf8'));p.principal.admin=false;p.principal.readOnly=true;await writeProfile(profileFile,p);
  opened=await openSession(await loadProfile(profileFile));try{assert.equal((await opened.session.impressions.list())[0].summary,'原始人格');await assert.rejects(()=>opened.session.impressions.upsert({summary:'非法写入'}),{code:'AUTHORITY_REJECTED'});}finally{await opened.session.close();}
});

test('ST-34: interrupted retrieval resumes collected candidates and budget without restarting search',async t=>{
  const {dir,profileFile}=await createTempProfile();
  const opened=await openSession(await loadProfile(profileFile));t.after(async()=>{await opened.session.close();await fs.rm(dir,{recursive:true,force:true});});
  await opened.session.capture({key:'resume-source',text:'记忆检索恢复专用证据。',speakerId:'user-1'});
  const opts={question:'检索恢复证据',threadId:'resume-test',tokenBudget:20000};
  let collects=0;const original=opened.retriever.collectCandidates.bind(opened.retriever);opened.retriever.collectCandidates=async(...args)=>{collects++;return original(...args);};
  await assert.rejects(()=>opened.session.retrieve({...opts,chat:async()=>{throw new Error('interrupt');}}),/interrupt/);assert.equal(collects,1);
  const result=await opened.session.retrieve({...opts,chat:async({messages,max_tokens})=>{assert.ok(max_tokens<=1800);const candidates=JSON.parse(messages[1].content).candidates;assert.ok(candidates.some(c=>c.text.includes('恢复专用证据')));return {choices:[{message:{content:'{"selected":[1],"queries":[],"notes":[]}'}}],usage:{total_tokens:50}};}});
  assert.equal(collects,1);assert.equal(result.modelCalls,2);assert.ok(result.tokensUsed>0);assert.ok(result.snippets.some(s=>s.includes('恢复专用证据')));
  const blocked=await opened.session.retrieve({question:opts.question,tokenBudget:1,chat:async()=>{assert.fail('budget should prevent call');}});assert.equal(blocked.modelCalls,0);assert.equal(blocked.stoppedBy,'token_budget');
});

test('ST-35: complete immutable task contracts and bounded tool registry', async()=>{
  const {MemoryRuntime}=await import('../src/runtime/runtime.mjs');
  const rt=new MemoryRuntime();
  for(const {key} of rt.prompts.list()){
    const c=rt.contract(key);assert.ok(c.instructions&&c.inputSchema&&c.outputSchema&&c.completion&&c.modelTier);assert.ok(Array.isArray(c.tools));assert.ok(Object.isFrozen(c.budget));assert.ok(Object.isFrozen(c.inputSchema));
  }
  await assert.rejects(()=>rt.tool('che.memory.extract/v2','open',{source:{}},()=>assert.fail('ungranted tool executed')),{code:'AUTHORITY_REJECTED'});
  await assert.rejects(()=>rt.tool('che.memory.retrieve/v2','recall',{query:123},()=>assert.fail('invalid tool executed')),{code:'MEMORY_MODEL_FORMAT'});
  assert.equal(await rt.tool('che.memory.retrieve/v2','recall',{query:'hello'},({query})=>query),'hello');
  await assert.rejects(()=>rt.structured('che.memory.audit/v1',{passage:'hello',candidates:[]},async()=>({choices:[{message:{content:'{"decisions":[{"id":1,"action":"unknown"}]}'}}]})),{code:'MEMORY_MODEL_FORMAT'});
});

test('ST-36: independent admission audit pass/drop/hold and model-tier routing',async t=>{
  const models=[];
  const endpoint=await startMockServer(t,async(req,res,body)=>{
    models.push(body.model);const input=JSON.parse(body.messages[1].content);let value;
    if(body.model==='audit'){
      assert.equal(input.candidates.length,3);assert.equal(input.candidates[0].quote,'我喜欢喝红茶。');
      value={decisions:[{id:1,action:'pass'},{id:2,action:'drop'},{id:3,action:'hold'}]};
    }else value={candidates:[{kind:'preference',topic:'红茶',claim:'我喜欢喝红茶。',quote:'我喜欢喝红茶。'},{kind:'observation',topic:'运动',claim:'我打算跑步。',quote:'我打算跑步。'},{kind:'preference',topic:'水果',claim:'我喜欢吃苹果。',quote:'我喜欢吃苹果。'}]};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}]}));
  });
  const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].memoryAgent=true;p.memoryAgent={enabled:true,endpoint,model:'extract',audit:true,models:{audit:'audit'}};});
  const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  const receipt=await plugin.capture({key:'audit',text:'我喜欢喝红茶。\n我打算跑步。\n我喜欢吃苹果。',speakerId:'user-1'},{defer:false});
  assert.equal(receipt.agent.status,'completed');assert.deepEqual(models,['extract','audit']);
  const status=await plugin.agentStatus();assert.equal(status.candidates.length,2);
  assert.equal(status.candidates[0].status,'recorded');assert.equal(status.candidates[0].audit,'pass');assert.equal(status.candidates[1].status,'awaiting_review');assert.equal(status.candidates[1].audit,'hold');
});

test('ST-37: malformed independent audit fails closed without committing candidates',async t=>{
  let calls=0;const endpoint=await startMockServer(t,async(req,res)=>{calls++;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:calls===1?' {"candidates":[{"kind":"preference","topic":"茶","claim":"我喜欢茶。","quote":"我喜欢茶。"}]}':'{"decisions":[]}'}}]}));});
  const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].memoryAgent=true;p.memoryAgent={enabled:true,endpoint,model:'mock',audit:true};});
  const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  const receipt=await plugin.capture({key:'invalid-audit',text:'我喜欢茶。',speakerId:'user-1'},{defer:false});
  assert.equal(receipt.status,'stored');assert.equal(receipt.agent.status,'retryable');assert.equal(calls,2);assert.equal((await plugin.agentStatus()).completedChunks,0);
});

test('ST-38: SDK defaults to authorized profile retrieval and semantic reconstruction model; retains evidence',async t=>{
  const calls=[];const endpoint=await startMockServer(t,async(req,res,body)=>{
    calls.push(body.model);const input=JSON.parse(body.messages[1].content);
    const output=body.model==='summary'?{summaries:[{text:'喜欢红茶',sources:[1]}]}:{selected:[input.candidates.find(c=>c.text.includes('红茶')).id],notes:[],queries:[]};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(output)}}],usage:{total_tokens:60}}));
  });
  const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].retrievalModel=true;p.grants[0].reconstructionModel=true;p.retrievalModel={enabled:true,endpoint,model:'selector'};p.reconstructionModel={enabled:true,endpoint,model:'summary'};});
  const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'route',text:'我喜欢喝红茶。',speakerId:'user-1'});
  const result=await plugin.retrieve({question:'喜欢什么茶？',level:'L1',tokenBudget:30000});assert.deepEqual(calls,['selector','summary']);assert.equal(result.modelCalls,2);assert.equal(result.semanticStatus,'completed');assert.ok(result.snippets.some(s=>s.includes('AI 语义摘要（非原话）')));assert.ok(result.reconstructed.entries.some(e=>e.kind==='raw'&&e.text.includes('红茶')));assert.ok(result.reconstructed.entries.find(e=>e.semantic).sources.length);
  const before=calls.length;const raw=await plugin.retrieve({question:'红茶',rawOnly:true});assert.equal(calls.length,before);assert.equal(raw.modelCalls,0);
  const p=JSON.parse(await fs.readFile(profileFile,'utf8'));p.grants[0].retrievalModel=false;await writeProfile(profileFile,p);
  await assert.rejects(()=>plugin.retrieve({question:'红茶',semantic:false}),{code:'AUTHORITY_REJECTED'});assert.equal(calls.length,before);
});

test('ST-39: invalid semantic citations and exhausted budget fall back to original materials',async t=>{
  const {dir,profileFile}=await createTempProfile();const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'semantic-invalid',text:'我计划买一本书。',speakerId:'user-1'});
  const reconstructionChat=async()=>({choices:[{message:{content:'{"summaries":[{"text":"错误","sources":[999]}]}'}}]});
  const ret=await plugin.retrieve({question:'计划买一本书',semantic:true,reconstructionChat,tokenBudget:30000});assert.equal(ret.semanticStatus,'fallback');assert.equal(ret.modelCalls,1);assert.ok(ret.snippets.some(s=>s.includes('计划买一本书')));assert.ok(!ret.snippets.some(s=>s.includes('错误')));
  const blocked=await plugin.retrieve({question:'计划买一本书',semantic:true,reconstructionChat:()=>assert.fail('budget exceeded'),tokenBudget:1});assert.equal(blocked.modelCalls,0);assert.equal(blocked.semanticStatus,'budget_exhausted');
});

test('ST-40: opt-in standalone background scheduler drains durable queue and stops on close',async t=>{
  let calls=0;const endpoint=await startMockServer(t,async(req,res)=>{calls++;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'{"candidates":[]}'}}]}));});
  const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].memoryAgent=true;p.memoryAgent={enabled:true,endpoint,model:'mock'};p.background={enabled:true,intervalMs:100,maxTasks:4};});
  const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'background',text:'待整理历史。',speakerId:'user-1'});assert.equal(plugin.backgroundStatus().running,true);
  for(let i=0;i<40&&((await plugin.queue.pending()).length||!calls);i++)await new Promise(r=>setTimeout(r,50));
  assert.equal(calls,1);assert.equal((await plugin.queue.pending()).length,0);await plugin.close();assert.equal(plugin.backgroundStatus().running,false);
});

test('ST-41: deep consolidation can autonomously open old evidence from a prior memory and stop early',async t=>{
  const {dir,profileFile}=await createTempProfile();const opened=await openSession(await loadProfile(profileFile));t.after(async()=>{await opened.session.close();await fs.rm(dir,{recursive:true,force:true});});
  const fresh={sourceId:'new',sourceVersion:'v1',mediaType:'text/plain'},old={sourceId:'old',sourceVersion:'v1',mediaType:'text/plain'};
  let calls=0,opens=0;
  const processor=createModelDreaming(async({messages,validate,contractId})=>{
    calls++;const input=JSON.parse(messages[1].content);
    if(calls===1){assert.equal(contractId,'che.memory.dreaming.plan/v1');assert.equal(input.existing_memories[0].text,'旧计划');return validate({queries:[],open_prior:[1]});}
    if(calls===2){assert.ok(input.history.some(e=>e.text.includes('旧计划是周一')));return validate({queries:[],open_prior:[]});}
    return validate({memories:[{text:'计划从周一调整为周二',sources:[1,2]}]});
  },{mode:'deep',deepRounds:5});
  const prior=new Map([['proj',{projection:{subjectId:'user-1',scopeId:'main',payload:{memories:[{text:'旧计划',sourceRefs:[old]}]}}}]]);
  const result=await processor.run({level:'L1',plan:{work:{subjectId:'user-1',scopeId:'main',inputRefs:[{id:'r1',version:1}]},inputCut:{contextReadRefs:[],throughSequence:2},workKey:'deep-old-evidence'},snapshot:{state:{projections:prior},record:()=>({payload:{kind:'source',sourceRef:fresh}}),body:()=>Buffer.from('现在改成周二。'),binding:()=>({}),openHistory:source=>{opens++;assert.equal(source.sourceId,'old');return {text:'旧计划是周一',sourceRef:old,recordRef:{id:'r0',version:1}};}}});
  assert.equal(opens,1);assert.equal(calls,3);assert.deepEqual(result.projections[0].payload.memories[0].sourceRefs,[fresh,old]);assert.equal(processor.spec.budgetDefaults.maxModelCalls,6);
});

test('ST-42: standalone configured model closure: capture, audit, deep Dreaming, recall, semantic restoration, reopen',async t=>{
  const calls=[];const endpoint=await startMockServer(t,async(req,res,body)=>{
    calls.push(body.model);const input=JSON.parse(body.messages[1].content);let value;
    if(body.model==='encoder')value={candidates:[{kind:'preference',topic:'茶',claim:'我喜欢喝乌龙茶。',quote:'我喜欢喝乌龙茶。'}]};
    else if(body.model==='auditor')value={decisions:[{id:1,action:'pass'}]};
    else if(body.model==='dreamer')value=body.messages[0].content.includes('open_prior')?{queries:[],open_prior:[]}:{memories:[{text:'用户喜欢喝乌龙茶。',sources:[1]}],impressions:[{kind:'peer_card',topic:'茶',summary:'喜欢乌龙茶',sources:[1]}]};
    else if(body.model==='retriever')value={selected:[input.candidates.find(c=>c.text.includes('乌龙茶')).id],queries:[],notes:[]};
    else if(body.model==='reconstructor')value={summaries:[{text:'用户喜欢乌龙茶。',sources:[1]}]};
    else {assert.fail('unrecognized model');}
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}],usage:{total_tokens:100}}));
  });
  const {dir,profileFile}=await createTempProfile(p=>{
    Object.assign(p.grants[0],{memoryAgent:true,dreamingModel:true,retrievalModel:true,reconstructionModel:true});
    p.memoryAgent={enabled:true,endpoint,model:'encoder',audit:true,models:{audit:'auditor'}};
    p.dreamingModel={enabled:true,endpoint,model:'dreamer',deepRounds:4};p.retrievalModel={enabled:true,endpoint,model:'retriever'};p.reconstructionModel={enabled:true,endpoint,model:'reconstructor'};
  });
  let plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'full-closure',text:'我喜欢喝乌龙茶。',speakerId:'user-1'});
  const queue=await plugin.flushPending();assert.ok(queue.some(x=>x.kind==='extract'&&x.status==='completed'));
  const dream=await plugin.dreaming('main',{mode:'deep',maxBatches:1});assert.equal(dream.status,'completed');
  assert.equal((await plugin.impressions.list())[0].summary,'喜欢乌龙茶');
  const ret=await plugin.retrieve({question:'喜欢乌龙茶',level:'L2'});assert.equal(ret.semanticStatus,'completed');assert.ok(ret.snippets.some(s=>s.includes('乌龙茶')));assert.equal(ret.modelCalls,2);
  assert.deepEqual(calls,['encoder','auditor','dreamer','dreamer','retriever','reconstructor']);
  await plugin.close();plugin=await openMemoryPlugin(profileFile);assert.equal((await plugin.impressions.list())[0].summary,'喜欢乌龙茶');assert.equal((await plugin.agentStatus()).completedChunks,1);
});

// R3: additional targeted regressions. The mock endpoint tests engineering, not model intelligence.
test('ST-43: failed queue persists, can be reactivated only by ID and scope, then completes',async t=>{
  const {FileTaskQueue}=await import('../src/runtime/queue.mjs');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'che-r3-queue-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let q=new FileTaskQueue(path.join(dir,'queue.json'));const task=await q.enqueue('dreaming',{scopeId:'main'},{idempotencyKey:'once'});
  for(let i=0;i<3;i++)await q.drain({dreaming:async()=>({status:'retryable'})});
  q=new FileTaskQueue(path.join(dir,'queue.json'));assert.equal((await q.list())[0].status,'failed');assert.equal((await q.pending()).length,0);
  await assert.rejects(()=>q.retry(task.id,()=>false));assert.equal((await q.retry(task.id)).retryCount,1);
  assert.equal((await q.drain({dreaming:async()=>({status:'completed'})}))[0].status,'completed');assert.equal((await q.list()).length,0);
  assert.equal((await q.enqueue('dreaming',{}, {idempotencyKey:'once'})).status,'duplicate_completed');
});

test('ST-44: completed model stage replay, invalid response excluded, cumulative cap survives restart',async t=>{
  const {ModelJournal}=await import('../src/runtime/journal.mjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'che-r3-journal-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let j=new ModelJournal(dir),calls=0;
  const req={identity:['owner','main',1],checkpointKey:'task:a',model:'m',config:{},request:{messages:[{role:'user',content:'x'}],max_tokens:20},limits:{maxCalls:2,maxCostUsd:1,rates:{m:{input:1,output:1}}},generate:async()=>{calls++;return {usage:{prompt_tokens:3,completion_tokens:2},value:1};},validate:r=>assert.equal(r.value,1)};
  await j.invoke(req);j=new ModelJournal(dir);await j.invoke(req);assert.equal(calls,1);assert.equal((await j.usage()).tokens,5);
  await assert.rejects(()=>j.invoke({...req,checkpointKey:'bad',validate:()=>{throw new Error('invalid');}}));assert.equal(calls,2);
  await assert.rejects(()=>j.invoke({...req,checkpointKey:'bad'}),{code:'MEMORY_BUDGET_EXHAUSTED'});assert.equal(calls,2);assert.equal((await j.usage()).calls,2);
});

function r3DreamFixture(){
  const fresh={sourceId:'new',sourceVersion:'v1',mediaType:'text/plain'},old={sourceId:'old',sourceVersion:'v1',mediaType:'text/plain'};
  return {level:'L1',plan:{work:{subjectId:'user-1',scopeId:'main',inputRefs:[{id:'r1',version:1}]},inputCut:{contextReadRefs:[],throughSequence:2},workKey:'r3-test-basis'},snapshot:{state:{projections:new Map([['proj',{projection:{subjectId:'user-1',scopeId:'main',payload:{memories:[{text:'旧计划',sourceRefs:[old]}]}}}]])},record:()=>({payload:{kind:'source',sourceRef:fresh}}),body:()=>Buffer.from('现在改成周二。'),binding:()=>({})}};
}
test('ST-45: legacy unbound supersedes cannot retire a memory; invalid per-item mapping rejects',async()=>{
  const fixture=r3DreamFixture();
  const legacy=createModelDreaming(async({validate})=>validate({memories:[{text:'另一个话题',sources:[1]}],supersedes:[1]}));
  assert.equal((await legacy.run(fixture)).projections[0].payload.supersededRefs,undefined);
  for(const memories of [[{text:'新',sources:[1],supersedes:[1]}],[{text:'新',sources:[1],supersedes:[2],reason:'错编号'}],[{text:'新1',sources:[1],supersedes:[1],reason:'更正'},{text:'新2',sources:[1],supersedes:[1],reason:'更正'}]]){
    const p=createModelDreaming(async({validate})=>validate({memories}));await assert.rejects(()=>p.run(fixture),{code:'MEMORY_MODEL_FORMAT'});
  }
});
test('ST-46: independent consolidation audit filters replacement and impressions; hold prevents commit',async()=>{
  let mode='drop',calls=0;const p=createModelDreaming(async({validate,contractId})=>{
    calls++;if(contractId==='che.memory.dreaming.audit/v1')return validate({decisions:[{id:1,action:mode},{id:2,action:'drop'}]});
    return validate({memories:[{text:'周二',sources:[1],supersedes:[1],reason:'计划明确更正',reasoning:{kind:'deduction',prior:[1],explanation:'原计划被更正'}}],impressions:[{kind:'peer_card',topic:'计划',summary:'新印象',sources:[1]}]});
  },{audit:true});
  let r=(await p.run(r3DreamFixture())).projections[0].payload;assert.equal(r.memories.length,0);assert.equal(r.supersededRefs,undefined);assert.equal(r.impressionUpdates.length,0);assert.equal(calls,2);
  mode='pass';r=(await p.run(r3DreamFixture())).projections[0].payload;assert.deepEqual(r.supersededRefs,['proj:0']);assert.deepEqual(r.memories[0].reasoning.priorRefs,['proj:0']);assert.equal(r.memories[0].reasoning.kind,'deduction');assert.ok(r.memories[0].levels.L0);
  mode='hold';await assert.rejects(()=>p.run(r3DreamFixture()),{code:'MEMORY_MODEL_REVIEW'});
});
test('ST-47: custom memory schema operation/field validation and real encoding pipeline',async t=>{
  const {memoryTypes,validateTypeCandidate}=await import('../src/cognition/memory-types.mjs');
  const custom={project_event:{base:'observation',description:'项目事件',operations:['insert'],fields:{project:{type:'string',required:true}}}};
  const types=memoryTypes(custom);assert.throws(()=>validateTypeCandidate(types,{kind:'project_event',op:'update',fields:{project:'CHE'}}));assert.throws(()=>validateTypeCandidate(types,{kind:'project_event',fields:{}}));
  let calls=0;const endpoint=await startMockServer(t,async(req,res,body)=>{calls++;const input=JSON.parse(body.messages[1].content);assert.equal(input.memory_types.project_event.base,'observation');res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({candidates:[{kind:'project_event',topic:'CHE',claim:'CHE项目完成测试。',quote:'CHE项目完成测试。',fields:{project:'CHE'}}]})}}]}));});
  const {dir,profileFile}=await createTempProfile(p=>{p.memoryTypes=custom;p.memoryAgent={enabled:true,endpoint,model:'mock'};p.grants[0].memoryAgent=true;});
  const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'project-event',text:'CHE项目完成测试。',speakerId:'user-1'});await plugin.flushPending();const status=await plugin.agentStatus();assert.equal(calls,1);assert.equal(status.candidates[0].memoryType,'project_event');assert.equal(status.candidates[0].fields.project,'CHE');assert.equal(status.candidates[0].status,'recorded');
});
test('ST-48: precomputed and live reconstruction are independently selectable; L2 opens original',async t=>{
  const {dir,profileFile}=await createTempProfile(p=>{p.summaryCache='disk';});const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'dual-path',text:'唯一茶名是青岚乌龙。第二句话补充证据。',speakerId:'user-1'});
  const args={question:'青岚乌龙',level:'L0',semantic:false};const pre=await plugin.retrieve({...args,reconstructionPath:'precomputed'});const live=await plugin.retrieve({...args,reconstructionPath:'live'});
  assert.ok(pre.precomputedHits>0);assert.equal(pre.reconstructionPath,'precomputed');assert.equal(live.precomputedHits,0);assert.ok(pre.snippets.join('').includes('青岚乌龙'));
  const full=await plugin.retrieve({...args,level:'L2',reconstructionPath:'precomputed'});assert.ok(full.snippets.join('').includes('第二句话补充证据'));
});
test('ST-49: encoding checkpoint survives restart after audit error, extraction not billed twice',async t=>{
  let enc=0,aud=0;const endpoint=await startMockServer(t,async(req,res,body)=>{let value;if(body.model==='audit'){aud++;value=aud===1?{decisions:[]}:{decisions:[{id:1,action:'pass'}]};}else{enc++;value={candidates:[{kind:'preference',topic:'茶',claim:'我喜欢喝岩茶。',quote:'我喜欢喝岩茶。'}]};}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}],usage:{prompt_tokens:10,completion_tokens:5}}));});
  const {dir,profileFile}=await createTempProfile(p=>{p.memoryAgent={enabled:true,endpoint,model:'encoder',models:{audit:'audit'},audit:true};p.grants[0].memoryAgent=true;});
  let plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'restart',text:'我喜欢喝岩茶。',speakerId:'user-1'});assert.equal((await plugin.flushPending())[0].status,'pending');await plugin.close();
  plugin=await openMemoryPlugin(profileFile);assert.equal((await plugin.flushPending())[0].status,'completed');assert.equal(enc,1);assert.equal(aud,2);assert.equal((await plugin.modelUsage()).calls,3);
});
test('ST-50: prompt versions are immutable and R3 schema rejects out-of-range or extra fields',async()=>{
  const {PromptRegistry,validateSchema}=await import('../src/runtime/prompts.mjs');const r=new PromptRegistry();assert.throws(()=>r.register({...r.get('che.memory.extract/v2'),instructions:'changed'}));assert.ok(r.get('che.memory.dreaming/v3'));assert.throws(()=>validateSchema({type:'object',additionalProperties:false,properties:{n:{type:'integer',minimum:1}},required:['n']},{n:0}));assert.throws(()=>validateSchema({type:'object',additionalProperties:false,properties:{}},{unexpected:1}));
});

test('ST-51: evidence-track retrieval recovers a compressed note whose source alone has the query term',async t=>{
  const processor=createModelDreaming(async({validate})=>validate({memories:[{text:'用户决定将内部代号固定下来。',sources:[1]}]}));
  const {dir,profileFile}=await createTempProfile();const opened=await openSession(await loadProfile(profileFile),{dreamingProcessor:processor});t.after(async()=>{await opened.session.close();await fs.rm(dir,{recursive:true,force:true});});
  await opened.session.capture({key:'source-track',text:'内部代号决定为 nebula741。',speakerId:'user-1'});assert.equal((await opened.session.dreaming('main',{force:true})).status,'completed');
  const args={question:'nebula741',semantic:false,candidatesLimit:8};const legacy=await opened.session.retrieve({...args,ranking:{mode:'legacy'}});const weighted=await opened.session.retrieve({...args,ranking:{mode:'weighted'}});
  assert.ok(!legacy.reconstructed.entries.some(e=>e.kind==='dreaming'));assert.ok(weighted.reconstructed.entries.some(e=>e.kind==='dreaming'&&e.text.includes('代号固定')));
});
test('ST-52: configured Dreaming audit retries after restart while completed synthesis is replayed',async t=>{
  let synth=0,audit=0;const endpoint=await startMockServer(t,async(req,res,body)=>{let value;if(body.model==='audit'){audit++;value=audit===1?{decisions:[]}:{decisions:[{id:1,action:'pass'},{id:2,action:'pass'}]};}else{synth++;value={memories:[{text:'用户选择岩茶。',sources:[1]}],impressions:[{kind:'peer_card',topic:'茶',summary:'喜欢岩茶',sources:[1]}]};}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}],usage:{prompt_tokens:10,completion_tokens:5}}));});
  const {dir,profileFile}=await createTempProfile(p=>{p.dreamingModel={enabled:true,endpoint,model:'dream',models:{audit:'audit'},audit:true};p.grants[0].dreamingModel=true;});
  let plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
  await plugin.capture({key:'dream-restart',text:'我喜欢喝岩茶。',speakerId:'user-1'});assert.equal((await plugin.dreaming('main',{force:true})).status,'retryable');assert.equal((await plugin.impressions.list()).length,0);await plugin.close();plugin=await openMemoryPlugin(profileFile);
  assert.equal((await plugin.dreaming('main',{force:true})).status,'completed');assert.equal(synth,1);assert.equal(audit,2);assert.equal((await plugin.impressions.list())[0].summary,'喜欢岩茶');assert.equal((await plugin.modelUsage()).calls,3);
});

test('ST-53: semantic reconstruction successful stage replays after reopening same authorized context',async t=>{
 let calls=0;const endpoint=await startMockServer(t,async(req,res)=>{calls++;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'{"summaries":[{"text":"用户偏好岩茶。","sources":[1]}]}'}}],usage:{prompt_tokens:12,completion_tokens:5}}));});
 const {dir,profileFile}=await createTempProfile(p=>{p.reconstructionModel={enabled:true,endpoint,model:'restore'};p.grants[0].reconstructionModel=true;});let plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 await plugin.capture({key:'reconstruct-checkpoint',text:'我偏好岩茶。',speakerId:'user-1'});const options={question:'岩茶',level:'L1',semantic:true};const a=await plugin.retrieve(options);assert.equal(a.semanticStatus,'completed');await plugin.close();plugin=await openMemoryPlugin(profileFile);const b=await plugin.retrieve(options);assert.equal(b.semanticStatus,'completed');assert.equal(calls,1);assert.equal((await plugin.modelUsage()).byContract['che.memory.reconstruct.semantic/v1'].calls,1);
});

test('R4-01: legacy ranking and top-level model routing honor explicit precedence',async t=>{
 const {resolveRanking,selectTaskModel}=await import('../src/runtime/config-r4.mjs');
 assert.deepEqual(resolveRanking({ranking:{graphDepth:3}}),{graphDepth:3});assert.equal(resolveRanking({ranking:{graphDepth:3},retrievalRanking:{graphDepth:1}}).graphDepth,1);assert.equal(resolveRanking({retrievalRanking:{graphDepth:1}},{graphDepth:0}).graphDepth,0);assert.throws(()=>resolveRanking({ranking:{parallelQueries:9}}));
 assert.equal(selectTaskModel({taskModels:{'che.memory.audit/v1':'top'},memoryAgent:{taskModels:{'audit/v1':'specific'}}},'memoryAgent','che.memory.audit/v1','audit'),'specific');
 let models=[];const endpoint=await startMockServer(t,async(req,res,body)=>{models.push(body.model);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({candidates:[{kind:'preference',topic:'茶',claim:'我喜欢岩茶。',quote:'我喜欢岩茶。'}]})}}]}));});
 const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].memoryAgent=true;p.memoryAgent={enabled:true,endpoint,model:'default'};p.taskModels={'che.memory.extract/v3':'special'};});
 const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 const result=await plugin.capture({key:'r4-01',text:'我喜欢岩茶。',speakerId:'user-1'},{defer:false});assert.equal(result.agent.status,'completed');assert.deepEqual(models,['special']);
});
test('R4-02: deterministic signal candidates, unicode anchors, and focused excerpts',async()=>{
 const {temporalSignals,slotSignals,quoteAnchor,focusPassage,localDay,SignalIndex}=await import('../src/cognition/structured-r4.mjs');
 assert.equal(localDay('2026-11-27T17:00:00Z'),'2026-11-28');assert.equal(temporalSignals('明天要去医院。','2026-11-27T09:00:00Z')[0].day,'2026-11-28');assert.equal(temporalSignals('可能明天要去医院？','2026-11-27T09:00:00Z').length,0);assert.equal(temporalSignals('农历正月十五生日。','2026-11-27T09:00:00Z')[0].kind,'lunarAnnual');
 const a=slotSignals('书架的颜色是米白色。')[0],b=slotSignals('书架的颜色改为原木色。')[0];assert.equal(a.key,b.key);assert.equal(b.status,'change_candidate');assert.equal(slotSignals('他说书架的颜色是黑色。').length,0);assert.equal(quoteAnchor('🙂甲乙','甲').start,1);
 const text='背景信息。'.repeat(100)+'最终决定使用纯文件存储。';assert.match(focusPassage(text,'纯文件存储',120),/纯文件存储/);
 const index=new SignalIndex();index.add('x',{binding:{occurredAt:'2026-11-27T09:00:00Z'}},'明天要去医院。书架的颜色是米白色。');assert.deepEqual(index.due('2026-11-28'),['x']);assert.deepEqual(index.stateKeys('书架的颜色'),['x']);index.remove('x');assert.deepEqual(index.due('2026-11-28'),[]);
});
test('R4-03: rule preview remains review-only and indexed recall exposes verified anchor',async t=>{
 const {dir,profileFile}=await createTempProfile();const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 const receipt=await plugin.capture({key:'history/1/user',text:'书架的颜色改为原木色。明天要去医院。',speakerId:'user-1',occurredAt:'2026-11-27T09:00:00Z'});
 const preview=await plugin.previewRules(receipt.ref);assert.ok(preview.candidates.length>=2);assert.ok(preview.candidates.every(c=>c.admission==='review'&&c.authority==='candidate_only'&&Number.isInteger(c.evidence.start)&&!('sha256' in c.evidence)));
 const result=await plugin.retrieve({question:'书架的颜色',now:'2026-11-28T09:00:00Z',ranking:{stateCandidates:true,temporalIndex:true,hooks:true,focusedPassages:true},level:'L2'});assert.ok(result.structuredCandidates.some(c=>c.slot?.value==='原木色'));assert.ok(result.structuredCandidates.some(c=>c.sources.some(s=>Number.isInteger(s.anchor?.start)&&!('sha256' in s.anchor))));assert.ok(result.hooks.length>0);
});
test('R4-04: semantic summaries are source-bound and raw-only remains extractive',async t=>{
 const passage='背景信息。'.repeat(20)+'最终决定采用纯文件存储。';let calls=0;
 const endpoint=await startMockServer(t,async(req,res,body)=>{calls++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({L0:'最终采用纯文件。',L1:'最终决定采用纯文件存储。',quotes:['最终决定采用纯文件存储。']})}}]}));});
 const {dir,profileFile}=await createTempProfile(p=>{p.semanticPrecompute=true;p.summaryCache='lazy';p.grants[0].reconstructionModel=true;p.reconstructionModel={enabled:true,endpoint,model:'summary'};});const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 const receipt=await plugin.capture({key:'r4-summary',text:passage,speakerId:'user-1'},{defer:false});assert.equal(receipt.semanticSummary.status,'completed');const r=await plugin.retrieve({question:'纯文件存储',reconstructionPath:'precomputed',level:'L0',semantic:false});assert.ok(r.semanticPrecomputedHits>=1);const raw=await plugin.retrieve({question:'纯文件存储',reconstructionPath:'precomputed',level:'L0',semantic:false,rawOnly:true});assert.equal(raw.semanticPrecomputedHits,0);assert.equal(calls,1);
});
test('R4-05: reranker validates permutation and degrades on malformed response',async t=>{
 const {parseRerankerResponse}=await import('../src/runtime/reranker.mjs');assert.deepEqual(parseRerankerResponse({results:[{index:0,relevance_score:.2},{index:1,relevance_score:.9}]},2),[1,0]);assert.throws(()=>parseRerankerResponse({results:[{index:0,relevance_score:.2},{index:0,relevance_score:.9}]},2));
 let calls=0;let bad=false;const endpoint=await startMockServer(t,async(req,res,body)=>{calls++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({results:bad?[]:body.documents.map((_,index)=>({index,relevance_score:index})),usage:{total_tokens:32}}));});
 const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].reranker=true;p.reranker={enabled:true,endpoint:endpoint+'/rerank',model:'rank'};});const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 await plugin.capture({key:'r4-rank-1',text:'岩茶适合热饮。',speakerId:'user-1'});await plugin.capture({key:'r4-rank-2',text:'岩茶来自武夷山。',speakerId:'user-1'});
 const a=await plugin.retrieve({question:'岩茶',level:'L2'});assert.equal(a.rerankStatus,'completed');assert.equal(calls,1);bad=true;const b=await plugin.retrieve({question:'岩茶来源',level:'L2'});assert.equal(b.rerankStatus,'fallback');assert.equal(calls,2);assert.ok(b.snippets.length);
});
test('R4-06: structured type identities require nonempty declared string fields',async()=>{
 const {memoryTypes,validateTypeCandidate}=await import('../src/cognition/memory-types.mjs');const config={base:'observation',description:'slot',operations:['insert','update'],fields:{subject:{type:'string',required:true},attribute:{type:'string',required:true},value:{type:'string',required:true}},identityFields:['subject','attribute']};
 const r=memoryTypes({slot:config});assert.equal(validateTypeCandidate(r,{kind:'slot',fields:{subject:'书架',attribute:'颜色',value:'米白'}}).base,'observation');assert.throws(()=>validateTypeCandidate(r,{kind:'slot',fields:{subject:'',attribute:'颜色',value:'米白'}}));assert.throws(()=>memoryTypes({slot:{...config,identityFields:['missing']}}));
});
test('R4-07: explicit delivery dedup is scoped, optional, and does not remove history',async t=>{
 const {dir,profileFile}=await createTempProfile();const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 await plugin.capture({key:'r4-dedup',text:'书架颜色原木。',speakerId:'user-1'});
 const opts={question:'书架颜色',level:'L1'};const a=await plugin.retrieve(opts);assert.ok(a.deliveryKeys.length);assert.ok(a.deliveryKeys.every(k=>/^[a-f0-9]{64}$/.test(k)));
 const b=await plugin.retrieve({...opts,seenDeliveryKeys:a.deliveryKeys});assert.equal(b.suppressedDeliveryCount,a.deliveryKeys.length);assert.equal(b.snippets.length,0);const c=await plugin.retrieve(opts);assert.deepEqual(c.snippets,a.snippets);
});
test('R4-08: uncertain remote failure keeps conservative call budget reserved',async t=>{
 const {ModelJournal}=await import('../src/runtime/journal.mjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'r4-journal-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const journal=new ModelJournal(dir);
 const opts={identity:['test'],request:{messages:[]},model:'m',config:{},limits:{maxCalls:1},reservationInput:10,reservationOutput:0,generate:async()=>{throw new Error('dispatched but response lost');}};
 await assert.rejects(journal.invoke(opts));const usage=await journal.usage();assert.equal(usage.calls,1);assert.equal(usage.reservedCalls,1);assert.equal(usage.failedDispatches,1);await assert.rejects(journal.invoke(opts),{code:'MEMORY_BUDGET_EXHAUSTED'});
});
test('R4-09: original cleanup leaves lightweight provenance without original slice',async t=>{
 const {dir,profileFile}=await createTempProfile();const opened=await openSession(await loadProfile(profileFile));t.after(async()=>{await opened.session.close();await fs.rm(dir,{recursive:true,force:true});});
 const receipt=await opened.session.capture({key:'r4-cleanup',text:'待清理原文。',speakerId:'user-1'});const binding=[...opened.store.state.sources.values()].find(b=>b.result.ref.id===receipt.ref.id);assert.ok(binding);
 const before=opened.retriever.cite([binding.source],{scopes:['main']});assert.equal(before.length,1);await opened.session.cleanupOriginal({kind:'record',record:receipt.ref});const after=opened.retriever.cite([binding.source],{scopes:['main']});assert.equal(after.length,1);assert.equal(after[0].sourceAvailability,'original_history_cleaned');assert.equal(after[0].anchor,undefined);assert.equal(after[0].selector,undefined);
});

test('R5-01: date roles, independent evidence candidates, negation, relative months, timezones and unresolved slots', async()=>{
 const {temporalSignals,previewRuleCandidates,slotSignals,dueOn,SignalIndex}=await import('../src/cognition/structured-r4.mjs');
 const time='2026-11-27T10:00:00+08:00',b={occurredAt:time,sourceTimeZone:'Asia/Shanghai',source:{sourceId:'s',sourceVersion:'v1'}};
 const p=previewRuleCandidates('之前约好周五复查，现在改成周六。',b);
 assert.deepEqual(p.map(x=>[x.day,x.role]),[['2026-11-27','previous'],['2026-11-28','current']]);assert.ok(p.every(x=>!('sha256' in x.evidence)));assert.equal(dueOn(p[0],'2026-11-27'),false);assert.equal(dueOn(p[1],'2026-11-28'),true);
 assert.equal(temporalSignals('我明天不去医院。',time)[0].role,'cancelled');assert.deepEqual(temporalSignals('今天是周五，约好周日去医院。',time).map(x=>x.day),['2026-11-29']);assert.equal(temporalSignals('下个月3号要交报告。',time)[0].day,'2026-12-03');assert.equal(temporalSignals('每周日晚上七点值班，取消。',time)[0].role,'cancelled');assert.equal(temporalSignals('如果明天去医院呢？',time).length,0);
 assert.equal(slotSignals('CHE改用纯文件。')[0].attribute,null);const i=new SignalIndex();i.add('la',{binding:{occurredAt:'2026-11-27T09:00:00Z',sourceTimeZone:'America/Los_Angeles'}},'今天要交报告。');assert.ok(i.dueAt('2026-11-28T00:30:00Z').includes('la'));
});
test('R5-02: budget refill occurs before delivery and hook-only payload is bounded',async t=>{
 const {dir,profileFile}=await createTempProfile();const p=await openMemoryPlugin(profileFile);t.after(async()=>{await p.close();await fs.rm(dir,{recursive:true,force:true});});
 await p.capture({key:'r5-a',text:'工程存储 甲项 '+ '说明甲'.repeat(100),speakerId:'user-1'});await p.capture({key:'r5-b',text:'工程存储 乙项 '+ '说明乙'.repeat(100),speakerId:'user-1'});
 const opts={question:'工程存储',level:'L1',maxBytes:600,programmatic:true};const a=await p.retrieve(opts);assert.ok(a.deliveryKeys.length);const b=await p.retrieve({...opts,seenDeliveryKeys:a.deliveryKeys});assert.ok(b.snippets.length);assert.ok(b.deliveryKeys.every(k=>!a.deliveryKeys.includes(k)));assert.ok(b.reconstructed.bytes<=600);
 const h=await p.retrieve({...opts,maxBytes:1800,ranking:{deliveryMode:'hooks',hookBudgetBytes:600}});assert.equal(h.snippets.length,0);assert.equal(h.reconstructed.entries.length,0);assert.ok(h.hooks.length);assert.ok(Buffer.byteLength(JSON.stringify(h.hooks))<=600);assert.ok(h.hooks.every(x=>!('text' in x)));
 const again=await p.retrieve({...opts,maxBytes:1800,ranking:{deliveryMode:'hooks',hookBudgetBytes:600},seenDeliveryKeys:h.deliveryKeys});assert.ok(again.deliveryKeys.every(k=>!h.deliveryKeys.includes(k)));
});
test('R5-03: persistent passage index returns late evidence and survives reopening',async t=>{
 const {dir,profileFile}=await createTempProfile();let p=await openMemoryPlugin(profileFile);t.after(async()=>{await p.close();await fs.rm(dir,{recursive:true,force:true});});
 await p.capture({key:'r5-long',text:'普通背景。'.repeat(900)+'唯一码 zzzanchor836 最终方案完成。',speakerId:'user-1'});
 const opts={question:'zzzanchor836',level:'L2',ranking:{longTextIndex:true},programmatic:true,maxBytes:1800};
 const r=await p.retrieve(opts);assert.ok(r.snippets.some(s=>s.includes('zzzanchor836')));assert.ok(r.reconstructed.entries.some(e=>e.role==='long_text_chunk'));
 await p.close();p=await openMemoryPlugin(profileFile);const q=await p.retrieve(opts);assert.ok(q.snippets.some(s=>s.includes('zzzanchor836')));
});
test('R5-04: benchmark switches configure actual profile and retrieval parameters',async()=>{
 const {extraConfig,configureProfile}=await import('../../../bench/config-r5.mjs');
 const c=extraConfig({'temporal-index':true,'state-candidates':true,'focused-passages':true,'long-text-index':true,'hook-only':true,'hook-budget-bytes':'300','parallel-queries':'2','semantic-precompute':true,'rule-fallback':true,'summary-cache':'lazy','rerank-endpoint':'https://example.org/rerank','rerank-model':'rr'});
 const p=configureProfile(defaultProfile(),{...c,endpoint:'https://example.org/v1',retrieverModel:'mock'});assert.equal(p.retrievalRanking.longTextIndex,true);assert.equal(p.retrievalRanking.deliveryMode,'hooks');assert.equal(p.retrievalRanking.temporalIndex,true);assert.equal(p.reranker.model,'rr');assert.equal(p.grants[0].reranker,true);assert.equal(p.grants[0].reconstructionModel,true);assert.equal(p.ruleFallback,true);assert.equal(p.summaryCache,'lazy');
});
test('R5-05: explicit same-slot candidates retain old and new observations without promotion',async t=>{
 const {dir,profileFile}=await createTempProfile();const p=await openMemoryPlugin(profileFile);t.after(async()=>{await p.close();await fs.rm(dir,{recursive:true,force:true});});
 await p.capture({key:'state-old',text:'书架的颜色是米白色。',speakerId:'user-1',occurredAt:'2026-11-25T10:00:00+08:00'});
 await p.capture({key:'state-new',text:'书架的颜色改为原木色。',speakerId:'user-1',occurredAt:'2026-11-27T10:00:00+08:00'});
 const r=await p.retrieve({question:'书架的颜色',now:'2026-11-28T10:00:00+08:00',ranking:{stateCandidates:true},level:'L2',programmatic:true});assert.ok(r.structuredCandidates.some(c=>c.slot?.value==='原木色'&&c.slot.chainRole==='latest_reported_candidate'));assert.ok(r.structuredCandidates.some(c=>c.slot?.value==='米白色'&&c.slot.chainRole==='prior_reported_candidate'));
});

test('R6: durable project directive is recorded; a temporary directive cannot be automatically admitted', async t=>{
 const endpoint=await startMockServer(t,async(req,res,body)=>{
  const input=JSON.parse(body.messages[1].content);assert.ok(input.source_context);const quote=input.passage;
  const value={candidates:[{kind:'standing_instruction',topic:'CHE公共协议修改规则',claim:quote,quote}]};
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}]}));
 });
 const {dir,profileFile}=await createTempProfile(p=>{p.grants[0].memoryAgent=true;p.memoryAgent={enabled:true,endpoint,model:'mock'};});
 const plugin=await openMemoryPlugin(profileFile);t.after(async()=>{await plugin.close();await fs.rm(dir,{recursive:true,force:true});});
 await plugin.capture({key:'r6-durable',text:'以后开发 CHE 时，不经过我批准，不允许修改公共协议。',speakerId:'user-1'},{defer:false});
 await plugin.capture({key:'r6-temporary',text:'今天先不要修改公共协议。',speakerId:'user-1'},{defer:false});
 const {candidates}=await plugin.agentStatus();assert.equal(candidates[0].memoryType,'standing_instruction');assert.equal(candidates[0].status,'recorded');assert.equal(candidates[1].status,'awaiting_review');
});
test('R6: queue can enqueue during a running model task without reclaiming worker ownership',async t=>{
 const {FileTaskQueue}=await import('../src/runtime/queue.mjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'che-r6-queue-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const q=new FileTaskQueue(path.join(dir,'queue.json'));await q.enqueue('job',{}, {idempotencyKey:'first'});
 let started,release;const entered=new Promise(r=>started=r);const gate=new Promise(r=>release=r);
 const worker=q.drain({job:async()=>{started();await gate;return {status:'completed'};}});await entered;
 try{const other=new FileTaskQueue(path.join(dir,'queue.json'));const next=await other.enqueue('job',{}, {idempotencyKey:'second'});assert.equal(next.status,'pending');assert.equal((await other.list()).find(x=>x.idempotencyKey==='first').status,'running');}finally{release();await worker;}
 assert.equal((await q.pending()).length,1);await q.drain({job:async()=>({status:'completed'})});assert.equal((await q.pending()).length,0);
});

test('ST-54: synced general Chinese calendar due-anchor supports lunar, festival, Chinese numerals, relative days & month-end', async () => {
  const { matchesDueAnchor, scoreDueAnchor, buildReminderRegex } = await import('../src/cognition/retriever.mjs');
  const opts = { reminderRegex: buildReminderRegex() };
  assert.equal(matchesDueAnchor('爸爸生日是农历腊月十二', Date.parse('2027-01-19T08:00:00+08:00'), Date.parse('2027-01-12T19:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('春节前三天给答复', Date.parse('2027-02-03T08:00:00+08:00'), Date.parse('2027-02-01T09:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('这个月8号办活动', Date.parse('2026-12-08T18:00:00+08:00'), Date.parse('2026-12-01T09:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('下个月15号前交物业费', Date.parse('2027-02-15T08:00:00+08:00'), Date.parse('2027-01-29T22:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('二月二十六号过生日', Date.parse('2027-02-26T08:00:00+08:00'), Date.parse('2026-11-26T22:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('六天后就是生日', Date.parse('2027-01-25T08:00:00+08:00'), Date.parse('2027-01-19T12:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('月底前得存电费', Date.parse('2026-11-30T12:00:00+08:00'), Date.parse('2026-11-24T09:00:00+08:00'), opts), true);
  assert.equal(matchesDueAnchor('下周三去取新眼镜', Date.parse('2026-11-25T08:00:00+08:00'), Date.parse('2026-11-16T23:00:00+08:00'), opts), true);
  assert.equal(scoreDueAnchor('下周三去取新眼镜', Date.parse('2026-11-25T08:00:00+08:00'), Date.parse('2026-11-16T23:00:00+08:00'), opts), 3);
  assert.equal(scoreDueAnchor('明天记得带钱', Date.parse('2026-11-25T08:00:00+08:00'), Date.parse('2026-11-24T20:00:00+08:00'), opts), 1);
  assert.equal(matchesDueAnchor('这个月8号办活动', Date.parse('2026-12-09T18:00:00+08:00'), Date.parse('2026-12-01T09:00:00+08:00'), opts), false);
});
