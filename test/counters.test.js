import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';
import { ContentService } from '../src/domain/content-service.js';
import { ContentStore } from '../src/store/content-store.js';
import { ReleaseStore } from '../src/store/release-store.js';
import { testConfig, testService } from './helpers.js';

/** Counts the slow way, straight from the values: what the maintained counters must equal. */
class Recount {
  /** @param {any} raw @param {string} ns */
  static of(raw, ns) {
    const n = (/** @type {string} */ sql, /** @type {string[]} */ ...args) => Number(raw.prepare(sql).get(...args).n);
    const def = raw.prepare('SELECT default_locale AS d FROM namespaces WHERE name = ?').get(ns).d;
    const keys = n('SELECT COUNT(*) AS n FROM keys WHERE ns = ?', ns);
    /** @type {Record<string, number>} */ const missing = {};
    /** @type {Record<string, any>} */ const review = {};
    for (const { locale } of raw.prepare('SELECT locale FROM locales WHERE ns = ? ORDER BY locale').all(ns)) {
      const absent = keys - n('SELECT COUNT(*) AS n FROM translations WHERE ns = ? AND locale = ?', ns, locale);
      if (absent) missing[locale] = absent;
      for (const r of raw.prepare('SELECT review, COUNT(*) AS n FROM translations WHERE ns = ? AND locale = ? GROUP BY review').all(ns, locale)) (review[locale] ??= { pending: 0, approved: 0, rejected: 0 })[r.review] = r.n;
    }
    const mismatched = n('SELECT COUNT(*) AS n FROM translations t LEFT JOIN translations d ON d.ns = t.ns AND d.key = t.key AND d.locale = ? WHERE t.ns = ? AND t.locale <> ? AND (d.key IS NULL OR d.placeholders <> t.placeholders)', def, ns, def);
    return { keys, missing, mismatched, review };
  }

  /** @param {ContentService} service @param {string} ns */
  static maintained(service, ns) {
    const s = service.summary(service.namespace(ns));
    return { keys: s.keys, missing: Object.fromEntries(s.missing), mismatched: s.mismatched, review: s.review };
  }
}

test('stats and namespace summaries never read the keys or translations tables', () => {
  const { service, content, releases, db } = testService();
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  service.upsertKey('web', 'a', { values: { en: 'A {n}', tr: 'B {n}' } }, 'x');
  /** @type {Set<string>} */
  const ran = new Set();
  for (const store of [content, releases]) {
    for (const [name, st] of Object.entries(/** @type {Record<string, any>} */ (store.stmt))) {
      /** @type {any} */ (store.stmt)[name] = new Proxy(st, { get: (t, p) => { ran.add(t.sourceSQL); return typeof t[p] === 'function' ? t[p].bind(t) : t[p]; } });
    }
  }
  assert.deepEqual([service.stats().keys, service.stats().missing, service.stats().mismatched], [1, 0, 0]);
  service.summary(service.namespace('web'));
  assert.ok(ran.size >= 5, 'the statements were recorded');
  for (const sql of ran) {
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) ?? []).length).fill('web')).map((r) => String(r.detail)).join('; ');
    assert.doesNotMatch(plan, /\b(translations|keys|[tkd])\b/, sql);
  }
});

test('release metadata is read from its index, never from the rows that hold the content', () => {
  const { releases, db } = testService();
  for (const name of /** @type {const} */ (['latest', 'get', 'page'])) {
    const sql = releases.stmt[name].sourceSQL;
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...['web', 1, 1].slice(0, (sql.match(/\?/g) ?? []).length)).map((r) => String(r.detail)).join('; ');
    assert.match(plan, /USING COVERING INDEX releases_meta/, name);
    assert.doesNotMatch(plan, /TEMP B-TREE/, name);
  }
});

