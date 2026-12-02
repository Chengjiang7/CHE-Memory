import path from 'node:path';
import { writeAtomic, readJSONIfExists, safeName, issue } from '../../../memory-filestore/src/storage/fsio.mjs';
import { acquireWriterLock } from '../../../memory-filestore/src/storage/lock.mjs';
import fs from 'node:fs/promises';

const inFlight=new Map();
// A successful remote response is replayable only for the same authorized task, input and configuration.
// In-flight requests have no exactly-once guarantee; reservations remain charged conservatively.
export class ModelJournal {
  constructor(root){this.root=path.resolve(root,'indexes','model-journal');}
  async withLock(fn){await fs.mkdir(this.root,{recursive:true});const lock=await acquireWriterLock(path.join(this.root,'.lock'),{recoverStale:true,waitMs:120000});try{return await fn();}finally{await lock.release();}}
  async usage(){return await readJSONIfExists(path.join(this.root,'usage.json'))??{calls:0,tokens:0,inputTokens:0,outputTokens:0,estimatedCostUsd:0,unknownUsageCalls:0,reservedCalls:0};}
  async invoke(args){
    const {identity,request,model,config,limits={},checkpointKey,contractId,validate,authorize=async()=>{},reservationInput,reservationOutput,signal}=args;
    signal?.throwIfAborted();await authorize();
    const file=path.join(this.root,'responses',safeName(JSON.stringify([identity,checkpointKey,contractId,model,config,request]))+'.json');
    if(!checkpointKey)return this.#dispatch(args,file);
    // Only equivalent reservations share in-flight dispatches. Each waiter separately
    // validates and reauthorizes the result. Caller abort does not abort other waiters.
    const key=JSON.stringify([file,limits,reservationInput,reservationOutput]);
    // Cancellation-bound generators have their own lifetime; do not merge them.
    if(signal)return this.#dispatch(args,file);
    let flight=inFlight.get(key);
    if(!flight){flight=this.#dispatch(args,file);inFlight.set(key,flight);flight.then(()=>{if(inFlight.get(key)===flight)inFlight.delete(key);},()=>{if(inFlight.get(key)===flight)inFlight.delete(key);});}
    const result=structuredClone(await flight);validate?.(result);await authorize();return result;
  }
  async #dispatch({request,model,limits={},checkpointKey,contractId,generate,validate,authorize=async()=>{},reservationInput,reservationOutput,signal},file){
    signal?.throwIfAborted();await authorize();
    if(checkpointKey){const saved=await readJSONIfExists(file);if(saved?.response){validate?.(saved.response);await authorize();return saved.response;}}
    const rates=limits.rates?.[model]??limits.rates?.default;
    if(limits.maxCostUsd!==undefined&&(!rates||![rates.input,rates.output].every(x=>Number.isFinite(x)&&x>=0)))throw issue('ADMISSION_REJECTED','runtime.cost','cost cap requires configured per-million input/output rates');
    for(const k of ['maxTokens','maxCalls','maxCostUsd'])if(limits[k]!==undefined&&(!Number.isFinite(limits[k])||limits[k]<0))throw issue('ADMISSION_REJECTED','runtime.cost','invalid cumulative budget: '+k);
    const input=reservationInput??Buffer.byteLength(JSON.stringify(request.messages??[]));const output=reservationOutput??request.max_tokens??2048;
    if(!Number.isSafeInteger(input)||input<0||!Number.isSafeInteger(output)||output<0)throw issue('ADMISSION_REJECTED','runtime.cost','invalid reservation');
    const cost=(i,o)=>rates?(i*rates.input+o*rates.output)/1e6:0;
    const reservation={input,output,tokens:input+output,cost:cost(input,output)};
    const counters=(u)=>{
      u.byModel??={};u.byContract??={};
      // Use own-property checks even when a model identifier equals an Object prototype key.
      const get=(map,key)=>{if(!Object.hasOwn(map,key))Object.defineProperty(map,key,{value:{calls:0,tokens:0,estimatedCostUsd:0,reservedCalls:0},enumerable:true,writable:true,configurable:true});return map[key];};
      return [get(u.byModel,model),get(u.byContract,contractId??'unclassified')];
    };
    const save=u=>writeAtomic(path.join(this.root,'usage.json'),JSON.stringify(u,null,2));
    await this.withLock(async()=>{const u=await this.usage();if(u.calls+1>(limits.maxCalls??Infinity)||u.tokens+reservation.tokens>(limits.maxTokens??Infinity)||u.estimatedCostUsd+reservation.cost>(limits.maxCostUsd??Infinity))throw issue('MEMORY_BUDGET_EXHAUSTED','runtime.cost','cumulative model budget exhausted');u.calls++;u.reservedCalls++;u.tokens+=reservation.tokens;u.inputTokens+=input;u.outputTokens+=output;u.estimatedCostUsd+=reservation.cost;for(const c of counters(u)){c.calls++;c.tokens+=reservation.tokens;c.estimatedCostUsd+=reservation.cost;c.reservedCalls++;}await save(u);});
    // Reservation I/O itself can outlive the caller's authorization/cancellation.
    // If no invocation of the provider has occurred, release the reservation. Once
    // generate() is entered, a thrown transport error is conservatively uncertain.
    try{signal?.throwIfAborted();await authorize();signal?.throwIfAborted();}
    catch(error){await this.withLock(async()=>{const u=await this.usage();u.calls--;u.reservedCalls--;u.tokens-=reservation.tokens;u.inputTokens-=input;u.outputTokens-=output;u.estimatedCostUsd-=reservation.cost;u.preDispatchCancelled=(u.preDispatchCancelled??0)+1;for(const c of counters(u)){c.calls--;c.reservedCalls--;c.tokens-=reservation.tokens;c.estimatedCostUsd-=reservation.cost;}await save(u);});throw error;}
    let response;
    try { response=await generate(); }
    catch(error){ // record an explicit uncertain dispatch; retain all conservative reservation counters
      await this.withLock(async()=>{const u=await this.usage();u.failedDispatches=(u.failedDispatches??0)+1;u.uncertainDispatches=(u.uncertainDispatches??0)+1;await save(u);});throw error;
    }
    const u=response?.usage;const split=Number.isFinite(u?.prompt_tokens)&&u.prompt_tokens>=0&&Number.isFinite(u?.completion_tokens)&&u.completion_tokens>=0;const inputOnly=reservationOutput===0&&Number.isFinite(u?.total_tokens)&&u.total_tokens>=0;const exact=split||inputOnly;
    const i=split?u.prompt_tokens:inputOnly?u.total_tokens:input,o=split?u.completion_tokens:inputOnly?0:output;
    await this.withLock(async()=>{const ledger=await this.usage();ledger.reservedCalls--;ledger.tokens+=i+o-reservation.tokens;ledger.inputTokens+=i-input;ledger.outputTokens+=o-output;ledger.estimatedCostUsd+=cost(i,o)-reservation.cost;if(!exact)ledger.unknownUsageCalls++;for(const c of counters(ledger)){c.tokens+=i+o-reservation.tokens;c.estimatedCostUsd+=cost(i,o)-reservation.cost;c.reservedCalls--;}await save(ledger);});
    // Validation before checkpointing prevents replay of invalid outputs.
    validate?.(response);await authorize();signal?.throwIfAborted();
    if(checkpointKey)await writeAtomic(file,JSON.stringify({response}));
    return response;
  }
}
