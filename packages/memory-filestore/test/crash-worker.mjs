import path from 'node:path';
import { createHash } from 'node:crypto';
import { openFileMemory } from '../src/file-store.mjs';
import { createMemoryTrust, canonicalSourceId } from '../src/trust.mjs';

const [root,at,op]=process.argv.slice(2);
const trust=createMemoryTrust();
const scope={subjectId:'subject-1',readGrantIds:['host:memory'],computeDestinations:['model'],
 publishAudiences:[],policyVersion:1,memoryScopeId:'scope-1'};
const ingress={sourceSystem:'world-webhook',sourceNamespaceId:'local',sourcePartitionId:'route1',
 sourceKey:'msg-1',sourceVersion:'v1'};
const ctx=trust.issue({caller:{instanceId:'mind',portId:'turn'},invocationId:'i1',correlationId:'c1',
 subjectId:'subject-1',authorizedScope:scope,grantRef:'host:memory',
 deliveryPurpose:{kind:'read',destinationId:'model'},ingress},{scopes:['scope-1']});
const options={trust,instanceId:'memory',dataRoot:path.join(root,'data'),
 anchorPath:path.join(root,'fence','anchor.json')};
const text='记忆，中文原文\nsecond line';
const req={capture:{mode:'inline_text',text,contentHash:createHash('sha256').update(text).digest('hex')},
 source:{sourceId:canonicalSourceId(ingress),sourceVersion:'v1',mediaType:'text/plain'},
 sourceSystem:'world-webhook',sourceKey:'msg-1',subjectId:'subject-1',scope};

let prior;
if(op==='apply') {
 const initial=await openFileMemory(options);
 prior=await initial.port.ingest(req,ctx);
 await initial.close();
}
const store=await openFileMemory({...options,faultAt:async point=>{
 if(point===at){console.log('KILL_POINT='+point);process.kill(process.pid,'SIGKILL');}
}});
if(op==='apply') {
 const record={ref:{id:'rec-atomic-2',version:1},subjectId:'subject-1',world:'reported',
  scope,sourceRefs:[],payload:{kind:'process',processClass:'activity',label:'原子更新'},valid:{},commitSequence:0};
 const relation={ref:{id:'rel-atomic-2',version:1},predicate:'mentions',family:'association',
  roles:{from:record.ref,to:prior.ref},evidenceRefs:[],scope,valid:{},status:'active'};
 await store.port.apply({draftId:'crash-draft-1',actorId:'mind',authorityRef:'host',
  expectedVersions:[prior.ref],sourceEvidence:[],recordChanges:[record],
  relationChanges:[relation],purpose:'amend'},ctx);
} else {
 await store.port.ingest(req,ctx);
}
await store.close();
