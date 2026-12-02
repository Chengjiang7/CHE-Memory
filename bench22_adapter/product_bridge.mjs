// Formal V6 evaluation adapter. The benchmark owns time and ephemeral tail; all
// permanent cognition, model admission and rendering are the real Session paths.
// Legacy unified_bridge is a research adapter, not an alternative product implementation.
import {createInterface} from 'node:readline';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {defaultProfile,writeProfile,loadProfile} from '../packages/memory-standalone/src/profile.mjs';
import {openSession} from '../packages/memory-standalone/src/session.mjs';
import {canonicalSourceId} from '../packages/memory-filestore/src/trust.mjs';
const rl=createInterface({input:process.stdin,crlfDelay:Infinity}),lines=[];let waiter,ended=false;
rl.on('line',l=>{if(waiter){const w=waiter;waiter=null;w(l);}else lines.push(l);});
rl.on('close',()=>{ended=true;if(waiter){waiter(null);waiter=null;}});
function next(){return lines.length?Promise.resolve(lines.shift()):ended?Promise.resolve(null):new Promise(r=>{waiter=r;});}
const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
let rpcTail=Promise.resolve();
function host(kind,payload){const p=rpcTail.then(async()=>{send({rpc:'product_model',kind,payload});const line=await next();if(line===null)throw Error('benchmark gateway closed');const r=JSON.parse(line);if(!r.ok)throw Error(r.error??'benchmark gateway failure');return r.result;});rpcTail=p.catch(()=>{});return p;}
const keyEnv='CHE_V6_BENCH_PROXY_KEY';
let root,opened,profile,server,config,history=[],tail=[],tailActive=false,catalog=new Map(),pending=[],lastFormKey=null;
const keyOf=r=>JSON.stringify([r.sourceId,r.sourceVersion]);
async function close(){await opened?.session.close();opened=undefined;if(server){server.closeAllConnections();await new Promise(r=>server.close(r));server=undefined;}if(root){await rm(root,{recursive:true,force:true});root=undefined;}delete process.env[keyEnv];}
async function init(c){
 await close();if(!c||typeof c!=='object'||Object.keys(c).some(k=>!['chatModel','embeddingModel','rerankModel','embeddings','rerank','programmatic','formation','maxBytes','modelBudget','window','wave'].includes(k)))throw Error('invalid product benchmark config');
 config={chatModel:'deepseek-v4.1-flash',embeddingModel:'benchmark-embedding',rerankModel:'benchmark-rerank',embeddings:true,rerank:true,programmatic:false,formation:true,maxBytes:24000,...c};
 if(!Number.isSafeInteger(config.maxBytes)||config.maxBytes<128||config.maxBytes>512000)throw Error('invalid product benchmark byte budget');
 for(const k of ['embeddings','rerank','programmatic','formation'])if(typeof config[k]!=='boolean')throw Error('invalid product benchmark switch');
 root=await mkdtemp(path.join(process.env.CHE_V6_BENCH_TMP??os.tmpdir(),'che-v6-product-bench-'));const key=randomUUID()+randomUUID();process.env[keyEnv]=key;
 server=http.createServer(async(req,res)=>{try{if(req.headers.authorization!==`Bearer ${key}`){res.statusCode=401;res.end();return;}if(req.method!=='POST')throw Error('invalid gateway request');const kind={'/dream/chat/completions':'dream','/retrieve/chat/completions':'retrieve','/embed/embeddings':'embedding','/rerank':'rerank'}[req.url];if(!kind)throw Error('unknown gateway route');let chunks=[],n=0;for await(const b of req){n+=b.length;if(n>8*1024*1024)throw Error('gateway request too large');chunks.push(b);}const result=await host(kind,JSON.parse(Buffer.concat(chunks).toString('utf8')));res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result));}catch(e){res.statusCode=502;res.end(JSON.stringify({error:String(e.message).slice(0,200)}));}});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const base=`http://127.0.0.1:${server.address().port}`;
 profile=defaultProfile({instanceId:'bench22-product',subjectId:'bench-subject'});
 profile.semanticLedger={enabled:true,timeZone:'Asia/Shanghai',...(config.window!==undefined?{window:config.window}:{}),...(config.wave!==undefined?{wave:config.wave}:{})};
 if(config.formation){profile.dreamingModel={enabled:true,apiKeyEnv:keyEnv,endpoint:base+'/dream',model:config.chatModel,timeoutMs:120000};profile.grants[0].dreamingModel=true;}
 if(!config.programmatic){profile.retrievalModel={enabled:true,apiKeyEnv:keyEnv,endpoint:base+'/retrieve',model:config.chatModel,timeoutMs:120000};profile.grants[0].retrievalModel=true;}
 if(config.embeddings){profile.embeddings={enabled:true,apiKeyEnv:keyEnv,endpoint:base+'/embed',model:config.embeddingModel,timeoutMs:15000};profile.grants[0].embeddings=true;}
 if(config.rerank){profile.reranker={enabled:true,apiKeyEnv:keyEnv,endpoint:base+'/rerank',model:config.rerankModel,timeoutMs:15000};profile.grants[0].reranker=true;}
 if(config.modelBudget!==undefined)profile.modelBudget=config.modelBudget;
 const file=path.join(root,'profile.json');await writeProfile(file,profile);opened=await openSession(await loadProfile(file),{dreamingEnabled:config.formation});
 history=[];tail=[];pending=[];tailActive=false;catalog=new Map();lastFormKey=null;return {features:opened.session.features(),entry:'formal-product-session',config};
}
async function flush(){if(!pending.length)return;const events=pending;const receipts=await opened.session.captureBatch(events,{defer:true});if(receipts.some(r=>!['stored','duplicate'].includes(r.status)))throw Error('benchmark capture incomplete');pending=[];}
async function ingest(t){if(!opened||!t||!Number.isSafeInteger(t.turn)||t.turn!==history.length+tail.length+1||!['user','assistant'].every(k=>typeof t[k]==='string'))throw Error('invalid benchmark turn');if(tailActive){tail.push(t);return {count:t.turn};}history.push(t);if(!Number.isFinite(Date.parse(t.time)))return {count:t.turn,unavailable:true};for(const [role,speakerId] of [['user','bench-subject'],['assistant','assistant']]){if(!t[role])continue;const key=`history/${t.turn}/${role}`,source={sourceId:canonicalSourceId({...profile.source,sourceKey:key}),sourceVersion:'v1'};catalog.set(keyOf(source),{turn:t.turn,role,time:t.time,text:t[role]});pending.push({key,text:t[role],speakerId,occurredAt:t.time,timeZone:'Asia/Shanghai'});}if(pending.length>=100)await flush();return {count:t.turn};}
async function advance(now){await flush();const horizon=Date.parse(now);if(!Number.isFinite(horizon))throw Error('invalid benchmark time');const k=JSON.stringify([history.length,now]);if(lastFormKey===k)return {status:'unchanged'};
 // Time is a host input, never a question-dependent formation policy. Never run
 // the wall-clock background scheduler over a synthetic benchmark horizon.
 const formation=config.formation?await opened.session.dreaming('main',{now}):{status:'disabled'};
 // Raw vector maintenance is a whole-scope API. Avoid embedding future sources.
 let vectors={status:'disabled'};if(config.embeddings&&history.every(t=>!Number.isFinite(Date.parse(t.time))||Date.parse(t.time)<=horizon))vectors=await opened.session.refreshVectors('main',128);
 lastFormKey=k;return {formation,vectors};
}
async function retrieve(req){if(req.cutoff!==history.length+tail.length||!Number.isFinite(Date.parse(req.now)))throw Error('invalid benchmark cutoff/time');if(tail.some(t=>!Number.isFinite(Date.parse(t.time))||Date.parse(t.time)>Date.parse(req.now)))throw Error('unavailable or future benchmark tail');await flush();
 const result=await opened.session.retrieve({question:req.question,now:req.now,throughSequence:opened.store.state.sequence,programmatic:config.programmatic,maxBytes:config.maxBytes,level:'L1',rerank:config.rerank});
 if(result.retrievalEngine!=='champion')throw Error('formal benchmark did not use Champion');
 const used=new Set();function verify(ref,span,text){const src=catalog.get(keyOf(ref));if(!src||src.role!==ref.role||Date.parse(src.time)>Date.parse(req.now))throw Error('product delivery escaped benchmark history');if(span){if(!Array.isArray(span)||span.length!==2||!span.every(Number.isSafeInteger)||span[0]<0||span[0]>=span[1]||span[1]>src.text.length||text!==undefined&&src.text.slice(...span)!==text)throw Error('invalid product delivery coordinates');}used.add(src.turn);}
 for(const entry of result.reconstructed.entries)for(const ref of entry.sources)verify(ref,entry.sourceSpan,entry.sourceSpan?entry.text:undefined);
 for(const section of result.knowledge?.sections??[])for(const line of section.lines){if(!line.quoteEvidence)throw Error('unbound product knowledge line');verify(line.quoteEvidence,line.quoteEvidence.span,line.quoteEvidence.text);for(const ref of line.contextSourceRefs??[])verify(ref);}
 return {snippets:result.snippets,knowledge:result.knowledge?.text??'',usedTurns:[...used].sort((a,b)=>a-b),materials:result.materials,meta:{entry:'formal-product-session',retrievalEngine:result.retrievalEngine,features:opened.session.features(),deliveryCoverage:result.deliveryCoverage,readRevision:result.readRevision,modelUsage:await opened.session.modelUsage(),champion:result.champion}};
}
async function dispatch(req){switch(req.op){case 'init':return init(req.config);case 'ingest':return ingest(req.turn);case 'begin_tail':if(tailActive)throw Error('tail already active');await flush();tailActive=true;return {count:history.length};case 'rewind_tail':if(!tailActive||!Number.isSafeInteger(req.token)||req.token<history.length||req.token>history.length+tail.length)throw Error('invalid tail rewind');tail=tail.slice(0,req.token-history.length);if(req.token===history.length)tailActive=false;return {count:req.token};case 'advance':return advance(req.now);case 'retrieve':return retrieve(req);case 'close':await close();return {};default:throw Error('unknown operation');}}
try{for(let line;(line=await next())!==null;){try{const req=JSON.parse(line);const result=await dispatch(req);await rpcTail;send({ok:true,result});if(req.op==='close')break;}catch(e){await rpcTail;send({ok:false,error:String(e.message)});}}}finally{await close();rl.close();}
