import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentError } from '../src/domain/errors.js';
import { Trigrams } from '../src/domain/trigrams.js';
import { Database } from '../src/db.js';
import { ContentStore } from '../src/store/content-store.js';
import { MemoryStore } from '../src/store/memory-store.js';
import { READ_KEY, RW_KEY, WRITE_KEY, bearer, buildApp, testService, tickingClock } from './helpers.js';

/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ContentError && e.code === code;

test('Trigrams: normalised, padded, distinct; Dice similarity', () => {
  assert.deepEqual([...Trigrams.of('Ab')], ['  a', ' ab', 'ab ']);
  assert.deepEqual(Trigrams.of('  AB  '), Trigrams.of('ab'), 'case and outer whitespace do not matter');
  assert.equal(Trigrams.of('İstanbul').size, Trigrams.of('i̇stanbul').size, 'Unicode lower-casing');
  assert.equal(Trigrams.of('   ').size, 0);
  assert.deepEqual(Trigrams.of(`${'x'.repeat(Trigrams.MAX_CHARS)} tail`), Trigrams.of('x'.repeat(Trigrams.MAX_CHARS)), 'text past MAX_CHARS is not indexed');
  assert.equal(Trigrams.dice(Trigrams.of('Add to cart'), Trigrams.of('Add to cart')), 1);
  assert.ok(Trigrams.dice(Trigrams.of('Add to cart'), Trigrams.of('Add to basket')) > 0.5);
  assert.ok(Trigrams.dice(Trigrams.of('Add to cart'), Trigrams.of('Sign out')) < 0.2);
  assert.equal(Trigrams.dice(new Set(), new Set()), 0);
});

/** shop and web, en default with tr. */
function seeded() {
  const t = testService(undefined, tickingClock());
  for (const ns of ['shop', 'web']) t.service.createNamespace({ name: ns, defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  t.service.upsertKey('shop', 'cart.add', { values: { en: 'Add to cart', tr: 'Sepete ekle' } }, 'x');
  t.service.upsertKey('shop', 'cart.remove', { values: { en: 'Remove from cart', tr: 'Sepetten çıkar' } }, 'x');
  t.service.upsertKey('web', 'basket.add', { values: { en: 'Add to the cart', tr: 'Sepete ekle' } }, 'x');
  t.service.upsertKey('web', 'signout', { values: { en: 'Sign out', tr: 'Çıkış yap' } }, 'x');
  t.service.upsertKey('web', 'untranslated', { values: { en: 'Add to cart now' } }, 'x');
  return t;
}

test('suggest: fuzzy matches across namespaces with a target value, best first, Dice >= 0.5, at most 10', () => {
  const { service } = seeded();
  const hits = service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: null });
  assert.deepEqual(hits.map((h) => `${h.namespace}/${h.key}`), ['shop/cart.add', 'web/basket.add'], 'the untranslated key and the dissimilar ones are left out');
  assert.deepEqual([hits[0].score, hits[0].source, hits[0].target, hits[0].targetReview], [1, 'Add to cart', 'Sepete ekle', 'pending']);
  assert.ok(hits[1].score >= 0.5 && hits[1].score < 1);
  assert.deepEqual(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 1, only: null }).map((h) => h.key), ['cart.add']);
  assert.deepEqual(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: ['web'] }).map((h) => h.key), ['basket.add'], 'scoped to namespaces');
  assert.deepEqual(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: [] }), []);
  assert.deepEqual(service.suggest({ query: 'sepete ekle', source: 'tr', target: 'en', limit: 10, only: null }).map((h) => h.target), ['Add to cart', 'Add to the cart'], 'any locale can be the source');
  assert.deepEqual(service.suggest({ query: 'zzzz qqqq', source: 'en', target: 'tr', limit: 10, only: null }), []);
  assert.throws(() => service.suggest({ query: 'x', source: 'en', target: 'EN', limit: 10, only: null }), fails('INVALID_VALUE'));
  assert.throws(() => service.suggest({ query: 'x', source: 'english', target: 'tr', limit: 10, only: null }), fails('INVALID_LOCALE'));
});

test('suggest: the index follows edits, removals and deletions', () => {
  const { service } = seeded();
  service.upsertKey('shop', 'cart.add', { values: { en: 'Put in basket', tr: 'Sepete koy' } }, 'x');
  assert.deepEqual(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: null }).map((h) => h.key), ['basket.add']);
  assert.deepEqual(service.suggest({ query: 'put in basket', source: 'en', target: 'tr', limit: 10, only: null }).map((h) => h.target), ['Sepete koy']);
  service.deleteKey('web', 'basket.add');
  assert.deepEqual(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: null }), []);
  service.upsertKey('shop', 'cart.remove', { values: { tr: null } }, 'x');
  assert.deepEqual(service.suggest({ query: 'remove from cart', source: 'en', target: 'tr', limit: 10, only: null }), [], 'no target value, no suggestion');
  service.deleteNamespace('shop');
  assert.deepEqual(service.suggest({ query: 'put in basket', source: 'en', target: 'tr', limit: 10, only: null }), []);
});

test('MemoryStore.reindexMissing: values from before the index are indexed once', () => {
  const { service, content, db } = seeded();
  db.raw.exec('DELETE FROM tm_grams; DELETE FROM tm_entries;');
  assert.deepEqual(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: null }), []);
  assert.equal(content.memory.reindexMissing(), 9);
  assert.equal(content.memory.reindexMissing(), 0, 'idempotent');
  assert.equal(service.suggest({ query: 'add to cart', source: 'en', target: 'tr', limit: 10, only: null }).length, 2);
});

