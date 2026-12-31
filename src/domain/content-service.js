import { createHash } from 'node:crypto';
import { ContentError } from './errors.js';
import { KeyPaths, Locales, Placeholders } from './rules.js';

/** @typedef {import('../store/content-store.js').ContentStore} ContentStore */
/** @typedef {import('../store/release-store.js').ReleaseStore} ReleaseStore */
/** @typedef {import('../types.js').NamespaceRow} NamespaceRow */
/** @typedef {import('../types.js').ReleaseContent} ReleaseContent */
/** @typedef {import('../types.js').ImportReport} ImportReport */
/** @typedef {import('../types.js').Limits} Limits */
/** @typedef {import('../types.js').HistoryReason} HistoryReason */
/** @typedef {'added'|'updated'|'unchanged'|{ code: 'INVALID_VALUE'|'INVALID_MESSAGE'|'DEFAULT_REQUIRED'|'PLACEHOLDER_MISMATCH', reason: string }} SetResult */

/**
 * Draft editing, validation, publishing and bundle resolution. Every write runs in one
 * transaction; the draft never holds a value whose placeholders differ from the default locale's
 * at write time, and publishing refuses a draft that drifted (default value changed later).
 */
export class ContentService {
  static NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
  static BUNDLE_CACHE_MAX = 1_000;
  static REPORT_MAX = 100;
  static COMMENTS_PER_KEY = 1_000;
  static DIFF_MAX = 10_000;
  /** Translation memory: minimum Dice similarity and most suggestions per query. */
  static TM_MIN_SCORE = 0.5;
  static TM_MAX = 10;
  static COMMENT_MAX = 2_000;

  /**
   * @param {object} deps
   * @param {import('../db.js').Database} deps.db
   * @param {ContentStore} deps.content
   * @param {ReleaseStore} deps.releases
   * @param {Limits} deps.limits
   * @param {() => number} [deps.clock]
   * @param {{ publish: (type: string, data?: unknown) => boolean }} [deps.publisher]
   */
  constructor({ db, content, releases, limits, clock = Date.now, publisher }) {
    this.db = db;
    this.content = content;
    this.releases = releases;
    this.limits = limits;
    this.clock = clock;
    this.publisher = publisher ?? { publish: () => false };
    /** Serialized bundle bodies by namespace, release and locale. @type {Map<string, { body: string, etag: string }>} */
    this.bundleCache = new Map();
    /** Locales of each namespace's newest release, so that asking for another one does not parse it. @type {Map<string, { number: number, locales: Set<string> }>} */
    this.releaseLocales = new Map();
    /** Process-local bundle request counters by namespace and outcome. @type {Map<string, { ok: number, notModified: number }>} */
    this.bundleRequests = new Map();
  }

  // ---- namespaces

  /** @param {string} name @returns {NamespaceRow} */
  namespace(name) {
    const row = this.content.namespace(name);
    if (!row) throw new ContentError('NAMESPACE_NOT_FOUND', `namespace "${name}" does not exist`);
    return row;
  }

  /**
   * @param {{ name: string, defaultLocale: string, description?: string, locales?: { locale: string, fallback?: string|null }[] }} input
   * @param {string} actor
   */
  createNamespace(input, actor) {
    const name = input.name;
    if (!ContentService.NAME_PATTERN.test(name)) throw new ContentError('INVALID_VALUE', 'namespace name must match [a-z][a-z0-9-]{0,63}');
    const defaultLocale = Locales.canonical(input.defaultLocale);
    const extra = (input.locales ?? []).map((l) => ({ locale: Locales.canonical(l.locale), fallback: l.fallback ? Locales.canonical(l.fallback) : null }));
    return this.db.transaction(() => {
      if (this.content.namespace(name)) throw new ContentError('NAMESPACE_EXISTS', `namespace "${name}" already exists`);
      const now = this.clock();
      this.content.insertNamespace({ name, default_locale: defaultLocale, description: input.description ?? '', created_by: actor, created_at: now, updated_at: now });
      this.content.insertLocale(name, defaultLocale, null, now);
      // Insert every locale first so fallbacks may point at locales listed later.
      for (const l of extra) if (l.locale !== defaultLocale) this.#addLocale(name, l.locale, now);
      for (const l of extra) if (l.locale !== defaultLocale || l.fallback) this.#setFallback(name, l.locale, l.fallback);
      return this.namespace(name);
    });
  }

  /**
   * Change the description or the default locale. Switching the default re-checks every value against
   * the new default right away: values whose placeholders differ from it, or whose key has no value in
   * it, are returned (they would block the next publish) instead of surfacing only at publish time.
   * @param {string} name @param {{ description?: string, defaultLocale?: string }} patch @param {string} _actor
   * @returns {{ row: NamespaceRow, mismatched: { key: string, locale: string, reason: string }[], mismatchedCount: number }}
   */
  updateNamespace(name, patch, _actor) {
    return this.db.transaction(() => {
      const ns = this.namespace(name);
      const now = this.clock();
      let defaultLocale = ns.default_locale;
      if (patch.defaultLocale !== undefined) {
        defaultLocale = Locales.canonical(patch.defaultLocale);
        this.#locale(name, defaultLocale);
        if (defaultLocale !== ns.default_locale) {
          // The default ends every chain, so it has no fallback of its own.
          this.content.setFallback(name, defaultLocale, null);
          this.content.touch(name, now);
        }
      }
      this.content.updateNamespace(name, { defaultLocale, description: patch.description ?? ns.description }, now);
      const problems = defaultLocale === ns.default_locale ? [] : this.#drift(name, defaultLocale);
      return { row: this.namespace(name), mismatched: problems.slice(0, ContentService.REPORT_MAX), mismatchedCount: problems.length };
    });
  }

