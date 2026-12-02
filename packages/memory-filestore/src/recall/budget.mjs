// A UTF-8 byte is a conservative token unit for the model-independent text budget.
export const textCost = text => Buffer.byteLength(text, 'utf8');

export function fitText(text, budget, start = 0) {
  let cost = 0;
  let end = start;
  for (const char of text.slice(start)) {
    const size = textCost(char);
    if (cost + size > budget) break;
    cost += size;
    end += char.length;
  }
  return { text: text.slice(start, end), cost };
}
