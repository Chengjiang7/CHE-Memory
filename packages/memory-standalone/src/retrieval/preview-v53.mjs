import {analyzeQuery} from '../../../memory-filestore/src/index/tokenizer.mjs';
import {utf8Prefix,sharedStrong} from './query-context.mjs';
const mark='\n[…原文省略…]\n';
const bytes=s=>Buffer.byteLength(s);
const roomForFocus=n=>Math.max(0,n-2*bytes(mark));
const suffix=(s,n)=>Array.from(utf8Prefix(Array.from(s).reverse().join(''),n)).reverse().join('');
import {scanTemporalExpressions} from '../cognition/temporal-parser.mjs';
// Legacy callable kept for callers outside the unified pipeline. V5.4 consumes the actual parsed span.
export function findDueFocus(text,matches){
 const clauses=String(text??'').split(/[。！？!?；;\n]+/u).filter(matches).sort((a,b)=>a.length-b.length);
 for(const clause of clauses){const matched=scanTemporalExpressions(clause).find(t=>matches(t.rawText+' 约定'));if(matched)return matched.rawText;}
 return clauses[0]??'';
}
function clip(s,q,n,focus='',span=null){
 if(span&&s.slice(...span)===focus&&bytes(s)>n&&n>2*bytes(mark)+bytes(focus)){
   const [start,end]=span;const before=s.slice(0,start),after=s.slice(end);const room=n-2*bytes(mark)-bytes(focus);
   let left=suffix(before,Math.floor(room*.4)),right=utf8Prefix(after,room-bytes(left));left=suffix(before,room-bytes(right));
   return (left.length<before.length?mark:'')+left+focus+right+(right.length<after.length?mark:'');
 }
 if(bytes(s)<=n)return s;if(n<=bytes(mark))return utf8Prefix(s,n);
 if(n<=2*bytes(mark)+6)return utf8Prefix(s,n-bytes(mark))+mark;
 const pieces=s.match(/[^。！？!?；;\n]+[。！？!?；;]*|[。！？!?；;]+|\n/gu)??[s];
 const scores=pieces.map(p=>sharedStrong(q,p)+(focus&&p.trim()&&(p.includes(focus)||focus.includes(p.trim()))?10000:0));const best=scores.reduce((m,v)=>Math.max(m,v),0);
 if(!best){const room=n-bytes(mark);return utf8Prefix(s,Math.floor(room*.55))+mark+suffix(s,Math.ceil(room*.45));}
 const i=scores.indexOf(best);let center=pieces[i],lo=i,hi=i;
 if(bytes(center)+bytes(mark)*(Number(lo>0)+Number(hi+1<pieces.length))>n){ // focal sentence plus omission markers may exceed budget
   const terms=[...analyzeQuery(q).strong].filter(t=>center.includes(t)).sort((a,b)=>b.length-a.length);
   const dateToken=scanTemporalExpressions(focus).map(m=>m.rawText).find(t=>center.includes(t));
   const exact=focus&&bytes(focus)<=roomForFocus(n)&&center.includes(focus)?focus:dateToken||'';
   const term=exact||terms[0]||'';
   const hit=Math.max(0,center.indexOf(term));const before=center.slice(0,hit);const after=center.slice(hit);const room=n-bytes(mark)*2;
   const afterBudget=Math.min(room,Math.max(Math.ceil(room*.67),bytes(term)));
   const right=utf8Prefix(after,afterBudget);
   return mark+suffix(before,room-bytes(right))+right+mark;
 }
 // Keep adjacent context, including conditions, when it fits.
 while(lo>0||hi+1<pieces.length){const a=lo>0?pieces[lo-1]+center:null,b=hi+1<pieces.length?center+pieces[hi+1]:null;
   const limit=n-bytes(mark)*2;if(a&&bytes(a)<=limit){center=a;lo--;continue;}if(b&&bytes(b)<=limit){center=b;hi++;continue;}break;}
 if(bytes(center)+bytes(mark)*(Number(lo>0)+Number(hi+1<pieces.length))>n){const room=n-bytes(mark);return utf8Prefix(s,Math.floor(room*.55))+mark+suffix(s,Math.ceil(room*.45));}
 return (lo>0?mark:'')+center+(hi+1<pieces.length?mark:'');
}
function buildPreviewTurn(turn,query,maxBytes,{badge='',anchor='',state=false,due=false,dateFocus='',dateSpan=null}={}){
 const head=`${badge}[第${turn.turn}轮 ${turn.time??''}]\n`;
 const u=String(turn.user??''),a=String(turn.assistant??'');const full=head+'用户：'+u+'\n助手：'+a;
 if(bytes(full)<=maxBytes)return {text:full,userComplete:true,dateMarkers:[],dates:[]};
 const fixed=head+'用户：\n助手：';const available=maxBytes-bytes(fixed);if(available<=0)return {text:utf8Prefix(full,maxBytes),userComplete:false,dateMarkers:[],dates:[]};
 const q=[query,anchor,dateFocus,state?'取消 完成 改期 更正 如果 条件 限制 还清': '',due?'今天 明天 周 月 日 号 生日 截止 约定 记得': ''].join(' ');
 // Allocate most space to user evidence, transfer unused room to the other speaker.
 const userShare=!due&&!state&&!anchor&&!dateFocus&&sharedStrong(query,u)===0&&sharedStrong(query,a)>=2?.35:.70;
 let ub=Math.min(bytes(u),Math.floor(available*userShare));let ab=Math.min(bytes(a),available-ub);ub=Math.min(bytes(u),available-ab);
 const user=clip(u,q,ub,dateFocus,dateSpan);const out=head+'用户：'+user+'\n助手：'+clip(a,q,ab);
 return {text:out,userComplete:user===u,dateMarkers:[],dates:[]};
}