  /** Values that block publishing because of the default locale: placeholder drift or no default value. @param {string} ns @param {string} defaultLocale */
  #drift(ns, defaultLocale) {
    return [
      ...this.content.mismatched(ns).map((p) => ({ ...p, reason: 'placeholders differ from the default locale' })),
      ...this.content.orphans(ns).map((p) => ({ ...p, reason: `no ${defaultLocale} value` })),
    ];
  }

  /** @param {string} name */
  deleteNamespace(name) {
    this.namespace(name);
    this.content.deleteNamespace(name);
    for (const k of this.bundleCache.keys()) if (k.startsWith(`${name}\u0000`)) this.bundleCache.delete(k);
    this.releaseLocales.delete(name);
    this.bundleRequests.delete(name);
  }

  /** Counts for one namespace, as shown in lists and stats. @param {NamespaceRow} ns */
  summary(ns) {
    const { keys, blocked } = this.content.totals(ns.name);
    const counts = this.content.counts(ns.name).map((c) => ({ ...c, values: c.pending + c.approved + c.rejected }));
    return {
      locales: this.content.locales(ns.name),
      keys,
      /** Locale to keys without a value; locales that miss nothing are left out. */
      missing: new Map(counts.filter((c) => c.values < keys).map((c) => [c.locale, keys - c.values])),
      mismatched: blocked,
      latest: this.releases.latest(ns.name) ?? null,
      unpublishedChanges: ns.published_version === null || ns.published_version !== ns.draft_version,
      /** Values by review state; locales without a value are left out. @type {Record<string, { pending: number, approved: number, rejected: number }>} */
      review: Object.fromEntries(counts.filter((c) => c.values > 0).map(({ locale, pending, approved, rejected }) => [locale, { pending, approved, rejected }])),
    };
  }

  // ---- locales

  /**
   * Add a locale or change its fallback.
   * @param {string} ns
   * @param {string} rawLocale
   * @param {{ fallback?: string|null }} input
   * @returns {{ created: boolean, locale: string }}
   */
  setLocale(ns, rawLocale, input, _actor = '') {
    const locale = Locales.canonical(rawLocale);
    const fallback = input.fallback ? Locales.canonical(input.fallback) : null;
    return this.db.transaction(() => {
      this.namespace(ns);
      const now = this.clock();
      const created = !this.content.locales(ns).some((l) => l.locale === locale);
      if (created) this.#addLocale(ns, locale, now);
      this.#setFallback(ns, locale, fallback);
      this.content.touch(ns, now);
      return { created, locale };
    });
  }

  /** @param {string} ns @param {string} rawLocale */
  deleteLocale(ns, rawLocale) {
    const locale = Locales.canonical(rawLocale);
    this.db.transaction(() => {
      const row = this.namespace(ns);
      this.#locale(ns, locale);
      if (row.default_locale === locale) throw new ContentError('LOCALE_IN_USE', `"${locale}" is the default locale of "${ns}"; make another locale the default first`);
      const dependents = this.content.locales(ns).filter((l) => l.fallback === locale).map((l) => l.locale);
      if (dependents.length) throw new ContentError('LOCALE_IN_USE', `"${locale}" is the fallback of ${dependents.join(', ')}`, { dependents });
      this.content.deleteLocale(ns, locale);
      this.content.deleteLocaleHistory(ns, locale);
      this.content.touch(ns, this.clock());
    });
  }

  /** Canonical tag of a locale configured in `ns`. @param {string} ns @param {string} raw */
  localeOf(ns, raw) {
    return this.#locale(ns, Locales.canonical(raw)).locale;
  }

  /** @param {string} ns @param {string} locale */
  #locale(ns, locale) {
    const row = this.content.locales(ns).find((l) => l.locale === locale);
    if (!row) throw new ContentError('LOCALE_NOT_FOUND', `locale "${locale}" is not configured in "${ns}"`);
    return row;
  }

  /** @param {string} ns @param {string} locale @param {number} now */
  #addLocale(ns, locale, now) {
    const existing = this.content.locales(ns);
    if (existing.some((l) => l.locale === locale)) return;
    if (existing.length >= this.limits.maxLocalesPerNamespace) throw new ContentError('LIMIT_EXCEEDED', `a namespace holds at most ${this.limits.maxLocalesPerNamespace} locales`);
    this.content.insertLocale(ns, locale, null, now);
  }

  /** @param {string} ns @param {string} locale @param {string|null} fallback */
  #setFallback(ns, locale, fallback) {
    const row = this.namespace(ns);
    if (fallback !== null) {
      if (locale === row.default_locale) throw new ContentError('INVALID_FALLBACK', 'the default locale ends every chain and has no fallback');
      if (fallback === locale) throw new ContentError('INVALID_FALLBACK', 'a locale cannot fall back to itself');
      const map = new Map(this.content.locales(ns).map((l) => [l.locale, l.fallback]));
      if (!map.has(fallback)) throw new ContentError('INVALID_FALLBACK', `fallback "${fallback}" is not configured in "${ns}"`);
      for (let cur = /** @type {string|null|undefined} */ (fallback); cur; cur = map.get(cur)) {
        if (cur === locale) throw new ContentError('INVALID_FALLBACK', `"${locale}" -> "${fallback}" would create a cycle`);
      }
    }
    this.content.setFallback(ns, locale, fallback);
  }

  // ---- keys and values

  /** @param {string} ns @param {string} key */
  key(ns, key) {
    this.namespace(ns);
    const row = this.content.key(ns, key);
    if (!row) throw new ContentError('KEY_NOT_FOUND', `key "${key}" does not exist in "${ns}"`);
    return row;
  }

  /**
   * Create or update a key. `values` is merged: a string sets that locale, `null` removes it.
   * @param {string} ns
   * @param {string} key
   * @param {{ description?: string, values?: Record<string, string|null> }} input
   * @param {string} actor
   * @returns {{ created: boolean, mismatched: string[] }} `mismatched`: locales whose value no longer matches the default's placeholders.
   */
  upsertKey(ns, key, input, actor) {
    if (!KeyPaths.valid(key)) throw new ContentError('INVALID_VALUE', 'key must match [a-z0-9][a-z0-9._-]{0,127}');
    /** @type {[string, string|null][]} */
    const values = Object.entries(input.values ?? {}).map(([l, v]) => [Locales.canonical(l), v]);
    if (new Set(values.map(([l]) => l)).size !== values.length) throw new ContentError('INVALID_VALUE', 'values name the same locale twice');
    return this.db.transaction(() => {
      const row = this.namespace(ns);
      const now = this.clock();
      const existing = this.content.key(ns, key);
      if (!existing) {
        if (this.content.keyCount(ns) >= this.limits.maxKeysPerNamespace) throw new ContentError('LIMIT_EXCEEDED', `a namespace holds at most ${this.limits.maxKeysPerNamespace} keys`);
        this.content.insertKey(ns, key, input.description ?? '', now);
      }
      let changed = !existing;
      if (existing && input.description !== undefined && input.description !== existing.description) {
        this.content.updateKey(ns, key, input.description, now);
        changed = true;
      }
      const configured = new Set(this.content.locales(ns).map((l) => l.locale));
      // The default goes before the values set with it, which are checked against it, and after the ones
      // removed with it, which it cannot leave behind.
      const turn = (/** @type {[string, string|null]} */ [locale, value]) => (locale === row.default_locale ? 1 : value === null ? 0 : 2);
      values.sort((a, b) => turn(a) - turn(b));
      for (const [locale, value] of values) {
        if (!configured.has(locale)) throw new ContentError('LOCALE_NOT_FOUND', `locale "${locale}" is not configured in "${ns}"`);
        if (value === null) changed = this.#removeValue(row, key, locale, actor, now) || changed;
        else changed = this.#check(this.#setValue(row, key, locale, value, actor, now, 'edit')) !== 'unchanged' || changed;
      }
      if (changed) this.content.touch(ns, now);
      const def = this.content.translation(ns, key, row.default_locale);
      const mismatched = def ? this.content.translationsOfKey(ns, key).filter((t) => t.locale !== row.default_locale && t.placeholders !== def.placeholders).map((t) => t.locale) : [];
      return { created: !existing, mismatched };
    });
  }

  /** @param {string} ns @param {string} key */
  deleteKey(ns, key) {
    this.key(ns, key);
    this.db.transaction(() => {
      this.content.deleteKey(ns, key);
      this.content.deleteKeyHistory(ns, key);
      this.content.deleteKeyComments(ns, key);
      this.content.touch(ns, this.clock());
    });
  }

  /**
   * Validate and store one value; returns why it was refused instead of throwing so import can
   * report and continue.
   * @param {NamespaceRow} ns
   * @param {string} key
   * @param {string} locale
   * @param {unknown} value
   * @param {string} actor
   * @param {number} now
   * @param {HistoryReason} reason  Recorded in the value's history when it changes; `mt` also marks the value's origin.
   * @returns {SetResult}
   */
  #setValue(ns, key, locale, value, actor, now, reason) {
    if (typeof value !== 'string') return { code: 'INVALID_VALUE', reason: 'value must be a string' };
    if (value.length > this.limits.maxValueLength) return { code: 'INVALID_VALUE', reason: `value is longer than ${this.limits.maxValueLength} characters` };
    let placeholders;
    try {
      placeholders = Placeholders.of(value, locale);
    } catch (err) {
      if (err instanceof ContentError) return { code: 'INVALID_MESSAGE', reason: err.message };
      throw err;
    }
    if (locale !== ns.default_locale) {
      const def = this.content.translation(ns.name, key, ns.default_locale);
      if (!def) return { code: 'DEFAULT_REQUIRED', reason: `set the ${ns.default_locale} value first` };
      if (def.placeholders !== placeholders) return { code: 'PLACEHOLDER_MISMATCH', reason: `placeholders {${Placeholders.list(placeholders).join('}, {')}} must be {${Placeholders.list(def.placeholders).join('}, {')}} as in ${ns.default_locale}`.replace(/\{\}/g, 'none') };
    }
    const current = this.content.translation(ns.name, key, locale);
    if (current?.value === value) return 'unchanged';
    this.content.upsertTranslation({ ns: ns.name, key, locale, value, placeholders, updated_by: actor, updated_at: now, origin: reason === 'mt' ? 'mt' : 'human' });
    this.#history(ns.name, key, locale, value, actor, now, reason);
    return current ? 'updated' : 'added';
  }

  /** @param {SetResult} result @returns {'added'|'updated'|'unchanged'} */
  #check(result) {
    if (typeof result === 'object') throw new ContentError(result.code, result.reason);
    return result;
  }

  /** @param {NamespaceRow} ns @param {string} key @param {string} locale @param {string} actor @param {number} now @param {HistoryReason} [reason] */
  #removeValue(ns, key, locale, actor, now, reason = 'remove') {
    if (locale === ns.default_locale) {
      const others = this.content.translationsOfKey(ns.name, key).filter((t) => t.locale !== locale);
      if (others.length) throw new ContentError('DEFAULT_REQUIRED', `remove the ${others.map((t) => t.locale).join(', ')} values before the ${locale} value`);
    }
    const removed = this.content.deleteTranslation(ns.name, key, locale);
    if (removed) this.#history(ns.name, key, locale, null, actor, now, reason);
    return removed;
  }

  /** @param {string} ns @param {string} key @param {string} locale @param {string|null} value @param {string} actor @param {number} at @param {HistoryReason} reason */
  #history(ns, key, locale, value, actor, at, reason) {
    this.content.addHistory({ ns, key, locale, value, actor, at, reason }, this.limits.historyKeep);
  }

  // ---- comments

  /**
   * Add a comment to a key. `mediaId` names a screenshot in atc-media; it is stored as given and never fetched.
   * @param {string} ns @param {string} key @param {{ text: string, mediaId?: string }} input @param {string} actor
   * @returns {import('../types.js').CommentRow}
   */
  addComment(ns, key, input, actor) {
    const text = input.text.trim();
    if (!text) throw new ContentError('INVALID_VALUE', 'comment text must not be empty');
    if (text.length > ContentService.COMMENT_MAX) throw new ContentError('INVALID_VALUE', `comment text is longer than ${ContentService.COMMENT_MAX} characters`);
    return this.db.transaction(() => {
      this.key(ns, key);
      if (this.content.commentCount(ns, key) >= ContentService.COMMENTS_PER_KEY) throw new ContentError('LIMIT_EXCEEDED', `a key holds at most ${ContentService.COMMENTS_PER_KEY} comments; delete old ones first`);
      const row = { ns, key, author: actor, text, media_id: input.mediaId ?? null, created_at: this.clock() };
      return { id: this.content.addComment(row), ...row };
    });
  }

  /** @param {string} ns @param {string} key @param {{ before?: number, limit: number }} q */
  comments(ns, key, q) {
    this.key(ns, key);
    return this.content.comments(ns, key, q);
  }

  /**
   * Delete a comment: its author may, and so may an admin key.
   * @param {string} ns @param {string} key @param {number} id @param {string} actor @param {boolean} admin
   */
  deleteComment(ns, key, id, actor, admin) {
    this.db.transaction(() => {
      this.key(ns, key);
      const row = this.content.comment(ns, key, id);
      if (!row) throw new ContentError('COMMENT_NOT_FOUND', `comment ${id} does not exist on "${key}"`);
      if (row.author !== actor && !admin) throw new ContentError('FORBIDDEN', 'only the author of a comment or an admin key may delete it');
      this.content.deleteComment(id);
    });
  }

  // ---- machine translation

  /**
   * What a machine translation request sends: the key's default-locale value as source. Refuses a
   * target that is the default, not configured, or (without `overwrite`) already has a value.
   * @param {string} ns @param {string} key @param {string} rawTarget @param {boolean} overwrite
   */
  mtRequest(ns, key, rawTarget, overwrite) {
    const row = this.namespace(ns);
    this.key(ns, key);
    const target = this.localeOf(ns, rawTarget);
    if (target === row.default_locale) throw new ContentError('INVALID_VALUE', `${target} is the default locale, the source of machine translation`);
    const source = this.content.translation(ns, key, row.default_locale);
    if (!source) throw new ContentError('DEFAULT_REQUIRED', `set the ${row.default_locale} value first`);
    if (!overwrite && this.content.translation(ns, key, target)) throw new ContentError('TRANSLATION_EXISTS', `"${key}" already has a ${target} value; send overwrite: true to replace it`);
    return { source: source.value, sourceLocale: row.default_locale, targetLocale: target };
  }

  /**
   * Store a machine translation as a `pending` value with origin `mt`, under the same checks as any
   * write (ICU structure, the default's placeholders). The default value or the target may have changed
   * during the call: the checks run again here, in one transaction. A suggestion that fails them is
   * `502 MT_FAILED` with the reason; nothing is stored.
   * @param {string} ns @param {string} key @param {{ source: string, targetLocale: string }} request
   * @param {string} translation @param {string} actor @param {boolean} overwrite
   * @returns {{ result: 'added'|'updated'|'unchanged' }}
   */
  storeMt(ns, key, request, translation, actor, overwrite) {
    return this.db.transaction(() => {
      const row = this.namespace(ns);
      this.key(ns, key);
      const now = this.clock();
      const current = this.content.translation(ns, key, row.default_locale);
      if (current?.value !== request.source) throw new ContentError('MT_FAILED', 'the source value changed during machine translation; request it again', { reason: 'SOURCE_CHANGED' });
      if (!overwrite && this.content.translation(ns, key, request.targetLocale)) throw new ContentError('TRANSLATION_EXISTS', `"${key}" already has a ${request.targetLocale} value; send overwrite: true to replace it`);
      const result = this.#setValue(row, key, request.targetLocale, translation, actor, now, 'mt');
      if (typeof result === 'object') throw new ContentError('MT_FAILED', `the machine translation was refused: ${result.reason}`, { reason: result.code });
      if (result !== 'unchanged') this.content.touch(ns, now);
      return { result };
    });
  }

  // ---- translation memory

  /**
   * Fuzzy matches for `query` among existing `source` values across namespaces, each with the same
   * key's `target` value: suggestions only, nothing is written.
   * @param {{ query: string, source: string, target: string, limit: number, only: string[]|null }} q
   */
  suggest({ query, source: rawSource, target: rawTarget, limit, only }) {
    const source = Locales.canonical(rawSource);
    const target = Locales.canonical(rawTarget);
    if (source === target) throw new ContentError('INVALID_VALUE', 'source and target must be different locales');
    const hits = this.content.memory.matches({ query, source, target, only, min: ContentService.TM_MIN_SCORE, limit: Math.min(limit, ContentService.TM_MAX) });
    return hits.flatMap((h) => {
      const s = this.content.translation(h.ns, h.key, source);
      const t = this.content.translation(h.ns, h.key, target);
      if (!s || !t) return [];
      return [{ namespace: h.ns, key: h.key, score: Math.round(Number(h.score) * 1000) / 1000, source: s.value, target: t.value, targetReview: t.review }];
    });
  }

  // ---- history

  /**
   * One page of a key's value history, newest first.
   * @param {string} ns @param {string} key
   * @param {{ locale?: string, before?: number, limit: number }} q
   */
  history(ns, key, { locale, before, limit }) {
    this.key(ns, key);
    return this.content.history(ns, key, { locale: locale === undefined ? undefined : this.localeOf(ns, locale), before, limit });
  }

  // ---- review

  /**
   * Approve or reject values. Each item is checked on its own; the editor of a value cannot review
   * it (four eyes), and a value changed since the reviewer looked at it (`value` given and different)
   * is skipped.
   * @param {string} ns
   * @param {{ items: { key: string, locale: string, value?: string }[], decision: 'approve'|'reject', note?: string }} input
   * @param {string} actor
   * @returns {{ updated: number, skipped: { key: string, locale: string, code: string, reason: string }[] }}
   */
  review(ns, input, actor) {
    return this.db.transaction(() => {
      this.namespace(ns);
      const now = this.clock();
      const review = input.decision === 'approve' ? 'approved' : 'rejected';
      /** @type {{ key: string, locale: string, code: string, reason: string }[]} */
      const skipped = [];
      let updated = 0;
      for (const item of input.items) {
        let locale;
        try { locale = Locales.canonical(item.locale); } catch { skipped.push({ key: item.key, locale: item.locale, code: 'INVALID_LOCALE', reason: 'not a supported locale tag' }); continue; }
        const t = this.content.translation(ns, item.key, locale);
        if (!t) { skipped.push({ key: item.key, locale, code: 'NOT_FOUND', reason: 'no value to review' }); continue; }
        if (t.updated_by === actor) { skipped.push({ key: item.key, locale, code: 'SELF_REVIEW', reason: `${actor} wrote this value; someone else must review it` }); continue; }
        if (item.value !== undefined && item.value !== t.value) { skipped.push({ key: item.key, locale, code: 'CHANGED', reason: 'the value changed since it was read; review it again' }); continue; }
        this.content.setReview(ns, item.key, locale, { review, by: actor, at: now, note: input.note ?? null });
        updated++;
      }
      return { updated, skipped };
    });
  }

  /**
   * Ask someone to review one value (`assignee: null` clears it). The value's last writer cannot be
   * assigned: they could never approve it.
   * @param {string} ns @param {string} id `<key>:<locale>` @param {string|null} assignee @param {string} actor
   */
  assignReview(ns, id, assignee, actor) {
    const { key, locale: raw } = ContentService.reviewId(id);
    return this.db.transaction(() => {
      this.namespace(ns);
      let locale;
      try { locale = Locales.canonical(raw); } catch { throw new ContentError('REVIEW_NOT_FOUND', `review "${id}" does not exist in "${ns}"`); }
      const t = this.content.translation(ns, key, locale);
      if (!t) throw new ContentError('REVIEW_NOT_FOUND', `review "${id}" does not exist in "${ns}"`);
      if (assignee !== null && assignee === t.updated_by) throw new ContentError('INVALID_VALUE', `${assignee} wrote this value and cannot review it; assign someone else`);
      this.content.assign(ns, key, locale, { assignee, by: actor, at: this.clock() });
      return /** @type {import('../types.js').TranslationRow} */ (this.content.translation(ns, key, locale));
    });
  }

  /** Split a review id `<key>:<locale>` (the locale is not canonicalised here). @param {string} id */
  static reviewId(id) {
    const at = id.lastIndexOf(':');
    return { key: id.slice(0, at), locale: id.slice(at + 1) };
  }

  // ---- import / export

  /**
   * Load a flat or nested JSON object into one locale. Valid entries are applied, invalid ones
   * reported. Importing the default locale creates missing keys.
   * - `merge` (default): nothing is deleted.
   * - `replace`: the locale ends up holding only the file's keys. For another locale, values of keys
   *   absent from the file are removed; for the default locale, keys absent from the file are deleted
   *   with every locale's value (a key is defined by its default value). Keys present in the file with
   *   an invalid value are kept as they are.
   * With `dryRun` the whole import runs and is rolled back: the report says what would happen.
   * @param {string} ns
   * @param {string} rawLocale
   * @param {Record<string, unknown>} strings
   * @param {string} actor
   * @param {{ mode?: 'merge'|'replace', dryRun?: boolean }} [opts]
   * @returns {ImportReport}
   */
  importLocale(ns, rawLocale, strings, actor, { mode = 'merge', dryRun = false } = {}) {
    const locale = Locales.canonical(rawLocale);
    const { entries, invalid } = KeyPaths.flatten(strings);
    /** @type {ImportReport} */
    const report = { locale, mode, dryRun, added: 0, updated: 0, unchanged: 0, removed: 0, removedKeys: [], invalidCount: 0, invalid: [] };
    const reject = (/** @type {string} */ key, /** @type {string} */ reason) => {
      report.invalidCount++;
      if (report.invalid.length < ContentService.REPORT_MAX) report.invalid.push({ key, reason });
    };
    for (const i of invalid) reject(i.key, i.reason);
    const rollback = Symbol('dry run');
    try {
      this.db.transaction(() => {
        const row = this.namespace(ns);
        this.#locale(ns, locale);
        const now = this.clock();
        let count = this.content.keyCount(ns);
        const seen = new Set();
        for (const [key, value] of entries) {
          if (!KeyPaths.valid(key)) { reject(key.slice(0, 200), 'key must match [a-z0-9][a-z0-9._-]{0,127}'); continue; }
          if (seen.has(key)) { reject(key, 'key appears twice (flat and nested)'); continue; }
          seen.add(key);
          const isNew = !this.content.key(ns, key);
          if (isNew) {
            if (locale !== row.default_locale) { reject(key, `unknown key; import ${row.default_locale} first`); continue; }
            if (count >= this.limits.maxKeysPerNamespace) { reject(key, `namespace key limit ${this.limits.maxKeysPerNamespace} reached`); continue; }
            this.content.insertKey(ns, key, '', now);
            count++;
          }
          const result = this.#setValue(row, key, locale, value, actor, now, 'import');
          if (typeof result === 'object') {
            reject(key, result.reason);
            if (isNew) { this.content.deleteKey(ns, key); count--; } // no value, no key: an empty one would be published
          } else report[result]++;
        }
        if (mode === 'replace') {
          for (const i of invalid) seen.add(i.key);
          const gone = (/** @type {string} */ key) => {
            report.removed++;
            if (report.removedKeys.length < ContentService.REPORT_MAX) report.removedKeys.push(key);
          };
          if (locale === row.default_locale) {
            for (const k of this.content.allKeys(ns)) {
              if (seen.has(k.key)) continue;
              this.content.deleteKey(ns, k.key);
              this.content.deleteKeyHistory(ns, k.key);
              this.content.deleteKeyComments(ns, k.key);
              gone(k.key);
            }
          } else {
            for (const t of this.content.translationsOfLocale(ns, locale)) if (!seen.has(t.key) && this.#removeValue(row, t.key, locale, actor, now, 'import')) gone(t.key);
          }
        }
        if (report.added || report.updated || report.removed) this.content.touch(ns, now);
        if (dryRun) throw rollback;
      });
    } catch (err) {
      if (err !== rollback) throw err;
    }
    return report;
  }

  /**
   * One locale's own values (no fallback), from the draft or the latest release.
   * @param {string} ns
   * @param {string} rawLocale
   * @param {{ source: 'draft'|'published', nested: boolean }} opts
   */
  exportLocale(ns, rawLocale, { source, nested }) {
    const locale = Locales.canonical(rawLocale);
    this.namespace(ns);
    /** @type {Record<string, string>} */
    const flat = {};
    let release = null;
    if (source === 'draft') {
      this.#locale(ns, locale);
      for (const t of this.content.translationsOfLocale(ns, locale)) flat[t.key] = t.value;
    } else {
      const latest = this.releases.latest(ns);
      if (!latest) throw new ContentError('NOT_PUBLISHED', `"${ns}" has no published release`);
      const content = this.#latestContent(ns, latest.number, locale);
      for (const [key, k] of Object.entries(content.keys)) if (k.values[locale] !== undefined) flat[key] = k.values[locale];
      release = latest.number;
    }
    return { namespace: ns, locale, source, release, strings: nested ? KeyPaths.nest(flat) : flat };
  }

  // ---- releases

  /** @param {string} ns @param {{ note?: string }} input @param {string} actor */
  publish(ns, input, actor) {
    const out = this.db.transaction(() => {
      const row = this.namespace(ns);
      const problems = [
        ...this.#drift(ns, row.default_locale),
        ...(this.limits.publishRequiresReview ? this.content.unapproved(ns).map((p) => ({ key: p.key, locale: p.locale, reason: `not approved (${p.review})` })) : []),
      ];
      if (problems.length) throw new ContentError('UNPUBLISHABLE', `${problems.length} value(s) must be fixed before publishing`, { problems: problems.slice(0, ContentService.REPORT_MAX) });
      const out = this.#release(ns, this.#draftContent(row), { note: input.note ?? '', rollbackOf: null }, actor);
      this.content.markPublished(ns, row.draft_version);
      return out;
    });
    this.publisher.publish('content.release.published', { namespace: ns, release: out.number, keyCount: out.key_count, by: actor });
    return out;
  }

  /**
   * Publish an earlier release's content again as a new release. With `restoreDraft`, the draft
   * is replaced by that content too (unpublished edits are discarded); otherwise it is untouched.
   * @param {string} ns
   * @param {{ release: number, note?: string, restoreDraft?: boolean }} input
   * @param {string} actor
   */
  rollback(ns, input, actor) {
    const out = this.db.transaction(() => {
      this.namespace(ns);
      const content = this.releases.content(ns, input.release);
      if (!content) throw new ContentError('RELEASE_NOT_FOUND', `release ${input.release} of "${ns}" does not exist`);
      const out = this.#release(ns, content, { note: input.note ?? `rollback to release ${input.release}`, rollbackOf: input.release }, actor);
      if (input.restoreDraft) this.#restoreDraft(ns, content, actor, out.created_at, input.release);
      this.content.markPublished(ns, input.restoreDraft ? this.namespace(ns).draft_version : null);
      return out;
    });
    this.publisher.publish('content.release.rolled_back', { namespace: ns, release: out.number, rollbackOf: input.release, by: actor });
    return out;
  }

  /** @param {string} ns @param {number} number */
  release(ns, number) {
    this.namespace(ns);
    const row = this.releases.get(ns, number);
    if (!row) throw new ContentError('RELEASE_NOT_FOUND', `release ${number} of "${ns}" does not exist`);
    return { row, content: /** @type {ReleaseContent} */ (this.releases.content(ns, number)) };
  }

  /**
   * What changed from release `a` to release `b`, per key and locale, ordered by key then locale.
   * At most DIFF_MAX entries in total across the three lists; `truncated` says more were left out.
   * @param {string} ns @param {number} a @param {number} b
   */
  releaseDiff(ns, a, b) {
    const from = this.release(ns, a).content;
    const to = this.release(ns, b).content;
    /** @type {{ key: string, locale: string, value: string }[]} */
    const added = [];
    /** @type {{ key: string, locale: string, value: string }[]} */
    const removed = [];
    /** @type {{ key: string, locale: string, from: string, to: string }[]} */
    const changed = [];
    let count = 0;
    let truncated = false;
    const keys = [...new Set([...Object.keys(from.keys), ...Object.keys(to.keys)])].sort();
    outer: for (const key of keys) {
      const fv = from.keys[key]?.values ?? {};
      const tv = to.keys[key]?.values ?? {};
      for (const locale of [...new Set([...Object.keys(fv), ...Object.keys(tv)])].sort()) {
        const f = fv[locale];
        const t = tv[locale];
        if (f === t) continue;
        if (count >= ContentService.DIFF_MAX) { truncated = true; break outer; }
        count++;
        if (f === undefined) added.push({ key, locale, value: t });
        else if (t === undefined) removed.push({ key, locale, value: f });
        else changed.push({ key, locale, from: f, to: t });
      }
    }
    return { namespace: ns, from: a, to: b, added, removed, changed, truncated };
  }

  /** @param {NamespaceRow} ns @returns {ReleaseContent} */
  #draftContent(ns) {
    /** @type {ReleaseContent['keys']} */
    const keys = {};
    for (const k of this.content.allKeys(ns.name)) keys[k.key] = { description: k.description, values: {} };
    for (const t of this.content.translationsOfNamespace(ns.name)) keys[t.key].values[t.locale] = t.value;
    return { defaultLocale: ns.default_locale, locales: this.content.locales(ns.name).map((l) => ({ locale: l.locale, fallback: l.fallback })), keys };
  }

  /**
   * @param {string} ns
   * @param {ReleaseContent} content
   * @param {{ note: string, rollbackOf: number|null }} meta
   * @param {string} actor
   */
  #release(ns, content, { note, rollbackOf }, actor) {
    const number = this.releases.maxNumber(ns) + 1;
    const row = { ns, number, note, rollback_of: rollbackOf, key_count: Object.keys(content.keys).length, created_by: actor, created_at: this.clock() };
    this.releases.insert(row, JSON.stringify(content));
    this.releases.prune(ns, number - this.limits.releaseRetention);
    return row;
  }

  /**
   * Replace the draft with a release's content. The values were published, so they count as reviewed:
   * they are restored as `approved` (by the rollback actor, noting the release) rather than `pending`,
   * which with PUBLISH_REQUIRES_REVIEW would block republishing content that had already passed review.
   * @param {string} ns @param {ReleaseContent} content @param {string} actor @param {number} now @param {number} release
   */
  #restoreDraft(ns, content, actor, now, release) {
    const before = new Map(this.content.translationsOfNamespace(ns).map((t) => [`${t.key}\u0000${t.locale}`, t.value]));
    const keysBefore = this.content.allKeys(ns).map((k) => k.key);
    const localesBefore = this.content.locales(ns).map((l) => l.locale);
    for (const k of this.content.allKeys(ns)) this.content.deleteKey(ns, k.key);
    for (const l of this.content.locales(ns)) this.content.deleteLocale(ns, l.locale);
    const row = this.namespace(ns);
    this.content.updateNamespace(ns, { defaultLocale: content.defaultLocale, description: row.description }, now);
    for (const l of content.locales) this.content.insertLocale(ns, l.locale, null, now);
    for (const l of content.locales) if (l.fallback) this.content.setFallback(ns, l.locale, l.fallback);
    for (const [key, k] of Object.entries(content.keys)) {
      this.content.insertKey(ns, key, k.description, now);
      for (const [locale, value] of Object.entries(k.values)) {
        this.content.upsertTranslation({ ns, key, locale, value, placeholders: Placeholders.of(value, locale), updated_by: actor, updated_at: now });
        this.content.setReview(ns, key, locale, { review: 'approved', by: actor, at: now, note: `restored from release ${release}` });
        const id = `${key}\u0000${locale}`;
        if (before.get(id) !== value) this.#history(ns, key, locale, value, actor, now, 'restore');
        before.delete(id);
      }
    }
    // History follows the draft: gone keys and locales lose theirs, a value gone from a kept key and locale is recorded as removed.
    for (const key of keysBefore) if (!content.keys[key]) { this.content.deleteKeyHistory(ns, key); this.content.deleteKeyComments(ns, key); }
    for (const locale of localesBefore) if (!content.locales.some((l) => l.locale === locale)) this.content.deleteLocaleHistory(ns, locale);
    for (const id of before.keys()) {
      const [key, locale] = id.split('\u0000');
      if (content.keys[key] && content.locales.some((l) => l.locale === locale)) this.#history(ns, key, locale, null, actor, now, 'restore');
    }
    this.content.touch(ns, now);
  }

  // ---- bundles

  /**
   * Published, fallback-resolved strings for one locale, serialized once per release.
   * @param {string} ns
   * @param {string} rawLocale
   * @returns {{ body: string, etag: string }} `etag`: strong, a hash of the body (which names the release).
   */
  bundle(ns, rawLocale) {
    const locale = Locales.canonical(rawLocale);
    this.namespace(ns);
    const latest = this.releases.latest(ns);
    if (!latest) throw new ContentError('NOT_PUBLISHED', `"${ns}" has no published release`);
    const cacheKey = `${ns}\u0000${latest.number}\u0000${locale}`;
    const hit = this.bundleCache.get(cacheKey);
    if (hit) return hit;
    const content = this.#latestContent(ns, latest.number, locale);
    const fallbacks = new Map(content.locales.map((l) => [l.locale, l.fallback]));
    const chain = Locales.chain(locale, fallbacks, content.defaultLocale);
    /** @type {Record<string, string>} */
    const strings = {};
    for (const [key, k] of Object.entries(content.keys)) {
      for (const l of chain) {
        if (k.values[l] !== undefined) { strings[key] = k.values[l]; break; }
      }
    }
    const body = JSON.stringify({ namespace: ns, locale, chain, release: latest.number, publishedAt: new Date(latest.created_at).toISOString(), strings });
    const entry = { body, etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 32)}"` };
    // shortcut: whole-cache reset when full instead of LRU; fine while entries are few and cheap to rebuild.
    if (this.bundleCache.size >= ContentService.BUNDLE_CACHE_MAX) this.bundleCache.clear();
    this.bundleCache.set(cacheKey, entry);
    return entry;
  }

  /**
   * Content of the newest release, which must hold `locale`. The release's locales are remembered, so
   * requests for a locale it does not have read and parse it once at most.
   * @param {string} ns @param {number} number @param {string} locale @returns {ReleaseContent}
   */
  #latestContent(ns, number, locale) {
    const refuse = () => new ContentError('LOCALE_NOT_FOUND', `locale "${locale}" is not in release ${number} of "${ns}"`);
    const known = this.releaseLocales.get(ns);
    if (known?.number === number && !known.locales.has(locale)) throw refuse();
    const content = /** @type {ReleaseContent} */ (this.releases.content(ns, number));
    const locales = new Set(content.locales.map((l) => l.locale));
    this.releaseLocales.set(ns, { number, locales });
    if (!locales.has(locale)) throw refuse();
    return content;
  }

  /** @param {string} ns @param {'ok'|'notModified'} outcome */
  countBundle(ns, outcome) {
    const c = this.bundleRequests.get(ns) ?? { ok: 0, notModified: 0 };
    c[outcome]++;
    this.bundleRequests.set(ns, c);
  }

  // ---- stats

  /** Totals across namespaces plus one row per namespace. */
  stats() {
    const items = this.content.namespaces().map((ns) => {
      const s = this.summary(ns);
      return {
        namespace: ns.name, defaultLocale: ns.default_locale, keys: s.keys, locales: s.locales.length,
        missing: [...s.missing.values()].reduce((a, b) => a + b, 0), missingByLocale: Object.fromEntries(s.missing), mismatched: s.mismatched,
        release: s.latest?.number ?? null, publishedAt: s.latest ? new Date(s.latest.created_at).toISOString() : null, publishedBy: s.latest?.created_by ?? null,
        unpublishedChanges: s.unpublishedChanges,
      };
    });
    const last = items.filter((i) => i.publishedAt).sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))[0];
    const sum = (/** @type {'keys'|'locales'|'missing'|'mismatched'} */ f) => items.reduce((a, i) => a + i[f], 0);
    return {
      namespaces: items.length, keys: sum('keys'), locales: sum('locales'), missing: sum('missing'), mismatched: sum('mismatched'),
      releases: this.releases.total(),
      lastPublish: last ? { namespace: last.namespace, release: last.release, at: last.publishedAt, by: last.publishedBy } : null,
      items,
    };
  }
}
