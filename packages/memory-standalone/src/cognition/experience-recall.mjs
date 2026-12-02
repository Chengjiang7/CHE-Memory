// [V6 ARCH-NOTE] 经验/知识组候选及受预算约束的交付。经验是模型推断，条件与例外属于结论语义；可分页原始证据但不能裁掉适用边界。
// B04: complete applicability semantics plus explicit bounded evidence coverage.
// Shared contextual discovery. A similarity hit is an inference candidate, not an instruction to apply a rule.
import {clippedText,relevantWindow} from './text-granularity.mjs';
import {topicObjects} from './topics.mjs';
import {knowledgeEligible} from './knowledge-state.mjs';
const norm=x=>String(x??'').normalize('NFKC').trim().toLowerCase();
export function experienceViews(view){const objects=topicObjects(view);return (view.experiences??[]).filter(e=>e.nature==='inference'&&knowledgeEligible(e,'experiences','inference_candidate')&&e.members?.length>=2&&[...e.members,...(e.counterexamples??[])].every(id=>objects.has(id))).map(e=>({id:e.id,text:[e.subject,e.situation,e.lesson,...e.conditions,...e.exceptions].join('；')}));}
export function experienceCandidates(view,{question,subjects=[],conditions=[],vectorHits=[],floor=.55,limit=6}={}){
 const objects=topicObjects(view),valid=new Set(experienceViews(view).map(v=>v.id)),q=norm(question),vs=new Map(vectorHits.filter(r=>Number.isFinite(r.score)&&r.score>=floor&&r.score<=1.001).map(r=>[r.id,r.score]));
 const subjectSet=new Set(subjects.map(norm)),conditionSet=new Set(conditions.map(norm)),rows=[];
 for(const e of view.experiences??[]){if(!valid.has(e.id))continue;const subject=norm(e.subject);if(subjectSet.size&&!subjectSet.has(subject))continue;
  const exception=e.exceptions.some(x=>conditionSet.has(norm(x))||(norm(x).length>=2&&q.includes(norm(x))));if(exception)continue;
  const keys=[e.situation,...e.conditions].map(norm).filter(k=>k.length>=2);const lexical=keys.some(k=>q.includes(k)||q.length>=3&&k.includes(q)),score=vs.get(e.id);if(!lexical&&score===undefined)continue;
  const os=[...new Set([...e.members,...e.counterexamples])].map(id=>objects.get(id));
  const lines=os.map(o=>({id:o.id,evidenceRole:e.counterexamples.includes(o.id)?'counterexample':'member',text:`${e.counterexamples.includes(o.id)?'反例':'观察'}：${o.quote}`,turns:[...new Set([o.quoteTurn,...(o.turns??[])])],quoteTurn:o.quoteTurn,quote:o.quote,sourceRole:o.sourceRole??'user'}));
  if(!lines.length)continue;rows.push({score:(lexical?1:0)+(score??0),section:{id:e.id,kind:'experience',title:'经验归纳（推断，适用性待核验）',notes:['主体：'+e.subject,e.situation+'：'+e.lesson,...e.conditions.map(x=>'条件：'+x),...e.exceptions.map(x=>'例外：'+x),'仅作回忆候选，不自动应用。'],lines}});
 }
 return rows.sort((a,b)=>b.score-a.score||a.section.id.localeCompare(b.section.id)).slice(0,limit).map(r=>r.section);
}

