/**
 * Scope-preserving reading of R2.5.2 SemanticExpression (A3 / T05).
 * Operators keep their scope: not(...) flips polarity of everything below it; quotes(...) marks
 * reported/quoted content (never the speaker's own assertion); possible/required/if mark
 * non-actual modality. Two statements whose TEXT is similar ("我没有批准A" / 引用"我批准A") are
 * therefore different propositions for evidence purposes.
 */
const literalText = v => (v && typeof v === 'object' ? (v.kind === 'literal' ? String(v.value) : v.kind === 'ref' ? `@${v.referent.id}` : renderExpression(v)) : String(v));

export function renderExpression(expr) {
  if (!expr || typeof expr !== 'object') return '';
  switch (expr.kind) {
    case 'literal': return String(expr.value);
    case 'ref': return `@${expr.referent.id}`;
    case 'proposition': {
      const args = Object.entries(expr.arguments ?? {}).map(([k, v]) => `${k}=${Array.isArray(v) ? v.map(literalText).join(',') : literalText(v)}`);
      return `${expr.predicate}(${args.join('; ')})`;
    }
    case 'operator': {
      const inner = (expr.children ?? []).map(renderExpression);
      if (expr.op === 'not') return `NOT[${inner.join(' ')}]`;
      if (expr.op === 'quotes') return `QUOTE「${inner.join(' ')}」`;
      if (expr.op === 'if') return `IF[${inner[0] ?? ''}] THEN[${inner.slice(1).join(' ')}]`;
      return `${expr.op.toUpperCase()}[${inner.join(expr.op === 'and' ? ' AND ' : expr.op === 'or' ? ' OR ' : ' ')}]`;
    }
    default: return '';
  }
}

/** Plain words of the expression for lexical indexing (operators rendered as words too). */
export function expressionWords(expr) {
  if (!expr || typeof expr !== 'object') return '';
  switch (expr.kind) {
    case 'literal': return String(expr.value);
    case 'ref': return '';
    case 'proposition': return [expr.predicate, ...Object.values(expr.arguments ?? {}).flatMap(v => Array.isArray(v) ? v : [v]).map(expressionWords)].join(' ');
    case 'operator': return [expr.op === 'not' ? '不 没有 not' : expr.op === 'quotes' ? '引用 quote' : '', ...(expr.children ?? []).map(expressionWords)].join(' ');
    default: return '';
  }
}

const argValue = v => Array.isArray(v) ? v.map(argValue) : v?.kind === 'literal' ? v.value : v?.kind === 'ref' ? `ref:${v.referent.id}` : v?.kind ? renderExpression(v) : v;

/** Collect propositions with the operator context that scopes each of them. */
export function analyzeExpression(expr, ctx = { negations: 0, quoted: false, modal: false, conditional: false }) {
  const out = [];
  if (!expr || typeof expr !== 'object') return out;
  if (expr.kind === 'proposition') {
    out.push({ predicate: expr.predicate, args: Object.fromEntries(Object.entries(expr.arguments ?? {}).map(([k, v]) => [k, argValue(v)])),
      polarity: ctx.negations % 2 ? -1 : 1, quoted: ctx.quoted, modal: ctx.modal, conditional: ctx.conditional });
  } else if (expr.kind === 'operator') {
    const children = expr.children ?? [];
    if (expr.op === 'not') children.forEach(c => out.push(...analyzeExpression(c, { ...ctx, negations: ctx.negations + 1 })));
    else if (expr.op === 'quotes') children.forEach(c => out.push(...analyzeExpression(c, { ...ctx, quoted: true })));
    else if (expr.op === 'possible' || expr.op === 'required') children.forEach(c => out.push(...analyzeExpression(c, { ...ctx, modal: true })));
    else if (expr.op === 'if') children.forEach(c => out.push(...analyzeExpression(c, { ...ctx, conditional: true })));
    else children.forEach(c => out.push(...analyzeExpression(c, ctx))); // and / or keep context
  }
  return out;
}

const sameArgs = (want, have) => Object.entries(want).every(([k, v]) => JSON.stringify(have[k]) === JSON.stringify(v));

/**
 * Evaluate one claimed premise against a statement record from the subject's point of view.
 * → 'supports' | 'contradicts' | 'reported_other' | 'hypothetical' | 'unrelated'
 */
export function evaluatePremise(premise, record, subjectId) {
  if (record?.payload?.kind !== 'statement') return 'unrelated';
  const wanted = analyzeExpression(premise).filter(p => !p.quoted);
  const have = analyzeExpression(record.payload.expression);
  for (const w of wanted) {
    for (const h of have) {
      if (h.predicate !== w.predicate || !sameArgs(w.args, h.args)) continue;
      const holder = record.payload.reportedHolderId ?? record.payload.speakerId;
      if (h.quoted || holder !== subjectId) return 'reported_other';
      if (h.modal || h.conditional || ['hypothetical', 'simulated'].includes(record.world)) return 'hypothetical';
      return h.polarity === w.polarity ? 'supports' : 'contradicts';
    }
  }
  return 'unrelated';
}
