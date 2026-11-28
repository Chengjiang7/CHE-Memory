import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { acquireWriterLock } from '../packages/memory-filestore/src/storage/lock.mjs';
import { json, safeName, writeAtomic } from '../packages/memory-filestore/src/storage/fsio.mjs';
import { defaultProfile, loadProfile, writeProfile } from '../packages/memory-standalone/src/profile.mjs';
import { canonicalSourceId } from '../packages/memory-filestore/src/trust.mjs';
import { createModelDreaming, parseMemoryJson } from '../packages/memory-standalone/src/model-dreaming.mjs';
import { openSession } from '../packages/memory-standalone/src/session.mjs';
import { AnswerAgent, MemoryAgent } from './agents.mjs';
import {extraOptions,extraConfig,configureProfile} from './config-r5.mjs';
import { DEFAULT_MODEL, provider, providerConfig, sha } from './provider.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const upstream = path.join(root, 'upstream');
const v10 = path.join(upstream, 'datasets', 'natural-timegrid-20261101-v2');
const v21 = path.join(upstream, 'benchmark-2.1', 'dataset');
const natural = path.join(upstream, 'benchmark-2.1', 'natural', 'dataset');
const suites = {
  '1.0': { data: v10, input: path.join(v10, 'exam-inputs.jsonl'), count: 714 },
  '2.1': { data: v21, input: path.join(v21, 'exam-inputs.jsonl'), count: 212 },
  natural: { data: v21, input: path.join(natural, 'natural-probes-dev.jsonl'), count: 34 },
};
const PIPELINE_VERSION = 'che-memory-lite-1.0';
const emptyMetric = () => ({ answered: 0, scored: 0, expected: 0, expectedReplies: 0, answeredReplies: 0 });
const readRows = file => readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
const replyKey = (id, k = 0) => id + '#' + k;
const replySteps = (suite, item) => suite === 'natural' && item.tier !== 'A'
  ? item.script : [item.probe ?? { user: item.question, time: item.now }];
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  if (!abort.signal.aborted) {
    console.error('\n正在暂停并保存断点…');
    abort.abort(Object.assign(new Error('运行已暂停'), { code: 'INTERRUPTED' }));
  }
});

function journal(file) {
  const cached = new Map();
  if (existsSync(file)) {
    const contents = readFileSync(file, 'utf8');
    let lines = contents.split('\n');
    if (lines.at(-1)) {
      const last = lines.at(-1);
      try { JSON.parse(last); lines.push(''); } catch { lines.pop(); lines.push(''); }
      writeFileSync(file, lines.join('\n'));
    }
    for (const line of lines.filter(x => x.trim())) {
      const row = JSON.parse(line);
      cached.set(replyKey(row.id, row.k), row);
    }
  }
  return { cached, add(row) {
    appendFileSync(file, JSON.stringify(row) + '\n', { flush: true });
    cached.set(replyKey(row.id, row.k), row);
  } };
}

