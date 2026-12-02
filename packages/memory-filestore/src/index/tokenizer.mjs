/**
 * Offline lexical tokenizer (A4). Versioned: any change here must bump TOKENIZER_ID so persisted
 * indexes built with another tokenizer are discarded and rebuilt from the Ledger.
 *  - NFKC + lower-case
 *  - Han/Kana/Hangul runs → character unigrams + adjacent bigrams (bigrams are "strong" terms)
 *  - Latin/digit runs → words ("strong" unless a stop word)
 * Single CJK characters are weak (they only add score); a candidate needs ≥1 strong-term match, so a
 * question about 红茶 does not "find" a record that merely shares 茶.
 */
export const TOKENIZER_ID = 'che-tok-cjk-bigram-v1';
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}_]/u;
// Function characters: a bigram made only of these is weak (question scaffolding, not content).
const WEAK_CHARS = new Set([...'的了吗呢吧啊么什怎哪谁是在有和与及或也都就还又把被给对从向到于以而且但这那个们我你他她它上下回最后时候要会能可想说看过着地得之其']);
const STOP_WORDS = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'of', 'to', 'in', 'on', 'and', 'or', 'what', 'how', 'did', 'do', 'does',
  'we', 'i', 'you', 'it', 'that', 'this', 'for', 'with', 'at', 'by', 'from', 'as', 'about', 'which', 'who', 'when', 'where', 'why']);

export function tokenize(text) {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase();
  const terms = []; const strong = new Set();
  let run = ''; let runType;
  const flush = () => {
    if (!run) return;
    if (runType === 'cjk') {
      const chars = [...run];
      chars.forEach(c => terms.push(c));
      for (let i = 0; i + 1 < chars.length; i++) {
        const bigram = chars[i] + chars[i + 1];
        terms.push(bigram);
        if (!(WEAK_CHARS.has(chars[i]) && WEAK_CHARS.has(chars[i + 1]))) strong.add(bigram);
      }
      if (chars.length === 1 && !WEAK_CHARS.has(chars[0])) strong.add(chars[0] + '\u0001single');
    } else {
      terms.push(run);
      if (!STOP_WORDS.has(run)) strong.add(run);
    }
    run = ''; runType = undefined;
  };
  for (const ch of normalized) {
    const type = CJK.test(ch) ? 'cjk' : WORD.test(ch) ? 'word' : undefined;
    if (type !== runType) flush();
    if (type) { run += ch; runType = type; }
  }
  flush();
  return { terms, strong };
}

/** Term-frequency map of a document. */
export function termFrequencies(text) {
  const tf = new Map();
  const { terms } = tokenize(text);
  for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
  return { tf, length: terms.length };
}

/** Query analysis: distinct terms and which are strong (a lone CJK char query counts as strong). */
export function analyzeQuery(text) {
  const { terms, strong } = tokenize(text);
  const distinct = [...new Set(terms)];
  const strongTerms = new Set(distinct.filter(t => strong.has(t)));
  for (const t of distinct) if (strong.has(t + '\u0001single')) strongTerms.add(t);
  return { terms: distinct, strong: strongTerms };
}
