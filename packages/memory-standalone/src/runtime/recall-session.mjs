// [V6 ARCH-NOTE] 临时查询会话状态，用于多步访问。不得替代已提交的知识或授权快照；会话标识与 source/knowledge ID 分开。
// Derived cooperation state, never a source of facts or permissions. The enclosing
// Ledger session owns the writer lock and serializes operations. Store only query
// hashes and issued source handles; read permissions are checked again on every use.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {issue,safeName,readJSONIfExists,renameAtomic,syncDirectory} from '../../../memory-filestore/src/storage/fsio.mjs';
const TTL=30*60*1000, MAX_REQUESTS=32, MAX_QUERIES=4, MAX_REFS=128;
const refKey=r=>JSON.stringify([r?.sourceId,r?.sourceVersion]);
const validRef=r=>r&&typeof r.sourceId==='string'&&r.sourceId.length>0&&typeof r.sourceVersion==='string'&&r.sourceVersion.length>0;
const queryKey=q=>createHash('sha256').update(q.normalize('NFKC').trim().replace(/\s+/gu,' ')).digest('hex');
const reject=msg=>issue('ADMISSION_REJECTED','mind.cooperation',msg);
const validId=s=>typeof s==='string'&&/^recall-[a-f0-9-]{36}$/.test(s);
export class RecallSessions {
 constructor(root,identity,{clock=Date.now}={}){this.identity=JSON.stringify(identity);this.file=path.join(root,'indexes','cognition-requests',safeName(this.identity)+'.json');this.clock=clock;}
 async load(){const now=this.clock(),raw=await readJSONIfExists(this.file);if(!raw)return [];if(raw.schema!=='che.memory.recall-session/v1'||raw.identity!==this.identity||!Array.isArray(raw.requests)||raw.requests.length>MAX_REQUESTS)throw reject('invalid recall session store');
  const ids=new Set();for(const r of raw.requests){if(!validId(r.id)||ids.has(r.id)||!Number.isSafeInteger(r.cut)||r.cut<0||!Number.isSafeInteger(r.expires)||!Array.isArray(r.queries)||r.queries.length<1||r.queries.length>MAX_QUERIES||new Set(r.queries).size!==r.queries.length||r.queries.some(q=>typeof q!=='string'||!/^[a-f0-9]{64}$/.test(q))||!Array.isArray(r.sources)||r.sources.length>MAX_REFS||r.sources.some(s=>!validRef(s)))throw reject('invalid recall session entry');ids.add(r.id);}
  return raw.requests.filter(r=>r.expires>now);
 }
 async save(requests){await fs.mkdir(path.dirname(this.file),{recursive:true,mode:0o700});const tmp=this.file+'.'+randomUUID()+'.tmp';try{const fd=await fs.open(tmp,'wx',0o600);try{await fd.writeFile(JSON.stringify({schema:'che.memory.recall-session/v1',identity:this.identity,requests}));await fd.sync();}finally{await fd.close();}await renameAtomic(tmp,this.file);await syncDirectory(path.dirname(this.file));}finally{await fs.rm(tmp,{force:true});}}
 async sweep(){const now=this.clock(),dir=path.dirname(this.file);let names;try{names=await fs.readdir(dir);}catch(e){if(e.code==='ENOENT')return;throw e;}
  for(const name of names){if(!name.endsWith('.json'))continue;const file=path.join(dir,name);try{const stat=await fs.lstat(file);if(!stat.isFile()||stat.size>1024*1024)continue;const raw=await readJSONIfExists(file);if(raw?.schema!=='che.memory.recall-session/v1'||typeof raw.identity!=='string'||name!==safeName(raw.identity)+'.json'||!Array.isArray(raw.requests)||raw.requests.length>MAX_REQUESTS||raw.requests.some(r=>!Number.isSafeInteger(r.expires)))continue;if(raw.requests.every(r=>r.expires<=now))await fs.rm(file,{force:true});}catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError&&file!==this.file))throw e;}}
 }
 async reserve({id,query,cut}){if(typeof query!=='string'||!query.trim()||query.length>2000||!Number.isSafeInteger(cut)||cut<0)throw reject('invalid cognition need');await this.sweep();const requests=await this.load(),hash=queryKey(query);let req;
  if(id===undefined){req={id:'recall-'+randomUUID(),cut,expires:this.clock()+TTL,queries:[hash],sources:[]};requests.push(req);while(requests.length>MAX_REQUESTS)requests.shift();}
  else{if(!validId(id))throw reject('invalid continuation ID');req=requests.find(r=>r.id===id);if(!req||req.cut>cut||req.queries.length>=MAX_QUERIES||req.queries.includes(hash))throw reject('cognition continuation exhausted, repeated or unavailable');req.queries.push(hash);}
  await this.save(requests);return structuredClone(req);
 }
 async issue(id,refs){const requests=await this.load(),req=requests.find(r=>r.id===id);if(!req)throw reject('recall session expired');const sources=new Map(req.sources.map(r=>[refKey(r),r]));for(const ref of refs)if(validRef(ref)){const k=refKey(ref);sources.delete(k);sources.set(k,ref);}req.sources=[...sources.values()].slice(-MAX_REFS);await this.save(requests);return structuredClone(req);}
 async source(id,ref){const req=(await this.load()).find(r=>r.id===id);const source=req?.sources.find(r=>refKey(r)===refKey(ref));if(!source)throw reject('source was not issued by this recall session');return {source,cut:req.cut};}
}