test('the maintained counters equal a recount after every kind of draft change', () => {
  const { service, content, db } = testService();
  const same = (/** @type {string} */ what) => assert.deepEqual(Recount.maintained(service, 'web'), Recount.of(db.raw, 'web'), what);
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }, { locale: 'de' }] }, 'x');
  same('empty');
  for (let i = 0; i < 6; i++) service.upsertKey('web', `k${i}`, { values: { en: `v {a} ${i}`, tr: `t {a} ${i}`, ...(i % 2 ? { de: `d {a} ${i}` } : {}) } }, 'x');
  same('values added');
  service.upsertKey('web', 'k1', { values: { en: 'v {b}' } }, 'x');
  assert.equal(Recount.of(db.raw, 'web').mismatched, 2, 'the default value drifted away from tr and de');
  same('default placeholders changed');
  service.upsertKey('web', 'k1', { values: { tr: 't {b}' } }, 'x');
  same('another locale follows');
  service.upsertKey('web', 'k1', { values: { en: 'v {a}' } }, 'x');
  same('default changed back');
  service.review('web', { items: [{ key: 'k0', locale: 'tr' }, { key: 'k0', locale: 'en' }], decision: 'approve' }, 'y');
  service.review('web', { items: [{ key: 'k2', locale: 'tr' }], decision: 'reject' }, 'y');
  same('reviewed');
  service.upsertKey('web', 'k0', { values: { tr: 'new {a}' } }, 'x');
  same('an edit resets the review');
  service.upsertKey('web', 'k3', { values: { de: null } }, 'x');
  same('value removed');
  service.importLocale('web', 'tr', { k0: 'i {a}', k9: 'unknown' }, 'x', { mode: 'replace' });
  same('import replace of another locale');
  service.importLocale('web', 'en', { fresh: 'F', k0: 'v {a} 0' }, 'x', { mode: 'replace', dryRun: true });
  same('dry run');
  service.updateNamespace('web', { defaultLocale: 'de' }, 'x');
  assert.ok(Recount.of(db.raw, 'web').mismatched > 0, 'keys without a de value are blocked');
  same('default locale switched');
  // The default value of a key goes or comes while other locales have one (only reachable by the store).
  content.deleteTranslation('web', 'k5', 'de');
  same('default value removed under other values');
  content.upsertTranslation({ ns: 'web', key: 'k5', locale: 'de', value: 'x {a}', placeholders: 'a', updated_by: 'x', updated_at: 1 });
  same('default value back');
  service.updateNamespace('web', { defaultLocale: 'en' }, 'x');
  service.deleteKey('web', 'k5');
  same('key deleted');
  service.upsertKey('web', 'k1', { values: { de: null } }, 'x');
  service.publish('web', {}, 'x');
  service.importLocale('web', 'en', { fresh: 'F' }, 'x', { mode: 'replace' });
  same('import replace of the default locale');
  service.deleteLocale('web', 'de');
  same('locale deleted');
  service.rollback('web', { release: 1, restoreDraft: true }, 'x');
  same('draft restored from a release');
  service.deleteNamespace('web');
  assert.deepEqual([db.raw.prepare('SELECT COUNT(*) AS n FROM draft_totals').get()?.n, db.raw.prepare('SELECT COUNT(*) AS n FROM draft_counts').get()?.n], [0, 0]);
  service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
  same('created again');
});

test('migration 8 fills the counters of a database written before it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'content-v8-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'content.db');
  class Old extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 7); }
  const old = new Old(path);
  old.raw.exec(`
    INSERT INTO namespaces (name, default_locale, created_by, created_at, updated_at, draft_updated_at) VALUES ('web', 'en', 'x', 1, 1, 1), ('empty', 'en', 'x', 1, 1, 1);
    INSERT INTO locales (ns, locale, created_at) VALUES ('web', 'en', 1), ('web', 'tr', 1), ('web', 'de', 1), ('empty', 'en', 1);
    INSERT INTO keys (ns, key, created_at, updated_at) VALUES ('web', 'a', 1, 1), ('web', 'b', 1, 1), ('web', 'c', 1, 1);
    INSERT INTO translations (ns, key, locale, value, placeholders, updated_by, updated_at, review) VALUES
      ('web', 'a', 'en', 'A {n}', 'n', 'x', 1, 'approved'), ('web', 'a', 'tr', 'A', '', 'x', 1, 'pending'),
      ('web', 'b', 'en', 'B', '', 'x', 1, 'rejected'), ('web', 'b', 'tr', 'B', '', 'x', 1, 'approved'), ('web', 'c', 'tr', 'C', '', 'x', 1, 'pending');`);
  assert.equal(old.schemaVersion, 7);
  old.close();
  const db = new Database(path);
  t.after(() => db.close());
  const service = new ContentService({ db, content: new ContentStore(db), releases: new ReleaseStore(db), limits: testConfig().limits });
  for (const ns of ['web', 'empty']) assert.deepEqual(Recount.maintained(service, ns), Recount.of(db.raw, ns), ns);
  assert.deepEqual([service.stats().mismatched, service.stats().missing], [2, 4]);
});
