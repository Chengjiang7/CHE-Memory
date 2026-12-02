// [V6 ARCH-NOTE] MemoryRuntime 的实际职责是提示词注册、结构化合同、工具和调用预算；它不是 openSession 的完整产品运行实例。
// 若未来引入唯一 Runtime Factory，需明确区分现有类名与目标架构角色。
import { issue } from '../../../memory-filestore/src/storage/fsio.mjs';
import { PromptRegistry, validateSchema } from './prompts.mjs';
import { reconstructMemory } from '../cognition/reconstructor.mjs';

// Provider usage is authoritative where supplied; otherwise count UTF-8 bytes conservatively.
const size = value => Buffer.byteLength(JSON.stringify(value ?? ''), 'utf8');
export class MemoryRuntime {
  constructor(registry = new PromptRegistry()) { this.prompts = registry; }
  contract(key) { return this.prompts.get(key); }
  async run(key, execute) { const contract=this.contract(key); return execute(contract); }
  validate(key,direction,value){return validateSchema(this.contract(key)[direction+'Schema'],value);}
  async tool(key,name,input,handler){
    const c=this.contract(key);
    if(!c.tools.includes(name)||typeof handler!=='function')throw issue('AUTHORITY_REJECTED','runtime.tool','tool not allowed: '+name);
    validateSchema(c.toolSchemas[name],input);
    return handler(input);
  }
  async structured(key,input,generate,{meter=this.budget(key),validate,metadata={}}={}){
    this.validate(key,'input',input);
    const c=this.contract(key);
    const parse=data=>{let parsed;try{const content=data.choices?.[0]?.message?.content;if(typeof content!=='string')throw new Error('missing');parsed=JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g,''));}catch{throw issue('MEMORY_MODEL_FORMAT','runtime.contract','invalid structured model response');}this.validate(key,'output',parsed);return validate?validate(parsed):parsed;};
    const data=await meter.call({...metadata,validateResponse:parse,messages:[{role:'system',content:c.instructions},{role:'user',content:JSON.stringify(input)}],response_format:{type:'json_object'},temperature:0},generate);
    return parse(data);
  }
  reconstruct(entries, options={}) {const input={entries,level:options.level??'L1',maxBytes:options.maxBytes??24000};this.validate('che.memory.reconstruct/v1','input',input);if(input.maxBytes<1||!['L0','L1','L2'].includes(input.level))throw issue('ADMISSION_REJECTED','runtime.reconstruct','invalid reconstruction settings');return this.validate('che.memory.reconstruct/v1','output',reconstructMemory(entries, options));}
  budget(key, { tokenBudget, maxSteps, tokensUsed = 0, calls = 0, onProgress } = {}) {
    const c=this.contract(key);
    const cap=Math.min(tokenBudget??Infinity,c.budget?.totalTokens??256000);
    const steps=Math.min(maxSteps??Infinity,c.budget?.maxSteps??1);
    if (!(cap>0) || !Number.isFinite(cap) || !Number.isInteger(steps) || steps<1 || !Number.isFinite(tokensUsed) || tokensUsed<0 || !Number.isInteger(calls) || calls<0) throw issue('ADMISSION_REJECTED','runtime.budget','invalid budget');
    const meter={ tokensUsed,calls,cap,steps,
      async call(request, generate, callContract=c) {
        if(!Array.isArray(request.messages)||!request.messages.length)throw issue('MEMORY_MODEL_FORMAT','runtime.contract','missing messages');
        const input=size(request.messages);
        const outputCap=Math.min(callContract.budget?.maxTokens??2048,Math.floor(cap-meter.tokensUsed-input));
        if(meter.calls>=steps || outputCap<1) throw issue('MEMORY_BUDGET_EXHAUSTED','runtime.budget','model call budget exhausted');
        // Reserve the maximum model output before invoking the remote endpoint. A failed or interrupted
        // call may already have been billed; retain the reservation across checkpoint recovery.
        const reserved=input+outputCap;
        meter.calls++; meter.tokensUsed+=reserved;
        await onProgress?.({tokensUsed:meter.tokensUsed,calls:meter.calls});
        const data=await generate({...request,max_tokens:outputCap,modelTier:callContract.modelTier,contractId:`${callContract.id}/v${callContract.version}`,maxAttempts:1});
        const usage=data?.usage;
        const actual=Number.isFinite(usage?.total_tokens)?usage.total_tokens:
          Number.isFinite(usage?.prompt_tokens)&&Number.isFinite(usage?.completion_tokens)?usage.prompt_tokens+usage.completion_tokens:input+size(data);
        meter.tokensUsed+=Math.max(input,actual)-reserved; // never refund estimated input
        await onProgress?.({tokensUsed:meter.tokensUsed,calls:meter.calls});
        if(meter.tokensUsed>cap)throw issue('MEMORY_BUDGET_EXHAUSTED','runtime.budget','provider exceeded remaining budget');
        return data;
      }
    };return meter;
  }
}
