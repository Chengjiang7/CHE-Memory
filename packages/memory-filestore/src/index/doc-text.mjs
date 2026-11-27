import { expressionWords, renderExpression } from '../semantics/expression.mjs';

const flat = value => {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(flat).join(' ');
  if (typeof value === 'object') return Object.entries(value).map(([k, v]) => `${k} ${flat(v)}`).join(' ');
  return String(value);
};

/** Text used to index a record (A4). Authoritative content only; never a model summary. */
export function documentText(record, body) {
  const p = record.payload ?? {};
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
export function displayText(record, body) {
  const p = record.payload ?? {};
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