function options() {
  const { values: args } = parseArgs({ options: {
    suite: { type: 'string', default: 'all' }, run: { type: 'string' },
    'answer-model': { type: 'string' }, 'judge-model': { type: 'string' },
    'retriever-model': { type: 'string' }, model: { type: 'string' },
    'no-dreaming': { type: 'boolean', default: false }, 'raw-only': { type: 'boolean', default: false }, 'auto-fast-path': { type: 'boolean', default: false },
    siliconflow: { type: 'boolean', default: false }, 'no-embeddings': { type: 'boolean', default: false },
    'embedding-endpoint': { type: 'string' }, 'embedding-model': { type: 'string' }, 'embedding-api-key-env': { type: 'string' },
    ablation:{type:'string'}, 'enable-dreaming-audit':{type:'boolean',default:false},'reconstruction-path':{type:'string',default:'live'}, 'enable-audit':{type:'boolean',default:false}, 'programmatic-retrieval':{type:'boolean',default:false}, 'semantic-reconstruction':{type:'boolean',default:false}, level:{type:'string',default:'L2'}, 'token-budget':{type:'string',default:'256000'},
    'enable-extract': { type: 'boolean', default: false }, 'enable-mind-tools': { type: 'boolean', default: false },
    candidates: { type: 'string', default: '16' }, concurrency: { type: 'string', default: '4' },
    ...extraOptions, smoke: { type: 'string' }, plan:{type:'boolean',default:false}, help: { type: 'boolean' },
  } });
  if (args.help) {
    console.log('node bench/run.mjs [--suite all|1.0|2.1|natural] [--run NAME] [--model ID] [--answer-model ID] [--judge-model ID] [--retriever-model ID] [--candidates N] [--no-dreaming] [--raw-only] [--auto-fast-path] [--no-embeddings] [--siliconflow] [--embedding-endpoint URL --embedding-model ID --embedding-api-key-env ENV] [--enable-extract] [--enable-mind-tools] [--ablation A|B|C|D|E1|E2|E3|E] [--enable-audit] [--enable-dreaming-audit] [--reconstruction-path live|precomputed] [--programmatic-retrieval] [--semantic-reconstruction] [--level L0|L1|L2] [--token-budget N] [--smoke N] [--plan] [--ranking-json JSON] [--temporal-index] [--state-candidates] [--focused-passages] [--hooks|--hook-only] [--hook-budget-bytes N] [--parallel-queries N] [--graph-depth N] [--long-text-index] [--semantic-precompute] [--rule-fallback] [--delivery-dedup] [--summary-cache lazy|disk] [--rerank-endpoint URL --rerank-model ID] [--max-bytes N] [--dreaming-mode daily|deep]');
    return;
  }
  const group=args.ablation?.toUpperCase();
  if(group&&!['A','B','C','D','E','E1','E2','E3'].includes(group))throw new Error('--ablation A|B|C|D|E1|E2|E3|E');
  if(group){
    args['raw-only']=group==='A';args['enable-extract']=group!=='A';args['no-dreaming']=['A','B'].includes(group);
    args['programmatic-retrieval']=['A','B','C'].includes(group);args['semantic-reconstruction']=['E','E2','E3'].includes(group);args.level=['E','E1','E3'].includes(group)?'L2':'L1';
    args['enable-mind-tools']=false;args['auto-fast-path']=false;
    // Keep embeddings constant across ablation groups if requested; default lexical-only.
    if(!args['embedding-endpoint']&&!args.siliconflow)args['no-embeddings']=true;
  }
  const extra=extraConfig(args);
  if(extra.semanticPrecompute){if(args['raw-only'])throw new Error('semantic precompute requires non-raw mode');args['reconstruction-path']='precomputed';}
  if(extra.reranker&&args['raw-only'])throw new Error('reranker unavailable in raw-only mode');
  if(extra.ruleFallback&&!args['enable-extract'])throw new Error('rule fallback requires --enable-extract');
  if(extra.ranking.deliveryMode==='hooks'&&args['semantic-reconstruction'])throw new Error('hook-only and semantic reconstruction must be tested separately');
  const tokenBudget=Number(args['token-budget']);
  if(!Number.isSafeInteger(tokenBudget)||tokenBudget<1||!['L0','L1','L2'].includes(args.level))throw new Error('invalid --token-budget or --level');
  if(!['live','precomputed'].includes(args['reconstruction-path']))throw new Error('--reconstruction-path live|precomputed');
  if(args['enable-audit']&&!args['enable-extract'])throw new Error('--enable-audit requires --enable-extract');
  const selected = args.suite === 'all' ? Object.keys(suites)
    : args.suite === '2.1' ? ['2.1', 'natural'] : [args.suite];
  if (selected.some(suite => !Object.hasOwn(suites, suite))) throw new Error('--suite 取值为 all、1.0、2.1 或 natural');
  const mode = args['raw-only'] ? 'raw' : args['no-dreaming'] ? 'memory-no-dreaming' : 'memory-full';
  const run = args.run ?? [args.smoke ? 'smoke' : 'full', args.suite, group??mode, 'r5'].join('-');
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(run) || run.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(run))
    throw new Error('--run 请使用普通目录名');
  const candidates = Number(args.candidates);
  const concurrency = Number(args.concurrency);
  const smoke = args.smoke === undefined ? null : Number(args.smoke);
  if (!Number.isSafeInteger(candidates) || candidates < 1 || !Number.isSafeInteger(concurrency) || concurrency < 1 || (smoke !== null && (!Number.isSafeInteger(smoke) || smoke < 1)))
    throw new Error('--candidates、--concurrency 和 --smoke 须为正整数');
  const useDefaultSiliconFlow = !args['no-embeddings'] && !args['raw-only'] && !args['embedding-endpoint'];
  const embeddingEndpoint = args['embedding-endpoint'] || ((args.siliconflow || useDefaultSiliconFlow) ? 'https://api.siliconflow.cn/v1' : null);
  const embeddingModel = args['embedding-model'] || ((args.siliconflow || useDefaultSiliconFlow) ? 'BAAI/bge-m3' : null);
  const embeddingApiKeyEnv = args['embedding-api-key-env'] || ((args.siliconflow || useDefaultSiliconFlow) ? 'SILICONFLOW_API_KEY' : null);
  return { pipelineVersion: PIPELINE_VERSION, selected, run, candidates, concurrency, smoke, mode, planOnly:args.plan,...extra,
    rawOnly: args['raw-only'], autoFastPath: args['auto-fast-path'], dreaming: !args['no-dreaming'] && !args['raw-only'],
    enableExtract: args['enable-extract'] && !args['raw-only'],
    ablation:group??null,enableAudit:args['enable-audit'],enableDreamingAudit:args['enable-dreaming-audit'],reconstructionPath:args['reconstruction-path'],programmaticRetrieval:args['programmatic-retrieval'],semanticReconstruction:args['semantic-reconstruction'],level:args.level,tokenBudget,
    enableMindTools: args['enable-mind-tools'],
    embeddings: (embeddingEndpoint && embeddingModel) ? { endpoint: embeddingEndpoint, model: embeddingModel, apiKeyEnv: embeddingApiKeyEnv } : null,
    answerModel: args['answer-model'] || args.model || DEFAULT_MODEL,
    judgeModel: args['judge-model'] || args.model || DEFAULT_MODEL,
    retrieverModel: args['raw-only'] ? null : args['retriever-model'] || args.model || DEFAULT_MODEL };
}

