import path from 'node:path';
import {readJSONIfExists,writeAtomic,safeName} from '../../../memory-filestore/src/storage/fsio.mjs';
import {buildLevels} from '../../../memory-filestore/src/index/summary-levels.mjs';
export {buildLevels} from '../../../memory-filestore/src/index/summary-levels.mjs';
export function validateSemanticLevels(value,text){
 if(!value||typeof value.L0!=='string'||!value.L0.trim()||Buffer.byteLength(value.L0)>120||typeof value.L1!=='string'||!value.L1.trim()||Buffer.byteLength(value.L1)>420||!Array.isArray(value.quotes)||!value.quotes.length||value.quotes.length>8||value.quotes.some(q=>typeof q!=='string'||!q.trim()||!text.includes(q)))throw new Error('invalid semantic summary or original quote');
 return value;
}
export class SummaryStore{
 constructor(root,{mode='disk'}={}){this.dir=path.join(root,'indexes','prepared-summaries');if(!['disk','lazy'].includes(mode))throw new Error('invalid summaryCache mode');this.mode=mode;}
 file(ref){return path.join(this.dir,safeName(JSON.stringify([ref.id,ref.version]))+'.json');}
 semanticFile(ref){return this.file(ref)+'.semantic.json';}
 async save(ref,text){if(!ref?.id||!ref.version||this.mode==='lazy')return;await writeAtomic(this.file(ref),JSON.stringify({ref,sourceHash:safeName(String(text)),levels:buildLevels(text)}));}
 async saveSemantic(ref,text,value){validateSemanticLevels(value,text);await writeAtomic(this.semanticFile(ref),JSON.stringify({ref,sourceHash:safeName(text),contract:'che.memory.summary/v1',value,digest:safeName(JSON.stringify(value))}));}
 async getSemantic(ref,text){if(!ref?.id||!ref.version||typeof text!=='string')return;try{const d=await readJSONIfExists(this.semanticFile(ref));if(d?.ref?.id!==ref.id||d.ref.version!==ref.version||d.sourceHash!==safeName(text)||d.contract!=='che.memory.summary/v1'||d.digest!==safeName(JSON.stringify(d.value)))return;const value=validateSemanticLevels(d.value,text);return {L0:value.L0,L1:value.L1,algorithm:'semantic/v1',semantic:true};}catch{return;}}
 async get(ref,text,{semantic=false}={}){
  if(!ref?.id||!ref.version||typeof text!=='string')return;
  if(semantic){const generated=await this.getSemantic(ref,text);if(generated)return generated;}
  const expected=buildLevels(text);if(this.mode==='lazy')return {...expected,lazy:true};let d;try{d=await readJSONIfExists(this.file(ref));}catch{}
  // Recompute deterministic summary instead of trusting a stale or poisoned cache. Old v1 data is readable without migration.
  if(d?.ref?.id===ref.id&&d.ref.version===ref.version&&d.sourceHash===safeName(text)&&d.levels?.algorithm===expected.algorithm&&d.levels.L0===expected.L0&&d.levels.L1===expected.L1)return d.levels;
  return {...expected,lazy:true};
 }
}
