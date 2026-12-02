import { createHash } from 'node:crypto';

/** Private R3.1 domain operations. Public che.memory/2.5.2 shapes remain frozen. */
export const stableJSON = value => JSON.stringify(value, (key, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v);
const hash = value => createHash('sha256').update(stableJSON(value)).digest('hex');
export const definitionHash = spec => {
  const {contentHash, ...body} = spec;
  return hash(body);
};
/** Single private registration boundary: reject definitions whose fields cannot drive the role engine. */
export function validDefinitionShape(s) {
  if(!s || typeof s.id!=='string' || !s.id || typeof s.version!=='string' || !s.version ||
     typeof s.description!=='string' || !Array.isArray(s.requires))return false;
  switch(s.specKind) {
    case 'predicate':
      return ['identity','provenance','process','epistemic','association','procedural'].includes(s.family) &&
        Array.isArray(s.roles) && s.roles.every(r=>r && typeof r.name==='string' && r.name &&
          ['one','one-or-more','zero-or-one','zero-or-more'].includes(r.cardinality) &&
          ['record-ref','id','either'].includes(r.endpoint) &&
          (!r.allowedKinds || Array.isArray(r.allowedKinds))) &&
        new Set(s.roles.map(r=>r.name)).size===s.roles.length &&
        ['event','interval','timeless'].includes(s.temporalSemantics) &&
        ['required','optional','derived'].includes(s.evidenceSemantics) &&
        ['directed','symmetric'].includes(s.symmetry) && Array.isArray(s.structuralConstraints);
    case 'category': return Array.isArray(s.baseKinds) && s.fields && typeof s.fields==='object' &&
      Array.isArray(s.broaderCategories) && Array.isArray(s.defaultViewRefs) && Array.isArray(s.policyRefs);
    case 'processor': return Array.isArray(s.accepts) && typeof s.bindingAlias==='string' &&
      typeof s.inputSchemaRef==='string' && typeof s.outputSchemaRef==='string' &&
      ['version-and-membership','version-only'].includes(s.dependencyRule) &&
      s.budgetDefaults && typeof s.budgetDefaults==='object';
    case 'view': return s.selector && typeof s.selector==='object' &&
      ['table','detail','timeline','graph'].includes(s.layout) && Array.isArray(s.fields) &&
      s.editMap && typeof s.editMap==='object' &&
      ['none','authorized-context','authorized-full'].includes(s.aiExposure);
    default: return false;
  }
}
export const draftHash = draft => hash(draft);
export const specKey = ref => JSON.stringify([ref.id,ref.version]);
export const activationKey = (subjectId,scopeId,specId) => JSON.stringify([subjectId,scopeId,specId]);

/** Port of original r3_1/src/role-validation.ts, with exact VersionRef validation. */
export function validateRelationRoles(relation, definition, knownRef) {
  if (!definition) return [{relationId:relation.ref.id,predicate:relation.predicate,role:'*',
    error:'PREDICATE_UNREGISTERED',explanation:'predicate definition must be activated'}];
  const failures=[];
  const signature=new Map(definition.roles.map(role=>[role.name,role]));
  for(const role of definition.roles) {
    const candidate=relation.roles[role.name];
    if(candidate === undefined) {
      if(role.cardinality==='one' || role.cardinality==='one-or-more')
        failures.push({relationId:relation.ref.id,predicate:relation.predicate,role:role.name,
          error:'ROLE_MISSING',explanation:'required predicate role is absent'});
      continue;
    }
    const values=Array.isArray(candidate)?candidate:[candidate];
    if((role.cardinality==='one'&&values.length!==1) ||
       (role.cardinality==='zero-or-one'&&values.length>1) ||
       (role.cardinality==='one-or-more'&&values.length===0)) {
      failures.push({relationId:relation.ref.id,predicate:relation.predicate,role:role.name,
        error:'ROLE_CARDINALITY',explanation:'role count violates PredicateSpec'});
      continue;
    }
    for(const value of values) {
      const ref=value && typeof value==='object' && !Array.isArray(value) &&
        typeof value.id==='string' && Number.isInteger(value.version) ? value : undefined;
      if((role.endpoint==='record-ref'&&!ref) || (role.endpoint==='id'&&ref)) {
        failures.push({relationId:relation.ref.id,predicate:relation.predicate,role:role.name,
          error:'ROLE_SIGNATURE',explanation:'record reference and literal Id differ'});
        continue;
      }
      if(ref) {
        const item=knownRef(ref);
        if(!item) failures.push({relationId:relation.ref.id,predicate:relation.predicate,role:role.name,
          error:'ROLE_DANGLING',explanation:`${ref.id}@${ref.version} absent from ledger and draft`});
        else if(role.allowedKinds && !role.allowedKinds.includes(item.kind))
          failures.push({relationId:relation.ref.id,predicate:relation.predicate,role:role.name,
            error:'ROLE_KIND_MISMATCH',explanation:`got ${item.kind}`});
      }
    }
  }
  for(const name of Object.keys(relation.roles))if(!signature.has(name))
    failures.push({relationId:relation.ref.id,predicate:relation.predicate,role:name,
      error:'ROLE_SIGNATURE',explanation:'undeclared role'});
  return failures;
}
export function validAt(record, instant) {
  if(!instant)return true;
  const at=Date.parse(instant), {start,end}=record.valid??{};
  return (!start||Date.parse(start)<=at) && (!end||at<Date.parse(end));
}
