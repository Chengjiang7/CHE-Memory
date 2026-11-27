import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {openFileMemory} from '../src/file-store.mjs';
import {createMemoryTrust, canonicalSourceId} from '../src/trust.mjs';
import {definitionHash} from '../src/r31-domain.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const scope=(scopeId='main', subjectId='subject-1')=>({subjectId,readGrantIds:['grant'],
  computeDestinations:['model'],publishAudiences:[],policyVersion:1,memoryScopeId:scopeId});
const ingress=(key='k1',version='v1')=>({sourceSystem:'world',sourceNamespaceId:'n',
  sourcePartitionId:'p',sourceKey:key,sourceVersion:version,
  occurredAt:'2026-11-08T23:30:00+08:00',sourceTimeZone:'Asia/Shanghai'});
const context=(trust,s=scope(),i=ingress(),admin=false)=>trust.issue({caller:{instanceId:'mind',portId:'turn'},
  subjectId:s.subjectId,authorizedScope:s,grantRef:'grant',invocationId:'i',correlationId:'c',
  deliveryPurpose:{kind:'read',destinationId:'model'},ingress:i},{scopes:[s.memoryScopeId],admin});
const input=(s=scope(),i=ingress(),text='a memory')=>({subjectId:s.subjectId,scope:s,
  source:{sourceId:canonicalSourceId(i),sourceVersion:i.sourceVersion,
    contentHash:sha(text),mediaType:'text/plain'},sourceSystem:i.sourceSystem,sourceKey:i.sourceKey,
  capture:{mode:'inline_text',text,contentHash:sha(text)}});
const need=(s=scope(),q='a memory')=>({rawQuestion:q,answerSlots:[],hardConstraints:[],
  softClues:[],claimedPremises:[],intent:'exact',scope:s,completeness:'exhaustive_if_possible',
  budget:{maxTokens:1000,maxCandidates:20,graphVisits:20,deadlineMs:1000}});
async function setup(t,options={}){
  const folder=await mkdtemp(path.join(os.tmpdir(),'che-r31-'));
  const trust=createMemoryTrust(),config={dataRoot:path.join(folder,'data'),instanceId:'memory',trust,
    anchorPath:path.join(folder,'anchor/fence.json'),...options};
  const memory=await openFileMemory(config);
  t.after(async()=>{await memory.close();await rm(folder,{recursive:true,force:true});});
  return {memory,trust,config};
}
const draft=(ref,changes,id='d1')=>({draftId:id,actorId:'mind',authorityRef:'trusted',
  expectedVersions:[ref],sourceEvidence:[],recordChanges:changes,relationChanges:[],purpose:'amend'});
const record=(id,version,text,valid={})=>({ref:{id,version},subjectId:'subject-1',scope:scope(),world:'reported',
  sourceRefs:[],valid,commitSequence:0,payload:{kind:'process',processClass:'activity',label:text}});

// FIX-15/20: identical external source can be imported into independent memory scopes.
test('R31-FIX-15/20 source identity reuses physical source, but segregates record refs by scope',async t=>{
  const {memory,trust,config}=await setup(t);
  const s1=scope('main'),s2=scope('project'),i=ingress('shared');
  const a=await memory.port.ingest(input(s1,i,'shared body'),context(trust,s1,i));
  const b=await memory.port.ingest(input(s2,i,'shared body'),context(trust,s2,i));
  assert.notEqual(a.ref.id,b.ref.id);
  assert.equal(memory.inspect().records,2);
  const view1=await memory.port.recall(need(s1,'shared body'),context(trust,s1,i));
  const view2=await memory.port.recall(need(s2,'shared body'),context(trust,s2,i));
  assert.equal(view1.fragments.length,1);assert.equal(view1.fragments[0].scopeId,'main');
  assert.equal(view2.fragments.length,1);assert.equal(view2.fragments[0].scopeId,'project');
  await assert.rejects(memory.port.ingest(input(s1,i,'changed body'),context(trust,s1,i)),
    e=>e.code==='VERSION_CONFLICT');
  assert.equal(memory.inspect().sequence,2);
  await memory.close();
  const reopened=await openFileMemory(config);
  const duplicate=await reopened.port.ingest(input(s2,i,'shared body'),context(trust,s2,i));
  assert.equal(duplicate.status,'duplicate');assert.equal(duplicate.ref.id,b.ref.id);
  await reopened.close();
});

