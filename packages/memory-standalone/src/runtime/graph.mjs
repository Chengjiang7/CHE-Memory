// [V6 ARCH-NOTE] 通用 StateGraph 执行和 FileCheckpointer，供部分模型/Agent 工作流使用。检查点不等同于 semantic 组织批次检查点或队列结算记录。
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic, readJSONIfExists, safeName, issue } from '../../../memory-filestore/src/storage/fsio.mjs';

export const END = '__END__';

// Lite: independent native executor; LangGraph.js architecture is a design reference only.
const requestedBackend = process.env.CHE_MEMORY_GRAPH_BACKEND ?? 'native';
if (!['auto','native'].includes(requestedBackend)) throw new Error('CHE-Memory Lite supports only the native graph backend; use Pro for LangGraph');
export const graphBackend = 'native';

/**
 * Lightweight file-backed Checkpointer (LangGraph-compatible pattern) for resumable multi-step runs.
 * Stored under derived state directory; safe to delete without affecting ledger authority.
 */
export class FileCheckpointer {
  constructor(dir) {
    this.dir = dir;
  }

  fileFor(threadId) {
    return path.join(this.dir, safeName(threadId) + '.checkpoint.json');
  }

  async load(threadId) {
    if (!this.dir || !threadId) return undefined;
    try {
      return await readJSONIfExists(this.fileFor(threadId));
    } catch {
      return undefined;
    }
  }

  async save(threadId, snapshot) {
    if (!this.dir || !threadId) return;
    await fs.mkdir(this.dir, { recursive: true });
    await writeAtomic(this.fileFor(threadId), JSON.stringify(snapshot, null, 2) + '\n');
  }

  async clear(threadId) {
    if (!this.dir || !threadId) return;
    await fs.rm(this.fileFor(threadId), { force: true }).catch(() => {});
  }
}

/**
 * Zero-dependency StateGraph runtime inspired by LangGraph.js:
 * - Deterministic node execution with state reducers/merging
 * - Conditional edges for autonomous tool/retrieval loops
 * - Recursion/step & token budget enforcement
 * - Optional file checkpointing for interrupt & resume
 */
export class StateGraph {
  constructor({ name = 'graph', entry } = {}) {
    this.name = name;
    this.entry = entry ?? null;
    this.nodes = new Map();
    this.edges = new Map();
  }

  addNode(name, handler) {
    if (name === END) throw issue('ADMISSION_REJECTED', 'runtime.graph', 'cannot register reserved END node');
    this.nodes.set(name, handler);
    if (!this.entry) this.entry = name;
    return this;
  }

  setEntryPoint(name) {
    this.entry = name;
    return this;
  }

  addEdge(from, to) {
    this.edges.set(from, () => to);
    return this;
  }

  addConditionalEdges(from, router) {
    this.edges.set(from, router);
    return this;
  }

  async invoke(initialState, {
    recursionLimit = 8,
    tokenBudget = Infinity,
    threadId,
    checkpointer,
    signal,
  } = {}) {
    if (!this.entry || !this.nodes.has(this.entry))
      throw issue('ADMISSION_REJECTED', 'runtime.graph', `graph ${this.name} has no valid entry node`);

    let state = { ...initialState };
    let current = this.entry;
    let step = 0;
    const trace = [];

    if (checkpointer && threadId) {
      const saved = await checkpointer.load(threadId);
      if (saved && saved.graph === this.name && saved.status === 'running' && saved.nextNode && this.nodes.has(saved.nextNode)) {
        state = { ...state, ...saved.state };
        current = saved.nextNode;
        step = saved.step ?? 0;
        if (Array.isArray(saved.trace)) trace.push(...saved.trace);
      }
    }

    while (current && current !== END) {
      signal?.throwIfAborted?.();
      if (step >= recursionLimit) {
        state = { ...state, _stoppedBy: 'recursion_limit', _steps: step };
        break;
      }
      if ((state._tokensUsed ?? 0) >= tokenBudget) {
        state = { ...state, _stoppedBy: 'token_budget', _steps: step };
        break;
      }
      const handler = this.nodes.get(current);
      if (!handler) throw issue('ADMISSION_REJECTED', 'runtime.graph', `unknown node ${current}`);

      const started = performance.now();
      const checkpointProgress = async patch => {
        state = { ...state, ...patch };
        if (checkpointer && threadId) await checkpointer.save(threadId, {
          graph: this.name, status: 'running', step, nextNode: current, state, trace,
          updatedAt: new Date().toISOString(),
        });
      };
      const patch = await handler(state, { step, recursionLimit, tokenBudget, signal, checkpointProgress });
      if (patch && typeof patch === 'object') state = { ...state, ...patch };
      step++;

      const router = this.edges.get(current);
      const next = router ? await router(state) : END;
      trace.push({ node: current, next, step, elapsedMs: Math.round(performance.now() - started) });

      if (checkpointer && threadId) {
        await checkpointer.save(threadId, {
          graph: this.name,
          status: next === END ? 'completed' : 'running',
          step,
          nextNode: next,
          state,
          trace,
          updatedAt: new Date().toISOString(),
        });
      }
      current = next;
    }

    return { state, steps: step, trace, stoppedBy: state._stoppedBy ?? 'completed' };
  }
}
