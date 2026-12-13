import { MemoryStore } from './memory-store.js';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').NamespaceRow} NamespaceRow */
/** @typedef {import('../types.js').LocaleRow} LocaleRow */
/** @typedef {import('../types.js').KeyRow} KeyRow */
/** @typedef {import('../types.js').TranslationRow} TranslationRow */
/** @typedef {import('../types.js').HistoryRow} HistoryRow */
/** @typedef {import('../types.js').CommentRow} CommentRow */

/** Persistence for the draft: namespaces, their locales, keys and per-locale values. */
export class ContentStore {
  static NS = 'name, default_locale, description, created_by, created_at, updated_at, draft_updated_at, draft_version, published_version';
  static TR = 'ns, key, locale, value, placeholders, updated_by, updated_at, review, reviewed_by, reviewed_at, review_note, assignee, assigned_by, assigned_at, origin';

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    /** Trigram index kept in step with every value write. */
    this.memory = new MemoryStore(db);
    const N = ContentStore.NS;
    const T = ContentStore.TR;
    this.stmt = {
      insertNs: db.prepare('INSERT INTO namespaces (name, default_locale, description, created_by, created_at, updated_at, draft_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      ns: db.prepare(`SELECT ${N} FROM namespaces WHERE name = ?`),
      allNs: db.prepare(`SELECT ${N} FROM namespaces ORDER BY name`),
      updateNs: db.prepare('UPDATE namespaces SET default_locale = ?, description = ?, updated_at = ? WHERE name = ?'),
      touch: db.prepare('UPDATE namespaces SET draft_updated_at = ?, draft_version = draft_version + 1 WHERE name = ?'),
      markPublished: db.prepare('UPDATE namespaces SET published_version = ? WHERE name = ?'),
      deleteNs: db.prepare('DELETE FROM namespaces WHERE name = ?'),
      insertLocale: db.prepare('INSERT INTO locales (ns, locale, fallback, created_at) VALUES (?, ?, ?, ?)'),
      setFallback: db.prepare('UPDATE locales SET fallback = ? WHERE ns = ? AND locale = ?'),
      locales: db.prepare('SELECT ns, locale, fallback, created_at FROM locales WHERE ns = ? ORDER BY locale'),
      deleteLocale: db.prepare('DELETE FROM locales WHERE ns = ? AND locale = ?'),
      insertKey: db.prepare('INSERT INTO keys (ns, key, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'),
      key: db.prepare('SELECT ns, key, description, created_at, updated_at FROM keys WHERE ns = ? AND key = ?'),
      updateKey: db.prepare('UPDATE keys SET description = ?, updated_at = ? WHERE ns = ? AND key = ?'),
      deleteKey: db.prepare('DELETE FROM keys WHERE ns = ? AND key = ?'),
      keyCount: db.prepare('SELECT COUNT(*) AS n FROM keys WHERE ns = ?'),
      allKeys: db.prepare('SELECT ns, key, description, created_at, updated_at FROM keys WHERE ns = ? ORDER BY key'),
      upsertTr: db.prepare(`INSERT INTO translations (ns, key, locale, value, placeholders, updated_by, updated_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ns, key, locale) DO UPDATE SET value = excluded.value, placeholders = excluded.placeholders, updated_by = excluded.updated_by, updated_at = excluded.updated_at, origin = excluded.origin,
          review = 'pending', reviewed_by = NULL, reviewed_at = NULL, review_note = NULL`),
      assign: db.prepare('UPDATE translations SET assignee = ?, assigned_by = ?, assigned_at = ? WHERE ns = ? AND key = ? AND locale = ?'),
      setReview: db.prepare('UPDATE translations SET review = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE ns = ? AND key = ? AND locale = ?'),
      reviewCounts: db.prepare('SELECT locale, review, COUNT(*) AS n FROM translations WHERE ns = ? GROUP BY locale, review'),
      unapproved: db.prepare("SELECT key, locale, review FROM translations WHERE ns = ? AND review <> 'approved' ORDER BY key, locale"),
      tr: db.prepare(`SELECT ${T} FROM translations WHERE ns = ? AND key = ? AND locale = ?`),
      trOfKey: db.prepare(`SELECT ${T} FROM translations WHERE ns = ? AND key = ? ORDER BY locale`),
      trOfLocale: db.prepare(`SELECT ${T} FROM translations WHERE ns = ? AND locale = ? ORDER BY key`),
      trOfNs: db.prepare(`SELECT ${T} FROM translations WHERE ns = ? ORDER BY key, locale`),
      deleteTr: db.prepare('DELETE FROM translations WHERE ns = ? AND key = ? AND locale = ?'),
      addHistory: db.prepare('INSERT INTO translation_history (ns, key, locale, value, actor, at, reason) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      pruneHistory: db.prepare(`DELETE FROM translation_history WHERE ns = ? AND key = ? AND locale = ? AND id <= (
        SELECT id FROM translation_history WHERE ns = ? AND key = ? AND locale = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`),
      deleteKeyHistory: db.prepare('DELETE FROM translation_history WHERE ns = ? AND key = ?'),
      deleteLocaleHistory: db.prepare('DELETE FROM translation_history WHERE ns = ? AND locale = ?'),
      addComment: db.prepare('INSERT INTO key_comments (ns, key, author, text, media_id, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id'),
      comment: db.prepare('SELECT id, ns, key, author, text, media_id, created_at FROM key_comments WHERE ns = ? AND key = ? AND id = ?'),
      commentCount: db.prepare('SELECT COUNT(*) AS n FROM key_comments WHERE ns = ? AND key = ?'),
      deleteComment: db.prepare('DELETE FROM key_comments WHERE id = ?'),
      deleteKeyComments: db.prepare('DELETE FROM key_comments WHERE ns = ? AND key = ?'),
      // Missing: (key, locale) pairs without a value. Mismatched: values whose placeholder set
      // differs from the default locale's value for the same key.
      missing: db.prepare(`SELECT l.locale AS locale, COUNT(*) AS n FROM keys k JOIN locales l ON l.ns = k.ns
        LEFT JOIN translations t ON t.ns = k.ns AND t.key = k.key AND t.locale = l.locale
        WHERE k.ns = ? AND t.key IS NULL GROUP BY l.locale`),
      mismatched: db.prepare(`SELECT t.key AS key, t.locale AS locale FROM translations t
        JOIN namespaces n ON n.name = t.ns
        JOIN translations d ON d.ns = t.ns AND d.key = t.key AND d.locale = n.default_locale
        WHERE t.ns = ? AND t.locale <> n.default_locale AND t.placeholders <> d.placeholders ORDER BY t.key, t.locale`),
      orphans: db.prepare(`SELECT t.key AS key, t.locale AS locale FROM translations t
        JOIN namespaces n ON n.name = t.ns
        LEFT JOIN translations d ON d.ns = t.ns AND d.key = t.key AND d.locale = n.default_locale
        WHERE t.ns = ? AND t.locale <> n.default_locale AND d.key IS NULL ORDER BY t.key, t.locale`),
    };
  }

  /** @param {Omit<NamespaceRow, 'draft_updated_at'|'draft_version'|'published_version'>} n */
  insertNamespace(n) {
    this.stmt.insertNs.run(n.name, n.default_locale, n.description, n.created_by, n.created_at, n.updated_at, n.updated_at);
  }

  /** @param {string} name @returns {NamespaceRow|undefined} */
  namespace(name) {
    return /** @type {NamespaceRow|undefined} */ (this.stmt.ns.get(name));
  }

  /** @returns {NamespaceRow[]} */
  namespaces() {
    return /** @type {NamespaceRow[]} */ (this.stmt.allNs.all());
  }

  /**
   * One page of namespaces ordered by name, optionally limited to the names a scoped key may reach.
   * @param {{ after?: string, limit: number, only: string[]|null }} q
   * @returns {NamespaceRow[]}
   */
  namespacesPage({ after, limit, only }) {
    if (only && only.length === 0) return [];
    const where = ['1 = 1'];
    /** @type {(string|number)[]} */
    const args = [];
    if (after) { where.push('name > ?'); args.push(after); }
    if (only) { where.push(`name IN (${only.map(() => '?').join(', ')})`); args.push(...only); }
    args.push(limit);
    return /** @type {NamespaceRow[]} */ (this.db.prepare(`SELECT ${ContentStore.NS} FROM namespaces WHERE ${where.join(' AND ')} ORDER BY name LIMIT ?`).all(...args));
  }

  /** @param {string} name @param {{ defaultLocale: string, description: string }} v @param {number} now */
  updateNamespace(name, { defaultLocale, description }, now) {
    this.stmt.updateNs.run(defaultLocale, description, now, name);
  }

  /** Mark the draft as changed. @param {string} name @param {number} now */
  touch(name, now) {
    this.stmt.touch.run(now, name);
  }

  /** Record which draft version the latest release holds; null = it holds something else. @param {string} name @param {number|null} version */
  markPublished(name, version) {
    this.stmt.markPublished.run(version, name);
  }

  /** @param {string} name */
  deleteNamespace(name) {
    return Number(this.stmt.deleteNs.run(name).changes) > 0;
  }

  /** @param {string} ns @param {string} locale @param {string|null} fallback @param {number} now */
  insertLocale(ns, locale, fallback, now) {
    this.stmt.insertLocale.run(ns, locale, fallback, now);
  }

  /** @param {string} ns @param {string} locale @param {string|null} fallback */
  setFallback(ns, locale, fallback) {
    this.stmt.setFallback.run(fallback, ns, locale);
  }

  /** @param {string} ns @returns {LocaleRow[]} */
  locales(ns) {
    return /** @type {LocaleRow[]} */ (this.stmt.locales.all(ns));
  }

  /** @param {string} ns @param {string} locale */
  deleteLocale(ns, locale) {
    this.stmt.deleteLocale.run(ns, locale);
  }

  /** @param {string} ns @param {string} key @param {string} description @param {number} now */
  insertKey(ns, key, description, now) {
    this.stmt.insertKey.run(ns, key, description, now, now);
  }

  /** @param {string} ns @param {string} key @returns {KeyRow|undefined} */
  key(ns, key) {
    return /** @type {KeyRow|undefined} */ (this.stmt.key.get(ns, key));
  }

  /** @param {string} ns @param {string} key @param {string} description @param {number} now */
  updateKey(ns, key, description, now) {
    this.stmt.updateKey.run(description, now, ns, key);
  }

  /** @param {string} ns @param {string} key */
  deleteKey(ns, key) {
    return Number(this.stmt.deleteKey.run(ns, key).changes) > 0;
  }

  /** @param {string} ns */
  keyCount(ns) {
    return Number(/** @type {{ n: number }} */ (this.stmt.keyCount.get(ns)).n);
  }

  /** @param {string} ns @returns {KeyRow[]} */
  allKeys(ns) {
    return /** @type {KeyRow[]} */ (this.stmt.allKeys.all(ns));
  }

  /**
   * One page of keys ordered by key, optionally filtered by substring or by a locale without a value.
   * @param {string} ns
   * @param {{ q?: string, missing?: string, review?: string, reviewLocale?: string, after?: string, limit: number }} f
   * @returns {KeyRow[]}
   */
  listKeys(ns, { q, missing, review, reviewLocale, after, limit }) {
    const where = ['k.ns = ?'];
    /** @type {(string|number)[]} */
    const args = [ns];
    if (q) {
      where.push("(k.key LIKE ? ESCAPE '\\' OR k.description LIKE ? ESCAPE '\\')");
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like);
    }
    if (missing) {
      where.push('NOT EXISTS (SELECT 1 FROM translations t WHERE t.ns = k.ns AND t.key = k.key AND t.locale = ?)');
      args.push(missing);
    }
    if (review) {
      where.push(`EXISTS (SELECT 1 FROM translations t WHERE t.ns = k.ns AND t.key = k.key AND t.review = ?${reviewLocale ? ' AND t.locale = ?' : ''})`);
      args.push(review, ...(reviewLocale ? [reviewLocale] : []));
    }
    if (after) {
      where.push('k.key > ?');
      args.push(after);
    }
    args.push(limit);
    return /** @type {KeyRow[]} */ (this.db.prepare(`SELECT k.ns, k.key, k.description, k.created_at, k.updated_at FROM keys k WHERE ${where.join(' AND ')} ORDER BY k.key LIMIT ?`).all(...args));
  }

  /**
   * Insert or change a value; a change resets its review to pending. `origin` defaults to `human`.
   * @param {Omit<TranslationRow, 'review'|'reviewed_by'|'reviewed_at'|'review_note'|'assignee'|'assigned_by'|'assigned_at'|'origin'> & { origin?: 'human'|'mt' }} t
   */
  upsertTranslation(t) {
    this.stmt.upsertTr.run(t.ns, t.key, t.locale, t.value, t.placeholders, t.updated_by, t.updated_at, t.origin ?? 'human');
    this.memory.index(t.ns, t.key, t.locale, t.value);
  }

  /** @param {string} ns @param {string} key @param {string} locale @returns {TranslationRow|undefined} */
  translation(ns, key, locale) {
    return /** @type {TranslationRow|undefined} */ (this.stmt.tr.get(ns, key, locale));
  }

  /** @param {string} ns @param {string} key @returns {TranslationRow[]} */
  translationsOfKey(ns, key) {
    return /** @type {TranslationRow[]} */ (this.stmt.trOfKey.all(ns, key));
  }

  /** @param {string} ns @param {string} locale @returns {TranslationRow[]} */
  translationsOfLocale(ns, locale) {
    return /** @type {TranslationRow[]} */ (this.stmt.trOfLocale.all(ns, locale));
  }

  /** @param {string} ns @returns {TranslationRow[]} */
  translationsOfNamespace(ns) {
    return /** @type {TranslationRow[]} */ (this.stmt.trOfNs.all(ns));
  }

  /** @param {string} ns @param {string} key @param {string} locale */
  deleteTranslation(ns, key, locale) {
    return Number(this.stmt.deleteTr.run(ns, key, locale).changes) > 0;
  }

  /**
   * Append one entry to a value's history and drop the entries beyond the newest `keep`.
   * @param {Omit<HistoryRow, 'id'>} h @param {number} keep
   */
  addHistory(h, keep) {
    this.stmt.addHistory.run(h.ns, h.key, h.locale, h.value, h.actor, h.at, h.reason);
    this.stmt.pruneHistory.run(h.ns, h.key, h.locale, h.ns, h.key, h.locale, keep);
  }

  /**
   * One page of a key's history, newest first.
   * @param {string} ns @param {string} key
   * @param {{ locale?: string, before?: number, limit: number }} q
   * @returns {HistoryRow[]}
   */
  history(ns, key, { locale, before, limit }) {
    const where = ['ns = ?', 'key = ?'];
    /** @type {(string|number)[]} */
    const args = [ns, key];
    if (locale) { where.push('locale = ?'); args.push(locale); }
    if (before !== undefined) { where.push('id < ?'); args.push(before); }
    args.push(limit);
    return /** @type {HistoryRow[]} */ (this.db.prepare(`SELECT id, ns, key, locale, value, actor, at, reason FROM translation_history WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args));
  }

