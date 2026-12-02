// [V6 ARCH-NOTE] Per-scope activity state is one atomic file: workspaces and the
// active pointer share one CAS boundary. Source references never copy original text.
import path from 'node:path';
import {createHash} from 'node:crypto';
import {safeName,readJSONIfExists,writeAtomic,json} from '../../../memory-filestore/src/storage/fsio.mjs';
import {acquireWriterLock} from '../../../memory-filestore/src/storage/lock.mjs';
import {sourceIdentity as key,sourceText} from './source-evidence.mjs';
const activityId=id=>{if(typeof id!=='string'||!/^[-_A-Za-z0-9]{1,80}$/u.test(id)||id==='_active')throw Error('activity: invalid activity ID');return id;};
const refs=snap=>new Map([...snap.refs].flatMap(([n,rs])=>rs.map(r=>[key(r),{...r,turn:n}])));
const schema='che.activity.state/v1';
const empty=()=>({schema,pointer:null,workspaces:[]});
const conflict=()=>Object.assign(Error('activity: revision conflict'),{code:'ACTIVITY_CONFLICT'});
export class ActivityWorkspace{
 constructor(root,identity){this.dir=path.join(root,'activity-workspaces',safeName(JSON.stringify(identity)));this.stateFile=path.join(this.dir,'state.json');}
 async #load(){const state=await readJSONIfExists(this.stateFile)??empty();if(state.schema!==schema||!Array.isArray(state.workspaces))throw Error('activity: invalid stored state');const ids=new Set();for(const row of state.workspaces){activityId(row?.id);if(ids.has(row.id)||!Number.isSafeInteger(row.revision)||row.revision<1||!Number.isFinite(row.createdAt)||!Number.isFinite(row.expiresAt)||row.expiresAt<=row.createdAt||!Array.isArray(row.sources)||row.sources.length>32)throw Error('activity: invalid stored workspace');ids.add(row.id);}if(state.pointer&&(!Number.isSafeInteger(state.pointer.revision)||state.pointer.revision<1||!ids.has(state.pointer.id)))throw Error('activity: invalid active pointer');return state;}
 async #mutate(fn){const lock=await acquireWriterLock(path.join(this.dir,'control'),{recoverStale:true,waitMs:5000});try{const state=await this.#load();const {result,changed}=fn(state);if(changed)await writeAtomic(this.stateFile,json(state));return result;}finally{await lock.release();}}
 #save(state,snap,{id,sourceRefs,ttlMs=86400000,expectedRevision=0},now){
  activityId(id);if(!Array.isArray(sourceRefs)||sourceRefs.length>32||!sourceRefs.length||!Number.isSafeInteger(ttlMs)||ttlMs<60000||ttlMs>30*86400000||!Number.isSafeInteger(expectedRevision)||expectedRevision<0||!Number.isFinite(now))throw Error('activity: invalid references or TTL');
  const pos=state.workspaces.findIndex(r=>r.id===id),before=state.workspaces[pos],revision=before?.revision??0;if(revision!==expectedRevision)throw conflict();
  const available=refs(snap),keys=[...new Set(sourceRefs.map(key))];if(keys.some(k=>!available.has(k)))throw Error('activity: unavailable source');
  const row={id,revision:revision+1,createdAt:now,expiresAt:now+ttlMs,sources:keys.map(k=>{const {sourceId,sourceVersion}=available.get(k);return {sourceId,sourceVersion};})};
  if(pos<0)state.workspaces.push(row);else state.workspaces[pos]=row;
  return {id,revision:row.revision,expiresAt:new Date(row.expiresAt).toISOString(),status:'saved'};
 }
 async save(snap,input,now=Date.now()){return this.#mutate(state=>({result:this.#save(state,snap,input,now),changed:true}));}
 #read(state,snap,id,now){activityId(id);const row=state.workspaces.find(r=>r.id===id);if(!row)return {status:'missing',id,revision:0,sourceRefs:[]};
  if(!Number.isSafeInteger(row.revision)||!Number.isFinite(row.createdAt)||!Number.isFinite(row.expiresAt)||!Array.isArray(row.sources)||row.sources.length>32)throw Error('activity: invalid stored workspace');
  if(row.collected||row.expiresAt<=now||row.createdAt>now)return {status:'expired_or_future',id,revision:row.revision,sourceRefs:[]};
  const available=refs(snap),sourceRefs=row.sources.map(r=>available.get(key(r))).filter(Boolean);return {status:sourceRefs.length===row.sources.length?'ok':'partial',id,revision:row.revision,expiresAt:new Date(row.expiresAt).toISOString(),sourceRefs,unavailable:row.sources.length-sourceRefs.length};
 }
 async read(snap,id,now=Date.now()){return this.#read(await this.#load(),snap,id,now);}
 async autoRead(snap,question,now=Date.now()){
  const state=await this.#load(),pointer=state.pointer;if(!pointer)return {status:'new',pointerRevision:0,sourceRefs:[]};
  if(!Number.isSafeInteger(pointer.revision)||typeof pointer.id!=='string')throw Error('activity: invalid active pointer');
  const prior=this.#read(state,snap,pointer.id,now),matched=prior.sourceRefs.filter(r=>activityMatch(snap,[r],question)),same=matched.length>0;
  return {status:same?'continued':'switch',pointerRevision:pointer.revision,priorId:pointer.id,...(same?{id:pointer.id,revision:prior.revision,sourceRefs:matched}:{sourceRefs:[]})};
 }
 async autoCommit(snap,offer,selected,now=Date.now(),question){return this.#mutate(state=>{
  if((state.pointer?.revision??0)!==offer.pointerRevision)return {result:{status:'conflict'},changed:false};
  const available=refs(snap),fresh=[...new Set(selected.map(key))].filter(k=>available.has(k)&&(question===undefined||activityMatch(snap,[available.get(k)],question)));
  if(!fresh.length)return {result:{status:'no_evidence'},changed:false};
  const id=offer.id??'auto-'+createHash('sha256').update(JSON.stringify([now,fresh,offer.pointerRevision])).digest('hex').slice(0,32);
  const candidates=[...new Set([...fresh,...(offer.sourceRefs??[]).map(key)])].filter(k=>available.has(k)),keys=candidates.slice(0,32);
  let saved;try{saved=this.#save(state,snap,{id,sourceRefs:keys.map(k=>available.get(k)),expectedRevision:offer.revision??0},now);}catch(e){if(e.code==='ACTIVITY_CONFLICT')return {result:{status:'conflict'},changed:false};throw e;}
  state.pointer={id,revision:offer.pointerRevision+1};return {result:{...saved,status:offer.id?'continued':offer.priorId?'switched':'created',coverage:{unit:'source',eligible:candidates.length,retained:keys.length,complete:keys.length===candidates.length}},changed:true};
 });}
 // A collection is a revision change, not just a text cleanup. Stale saves
 // cannot resurrect the state, even when their revision predated collection.
 async collect(now=Date.now()){if(!Number.isFinite(now))throw Error('activity: invalid maintenance time');return this.#mutate(state=>{
  let collected=0;for(const row of state.workspaces){if(row.expiresAt>now||row.collected)continue;row.sources=[];row.collected=true;row.revision++;collected++;}
  return {result:{status:'completed',collected},changed:collected>0};
 });}
}
const grams=s=>{const out=new Set(),text=String(s??'').normalize('NFKC').toLowerCase();for(const w of text.match(/[a-z0-9]{3,}|[\p{Script=Han}]{2,}/gu)??[]){if(/^[a-z0-9]+$/.test(w))out.add(w);else for(let i=0;i<w.length-1;i++)out.add(w.slice(i,i+2));}return out;};
// Match exactly the source named by the caller, never other same-role messages.
export function activityMatch(snap,sourceRefs,question){const q=grams(question);if(!q.size)return false;const found=new Set();for(const r of sourceRefs){const text=sourceText(snap,r);if(text===null)continue;for(const x of grams(text))if(q.has(x))found.add(x);}return found.size>=Math.min(2,q.size)&&found.size/q.size>=.25;}
