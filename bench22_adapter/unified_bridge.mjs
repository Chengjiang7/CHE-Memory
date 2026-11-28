// Unified CHE-Memory Lite 2.2 Bridge (1+2+3 Fusion).
// Runs the real Node.js CHE-Memory-Lite plugin core (pure-file authoritative ledger,
// general Chinese calendar due_anchor, structured-r4 state/slot tracking, BM25,
// optional Ajv schema validation) while routing ALL model calls (embed/rerank/chat)
// back through the Python host's official bench22 Gateway via stdin/stdout JSON-RPC.
//
// Zero persona/suite/item_id awareness — 100% general-purpose.
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultProfile, writeProfile, loadProfile } from '../packages/memory-standalone/src/profile.mjs';
import { openSession } from '../packages/memory-standalone/src/session.mjs';
import { canonicalSourceId } from '../packages/memory-filestore/src/trust.mjs';
import { scoreDueAnchor, buildReminderRegex } from '../packages/memory-standalone/src/cognition/retriever.mjs';
import { schemaBackend, validateWithBackend } from '../packages/memory-standalone/src/runtime/schema-backend.mjs';
import { RETRIEVAL_SYSTEM_PROMPT } from '../packages/memory-standalone/src/runtime/prompts.mjs';
import { slotSignals, focusPassage } from '../packages/memory-standalone/src/cognition/structured-r4.mjs';

const CURATION_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    selected: {
      type: 'array',
      items: { type: 'integer' },
    },
  },
  required: ['selected'],
});

const POOL = 32;
const RERANK_TOP = 16;
const DUE_ANCHOR_MAX = 4;
const STATE_CAND_MAX = 2;
const RECENT_ANCHOR_MAX = 2;
const MAX_SELECTED = 8;

const reminderRegex = buildReminderRegex();

let root;
let opened;
let profile;
let histTurns = [];        // permanent history prefix ingested into Node file store
let histTexts = [];        // formatted turn text for history turns
let histMs = [];           // parsed timestamps (ms) for history turns
let histSignals = [];      // structured-r4 signals per history turn (state/slot/negation)
let tailTurns = [];        // ephemeral tail turns (after begin_tail); truncated in O(1) on rewind
let tailActive = false;
let catalog = new Map();

// Bidirectional JSON-RPC over stdin/stdout so ALL model calls execute inside Python Gateway
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lineQueue = [];
let lineWaiter = null;

rl.on('line', line => {
  if (lineWaiter) {
    const resolve = lineWaiter;
    lineWaiter = null;
    resolve(line);
  } else {
    lineQueue.push(line);
  }
});
rl.on('close', () => {
  if (lineWaiter) {
    const resolve = lineWaiter;
    lineWaiter = null;
    resolve(null);
  }
});

function nextLine() {
  if (lineQueue.length) return Promise.resolve(lineQueue.shift());
  return new Promise(resolve => { lineWaiter = resolve; });
}

function sendMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function callHost(rpc, payload) {
  sendMsg({ rpc, ...payload });
  const raw = await nextLine();
  if (raw === null) throw new Error('host closed during rpc ' + rpc);
  const msg = JSON.parse(raw);
  if (!msg.ok) throw new Error(msg.error || ('rpc failed: ' + rpc));
  return msg.result;
}

function focusedPreview(text, query, maxBytes) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s) <= maxBytes) return s;
  let prefix = '';
  let body = s;
  if (s.startsWith('[系统日历校验：') && s.includes('\n')) {
    const idx = s.indexOf('\n');
    prefix = s.slice(0, idx + 1);
    body = s.slice(idx + 1);
  }
  const budget = Math.max(240, maxBytes - Buffer.byteLength(prefix));
  return prefix + focusPassage(body, query, budget);
}

function fmtTurnText(t) {
  const head = `[第${t.turn}轮 ${t.time || ''}]`;
  return `${head}\n用户：${t.user ?? ''}\n助手：${t.assistant ?? ''}`;
}

function rrfFuse(rankings, k = 60) {
  const scores = new Map();
  for (const list of rankings) {
    for (let rank = 0; rank < list.length; rank++) {
      const idx = list[rank];
      scores.set(idx, (scores.get(idx) ?? 0) + 1 / (k + rank + 1));
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([idx]) => idx);
}

function parseJsonObj(text) {
  let s = String(text ?? '').trim();
  if (!s) return null;
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }
  try {
    const obj = JSON.parse(s);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    const m = s.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      const obj = JSON.parse(m[0]);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
    } catch {
      return null;
    }
  }
}

