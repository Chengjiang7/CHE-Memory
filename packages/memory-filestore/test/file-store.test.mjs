import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile, cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { openFileMemory } from '../src/file-store.mjs';
import { createMemoryTrust, canonicalSourceId } from '../src/trust.mjs';

const sha = s => createHash('sha256').update(s).digest('hex');
const scope = (policyVersion=1,id='scope-1') => ({subjectId:'subject-1',readGrantIds:['host:memory'],
  computeDestinations:['model'],publishAudiences:[],policyVersion,memoryScopeId:id});
const inbound = (version='v1',key='msg-1') => ({sourceSystem:'world-webhook',sourceNamespaceId:'local',
  sourcePartitionId:'route1',sourceKey:key,sourceVersion:version});
const request = (text='记忆，中文原文\nsecond line',meta=inbound(),s=scope()) => ({
  capture:{mode:'inline_text',text,contentHash:sha(text)},
  source:{sourceId:canonicalSourceId(meta),sourceVersion:meta.sourceVersion,
    contentHash:sha(text),mediaType:'text/plain'},
  subjectId:'subject-1',scope:s,sourceSystem:meta.sourceSystem,sourceKey:meta.sourceKey,
});
const issuer = (trust,s=scope(),meta=inbound(),admin=false) => trust.issue({
  caller:{instanceId:'mind',portId:'turn'},invocationId:'i1',correlationId:'c1',
  subjectId:'subject-1',authorizedScope:s,grantRef:'host:memory',
  deliveryPurpose:{kind:'read',destinationId:'model'},ingress:meta
},{scopes:[s.memoryScopeId],admin});
const need = s => ({rawQuestion:'记忆',answerSlots:[],hardConstraints:[],softClues:[],claimedPremises:[],
  intent:'exact',scope:s,completeness:'exhaustive_if_possible',
  budget:{maxTokens:1000,maxCandidates:20,graphVisits:0,deadlineMs:1000}});
const openRequest = (ref,s) => ({requestId:'open',memory:ref,scope:s,
  purpose:{kind:'read',destinationId:'model'},maxTokens:1000});

async function setup(t){
 const temp=await mkdtemp(path.join(os.tmpdir(),'che-file-06-'));
 const dataRoot=path.join(temp,'data'), anchorPath=path.join(temp,'independent-anchor','fence.json');
 const trust=createMemoryTrust();
 const store=await openFileMemory({dataRoot,instanceId:'memory',anchorPath,trust});
 t.after(async()=>{await store.close();await rm(temp,{force:true,recursive:true});});
 return {temp,dataRoot,anchorPath,trust,store,ctx:issuer(trust)};
}

test('FST-01/02/03/14/22: real bytes, immutable commit, restart, dedupe, no DB',async t=>{
 const {dataRoot,anchorPath,trust,store,ctx}=await setup(t);
 const text='我们讨论 FileStore。\n第二行，Unicode：𠮷\n';
 const a=await store.port.ingest(request(text),ctx);
 assert.equal(a.status,'stored');assert.equal(a.sequence,1);
 const root=path.join(dataRoot,'memory','memory','ledger','commits');
 const dirs=await readdir(root);assert.equal(dirs.length,1);
 const dir=path.join(root,dirs[0]);
 const bodies=await readdir(path.join(dir,'bodies'));
 assert.equal(sha(await readFile(path.join(dir,'bodies',bodies[0]))),sha(text));
 assert.equal((await store.port.recall({...need(scope()),rawQuestion:'FileStore'},ctx)).fragments[0].content.text,text);
 await store.close();
 const resumed=await openFileMemory({dataRoot,instanceId:'memory',anchorPath,trust});
 const b=await resumed.port.ingest(request(text),ctx);
 assert.equal(b.status,'duplicate');assert.equal(b.sequence,a.sequence);assert.deepEqual(b.ref,a.ref);
 assert.equal(resumed.inspect().sequence,1);
 assert.equal((await resumed.port.open(openRequest(a.ref,scope()),ctx)).fragment.content.text,text);
 await resumed.close();
});