  /** @param {string} ns @param {string} key */
  deleteKeyHistory(ns, key) {
    this.stmt.deleteKeyHistory.run(ns, key);
  }

  /** @param {string} ns @param {string} locale */
  deleteLocaleHistory(ns, locale) {
    this.stmt.deleteLocaleHistory.run(ns, locale);
  }

  /** @param {Omit<CommentRow, 'id'>} c @returns {number} the new id */
  addComment(c) {
    return Number(/** @type {{ id: number }} */ (this.stmt.addComment.get(c.ns, c.key, c.author, c.text, c.media_id, c.created_at)).id);
  }

  /** @param {string} ns @param {string} key @param {number} id @returns {CommentRow|undefined} */
  comment(ns, key, id) {
    return /** @type {CommentRow|undefined} */ (this.stmt.comment.get(ns, key, id));
  }

  /** @param {string} ns @param {string} key */
  commentCount(ns, key) {
    return Number(/** @type {{ n: number }} */ (this.stmt.commentCount.get(ns, key)).n);
  }

  /** One page of a key's comments, newest first. @param {string} ns @param {string} key @param {{ before?: number, limit: number }} q @returns {CommentRow[]} */
  comments(ns, key, { before = Number.MAX_SAFE_INTEGER, limit }) {
    return /** @type {CommentRow[]} */ (this.db.prepare('SELECT id, ns, key, author, text, media_id, created_at FROM key_comments WHERE ns = ? AND key = ? AND id < ? ORDER BY id DESC LIMIT ?').all(ns, key, before, limit));
  }

