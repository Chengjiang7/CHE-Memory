// [V6 ARCH-NOTE] 检索候选的证据分组，与认知层持久控制事件和知识组的身份不同。不要把临时候选分组当作已确认关系。
// Relations are hints, never confirmed facts or persisted identity links.
export function candidateGroups(cands,links){
  const ids=new Map(cands.map((c,i)=>[c.idx,i+1]));const groups=new Map();
  for(const {idx,anchor,relation} of links){if(!ids.has(idx)||!ids.has(anchor)||idx===anchor)continue;
    if(!groups.has(anchor))groups.set(anchor,{anchor:ids.get(anchor),possible_members:[],relations:[]});
    const g=groups.get(anchor),id=ids.get(idx),type=relation??'possible_supplement';
    if(!g.possible_members.includes(id))g.possible_members.push(id);
    if(!g.relations.some(r=>r.id===id&&r.type===type))g.relations.push({id,type});
  }
  return [...groups.values()];
}
