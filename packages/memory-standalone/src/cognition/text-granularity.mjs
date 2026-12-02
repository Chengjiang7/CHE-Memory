import {analyzeQuery,termFrequencies} from '../../../memory-filestore/src/index/tokenizer.mjs';
// [V6 ARCH-NOTE] Non-authoritative, overlapping index/excerpt windows. Coordinates
// are half-open UTF-16 offsets into the input string, never a new source identity.
// Each window is bounded, all code points are covered, and no surrogate is split.
export function textWindows(text,{limit=1800,overlap=128,unit='utf16'}={}){
 if(typeof text!=='string'||!Number.isSafeInteger(limit)||limit<4||!Number.isSafeInteger(overlap)||overlap<0||overlap>=limit||!['utf16','bytes'].includes(unit))throw Error('invalid text window contract');
 if(!text.length)return [];
 const result=[];let start=0;
 while(start<text.length){let end=start,size=0;while(end<text.length){const ch=String.fromCodePoint(text.codePointAt(end)),n=unit==='bytes'?Buffer.byteLength(ch):ch.length;if(size+n>limit)break;end+=ch.length;size+=n;}
  result.push({text:text.slice(start,end),span:[start,end]});if(end===text.length)break;
  let next=end,back=0;while(next>start){let p=next-1;const c=text.charCodeAt(p);if(c>=0xdc00&&c<=0xdfff&&p>start){const prev=text.charCodeAt(p-1);if(prev>=0xd800&&prev<=0xdbff)p--;}
   const n=unit==='bytes'?Buffer.byteLength(text.slice(p,next)):next-p;if(back+n>overlap||p===start)break;next=p;back+=n;}
  start=next;
 }
 return result;
}
export function clippedText(text,limit=400,suffix='…（原文截取）'){
 if(text.length<=limit)return text;const cap=Math.max(0,limit-suffix.length);let end=0;for(const ch of text){if(end+ch.length>cap)break;end+=ch.length;}return text.slice(0,end)+suffix;
}

// Rank complete bounded windows by query term coverage, then frequency and source order.
// Coordinates always refer to the original text; no normalization of the returned bytes.
export function relevantWindow(text,question,limit){
 if(typeof text!=='string'||!text.length||limit<4)return null;
 const windows=textWindows(text,{unit:'bytes',limit,overlap:Math.min(128,Math.floor(limit/4))});
 const q=analyzeQuery(String(question??'')),terms=q.strong.size?[...q.strong]:q.terms;
 let best=null,score=-1,freq=-1;
 for(const w of windows){const tf=termFrequencies(w.text).tf,n=terms.reduce((a,t)=>a+Number(tf.has(t)),0),f=terms.reduce((a,t)=>a+Math.min(3,tf.get(t)??0),0);if(n>score||n===score&&f>freq){best=w;score=n;freq=f;}}
 return best;
}
