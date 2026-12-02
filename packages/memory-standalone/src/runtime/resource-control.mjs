// [V6 ARCH-NOTE] 实例级模型准入、前后台车道、公平性及指标。AsyncLocalStorage 标记后台，WeakMap 将 store 绑定控制器。
// B01：先尝试可执行的准入，再检查实际等待容量；后台保留不了全部前台等待位。
// 统计用于反馈观测，当前固定参数并非已实证的全局最优调度。
// Instance-wide model admission: finite foreground preference, reserved foreground
// capacity, bounded waiting, cancellation, and observable service by lane.
import {AsyncLocalStorage} from 'node:async_hooks';
const context=new AsyncLocalStorage(),controllers=new WeakMap();
export const backgroundWork=fn=>context.run('background',fn);
export const bindResourceControl=(store,controller)=>controllers.set(store,controller);
export const resourceControlFor=store=>controllers.get(store);
export const withResourceAdmission=(store,fn,options)=>resourceControlFor(store)?.run(fn,options)??fn();
const laneStats=()=>({admitted:0,completed:0,failed:0,cancelled:0,rejected:0,waitMs:0,maxWaitMs:0,serviceMs:0});
export class ResourceControl{
 constructor({capacity=2,backgroundLimit=1,maxWaiting=128,foregroundWaitingReserve=maxWaiting>1?Math.max(1,Math.floor(maxWaiting/4)):0,foregroundBurst=4,backgroundAgeMs=2000,clock=()=>performance.now()}={}){
  if(!Number.isSafeInteger(capacity)||capacity<2||!Number.isSafeInteger(backgroundLimit)||backgroundLimit<1||backgroundLimit>=capacity||!Number.isSafeInteger(maxWaiting)||maxWaiting<1||!Number.isSafeInteger(foregroundWaitingReserve)||foregroundWaitingReserve<0||foregroundWaitingReserve>=maxWaiting||!Number.isSafeInteger(foregroundBurst)||foregroundBurst<1||!Number.isFinite(backgroundAgeMs)||backgroundAgeMs<0)throw Error('invalid resource bounds');
  Object.assign(this,{capacity,backgroundLimit,maxWaiting,foregroundWaitingReserve,foregroundBurst,backgroundAgeMs,clock});this.waiting=[];this.active={foreground:0,background:0};this.stats={admitted:0,completed:0,failed:0,cancelled:0,rejected:0,waitMs:0,peakActive:0,peakWaiting:0};this.lanes={foreground:laneStats(),background:laneStats()};this.foregroundStreak=0;this.fairnessAdmissions=0;
 }
 count(lane,key,n=1){this.stats[key]+=n;this.lanes[lane][key]+=n;}
 snapshot(){const now=this.clock(),waiting={foreground:0,background:0},oldestWaitMs={foreground:0,background:0};for(const w of this.waiting){waiting[w.lane]++;oldestWaitMs[w.lane]=Math.max(oldestWaitMs[w.lane],now-w.at);}return {capacity:this.capacity,backgroundLimit:this.backgroundLimit,maxWaiting:this.maxWaiting,foregroundWaitingReserve:this.foregroundWaitingReserve,active:{...this.active},waiting,oldestWaitMs,lanes:structuredClone(this.lanes),fairnessAdmissions:this.fairnessAdmissions,...this.stats};}
 drain(){while(this.active.foreground+this.active.background<this.capacity){
   const fg=this.waiting.findIndex(w=>w.lane==='foreground'),bg=this.active.background<this.backgroundLimit?this.waiting.findIndex(w=>w.lane==='background'):-1;
   const fair=fg>=0&&bg>=0&&(this.foregroundStreak>=this.foregroundBurst||this.clock()-this.waiting[bg].at>=this.backgroundAgeMs);
   const i=fair||fg<0?bg:fg;if(i<0)return;
   const w=this.waiting.splice(i,1)[0];w.signal?.removeEventListener('abort',w.abort);if(w.signal?.aborted){this.count(w.lane,'cancelled');w.reject(w.signal.reason??Error('aborted'));continue;}
   if(w.lane==='background'){this.foregroundStreak=0;if(fair)this.fairnessAdmissions++;}else if(bg>=0)this.foregroundStreak++;else if(!this.waiting.some(x=>x.lane==='background'))this.foregroundStreak=0;
   this.active[w.lane]++;this.count(w.lane,'admitted');const wait=Math.max(0,this.clock()-w.at);this.count(w.lane,'waitMs',wait);this.lanes[w.lane].maxWaitMs=Math.max(this.lanes[w.lane].maxWaitMs,wait);this.stats.peakActive=Math.max(this.stats.peakActive,this.active.foreground+this.active.background);w.resolve();
  }}
 // [V6 ARCH-NOTE] Queue capacity is for waiting work, not immediate admissions.
 // Drain synchronously before checking actual waiters; preserve the existing fairness order.
 async run(fn,{lane=context.getStore()??'foreground',signal}={}){if(!['foreground','background'].includes(lane))throw Error('invalid resource lane');if(signal?.aborted){this.count(lane,'cancelled');signal.throwIfAborted();}
  await new Promise((resolve,reject)=>{const w={lane,signal,resolve,reject,at:this.clock()};w.abort=()=>{const i=this.waiting.indexOf(w);if(i<0)return;this.waiting.splice(i,1);this.count(lane,'cancelled');reject(signal.reason??Error('aborted'));this.drain();};signal?.addEventListener('abort',w.abort,{once:true});this.waiting.push(w);this.drain();
   const i=this.waiting.indexOf(w);if(i<0)return; // already admitted (or cancelled)
   const bgWaiting=this.waiting.filter(x=>x.lane==='background').length;
   if(this.waiting.length>this.maxWaiting||(lane==='background'&&bgWaiting>this.maxWaiting-this.foregroundWaitingReserve)){this.waiting.splice(i,1);signal?.removeEventListener('abort',w.abort);this.count(lane,'rejected');reject(Error('resource admission backlog full'));return;}
   this.stats.peakWaiting=Math.max(this.stats.peakWaiting,this.waiting.length);
  });
  const start=this.clock();try{signal?.throwIfAborted();const r=await fn();this.count(lane,'completed');return r;}catch(e){this.count(lane,signal?.aborted?'cancelled':'failed');throw e;}finally{this.lanes[lane].serviceMs+=Math.max(0,this.clock()-start);this.active[lane]--;this.drain();}
 }
}