function validateInputs() {
  if (!existsSync(path.join(upstream, 'BENCHMARK-INPUTS.json'))) throw new Error('请将独立 Benchmark 数据包解压到项目根目录（upstream/）。详见 README.md');
  const files = JSON.parse(readFileSync(path.join(upstream, 'BENCHMARK-INPUTS.json'), 'utf8'));
  for (const [relative, expected] of Object.entries(files)) {
    if (sha(readFileSync(path.join(upstream, relative))) !== expected) throw new Error('随包题库哈希校验失败 ' + relative);
  }
}

function loadInput(suite, smoke) {
  const { data, input, count } = suites[suite];
  const all = readRows(input);
  if (all.length !== count || new Set(all.map(item => item.id)).size !== count) throw new Error(suite + ' 题数或题号校验失败');
  const items = smoke === null ? all : all.slice(0, smoke);
  const histories = new Map();
  for (const item of items) {
    if (!/^[PM]\d+$/.test(item.persona) || item.history_file !== `histories/${item.persona}.jsonl`)
      throw new Error('历史文件与人物不匹配 ' + item.id);
    if (!histories.has(item.persona)) {
      const file = path.join(data, item.history_file);
      histories.set(item.persona, { rows: readRows(file), digest: sha(readFileSync(file)) });
    }
    const h = histories.get(item.persona);
    if (item.history_sha256 && item.history_sha256 !== h.digest) throw new Error('历史 SHA 校验失败 ' + item.persona);
    const cutoff = Number(item.cutoff_turn);
    if (!Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > h.rows.length) throw new Error('截止轮错误 ' + item.id);
    item.cutoff_turn = cutoff;
  }
  return { items, histories };
}

function progress(out, selection) {
  const stats = Object.fromEntries(selection.map(suite => [suite, emptyMetric()]));
  let latest = {};
  let lastPrint = 0;
  const persist = () => writeFileSync(path.join(out, 'progress.json'), JSON.stringify({ updated_at: new Date().toISOString(), suites: stats, active: latest }, null, 2) + '\n');
  function move(event, forced = false) {
    latest = event;
    const now = Date.now();
    if (forced || now - lastPrint >= 1000) {
      lastPrint = now;
      const { suite, phase, id, imported, target, attempt } = event;
      const stat = stats[suite];
      const counts = stat ? `答题 ${stat.answered}/${stat.expected} | 判分 ${stat.scored}/${stat.expected} | 回复 ${stat.answeredReplies}/${stat.expectedReplies}` : '';
      console.log([new Date().toLocaleTimeString('zh-CN', { hour12: false }), suite, phase, id, imported === undefined ? '' : `${imported}/${target} 轮`, attempt > 1 ? '重试 ' + attempt : '', counts].filter(Boolean).join('  '));
      persist();
    }
  }
  const heartbeat = setInterval(() => move(latest, true), 15000).unref();
  return { stats, move, close: () => clearInterval(heartbeat) };
}