test('FST-04/06/17/18: apply atomically packages Record Relation Outbox; version conflict, checkpoint',async t=>{
 const {store,ctx,trust}=await setup(t);
 const a=await store.port.ingest(request(),ctx);
 const next={ref:{id:'rec-method',version:1},subjectId:'subject-1',world:'reported',
  scope:scope(),sourceRefs:[],payload:{kind:'process',processClass:'activity',label:'修改记忆'},valid:{},commitSequence:0};
 const rel={ref:{id:'rel-derived',version:1},predicate:'mentions',family:'association',
  roles:{from:next.ref,to:a.ref},evidenceRefs:[],scope:scope(),valid:{},status:'active'};
 const draft={draftId:'d1',actorId:'mind',authorityRef:'verified-in-host',expectedVersions:[a.ref],
  sourceEvidence:[],recordChanges:[next],relationChanges:[rel],purpose:'amend'};
 const receipt=await store.port.apply(draft,ctx);
 assert.equal(receipt.sequence,2);assert.equal(receipt.writtenRefs.length,2);
 assert.equal(store.inspect().relations,1);assert.equal(store.inspect().outbox.length,1);
 const duplicated=await store.port.apply(draft,ctx);assert.deepEqual(duplicated,receipt);
 assert.equal(store.inspect().sequence,2);
 const pending=store.inspect().outbox[0];
 const admin=issuer(trust,scope(),inbound(),true);
 const cp=await store.admin.checkpoint({workKey:pending.workKey,
  basedOnSequence:pending.basedOnSequence,processorVersion:'demo-v1',
  projection:{projectionId:'summary-1',derivedFrom:[a.ref],text:'summary'}},admin);
 assert.equal(cp.basedOnSequence,2);
 assert.equal(store.inspect().projectionWatermark,2);
 assert.equal(store.inspect().outbox.length,0);
 await assert.rejects(store.port.apply({...draft,draftId:'d2',expectedVersions:[{id:a.ref.id,version:2}]},ctx),
  e=>e.code==='VERSION_CONFLICT');
 assert.equal(store.inspect().sequence,3);
 const empty=await store.port.recall(need(scope(1,'unknown')),ctx).catch(e=>e);
 assert.equal(empty.code,'SCOPE_MISMATCH');
});

test('FST-07/09/16: second writer refused, immutable hash corruption diagnosed, forged grant denied',async t=>{
 const {dataRoot,anchorPath,store,trust,ctx}=await setup(t);
 const a=await store.port.ingest(request(),ctx);
 await assert.rejects(openFileMemory({dataRoot,anchorPath,instanceId:'memory',trust}),
   e=>e.code==='EEXIST');
 const forged=JSON.parse(JSON.stringify(ctx));
 await assert.rejects(store.port.open(openRequest(a.ref,scope()),forged),
   e=>e.code==='AUTHORITY_REJECTED');
 const root=path.join(dataRoot,'memory','memory','ledger','commits');
 const folder=(await readdir(root))[0];
 const bodyDir=path.join(root,folder,'bodies');
 await writeFile(path.join(bodyDir,(await readdir(bodyDir))[0]),'tampered');
 await store.close();
 await assert.rejects(openFileMemory({dataRoot,anchorPath,instanceId:'memory',trust}),
   /LEDGER_HASH_MISMATCH/);
});

test('FST-12/13: revoke filters at read; old backup cannot bypass outside policy fence',async t=>{
 const {temp,dataRoot,anchorPath,store,trust,ctx}=await setup(t);
 const a=await store.port.ingest(request(),ctx);
 const backup=path.join(temp,'backup-old');
 await cp(dataRoot,backup,{recursive:true,filter:src=>!src.endsWith('writer.lock')});
 const admin=issuer(trust,scope(),inbound(),true);
 const p=await store.admin.updatePolicy({scopeId:'scope-1',policyVersion:2,deletionEpoch:1,revoked:true,
   deletedRefs:[a.ref]},admin);
 assert.equal(p.sequence,2);
 const next=issuer(trust,scope(2));
 const view=await store.port.recall(need(scope(2)),next);
 assert.equal(view.fragments.length,0);
 assert.equal((await store.port.open(openRequest(a.ref,scope(2)),next)).reason,'access_denied');
 await store.close();
 await rm(dataRoot,{recursive:true,force:true});await cp(backup,dataRoot,{recursive:true});
 await assert.rejects(openFileMemory({dataRoot,instanceId:'memory',anchorPath,trust}),
   /STALE_BACKUP_POLICY_FENCE/);
});

