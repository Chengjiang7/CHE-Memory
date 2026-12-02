// Shared numeral and money-expression grammar of the package (R13 + F1-A12). One lexer and one small grammar read
// Chinese, Arabic and mixed numerals and the quantity phrases around them. Every numeral reader of
// packages/memory-standalone/src delegates here (semantic-ledger amounts and quote checks, encyclopedia cnInteger /
// moneyLiterals, temporal-parser day numbers), so a range or an approximation means "no exact number" everywhere.
//
// Tokens: NUM (Chinese/Arabic, 零/〇, 点 as a decimal point inside a Chinese numeral), MONEY_UNIT (块/元/圆/块钱/元钱),
// SUB_UNIT (毛/角/分), OTHER_UNIT (个/个月/月/天/年/号/点/斤/次/岁/%/本/…), APPROX (多/来/左右/上下/余/出头 after,
// 大概/大约/约/差不多/将近/估计/预估 before), RANGE_SEP (-/~/～/到/至/、/或) and text.
// Grammar of one phrase:  NUM [RANGE_SEP NUM]  [APPROX]  [MONEY_UNIT [NUM (SUB_UNIT [NUM 分]? | end)]? | SUB_UNIT | OTHER_UNIT]  [APPROX]
// A phrase is EXACT only with no APPROX or RANGE attached, no adjacent-digit range (两三千 / 七八千 / 三五百) and a
// well-formed number; the digit after 块/元 is 角 (two digits = 角分, 一块五分 = 1.05) only when it is followed by a
// sub-unit, punctuation or the end - never by another unit ("500块两个月" is 500 plus a duration). Arabic strings of 7 or
// more digits or with a leading 0 are digit strings (phone numbers, codes), never amounts. A digit right after
// 周/星期/礼拜/初/第 is a weekday or ordinal and never joins the following number.
export const CN_NUM = '零〇一二两三四五六七八九十百千万亿';
export const CN_DIGIT_V = {零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9};
export const CN_MULT = {十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000};
export const NUMERAL_SPAN = `(?:\\d+(?:\\.\\d+)?|[${CN_NUM}])(?:\\d+(?:\\.\\d+)?|[${CN_NUM}])*`;
// Colloquial adjacent-digit ranges: neighbouring digits (一两/两三/二三/…/八九) or 三五.
export const RANGE_RE = /一两|一二|两三|二三|三四|四五|五六|六七|七八|八九|三五/u;