  /** @param {number} id */
  deleteComment(id) {
    this.stmt.deleteComment.run(id);
  }

  /** @param {string} ns @param {string} key */
  deleteKeyComments(ns, key) {
    this.stmt.deleteKeyComments.run(ns, key);
  }

  /** @param {string} ns @param {string} key @param {string} locale @param {{ review: 'approved'|'rejected', by: string, at: number, note: string|null }} r */
  setReview(ns, key, locale, r) {
    this.stmt.setReview.run(r.review, r.by, r.at, r.note, ns, key, locale);
  }

  /** @param {string} ns @param {string} key @param {string} locale @param {{ assignee: string|null, by: string, at: number }} a */
  assign(ns, key, locale, a) {
    this.stmt.assign.run(a.assignee, a.assignee === null ? null : a.by, a.assignee === null ? null : a.at, ns, key, locale);
  }

  /**
   * Values across namespaces in review order (namespace, key, locale), filtered by assignee, state and namespaces.
   * @param {{ assignee?: string, state?: string, namespace?: string, only: string[]|null, after?: { ns: string, key: string, locale: string }, limit: number }} q
   * @returns {TranslationRow[]}
   */
  reviews({ assignee, state, namespace, only, after, limit }) {
    if (only && only.length === 0) return [];
    const where = ['1 = 1'];
    /** @type {(string|number)[]} */
    const args = [];
    if (assignee) { where.push('assignee = ?'); args.push(assignee); }
    if (state) { where.push('review = ?'); args.push(state); }
    if (namespace) { where.push('ns = ?'); args.push(namespace); }
    if (only) { where.push(`ns IN (${only.map(() => '?').join(', ')})`); args.push(...only); }
    if (after) { where.push('(ns, key, locale) > (?, ?, ?)'); args.push(after.ns, after.key, after.locale); }
    args.push(limit);
    return /** @type {TranslationRow[]} */ (this.db.prepare(`SELECT ${ContentStore.TR} FROM translations WHERE ${where.join(' AND ')} ORDER BY ns, key, locale LIMIT ?`).all(...args));
  }

