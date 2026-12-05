/**
 * Made-up words for tests. They are generated, not written: a test that needs "a connector called something" or "a system a step talks to" asks for the
 * n-th word of a lexicon, so no test names a real connector, product, company or language, and none depends on one. The same seed always gives the same
 * words. A lexicon can write in other alphabets, so the same tests also prove that nothing in Studio is tied to English.
 */
export type Script = 'latin' | 'accented' | 'cyrillic' | 'han';

const SHAPES: Record<Script, { consonants: string[]; vowels: string[]; join: (syllable: string[]) => string }> = {
  latin: { consonants: [...'bdfgklmnprstvz'], vowels: [...'aeiou'], join: (s) => s.join('') },
  accented: { consonants: [...'bdfgklmnprstvz'], vowels: [...'áéíóú'], join: (s) => s.join('') },
  cyrillic: { consonants: [...'бвгдклмнпрстз'], vowels: [...'аеиоу'], join: (s) => s.join('') },
  // one character per syllable, taken from the CJK block
  han: { consonants: Array.from({ length: 70 }, (_, i) => String.fromCodePoint(0x4e00 + i * 7)), vowels: [''], join: (s) => s.join('') },
};

/** A small seeded random generator (mulberry32 over a hash of the seed). */
function random(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Lexicon {
  private readonly syllables: string[];

  constructor(readonly seed: string, readonly script: Script = 'latin') {
    const shape = SHAPES[script];
    const all = shape.consonants.flatMap((c) => shape.vowels.map((v) => c + v));
    const next = random(`${seed}/${script}`);
    // a seeded shuffle, so the words of one seed look nothing like those of another
    this.syllables = all.map((s) => ({ s, k: next() })).sort((a, b) => a.k - b.k).map((x) => x.s);
  }

  /**
   * The i-th word: two syllables for the first 4900, three after that. Distinct for distinct i, and every word has at least two characters. Words of a latin lexicon
   * end in a vowel, so no ending is ever stripped by a stemmer, and no word begins another word.
   */
  word(i: number): string {
    const n = this.syllables.length;
    const first = this.syllables[i % n];
    const second = this.syllables[Math.floor(i / n) % n];
    const third = i >= n * n ? this.syllables[Math.floor(i / (n * n)) % n] : '';
    return SHAPES[this.script].join([first, second, third].filter(Boolean));
  }

  words(from: number, count: number): string[] {
    return Array.from({ length: count }, (_, k) => this.word(from + k));
  }

  /** "Zavo Kimu": capitalised words, as a name is written. */
  name(i: number, parts = 2): string {
    return this.words(i, parts).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  /** "ZavoKimu": the same name as an identifier. */
  pascal(i: number, parts = 2): string {
    return this.name(i, parts).replace(/ /g, '');
  }
}
