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
      return `${turnPart}${timePart}${rolePart}`.trim();
    })
    .filter(Boolean)
    .join('；');
}

function formatConditions(entry) {
  return [
    entry.observer && entry.observed ? `视角=${entry.observer}->${entry.observed}` : '',
    entry.world && entry.world !== 'reported' ? '性质=' + entry.world : '',
    entry.valid?.start || entry.valid?.end ? '有效期=' + JSON.stringify(entry.valid) : '',
    entry.status?.length ? '状态=' + entry.status.join(',') : '',
    entry.dates?.length ? '关联日期=' + entry.dates.join(',') : '',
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
export function reconstructMemory(entries, { level = 'L1', maxBytes = 24000 } = {}) {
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
    const label = KIND_LABELS[entry.kind] ?? entry.kind;
    const provenance = formatProvenance(entry.sources);
    const conditions = normalizedLevel === 'L0' ? '' : formatConditions(entry);
    const header = `[${label}${provenance ? ' | ' + provenance : ''}${conditions ? '；' + conditions : ''}] `;
    const headerCost = textCost(header);
    const remaining = maxBytes - usedBytes;
    if (remaining <= headerCost + 16) break;

    const bodyBudget = Math.min(perEntryCap, remaining - headerCost);
    const bodyText = normalizedLevel === 'L0'
      ? String(entry.text ?? '').replace(/\s+/g, ' ').trim()
      : String(entry.text ?? '').trim();
    const fitted = fitText(bodyText, bodyBudget);
    if (!fitted.text) continue;

    const line = header + fitted.text + (fitted.text.length < bodyText.length ? '…' : '');
    snippets.push(line);
    usedEntries.push({ ...entry, renderedLevel: normalizedLevel, renderedText: fitted.text });
    usedBytes += textCost(line) + 2;
  }

  return {
    level: normalizedLevel,
    snippets,
    entries: usedEntries,
    bytes: usedBytes,
    truncated: usedEntries.length < ordered.length,
  };
}