// F4-AB1: approximation is a CLOSED grammatical class (概数词 / 概数表达). An amount is approximate when a member of the
// class is adjacent to it, on either side, in the same clause; the class is enumerated from the grammar, never tuned on
// data. After the number or its unit: 多 来 余 把 几 上下 左右 前后 开外 挂零 出头 不止 以上 以下 以内 之内 不到 不足 样子 光景
// 模样 (incl. 的样子 / 的光景 / 的模样), 往上, 多一点, and the symbols + ± ≈. Before it (glued): 好几 几 数 若干 不到 不足 将近
// 接近 约 大约 大概 差不多 近 上(千/万/百/亿) 小(一万 / 两千 …) 成(百上千) 奔, and ~ ～ ± ≈. Paired and reduplicated forms (一两
// 三五 两三 七八 …, 十来, 百八十, 千儿八百, 万把) are closed by RANGE_RE, the left closure and the markers above.
const APPROX_AFTER = ['多一点', '的样子', '的光景', '的模样', '左右', '上下', '前后', '出头', '不到', '不足', '以下', '以内', '以上', '之内', '不止', '开外', '挂零', '往上', '样子', '光景', '模样', '多', '来', '余', '几', '把', '+', '＋', '±', '≈'];
// F2-AF1: approximation markers glued right before the number (不到五百 / 近千元 / 上千 / 几十 / 约500).
const APPROX_GLUED = /(?:不到|不足|将近|接近|大约|大概|差不多|若干|好几|约|近|几|数|~|～|±|≈|(?<![狂飞直疾快逃私夜东西南北])奔)$/u; // 奔五百, not 狂奔一阵; ~500
// 上 / 成 are approximate only right before 百/千/万/亿 (上千, 成百上千); 小 before a digit and a multiplier (小一万, 小两千)
const ROUND_AFTER = {上: /^[百千万亿]/u, 成: /^[百千万亿]/u, 小: /^[一二两三四五六七八九][十百千万亿]/u}; // 上千 / 成百 / 小一万
// F3-AA1: a 半 that starts a measure word (半斤 / 半年 / 半个 …) is not the 0.5 of a preceding money amount.
const HALF_LEAD = /^半(?:斤|价|年|个|天|日|夜|晌|小时|钟头|分钟|月|杯|碗|瓶|包|盒|张|份|打|路|截|边|拉|吊)/u;
// F3-AA1 boundary closure: characters that may never directly follow a complete EXACT phrase (they would continue it).
const UNIT_CHARS = new Set(['块', '元', '圆', '毛', '角', '分']);
// ... unless the sub-unit character starts a word (5元毛巾 / 角落 / 分给).
const SUB_UNIT_WORD = /^(?:毛(?:巾|衣|线|病|笔|毯|绒|豆|孩|利|重|发|球|裤|领|毛|边|坯)|角(?:落|色|度|逐)|分(?:钟|享|开|别|期|手|给|店|数|析|量|成|红|摊|担|配|批|类|居|散|出|到|完|一|两|半))/u;
const APPROX_BEFORE = /(?:大概|大约|约莫|约|差不多|将近|估计|预估|大致|顶多|最多|至少|起码)[^，,。！!？?；;]*$/u;
const MONEY_UNITS = ['块钱', '元钱', '块', '元', '圆'];
const SUB_UNITS = ['毛钱', '毛', '角', '分钱', '分'];
const OTHER_UNITS = ['个月', '个半月', '个钟头', '小时', '分钟', '星期', '礼拜', '公斤', '公里', '个', '月', '天', '日', '年', '号', '点', '斤', '次', '回', '岁', '%', '本', '张', '件', '周', '人', '位', '口', '份', '碗', '杯', '顿', '箱', '罐', '瓶', '包', '盒', '条', '只', '台', '部', '套', '双', '对', '辆', '间', '层', '楼', '页', '章', '集', '期', '场', '趟', '遍', '笔', '首', '颗', '粒', '片', '块地'];
// F3-AA1: other measure words (量词) that make a following numeral a separate counted quantity (二十三块一支 = 23 per piece).
// Only used to decide where an amount ends (never to label a unit); characters that commonly start a word
// (打住 / 门票 / 家里 / 所以 / 种类 …) are left out.
const MEASURE_CHARS = new Set([...'支枝根片粒颗朵棵株匹尾架艘顶盏封串束捆卷筐篮袋桶壶盘碟剂贴板管座栋户句段篇幅届克吨米尺寸升秒度圈']);
const ORDINAL_BEFORE = /(?:周|星期|礼拜|初|第)$/u;
const PUNCT_END = /^(?:$|[\s，,。.!！?？；;:：、)）\]】」』”"'’…~～]|的|钱|整|吧|呢|啊|了|呀)/u;

/** A well-formed numeral (Chinese, Arabic or mixed) -> number, or null. Strict: no adjacent digit tokens (二零二六, 3五,
 *  两三千), no repeated or increasing multiplier inside a section (十十, 百千), no leading bare multiplier other than 十. */
