import { Trigrams } from '../domain/trigrams.js';

/** @typedef {import('../db.js').Database} Database */

/**
 * Trigram index over draft values, the translation memory's lookup table. `tm_entries` holds the gram
 * count of each indexed value, `tm_grams` one row per distinct gram; both cascade from `translations`,
 * so deleting a value, key, locale or namespace cleans the index without extra calls. Writes go through
 * {@link MemoryStore#index} from `ContentStore.upsertTranslation`, inside the caller's transaction.
 */
export class MemoryStore {
  /** Candidates are scored in SQL; this many grams at most are sent per query (MAX_CHARS + 1). */
  static MAX_QUERY_GRAMS = Trigrams.MAX_CHARS + 1;

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    this.stmt = {
      dropGrams: db.prepare('DELETE FROM tm_grams WHERE ns = ? AND key = ? AND locale = ?'),
      dropEntry: db.prepare('DELETE FROM tm_entries WHERE ns = ? AND key = ? AND locale = ?'),
      addEntry: db.prepare('INSERT INTO tm_entries (ns, key, locale, grams) VALUES (?, ?, ?, ?)'),
      addGram: db.prepare('INSERT INTO tm_grams (locale, gram, ns, key) VALUES (?, ?, ?, ?)'),
      unindexed: db.prepare(`SELECT t.ns AS ns, t.key AS key, t.locale AS locale, t.value AS value FROM translations t
        LEFT JOIN tm_entries e ON e.ns = t.ns AND e.key = t.key AND e.locale = t.locale WHERE e.ns IS NULL`),
    };
  }

  /** (Re)index one value. @param {string} ns @param {string} key @param {string} locale @param {string} value */
  index(ns, key, locale, value) {
    this.stmt.dropGrams.run(ns, key, locale);
    this.stmt.dropEntry.run(ns, key, locale);
    const grams = Trigrams.of(value);
    if (grams.size === 0) return;
    this.stmt.addEntry.run(ns, key, locale, grams.size);
    for (const g of grams) this.stmt.addGram.run(locale, g, ns, key);
  }

  /**
   * Index every value the index does not know yet (a database from before the index existed). Runs in
   * one transaction; idempotent. @returns {number} values indexed
   */
  reindexMissing() {
    return this.db.transaction(() => {
      const rows = /** @type {{ ns: string, key: string, locale: string, value: string }[]} */ (this.stmt.unindexed.all());
      for (const r of rows) this.index(r.ns, r.key, r.locale, r.value);
      return rows.length;
    });
  }

  /**
   * Keys whose `source` value is similar to `query` (Dice ≥ `min`) and that have a `target` value,
   * best first.
   * @param {{ query: string, source: string, target: string, only: string[]|null, min: number, limit: number }} q
   * @returns {{ ns: string, key: string, score: number }[]}
   */
  matches({ query, source, target, only, min, limit }) {
    const grams = [...Trigrams.of(query)].slice(0, MemoryStore.MAX_QUERY_GRAMS);
    if (grams.length === 0 || (only && only.length === 0)) return [];
    const scope = only ? ` AND g.ns IN (${only.map(() => '?').join(', ')})` : '';
    const sql = `SELECT g.ns AS ns, g.key AS key, 2.0 * COUNT(*) / (e.grams + ?) AS score
      FROM tm_grams g JOIN tm_entries e ON e.ns = g.ns AND e.key = g.key AND e.locale = g.locale
      WHERE g.locale = ? AND g.gram IN (${grams.map(() => '?').join(', ')})${scope}
        AND EXISTS (SELECT 1 FROM translations t WHERE t.ns = g.ns AND t.key = g.key AND t.locale = ?)
      GROUP BY g.ns, g.key HAVING score >= ? ORDER BY score DESC, g.ns, g.key LIMIT ?`;
    return /** @type {{ ns: string, key: string, score: number }[]} */ (this.db.prepare(sql).all(grams.length, source, ...grams, ...(only ?? []), target, min, limit));
  }
}