test('FST-05: SIGKILL after rename before ACK, restart and same-source duplicate',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'che-kill-06-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const child=spawnSync(process.execPath,[fileURLToPath(new URL('./crash-worker.mjs', import.meta.url)),
  dir,'after-rename','ingest'],{encoding:'utf8'});
 assert.ok(child.signal==='SIGKILL'||(process.platform==='win32'&&child.status!==0),`signal=${child.signal} status=${child.status} stderr=${child.stderr}`);
 const trust=createMemoryTrust();
 const dataRoot=path.join(dir,'data');
 const store=await openFileMemory({dataRoot,instanceId:'memory',
  anchorPath:path.join(dir,'fence','anchor.json'),recoverStaleLock:true,trust});
 const meta=inbound(),ctx=issuer(trust);
 const again=await store.port.ingest(request(),ctx);
 assert.equal(again.status,'duplicate');assert.equal(again.sequence,1);
 assert.equal(store.inspect().sequence,1);
 await store.close();
});

test('FST-04 staging SIGKILL at records/relations/effects/before-rename never publishes half of apply',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'che-prekill-06-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 for(const [index,point] of ['written:records','written:relations','written:effects','before-rename'].entries()){
  const cut=path.join(dir,`point-${index}`);
  const child=spawnSync(process.execPath,[fileURLToPath(new URL('./crash-worker.mjs', import.meta.url)),
   cut,point,'apply'],{encoding:'utf8'});
  assert.ok(child.signal==='SIGKILL'||(process.platform==='win32'&&child.status!==0),`point=${point} signal=${child.signal} status=${child.status} stderr=${child.stderr}`);
  const trust=createMemoryTrust();
  const store=await openFileMemory({dataRoot:path.join(cut,'data'),instanceId:'memory',
   anchorPath:path.join(cut,'fence','anchor.json'),recoverStaleLock:true,trust});
  assert.equal(store.inspect().sequence,1,`point=${point}`);
  assert.equal(store.inspect().records,1,`point=${point}`);
  assert.equal(store.inspect().relations,0,`point=${point}`);
  assert.equal(store.inspect().outbox.length,0,`point=${point}`);
  assert.equal((await store.port.recall(need(scope()),issuer(trust))).fragments.length,1);
  await store.close();
 }
});

test('FST-15/17: source_reference_only lacks snapshot proof; unverifiable artifact deferred; no false absence',async t=>{
 const {store,ctx,trust}=await setup(t);
 const refInput=request('原件仅在外部来源');
 // R3.1 fixture conformance: the frozen R2.5.2 SourceHistoryAvailability is now validated at entry,
 // so the fixture carries every required field (behaviour under test is unchanged).
 refInput.capture={mode:'source_reference_only',availability:{sourceSystem:'world-webhook',sourceNamespaceId:'local',
  sourcePartitionId:'route1',retention:{mode:'provider_managed'},supportsHistoricalVersions:false,
  supportsClosedEnumeration:false,availability:'online',assessedAt:'2026-11-10T00:00:00Z',proofRef:'external-availability-1'}};
 const saved=await store.port.ingest(refInput,ctx);
 assert.equal(saved.status,'stored_reference_only');
 assert.equal(saved.durability,'source_bound');
 assert.equal((await store.port.ingest(refInput,ctx)).status,'stored_reference_only');
 const exact=await store.port.recall({...need(scope()),rawQuestion:'尚未核实的语句'},ctx);
 assert.equal(exact.assessment.status,'not_found');
 assert.equal(exact.assessment.stopReason,'source_coverage_unknown');
 assert.equal(exact.assessment.coverage.absenceProof,undefined);
 const meta=inbound('v2');
 const newInput=request('外部媒体',meta);
 newInput.capture={mode:'durable_artifact',contentHash:sha('外部媒体'),
  artifact:{provider:{instanceId:'world',portId:'read'},key:'source-a',lifetime:'persistent'}, // R2.5.2 requires lifetime
  durabilityEvidenceRef:'evidence-in-untrusted-text'};
 const postponed=await store.port.ingest(newInput,issuer(trust,scope(),meta));
 assert.equal(postponed.status,'deferred_to_source');
 assert.equal(store.inspect().sequence,1);
});

