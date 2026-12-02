// [V6 ARCH-NOTE] 统一认知读取投影的关键入口：先 ledger.view，再身份候选/已确认身份、组织、专题、复核目录及派生知识组。
// 被排除的旧演化可触发第二次 ledger.view；最后返回 view、结构诊断和依赖图。投影不应自行写账本。
// 专题使用资格统一由 reviewStatus 与 lifecycle 决定；assertProjectionTransition 比较新增错误，不是完整全量强校验。
import {reviewCatalog,inferenceCatalog} from './review-catalog.mjs';
// Single projection contract for native reads, authorized retrieval, audit and replay.
import {projectIdentities,projectIdentityCandidates} from './semantic-identities.mjs';
import {projectOrganization,validateOrganization} from './organization.mjs';
import {organizationInvariants} from './structure-invariants.mjs';
import {cognitiveDependencies} from './dependency-graph.mjs';
import {projectTopics} from './topics.mjs';
import {annotateKnowledgeState,knowledgeEligible} from './knowledge-state.mjs';
// [V6 ARCH-NOTE] 唯一共享投影函数的现行调用顺序：原始视图 -> 身份 -> 组织/专题 -> 复核排除 -> 组/依赖/诊断；不应在此调用模型或提交。
export function projectSemantic({ledger,visible,day,topicEvents=[],identityEvents=[],organizationEvents=[],evidenceOf,reviewEvolution=false,previousDependencyGraph,dependencyMetrics,bindEvents,sourceRevisionOf,groupCache}){
 const rawView=ledger.view({visible,day});
 const sourceDependencyVersions=sourceRevisionOf?new Map(rawView.objects.map(o=>[o.id,sourceRevisionOf(o)])):undefined;
 if(sourceDependencyVersions)rawView.sourceDependencyVersions=sourceDependencyVersions;
 if(bindEvents){({topicEvents,identityEvents,organizationEvents}=bindEvents(rawView,{topicEvents,identityEvents,organizationEvents}));}
 const pending=projectIdentityCandidates(rawView,organizationEvents,projectIdentities(rawView,identityEvents,evidenceOf),evidenceOf),identities={...pending.identities,invalid:[...(pending.identities.invalid??[]),...(pending.invalid??[])]};
 let base=identities.rows.length?ledger.view({visible,day,identities}):rawView;
 if(sourceDependencyVersions)base.sourceDependencyVersions=sourceDependencyVersions;
 let organization=projectOrganization(base,organizationEvents.filter(e=>!['identity_candidate','checkpoint'].includes(e.operation.type)),evidenceOf,{groupCache});
 const topicProjection=projectTopics(rawView,topicEvents,evidenceOf);
 let topics=topicProjection.rows;
 const reviews=reviewCatalog({ledger,raw:rawView,context:{...base,objects:organization.objects,noteBranches:organization.noteBranches},topicRows:topics,topicEvents,organizationEvents,evidenceOf,enabled:reviewEvolution});
 if(reviews.excluded.size){base=ledger.view({visible,day,identities,excludeEvolution:reviews.excluded});if(sourceDependencyVersions)base.sourceDependencyVersions=sourceDependencyVersions;organization=projectOrganization(base,organizationEvents.filter(e=>!['identity_candidate','checkpoint'].includes(e.operation.type)),evidenceOf,{groupCache});}
 // A failed multipart topic review is a derived quarantine, not a fabricated owner action.
 const topicReviews=new Map(),unsupportedTopics=new Set();for(const r of reviews.rows)if(r.kind==='topic'){if(!topicReviews.has(r.target))topicReviews.set(r.target,r);if(r.status==='unsupported')unsupportedTopics.add(r.target);}
 topics=topics.map(t=>unsupportedTopics.has(t.id)?{...t,status:'inactive'}:t);
 const topicMembership=new Map();for(const t of topics)if(t.status==='active'&&knowledgeEligible({...t,reviewStatus:topicReviews.get(t.id)?.status},'topics'))for(const id of t.members){if(!topicMembership.has(id))topicMembership.set(id,[]);topicMembership.get(id).push(t.id);}
 const groups=organization.groups.map(g=>({...g,topicRefs:[...new Set(g.members.flatMap(id=>topicMembership.get(id)??[]))].sort()}));
 const view={...base,objects:organization.objects,links:organization.links,groups,noteBranches:organization.noteBranches,noteVersions:organization.noteVersions};
 if(topics.length)view.topics=topics.map(t=>{const r=topicReviews.get(t.id);return r?{...t,reviewStatus:r.status}:t;});
  if(organization.experiences.length)view.experiences=organization.experiences;
 if(organization.relationCandidates.length)view.relationCandidates=organization.relationCandidates;
 if(pending.candidates.length)view.identityCandidates=pending.candidates;
 const large=inferenceCatalog({rawView,view},organizationEvents,evidenceOf);
 // A multipart review never confirms an identity or relation. All parts must
 // support the original inference, AND current deterministic constraints must
 // permit it. The authoritative original event remains unchanged.
 for(const r of large){const rows=r.inferenceKind==='experience'?view.experiences:r.inferenceKind==='identity_candidate'?view.identityCandidates:view.relationCandidates;const row=rows?.find(x=>x.id===r.inferenceId);if(!row||r.status==='needs_review')continue;
  if(r.status==='reviewed')try{validateOrganization(r.inferenceKind==='identity_candidate'?rawView:view,r.prior,groups);row.dependencyVersion=r.dependencyVersion;delete row.reviewReason;row.reviewStatus='reviewed';if(r.inferenceKind==='experience')row.status='candidate';}catch{r.status='unsupported';}
  if(r.status==='unsupported'){row.reviewStatus='unsupported';row.reviewReason='review_unsupported';}
 }
 if(reviews.rows.length||large.length)view.reviewCatalog=[...reviews.rows,...large];

 const published=annotateKnowledgeState(view);
 return {rawView,baseView:base,view:published,controlEvents:{topicEvents,identityEvents,organizationEvents},structuralIssues:organizationInvariants(published),dependencyGraph:cognitiveDependencies(published,{previous:previousDependencyGraph,metrics:dependencyMetrics}),identities,organization:{...organization,groups},topicProjection};
}

// All control-event entry points may compare the candidate projection before the write.
// Legacy diagnostics are not promoted into unrelated new failures; new structural violations are rejected.
// [V6 ARCH-NOTE] 当前拒绝新引入的结构问题与指定事件重放失败；不是“所有状态都严格无缺陷”的证明。
export function assertProjectionTransition(before,after,eventId){const prev=new Map();for(const x of before.structuralIssues??[]){const k=JSON.stringify([x.kind,x.id]);prev.set(k,(prev.get(k)??0)+1);}const introduced=(after.structuralIssues??[]).filter(x=>{const k=JSON.stringify([x.kind,x.id]),n=prev.get(k)??0;if(n){prev.set(k,n-1);return false;}return true;});if(introduced.length)throw Error('projection invariant: '+JSON.stringify(introduced.slice(0,8)));const invalid=[...(after.identities?.invalid??[]),...(after.organization?.invalid??[]),...(after.topicProjection?.invalid??[])];if(invalid.includes(eventId))throw Error('projection operation rejected by replay');return after;}
