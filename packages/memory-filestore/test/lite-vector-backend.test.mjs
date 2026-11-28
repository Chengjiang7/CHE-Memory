import test from 'node:test';
import assert from 'node:assert/strict';
import {annCandidates,vectorBackend} from '../src/index/usearch-backend.mjs';
test('Lite keeps exact vector search; no approximate candidate truncation',()=>{
 assert.equal(vectorBackend,'native');
 assert.equal(annCandidates({docs:new Map()},new Float32Array([1,0]),performance.now()+1000,{minSize:1,limit:1}),null);
});
