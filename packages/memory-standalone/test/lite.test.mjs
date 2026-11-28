import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {defaultProfile,writeProfile,loadProfile} from '../src/profile.mjs';
import {openSession} from '../src/session.mjs';
import {graphBackend} from '../src/runtime/graph.mjs';
import {schemaBackend} from '../src/runtime/schema-backend.mjs';
import {vectorBackend} from '../../memory-filestore/src/index/usearch-backend.mjs';

test('Lite dependency boundary and explicit edition identity',()=>{
 assert.equal(graphBackend,'native');assert.equal(vectorBackend,'native');
 assert.ok(['native','ajv'].includes(schemaBackend));
 const env={...process.env,CHE_MEMORY_GRAPH_BACKEND:'native',CHE_MEMORY_VECTOR_BACKEND:'native'};
 const r=spawnSync(process.execPath,['packages/memory-standalone/bin/che-memory.mjs','version'],{cwd:new URL('../../../',import.meta.url),env,encoding:'utf8'});
 assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/"edition"\s*:\s*"lite"/);assert.match(r.stdout,/"version"\s*:\s*"1\.0\.0"/);
});

test('Lite default: capture without summary file or model call, lazy L0 and L2 survive restart',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'che-lite-'));const f=path.join(dir,'profile.json');let opened;
 try{
  const p=defaultProfile({instanceId:'lite-test',subjectId:'self'});assert.equal(p.summaryCache,'lazy');await writeProfile(f,p);
  opened=await openSession(await loadProfile(f));await opened.store.admin.openScope({scopeId:'main'},opened.auth.context(opened.store,{scopeId:'main'}));
  const text='唯一验证标识 lite741。后续条件是周六上午。';
  const r=await opened.session.capture({key:'lite-source',text,speakerId:'self'});assert.equal(r.status,'stored');
  await assert.rejects(fs.readdir(path.join(dir,'data','indexes','prepared-summaries')),{code:'ENOENT'});
  const l0=await opened.session.retrieve({question:'lite741',level:'L0',reconstructionPath:'precomputed'});assert.equal(l0.modelCalls,0);assert.match(l0.snippets.join(''),/lite741/);
  await opened.session.close();opened=await openSession(await loadProfile(f));
  const l2=await opened.session.retrieve({question:'lite741',level:'L2'});assert.equal(l2.modelCalls,0);assert.match(l2.snippets.join(''),/周六上午/);
 }finally{await opened?.session.close();await fs.rm(dir,{recursive:true,force:true});}
});
