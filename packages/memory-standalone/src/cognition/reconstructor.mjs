// [V6 ARCH-NOTE] 记忆材料的预算化还原与呈现。区分原文和模型生成摘要，不应悄悄改变来源或推断性质；与 Champion product 的最终组装存在接口关系。
import {relevantWindow} from './text-granularity.mjs';
import { fitText, textCost } from '../../../memory-filestore/src/recall/budget.mjs';

export const KIND_LABELS = {
  impression: '主体印象',
  mental_model: '专题认知',
  dreaming: '历史整理',
  record: '结构化记忆',
  synthesis: '本题记忆线索',
  raw: '历史原话',
};

const LEVEL_LIMITS = {
  L0: 120,
  L1: 420,
  L2: 4000,
};

function formatProvenance(sources = []) {
  return sources
    .map(source => {
      const turnPart = Number.isInteger(source.turn) ? `第${source.turn}轮` : (source.sourceId ? source.sourceId.slice(0, 24) : '来源');
      const timePart = source.time ? ` ${source.time}` : '';
      const rolePart = source.role ? ` ${source.role === 'user' ? '用户' : source.role === 'assistant' ? '助手' : source.role}` : '';
      return `${turnPart}${timePart}${rolePart}${source.sourceAvailability==='original_history_cleaned'?'（原始历史已清理）':''}`.trim();
    })
    .filter(Boolean)
    .join('；');
}

function formatConditions(entry) {
  return [
    entry.observer && entry.observed ? `视角=${entry.observer}->${entry.observed}` : '',
    entry.world && entry.world !== 'reported' ? '性质=' + entry.world : '',
    entry.valid?.start || entry.valid?.end ? '有效期=' + JSON.stringify(entry.valid) : '',
    entry.usage ? '记忆用途='+entry.usage : '',
    entry.status?.length ? '状态=' + entry.status.join(',') : '',
    entry.dates?.length ? '关联日期=' + entry.dates.join(',') : '',
    entry.signals?.length ? '规则候选（非权威）=' + entry.signals.map(x=>x.slot?`${x.slot.subject}/${x.slot.attribute??'待归一'}=${x.slot.value}(${x.slot.chainRole??x.slot.status})`:`${x.event?.day??x.event?.expression??''}(${x.event?.role??''})`).join('；').slice(0,300) : '',
    entry.reasoning?.kind&&entry.reasoning.kind!=='direct' ? '推理性质='+(entry.reasoning.kind==='deduction'?'演绎推断':'归纳推断')+'；历史依据='+String(entry.reasoning.priorRefs?.length??0) : '',
  ].filter(Boolean).join('；');
}

/**
 * M06 Memory Reconstruction (OpenViking L0/L1/L2 + Honcho provenance chain).
 * Purely deterministic on the fast path (0 LLM calls).
 *
 * Levels:
 * - L0: Ultra-compact one-line cognitive index (prefers impressions/mental models/summaries)
 * - L1: Balanced structured memory cards with provenance & conditions (default)
 * - L2: Full verbatim historical passages & reasoning evidence
 */
