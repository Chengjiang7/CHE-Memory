// [V6 ARCH-NOTE] 旧 cognitive 目录（对象、声明、集合、快照等）的查询适配。Session.queryKnowledge 汇聚语义与 cognitive 查询，但两者的历史数据模型仍不同。
// Adapter for the retained cognitive-object projection. It is not the semantic ledger,
// and its hypotheses and claims keep their original authority and filtering semantics.
import {createHash} from 'node:crypto';
import {rankObjectCatalog,catalogPage} from './object-recall.mjs';
import {claimCatalog,claimPage} from './claim-catalog.mjs';
import {collectionView} from './collection-view.mjs';
import {intentEligibility} from './lifecycle.mjs';
import {decodeSemanticCursor} from './semantic-page.mjs';
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function cognitiveQuery(read,options,{now,scopeStamp,legacy=false}={}){
 const {objects,cut,verifyClaim}=read,{kind='objects',operation='query',query='',objectKind,objectId,claimId,speaker,validAt,onlyPending=false,limit=16,offset=0}=options;
 if(!['objects','claims','collection','snapshot'].includes(kind)||!['query','search','lookup','open','history','aggregate'].includes(operation))throw Error('knowledge query: unsupported cognitive operation');
 if(['lookup','open','history'].includes(operation)&&(!options.id||!['objects','claims'].includes(kind)))throw Error('knowledge query: cognitive handle required');
 const objId=kind==='objects'&&options.id?options.id:objectId,clId=kind==='claims'&&options.id?options.id:claimId;
 const pageOf=(start,n)=>{
  if(kind==='snapshot')return {objects:objects.slice(start,start+n),coverage:{throughSequence:cut,matched:objects.length,returned:Math.min(n,Math.max(0,objects.length-start)),offset:start,nextOffset:start+n<objects.length?start+n:null,semanticCompleteness:'unknown'}};
  if(kind==='collection')return collectionView(objects,{query,kind:objectKind,validAt,cut,limit:n,offset:start});
  if(kind==='claims')return claimPage(claimCatalog(objects,{query,objectId,claimId:clId,speaker,verify:verifyClaim}),{limit:n,offset:start,cut});
  const matching=rankObjectCatalog(onlyPending?objects.filter(o=>intentEligibility(o,{now:now??new Date().toISOString()}).eligible):objects,query,{objectId:objId,kind:objectKind,validAt,onlyPending});
  return catalogPage(matching,{limit:n,offset:start,cut,query,kind:objectKind,objectId:objId,validAt,onlyPending});
 };
 if(legacy){if(kind==='snapshot')return {objects,coverage:{throughSequence:cut,matched:objects.length,semanticCompleteness:'unknown'}};return pageOf(offset,limit);}
 const maxBytes=options.maxBytes??24000;if(!Number.isSafeInteger(maxBytes)||maxBytes<256||maxBytes>512000)throw Error('knowledge query: invalid cognitive budget');
 const cursor=decodeSemanticCursor(options.cursor),key=digest([scopeStamp,cut,now,options.queryMode??'reconstruct',kind,operation,query,objectKind,objId,clId,speaker,validAt,onlyPending,limit,maxBytes,objects]);
 if(cursor&&(cursor.key!==key||cursor.cut!==cut||cursor.now!==now||(cursor.queryMode??'reconstruct')!==(options.queryMode??'reconstruct')))throw Error('knowledge query: stale or mismatched cognitive cursor');
 const start=cursor?.offset??offset,page=pageOf(start,limit),raw=page.objects??page.claims??page.items??[];
 if(start>page.coverage.matched)throw Error('knowledge query: cognitive cursor outside result');
 const rows=operation==='aggregate'?[{id:'count',count:page.coverage.matched,unit:'visible derived rows',completeWithinScope:'unknown'}]:raw;
 const items=[];let bytes=2,blocked=null;
 for(const row of rows){const refs=kind==='claims'?[row.sourceRef]:row.evidenceSourceRefs??row.sourceRefs??row.versions?.flatMap(v=>v.sourceRefs??[])??[];const item={...row,evidenceRefs:[...new Map(refs.filter(Boolean).map(r=>[JSON.stringify([r.sourceId,r.sourceVersion]),r])).values()]};const n=Buffer.byteLength(JSON.stringify(item))+(items.length?1:0);if(bytes+n>maxBytes){if(!items.length)blocked={kind:'row_exceeds_budget',id:row.id,requiredBytes:n+2};break;}items.push(item);bytes+=n;}
 const end=start+items.length,truncated=operation==='aggregate'?!!blocked:end<page.coverage.matched;
 const nextCursor=truncated&&!blocked&&operation!=='aggregate'?Buffer.from(JSON.stringify({v:1,now,cut,queryMode:options.queryMode??'reconstruct',offset:end,key})).toString('base64url'):null;
 return {schema:'che.knowledge.query/v1',catalog:'cognitive',status:blocked?'budget_exhausted':'ok',operation,kind,items,readRevision:cut,now,queryMode:options.queryMode??'reconstruct',coverage:{...page.coverage,offset:start,returned:items.length,nextOffset:operation==='aggregate'||blocked||!truncated?null:end,completeWithinScope:'unknown'},bytes,truncated,nextCursor,warnings:blocked?[blocked]:[]};
}