test('R31-FIX-05 same draftId changed input is an actual VERSION_CONFLICT, including after restart',async t=>{
  const {memory,trust,config}=await setup(t);
  const ctx=context(trust);
  const first=await memory.port.ingest(input(),ctx);
  const d=draft(first.ref,[record('n1',1,'v1')]);
  const receipt=await memory.port.apply(d,ctx);
  assert.deepEqual(await memory.port.apply(d,ctx),receipt);
  const changed=draft(first.ref,[record('n1',1,'tampered')]);
  await assert.rejects(memory.port.apply(changed,ctx),e=>e.code==='VERSION_CONFLICT');
  await memory.close();
  const resumed=await openFileMemory(config);
  assert.deepEqual(await resumed.port.apply(d,ctx),receipt);
  await assert.rejects(resumed.port.apply(changed,ctx),e=>e.code==='VERSION_CONFLICT');
  assert.equal(resumed.inspect().sequence,2);
  await resumed.close();
});

test('R31-FIX-07 record time ranges and asKnownAt preserve historical knowledge',async t=>{
  const {memory,trust}=await setup(t);
  const ctx=context(trust);
  const first=await memory.port.ingest(input(),ctx);
  const old=record('history',1,'old material',{start:'2026-11-01T00:00:00Z',end:'2026-11-08T00:00:00Z'});
  await memory.port.apply(draft(first.ref,[old],'history-1'),ctx);
  const historicalCommitTime=new Date().toISOString();
  await new Promise(resolve=>setTimeout(resolve,30));
  const newer=record('history',2,'new material',{start:'2026-11-08T00:00:00Z'});
  await memory.port.apply(draft(old.ref,[newer],'history-2'),ctx);
  const past=await memory.port.recall({...need(scope(),'old material'),asKnownAt:historicalCommitTime,
    validAt:'2026-11-05T00:00:00Z'},ctx);
  assert.equal(past.fragments.length,1);
  assert.deepEqual(past.fragments[0].memoryRef,old.ref);
  const current=await memory.port.recall({...need(scope(),'new material'),
    validAt:'2026-11-09T00:00:00Z'},ctx);
  assert.equal(current.fragments.length,1);
  assert.deepEqual(current.fragments[0].memoryRef,newer.ref);
  const oldAtCurrentKnowledge=await memory.port.recall({...need(scope(),'old material'),
    validAt:'2026-11-05T00:00:00Z'},ctx);
  assert.deepEqual(oldAtCurrentKnowledge.fragments[0].memoryRef,old.ref);
  const oldKnowledgeOfNew=await memory.port.recall({...need(scope(),'new material'),
    asKnownAt:historicalCommitTime,validAt:'2026-11-09T00:00:00Z'},ctx);
  assert.equal(oldKnowledgeOfNew.fragments.length,0);
});

