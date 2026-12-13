/**
 * Characters that render as nothing but still reach the model as tokens: the
 * Unicode tag block and variation-selector supplement (used to smuggle hidden
 * instructions, OWASP LLM01:2026), zero-width spaces, word joiners, BOMs and bidi
 * overrides. ZWJ (U+200D), ZWNJ (U+200C) and U+FE0F are kept: they build ordinary
 * emoji such as family sequences and hearts.
 */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0xE0000, 0xE007F], // tag block
  [0xE0100, 0xE01EF], // variation selectors supplement
  [0x200B, 0x200B], // zero-width space
  [0x200E, 0x200F], // LRM, RLM
  [0x202A, 0x202E], // bidi embeddings and overrides
  [0x2060, 0x2064], // word joiner, invisible operators
  [0x2066, 0x2069], // bidi isolates
  [0xFEFF, 0xFEFF], // BOM / zero-width no-break space
];

function isInvisible(codePoint: number): boolean {
  return INVISIBLE_RANGES.some(([from, to]) => codePoint >= from && codePoint <= to);
}

export function stripInvisibleUnicode(text: string): string {
  let out = '';
  for (const char of text) {
    if (!isInvisible(char.codePointAt(0) ?? 0)) out += char;
  }
  return out;
}
