import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentError } from '../src/domain/errors.js';
import { Trigrams } from '../src/domain/trigrams.js';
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
