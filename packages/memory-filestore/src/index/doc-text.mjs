import {TIERED_CLASS,tieredText} from '../domain/tiered-dream.mjs';
import {CONTROL_CLASS} from '../domain/cognition-control.mjs';
import {SEMANTIC_CLASS,semanticText} from '../domain/semantic-record.mjs';
// F1-A5: semantic-ledger records carry index/display text only when the host enables knowledge.indexRawRecords
import { expressionWords, renderExpression } from '../semantics/expression.mjs';

const flat = value => {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(flat).join(' ');
  if (typeof value === 'object') return Object.entries(value).map(([k, v]) => `${k} ${flat(v)}`).join(' ');
  return String(value);
};

/** Text used to index a record (A4). Authoritative content only; never a model summary. */
export function documentText(record, body, opts = {}) {
  const p = record.payload ?? {};
  if(p.class===CONTROL_CLASS)return '';
  if(p.class===TIERED_CLASS)return tieredText(record);
  if(p.class===SEMANTIC_CLASS)return opts.semanticRaw===true?semanticText(record):'';
  switch (p.kind) {
    case 'source': return body !== undefined ? body.toString('utf8') : `${p.sourceSystem ?? ''} ${p.sourceKey ?? ''}`;
    case 'referent': return [...(p.displayNames ?? []), p.class, p.stableEntityId, flat(p.attributes)].join(' ');
    case 'statement': return [expressionWords(p.expression), p.speakerId, p.reportedHolderId, p.modality].filter(Boolean).join(' ');
    case 'process': return [p.label, p.situation, p.adjustment, p.processClass, p.choice].filter(Boolean).join(' ');
    case 'method': return [p.label, ...(p.prerequisites ?? []), ...(p.steps ?? [])].join(' ');
    default: return '';
  }
}

/** Human-readable fragment text (what MemoryView delivers); keeps negation/quote scope visible. */
export function displayText(record, body, opts = {}) {
  const p = record.payload ?? {};
  if(p.class===TIERED_CLASS)return '[模型审核后的派生记忆，非原话] '+tieredText(record);
  if(p.class===SEMANTIC_CLASS)return opts.semanticRaw===true?'[语义账本派生知识，非原话；原话见来源] '+semanticText(record):'[语义账本派生知识]';
  switch (p.kind) {
    case 'source': return body !== undefined ? body.toString('utf8') : `${p.sourceSystem}:${p.sourceKey}`;
    case 'referent': return `${(p.displayNames ?? []).join(' / ') || p.stableEntityId} [${p.class}] ${Object.keys(p.attributes ?? {}).length ? JSON.stringify(p.attributes) : ''}`.trim();
    case 'statement': {
      const holder = p.reportedHolderId && p.reportedHolderId !== p.speakerId ? ` (holder: ${p.reportedHolderId})` : '';
      return `${p.speakerId}${holder} ${p.utteranceAct}${p.modality ? `/${p.modality}` : ''}: ${renderExpression(p.expression)} [${p.interpretationStatus}]`;
    }
    case 'process': return `${p.label}${p.processClass === 'method-use' ? ` (method-use: ${p.choice})` : ` [${p.processClass}]`}`;
    case 'method': return `${p.label}: ${(p.steps ?? []).join(' → ')}`;
    default: return record.ref.id;
  }
}
