// [V6 ARCH-NOTE] versionOf describes an explicit revision, not a semantic relation,
// title match or general dependency. A graph is local to the already authorized view.
// It may branch; each revision has at most one predecessor. Do not select a head
// merely because it has the largest ID or is the last element in the array.
export function revisionGraph(objects=[]){
 const byId=new Map(),children=new Map(),issues=[],roots=new Map();
 for(const o of objects)if(typeof o?.id==='string'&&!byId.has(o.id))byId.set(o.id,o);
 for(const o of byId.values()){
  const p=o.versionOf;if(p==null)continue;
  const parent=byId.get(p);
  if(!parent){issues.push({kind:'dangling_revision_parent',id:o.id});continue;}
  if(Number.isFinite(o.recordedTurn)&&Number.isFinite(parent.recordedTurn)&&o.recordedTurn<parent.recordedTurn)issues.push({kind:'revision_precedes_parent',id:o.id});
  if(!children.has(p))children.set(p,[]);children.get(p).push(o.id);
 }
 // Memoized iterative parent walks avoid recursion and quadratic walks on a chain.
 for(const id of byId.keys()){
  if(roots.has(id))continue;let cur=id,root=null;const path=[],seen=new Map();
  while(cur!=null){
   if(roots.has(cur)){root=roots.get(cur);break;}
   if(seen.has(cur)){for(const node of path.slice(seen.get(cur)))issues.push({kind:'revision_cycle',id:node});break;}
   const row=byId.get(cur);if(!row)break;
   seen.set(cur,path.length);path.push(cur);
   if(row.versionOf==null){root=cur;break;}cur=row.versionOf;
  }
  for(const node of path)roots.set(node,root);
 }
 // Connected revision component; complete over the visible view, not the global
 // database. The caller applies an ordinary explicit page budget afterwards.
 function component(id){if(!byId.has(id))return [];const seen=new Set(),todo=[id];while(todo.length){const cur=todo.pop();if(seen.has(cur)||!byId.has(cur))continue;seen.add(cur);const parent=byId.get(cur).versionOf;if(parent!=null)todo.push(parent);for(const child of children.get(cur)??[])todo.push(child);}return objects.filter(o=>seen.has(o.id));}
 function describe(id){if(!byId.has(id))return null;const row=byId.get(id);return {revisionId:id,rootRevisionId:roots.get(id)??null,parentRevisionId:row.versionOf??null,successorRevisionIds:[...(children.get(id)??[])].sort(),lineageComplete:roots.get(id)!=null};}
 return {issues,component,describe};
}
