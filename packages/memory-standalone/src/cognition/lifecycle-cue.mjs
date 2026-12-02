// Lexical hints only. A negated, hypothetical or quoted closure must not
// eliminate the source before a semantic selector sees it.
export function closureHint(text){
 const s=String(text??'');
 const terminal=/(?:取消|作废|不去了|不办了|不用提醒|已(?:经)?完成|已(?:经)?交清|完成了|办完了|交完了|缴完了|还清了|取完了)/gu;
 let ambiguous=false,closed=false;
 for(const m of s.matchAll(terminal)){
  const before=s.slice(Math.max(0,m.index-18),m.index),after=s.slice(m.index+m[0].length,m.index+m[0].length+12);
  if(/(?:没有|并未|尚未|还没|暂未|未曾|没|未|不曾|不必|不会|不要|不能|不打算|不想|不再|是否|要不要|能否|如果|假如|可能|也许|考虑|打算|等|直到|等到|之前|准备|想要|希望|避免|别|不)\s*(?:已经|早就|真的|实际|正式)?\s*$/u.test(before)||/^(?:了吗|吗|么|没有|没|之前|以后|的话|的时候|的可能|或)/u.test(after)){ambiguous=true;continue;}
  if(/(?:如果|假如|假设|要是|例如|比如|梦见|听说|据说|可能|也许|是否|不确定|[?？])/u.test(s)){ambiguous=true;continue;}
  closed=true;
 }
 return closed&&!ambiguous?'terminal':ambiguous?'uncertain':'none';
}
