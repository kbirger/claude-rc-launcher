// Pure helpers for the layout cost guard of markdown.ts. No DOM, no libraries. The page lays out text slowly in two
// cases that the element count does not see: an unbroken run of letters (quadratic in the length of the run), and a block
// with many words that are not Latin (font fallback: quadratic in the words of one block, and linear in the number of
// different rare characters). The numbers in markdown.ts come from runs in real Chromium with the processor slowed 4 times.

const SPACE = 32;
/**
 * Where a word ends: the white space characters of Unicode that give the page a place to break a line (space, tab, line feed,
 * carriage return, form feed, no-break space, the spaces of U+2000 to U+200B, line and paragraph separators, the narrow and
 * medium mathematical spaces and the ideographic space). A text of 32,768 kana words that were separated by the ideographic
 * space took 23 s at 4x, as long as one with ASCII spaces would.
 */
const SEPARATORS: readonly (readonly [number, number])[] = [
  [SPACE, SPACE],
  [9, 13],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200b],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
];

const inRange = (code: number, first: number, last: number): boolean => code >= first && code <= last;

const isSeparator = (code: number): boolean => {
  for (const [first, last] of SEPARATORS) if (inRange(code, first, last)) return true;
  return false;
};

/** The left-to-right and right-to-left marks, the embeddings and overrides, and the isolates. */
const isBidiControl = (code: number): boolean =>
  code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);

/** The ranges of isIdeograph in the basic plane. */
const isBmpIdeograph = (code: number): boolean =>
  (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef);

/** Han, kana and the CJK symbols. The page may break a line after any of these, so a run of them is not one unbroken run. */
const isIdeograph = (code: number): boolean => isBmpIdeograph(code) || (code >= 0x20000 && code <= 0x3ffff);

/**
 * The sum of the squares of the lengths of the unbroken runs: runs of characters that have no space, tab, line feed, carriage
 * return or ideograph in them. Stops early above `limit`.
 */
export function runCost(text: string, limit: number): number {
  let cost = 0;
  let run = 0;

  for (let index = 0; index <= text.length; index++) {
    const code = index < text.length ? text.charCodeAt(index) : SPACE;
    if (isSeparator(code) || isIdeograph(code)) {
      cost += run * run;
      if (cost > limit) return cost;
      run = 0;
    } else run++;
  }

  return cost;
}

// Script classes, as bits. A word that holds letters of two or more classes makes the page look for a font for each change.
const LATIN = 1;
const RTL = 2; // Hebrew, Arabic, Syriac, Thaana
const INDIC = 4;
const SEA = 8; // Thai, Lao, Tibetan, Myanmar, Georgian, and the other scripts up to U+10FF
const HANGUL = 16;
const CJK = 32; // Han, kana
const PRIVATE = 64; // private use
const OTHER = 128; // symbols, emoji, rare scripts

// The scripts that fill a whole block of code points below U+1200: the class holds for every code point under the limit.
const SCRIPT_BLOCKS: readonly (readonly [number, number])[] = [
  [0x900, RTL],
  [0xe00, INDIC],
  [0x1100, SEA],
  [0x1200, HANGUL],
];

const isLatinLetter = (code: number): boolean => inRange(code, 0x41, 0x5a) || inRange(code, 0x61, 0x7a) || code >= 0xc0;

/** Punctuation and the like: general punctuation, and the variation selectors. */
const isNeutral = (code: number): boolean => inRange(code, 0x2000, 0x206f) || inRange(code, 0xfe00, 0xfe0f);

const isHangul = (code: number): boolean => inRange(code, 0xac00, 0xd7ff) || inRange(code, 0x3130, 0x318f);

const isPrivateUse = (code: number): boolean => inRange(code, 0xe000, 0xf8ff) || code >= 0xf0000;

// The class of a code point from U+1200 up.
function highClassOf(code: number): number {
  if (isNeutral(code)) return 0;
  if (isHangul(code)) return HANGUL;
  if (isIdeograph(code)) return CJK;
  return isPrivateUse(code) ? PRIVATE : OTHER;
}

/** The class of a code point, 0 for a character that has no script (digits, punctuation, the zero width joiner, variation selectors). */
function classOf(code: number): number {
  if (code < 0x590) return isLatinLetter(code) ? LATIN : 0;

  for (const [limit, scriptClass] of SCRIPT_BLOCKS) if (code < limit) return scriptClass;

  return highClassOf(code);
}