export function parseNumeral(raw) {
  let str = String(raw ?? '').normalize('NFKC').replace(/(\d),(?=\d{3}(?!\d))/gu, '$1');
  if (!str) return null;
  // 点 as a decimal point inside a Chinese numeral: 十二点五 / 零点五.
  const dot = str.match(new RegExp(`^([${CN_NUM}]+)点([零〇一二两三四五六七八九]+)$`, 'u'));
  if (dot) {
    const int = dot[1] === '零' || dot[1] === '〇' ? 0 : parseNumeral(dot[1]);
    if (int === null) return null;
    const frac = Number(`0.${[...dot[2]].map(c => CN_DIGIT_V[c]).join('')}`);
    const v = Math.round((int + frac) * 100) / 100;
    return v > 0 ? v : null;
  }
  if (!new RegExp(`^${NUMERAL_SPAN}$`, 'u').test(str) || RANGE_RE.test(str) || /^[百千万亿]/u.test(str)) return null;
  const tokens = str.match(/\d+(?:\.\d+)?|./gu);
  let total = 0, high = 0, section = 0, num = null, lastMult = Infinity, sectionMult = Infinity, zero = false, prevDigit = false, multSeen = false;
  let prevTok = '';
  for (const t of tokens) {
    const pt = prevTok; prevTok = t;
    if (/^\d/.test(t) || t in CN_DIGIT_V) {
      if ((t === '零' || t === '〇') && multSeen && !prevDigit) { zero = true; continue; } // 一千零五: 零 is a filler
      if (prevDigit) return null; // two digit tokens in a row: a digit string or a range, never one number
      num = /^\d/.test(t) ? Number(t) : CN_DIGIT_V[t];
      prevDigit = true;
      continue;
    }
    const m = CN_MULT[t];
    if (!m) return null;
    // F3-AA1: 500十 / 12百 (a multi-digit Arabic number before 十/百/千) and 五万千 (a bare 百/千 inside a number) are malformed
    if (m < 10000 && num !== null && /^\d/.test(pt) && num >= 10) return null;
    if (m < 10000 && m !== 10 && num === null) return null;
    if (m === 10 && num === null && (lastMult !== Infinity || sectionMult !== Infinity) && !zero) return null; // 七千十 / 一百十 / 九万十: ambiguous (一千零十 is fine)
    multSeen = true; prevDigit = false;
    if (m >= 10000) {
      if (m >= sectionMult) return null; // 万万 / 万亿 order
      // 三千五万 = 3500万 (the elided digit after 百/千 is one place lower, also before 万/亿); 三千零五万 = 3005万
      const part = section + (num === null ? 0 : !zero && lastMult >= 100 && lastMult !== Infinity && num < 10 && Number.isInteger(num) ? num * (lastMult / 10) : num);
      if (m === 100000000) { high = (total + part || 1) * m; total = 0; } else total += (part || 1) * m;
      section = 0; num = null; lastMult = Infinity; sectionMult = m; zero = false;
      continue;
    }
    if (m >= lastMult) return null; // 十十 / 百千: multipliers strictly decrease inside a section
    section += (num ?? 1) * m; num = null; lastMult = m; zero = false;
  }
  // 五百3: an Arabic digit elided after a Chinese numeral is ambiguous (530 or 503); 3千5 / 1万5 (Arabic throughout) are not
  if (num !== null && /^\d/.test(prevTok) && !/^\d/.test(tokens[0]) && multSeen && !zero) return null;
  if (num !== null) section += !zero && lastMult >= 100 && lastMult !== Infinity && num < 10 && Number.isInteger(num) ? num * (lastMult / 10) // 一百二=120
    : !zero && lastMult === Infinity && sectionMult >= 10000 && sectionMult !== Infinity && num < 10 && Number.isInteger(num) && section === 0 && tokens.length > 1 ? num * (sectionMult / 10) // 1万5=15000
    : num;
  const value = Math.round((high + total + section) * 100) / 100;
  return Number.isFinite(value) && value > 0 ? value : null;
}
/** True when the text holds a colloquial Chinese adjacent-digit range (两三千 / 一两百 / 八九十块). */
export const isNumeralRange = raw => RANGE_RE.test(String(raw ?? '').normalize('NFKC'));

const startsAny = (s, i, list) => list.find(u => s.startsWith(u, i)) ?? null;
const isCnNum = c => c !== undefined && CN_NUM.includes(c);
const isDigitCh = c => c !== undefined && /[0-9]/.test(c);
/** NUM token at i: an Arabic number (with , grouping and . decimals) or a Chinese run, possibly mixed (1万5, 3.5万),
 *  with 点 as a Chinese decimal point (十二点五). Returns {text, end} or null. */