async function closeSession() {
  if (opened) {
    try { await opened.session.close(); } catch { /* ignore */ }
    opened = undefined;
  }
  if (root) {
    try { await rm(root, { recursive: true, force: true }); } catch { /* ignore */ }
    root = undefined;
  }
}

async function init() {
  await closeSession();
  root = await mkdtemp(path.join(os.tmpdir(), 'che-unified-22-'));
  profile = defaultProfile({ instanceId: 'bench22-unified', subjectId: 'bench-subject' });
  profile.summaryCache = 'lazy';
  profile.ruleFallback = false;
  profile.retrievalRanking = {
    stateCandidates: true,
    longTextIndex: true,
    expandAdjacent: false,
  };
  const file = path.join(root, 'profile.json');
  await writeProfile(file, profile);
  opened = await openSession(await loadProfile(file), { dreamingEnabled: false });
  histTurns = [];
  histTexts = [];
  histMs = [];
  histSignals = [];
  tailTurns = [];
  tailActive = false;
  catalog = new Map();
  return { schemaBackend };
}

async function ingest(turn) {
  if (!opened) throw new Error('not initialized');
  const expectedTurn = histTurns.length + tailTurns.length + 1;
  if (!Number.isInteger(turn.turn) || turn.turn !== expectedTurn) {
    throw new Error(`non-contiguous turn: got ${turn.turn}, expected ${expectedTurn}`);
  }
  const normTime = typeof turn.time === 'string' ? turn.time.trim().replace(' ', 'T') : '';
  if (!Number.isFinite(Date.parse(normTime))) {
    throw new Error('invalid turn time: ' + turn.time);
  }
  if (tailActive) {
    tailTurns.push(turn);
    return { count: expectedTurn, inTail: true };
  }
  for (const [role, speakerId] of [['user', 'bench-subject'], ['assistant', 'assistant']]) {
    const text = turn[role];
    if (typeof text !== 'string' || !text.length) continue;
    const key = `history/${turn.turn}/${role}`;
    await opened.session.capture(
      { key, text, speakerId, occurredAt: turn.time, timeZone: 'Asia/Shanghai' },
      { defer: true },
    );
    catalog.set(
      JSON.stringify([canonicalSourceId({ ...profile.source, sourceKey: key }), 'v1']),
      { turn: turn.turn, role, time: turn.time, scopeId: 'main' },
    );
  }
  const idx = histTurns.length;
  histTurns.push(turn);
  histTexts.push(fmtTurnText(turn));
  histMs.push(Date.parse(normTime));
  try {
    const sigs = slotSignals(String(turn.user ?? ''));
    histSignals.push(sigs.filter(s => s.key && s.attribute !== null));
  } catch {
    histSignals.push([]);
  }
  return { count: idx + 1, inTail: false };
}

function beginTail() {
  tailActive = true;
  return { count: histTurns.length + tailTurns.length, histCount: histTurns.length };
}

async function rewind(token) {
  const total = histTurns.length + tailTurns.length;
  if (!Number.isInteger(token) || token < 0 || token > total) {
    throw new Error(`invalid rewind token ${token} (total=${total})`);
  }
  // Fast O(1) path: rewinding tail turns (standard natural benchmark path)
  if (token >= histTurns.length) {
    tailTurns = tailTurns.slice(0, token - histTurns.length);
    if (tailTurns.length === 0) tailActive = false;
    return { count: token, fastRewind: true };
  }
  // Slow fallback: rewinding into permanent history prefix (rare / unit tests)
  const keep = histTurns.slice(0, token);
  await init();
  for (const t of keep) await ingest(t);
  return { count: token, fastRewind: false };
}