test('R31-FIX-10 active versioned PredicateSpec validates roles and historical hash survives restart',async t=>{
  const {memory,trust,config}=await setup(t,{strictPredicates:true});
  const ctx=context(trust),admin=context(trust,scope(),ingress(),true);
  const a=await memory.port.ingest(input(),ctx);
  const pred={specKind:'predicate',id:'links',version:'1',description:'link two records',requires:[],
    family:'association',temporalSemantics:'timeless',evidenceSemantics:'optional',
    symmetry:'directed',structuralConstraints:[],roles:[
      {name:'from',cardinality:'one',endpoint:'record-ref',allowedKinds:['process']},
      {name:'to',cardinality:'one',endpoint:'record-ref',allowedKinds:['source']}]};
  pred.contentHash=definitionHash(pred);
  const broken={...pred,version:'bad',roles:undefined};
  broken.contentHash=definitionHash(broken);
  await assert.rejects(memory.admin.registerDefinition(broken,admin),e=>e.code==='ADMISSION_REJECTED');
  const ref=await memory.admin.registerDefinition(pred,admin);
  assert.deepEqual(await memory.admin.registerDefinition(pred,admin),ref);
  await assert.rejects(memory.admin.registerDefinition({...pred,description:'changed',
    contentHash:definitionHash({...pred,description:'changed'})},admin),e=>e.code==='VERSION_CONFLICT');
  await memory.admin.activateDefinition({subjectId:'subject-1',scopeId:'main',
    definitionRef:ref,enabled:true},admin);
  const p=record('process-record',1,'process content');
  const valid={ref:{id:'rel-links',version:1},predicate:'links',family:'association',
    roles:{from:p.ref,to:a.ref},scope:scope(),valid:{},status:'active',evidenceRefs:[]};
  await memory.port.apply({...draft(a.ref,[p],'d-roles'),relationChanges:[valid]},ctx);
  const wrong={...valid,ref:{id:'rel-bad',version:1},roles:{from:a.ref,to:p.ref}};
  await assert.rejects(memory.port.apply({...draft(p.ref,[],'d-bad'),relationChanges:[wrong]},ctx),
    e=>e.code==='ADMISSION_REJECTED' && e.message.includes('ROLE_KIND_MISMATCH'));
  const unknown={...valid,ref:{id:'rel-unknown',version:1},predicate:'undefined-predicate'};
  await assert.rejects(memory.port.apply({...draft(p.ref,[],'d-unknown'),relationChanges:[unknown]},ctx),
    e=>e.code==='ADMISSION_REJECTED');
  await memory.close();
  const resumed=await openFileMemory(config);
  assert.equal(resumed.inspect().definitions,1);
  assert.equal(resumed.inspect().activations,1);
  assert.equal(resumed.inspect().relations,1);
  await resumed.close();
});

test('R31-FIX-04 relation must cite a known exact ref version in legacy mode',async t=>{
  const {memory,trust}=await setup(t);
  const ctx=context(trust);
  const a=await memory.port.ingest(input(),ctx);
  const p=record('process',1,'something');
  const rel={ref:{id:'rel',version:1},predicate:'mentions',family:'association',
    roles:{from:p.ref,to:{id:a.ref.id,version:4}},scope:scope(),valid:{},status:'active',evidenceRefs:[]};
  await assert.rejects(memory.port.apply({...draft(a.ref,[p],'d-bad-ref'),relationChanges:[rel]},ctx),
    e=>e.code==='DANGLING_RELATION');
  assert.equal(memory.inspect().sequence,1);
  assert.equal(memory.inspect().relations,0);
});

