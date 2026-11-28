import { safeName } from '../packages/memory-filestore/src/storage/fsio.mjs';
import { MemoryRetriever } from '../packages/memory-standalone/src/cognition/retriever.mjs';

import { ANSWER_SYSTEM_PROMPT as answerSystem } from '../packages/memory-standalone/src/runtime/prompts.mjs';

/**
 * Thin benchmark adapter delegating all retrieval, Dreaming projection indexing,
 * due-date lookup, StateGraph multi-round search, and L0/L1/L2 reconstruction
 * directly to the plugin-native M05/M06 modules.
 */
export class MemoryAgent {
  constructor(memory, store, sourceCatalog, provider, { candidates, retrieverModel, rawOnly, autoFastPath = false, programmaticRetrieval=false, semanticReconstruction=false, level='L2', tokenBudget=256000,reconstructionPath='live',ranking={},maxBytes=64000 }) {
    this.sourceCatalog = sourceCatalog;
    this.memory=memory;this.ranking=ranking;this.maxBytes=maxBytes;
    this.provider = provider;
    this.candidates = candidates;
    this.retrieverModel = retrieverModel;
    this.rawOnly = rawOnly;
    this.autoFastPath = autoFastPath;
    this.programmaticRetrieval=programmaticRetrieval;this.semanticReconstruction=semanticReconstruction;this.level=level;this.tokenBudget=tokenBudget;this.reconstructionPath=reconstructionPath;
    this.retriever = memory.retriever ?? new MemoryRetriever(memory, store);
  }

  async retrieve(item, visibleUntil, scopeId, baseScope, trace, recent, recentTurns,seenDeliveryKeys=[]) {
    const visibility = { allowedScopes: new Set([scopeId, baseScope]), visibleUntil, now: item.now, recentTurns };
    const chat = this.rawOnly ? undefined : (req => this.provider.chat({ model: this.retrieverModel, ...req }));
    return this.memory.retrieve({
      question: item.question,
      now: item.now,
      scopeId,
      baseScope,
      candidatesLimit: this.candidates,
      rawOnly: this.rawOnly,
      recent,
      chat: this.programmaticRetrieval?undefined:chat,
      semantic:this.semanticReconstruction,reconstructionChat:this.semanticReconstruction?chat:undefined,tokenBudget:this.tokenBudget,
      trace,
      sourceCatalog: this.sourceCatalog,
      visibility,
      maxRounds: 2,
      autoFastPath: this.autoFastPath,
      level: this.level,reconstructionPath:this.reconstructionPath,
      maxBytes: this.maxBytes,ranking:this.ranking,seenDeliveryKeys,programmatic:this.programmaticRetrieval,
    });
  }
}

export class AnswerAgent {
  constructor(provider, model, { enableMindTools = false, memory = null } = {}) {
    this.provider = provider;
    this.model = model;
    this.enableMindTools = enableMindTools;
    this.memory = memory;
  }

  async answer(item, retrieval, { suite, tag, session, recent, persona, scopeId = 'main' }) {
    const officialRecent = recent.length ? '\n\n【当前会话】\n' + recent.join('\n') : '';
    const memoryText = retrieval.deliveryMode==='hooks'?JSON.stringify(retrieval.hooks??[]):retrieval.snippets.join('\n\n');
    const user = `【记忆材料】\n${memoryText || '（无）'}${officialRecent}\n\n【现在】${item.now}\n用户：${item.question}`;
    const messages = [{ role: 'system', content: answerSystem }, { role: 'user', content: user }];
    // Hook-only evaluation exposes only returned hook IDs, never unrestricted search or writes.
    const toolkit = retrieval.deliveryMode==='hooks' && this.memory ? {
      definitions:[{type:'function',function:{name:'memory_open_hook',description:'Open a returned memory hook by its 1-based list index.',parameters:{type:'object',properties:{index:{type:'integer'}},required:['index']}}}],
      execute:async(name,args)=>{const hook=retrieval.hooks?.[args.index-1];if(name!=='memory_open_hook'||!Number.isSafeInteger(args.index)||!hook)throw new Error('invalid hook');const src=hook.sources?.[0];if(!src)return {status:'unavailable'};return this.memory.open({requestId:`hook-${args.index}`,source:{sourceId:src.sourceId,sourceVersion:src.sourceVersion,mediaType:'text/plain'},operation:'source.read',maxBytes:4000},{scopeId:src.scopeId});}
    } : (this.enableMindTools && this.memory?.mindTools) ? this.memory.mindTools(scopeId) : null;

    let data;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let hasUsage = false;
    const toolTrace = [];

    for (let round = 0; round < 3; round++) {
      const allowTools = toolkit && round < 2;
      data = await this.provider.chat({
        model: this.model,
        phase: 'answer',
        suite,
        tag: round > 0 ? `${tag}/tool-${round}` : tag,
        session,
        persona,
        messages,
        ...(allowTools ? { tools: toolkit.definitions } : {}),
      });
      if (data.usage?.prompt_tokens != null) {
        hasUsage = true;
        totalPromptTokens += data.usage.prompt_tokens;
        totalCompletionTokens += data.usage.completion_tokens ?? 0;
      }
      const msg = data.choices[0].message;
      const calls = allowTools && Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!calls.length) break;
      if (round === 1) {
        // Ensure next (final) round produces a natural user-facing reply without further tool calls
      }
      messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
      for (const call of calls) {
        let output;
        try {
          const parsedArgs = typeof call.function?.arguments === 'string'
            ? JSON.parse(call.function.arguments || '{}')
            : (call.function?.arguments ?? {});
          output = await toolkit.execute(call.function?.name, parsedArgs);
          toolTrace.push({ name: call.function?.name, ok: true });
        } catch (err) {
          output = { error: err.code ?? err.message };
          toolTrace.push({ name: call.function?.name, ok: false, error: output.error });
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id ?? `call_${round}`,
          content: JSON.stringify(output).slice(0, 4000),
        });
      }
    }

    const promptTokens = hasUsage ? totalPromptTokens : null;
    const completionTokens = hasUsage ? totalCompletionTokens : null;
    const count = text => Array.from(text).length;
    return {
      answer: String(data.choices[0].message.content ?? '').trim() || '抱歉，刚才检索记忆时没有整理出完整回复。',
      model: data.model ?? this.model,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      mem_tokens: promptTokens === null ? null : promptTokens * count(memoryText) / (count(answerSystem) + count(user)),
      prompt_sha256: safeName(JSON.stringify([answerSystem, user])),
      ...(toolTrace.length ? { tool_trace: toolTrace } : {}),
    };
  }
}
