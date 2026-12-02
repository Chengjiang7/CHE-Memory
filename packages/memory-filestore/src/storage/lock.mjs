// [V6 ARCH-NOTE] Writer admission uses complete immutable owner records published by exclusive hard link.
// Recovery claims belong to a specific dead writer identity, not a global mutable recovery guard.
// This is local-filesystem/process coordination, not a distributed lease or a time-based lock steal.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { json, readJSON, syncDirectory, issue, safeName } from './fsio.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ownerRecord = () => ({pid:process.pid,host:os.hostname(),token:randomUUID(),openedAt:new Date().toISOString()});
const absent = e => e.code==='ENOENT';
async function readOwner(file) {
  try { return await readJSON(file); } catch(e) { if(absent(e))return undefined;throw e; }
}
const identity = owner => safeName(JSON.stringify([owner.host,owner.pid,owner.token??null,owner.openedAt??null]));
function alive(owner) {
  if(!owner||typeof owner.host!=='string'||!Number.isSafeInteger(owner.pid)||owner.pid===0)
    throw issue('AUTHORITY_REJECTED','writer-lock','Invalid owner record; refusing unsafe lock recovery');
  if(owner.host!==os.hostname())throw issue('AUTHORITY_REJECTED','writer-lock',`Writer lock held by another host ${owner.host}; refusing PID-based recovery`);
  if(owner.pid<0)return false; // explicit dead-owner fixture / marker
  try { process.kill(owner.pid,0);return true; }
  catch(e){if(e.code==='ESRCH')return false;if(e.code==='EPERM')return true;throw e;}
}
// Exclusive publication of a fully written record avoids the create-before-PID crash window.
// Requires a local filesystem supporting hard links (e.g. NTFS/ext4); never fall back to an unsafe overwrite.
async function publish(file,owner,{retainOnSyncFailure=false}={}) {
  const temp=path.join(path.dirname(file),`.lock-${randomUUID()}.tmp`);
  try {
    const handle=await fs.open(temp,'wx',0o600);
    try {await handle.writeFile(json(owner));await handle.sync();} finally {await handle.close();}
    try {await fs.link(temp,file);}catch(e){if(e.code==='EEXIST')return false;throw e;}
    try {await syncDirectory(path.dirname(file));}catch(e){if(!retainOnSyncFailure)await fs.unlink(file).catch(()=>{});throw e;}
    return true;
  } finally {await fs.unlink(temp).catch(()=>{}); /* temp is never authoritative */}
}

/** Acquire stable writer.lock. A live/unknown/foreign owner is never displaced. */
export async function acquireWriterLock(controlDir,{recoverStale=false,waitMs=0}={}) {
  await fs.mkdir(controlDir,{recursive:true});
  const lockFile=path.join(controlDir,'writer.lock'),deadline=Date.now()+Math.max(0,waitMs),owner=ownerRecord();
  for(;;){
    let acquired=await publish(lockFile,owner);
    if(!acquired&&recoverStale)acquired=await recoverStaleLock(controlDir,lockFile,owner);
    if(acquired){
      let releasePromise;
      return {token:owner.token,path:lockFile,release(){
        // Concurrent release calls share one operation; never unlink a successor's lock.
        return releasePromise??=(async()=>{
          const current=await readOwner(lockFile);
          if(current?.token!==owner.token)throw issue('AUTHORITY_REJECTED','writer-lock','Cannot release another writer lock');
          await fs.unlink(lockFile);await syncDirectory(controlDir);
        })();
      },async closeHandleOnly(){/* owner record has no open handle; retain the lock */}};
    }
    if(Date.now()<deadline){await sleep(25+Math.floor(Math.random()*50));continue;}
    let holder;try{holder=await readOwner(lockFile);}catch{holder=undefined;}
    throw Object.assign(new Error(`WRITER_LOCKED ${lockFile} held by pid=${holder?.pid??'unknown'} host=${holder?.host??'unknown'}`),{code:'EEXIST',phase:'writer-lock',path:lockFile,holder,storageCode:'WRITER_LOCKED'});
  }
}

async function recoverStaleLock(controlDir,lockFile,newOwner){
  const target=await readOwner(lockFile);
  if(!target||alive(target))return false;
  const targetId=identity(target),dir=path.join(controlDir,`recovery-${targetId}`),claim=ownerRecord();
  await fs.mkdir(dir,{recursive:true});
  // Immutable claims form a chain only for this stale writer. Do not unlink an abandoned
  // claim to take over: two recoverers could otherwise both remove a newly published claim.
  // Advance only past a demonstrably dead claimant. Once the target is gone the whole chain is disposable.
  let file;
  try{
    for(let n=0;;n++){
      file=path.join(dir,`claim-${n}.json`);
      if(await publish(file,claim,{retainOnSyncFailure:true}))break;
      const prior=await readOwner(file);
      if(!prior)return false;
      const settled=await readOwner(`${file}.settled`);
      if(settled?.token!==prior.token&&alive(prior))return false;
    }
  }catch(e){if(absent(e))return false;throw e;}
  let targetGone=false;
  try{
    const current=await readOwner(lockFile);
    if(!current||identity(current)!==targetId){targetGone=true;return false;}
    if(alive(current))return false;
    // Only the live claimant of this exact target can remove it. A normal contender
    // may win the newly vacant writer.lock; exclusive publish handles that race.
    await fs.unlink(lockFile);targetGone=true;
    return await publish(lockFile,newOwner);
  }finally{
    if(targetGone)await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});
    else await publish(`${file}.settled`,claim,{retainOnSyncFailure:true}); // never reuse a claim slot while the target exists
  }
}