export function reconstructMemory(entries, { level = 'L1', maxBytes = 24000, skipDelivery, question } = {}) {
  const normalizedLevel = LEVEL_LIMITS[level] ? level : 'L1';
  const perEntryCap = LEVEL_LIMITS[normalizedLevel];
  const snippets = [];
  const usedEntries = [];
  let usedBytes = 0;

  // For L0, prioritize high-level synthesized views first; for L2, preserve verbatim order
  const ordered = normalizedLevel === 'L0'
    ? [...entries].sort((a, b) => {
        const rank = k => ({ impression: 0, mental_model: 1, synthesis: 2, dreaming: 3, record: 4, raw: 5 }[k] ?? 6);
        return rank(a.kind) - rank(b.kind);
      })
    : entries;

  for (const entry of ordered) {
    const label = entry.tiered ? 'AI 派生记忆（非原话；完整历史可补查）' : entry.semantic ? 'AI 语义摘要（非原话）' : (entry.precomputed||entry.focused)?'摘录（非完整原话）': (KIND_LABELS[entry.kind] ?? entry.kind);
    const provenance = formatProvenance(entry.sources);
    const conditions = normalizedLevel === 'L0' ? '' : formatConditions(entry);
    const header = `[${label}${provenance ? ' | ' + provenance : ''}${conditions ? '；' + conditions : ''}] `;
    const headerCost = textCost(header);
    const remaining = maxBytes - usedBytes;
    if (remaining <= headerCost + 19) continue;

    const bodyBudget = Math.min(perEntryCap, remaining - headerCost - 5);
    const bodyText = normalizedLevel === 'L0'
      ? String(entry.text ?? '').replace(/\s+/g, ' ').trim()
      : String(entry.text ?? '').trim();
    // A derived claim must not be clipped mid-assertion. Retain complete
    // summary/evolution lines; any omitted chronology is explicitly marked.
    let fitted, sourceSpan;
    const exactRaw=entry.kind==='raw'&&entry.sources?.length===1&&Array.isArray(entry.sourceSpan);
    if(exactRaw){const w=relevantWindow(String(entry.text??''),question,bodyBudget);if(!w)continue;fitted={text:w.text,cost:textCost(w.text)};sourceSpan=w.span.map(n=>n+entry.sourceSpan[0]);}
    else
    if(entry.tiered){const lines=String(entry.text??'').trim().split('\n'),kept=[];for(const part of lines){if(textCost([...kept,part].join('\n'))>bodyBudget)break;kept.push(part);}const text=kept.join('\n');fitted={text,cost:textCost(text)};}
    else fitted=fitText(bodyText,bodyBudget);
    if (!fitted.text) continue;

    const incomplete=exactRaw?(entry.incomplete===true||fitted.text.length!==entry.text.length):fitted.text.length < (entry.tiered?String(entry.text??'').trim().length:bodyText.length);
    const line = header + fitted.text + (incomplete ? '…' : '');
    if (skipDelivery?.(entry,line)) continue;
    snippets.push(line);
    usedEntries.push({ ...entry, ...(exactRaw?{text:fitted.text,sourceSpan,spanUnit:'utf16',incomplete}:{}), renderedLevel: normalizedLevel, renderedText: fitted.text });
    usedBytes += textCost(line) + 2;
  }

  return {
    level: normalizedLevel,
    snippets,
    entries: usedEntries,
    bytes: usedBytes,
    truncated: usedEntries.length < ordered.length || usedEntries.some(e=>e.incomplete||e.renderedText!==String(e.text??'').trim()),
  };
}

// L2 opens original evidence through the authorized MemoryPort, rather than extending an excerpt.
export async function expandMemorySources(entries,{openSource,adjacentSources,maxBytes=24000}={}) {
  if(typeof openSource!=='function')return entries;
  const out=[], seen=new Set(); let remaining=maxBytes;
  for(const entry of entries) {
    out.push(entry);
    for(const source of entry.sources??[]) {
      const key=JSON.stringify([source.scopeId,source.sourceId,source.sourceVersion]);
      if(seen.has(key)||remaining<64||!source.sourceId||!source.sourceVersion)continue;
      seen.add(key);
      const opened=await openSource(source);
      if(!opened?.text)continue;
      const fitted=fitText(opened.text,Math.min(remaining,4000));
      remaining-=fitted.cost;
      if(entry.kind==='raw' && entry.role!=='long_text_chunk' && entry.sources.length===1 && out.at(-1)===entry)out[out.length-1]={...entry,text:fitted.text,opened:true,incomplete:opened.incomplete||fitted.text!==opened.text};
      else out.push({kind:'raw',text:fitted.text,sources:[source],opened:true,incomplete:opened.incomplete||fitted.text!==opened.text});
    }
  }
  // Direct evidence first; add bounded neighboring turns only after the cited evidence.
  if (adjacentSources) for(const entry of entries) for(const source of entry.sources??[]) {
    for(const neighbor of adjacentSources(source)) {
      const key=JSON.stringify([neighbor.scopeId,neighbor.sourceId,neighbor.sourceVersion]);
      if(seen.has(key)||remaining<64)continue;seen.add(key);
      const opened=await openSource(neighbor);
      if(!opened?.text)continue;
      const fitted=fitText(opened.text,Math.min(remaining,4000));remaining-=fitted.cost;
      out.push({kind:'raw',role:'adjacent_context',text:fitted.text,sources:[neighbor],opened:true,incomplete:opened.incomplete||fitted.text!==opened.text});
    }
  }
  return out;
}
