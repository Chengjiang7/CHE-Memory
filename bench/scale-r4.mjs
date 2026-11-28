import {mkdtemp,rm,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {defaultProfile,writeProfile,loadProfile} from '../packages/memory-standalone/src/profile.mjs';
import {openSession} from '../packages/memory-standalone/src/session.mjs';
const count=Number(process.argv[2]??1000);if(!Number.isSafeInteger(count)||count<10||count>100000)throw new Error('usage: node bench/scale-r4.mjs 1000');
const root=await mkdtemp(path.join(os.tmpdir(),'che-r4-scale-'));const profilePath=path.join(root,'profile.json');let opened;
const p=defaultProfile({subjectId:'scale-test',instanceId:'scale-test'});p.summaryCache=process.argv.includes('--disk-summaries')?'disk':'lazy';await writeProfile(profilePath,p);
const result={node:process.version,platform:process.platform,summaryCache:p.summaryCache,syntheticMessages:count,syntheticTurns:Math.floor(count/2),remoteModelCalls:0,mode:'normal capture, incremental indexing, reopen, exact-key query; synthetic data'};
let peak=0;const sample=()=>{peak=Math.max(peak,process.memoryUsage().rss);};
async function disk(dir){let bytes=0,files=0;for(const entry of await readdir(dir,{withFileTypes:true})){const f=path.join(dir,entry.name);if(entry.isDirectory()){const v=await disk(f);bytes+=v.bytes;files+=v.files;}else if(entry.isFile()){bytes+=(await stat(f)).size;files++;}}return{bytes,files};}
try{
 let start=performance.now();opened=await openSession(await loadProfile(profilePath),{dreamingEnabled:false});await opened.store.admin.openScope({scopeId:'main'},opened.auth.context(opened.store,{scopeId:'main'}));
 for(let i=0;i<count;i++){const k=`key${String(i).padStart(6,'0')}token`;await opened.session.capture({key:`history/${Math.floor(i/2)+1}/${i%2?'assistant':'user'}`,text:`唯一识别词 ${k}，记录第${i}项工程经验与时间条件。`,speakerId:i%2?'assistant':'scale-test',occurredAt:new Date(Date.UTC(2026,0,1)+i*1000).toISOString()});if(i%50===0)sample();if((i+1)%1000===0)console.error('captured '+(i+1));}
 result.ingestMs=Math.round(performance.now()-start);sample();await opened.session.close();opened=undefined;start=performance.now();opened=await openSession(await loadProfile(profilePath),{dreamingEnabled:false});result.reopenMs=Math.round(performance.now()-start);sample();
 let hits=0;const times=[];for(let j=0;j<20;j++){const i=Math.floor(j*(count-1)/19),k=`key${String(i).padStart(6,'0')}token`;const t=performance.now();const r=await opened.session.retrieve({question:k,level:'L1',semantic:false,reconstructionPath:j%2?'precomputed':'live',candidatesLimit:8});times.push(performance.now()-t);if(r.snippets.some(s=>s.includes(k)))hits++;sample();}
 result.exactQueries={hits,total:20,meanMs:Math.round(times.reduce((a,b)=>a+b,0)/20),p95Ms:Math.round([...times].sort((a,b)=>a-b)[18])};result.peakSampledRssMiB=Math.round(peak/1048576);Object.assign(result,await disk(root));console.log(JSON.stringify(result,null,2));if(hits!==20)process.exitCode=1;
}finally{await opened?.session.close();await rm(root,{recursive:true,force:true});}