function numAt(s, i) {
  let j = i;
  const step = () => {
    if (isDigitCh(s[j])) { const m = /^\d+(?:,\d{3}(?!\d))*(?:\.\d+)?/u.exec(s.slice(j)); j += m[0].length; return true; }
    if (isCnNum(s[j])) { j++; return true; }
    if (s[j] === '点' && j > i && isCnNum(s[j - 1]) && /[零〇一二两三四五六七八九]/u.test(s[j + 1] ?? '')) { j++; return true; }
    return false;
  };
  while (j < s.length && step()) { /* consume */ }
  return j > i ? {text: s.slice(i, j), end: j} : null;
}
/** Maximal munch of a malformed expression's continuation: numerals, money units, 半, 点 and k/w from k on. */
const munch = (s, k) => { while (k < s.length && (isDigitCh(s[k]) || isCnNum(s[k]) || UNIT_CHARS.has(s[k]) || s[k] === '半' || s[k] === '钱' || /[点kKwW]/u.test(s[k]) || (/[.,]/u.test(s[k]) && isDigitCh(s[k - 1]) && isDigitCh(s[k + 1])))) k++; return k; };
/** True when a numeral starts at k and is followed by a counted unit (两个月 / 一斤): a separate quantity phrase. */
const unitAt = (s, k) => !!startsAny(s, k, OTHER_UNITS) || MEASURE_CHARS.has(s[k]) || /^[A-Za-z%]/u.test(s[k] ?? ''); // 59元80G: a Latin unit
const counted = (s, k) => { const m = (isDigitCh(s[k]) || isCnNum(s[k])) ? numAt(s, k) : null; return !!(m && unitAt(s, m.end)); };
const digitsKind = t => { const d = t.replace(/[,.]/gu, ''); return /^\d+$/u.test(d) && (d.length >= 7 || (d.length > 1 && d[0] === '0' && !t.includes('.'))); };
/** Value of one digit after 块/元 or before 毛/分 (Chinese or Arabic). */
const oneDigit = c => (isDigitCh(c) ? Number(c) : CN_DIGIT_V[c] ?? null);

/** Every quantity phrase of a text: [{start, end, literal, kind, value, unit, money}]. kind: 'exact' | 'approx' |
 *  'range' | 'digits' (phone/code-like) | 'invalid' (malformed numeral) | 'ordinal' (周三/初五/第二). unit: '元' for money,
 *  the counted unit otherwise, null for a bare number. */
