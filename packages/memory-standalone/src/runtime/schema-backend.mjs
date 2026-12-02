import { createRequire } from 'node:module';
import { issue } from '../../../memory-filestore/src/storage/fsio.mjs';

// R6 optional direct dependency: Ajv (MIT), https://github.com/ajv-validator/ajv
// No vendored code. Auto selects installed Ajv; explicit native is the dependency-free baseline.
const backend=process.env.CHE_MEMORY_SCHEMA_BACKEND??'auto';
if(!['auto','native','ajv'].includes(backend))throw issue('ADMISSION_REJECTED','runtime.contract','unknown schema backend');

let ajv;
if(backend!=='native'){
 const require=createRequire(import.meta.url);
 let Ajv;
 try{const m=require('ajv');Ajv=m.default??m;}catch(error){if(backend==='ajv'||error.code!=='MODULE_NOT_FOUND'||!error.message.startsWith("Cannot find module 'ajv'"))throw error;}
 // `required:true` is CHE field metadata, not JSON Schema syntax. Normalized before compilation.
 // Preserve optional undefined properties (JSON transport omits them) and reject mutation/coercion.
 if(Ajv)ajv=new Ajv({strict:true,allErrors:false,coerceTypes:false,useDefaults:false,removeAdditional:false,validateFormats:false});
}
export const schemaBackend=ajv?'ajv':'native';
const cache=new WeakMap();
function normalize(schema){
 if(!schema||typeof schema!=='object'||Array.isArray(schema))return schema;
 const out={...schema};if(typeof out.required==='boolean')delete out.required;
 if(out.properties)out.properties=Object.fromEntries(Object.entries(out.properties).map(([k,v])=>[k,normalize(v)]));
 if(out.items)out.items=normalize(out.items);
 return out;
}
export function validateWithBackend(schema,value,path='$'){
 if(!ajv)return;
 let validate=cache.get(schema);if(!validate){validate=ajv.compile(normalize(schema));if(Object.isFrozen(schema))cache.set(schema,validate);}
 if(!validate(value))throw issue('MEMORY_MODEL_FORMAT','runtime.contract','schema mismatch: '+path+(validate.errors?.[0]?.instancePath??''));
}