test('FST-17: exact lexical full-ledger query yields bounded absence, broad query remains best-effort',async t=>{
 const {store,ctx}=await setup(t);
 await store.port.ingest(request('海岸线：从东北向西南展开'),ctx);
 const absent=await store.port.recall({...need(scope()),rawQuestion:'山峦',completeness:'exhaustive_if_possible'},ctx);
 assert.equal(absent.fragments.length,0);
 assert.equal(absent.assessment.status,'absent_in_scope');
 assert.equal(absent.assessment.coverage.absenceProof.predicateMode,'exact-source-text');
 const found=await store.port.recall({...need(scope()),rawQuestion:'东北'},ctx);
 assert.equal(found.assessment.status,'found');
 assert.equal(found.fragments.length,1);
 const broad=await store.port.recall({...need(scope()),rawQuestion:'山峦',intent:'mixed'},ctx);
 // R3.1 intended behaviour change (现有源码盘点 conflict #2): P3 returned EVERY record as an answer to a
 // non-exact query ('found'). A broad query with no relevant candidate is now 'not_found'; recent records
 // may still be delivered as role:'context' (never evidence), and no absence proof is claimed.
 assert.equal(broad.assessment.status,'not_found');
 assert.equal(broad.assessment.evidence,'unassessed');
 assert.ok(broad.fragments.every(f=>f.role==='context' && f.limitations.includes('recency_context_not_evidence')));
 assert.equal(broad.assessment.coverage.absenceProof,undefined);
});

test('FST-12/18: pending projection Cut cannot checkpoint after policy epoch changed',async t=>{
 const {store,ctx,trust}=await setup(t);
 const first=await store.port.ingest(request(),ctx);
 const next={ref:{id:'rec-pending',version:1},subjectId:'subject-1',world:'reported',
   scope:scope(),sourceRefs:[],payload:{kind:'process',processClass:'activity',label:'待处理事件'},valid:{},commitSequence:0};
 await store.port.apply({draftId:'pending-after-policy',actorId:'mind',authorityRef:'host',
   expectedVersions:[first.ref],sourceEvidence:[],recordChanges:[next],relationChanges:[],purpose:'amend'},ctx);
 const work=store.inspect().outbox[0];
 const admin=issuer(trust,scope(),inbound(),true);
 await store.admin.updatePolicy({scopeId:'scope-1',policyVersion:2,deletionEpoch:1,revoked:true},admin);
 await assert.rejects(store.admin.checkpoint({workKey:work.workKey,basedOnSequence:work.basedOnSequence,
   processorVersion:'test',projection:{projectionId:'stale-project',text:'must not publish'}},admin),
   e=>e.code==='STALE_CUT_POLICY');
 assert.equal(store.inspect().projectionWatermark,0);
 assert.equal(store.inspect().outbox.length,1);
});

test('FST-09: manifest metadata is hash sealed, not only record bodies',async t=>{
 const {dataRoot,anchorPath,store,trust,ctx}=await setup(t);
 await store.port.ingest(request(),ctx);
 await store.close();
 const root=path.join(dataRoot,'memory','memory','ledger','commits');
 const folder=path.join(root,(await readdir(root))[0]);
 const manifestPath=path.join(folder,'manifest.json');
 const old=(await readFile(manifestPath,'utf8'));
 await writeFile(manifestPath,old.replace('"world-webhook"','"tampered-source"'));
 await assert.rejects(openFileMemory({dataRoot,anchorPath,instanceId:'memory',trust}),
  /LEDGER_HASH_MISMATCH seq=1 file=manifest.json/);
});
