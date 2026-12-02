import {createHash} from 'node:crypto';
// General, source-grounded demand hints. Never read evaluation labels or assert facts.
// These flags route bounded search; they are nonexclusive and do not classify the user.
const patterns={collection:/一共|总共|总计|合计|多少次|几次|几笔|多少笔|几件|几回|最早|最近一次|上一次|最后一次|最后一笔|第[一二三四五六七八九十\d]+(?:次|笔|回|件)|最少|最多|最小|最大|按时间|逐个|哪些|列出|盘点/u,state:/现在|目前|最新|后来|还剩|剩余|有没有|是否|变化|更正|改了|取消|完成|归还|还了|进展|状态/u,condition:/如果|条件|能不能|可以吗|限制|注意|忌口|告诉|透露|适合|该不该/u,action:/准备|打算|计划|出门|出发|收拾|安排|要去|要做|怎么办|如何|建议/u,followup:/最近|后来|怎么样|进展|结果|还没|等|联系|好久|几天|回来了|早安|早上好|晚上好|忙完|下班|到家/u};
export function memoryDemand(question,context=''){
 const raw=String(question??''),text=raw+'\n'+String(context??'');const kinds=Object.keys(patterns).filter(k=>patterns[k].test(text));
 const direct=/记得|记不记得|以前|之前|说过|叫什么|哪天|几号|多少|是谁|是什么/u.test(raw);
 return Object.freeze({kinds:Object.freeze(kinds),direct,collection:kinds.includes('collection'),state:kinds.includes('state'),condition:kinds.includes('condition'),action:kinds.includes('action'),followup:kinds.includes('followup'),query:raw});
}
// Classify exact source clauses into *search hints*, not facts or canonical events.
// Index all source wording, preserving the distinction of a reported or uncertain claim.
const tags={commitment:/答应|承诺|约好|约定|记得|别忘|到期|截止|说好/u,pending:/等.{0,16}(?:结果|消息|回复|通知)|还没|尚未|待定|没公布|没出结果|没答复|欠着|欠你|下回|再联系|回头|之后.{0,8}(?:问|告诉|跟进)/u,boundary:/不许|不要提|不能提|除非|只有.{0,16}才|如果|不吃|忌口|不放|免麻|只喝|只吃|吃素|不能发|别发/u,revision:/改成|改为|改到|取消|完成|已经|还清|更正|不再|推迟|提前|原来|原先/u,preference:/喜欢|偏好|习惯|讨厌|不爱|不喜欢|爱吃/u};
export function sourceClaims(turn){
 const text=String(turn?.user??'');const rows=[];
 for(const match of text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]*/gu)){
  const value=match[0],types=Object.keys(tags).filter(k=>tags[k].test(value));if(!types.length)continue;
  const modality=/听说|据说|可能|也许|假设|如果|梦见|猜/u.test(value)?'uncertain':'reported';
  rows.push(Object.freeze({turn:turn.turn,span:Object.freeze([match.index,match.index+value.length]),text:value,types:Object.freeze(types),modality}));
 }return Object.freeze(rows);
}
export function allSourceClaims(turn){
 const result=[];for(const role of ['user','assistant']){const text=String(turn?.[role]??'');for(const match of text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]*/gu)){
  const quote=match[0];if(!quote.trim())continue;const types=Object.keys(tags).filter(k=>tags[k].test(quote));
  const span=[match.index,match.index+quote.length];const id=createHash('sha256').update(JSON.stringify([turn.turn,turn.time,role,span,quote])).digest('hex');
  result.push(Object.freeze({id,turn:turn.turn,recordedAt:turn.time,role,span:Object.freeze(span),spanUnit:'utf16',text:quote,types:Object.freeze(types),modality:/听说|据说|可能|也许|假设|如果|梦见|猜/u.test(quote)?'uncertain':'reported'}));
 }}return Object.freeze(result);
}
export function demandBudget(demand,{candidate=24,selected=8,due=4}={}){
 // This is a soft selection target, not an early truncation. Preserve the full
 // ceiling for complementary evidence and simultaneous explicit/implicit needs.
 const target=demand.collection||demand.state?selected:demand.condition||demand.action?Math.min(6,selected):Math.min(4,selected);
 return Object.freeze({candidate,selected,due,target,collectionReserve:demand.collection?8:4});
}

// Hard capacity is a safety ceiling, not a prediction of information sufficiency.
// A high lexical hit cannot exclude unseen updates/conditions or implicit needs.
export function allocateDemand(demand,base,{visible=0}={}){
 const plan=demandBudget(demand,base);
 const candidate=Math.min(visible,plan.candidate),selected=Math.min(candidate,plan.selected);
 return Object.freeze({...plan,candidate,selected,target:Math.min(selected,plan.target),mode:'full_evidence',reason:'retain complementary evidence; soft target follows demand'});
}
