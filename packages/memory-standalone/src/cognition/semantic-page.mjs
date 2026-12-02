// [V6 ARCH-NOTE] 语义分页与游标编码，绑定查询范围、快照和预算。游标是派生访问状态，不是知识身份；不得读取未来截面或把前置截断误当完整。
// Trusted host catalog over the committed ledger. No secondary authority or model calls.
// Cursors bind to the exact query, source scope, authority and snapshot. They never grant visibility.
import {createHash} from 'node:crypto';
import {issue} from '../../../memory-filestore/src/storage/fsio.mjs';
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const reject=m=>{throw issue('ADMISSION_REJECTED','semantic.page',m);};
const norm=x=>String(x??'').normalize('NFKC').toLowerCase().trim();
const TYPES=new Set(['objects','entities','accounts','links','topics','groups','experiences','identityCandidates','identityReviews','relationCandidates','states','aliases','possibleAliases','situations','noteBranches','noteVersions','dependencies']);
export function decodeSemanticCursor(cursor){
 if(cursor===undefined||cursor===null)return null;
 if(typeof cursor!=='string'||cursor.length>2048||!/^[A-Za-z0-9_-]+$/.test(cursor))reject('invalid cursor');
 let v;try{v=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));}catch{reject('invalid cursor');}
 if(!v||v.v!==1||typeof v.now!=='string'||!Number.isFinite(Date.parse(v.now))||!Number.isSafeInteger(v.cut)||v.cut<0||!Number.isSafeInteger(v.offset)||v.offset<0||(v.part!==undefined&&(!Number.isSafeInteger(v.part)||v.part<0))||typeof v.key!=='string'||!/^[0-9a-f]{64}$/.test(v.key))reject('invalid cursor');
 return v;
}
export function semanticPage(read,{kind='objects',query='',now,limit=32,maxBytes=24000,cursor,scopeStamp,fragmentRows=false}={}){
 if(typeof fragmentRows!=='boolean'||!TYPES.has(kind)||typeof query!=='string'||Buffer.byteLength(query)>4096||!Number.isSafeInteger(limit)||limit<1||limit>128||!Number.isSafeInteger(maxBytes)||maxBytes<256||maxBytes>512000||!Number.isFinite(Date.parse(now)))reject('invalid catalog query or budget');
 const page=decodeSemanticCursor(cursor),view=read.view??{},cut=read.throughSequence,queryMode=read.queryMode??'reconstruct';
 // No raw string from the cursor can replace host scope or the actual view used for the request.
 const key=digest([scopeStamp,cut,now,queryMode,kind,query,limit,maxBytes,fragmentRows,read.status,read.ledger.version(),view]);
 if(page&&(page.key!==key||page.now!==now||page.cut!==cut||(page.queryMode??'reconstruct')!==queryMode))reject('stale or mismatched cursor; restart catalog query');
 const base=Array.isArray(view[kind])?view[kind]:[],q=norm(query);
 const rows=base.filter(row=>!q||norm(JSON.stringify(row)).includes(q)).sort((a,b)=>String(a.id??a.name??'').localeCompare(String(b.id??b.name??''))||JSON.stringify(a).localeCompare(JSON.stringify(b)));
 const offset=page?.offset??0;
 if(offset>rows.length||offset===rows.length&&page?.part)reject('cursor offset outside result');
 const items=[],fragments=[];let bytes=2,index=offset,blocked=null,part=page?.part??0;
 if(part&&!fragmentRows)reject('fragment cursor requires fragmentRows');
 for(;index<rows.length&&items.length<limit;index++){
  const row=rows[index],turns=[...new Set([row.quoteTurn,...(Array.isArray(row.turns)?row.turns:[])].filter(Number.isSafeInteger))];
  const quoteEvidence=read.quoteEvidenceOf?.(row);const identity=kind==='objects'?read.knowledgeIdentityOf?.(row):null;const item={...row,...(identity??{}),evidenceRefs:read.pageEvidenceOf?read.pageEvidenceOf(row):turns.flatMap(n=>read.evidence(n)),...(quoteEvidence?{quoteEvidence}:{})};
  const serialized=JSON.stringify(item),size=Buffer.byteLength(serialized)+(items.length?1:0);
  if(part||bytes+size>maxBytes){
   if(items.length)break;
   if(!fragmentRows){blocked={id:row.id??null,requiredBytes:size+2};break;}
   if(part>=serialized.length||(part>0&&/[\uDC00-\uDFFF]/u.test(serialized[part])))reject('invalid row fragment offset');
   const make=end=>({rowOffset:index,start:part,end,total:serialized.length,encoding:'json-utf16',text:serialized.slice(part,end)});
   // At most one fragment per page. Count escaped JSON bytes, not raw UTF-16 length.
   let end=part,escaped=0;const overhead=Buffer.byteLength(JSON.stringify(make(part)))+2;for(const ch of serialized.slice(part)){const next=end+ch.length,add=Buffer.byteLength(JSON.stringify(ch))-2;if(overhead+escaped+add+String(next).length-String(part).length>maxBytes)break;end=next;escaped+=add;}
   if(end===part){blocked={id:row.id??null,requiredBytes:Buffer.byteLength(JSON.stringify(make(part+String.fromCodePoint(serialized.codePointAt(part)).length)))+2};break;}
   const fragment=make(end);fragments.push(fragment);bytes=Buffer.byteLength(JSON.stringify(fragment))+2;part=end===serialized.length?0:end;if(!part)index++;break;
  }
  items.push(item);bytes+=size;
 }
 // A too-large row must not be silently skipped or cause infinite paging.
 const nextCursor=index<rows.length&&!blocked?Buffer.from(JSON.stringify({v:1,now,cut,queryMode,offset:index,key,...(part?{part}:{})})).toString('base64url'):null;
 const coverage={matched:rows.length,returned:items.length,offset,fragmentCount:fragments.length,completedRows:index-offset,visibleWindows:read.visibleWindows,lastVisibleTurn:read.lastVisibleTurn,completeWithinScope:'unknown',...(read.failures?{failures:read.failures}:{})};
 return {status:blocked?'budget_exhausted':read.status,kind,items,...(fragments.length?{fragments}:{}),readRevision:cut,now,queryMode,coverage,bytes,truncated:index<rows.length,nextCursor,warnings:[...(blocked?[{kind:'row_exceeds_budget',...blocked}]:[]),...(!Array.isArray(view[kind])?[{kind:'projection_unavailable',projection:kind}]:[])]};
}