export function previewTurn(...args){return buildPreviewTurn(...args).text;}

// V5.4 production preview consumes the actual parser records, never reinterprets dates.
// When a long turn has multiple date expressions, each exposed date is accompanied
// by its own source window. If a window cannot fit, its date is not activatable.
export function previewTemporalTurn(turn,query,maxBytes,opts={},records=[]){
 const source=String(turn.user??''),assistant=String(turn.assistant??'');
 const valid=records.filter(r=>r.spanUnit==='utf16'&&Array.isArray(r.span)&&source.slice(...r.span)===r.rawText);
 if(!valid.length)return buildPreviewTurn(turn,query,maxBytes,{...opts,dateFocus:'',dateSpan:null});
 const head=`${opts.badge??''}[第${turn.turn}轮 ${turn.time??''}]\n用户：`;
 // Mark dates by their precise source positions, including repeated identical literals.
 const marked=valid.slice().sort((a,b)=>b.span[0]-a.span[0]).reduce((text,r)=>text.slice(0,r.span[0])+`[日期位置 ${r.span[0]}]`+text.slice(r.span[0]),source);
 let shift=0;const dateMarkers=valid.slice().sort((a,b)=>a.span[0]-b.span[0]).map(d=>{const start=head.length+d.span[0]+shift;shift+=`[日期位置 ${d.span[0]}]`.length;return {start,spanStart:d.span[0]};});
 const full=head+marked+'\n助手：'+assistant;
 if(bytes(full)<=maxBytes)return {text:full,dates:valid,userComplete:true,dateMarkers};
 const assistantLabel='\n助手：';const room=maxBytes-bytes(head)-bytes(assistantLabel);
 if(room<=0)return {text:utf8Prefix(head,maxBytes),dates:[],userComplete:false,dateMarkers:[]};
 const userRoom=Math.max(0,room-Math.min(bytes(assistant),Math.floor(room*.20)));
 if(bytes(marked)<=userRoom){return {text:head+marked+assistantLabel+clip(assistant,query,room-bytes(marked)),dates:valid,userComplete:true,dateMarkers};}
 let chosen=[];
 for(const r of valid){const label=`\n[日期位置 ${r.span[0]}]\n`;const minimum=bytes(label)+bytes(r.rawText)+2*bytes(mark)+18;if(chosen.reduce((n,x)=>n+x.minimum,0)+minimum<=userRoom)chosen.push({r,label,minimum});}
 if(!chosen.length)return buildPreviewTurn(turn,query,maxBytes,{...opts,dateFocus:'',dateSpan:null});
 const complete=[],shownMarkers=[];let fragmentOffset=head.length;
 const extra=userRoom-chosen.reduce((n,x)=>n+x.minimum,0);const fragments=chosen.map(({r,label,minimum},i)=>{
   const share=minimum+Math.floor(extra/chosen.length)+(i===0?extra%chosen.length:0);
   // Exact source substring and explicit omission marks; the label is metadata.
   const window=clip(source,query,share-bytes(label),r.rawText,r.span);
   // A visible date token alone does not expose the condition/action it belongs to.
   // Require the complete containing sentence before permitting a date identity.
   const left=source.slice(0,r.span[0]),right=source.slice(r.span[1]);
   const prefix=left.split(/[。！？!?；;\n]/u).at(-1),suffix=right.split(/[。！？!?；;\n]/u)[0];
   const clause=prefix+r.rawText+suffix;
   if(window.includes(clause)){complete.push(r);shownMarkers.push({start:fragmentOffset+1,spanStart:r.span[0]});}fragmentOffset+=label.length+window.length;
   return label+window;
 }).join('');
 const text=head+fragments+assistantLabel+clip(assistant,query,Math.max(0,room-bytes(fragments)));
 if(bytes(text)>maxBytes)throw Error('temporal preview byte invariant');
 return {text,dates:complete,userComplete:false,dateMarkers:shownMarkers};
}
