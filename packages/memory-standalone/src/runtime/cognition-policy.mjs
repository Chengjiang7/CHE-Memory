import {readFileSync} from 'node:fs';
const deepFreeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){for(const v of Object.values(x))deepFreeze(v);Object.freeze(x);}return x;};
export const policyBytes=readFileSync(new URL('./cognition-policy.json',import.meta.url));
export const cognitionPolicy=deepFreeze(JSON.parse(policyBytes));
export const selectorInstructions=Object.values(cognitionPolicy.promptSections.selector).join('\n');
export const answerInstructions=Object.values(cognitionPolicy.promptSections.answer).join('\n');
export function roleInstructions(keys){return keys.map(k=>{if(!Object.hasOwn(cognitionPolicy.promptSections.selector,k))throw Error('unknown cognition role');return cognitionPolicy.promptSections.selector[k];}).join('\n');}

export function sharedRole(...keys){return [cognitionPolicy.rolePolicy.common,...keys.map(k=>{if(!Object.hasOwn(cognitionPolicy.rolePolicy,k))throw Error("unknown shared cognition role");return cognitionPolicy.rolePolicy[k];})].join("\n");}

// One answer compiler for current native and Unified adapters. Historical v2 is frozen.
export function compileAnswerPolicy({dateproof=false,arithmetic=false,xactivation=true}={}){
 let rules=cognitionPolicy[xactivation?(dateproof?'hardRulesDateproof':'hardRules'):(dateproof?'legacyHardRulesDateproof':'legacyHardRules')];
 return answerInstructions+'\n\n【硬性约束 · 反脑补】'+rules+(arithmetic?'\n'+cognitionPolicy.arithmeticRule:'');
}
