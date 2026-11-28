import test from 'node:test';
import assert from 'node:assert/strict';
import {graphRetrieve,visibleEndpoints} from '../src/recall/graph-retrieval.mjs';
import {refKey} from '../src/storage/ledger.mjs';
const ref=(id,version=1)=>({id,version});
const key=(id,version=1)=>refKey(ref(id,version));
const edge=(id,a,b,predicate='related_to',status='active')=>({ref:ref(id),roles:{from:typeof a==='string'?ref(a):a,to:typeof b==='string'?ref(b):b},predicate,status});
function fixture(ids,relations){const byKey=new Map(ids.map(id=>[key(id),{ref:ref(id)}]));return {byKey,read:{relationsOf:id=>relations.filter(r=>Object.values(r.roles).some(x=>x.id===id))}};}
test('R6 graph: reaches multi-hop candidates with bounded weighted paths and no cycles',()=>{
 const relations=[edge('ab','a','b','supports'),edge('bc','b','c','supports'),edge('cd','c','d','causes'),edge('da','d','a','related_to','disputed')];
 const args=fixture(['a','b','c','d'],relations);const r=graphRetrieve({...args,seeds:[key('a')],maxVisits:100,maxDepth:3});
 assert.ok(r.keys.includes(key('d')));assert.equal(r.paths.get(key('c')).nodes.length,3);assert.equal(new Set(r.paths.get(key('d')).nodes).size,r.paths.get(key('d')).nodes.length);
 const limited=graphRetrieve({...args,seeds:[key('a')],maxVisits:1,maxDepth:3});assert.equal(limited.visits,1);assert.ok(limited.pruned);assert.ok(!limited.keys.includes(key('c')));
});
test('R6 graph: invisible endpoint and stale revision never become traversal bridges',()=>{
 const relations=[edge('ab','a','b'),edge('hidden','b','private'),edge('stale','b',ref('c',2))];
 const args=fixture(['a','b','c'],relations);assert.deepEqual(visibleEndpoints(relations[1],args.byKey),[]);assert.deepEqual(visibleEndpoints(relations[2],args.byKey),[]);
 const r=graphRetrieve({...args,seeds:[key('a')],maxVisits:100});assert.deepEqual(r.keys,[key('b')]);
});