  /** @param {string} ns @returns {Record<string, { pending: number, approved: number, rejected: number }>} by locale */
  reviewCounts(ns) {
    /** @type {Record<string, { pending: number, approved: number, rejected: number }>} */
    const out = {};
    for (const r of /** @type {{ locale: string, review: 'pending'|'approved'|'rejected', n: number }[]} */ (this.stmt.reviewCounts.all(ns))) (out[r.locale] ??= { pending: 0, approved: 0, rejected: 0 })[r.review] = Number(r.n);
    return out;
  }

  /** Values not approved yet. @param {string} ns @returns {{ key: string, locale: string, review: string }[]} */
  unapproved(ns) {
    return /** @type {{ key: string, locale: string, review: string }[]} */ (this.stmt.unapproved.all(ns));
  }

  /** @param {string} ns @returns {Map<string, number>} locale -> keys without a value */
  missing(ns) {
    return new Map(/** @type {{ locale: string, n: number }[]} */ (this.stmt.missing.all(ns)).map((r) => [r.locale, Number(r.n)]));
  }

  /** @param {string} ns @returns {{ key: string, locale: string }[]} */
  mismatched(ns) {
    return /** @type {{ key: string, locale: string }[]} */ (this.stmt.mismatched.all(ns));
  }

  /** Values in other locales whose key has no default-locale value. @param {string} ns @returns {{ key: string, locale: string }[]} */
  orphans(ns) {
    return /** @type {{ key: string, locale: string }[]} */ (this.stmt.orphans.all(ns));
  }
}
