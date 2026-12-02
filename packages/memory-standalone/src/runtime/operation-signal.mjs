// One cancellation context per admitted operation. Independent waiters are not merged.
import {AsyncLocalStorage} from 'node:async_hooks';
const context=new AsyncLocalStorage();
export function operationSignal(explicit){const inherited=context.getStore();return explicit&&inherited&&explicit!==inherited?AbortSignal.any([explicit,inherited]):explicit??inherited;}
export function withOperationSignal(signal,fn){const effective=operationSignal(signal);effective?.throwIfAborted();return effective?context.run(effective,fn):fn();}
