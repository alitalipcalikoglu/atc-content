/**
 * Character trigrams for fuzzy matching (translation memory). Text is NFKC-normalised, lower-cased,
 * whitespace-collapsed and cut to {@link Trigrams.MAX_CHARS} code points, then padded (two spaces in
 * front, one behind) so short strings and word starts still yield grams. Similarity is the Dice
 * coefficient over the two gram sets: 2·|A∩B| / (|A| + |B|).
 */
export class Trigrams {
  /** Only the start of a long value is indexed: a translation memory matches UI strings, not essays. */
  static MAX_CHARS = 256;

  /** @param {string} text */
  static normalize(text) {
    return Array.from(text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()).slice(0, Trigrams.MAX_CHARS).join('');
  }

  /**
   * Distinct trigrams of `text`; empty for text that is empty after normalising.
   * @param {string} text
   * @returns {Set<string>}
   */
  static of(text) {
    const norm = Trigrams.normalize(text);
    /** @type {Set<string>} */
    const grams = new Set();
    if (!norm) return grams;
    const chars = Array.from(`  ${norm} `);
    for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(''));
    return grams;
  }

  /** @param {Set<string>} a @param {Set<string>} b */
  static dice(a, b) {
    if (a.size === 0 && b.size === 0) return 0;
    let shared = 0;
    for (const g of a) if (b.has(g)) shared++;
    return (2 * shared) / (a.size + b.size);
  }
}