test('API: GET /v1/tm, read role, scoped keys, nextCursor null', async (t) => {
  const SCOPED = 's'.repeat(40);
  const { app } = await buildApp({ CONTENT_API_KEYS: `console:${RW_KEY},viewer:${READ_KEY}:read,translator:${WRITE_KEY}:write,site:${SCOPED}:read:web` });
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  for (const ns of ['shop', 'web']) {
    await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: ns, defaultLocale: 'en', locales: [{ locale: 'tr' }] } });
    await app.inject({ method: 'PUT', url: `/v1/namespaces/${ns}/keys/add`, headers: h, payload: { values: { en: 'Add to cart', tr: `Sepete ekle (${ns})` } } });
  }
  let res = await app.inject({ url: '/v1/tm?q=Add%20to%20cart&source=en&target=tr', headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().items.map((/** @type {any} */ i) => i.namespace), res.json().nextCursor], [['shop', 'web'], null]);
  res = await app.inject({ url: '/v1/tm?q=Add%20to%20cart&source=en&target=tr', headers: bearer(SCOPED) });
  assert.deepEqual(res.json().items.map((/** @type {any} */ i) => i.target), ['Sepete ekle (web)']);
  assert.equal((await app.inject({ url: '/v1/tm?q=x&source=en', headers: bearer(READ_KEY) })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ url: '/v1/tm?q=x&source=en&target=tr&limit=11', headers: bearer(READ_KEY) })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ url: '/v1/tm?q=x&source=en&target=tr', headers: bearer(WRITE_KEY) })).statusCode, 403);
});

test('MemoryStore.minShared: the Dice bound behind the candidate pre-filter', () => {
  assert.equal(MemoryStore.minShared(12, 0.5), 4, 'Dice 0.5 needs a third of the query grams');
  assert.equal(MemoryStore.minShared(3, 0.5), 1);
  assert.equal(MemoryStore.minShared(1, 0.5), 1);
  for (let a = 1; a <= 40; a++) {
    const k = MemoryStore.minShared(a, 0.5);
    assert.ok((2 * k) / (a + k) >= 0.5 - 1e-9, `${k} shared grams can reach 0.5 for ${a}`);
    assert.ok((2 * (k - 1)) / (a + k - 1) < 0.5, `${k - 1} shared grams cannot reach 0.5 for ${a}`);
  }
});

test('MemoryStore.matches: 40 000 values answer in at most 100 ms through the gram index', () => {
  const db = new Database(':memory:');
  const content = new ContentStore(db);
  const words = 'add remove cart basket order save cancel delete edit open close account settings profile sign in out password email address payment shipping total price item product search filter sort new view show hide more next back continue checkout confirm your my the to from for with now today'.split(' ');
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const phrase = () => Array.from({ length: 2 + Math.floor(rnd() * 5) }, () => words[Math.floor(rnd() * words.length)]).join(' ');
  db.raw.exec(`INSERT INTO namespaces (name, default_locale, created_by, created_at, updated_at, draft_updated_at) VALUES ('n', 'en', 'x', 0, 0, 0);
    INSERT INTO locales (ns, locale, fallback, created_at) VALUES ('n', 'en', NULL, 0), ('n', 'tr', NULL, 0);`);
  const addKey = db.raw.prepare('INSERT INTO keys (ns, key, created_at, updated_at) VALUES (?, ?, 0, 0)');
  const addValue = db.raw.prepare("INSERT INTO translations (ns, key, locale, value, placeholders, updated_by, updated_at) VALUES ('n', ?, ?, ?, '', 'x', 0)");
  db.raw.exec('BEGIN');
  for (let i = 0; i < 20_000; i++) {
    addKey.run('n', `k${i}`);
    addValue.run(`k${i}`, 'en', `${phrase()} ${i}`);
    addValue.run(`k${i}`, 'tr', phrase());
  }
  db.raw.exec('COMMIT');
  assert.equal(content.memory.reindexMissing(), 40_000);

  const query = 'please confirm the shipping address for your order today';
  const grams = [...Trigrams.of(query)];
  const plan = /** @type {{ detail: string }[]} */ (db.raw.prepare(`EXPLAIN QUERY PLAN ${MemoryStore.candidateSql(grams.length, 0)}`).all('en', ...grams, 1)).map((p) => p.detail);
  assert.ok(plan.some((d) => /^SEARCH tm_grams USING PRIMARY KEY \(locale=\? AND gram=\?\)/.test(d)), `candidate query uses the gram index: ${plan.join(' | ')}`);
  assert.ok(!plan.some((d) => /^SCAN tm_grams/.test(d)), 'no full scan of the gram table');

  for (const q of ['add to cart', 'remove the item from your basket', query]) {
    const times = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      content.memory.matches({ query: q, source: 'en', target: 'tr', only: null, min: 0.5, limit: 10 });
      times.push(performance.now() - started);
    }
    // The fastest run is the cost of the query; the others include whatever else the machine does.
    const best = Math.min(...times);
    assert.ok(best <= 100, `"${q}" took ${best.toFixed(1)} ms (best of 5)`);
  }
  const hit = content.memory.matches({ query: 'add to cart', source: 'en', target: 'tr', only: null, min: 0.5, limit: 10 });
  assert.ok(hit.length > 0 && hit.every((h) => h.score >= 0.5), 'the pre-filter keeps every value that can reach the score');
});