export function readQuantities(text) {
  const s = String(text ?? '').normalize('NFKC'), out = [];
  for (let i = 0; i < s.length;) {
    if (!isDigitCh(s[i]) && !isCnNum(s[i])) { i++; continue; }
    // a number glued to a preceding Arabic/Chinese numeral char was consumed by the previous phrase
    const start = i;
    // Weekday / ordinal: one digit (or 十X) right after 周/星期/礼拜/初/第 never joins the following number.
    if (ORDINAL_BEFORE.test(s.slice(Math.max(0, i - 2), i)) && isCnNum(s[i]) && !CN_MULT[s[i + 1]] && !(/周|星期|礼拜/u.test(s.slice(Math.max(0, i - 2), i)) && !/[一二三四五六七日天]/u.test(s[i]))) {
      const n = numAt(s, i), whole = n ? parseNumeral(n.text) : null;
      const len = /初|第/u.test(s[i - 1]) && whole !== null && n.text.length <= 3 ? n.text.length : (s[i] === '十' && isCnNum(s[i + 1]) && !CN_MULT[s[i + 1]] ? 2 : 1);
      out.push({start, end: i + len, literal: s.slice(i, i + len), kind: 'ordinal', value: parseNumeral(s.slice(i, i + len)), unit: null, money: false});
      i += len; continue;
    }
    const n = numAt(s, i);
    // A name's digit glued to a number (老九一百五): a single leading digit char that makes the run unparseable (and is no
    // range) is its own fragment; the number is read from the next character.
    if (n.text.length > 1 && parseNumeral(n.text) === null && !RANGE_RE.test(n.text) && /[一二两三四五六七八九]/u.test(n.text[0]) && parseNumeral(n.text.slice(1)) !== null && !CN_MULT[n.text[1]]) {
      out.push({start, end: i + 1, literal: n.text[0], kind: 'invalid', value: null, unit: null, money: false});
      i += 1; continue;
    }
    // A Chinese character glued to an Arabic number (人万100元, 老三500) that does not parse as one numeral: the Arabic part
    // is the number.
    const cut = /^([^\d]+)(\d.*)$/u.exec(n.text);
    if (cut && cut[1].length === 1 && parseNumeral(n.text) === null && !RANGE_RE.test(n.text) && parseNumeral(cut[2]) !== null) {
      out.push({start, end: i + cut[1].length, literal: cut[1], kind: 'invalid', value: null, unit: null, money: false});
      i += cut[1].length; continue;
    }
    let j = n.end, kind = 'exact', value = parseNumeral(n.text), unit = null, money = false, hi = null;
    // F2-AF1: a ratio (三分之一 / 百分之二十) is never an amount; an Arabic number with a k/w suffix (3k / 1.5w) is x1000 / x10000.
    if (s.startsWith('分之', j)) { const m = numAt(s, j + 2); const end = m ? m.end : j + 2; out.push({start, end, literal: s.slice(start, end), kind: 'ratio', value: null, unit: null, money: false}); i = end; continue; }
    if (/^\d/u.test(n.text) && /^[kKwW](?![A-Za-z])/u.test(s[j] ?? '') && value !== null) {
      const mult = /[kK]/u.test(s[j]) ? 1000 : 10000;
      value = Math.round(value * mult * 100) / 100; j += 1;
      if (isDigitCh(s[j]) && n.text.includes('.')) { kind = 'invalid'; j = numAt(s, j).end; } // 1.5w2: malformed
      else if (isDigitCh(s[j]) && !isDigitCh(s[j + 1]) && s[j + 1] !== '.') { value = Math.round((value + Number(s[j]) * mult / 10) * 100) / 100; j += 1; } // 1w2 = 12000, 3k5 = 3500
      else if (isDigitCh(s[j])) { kind = 'invalid'; j = numAt(s, j).end; }
    }
    if (digitsKind(n.text)) kind = 'digits';
    else if (RANGE_RE.test(n.text)) kind = 'range';
    else if (value === null) kind = n.text.length === 1 && n.text === '零' ? 'invalid' : 'invalid';
    // RANGE_SEP NUM: 2-3千 / 两千到三千 / 两、三千 / 2~3千块
    const sep = /^(?:-|~|～|—|–|到|至|、|或者|或|还是)/u.exec(s.slice(j));
    if (sep && (isDigitCh(s[j + sep[0].length]) || isCnNum(s[j + sep[0].length]))) {
      const m = numAt(s, j + sep[0].length);
      if (m) { hi = m.text; j = m.end; kind = 'range'; if (/^\d/u.test(m.text) && /^[kKwW]\d?/u.test(s.slice(j))) j += /^[kKwW]\d/u.test(s.slice(j)) ? 2 : 1; } // 两千到4K8
    }
    // APPROX between the number and its unit: 一千来块 / 两千多块 / 三十几岁
    let ap = startsAny(s, j, ['多', '来', '余', '几', '把']);
    if (ap) { kind = kind === 'exact' || (kind === 'invalid' && /^[百千万亿]$/u.test(n.text)) ? 'approx' : kind; j += ap.length; }
    const mu = startsAny(s, j, MONEY_UNITS), su = !mu && startsAny(s, j, SUB_UNITS), ou = !mu && !su && startsAny(s, j, OTHER_UNITS);
    if (mu) {
      money = true; unit = '元'; j += mu.length;
      // 角/分: a digit after 块/元 counts only when followed by a sub-unit, punctuation or the end - never by another
      // unit or noun ("500块两个月" is 500 plus a duration); a further numeral (五块五十) makes the phrase malformed.
      const terminal = k => PUNCT_END.test(s.slice(k)) && !isCnNum(s[k]) && !isDigitCh(s[k]);
      // F3-AA1: the sub-unit digits end where the expression ends: at punctuation/text (两块五买水), or right before a
      // separate counted quantity (五块五一斤). A digit that itself starts a counted quantity (500块两个月) is not 角.
      const ends = k => (counted(s, k) && parseNumeral(s[k - 1] + numAt(s, k).text) === null) || (!isCnNum(s[k]) && !isDigitCh(s[k]) && !UNIT_CHARS.has(s[k]) && s[k] !== '半' && !unitAt(s, k));
      const d1 = s[j];
      if (d1 === '半' && !HALF_LEAD.test(s.slice(j))) { if (value !== null && value < 100 && Number.isInteger(value)) value = Math.round((value + 0.5) * 100) / 100; else if (kind === 'exact') kind = 'invalid'; j += 1; } // 两块半(买水) = 2.5; 一千块半: no
      else if (oneDigit(d1) !== null && !CN_MULT[d1]) {
        let jiao = null, fen = null, k = j + 1, read = false;
        if ((unitAt(s, j + 1) && !s.startsWith('分', j + 1)) || /^\d+[A-Za-z%]/u.test(s.slice(j))) { /* 500块两个月 / 59元80G: a counted quantity, not 角 */ }
        else if (isDigitCh(d1) && isDigitCh(s[j + 1]) && !isDigitCh(s[j + 2]) && !unitAt(s, j + 2) && ends(j + 2)) { jiao = oneDigit(d1); fen = oneDigit(s[j + 1]); k = j + 2; read = true; } // 3块85
        else if (s.startsWith('分', k) && !s.startsWith('分钟', k) && terminal(k + 1)) { fen = oneDigit(d1); k += 1; read = true; } // 一块五分 = 1.05
        else if (startsAny(s, k, ['毛钱', '毛', '角'])) { // 一块二毛(五(分))
          jiao = oneDigit(d1); k += startsAny(s, k, ['毛钱', '毛', '角']).length;
          if (oneDigit(s[k]) !== null && s.startsWith('分', k + 1) && !s.startsWith('分钟', k + 1)) { fen = oneDigit(s[k]); k += 2; }
          else if (oneDigit(s[k]) !== null && !unitAt(s, k + 1) && ends(k + 1)) { fen = oneDigit(s[k]); k += 1; }
          else if (s[k] === '半' && !HALF_LEAD.test(s.slice(k))) { fen = 5; k += 1; } // 一块二毛半 = 1.25
          read = ends(k);
        }
        else if ((d1 === '零' || d1 === '〇' || d1 === '0') && oneDigit(s[k]) !== null && ((!unitAt(s, k + 1) && ends(k + 1)) || (s.startsWith('分', k + 1) && !s.startsWith('分钟', k + 1) && ends(k + 2)))) { jiao = 0; fen = oneDigit(s[k]); k += s.startsWith('分', k + 1) ? 2 : 1; read = true; } // 一块零五 / 五十块零五分
        else if (ends(k)) { jiao = oneDigit(d1); read = true; } // 五块五 / 两块五买水 / 五块五一斤
        else if (isCnNum(s[k]) || isDigitCh(s[k])) { if (kind === 'exact') kind = 'invalid'; j = numAt(s, k).end; } // 五块五十: malformed, never truncated
        if (read) { if (value !== null) value = Math.round((value + (jiao ?? 0) / 10 + (fen ?? 0) / 100) * 100) / 100; j = k; }
      }
    } else if (su) {
      // 五毛 / 八角 / 五分钱 as money
      if (su === '分' && s.startsWith('分钟', j)) { unit = '分钟'; j += 2; }
      else { money = true; unit = '元'; const scale = su.startsWith('分') ? 0.01 : 0.1; j += su.length; if (value !== null) value = Math.round(value * scale * 100) / 100;
        const term = k => (counted(s, k) && parseNumeral(s[k - 1] + numAt(s, k).text) === null) || (!isCnNum(s[k]) && !isDigitCh(s[k]) && !UNIT_CHARS.has(s[k]) && s[k] !== '半' && !unitAt(s, k));
        if (scale === 0.1 && oneDigit(s[j]) !== null && s.startsWith('分', j + 1)) { if (value !== null) value = Math.round((value + oneDigit(s[j]) / 100) * 100) / 100; j += 2; }
        else if (scale === 0.1 && oneDigit(s[j]) !== null && !unitAt(s, j + 1) && term(j + 1)) { if (value !== null) value = Math.round((value + oneDigit(s[j]) / 100) * 100) / 100; j += 1; } // 三毛五 = 0.35
        else if (scale === 0.1 && s[j] === '半' && !HALF_LEAD.test(s.slice(j))) { if (value !== null) value = Math.round((value + 0.05) * 100) / 100; j += 1; } } // 三毛半 = 0.35
    } else if (ou) {
      unit = ou; j += ou.length;
      // 斤两: 九斤二 = 9.2斤, 一斤半 = 1.5斤 (the digit after 斤 is tenths of a 斤, like 角 after 块)
      if (ou === '斤' && value !== null && oneDigit(s[j]) !== null && !CN_MULT[s[j]] && s[j + 1] === '两' && !isCnNum(s[j + 2]) && !isDigitCh(s[j + 2])) { value = Math.round((value + oneDigit(s[j]) / 10) * 100) / 100; j += 2; } // 一斤二两 = 1.2斤
      else if (ou === '斤' && value !== null && oneDigit(s[j]) !== null && !CN_MULT[s[j]] && !isCnNum(s[j + 1]) && !isDigitCh(s[j + 1]) && !startsAny(s, j + 1, OTHER_UNITS)) { value = Math.round((value + oneDigit(s[j]) / 10) * 100) / 100; j += 1; }
      else if (value !== null && s[j] === '半' && !HALF_LEAD.test(s.slice(j)) && !ou.includes('半')) { value = Math.round((value + 0.5) * 100) / 100; j += 1; } // 一斤半 / 七点半 / 两公斤半 / 一年半
    }
    else if (s[j] === '半' && kind === 'exact') { kind = 'invalid'; j += 1; } // 两百半: no unit to halve
    else if (s[j] === '成' && PUNCT_END.test(s.slice(j + 1)) && !isCnNum(s[j + 1])) { unit = '成'; j += 1; } // 三成 (a share; 九万成交 stays a bare number)
    // APPROX after the phrase: 三千左右 / 两千多 / 五十出头
    ap = startsAny(s, j, APPROX_AFTER);
    // 千把块 / 千元左右 / 万把块: a bare multiplier with an approximation is approximate, not malformed
    if (ap && !(ap === '几' && !unit)) { if (kind === 'exact' || (kind === 'invalid' && /^[百千万亿]$/u.test(n.text))) kind = 'approx'; j += ap.length; }
    if (kind === 'exact' && APPROX_BEFORE.test(s.slice(0, start))) kind = 'approx';
    if ((kind === 'exact' || kind === 'invalid') && APPROX_GLUED.test(s.slice(Math.max(0, start - 3), start))) kind = 'approx'; // 不到五百 / 近千 / 几十 / 差不多三百
    if ((kind === 'exact' || kind === 'invalid') && ROUND_AFTER[s[start - 1]]?.test(n.text)) kind = 'approx'; // 上千 / 成百上千 / 小一万 (早上三百 is not)
    if (kind === 'exact' && value === null) kind = 'invalid';
    // F3-AA1 boundary closure (maximal munch): an EXACT phrase must end where the expression ends. A following 半, a money
    // unit, or a numeral that does not start a separate counted quantity (500块两个月) would continue the expression, so
    // the phrase is not exact (and the rest is consumed, so it can never vouch for a truncated value). A leading minus or
    // 负 is no stated amount.
    if (kind === 'exact') {
      const nxt = s[j];
      if (nxt === '半' && !HALF_LEAD.test(s.slice(j))) { kind = 'invalid'; j = munch(s, j); }
      else if (UNIT_CHARS.has(nxt) && !SUB_UNIT_WORD.test(s.slice(j))) { kind = 'invalid'; j = munch(s, j); }
      else if ((nxt === '万' || nxt === '亿') && s[j + 1] !== '一') { kind = 'invalid'; j = munch(s, j); } // 五百块万: malformed (万一 = "in case")
      else if ((money || unit === null) && (isDigitCh(nxt) || (isCnNum(nxt) && nxt !== '万' && nxt !== '亿'))) { // a counted unit (一人六十) ends its phrase
        const m = numAt(s, j);
        // not a separate counted quantity, or ambiguous: 五块五十个 / 三毛五十个 may be 5.5 x 十个 or 五块 + 五十个, and 三块五包
        // may be 3.5 a pack (a 角 digit is plausible below 100; 一/两 + measure word is a count: 二十三块一支, 500块两个月)
        const lit = s.slice(start, j), subDigitFits = money && /[块元圆钱毛角]$/u.test(lit) && oneDigit(nxt) !== null && !CN_MULT[nxt]
          && ((counted(s, j + 1) && !/^\d+[A-Za-z%]/u.test(s.slice(j))) || (/(?:块|块钱|毛|角)$/u.test(lit) && unitAt(s, j + 1) && nxt !== '一' && nxt !== '两' && value !== null && value < 100)); // 27元三罐 is a count
        if (!counted(s, j) || subDigitFits) { kind = 'invalid'; j = munch(s, m ? m.end : j + 1); }
      }
      const before = s.slice(Math.max(0, start - 1), start), before2 = s[start - 2];
      if ((before === '-' || before === '－' || before === '负') && !isDigitCh(before2) && !isCnNum(before2)) kind = 'invalid';
      // F4-AB1 left boundary closure: an exact phrase never starts right after another numeral (三|两百, a name's digit cut
      // off: names are masked before a financial check), after 儿 between numerals (千儿|八百), or after an approximation /
      // range connector that follows a numeral or unit (一百多|两百, 三百到|五百 is a range already).
      const numeric = c => !!c && (isDigitCh(c) || isCnNum(c) || UNIT_CHARS.has(c)), b1 = s[start - 1];
      // the grammar split here on purpose: 五块五|一斤 (a counted quantity), 周三|五百 (an ordinal), 人万|100元 (a Chinese
      // character glued to an Arabic number never forms one number with it)
      const prevP = out.at(-1), closedBefore = !!prevP && prevP.end === start && (prevP.kind === 'exact' || prevP.kind === 'ordinal' || (!/\d/u.test(prevP.literal) && isDigitCh(s[start])));
      if (numeric(b1) && !UNIT_CHARS.has(b1) && !closedBefore) kind = 'invalid';
      else if (b1 && (b1 === '儿' || /^[多来余几~～+＋到至、或]$/u.test(b1)) && numeric(before2)) kind = 'invalid';
      else if (b1 && /^[kKwW]$/u.test(b1) && isDigitCh(before2)) kind = 'invalid'; // 4K|8: the tail of a k/w number
    }
    out.push({start, end: j, literal: s.slice(start, j), kind, value: kind === 'range' || kind === 'invalid' ? null : value, unit, money, ...(hi ? {high: parseNumeral(hi)} : {})});
    i = j > i ? j : i + 1;
  }
  return out;
}
/** The amount field of a row as ONE phrase: {kind, value, unit, money} or null when it is not a single quantity phrase.
 *  A leading ¥/￥/rmb/cny marks money; a trailing 整 is allowed. */
export function readAmount(raw) {
  let s = String(raw ?? '').normalize('NFKC').replace(/\s+/gu, '');
  let yuan = false;
  s = s.replace(/^(?:[¥￥]|rmb|cny)+/iu, m => { yuan = !!m; return ''; }).replace(/整$/u, '');
  if (!s) return null;
  const ps = readQuantities(s);
  if (ps.length !== 1 || ps[0].start !== 0) return ps.some(p => p.kind === 'range') ? {kind: 'range', value: null, unit: null, money: false} : ps.some(p => p.kind === 'approx') ? {kind: 'approx', value: null, unit: null, money: false} : null;
  const p = ps[0], rest = s.slice(p.end);
  if (rest && !/^(?:[^\d一-鿿]*|[一-鿿]{1,2})$/u.test(rest)) return null;
  const unit = p.unit ?? (rest && !/[\d]/u.test(rest) ? rest : null);
  return {kind: p.kind, value: p.value, unit: yuan ? '元' : p.money ? '元' : unit, money: yuan || p.money};
}