/** True for the words that cost most: private use, or letters of two scripts that are not Latin. The page looks for a font for each rare character. */
function isHeavy(classes: number): boolean {
  if (classes & PRIVATE) return true;
  const rest = classes & ~LATIN;
  return (rest & (rest - 1)) !== 0;
}

/** The weight of a word that has a code point at or above U+0590: 1, 2 or 8. A word below U+0590 weighs 0 and never gets here. */
function wordWeight(classes: number): number {
  if (classes & PRIVATE) return 8;
  const rest = classes & ~LATIN;
  if (rest === 0) return 2; // only neutral characters above U+0590: cannot happen, kept for safety
  const many = (rest & (rest - 1)) !== 0; // two or more classes other than Latin
  if (many) return 8;
  if (classes & LATIN) return rest === RTL ? 8 : 2; // Latin with one other script: cheap, but not for right-to-left
  return 1;
}

/** Weight of one word: 0 below U+0590, else its base weight plus one for each change of script inside the word. Exported for the tests. */
export function weightOfWord(word: string): number {
  return blockWeights(word).total;
}

export type Weights = {
  /** All words of the block. */
  total: number;
  /** The words that cost most for each word: private use, or two scripts that are not Latin. They weigh 8. */
  heavy: number;
};

/**
 * Weights of one block of text, in one pass: words are split at white space (see isSeparator) and at every character that has no
 * script (punctuation, digits, joiners). A word has a base
 * weight (see wordWeight) and one more for each change of script inside it, because the page shapes each piece with its own
 * font ("A" and Han alternating in one run of 64,000 characters took 2.0 s at 4x).
 */
export function blockWeights(text: string): Weights {
  const scanner = new BlockScanner();

  for (let index = 0; index <= text.length; index++) {
    const paired = startsSurrogatePair(text, index);
    scanner.add(paired ? surrogatePairCode(text, index) : unitAt(text, index));
    if (paired) index++;
  }

  return scanner.weights();
}

// The text ends like a space, so that the last word is counted.
const unitAt = (text: string, index: number): number => (index < text.length ? text.charCodeAt(index) : SPACE);

const startsSurrogatePair = (text: string, index: number): boolean =>
  inRange(unitAt(text, index), 0xd800, 0xdbff) && index + 1 < text.length;

const surrogatePairCode = (text: string, index: number): number =>
  0x10000 + ((text.charCodeAt(index) - 0xd800) << 10) + (text.charCodeAt(index + 1) - 0xdc00);

/** Adds up the weights of a block, one code point at a time. */
class BlockScanner {
  #total = 0;
  #heavy = 0;
  #symbols = 0;
  // The word that is being read.
  #classes = 0;
  #high = false;
  #last = 0;
  #changes = 0;

  add(code: number) {
    const separator = isSeparator(code);
    const key = separator ? 0 : classOf(code);
    if (key === 0) this.#endWord(code, separator);
    else this.#addLetter(code, key);
  }

  weights(): Weights {
    // Symbols and emoji: the page picks a color font for each one ("a smiling face and a variation selector" in 7,000 words took 1.2 s).
    return { total: this.#total + Math.ceil(this.#symbols / 2), heavy: this.#heavy };
  }

  // White space, punctuation, digits, joiners and variation selectors end a word: each is a place where the page may break.
  #endWord(code: number, separator: boolean) {
    if (this.#high) this.#countWord();
    // Bidirectional controls make the page reorder the text (the weight is set from a run in which 7,000 words had them: 1.8 s at 4x).
    if (isBidiControl(code)) this.#total += 2;
    // A space that is not Latin (the ideographic space) needs a font of its own: Latin words with it between them took 14 s at 4x.
    if (separator && code >= 0x590) this.#total += 1;
    this.#classes = 0;
    this.#high = false;
    this.#last = 0;
    this.#changes = 0;
  }

  #countWord() {
    const weight = wordWeight(this.#classes);
    this.#total += weight + this.#changes;
    if (isHeavy(this.#classes)) this.#heavy += weight;
  }

  #addLetter(code: number, key: number) {
    if (code >= 0x590) this.#high = true;
    if (key === OTHER) this.#symbols++;
    if (this.#last !== 0 && key !== this.#last) this.#changes++;
    this.#last = key;
    this.#classes |= key;
  }
}
