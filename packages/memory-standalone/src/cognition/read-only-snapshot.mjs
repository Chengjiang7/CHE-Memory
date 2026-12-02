// [V6 ARCH-NOTE] These are query capabilities, not another copy of the knowledge
// store. Never expose a mutable Ledger or index owned by the shared read cache.
// Clone outputs at the query boundary, not the entire index at each read.
const copy=value=>structuredClone(value);
export function indexReader(index){
 const reader={get size(){return index.size;}};
 for(const name of ['access','aliasQueriesFor','confirmedRelationTurns','currentStateTurns','accountMemberTurns','findEntities','displayName'])reader[name]=(...args)=>copy(index[name](...args));
 return Object.freeze(reader);
}
export function ledgerReader(ledger,visible,day,{historical=false}={}){
 const subset=fn=>n=>visible(n)&&(typeof fn!=='function'||fn(n));
 const windows=ledger.visibleWindows(visible),rows=method=>copy(ledger[method]().filter(o=>o.window<windows));
 const opts=copy(ledger.opts);Object.freeze(opts.selfNames);Object.freeze(opts);
 return Object.freeze({opts,fullStateVisible:!historical&&windows===ledger.coverage().size,version:()=>ledger.version(),visibleWindows:fn=>ledger.visibleWindows(subset(fn)),
  view:(input={})=>copy(ledger.view({...input,day:input.day??day,visible:subset(input.visible)})),
  objects:()=>rows('objects'),links:()=>rows('links'),states:()=>rows('states'),aliases:()=>rows('aliases'),
  // Coverage/evolution are diagnostics of the committed ledger, not usable knowledge.
  // Keep failed/deleted windows visible to the maintenance consumer.
  coverage:()=>copy(historical?new Map([...ledger.coverage()].filter(([k])=>k<windows)):ledger.coverage()),evolution:()=>copy(historical?new Map([...ledger.evolution()].filter(([w,e])=>(e.provisionalEnd??((w+1)*ledger.opts.wave-1))<windows)):ledger.evolution()),
  uncoveredTurns:()=>ledger.uncoveredTurns().filter(visible),droppedTurns:()=>ledger.droppedTurns().filter(visible),
  gapFillState:({visibleWindows=windows}={})=>copy(ledger.gapFillState({visibleWindows:Math.min(visibleWindows,windows)})),
  // Explicit diagnostic snapshot, only for a fully visible ledger. No mutable state escapes.
  exportState:()=>{if(historical||windows!==ledger.coverage().size)throw Error('cannot export state outside the visible snapshot');return copy(ledger.exportState());}
 });
}
