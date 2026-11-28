import {issue} from '../../../memory-filestore/src/storage/fsio.mjs';
import {validateSchema} from '../runtime/prompts.mjs';
const defaults={observation:{base:'observation',description:'Observed or reported facts',operations:['insert','update','delete']},preference:{base:'preference',description:'Explicit preference',operations:['insert','update','delete']},inference:{base:'inference',description:'Hypothetical inference',operations:['insert','update','delete']}};
// R6: CHE-native durable intent taxonomy; source evidence and authority remain separate.
const durableTypes=Object.fromEntries(Object.entries({standing_instruction:'Ongoing speaker instruction, not current-turn request',constraint:'Continuing scope-bound rule or constraint',decision:'Explicit adopted decision, not a proposal',commitment:'Explicit commitment, not completed action',goal:'Explicit continuing goal, not achievement'}).map(([name,description])=>[name,{base:'observation',description,operations:['insert','update','delete']} ]));
export function memoryTypes(custom={}){
 const out=Object.assign(Object.create(null),defaults);
 if(!custom||typeof custom!=='object'||Array.isArray(custom))throw issue('ADMISSION_REJECTED','memory.types','expected memoryTypes object');
 for(const [name,c] of Object.entries(custom)){
   if(!/^[a-z][a-z0-9_]{0,47}$/.test(name)||Object.hasOwn(defaults,name)||!c||!Object.hasOwn(defaults,c.base)||typeof c.description!=='string'||!c.description.trim()||!Array.isArray(c.operations)||!c.operations.length||c.operations.some(x=>!['insert','update','delete'].includes(x))||!['auto','review',undefined].includes(c.admission))throw issue('ADMISSION_REJECTED','memory.types','invalid custom type: '+name);
   const fields=c.fields??{};if(!fields||typeof fields!=='object'||Array.isArray(fields)||Object.entries(fields).some(([k,v])=>!/^[a-z][a-z0-9_]{0,47}$/.test(k)||!['string','integer','number','boolean'].includes(v?.type)))throw issue('ADMISSION_REJECTED','memory.types','invalid custom fields: '+name);
   if(c.identityFields!==undefined&&(!Array.isArray(c.identityFields)||!c.identityFields.length||new Set(c.identityFields).size!==c.identityFields.length||c.identityFields.some(k=>!Object.hasOwn(fields,k)||fields[k].required!==true||fields[k].type!=='string')))throw issue('ADMISSION_REJECTED','memory.types','identityFields must name unique required string fields');
   out[name]={...c,fields};
 }
 for(const [name,type] of Object.entries(durableTypes))if(!Object.hasOwn(out,name))out[name]=type;
 return out;
}
export function validateTypeCandidate(registry,c){
 const type=registry[c?.kind];if(!type)throw issue('MODEL_OUTPUT_INVALID','memory.types','unknown memory type');
 const op=c.op??'insert';if(!type.operations.includes(op))throw issue('MODEL_OUTPUT_INVALID','memory.types','operation not allowed for '+c.kind);
 if(type.fields){const required=Object.keys(type.fields).filter(k=>type.fields[k].required===true);validateSchema({type:'object',properties:type.fields,required,additionalProperties:false},c.fields??{});}
 if(type.identityFields?.some(k=>typeof c.fields?.[k]!=='string'||!c.fields[k].trim()))throw issue('MODEL_OUTPUT_INVALID','memory.types','empty identity field');
 return type;
}
