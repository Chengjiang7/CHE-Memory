// [V6 ARCH-NOTE] 显式语义查询合同，按操作和对象类型执行 lookup/history/members/graph 等，再经 semanticPage 分页。
// B07：对象修订历史使用共享 revisionGraph 完整遍历可见关系，再按查询预算分页。
import {projectConfirmedGroups,relationInDomain,groupByHandle} from './knowledge-groups.mjs';
// D01 common query contract. All graph handles are snapshot-local, not capabilities.
import {cognitiveDependencies} from './dependency-graph.mjs';
import {semanticPage} from './semantic-page.mjs';
import {revisionGraph} from './knowledge-revisions.mjs';
import {annotateKnowledgeState,knowledgeEligible} from './knowledge-state.mjs';
import {topicObjects,visibleTopics,topicMemberRevision} from './topics.mjs';
import {inferenceInputs} from './dependency-versions.mjs';
import {sourceIdentity} from './source-evidence.mjs';
import {evolutionKey} from './review-catalog.mjs';
const norm=x=>String(x??'').normalize('NFKC').trim().toLowerCase();
const arr=x=>Array.isArray(x)?x:[];
const operations=new Set(['resolve','lookup','query','expand','traverse','history','search','open','aggregate','members']);
const kinds=new Set(['objects','entities','accounts','links','topics','groups','experiences','identityCandidates','identityReviews','relationCandidates','states','aliases','possibleAliases','situations','noteBranches','noteVersions','dependencies']);
export function publicKnowledgeView(view){
 const safe=topicObjects(view),ids=new Set(safe.keys()),members=r=>arr(r.members??r.objectIds??r.objects).map(x=>typeof x==='string'?x:x?.id),all=r=>members(r).length&&members(r).every(id=>ids.has(id));
 const noteVersions=[],versionIds=new Set();for(const v of arr(view.noteVersions).slice().sort((a,b)=>a.sequence-b.sequence||a.id.localeCompare(b.id)))if([...arr(v.members),...arr(v.affected)].every(id=>ids.has(id))&&arr(v.parents).every(id=>versionIds.has(id))){noteVersions.push(v);versionIds.add(v.id);}
 return {noteBranches:arr(view.noteBranches).filter(r=>versionIds.has(r.head)&&arr(r.members).every(id=>ids.has(id))),noteVersions,objects:[...safe.values()],entities:arr(view.entities).filter(all),accounts:arr(view.accounts).filter(r=>ids.has(r.id)&&arr(r.repayments).every(x=>ids.has(typeof x==='string'?x:x?.id))),links:arr(view.links).filter(l=>relationInDomain(l,ids)&&l.confidence==='explicit'&&!l.gapFill),topics:visibleTopics(view,view.topics??[]),groups:arr(view.groups).filter(all),experiences:arr(view.experiences).filter(r=>r.retainedAfterCleanup===true||all(r)&&arr(r.counterexamples).every(id=>ids.has(id))),relationCandidates:arr(view.relationCandidates).filter(r=>[r.from,r.to,...arr(r.support)].every(id=>ids.has(id))),identityCandidates:arr(view.identityCandidates).filter(r=>arr(r.identities).every(all)),identityReviews:arr(view.identityReviews).filter(r=>arr(r.groups).every(all)&&arr(r.pending).every(id=>ids.has(id))),states:arr(view.states).filter(r=>ids.has(r.target)),aliases:[],possibleAliases:[],situations:arr(view.situations).filter(all)};
}
// Include the immutable parent DAG, not the parent's later revisions.
function ancestry(versions,heads){
 const byId=new Map(versions.map(v=>[v.id,v])),seen=new Set(),todo=[...heads];
 while(todo.length){const id=todo.pop();if(seen.has(id)||!byId.has(id))continue;seen.add(id);todo.push(...arr(byId.get(id).parents));}
 return versions.filter(v=>seen.has(v.id));
}
export function branchView(view,worldId,noteBranch,{read,verifiedIds}={}){
 if(worldId===undefined&&noteBranch===undefined)return view;
 if(typeof worldId!=='string'||typeof noteBranch!=='string'||!/^[-_A-Za-z0-9]{1,80}$/.test(worldId)||!/^[-_A-Za-z0-9]{1,80}$/.test(noteBranch))throw Error('knowledge query: invalid note branch');
 const branch=arr(view.noteBranches).find(b=>b.world===worldId&&b.branch===noteBranch);
 const entries=new Map(arr(branch?.entries).map(e=>[e.id,e]));
 // Explicit branch membership supersedes old single-branch annotation. No fallback for excluded entries.
 const selected=arr(view.objects).filter(o=>(branch?entries.has(o.id):!Array.isArray(view.noteBranches)&&o.noteContext?.world===worldId&&o.noteContext?.branch===noteBranch)&&(!verifiedIds||verifiedIds.has(o.id))&&(!read?.quoteEvidenceOf||read.quoteEvidenceOf(o))),ids=new Set(selected.map(o=>o.id));
 // Global NOTE supersession is not branch authority. A later revision outside this
 // branch may not close the inherited note; use the visible branch membership.
 const objects=selected.map(o=>{if(!branch)return o;const e=entries.get(o.id),r={...o,noteContext:{world:worldId,branch:noteBranch,role:e.role,originBranch:e.originBranch,via:e.via}};
  const successor=selected.filter(x=>x.versionOf===o.id).sort((a,b)=>(b.recordedTurn??b.quoteTurn??0)-(a.recordedTurn??a.quoteTurn??0)||a.id.localeCompare(b.id))[0];
  if(successor){r.superseded=true;r.supersededBy=successor.id;r.closed=true;r.closedBy=successor.id;r.closedHow=successor.versionHow??'superseded';r.effectiveStatus='superseded';}
  else if(r.superseded){r.superseded=false;r.supersededBy=null;if(!ids.has(r.closedBy)){r.closed=false;r.closedBy=null;r.closedHow=null;r.effectiveStatus=r.status??null;}}
  if(r.cluster&&!ids.has(r.cluster))r.cluster=r.id;
  if(r.versionOf&&!ids.has(r.versionOf))r.versionOf=null;
  return r;});
 // [V6 ARCH-NOTE] The branch is a NOTE-classification domain, not an alias for
 // the entire memory scope. Derived rows require a closed, nonempty local input
 // set. A state/alias additionally needs its own exact classified source anchor.
 const memberIds=r=>arr(r.members??r.objectIds??r.objects??r.entries).map(x=>typeof x==='string'?x:x?.id);
 const local=xs=>xs.length>0&&xs.every(id=>ids.has(id));
 const events=new Map([...arr(read?.topicEvents),...arr(read?.identityEvents),...arr(read?.organizationEvents)].map(e=>[e.eventId,e]));
 const historyLocal=r=>{const h=arr(r.history).map(x=>typeof x==='string'?x:x?.eventId).filter(Boolean);const visited=new Set(),todo=[...h];while(read&&todo.length){const id=todo.pop();if(visited.has(id))continue;visited.add(id);const e=events.get(id);if(!e||e.sourcesValid===false||!local(arr(e.memberRefs).map(x=>x.id)))return false;todo.push(...arr(e.dependencies));}return true;};
 const reviewLocal=(r,target=r.id)=>arr(read?.view?.reviewCatalog??view.reviewCatalog).filter(c=>c.target===target||c.inferenceId===target).every(c=>local(c.inputSet?.ids??c.memberIds??[]));
 const anchorLocal=r=>{const a=read?.quoteEvidenceOf?.(r);return !!a&&selected.some(o=>{const b=read.quoteEvidenceOf(o);return b&&b.scopeId===a.scopeId&&sourceIdentity(b)===sourceIdentity(a)&&b.role===a.role&&b.span[0]<=a.span[0]&&b.span[1]>=a.span[1];});};
 const literal=(value,os)=>typeof value==='string'&&value.length>0&&os.some(o=>String(o.quote??'').includes(value));
 const byId=new Map(objects.map(o=>[o.id,o]));
 // Do not reuse global model summaries, entity merges, or contexts containing
 // unclassified text. The classified excerpt is the common read representation.
 const safeObjects=objects.map(o=>{const revised=!!o.superseded&&ids.has(o.supersededBy);return {id:o.id,kind:o.kind,quote:o.quote,text:o.quote??'',quoteTurn:o.quoteTurn,sourceRole:o.sourceRole??'user',turns:[o.quoteTurn],recordedTurn:o.quoteTurn,recordedDay:o.recordedDay,subject:literal(o.subject,[o])?o.subject:'',contexts:arr(o.contexts).filter(x=>literal(x,[o])),status:'note',effectiveStatus:revised?'superseded':'note',superseded:revised,supersededBy:revised?o.supersededBy:null,closed:revised,closedBy:revised?o.supersededBy:null,closedHow:revised?'superseded':null,versionOf:ids.has(o.versionOf)?o.versionOf:null,versionHow:ids.has(o.versionOf)?o.versionHow:undefined,noteContext:o.noteContext,cluster:ids.has(o.cluster)?o.cluster:o.id};});
 const safeById=new Map(safeObjects.map(o=>[o.id,o]));
 const links=arr(view.links).filter(l=>relationInDomain(l,ids)&&l.confidence==='explicit'&&!l.gapFill&&(!l.quote||anchorLocal(l))&&historyLocal(l)&&(l.via!=='owner_relation_review'||arr(view.relationCandidates).some(r=>r.id===l.id&&historyLocal(r)&&reviewLocal(r)))).map(l=>({id:l.id,from:l.from,to:l.to,rel:l.rel,confidence:l.confidence,support:arr(l.support),turns:[...new Set([l.from,l.to,...arr(l.support)].map(id=>byId.get(id)?.quoteTurn).filter(Number.isSafeInteger))]}));
 const linkIds=new Set(links.map(l=>l.id));
 const branchTopics=visibleTopics({objects:safeObjects},arr(view.topics).filter(t=>local([...arr(t.members),...arr(t.anchors)])&&historyLocal(t)&&reviewLocal(t)));
 const groups=arr(view.groups).filter(g=>local(memberIds(g))&&(branch?g.branchId===branch.id:!g.branchId)&&arr(g.relationRefs).every(r=>linkIds.has(r.id))&&historyLocal(g)).map(g=>({...g,title:arr(g.rootRefs).map(id=>safeById.get(id)?.quote??'').join(' / '),topicRefs:arr(g.topicRefs).filter(id=>branchTopics.some(t=>t.id===id)),entityRefs:[],openQuestions:[]}));
 const groupIds=new Set(groups.map(g=>g.id));
 for(const g of projectConfirmedGroups({objects:safeObjects,links,noteBranches:branch?[branch]:[]}))if(!groupIds.has(g.id))groups.push({...g,topicRefs:branchTopics.filter(t=>t.status==='active'&&knowledgeEligible(t,'topics')&&t.members.some(id=>g.members.includes(id))).map(t=>t.id),entityRefs:[],openQuestions:[]});
 const experiences=arr(view.experiences).filter(r=>!r.retainedAfterCleanup&&local([...memberIds(r),...arr(r.counterexamples)])&&historyLocal(r)&&reviewLocal(r));
 const relationCandidates=arr(view.relationCandidates).filter(r=>local([r.from,r.to,...arr(r.support)])&&historyLocal(r)&&reviewLocal(r));
 const identityCandidates=arr(view.identityCandidates).filter(r=>local(inferenceInputs(read?.rawView??view,{...r,type:'identity_candidate'},arr(r.identities).flatMap(memberIds)).ids)&&historyLocal(r)&&reviewLocal(r));
 const identityReviews=arr(view.identityReviews).filter(r=>local([...arr(r.groups).flatMap(memberIds),...arr(r.pending)])&&historyLocal(r));

 const situations=arr(view.situations).filter(r=>local(memberIds(r))&&literal(r.key,memberIds(r).map(id=>byId.get(id)))).map(r=>({...r}));
 const states=arr(view.states).filter(r=>ids.has(r.target)&&anchorLocal(r)).map(r=>({...r,turns:[...new Set([r.quoteTurn,safeById.get(r.target).quoteTurn])]}));
 const aliases=arr(read?.view?.aliases??view.aliases).filter(r=>anchorLocal(r)&&literal(r.entity,selected)&&literal(r.alias,selected));
 const possibleAliases=arr(read?.view?.possibleAliases??view.possibleAliases).filter(r=>anchorLocal(r)&&literal(r.entity,selected)&&literal(r.alias,selected)&&(r.via!=='evolution'||reviewLocal(r,'evolution_alias:'+evolutionKey('evolution_alias',r))));
 // Rebuild surface groups from local subjects. Global alias merges are not branch evidence.
 const surfaces=new Map();for(const o of safeObjects){if(!o.subject)continue;const rows=surfaces.get(o.subject)??[];rows.push(o.id);surfaces.set(o.subject,rows);}
 const entities=[...surfaces].map(([name,objectIds])=>({id:`branch-entity:${JSON.stringify([worldId,noteBranch,name])}`,name,aliases:aliases.filter(a=>a.entity===name).map(a=>a.alias),possibleAliases:possibleAliases.filter(a=>a.entity===name).map(a=>a.alias),objectIds}));
 // Current schema classifies NOTE only; money/intent accounts cannot be imported
 // into a creative branch from real-world objects. This is a domain exclusion.
 const localTurns=r=>[...new Set([...memberIds(r),...arr(r.anchors),...arr(r.counterexamples),...arr(r.support),r.from,r.to,r.target,...arr(r.identities).flatMap(memberIds),...arr(r.groups).flatMap(memberIds),...arr(r.pending)].filter(id=>safeById.has(id)).map(id=>safeById.get(id).quoteTurn))].sort((a,b)=>a-b);
 const localRows=rows=>rows.map(r=>({...r,turns:localTurns(r)}));
 const scoped={noteBranches:branch?[branch]:[],noteVersions:branch?ancestry(arr(view.noteVersions),[branch.head]):[],objects:safeObjects,entities,accounts:[],links,topics:localRows(branchTopics),groups:localRows(groups),experiences:localRows(experiences),relationCandidates:localRows(relationCandidates),states,aliases,possibleAliases,identityReviews:localRows(identityReviews),identityCandidates:localRows(identityCandidates),situations,day:view.day};
 const kinds=['objects','entities','accounts','links','topics','groups','experiences','relationCandidates','states','aliases','possibleAliases','identityReviews','identityCandidates','situations'];
 scoped.branchCoverage=Object.fromEntries(kinds.map(k=>[k,{unit:'knowledge_row',scopeWide:arr(read?.view?.[k]??view[k]).length,admitted:scoped[k].length,excluded:Math.max(0,arr(read?.view?.[k]??view[k]).length-scoped[k].length),...(k==='accounts'?{policy:'note_domain_only'}:{}),semanticCompleteness:'unknown'}]));
 const annotated=annotateKnowledgeState(scoped);for(const k of kinds)annotated[k]=annotated[k].map(r=>({...r,cognitiveState:{...r.cognitiveState,scope:{kind:'note_branch',world:worldId,branch:noteBranch}}}));return annotated;
}
function controlHistory(read,view,row){
 const ids=new Set(arr(row.history).map(h=>typeof h==='string'?h:h?.eventId).filter(Boolean));
 const visible=new Set(arr(view.objects).map(o=>o.id)),raw=topicObjects(read.rawView??view);
 return [...arr(read.topicEvents),...arr(read.identityEvents),...arr(read.organizationEvents)].filter(e=>ids.has(e.eventId)&&e.sourcesValid!==false&&e.memberRefs?.length&&e.memberRefs.every(r=>visible.has(r.id)&&raw.has(r.id)&&topicMemberRevision(raw.get(r.id))===r.revision)).sort((a,b)=>a.sequence-b.sequence).map(e=>({id:'history:'+e.eventId,objectId:row.id??row.surface,sequence:e.sequence,at:e.at,operation:e.operation,turns:[...new Set(e.memberRefs.flatMap(r=>[raw.get(r.id).quoteTurn,...arr(raw.get(r.id).turns)]))].filter(Number.isSafeInteger),memberRefs:e.memberRefs}));
}
// [V6 ARCH-NOTE] 先选定范围与操作，再分页。history/graph 的前置限制和 page.coverage 必须同义，不能隐藏未遍历节点。
export function knowledgeQuery(read,options={}){
 const {operation='query',kind='objects',query='',id,depth=1,now,scopeStamp,cursor,limit=32,maxBytes=24000,publicOnly=false,worldId,noteBranch,fragmentRows=false}=options;
 if(!operations.has(operation)||!kinds.has(kind)||typeof query!=='string'||Buffer.byteLength(query)>4096||id!==undefined&&(typeof id!=='string'||id.length>512)||!Number.isSafeInteger(depth)||depth<1||depth>4)throw Error('knowledge query: invalid operation');
 if(['lookup','open','expand','traverse','history','members'].includes(operation)&&!id)throw Error('knowledge query: handle required');
 const view={...branchView(publicOnly||worldId!==undefined&&read.quoteEvidenceOf?publicKnowledgeView(read.view):read.view,worldId,noteBranch,{read})};if(kind==='dependencies'){const graph=cognitiveDependencies(view);view.dependencies=graph.rows.map(r=>({...r,id:r.key,objectId:r.id}));}const base=arr(view[kind]).map(r=>['aliases','possibleAliases'].includes(kind)&&!r.id?{...r,id:`alias:${r.entity}:${r.alias}:${r.quoteTurn}`} :kind==='identityReviews'&&!r.id?{...r,id:r.surface}:kind==='situations'&&!r.id?{...r,id:r.key}:r);let rows=base,search=query,resultKind=kind;
 if(operation==='resolve'){const q=norm(query);const review=kind==='entities'?arr(view.identityReviews).find(r=>norm(r.surface)===q):null;const matched=new Set(arr(review?.groups).map(g=>g.id));rows=base.filter(r=>[r.name,r.surface,r.id,...arr(r.aliases)].some(n=>norm(n)===q)||matched.has(r.id)||review&&norm(r.name).startsWith(q+'〔'));search='';}
 if(['lookup','open','history'].includes(operation)){rows=kind==='groups'?[groupByHandle(base,id)].filter(Boolean):base.filter(r=>r.id===id||kind==='objects'&&read.knowledgeIdentityOf?.(r)?.knowledgeIdentity===id);search='';if(operation==='history'){if(kind==='noteBranches'&&rows.length){rows=ancestry(arr(view.noteVersions),[rows[0].head]);resultKind='noteVersions';}else if(kind==='noteVersions'&&rows.length){rows=ancestry(arr(view.noteVersions),[id]);}else if(kind==='objects'&&rows.length){const revisions=revisionGraph(base);rows=[...new Map(rows.flatMap(row=>revisions.component(row.id)).map(row=>[row.id,row])).values()].map(r=>{const stateHistory=arr(view.states).filter(s=>s.target===r.id);return {...r,revision:revisions.describe(r.id),stateHistory,turns:[...new Set([...arr(r.turns),...stateHistory.flatMap(s=>[s.quoteTurn,...arr(s.turns)])])].filter(Number.isSafeInteger)};});}else {const history=rows.flatMap(r=>controlHistory(read,view,r));rows=history.length?history:rows.map(r=>({...r,history:r.history??[],coverage:'recorded history only'}));}}}
 if(operation==='members'){
  if(!['groups','experiences','topics','noteBranches'].includes(kind))throw Error('knowledge query: membership requires an organization kind');
  const anchor=kind==='groups'?groupByHandle(base,id):base.find(r=>r.id===id),members=new Set(arr(anchor?.members)),counterexamples=new Set(arr(anchor?.counterexamples));
  rows=arr(view.objects).filter(r=>members.has(r.id)||counterexamples.has(r.id)).map(r=>({...r,membership:{organizationId:anchor?.id??id,role:counterexamples.has(r.id)?'counterexample':'member'}}));
  search='';resultKind='objects';
 }
 if(['expand','traverse'].includes(operation)){
  const anchor=base.find(r=>r.id===id);const known=new Set(arr(view.objects).map(o=>o.id));const seen=new Set(anchor?[id,...arr(anchor.members??anchor.objectIds??anchor.rootRefs).filter(x=>known.has(x))].filter(x=>known.has(x)):[]);
  // The requested depth bounds traversal, not the number of valid vertices.
  // Enumerate the complete authorized depth-limited result before pagination.
  const neighbors=new Map();for(const l of arr(view.links))if(l.confidence==='explicit'&&!l.gapFill&&known.has(l.from)&&known.has(l.to)&&arr(l.support).every(id=>known.has(id))){for(const [a,b] of [[l.from,l.to],[l.to,l.from]]){if(!neighbors.has(a))neighbors.set(a,new Set());neighbors.get(a).add(b);}}
  let frontier=[...seen];for(let n=0;n<(operation==='expand'?1:depth)&&frontier.length;n++){const next=[];for(const k of frontier)for(const v of neighbors.get(k)??[]){if(seen.has(v))continue;seen.add(v);next.push(v);}frontier=next;}
  rows=arr(view.objects).filter(r=>seen.has(r.id));search='';resultKind='objects';
 }
 if(operation==='aggregate'){const q=norm(query);const matched=base.filter(r=>!q||norm(JSON.stringify(r)).includes(q));rows=[{id:'count',count:matched.length,unit:'visible derived rows',completeWithinScope:'unknown'}];search='';}
 // Branch catalog references are the exact classified object anchors, not every
 // source of a mixed turn. Other branch metadata may be read only from branchView.
 const pageEvidenceOf=worldId===undefined?undefined:row=>{
  const ids=new Set([row.id,row.target,row.from,row.to,...arr(row.members),...arr(row.counterexamples),...arr(row.support),...arr(row.objectIds),...arr(row.objects),...arr(row.affected),...arr(row.memberRefs),...arr(row.anchors),...arr(row.pending),...arr(row.identities).flatMap(r=>arr(r.members??r.objectIds??r.objects)),...arr(row.groups).flatMap(r=>arr(r.members??r.objectIds??r.objects))].map(x=>typeof x==='string'?x:x?.id));
  const anchors=[read.quoteEvidenceOf?.(row),...arr(view.objects).filter(o=>ids.has(o.id)).map(o=>read.quoteEvidenceOf?.(o))].filter(Boolean);
  return [...new Map(anchors.map(e=>[JSON.stringify([e.scopeId,e.sourceId,e.sourceVersion,e.role,e.span]),e])).values()];
 };
 const page=semanticPage({...read,pageEvidenceOf,view:{...view,...(Array.isArray(view[resultKind])||operation!=='query'?{[resultKind]:rows}:{})}},{kind:resultKind,query:search,now,scopeStamp:[scopeStamp,operation,kind,id??null,depth,query,publicOnly,worldId??null,noteBranch??null],cursor,limit,maxBytes,fragmentRows});
 return {...page,schema:'che.knowledge.query/v1',operation,...(worldId!==undefined&&Array.isArray(read.view.noteBranches)&&!view.noteBranches?.length?{status:'unavailable',warnings:[...page.warnings,{kind:'branch_unavailable'}]}:{}),ambiguity:operation==='resolve'&&rows.length>1,coverage:{...page.coverage,...(view.branchCoverage?{branchScope:view.branchCoverage}:{}),...(['expand','traverse'].includes(operation)?{depth:operation==='expand'?1:depth,graphTraversalComplete:true,completeWithinScope:'unknown'}:{})}};
}