async function capturePair(memory, profile, sourceCatalog, row, scopeId, turn, lane, persona) {
  const time = row['逻辑时间'] ?? row.time;
  const messages = [
    ['user', row['用户消息'] ?? row.user, persona],
    ['assistant', row['助手回复'] ?? row.assistant, 'assistant'],
  ].filter(([, text]) => typeof text === 'string' && text.length);
  for (const [n, [role, text, speakerId]] of messages.entries()) {
    const sourceKey = `${lane}/${turn}/${role}`;
    const receipt = await memory.capture({ key: sourceKey, text, speakerId, scopeId, occurredAt: time, timeZone: 'Asia/Shanghai' },
      { defer: n + 1 < messages.length });
    if (receipt.status !== 'stored' && receipt.status !== 'duplicate') throw new Error('摄取未提交 ' + turn + ' ' + role);
    const sourceId = canonicalSourceId({ ...profile.source, sourceKey });
    sourceCatalog.set(JSON.stringify([sourceId, 'v1']), { turn, role, time, scopeId });
    if(profile.semanticPrecompute&&n+1<messages.length){const pre=await memory.prepareSummary(scopeId,receipt.ref);if(!['completed','skipped'].includes(pre.status))throw new Error('semantic precompute incomplete: '+pre.status);}
    if(profile.semanticPrecompute&&n+1===messages.length&&receipt.semanticSummary&&!['completed','skipped'].includes(receipt.semanticSummary.status))throw new Error('semantic precompute incomplete: '+receipt.semanticSummary.status);
    const dreaming = receipt.dreaming;
    if (dreaming && !['completed', 'partial', 'idle'].includes(dreaming.status)) {
      const cause = dreaming.batches?.at(-1)?.error ?? dreaming.error;
      console.warn(`[sanitize] dreaming 状态 ${dreaming.status} (${cause?.code ?? 'unknown'}: ${cause?.message ?? ''}) @${turn}/${role}, 已跳过该批继续摄取`);
    }
  }
}

function dreamingProcessor(suite, config, gateway, cache, ui) {
  if (!config.dreaming) return undefined;
  return createModelDreaming(async ({ messages, subjectId, scopeId, sourceRefs, validate, max_tokens }) => {
    const id = sha(JSON.stringify([PIPELINE_VERSION,config.retrieverModel, subjectId, scopeId, sourceRefs, messages]));
    const cached = cache.cached.get(replyKey(id));
    if (cached?.raw) return validate(cached.raw);
    ui.move({ suite, phase: 'Dreaming 整理历史', id: subjectId }, true);
    const result = await gateway.chat({ model: config.retrieverModel, phase: 'dreaming', tag: id,
      suite, persona: subjectId, session: [config.run, suite, subjectId, scopeId, 'dreaming'].join('/'), messages, max_tokens, maxAttempts:1 });
    const parsed = parseMemoryJson(result.choices[0].message.content);
    const memories = validate(parsed);
    cache.add({ id, persona: subjectId, scopeId, sourceCount: sourceRefs.length,
      raw:parsed });
    Object.defineProperty(memories,'usage',{value:result.usage,enumerable:false});
    return memories;
  },{audit:config.enableDreamingAudit,mode:config.dreamingMode??'daily'});
}

const suiteFatal = error => abort.signal.aborted || ['HISTORY_LEAK', 'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_429'].includes(error.code);

async function runPool(list, limit, fn) {
  const workers = Math.max(1, Math.min(limit, list.length));
  let idx = 0;
  let firstErr;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (!firstErr) {
      const i = idx++;
      if (i >= list.length) break;
      try { await fn(list[i], i); }
      catch (err) { if (!firstErr) firstErr = err; break; }
    }
  }));
  if (firstErr) throw firstErr;
}