export function groupCandidates(view,question,{vectorHits=[],floor=.55}={}){
 const q=norm(question),objects=topicObjects(view),out=[],semantic=new Map(vectorHits.filter(r=>Number.isFinite(r.score)&&r.score>=floor&&r.score<=1.001).map(r=>[r.id,r.score]));
 for(const g of (view.groups??[])){
  const title=String(g.title??'');if(!title||!knowledgeEligible(g,'groups')||['inactive','merged','split'].includes(g.status)||g.redirect||g.splitInto?.length)continue;
  const os=(g.members??[]).map(id=>objects.get(id));if(os.length<2||os.some(o=>!o))continue;
  const memberHit=os.some(o=>[o.quote,o.text,o.subject].some(x=>{const k=norm(x);return k.length>=3&&(q.includes(k)||q.length>=3&&k.includes(q));}));if(!q.includes(norm(title))&&!memberHit&&!semantic.has(g.id))continue;
  const lines=os.map(o=>({id:o.id,evidenceRole:'member',text:o.quote,turns:[...new Set([o.quoteTurn,...(o.turns??[])])],quoteTurn:o.quoteTurn,quote:o.quote,sourceRole:o.sourceRole??'user'}));
  out.push({score:(q.includes(norm(title))||memberHit?1:0)+(semantic.get(g.id)??0),section:{id:g.id,kind:'group',title:'知识组'+(g.branchId?'（'+g.branchId+'）':'')+'：'+title,notes:['已确认关系组织的现有成员；不代表完整现实经历。'],lines}});
 }
 return out.sort((a,b)=>b.score-a.score||a.section.id.localeCompare(b.section.id)).map(x=>x.section);
}

// Preserve the complete inference semantics (lesson, conditions, exceptions) while
// allowing an explicitly partial evidence page. Counterexamples are prioritized;
// a partial evidence page never establishes applicability or proves the inference.
export function boundedOrganizationSections(proposed,{budget=8000,visible=()=>true,maxSections=2,question,diagnostics}={}){
 const sections=[];const omitted={};const omit=reason=>{omitted[reason]=(omitted[reason]??0)+1;};let used=0;const cost=s=>Buffer.byteLength([`〔${s.title}〕`,...s.notes,...s.lines.map(l=>l.text)].join('\n'))+2;
 for(const sec of proposed){if(sections.length>=maxSections){omit('section_limit');continue;}
  if(!sec.lines?.length||!Array.isArray(sec.notes)||sec.notes.some(n=>typeof n!=='string')||!['group','experience'].includes(sec.kind)){omit('invalid_section');continue;}
  if(sec.lines.some(l=>!l.turns.every(visible))){omit('invisible_evidence');continue;}
  const total=sec.coverage?.total??sec.lines.length,totalCounterexamples=sec.coverage?.counterexamplesTotal??sec.lines.filter(l=>l.evidenceRole==='counterexample').length,lines=[];
  const notes=sec.notes.filter(n=>!n.startsWith('本次展示 '));
  const page=()=>{const counterexamplesShown=lines.filter(l=>l.evidenceRole==='counterexample').length,excerpted=lines.filter(l=>l.excerpt===true).length;
   return {...sec,notes:[...notes,`本次展示 ${lines.length}/${total} 条证据${sec.kind==='experience'?`（反例 ${counterexamplesShown}/${totalCounterexamples}）`:''}；${excerpted?`${excerpted} 条原文为截取；`:''}可按 ${sec.id} 使用 members 分页访问完整成员目录。`],lines:[...lines],coverage:{shown:lines.length,total,complete:lines.length===total&&excerpted===0,memberComplete:lines.length===total,excerpted,counterexamplesShown,counterexamplesTotal:totalCounterexamples,semanticCompleteness:'unknown'}};};
  const q=norm(question),score=l=>{const t=norm(l.text);return q&&t.includes(q)?2:q&&t.length>=3&&q.includes(t)?1:0;};
  const ordered=[...sec.lines].sort((a,b)=>Number(b.evidenceRole==='counterexample')-Number(a.evidenceRole==='counterexample')||score(b)-score(a));
  for(const line of ordered.slice(0,12)){const window=line.text.length>400&&question?relevantWindow(line.text,question,380):null;const text=window?(line.evidenceRole==='counterexample'&&!window.text.startsWith('反例')?'反例：':'')+window.text+'…（原文截取）':clippedText(line.text,400);lines.push({...line,text,excerpt:line.excerpt===true||text!==line.text});if(used+cost(page())>budget){lines.pop();break;}}
  if(!lines.length){omit('byte_budget');continue;}const selected=page();used+=cost(selected);sections.push(selected);
 }
 if(diagnostics)Object.assign(diagnostics,{unit:'organization_section',eligible:proposed.length,selected:sections.length,complete:sections.length===proposed.length&&sections.every(s=>s.coverage.complete),omittedReasons:omitted,semanticCompleteness:'unknown'});
 return sections;
}
