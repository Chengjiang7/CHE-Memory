import {prepareCognitiveChange,organizationEventId,organizationCheckpoint,nextOrganizationBatch} from './cognitive-change.mjs';
// [V6 ARCH-NOTE] Benchmark 自主组织回放适配。共享认知规划与校验不等于共享所有产品调度/持久化行为；修改应与产品 runSemanticOrganization 做冻结快照差分。
import {projectSemantic,assertProjectionTransition} from './semantic-projection.mjs';
import {organizationSettlement} from './organization-settlement.mjs';
// Inline evaluation adapter. Same planner, operation validators and projections as native Dreaming.
// Events here belong solely to the evaluator's existing in-memory semantic ledger, never a product authority.
import {projectOrganization,organizationBatches,planOrganization} from './organization.mjs';
export class OrganizationReplay {
 constructor(){this.events=[];}
 project(ledger,{visible,day,cut,evidence}){
  const seen=new Set(),events=this.events.filter(e=>e.boundary<=cut&&e.visibleTurns.every(visible)).sort((a,b)=>a.boundary-b.boundary||a.sequence-b.sequence).filter(e=>{if(seen.has(e.eventId))return false;seen.add(e.eventId);return true;}).map((e,i)=>({...e,sequence:i+1}));
  const organizationEvents=events.filter(e=>e.kind==='organization');
  const {rawView,baseView,view,topicProjection,structuralIssues,dependencyGraph,identities,organization}=projectSemantic({ledger,visible,day,topicEvents:events.filter(e=>e.kind==='topic'),organizationEvents,reviewEvolution:true});
  return {rawView,baseView,structuralIssues,dependencyGraph,identities,organization,view:{...view,topics:view.topics??[],experiences:view.experiences??[],relationCandidates:view.relationCandidates??[],identityCandidates:view.identityCandidates??[]},topicProjection,organizationEvents,ledger,evidence,throughSequence:cut,visibleWindows:ledger.visibleWindows(visible),lastVisibleTurn:cut,status:'ok'};
 }
 // Replay formed prefixes in causal order even when the evaluator imported all history at once.
 async runHistory(ledger,{visible,cut,evidence,nowAt,dayAt,callModel,tag}){
  const outcomes=[];let latest={status:'idle'};
  for(let boundary=ledger.opts.window;boundary<=cut;boundary+=ledger.opts.window){
   const scoped=n=>n<=boundary&&visible(n),now=nowAt(boundary),day=dayAt(boundary);
   if(!Number.isFinite(Date.parse(now)))continue;
   for(let step=0;step<256;step++){
    latest=await this.run(ledger,{visible:scoped,day,cut:boundary,evidence,now,callModel,tag:tag+'@'+boundary});
    if(latest.status==='retryable')return {...latest,boundary,outcomes};
    if(latest.status==='idle')break;
    if(latest.status==='completed')outcomes.push({boundary,...latest});
    if(step===255)return {status:'partial',reason:'batch_budget',boundary,outcomes};
   }
  }
  return {status:outcomes.length?'completed':'idle',outcomes};
 }
 async run(ledger,{visible,day,cut,evidence,now,callModel,tag}){
  const snapshot={visible,day,cut,evidence};let read=this.project(ledger,snapshot);
  const batch=nextOrganizationBatch(read,organizationBatches(read));if(!batch)return {status:'idle'};
  const plan=await planOrganization({read,batch,callModel,now,scopeStamp:['replay',cut],tag});if(plan.status!=='ready')return plan;
  const outcomes=[];const visibleTurns=Array.from({length:cut},(_,i)=>i+1).filter(visible);
  const commit=(kind,operation,allowed)=>{
   read=this.project(ledger,snapshot);const eventId=organizationEventId(batch,kind,operation);
   if(this.events.some(e=>e.eventId===eventId&&e.boundary===cut))return 'duplicate';
   const {objects,affected,...prepared}=prepareCognitiveChange(read,kind,operation,eventId,{model:operation.type!=='checkpoint',allowed});
   const ev={kind,eventId,...prepared,boundary:cut,visibleTurns,sequence:this.events.length+1,sourcesValid:true};
   if(kind==='organization'&&!['identity_candidate','checkpoint'].includes(operation.type)){
    const projected=projectOrganization(read.baseView,[...read.organizationEvents.filter(e=>!['identity_candidate','checkpoint'].includes(e.operation.type)),ev]);
    if(projected.invalid.includes(ev.eventId))throw Error('organization: operation rejected by replay');
   }
   this.events.push(ev);try{assertProjectionTransition(read,this.project(ledger,snapshot),eventId);}catch(error){this.events.pop();throw error;}return 'recorded';
  };
  for(const [kind,ops] of [['topic',plan.response.topics],['organization',plan.response.organization]])for(const op of ops){if(op?.type==='checkpoint'){outcomes.push({kind,status:'rejected',reason:'model checkpoint prohibited'});continue;}try{outcomes.push({kind,status:commit(kind,op,plan.allowed)});}catch(error){outcomes.push({kind,status:'rejected',reason:String(error.message).slice(0,160)});}}
  const unsettled=organizationSettlement(outcomes);if(unsettled)return unsettled;
  commit('organization',organizationCheckpoint(batch,plan.response));
  return {status:'completed',outcomes,batch:batch.bucket};
 }
}