async function runSuite(suite, data, folder, config, gateway, ui, onError, logUsage) {
  const ans = journal(path.join(folder, 'answers.jsonl'));
  const contexts = journal(path.join(folder, 'contexts.jsonl'));
  const records = data.items;
  const processor = dreamingProcessor(suite, config, gateway, journal(path.join(folder, 'dreaming.jsonl')), ui);
  const metric = ui.stats[suite];
  const steps = item => replySteps(suite, item);
  const isDone = item => steps(item).every((_, k) => ans.cached.has(replyKey(item.id, k)));
  metric.expected = records.length;
  metric.expectedReplies = records.reduce((sum, item) => sum + steps(item).length, 0);
  metric.answered = records.filter(isDone).length;
  metric.answeredReplies = records.reduce((sum, item) => sum + steps(item).filter((_, k) => ans.cached.has(replyKey(item.id, k))).length, 0);
  const prior = path.join(folder, 'summary.json');
  if (existsSync(prior)) metric.scored = JSON.parse(readFileSync(prior, 'utf8')).scored ?? 0;
  ui.move({ suite, phase: '开始' }, true);

  const personaEntries = [...data.histories.entries()];
  const personaWorkers = Math.max(1, Math.min(config.concurrency ?? 4, suite === '1.0' ? 3 : 2));
  const itemWorkers = Math.max(1, Math.ceil((config.concurrency ?? 4) / personaWorkers));

  await runPool(personaEntries, personaWorkers, async ([persona, { rows: history }]) => {
    const items = records.filter(item => item.persona === persona && !isDone(item))
      .sort((a, b) => a.cutoff_turn - b.cutoff_turn || a.id.localeCompare(b.id));
    if (!items.length) return;
    const temporary = await mkdtemp(path.join(tmpdir(), 'che-benchmark-'));
    const profilePath = path.join(temporary, 'profile.json');
    const baseScope = 'main';
    const branches = new Map(items.map(item => [item.id, 'probe-' + safeName(item.id).slice(0, 20)]));
    const profile = defaultProfile({ subjectId: persona, scopeId: baseScope });
    profile.source.sourceNamespaceId = 'benchmark-' + suite + '-' + persona;
    configureProfile(profile,config);
    if (config.embeddings) {
      profile.grants[0].embeddings = true;
      profile.embeddings = { enabled: true, endpoint: config.embeddings.endpoint, model: config.embeddings.model,
        ...(config.embeddings.apiKeyEnv ? { apiKeyEnv: config.embeddings.apiKeyEnv } : {}), timeoutMs: 5000 };
    }
    if (config.enableExtract) {
      profile.grants[0].memoryAgent = true;
      profile.memoryAgent = { enabled: true, endpoint: config.endpoint, model: config.retrieverModel, apiKeyEnv: 'CHE_BENCH_ACTIVE_KEY', timeoutMs: 30000, audit:config.enableAudit };
    }
    if (suite === 'natural') for (const scopeId of branches.values()) profile.grants.push({ scopeId, purposes: ['read'], ...(config.embeddings ? { embeddings: true } : {}), ...(config.reranker?{reranker:true}:{}), ...(config.semanticPrecompute?{reconstructionModel:true}:{}) });
    let opened;
    try {
      await writeProfile(profilePath, profile);
      opened = await openSession(await loadProfile(profilePath), { dreamingProcessor: processor, dreamingEnabled: config.dreaming,onModelUsage:row=>logUsage({...row,suite,persona,id:persona+'/'+row.phase}) });
      const { session: memory, store, auth } = opened;
      await store.admin.openScope({ scopeId: baseScope }, auth.context(store, { scopeId: baseScope }));
      const sourceCatalog = new Map();
      const retriever = new MemoryAgent(memory, store, sourceCatalog, gateway, config);
      const answerer = new AnswerAgent(gateway, config.answerModel, { enableMindTools: config.enableMindTools, memory });
      let position = 0;
      const target = items.at(-1).cutoff_turn;

      const groups = [];
      for (const item of items) {
        const last = groups.at(-1);
        if (last && last.cutoff === item.cutoff_turn) last.items.push(item);
        else groups.push({ cutoff: item.cutoff_turn, items: [item] });
      }

      for (const group of groups) {
        abort.signal.throwIfAborted();
        try {
          let advanced = false;
          if (store.index) store.index.deferSave = true;
          try {
            while (position < group.cutoff) {
              abort.signal.throwIfAborted();
              const row = history[position];
              if (Number(row['轮次']) !== position + 1) throw new Error('原始历史轮次不连续');
              await capturePair(memory, profile, sourceCatalog, row, baseScope, position + 1, 'history', persona);
              position++;
              advanced = true;
              if (position % 25 === 0 || position === group.cutoff) {
                ui.move({ suite, phase: '导入历史', id: persona, imported: position, target });
              }
            }
          } finally {
            if (store.index) {
              store.index.deferSave = false;
              if (advanced) await store.index.flush();
            }
          }
          if (advanced && config.enableExtract) {
            // Ablation must process all historical chunks visible at this cut, rather than silently leaving a backlog.
            do {
              const result=await memory.runAgent(baseScope,{limit:64});
              if(!['completed','partial'].includes(result.status))throw new Error('encoding incomplete: '+(result.error??result.status));
              if(result.status==='completed'||!config.ablation)break;
            }while(true);
          }
          if (advanced && config.embeddings) {
            try {
              for (let iter = 0; iter < 128; iter++) {
                const vr = await memory.refreshVectors(baseScope, 256);
                const done = vr?.processed ?? vr?.embedded ?? vr?.updated ?? 0;
                if (!done || done < 256) break;
              }
            } catch (vecErr) {
              onError(vecErr, { suite, phase: 'vectors', id: group.items[0].id, persona });
            }
          }
        } catch (error) {
          onError(error, { suite, phase: error.phase ?? 'ingest', id: group.items[0].id, persona, turn: position + 1 });
          throw error;
        }

        const runItem = async item => {
          abort.signal.throwIfAborted();
          const scope = suite === 'natural' ? branches.get(item.id) : baseScope;
          const session = config.run + '/' + suite + '/' + item.id;
          const recent = [];
          const recentTurns = new Set();
          const seenDeliveryKeys=new Set();
          let visible = position;
          try {
            for (const tail of item.tail ?? []) {
              await capturePair(memory, profile, sourceCatalog, tail, scope, ++visible, scope, persona);
              recentTurns.add(visible);
              recent.push('用户：' + tail.user, '助手：' + tail.assistant);
            }
            for (const [k, step] of steps(item).entries()) {
              abort.signal.throwIfAborted();
              const key = replyKey(item.id, k);
              let reply = ans.cached.get(key);
              if (!reply) {
                let context = contexts.cached.get(key);
                if (!context) {
                  ui.move({ suite, phase: '检索', id: key }, true);
                  const ret = await retriever.retrieve({ question: step.user, now: step.time }, visible, scope, baseScope,
                    { suite, tag: key, session, persona }, recent, recentTurns, config.deliveryDedup?[...seenDeliveryKeys]:[]);
                  context = { id: item.id, k, persona, cutoff_turn: position, visible_until: visible, ...ret,
                    prompt: ret.deliveryMode==='hooks'?JSON.stringify(ret.hooks):ret.snippets.join('\n\n'), leak_turns_after_visible: [] };
                  contexts.add(context);
                }
                reply = { ...context, user: step.user, time: step.time,
                  ...await answerer.answer({ question: step.user, now: step.time }, context, { suite, tag: key, session, recent, persona, scopeId: scope }) };
                delete reply.snippets;
                delete reply.prompt;
                ans.add(reply);
                metric.answeredReplies++;
              }
              if(config.deliveryDedup)for(const dk of reply.deliveryKeys??[])seenDeliveryKeys.add(dk);
              if (k < steps(item).length - 1) {
                await capturePair(memory, profile, sourceCatalog, { user: step.user, assistant: reply.answer, time: step.time }, scope, ++visible, scope, persona);
                recentTurns.add(visible);
                recent.push('用户：' + step.user, '助手：' + reply.answer);
              }
            }
            metric.answered++;
            ui.move({ suite, phase: '答题完成', id: item.id }, true);
          } catch (error) {
            onError(error, { suite, phase: error.phase ?? 'question', id: item.id, persona });
            if (error.phase === 'dreaming') console.warn(`[sanitize] 跳过 dreaming 阶段错误 ${error.code}: ${error.message}`);
            if (suiteFatal(error)) throw error;
          }
        };

        const batchConcurrency = suite === 'natural' ? 1 : itemWorkers;
        await runPool(group.items, batchConcurrency, runItem);
      }
    } finally {
      try { await opened?.session.close(); }
      finally { await rm(temporary, { recursive: true, force: true }); }
    }
  });
}