async function retrieve(req) {
  const { question, now, cutoff, vecTop = [], tag = '' } = req;
  const total = histTurns.length + tailTurns.length;
  if (cutoff !== total) {
    throw new Error(`cutoff mismatch: adapter has ${total}, cutoff=${cutoff}`);
  }
  const histN = histTurns.length;
  if (histN === 0) {
    return {
      selectedTurns: [],
      poolTurns: [],
      tailTurns: tailTurns.map(t => t.turn),
      schemaBackend,
    };
  }

  // 1. Node.js Lite plugin lexical + state retrieval (strictly scoped to history prefix <= histN)
  const nodeRes = await opened.session.retrieve({
    question,
    now,
    sourceCatalog: catalog,
    visibility: { allowedScopes: new Set(['main']), visibleUntil: histN, now, recentTurns: new Set() },
    programmatic: true,
    semantic: false,
    ranking: { stateCandidates: true, longTextIndex: true, expandAdjacent: false },
    level: 'L2',
    maxBytes: 128000,
    candidatesLimit: POOL,
    reconstructionPath: 'live',
  });
  const bmTop = [];
  const seenBm = new Set();
  for (const tnum of nodeRes.usedTurns ?? []) {
    const idx = tnum - 1;
    if (idx >= 0 && idx < histN && !seenBm.has(idx)) {
      seenBm.add(idx);
      bmTop.push(idx);
    }
  }

  // 2. Hybrid RRF fusion (Gateway Vector Top-K + Node Lite Lexical/LongText Top-K) -> Gateway Rerank
  const validVec = vecTop.filter(i => Number.isInteger(i) && i >= 0 && i < histN);
  const pool = rrfFuse([validVec, bmTop]).slice(0, POOL);
  let rrRes = [];
  if (pool.length) {
    try {
      rrRes = await callHost('rerank', { query: question, docs: pool.map(i => focusedPreview(histTexts[i], question, 900)), tag: `${tag}#rr` }) || [];
    } catch {
      rrRes = [];
    }
  }
  const ranked = Array.isArray(rrRes) && rrRes.length
    ? [...rrRes].sort((a, b) => (b.relevance_score ?? 0) - (a.relevance_score ?? 0)).slice(0, RERANK_TOP)
    : pool.slice(0, RERANK_TOP).map((_, index) => ({ index }));
  const primaryIndices = ranked
    .map(x => pool[x.index])
    .filter(i => Number.isInteger(i) && i >= 0 && i < histN);

  // 3. Stratified <=20 candidate budget:
  //    Primary (<=12) + Calendar due_anchor (<=4) + State/Slot (<=2) + Recent 24h (<=2)
  const seenIdx = new Set(primaryIndices);
  const cands = primaryIndices.map(i => ({
    idx: i,
    turn: histTurns[i].turn,
    time: histTurns[i].time ?? '',
    role: 'retrieved',
    text: histTexts[i],
  }));

  const nowMs = Date.parse(now);
  const day = typeof now === 'string' && now.length >= 10 ? now.slice(0, 10) : '';
  if (Number.isFinite(nowMs) && day) {
    const mDate = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const monthNum = mDate ? Number(mDate[2]) : null;
    const dayNum = mDate ? Number(mDate[3]) : null;
    const exactDateTokens = [
      day,
      mDate ? `${mDate[2]}-${mDate[3]}` : '',
      ...(monthNum && dayNum ? [`${monthNum}月${dayNum}日`, `${monthNum}月${dayNum}号`] : []),
    ].filter(Boolean);
    const tzDate = new Date(nowMs + 8 * 3600 * 1000);
    const wdChar = '日一二三四五六'[tzDate.getUTCDay()];

    // 3a. General Chinese calendar due_anchor (priority-sorted + 2-turn cluster dedup)
    const scoredDue = [];
    const recentEligible = [];
    for (let i = histN - 1; i >= 0; i--) {
      const occMs = histMs[i];
      if (!Number.isFinite(occMs) || occMs > nowMs) continue;
      if ((nowMs - occMs) <= 86400000 && !seenIdx.has(i) && recentEligible.length < RECENT_ANCHOR_MAX) {
        recentEligible.push(i);
      }
      const userTxt = String(histTurns[i].user ?? '');
      const pr = scoreDueAnchor(userTxt, nowMs, occMs, { reminderRegex, exactDateTokens, wdChar });
      if (pr >= 3) scoredDue.push({ pr, idx: i });
    }
    scoredDue.sort((a, b) => b.pr - a.pr || b.idx - a.idx);
    const duePicked = [];
    for (const item of scoredDue) {
      if (duePicked.length >= DUE_ANCHOR_MAX) break;
      if (duePicked.some(prev => Math.abs(prev - item.idx) <= 2)) continue;
      duePicked.push(item.idx);
    }
    for (const i of duePicked) {
      const badge = `[系统日历校验：该条原话中的目标日期恰好为今日 ${day}]\n`;
      if (!seenIdx.has(i)) {
        seenIdx.add(i);
        cands.push({ idx: i, turn: histTurns[i].turn, time: histTurns[i].time ?? '', role: 'due_anchor', text: badge + histTexts[i] });
      } else {
        const existing = cands.find(c => c.idx === i);
        if (existing) {
          existing.role = 'due_anchor';
          existing.text = badge + existing.text;
        }
      }
    }

    // 3b. State/slot revision candidates (up to 2): surface latest revision of any slot mentioned in primary hits
    const touchedKeys = new Set();
    for (const i of primaryIndices.slice(0, 6)) {
      for (const sig of histSignals[i] ?? []) touchedKeys.add(sig.key);
    }
    if (touchedKeys.size) {
      let addedState = 0;
      for (let i = histN - 1; i >= 0 && addedState < STATE_CAND_MAX; i--) {
        if (seenIdx.has(i)) continue;
        if ((histSignals[i] ?? []).some(sig => touchedKeys.has(sig.key))) {
          seenIdx.add(i);
          addedState++;
          cands.push({ idx: i, turn: histTurns[i].turn, time: histTurns[i].time ?? '', role: 'state_candidate', text: histTexts[i] });
        }
      }
    }

    // 3c. Recent 24h anchors (up to 2)
    for (const i of recentEligible) {
      if (seenIdx.has(i)) continue;
      seenIdx.add(i);
      cands.push({ idx: i, turn: histTurns[i].turn, time: histTurns[i].time ?? '', role: 'recent_anchor', text: histTexts[i] });
    }
  }

  // 4. Lightweight LLM curation & restraint gate via Python Gateway + Ajv/Native schema validation
  const listed = cands.map((c, idx) => ({
    id: idx + 1,
    turn: c.turn,
    time: c.time,
    role: c.role,
    text: focusedPreview(c.text, question, c.role === 'due_anchor' ? 1200 : 750),
  }));
  const tailLines = tailTurns.map(t => `用户：${t.user ?? ''}\n助手：${t.assistant ?? ''}`);
  const userPayload = JSON.stringify({
    now,
    question,
    current_conversation: tailLines,
    candidates: listed,
  });
  const messages = [
    { role: 'system', content: RETRIEVAL_SYSTEM_PROMPT },
    { role: 'user', content: userPayload },
  ];

  let pickedIndices = null;
  for (const attempt of [1, 2]) {
    const content = await callHost('chat', {
      messages,
      tag: attempt > 1 ? `${tag}#c${attempt}` : `${tag}#c`,
    });
    const parsed = parseJsonObj(content);
    if (!parsed) continue;
    const rawSel = parsed.selected;
    if (!Array.isArray(rawSel)) continue;
    const coerced = [];
    const seenIds = new Set();
    for (const v of rawSel) {
      const n = typeof v === 'boolean' ? -1 : Number.parseInt(String(v), 10);
      if (Number.isInteger(n) && n >= 1 && n <= cands.length && !seenIds.has(n)) {
        seenIds.add(n);
        coerced.push(n);
      }
    }
    if (rawSel.length && !coerced.length) continue;
    // Validate structured output through Lite's active schema backend (Ajv or Native)
    validateWithBackend(CURATION_SCHEMA, { selected: coerced }, '$.curation');
    pickedIndices = coerced.slice(0, MAX_SELECTED).map(n => cands[n - 1].idx);
    break;
  }
  if (pickedIndices === null) {
    pickedIndices = cands.slice(0, 4).map(c => c.idx);
  }
  const selectedTurns = [...new Set(pickedIndices)]
    .map(i => histTurns[i].turn)
    .sort((a, b) => a - b);

  return {
    selectedTurns,
    poolTurns: pool.map(i => histTurns[i].turn),
    tailTurns: tailTurns.map(t => t.turn),
    dueTurns: cands.filter(c => c.role === 'due_anchor').map(c => c.turn),
    stateTurns: cands.filter(c => c.role === 'state_candidate').map(c => c.turn),
    candCount: cands.length,
    schemaBackend,
  };
}

async function dispatch(req) {
  switch (req.op) {
    case 'init': return init();
    case 'ingest': return ingest(req.turn);
    case 'begin_tail': return beginTail();
    case 'rewind': return rewind(req.token);
    case 'retrieve': return retrieve(req);
    case 'close': await closeSession(); return {};
    default: throw new Error('unknown op: ' + req.op);
  }
}

try {
  while (true) {
    const raw = await nextLine();
    if (raw === null) break;
    if (!raw.trim()) continue;
    try {
      const req = JSON.parse(raw);
      const result = await dispatch(req);
      sendMsg({ ok: true, result });
      if (req.op === 'close') break;
    } catch (e) {
      sendMsg({ ok: false, error: String(e?.message ?? e) });
    }
  }
} finally {
  await closeSession();
}
