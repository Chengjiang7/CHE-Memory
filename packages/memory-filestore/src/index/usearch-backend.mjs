// Lite compatibility seam: exact native search only. Pro supplies ANN acceleration.
const requested=process.env.CHE_MEMORY_VECTOR_BACKEND??'native';
if(requested!=='native')throw new Error('CHE-Memory Lite supports only exact native vectors; use Pro for USearch');
export const vectorBackend='native';
export function invalidateANN(_partition){}
export function annCandidates(_partition,_vector,_deadline,_options){return null;}