function pythonCommand() {
  const detections = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']];
  for (const [program, ...args] of detections) {
    const call = spawnSync(program, [...args, '-c', 'import sys; sys.exit(sys.version_info < (3, 10))'], { stdio: 'ignore' });
    if (call.status === 0) return [program, ...args];
  }
  throw new Error('需要 Python 3.10 或更新版本用于运行上游评分程序');
}

async function gradeSuite(suite, folder, config, py, gateway, ui, onError) {
  const [program, ...args] = py;
  abort.signal.throwIfAborted();
  const childEnv = { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
  delete childEnv.OPENCODE_GO_API_KEY;
  const judgeConcurrency = String(config.concurrency ?? 4);
  const child = spawn(program, [...args, '-u', path.join(here, 'grade.py'), suite, folder, config.judgeModel, judgeConcurrency],
    { cwd: root, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin.on('error', () => {});
  child.stderr.on('data', data => onError(new Error(data.toString('utf8').trim()), { suite, phase: 'python' }));
  const inflight = new Set();
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    const request = JSON.parse(line);
    if (request.type === 'chat') {
      const p = (async () => {
        try {
          const result = await gateway.chat({ ...request, suite, session: config.run + '/judge/' + suite + '/' + request.tag });
          if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ req_id: request.req_id, result }) + '\n');
        } catch (error) {
          if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ req_id: request.req_id, error: gateway.redact(error.message), code: error.code }) + '\n');
        }
      })();
      inflight.add(p);
      p.finally(() => inflight.delete(p));
    } else if (request.type === 'progress') {
      ui.stats[suite].scored = request.scored;
      ui.move({ suite, phase: '判分', id: request.id }, true);
    } else if (request.type === 'error') {
      onError(Object.assign(new Error(request.message), { code: request.code }), { suite, phase: 'judge', id: request.id });
    }
  }
  await Promise.allSettled([...inflight]);
  const status = await finished;
  abort.signal.throwIfAborted();
  if (status !== 0) throw new Error('判分程序退出，代码 ' + status);
}

