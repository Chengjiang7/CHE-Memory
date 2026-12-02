// [V6 ARCH-NOTE] Derived content-addressed vectors; the FileStore instance writer
// lock is the process ownership boundary. Local leases prevent GC overlapping
// catalogue reads/writes. Only an older proven generation is retired automatically.
import path from 'node:path';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {writeAtomic,json} from '../../../../memory-filestore/src/storage/fsio.mjs';
export const vectorKey=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const validKey=k=>typeof k==='string'&&/^[a-f0-9]{64}$/.test(k);
const leases=new Map(),dimensionWrites=new Map();
function stateFor(dir){let s=leases.get(dir);if(!s){s={active:0,retiring:null};leases.set(dir,s);}return s;}
async function leased(dir,fn){if(!dir)return fn();let s=stateFor(dir);while(s.retiring){await s.retiring;s=stateFor(dir);}s.active++;try{return await fn();}finally{s.active--;if(!s.active&&!s.retiring&&leases.get(dir)===s)leases.delete(dir);}}
async function exclusive(dir,fn,{own=0}={}){const s=stateFor(dir);if(s.retiring||s.active>own)return 0;let release;s.retiring=new Promise(r=>release=r);try{return await fn();}finally{s.retiring=null;release();if(!s.active&&leases.get(dir)===s)leases.delete(dir);}}
const ls=async d=>{try{return await fs.readdir(d,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return [];throw e;}};
export class PersistentCatalogue {
 constructor(root,identity){this.identity=structuredClone(identity);this.scopeDir=root?path.resolve(root,'indexes','semantic-catalogue',vectorKey(identity.slice(0,2))):null;this.dir=this.scopeDir?path.join(this.scopeDir,vectorKey(identity)):null;}
 file(k){if(!validKey(k))throw Error('invalid semantic cache key');return path.join(this.dir,k.slice(0,2),k+'.json');}
 lease(fn){return leased(this.dir,fn);}
 async read(k){if(!this.dir)return null;return this.lease(async()=>{try{const f=this.file(k),st=await fs.stat(f);if(st.size>512*1024)return null;const r=JSON.parse(await fs.readFile(f,'utf8'));if(r.schema!=='che.semantic.vector/v1'||r.key!==k||!Array.isArray(r.vector)||r.vector.length<1||r.vector.length>8192||!r.vector.every(Number.isFinite))return null;return r.vector;}catch{return null;}});}
 async write(k,v){if(!this.dir)return;return this.lease(async()=>{const manifest=path.join(this.dir,'namespace.json');try{await fs.access(manifest);}catch(e){if(e.code!=='ENOENT')throw e;await writeAtomic(manifest,json({schema:'che.semantic.namespace/v1',identity:this.identity}));}await writeAtomic(this.file(k),json({schema:'che.semantic.vector/v1',key:k,vector:Array.from(v)}));});}
 async readDimension(){if(!this.dir)return null;return this.lease(async()=>{try{const r=JSON.parse(await fs.readFile(path.join(this.dir,'dimension.json'),'utf8'));return r.schema==='che.semantic.dimension/v1'&&Number.isSafeInteger(r.dimension)&&r.dimension>=1&&r.dimension<=8192?r.dimension:null;}catch{return null;}});}
 async writeDimension(dimension){if(!this.dir)return;if(!Number.isSafeInteger(dimension)||dimension<1||dimension>8192)throw Error('invalid semantic vector dimension');return this.lease(async()=>{const previous=dimensionWrites.get(this.dir)??Promise.resolve();const job=previous.catch(()=>{}).then(async()=>{const prior=await this.readDimension();if(prior&&prior!==dimension)throw Error('semantic model dimension changed without new namespace');if(!prior)await writeAtomic(path.join(this.dir,'dimension.json'),json({schema:'che.semantic.dimension/v1',dimension}));});dimensionWrites.set(this.dir,job);try{return await job;}finally{if(dimensionWrites.get(this.dir)===job)dimensionWrites.delete(this.dir);}});}
 async collectNamespaces({check=async()=>{},retireBeforeGeneration}={}){
  if(!this.scopeDir)return 0;await check();
  if(!Number.isSafeInteger(retireBeforeGeneration)||retireBeforeGeneration!==this.identity[3])return 0;
  let removed=0;
  for(const d of await ls(this.scopeDir)){
   if(!d.isDirectory()||!validKey(d.name))continue;const dir=path.join(this.scopeDir,d.name);if(dir===this.dir)continue;
   let m;try{m=JSON.parse(await fs.readFile(path.join(dir,'namespace.json'),'utf8'));}catch{continue;}
   const id=m?.identity;
   if(m?.schema!=='che.semantic.namespace/v1'||!Array.isArray(id)||vectorKey(id)!==d.name||id[0]!==this.identity[0]||id[1]!==this.identity[1]||id[2]!==this.identity[2]||!Number.isSafeInteger(id[3])||id[3]>=retireBeforeGeneration)continue;
   removed+=await exclusive(dir,async()=>{await check();await fs.rm(dir,{recursive:true,force:true});return 1;});
  }return removed;
 }
 async prune(keep,{check=async()=>{},ownLease=false}={}){if(!this.dir)return 0;return exclusive(this.dir,async()=>{let removed=0;for(const d of await ls(this.dir)){if(!d.isDirectory()||!/^[a-f0-9]{2}$/.test(d.name))continue;for(const f of await ls(path.join(this.dir,d.name))){const k=f.name.slice(0,-5);if(!f.isFile()||!f.name.endsWith('.json')||!validKey(k)||k.slice(0,2)!==d.name||keep.has(k))continue;await check();await fs.rm(this.file(k),{force:true});removed++;}}return removed;},{own:ownLease?1:0});}
}
