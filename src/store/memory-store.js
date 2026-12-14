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
   * Fewest grams a value with `size` distinct grams must share with the query to reach Dice `min`:
   * 2s / (a + b) ≥ min and b ≥ s give s ≥ min·a / (2 − min). Used as the candidate pre-filter.
   * @param {number} size query gram count @param {number} min
   */
  static minShared(size, min) {
    return Math.max(1, Math.ceil((min * size) / (2 - min) - 1e-9));
  }

  /**
   * SQL of the candidate query: values of `locale` that share at least `minShared` grams with the
   * query, counted on the `tm_grams` primary key (locale, gram, ...) alone. Exposed for the
   * query-plan test. @param {number} grams @param {number} scoped namespaces in scope (0 = all)
   */
  static candidateSql(grams, scoped) {
    const scope = scoped ? ` AND ns IN (${Array(scoped).fill('?').join(', ')})` : '';
    return `SELECT ns, key, COUNT(*) AS shared FROM tm_grams
      WHERE locale = ? AND gram IN (${Array(grams).fill('?').join(', ')})${scope}
      GROUP BY ns, key HAVING COUNT(*) >= ?`;
  }

  /**
   * Keys whose `source` value is similar to `query` (Dice ≥ `min`) and that have a `target` value,
   * best first. Two steps in one statement: the candidate pre-filter groups the matching gram rows
   * and keeps values sharing enough grams ({@link MemoryStore.minShared}); only those few are joined
   * to their gram count for the exact Dice score and checked for a `target` value.
   * @param {{ query: string, source: string, target: string, only: string[]|null, min: number, limit: number }} q
   * @returns {{ ns: string, key: string, score: number }[]}
   */
  matches({ query, source, target, only, min, limit }) {
    const grams = [...Trigrams.of(query)].slice(0, MemoryStore.MAX_QUERY_GRAMS);
    if (grams.length === 0 || (only && only.length === 0)) return [];
    const sql = `SELECT c.ns AS ns, c.key AS key, 2.0 * c.shared / (e.grams + ?) AS score
      FROM (${MemoryStore.candidateSql(grams.length, only?.length ?? 0)}) c
      JOIN tm_entries e ON e.ns = c.ns AND e.key = c.key AND e.locale = ?
      WHERE 2.0 * c.shared / (e.grams + ?) >= ?
        AND EXISTS (SELECT 1 FROM translations t WHERE t.ns = c.ns AND t.key = c.key AND t.locale = ?)
      ORDER BY score DESC, c.ns, c.key LIMIT ?`;
    const params = [grams.length, source, ...grams, ...(only ?? []), MemoryStore.minShared(grams.length, min), source, grams.length, min, target, limit];
    return /** @type {{ ns: string, key: string, score: number }[]} */ (this.db.prepare(sql).all(...params));
  }
}