function reports(out, config, ui) {
  const result = { scope: 'public', upstream_commit: readFileSync(path.join(upstream, 'COMMIT'), 'utf8').trim(),
    config, suites: {}, progress: ui.stats };
  const lines = ['# CHE Memory Benchmark', '', '公开题库本地自测 · ' + config.mode, '', '| 题组 | 作答 | 判分 | 得分 |', '|---|---:|---:|---|'];
  for (const suite of config.selected) {
    const file = path.join(out, suite, 'summary.json');
    const metric = ui.stats[suite];
    const score = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    result.suites[suite] = score;
    const display = !score ? '等待判分' : suite === '1.0' ? `${score.passed}/${score.scored} 通过`
      : suite === '2.1' ? Object.entries(score.boards).map(([id, b]) => id + ' 加权 A ' + (b.A_weighted_pct ?? '待评分')).join('，')
      : '自然用记忆 A ' + (score.metrics.A_nat?.toFixed(2) ?? '待评分');
    lines.push(`| ${suite} | ${metric.answered}/${metric.expected} | ${score?.scored ?? 0}/${metric.expected} | ${display} |`);
  }
  result.memory_materials = {};
  for (const suite of config.selected) {
    const file = path.join(out, suite, 'answers.jsonl');
    const counts = { replies_with_dreaming: 0, raw: 0, record: 0, dreaming: 0, synthesis: 0 };
    if (existsSync(file)) for (const row of journal(file).cached.values()) {
      if (row.materialCounts?.dreaming?.delivered) counts.replies_with_dreaming++;
      for (const kind of ['raw', 'record', 'dreaming', 'synthesis']) counts[kind] += row.materialCounts?.[kind]?.delivered ?? 0;
    }
    result.memory_materials[suite] = counts;
  }
  lines.push('', '| 题组 | 使用历史整理的回复 | 原话 | 结构化记录 | Dreaming | 本题综合 |',
    '|---|---:|---:|---:|---:|---:|');
  for (const [suite, counts] of Object.entries(result.memory_materials))
    lines.push(`| ${suite} | ${counts.replies_with_dreaming} | ${counts.raw} | ${counts.record} | ${counts.dreaming} | ${counts.synthesis} |`);
  const boards = result.suites['2.1']?.boards;
  const natural = result.suites.natural;
  const scores = [boards?.M01?.S_public, boards?.M02?.S_public, natural?.S_public];
  if (scores.every(Number.isFinite)) {
    const [short, long, naturalScore] = scores;
    result.composite_2_1_public = { score: Number((short * 0.375 + long * 0.375 + naturalScore * 0.25).toFixed(3)),
      weights: { short: 0.375, long: 0.375, natural: 0.25 } };
    lines.push('', '2.1 公开集三榜综合分 ' + result.composite_2_1_public.score);
  }
  if (boards || natural) {
    lines.push('', '| 2.1 榜 | 加权 A | 估算 C（元） | S |', '|---|---:|---:|---:|');
    for (const [id, score] of Object.entries(boards ?? {}))
      lines.push(`| ${id} | ${score.A_weighted_pct?.toFixed(2) ?? '—'} | ${score.cost_cny.total_C ?? '—'} | ${score.S_public ?? '—'} |`);
    if (natural) lines.push(`| 自然用记忆 | ${natural.metrics.A_nat?.toFixed(2) ?? '—'} | ${natural.cost_cny.total_C ?? '—'} | ${natural.S_public ?? '—'} |`);
  }
  const ledger = path.join(out, 'usage.jsonl');
  result.usage = {};
  if (existsSync(ledger)) for (const row of readRows(ledger)) {
    const u = result.usage[row.phase] ??= { calls: 0, input_tokens: 0, output_tokens: 0, calls_missing_usage: 0 };
    u.calls++;
    u.input_tokens += row.prompt_tokens ?? 0;
    u.output_tokens += row.completion_tokens ?? 0;
    u.calls_missing_usage += Number(row.prompt_tokens === null || row.completion_tokens === null);
  }
  writeFileSync(path.join(out, 'summary.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(path.join(out, 'report.md'), lines.join('\n') + '\n');
}

async function main() {
  const config = options();
  if (!config) return;
  if(config.planOnly){validateInputs();console.log(JSON.stringify(config,null,2));return;}
  delete config.planOnly;
  const folder = path.join(root, 'runs', config.run);
  mkdirSync(folder, { recursive: true });
  const lock = await acquireWriterLock(path.join(folder, '.runner'), { recoverStale: true });
  const ui = progress(folder, config.selected);
  const logPath = path.join(folder, 'errors.jsonl');
  const usagePath = path.join(folder, 'usage.jsonl');
  if (!existsSync(logPath)) writeFileSync(logPath, '');
  if (!existsSync(usagePath)) writeFileSync(usagePath, '');
  let scrub = text => String(text).replace(/(?:oc_sk_|sk-)[A-Za-z0-9_-]+/g, '[redacted]');
  const onError = (error, fields) => {
    const row = { timestamp: new Date().toISOString(), ...fields, code: error.code ?? error.name,
      message: scrub(error.message), ...(error.stack ? { stack: scrub(error.stack) } : {}), ...(error.retryAt ? { retry_at: new Date(error.retryAt).toISOString() } : {}) };
    appendFileSync(logPath, JSON.stringify(row) + '\n', { flush: true });
    console.error(`[错误] ${row.suite ?? ''} ${row.phase} ${row.id ?? ''} ${row.code}: ${row.message}`);
  };
  let configured = false;
  try {
    const metadata = path.join(folder, 'configuration.json');
    const credentials = await providerConfig();
    if (config.enableExtract||config.semanticPrecompute) process.env.CHE_BENCH_ACTIVE_KEY = credentials.key;
    if(config.reranker?.apiKeyEnv&&!process.env[config.reranker.apiKeyEnv])throw new Error('请配置 '+config.reranker.apiKeyEnv);
    if(config.embeddings?.apiKeyEnv&&!process.env[config.embeddings.apiKeyEnv])throw new Error('请配置 '+config.embeddings.apiKeyEnv+' 或使用 --no-embeddings');
    config.endpoint = credentials.url.href;
    const { concurrency: _ignoreConc, ...stableConfig } = config;
    const sessionConfig = { ...stableConfig, endpoint: credentials.url.href, upstream_commit: readFileSync(path.join(upstream, 'COMMIT'), 'utf8').trim() };
    if (existsSync(metadata)) {
      const prev = JSON.parse(readFileSync(metadata, 'utf8'));
      delete prev.concurrency;
      if (JSON.stringify(prev) !== JSON.stringify(sessionConfig))
        throw new Error('这个运行目录的模型、题组或配置已固定，请使用新的 --run 名称');
    }
    writeFileSync(metadata, JSON.stringify(sessionConfig, null, 2) + '\n');
    configured = true;
    const logUsage=row=>appendFileSync(usagePath, JSON.stringify({ timestamp: new Date().toISOString(), ...row }) + '\n', { flush: true });
    const gateway = provider(credentials, abort.signal, onError,
      logUsage,
      event => ui.move(event, true));
    scrub = gateway.redact;
    const py = pythonCommand();
    validateInputs();
    const inputs = new Map(config.selected.map(suite => [suite, loadInput(suite, config.smoke)]));
    for (const [suite, { items }] of inputs) {
      ui.stats[suite].expected = items.length;
      ui.stats[suite].expectedReplies = items.reduce((sum, item) => sum + replySteps(suite, item).length, 0);
    }
    for (const [suite, data] of inputs) {
      const out = path.join(folder, suite);
      mkdirSync(out, { recursive: true });
      await runSuite(suite, data, out, config, gateway, ui, onError, logUsage);
      if (ui.stats[suite].answeredReplies) await gradeSuite(suite, out, config, py, gateway, ui, onError);
      reports(folder, config, ui);
    }
    const complete = Object.values(ui.stats).every(value => value.expected > 0 && value.expected === value.scored);
    ui.move({ phase: complete ? '完成' : '部分完成，可继续' }, true);
    if (!complete) process.exitCode = 2;
  } catch (error) {
    onError(error, { phase: 'run' });
    ui.move({ phase: '已暂停，可继续' }, true);
    process.exitCode = error.code === 'INTERRUPTED' ? 130 : 1;
  } finally {
    ui.close();
    try { if (configured) reports(folder, config, ui); }
    finally { await lock.release(); }
    console.log('输出目录 ' + folder);
  }
}

main().catch(error => { console.error(String(error.message).replace(/oc_sk_[A-Za-z0-9_-]+/g, '[redacted]')); process.exitCode = 1; });
