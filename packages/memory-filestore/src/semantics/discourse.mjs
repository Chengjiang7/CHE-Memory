import { findRelativeDay, resolveRelative } from '../domain/temporal.mjs';

/**
 * Deterministic discourse segmentation (A3 / T05). Output is an Analysis projection (DiscourseUnit /
 * DiscourseLink of R2.5.2) — never a second fact store. Every unit points back to the exact original
 * characters with a `text.codepoint` selector, so `open` can return the verbatim sentence.
 * Speaker comes from a "名字：" / "Name:" line prefix, else from the trusted source speakerId.
 * Quoted speech becomes its own unit held by the quoted person and linked with `quotes`/`reports`,
 * so an article/friend's statement is never re-attributed to the subject.
 */
export const SELECTOR_SCHEMA = 'che.selector.text-codepoint/v1';
export const codepointSelector = (start, end) => ({ selectorType: 'text.codepoint', selectorSchema: SELECTOR_SCHEMA, selectorVersion: '1', coordinates: { start, end } });

const SPEAKER = /^\s*([^\s:：「」“”"]{1,24})\s*[:：]\s*/u;
const SENTENCE = /[^。！？!?；;\n]+[。！？!?；;]?/gu;
const QUOTE = /(?:([^\s，,。:：「“"]{1,24}?)(?:说|写道|称|表示|\s+said|\s+says))?\s*[：:]?\s*[「“"]([^」”"]+)[」”"]/u;

function actOf(text) {
  if (/^(不对|更正|纠正|我记错|你记错|记错了|correction)/iu.test(text.trim())) return 'correct';
  if (/[?？]\s*$/.test(text)) return 'ask';
  if (/[「“"].+[」”"]/u.test(text)) return 'report';
  if (/(如果|假如|要是|\bif\b)/iu.test(text)) return 'hypothesize';
  if (/(请|帮我|麻烦|please)/iu.test(text)) return 'request';
  if (/(我会|保证|承诺|一定会|\bwill\b|\bpromise\b)/iu.test(text)) return 'promise';
  return 'assert';
}

/** → {units: DiscourseUnit[], links: DiscourseLink[], temporalMentions: []} */
export function segmentDiscourse(record, text, binding = {}) {
  const source = record.payload?.sourceRef ?? record.sourceRefs?.[0];
  const chars = Array.from(text);
  const units = []; const links = []; const temporalMentions = [];
  const unitRef = i => `du:${source.sourceId}@${source.sourceVersion}#${i}`;
  let offset = 0;
  for (const line of text.split('\n')) {
    const lineChars = Array.from(line);
    let speakerId = record.payload?.speakerId ?? 'unknown';
    let bodyStart = 0;
    const sm = line.match(SPEAKER);
    if (sm && !/^https?$/i.test(sm[1])) { speakerId = sm[1]; bodyStart = Array.from(sm[0]).length; }
    const body = lineChars.slice(bodyStart).join('');
    for (const m of body.matchAll(SENTENCE)) {
      const sentence = m[0];
      if (!sentence.trim()) continue;
      const startCp = offset + bodyStart + Array.from(body.slice(0, m.index)).length;
      const endCp = startCp + Array.from(sentence).length;
      const utteranceAct = actOf(sentence);
      const index = units.length;
      const unit = { unitRef: unitRef(index), sourceRef: { ...source, selector: codepointSelector(startCp, endCp) },
        speakerId, addresseeIds: record.payload?.addresseeIds ?? [], utteranceAct, candidateBindings: [] };
      const rel = findRelativeDay(sentence);
      if (rel) {
        const resolved = resolveRelative(rel, { occurredAt: binding.occurredAt, timeZone: binding.sourceTimeZone });
        if (resolved.precision === 'day') unit.temporalScope = { start: resolved.start, end: resolved.end };
        temporalMentions.push({ unitRef: unit.unitRef, expression: rel.expression, ...resolved });
      }
      units.push(unit);
      const prev = units[index - 1];
      if (prev) {
        if (utteranceAct === 'correct') links.push({ predicate: 'corrects', fromUnit: unit.unitRef, toUnit: prev.unitRef, evidenceRefs: [source] });
        else if (prev.utteranceAct === 'ask' && prev.speakerId !== speakerId) links.push({ predicate: 'answers', fromUnit: unit.unitRef, toUnit: prev.unitRef, evidenceRefs: [source] });
        else if (prev.speakerId === speakerId) links.push({ predicate: 'continues_thread', fromUnit: unit.unitRef, toUnit: prev.unitRef, evidenceRefs: [source] });
      }
      const q = sentence.match(QUOTE);
      if (q) {
        const quoted = q[2];
        const qStartInSentence = Array.from(sentence.slice(0, sentence.indexOf(quoted))).length;
        const qs = startCp + qStartInSentence, qe = qs + Array.from(quoted).length;
        const holder = q[1] && q[1] !== speakerId ? q[1] : undefined;
        unit.reportedHolderId = holder;
        const qUnit = { unitRef: unitRef(units.length), sourceRef: { ...source, selector: codepointSelector(qs, qe) },
          speakerId: holder ?? 'quoted', addresseeIds: [], reportedHolderId: holder, utteranceAct: 'assert', candidateBindings: [] };
        units.push(qUnit);
        links.push({ predicate: 'quotes', fromUnit: unit.unitRef, toUnit: qUnit.unitRef, evidenceRefs: [source] });
        if (holder) links.push({ predicate: 'reports', fromUnit: unit.unitRef, toUnit: qUnit.unitRef, evidenceRefs: [source] });
      }
    }
    offset += lineChars.length + 1;
  }
  // Integrity: every selector slices back to text that exists in the original.
  for (const u of units) {
    const { start, end } = u.sourceRef.selector.coordinates;
    if (start < 0 || end > chars.length || start >= end) throw new Error(`DISCOURSE_SELECTOR_OUT_OF_RANGE ${u.unitRef}`);
  }
  return { units, links, temporalMentions };
}

/** Slice original text by a text.codepoint or text.line selector; undefined when not applicable. */
export function sliceBySelector(text, selector) {
  if (!selector) return text;
  const c = selector.coordinates ?? {};
  if (selector.selectorType === 'text.codepoint' && Number.isInteger(c.start) && Number.isInteger(c.end)) {
    const chars = Array.from(text);
    if (c.start < 0 || c.end > chars.length || c.start > c.end) return undefined;
    return chars.slice(c.start, c.end).join('');
  }
  if (selector.selectorType === 'text.line' && Number.isInteger(c.start)) {
    const lines = text.split('\n');
    const end = Number.isInteger(c.end) ? c.end : c.start;
    if (c.start < 1 || end > lines.length || c.start > end) return undefined;
    return lines.slice(c.start - 1, end).join('\n');
  }
  return undefined;
}