test('R31 Host-managed strictPredicate bootstrap does not rewrite definitions on restart',async t=>{
  const {componentFactory}=await import('../../memory-host/src/component.mjs');
  const folder=await mkdtemp(path.join(os.tmpdir(),'che-r31-bootstrap-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const pred={specKind:'predicate',id:'links',version:'1',description:'links',requires:[],
    family:'association',roles:[
      {name:'from',cardinality:'one',endpoint:'record-ref',allowedKinds:['process']},
      {name:'to',cardinality:'one',endpoint:'record-ref',allowedKinds:['source']}],
    temporalSemantics:'timeless',evidenceSemantics:'optional',symmetry:'directed',structuralConstraints:[]};
  pred.contentHash=definitionHash(pred);
  const conf={dataRoot:path.join(folder,'data'),subjectId:'subject-1',memoryScopeId:'main',
    policyVersion:1,authorizedCallers:{mind:{grantRef:'grant',scopeIds:['main']}},
    strictPredicates:true,initialDefinitions:[pred],initialActivations:[
      {subjectId:'subject-1',scopeId:'main',definitionRef:{id:pred.id,version:pred.version,
        contentHash:pred.contentHash},enabled:true}]};
  const make=()=>componentFactory.create({configuration:conf,instanceId:'memory-1'});
  const component=await make();await component.start();
  const call=(operation,body)=>({id:operation+'1',correlationId:'corr',caller:{instanceId:'mind',portId:'turn'},
    parameters:{request:body}});
  const a=await component.ports().ingest.execute(call('ingest',input()));
  assert.equal(a.status,'succeeded');
  const p=record('r1',1,'process');
  const rel={ref:{id:'r-link',version:1},predicate:'links',family:'association',
    roles:{from:p.ref,to:a.value.ref},scope:scope(),evidenceRefs:[],valid:{},status:'active'};
  const result=await component.ports().apply.execute(call('apply',{
    ...draft(a.value.ref,[p],'first'),relationChanges:[rel]}));
  assert.equal(result.status,'succeeded',JSON.stringify(result.error));
  const unknown=await component.ports().apply.execute(call('apply',{
    ...draft(p.ref,[],'other'),relationChanges:[{...rel,ref:{id:'another',version:1},predicate:'unknown'}]}));
  assert.equal(unknown.status,'failed');
  assert.equal(unknown.error.code,'ADMISSION_REJECTED');
  await component.stop();
  const reopened=await make();await reopened.start();
  assert.equal((await reopened.ports().recall.invoke(call('recall',need(scope(),'process')))).status,'succeeded');
  await reopened.stop();
});

test('R31 scope ownership blocks relations to an unauthorized scope in legacy compatibility mode',async t=>{
  const {memory,trust}=await setup(t);
  const one=scope('main'),two=scope('private');
  const a=await memory.port.ingest(input(one),context(trust,one));
  const other=await memory.port.ingest(input(two,ingress('private'),'secret'),
    context(trust,two,ingress('private')));
  const rel={ref:{id:'cross',version:1},predicate:'mentions',family:'association',
    roles:{from:a.ref,to:other.ref},scope:one,evidenceRefs:[],valid:{},status:'active'};
  await assert.rejects(memory.port.apply({...draft(a.ref,[],'cross-attempt'),relationChanges:[rel]},
    context(trust,one)),e=>e.code==='DANGLING_RELATION');
  assert.equal(memory.inspect().relations,0);
});

test('R31 migration: unmodified P2 demo immutable ledger remains readable and source replay is idempotent',async t=>{
  const {cp}=await import('node:fs/promises');
  const folder=await mkdtemp(path.join(os.tmpdir(),'che-r31-p2-upgrade-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const dataRoot=path.join(folder,'data');
  await cp(fileURLToPath(new URL('../../../examples/demo-output/data', import.meta.url)),dataRoot,{recursive:true});
  const trust=createMemoryTrust(),store=await openFileMemory({dataRoot,instanceId:'memory',trust});
  const s={subjectId:'example-subject',readGrantIds:['host:example'],computeDestinations:['model'],
    publishAudiences:[],policyVersion:1,memoryScopeId:'example-scope'};
  const i={sourceSystem:'world-webhook',sourceNamespaceId:'example',sourcePartitionId:'route-example',
    sourceKey:'example-message-1',sourceVersion:'v1'};
  const ctx=trust.issue({caller:{instanceId:'mind',portId:'turn'},subjectId:s.subjectId,
    authorizedScope:s,grantRef:'host:example',invocationId:'i',correlationId:'c',ingress:i,
    deliveryPurpose:{kind:'read',destinationId:'model'}},{scopes:[s.memoryScopeId]});
  const current=store.state.sources.get(JSON.stringify([s.subjectId,s.memoryScopeId,
    canonicalSourceId(i),i.sourceVersion]));
  assert.equal(current.result.status,'stored');
  const rec=store.state.records.get(JSON.stringify([current.result.ref.id,current.result.ref.version]));
  const text=store.state.bodies.get(JSON.stringify([rec.ref.id,rec.ref.version])).toString('utf8');
  const replay={capture:{mode:'inline_text',text,contentHash:sha(text)},subjectId:s.subjectId,scope:s,
    source:{...current.source,contentHash:sha(text)},sourceSystem:i.sourceSystem,sourceKey:i.sourceKey};
  const duplicate=await store.port.ingest(replay,ctx);
  assert.equal(duplicate.status,'duplicate');
  assert.equal(duplicate.ref.id,current.result.ref.id);
  assert.equal(store.inspect().sequence,2);
  await store.close();
});
