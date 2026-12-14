import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { ContentError } from '../src/domain/errors.js';
import { READ_KEY, RW_KEY, bearer, buildApp, testService, tickingClock } from './helpers.js';

/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ContentError && e.code === code;

test('default-locale switch re-checks placeholders and missing default values at once', () => {
  const { service } = testService(undefined, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }, { locale: 'de' }] }, 'x');
  service.upsertKey('web', 'hello', { values: { en: 'Hello {name}', tr: 'Merhaba {name}', de: 'Hallo {name}' } }, 'x');
  service.upsertKey('web', 'only.en', { values: { en: 'English', de: 'Englisch' } }, 'x');
  const same = service.updateNamespace('web', { description: 'Website' }, 'x');
  assert.deepEqual([same.mismatched, same.mismatchedCount], [[], 0], 'no switch, no re-check');
  const out = service.updateNamespace('web', { defaultLocale: 'tr' }, 'x');
  assert.equal(out.row.default_locale, 'tr');
  assert.deepEqual(out.mismatched, [
    { key: 'only.en', locale: 'de', reason: 'no tr value' },
    { key: 'only.en', locale: 'en', reason: 'no tr value' },
  ]);
  assert.equal(out.mismatchedCount, 2);
  assert.throws(() => service.publish('web', {}, 'x'), fails('UNPUBLISHABLE'), 'the same problems block publishing');
});

test('API: PATCH defaultLocale answers the values the new default leaves unpublishable', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: h, payload: { values: { en: 'A {n}', tr: 'A {n}' } } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: h, payload: { values: { en: 'A {m}' } } });
  const res = await app.inject({ method: 'PATCH', url: '/v1/namespaces/web', headers: h, payload: { defaultLocale: 'tr' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().mismatched, res.json().mismatchedCount], [[{ key: 'a', locale: 'en', reason: 'placeholders differ from the default locale' }], 1]);
});

test('API: GET /v1/namespaces is cursor-paged by name and filtered by key scope in the query', async (t) => {
  const SCOPED = 's'.repeat(40);
  const { app } = await buildApp({ CONTENT_API_KEYS: `console:${RW_KEY},site:${SCOPED}:read:b+d,viewer:${READ_KEY}:read` });
  t.after(() => app.close());
  for (const name of ['a', 'b', 'c', 'd', 'e']) await app.inject({ method: 'POST', url: '/v1/namespaces', headers: bearer(RW_KEY), payload: { name, defaultLocale: 'en' } });
  const names = (/** @type {any} */ r) => r.json().items.map((/** @type {any} */ n) => n.name);
  let res = await app.inject({ url: '/v1/namespaces?limit=2', headers: bearer(READ_KEY) });
  assert.deepEqual([names(res), res.json().nextCursor], [['a', 'b'], Cursor.encode({ n: 'b' })], 'opaque cursor');
  res = await app.inject({ url: `/v1/namespaces?limit=2&cursor=${res.json().nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual(names(res), ['c', 'd']);
  res = await app.inject({ url: `/v1/namespaces?limit=2&cursor=${res.json().nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([names(res), res.json().nextCursor], [['e'], null]);
  res = await app.inject({ url: '/v1/namespaces?limit=1', headers: bearer(SCOPED) });
  assert.deepEqual(names(res), ['b'], 'scoped pages hold only reachable names');
  res = await app.inject({ url: `/v1/namespaces?limit=1&cursor=${res.json().nextCursor}`, headers: bearer(SCOPED) });
  assert.deepEqual([names(res), res.json().nextCursor], [['d'], null]);
  assert.equal((await app.inject({ url: '/v1/namespaces?limit=501', headers: bearer(READ_KEY) })).json().error.code, 'VALIDATION_FAILED');
  for (const bad of ['b', 'Bad!', Cursor.encode({ id: 3 }), Cursor.encode({ n: '' })]) {
    const r = await app.inject({ url: `/v1/namespaces?cursor=${encodeURIComponent(bad)}`, headers: bearer(READ_KEY) });
    assert.deepEqual([r.statusCode, r.json().error.code], [400, 'INVALID_CURSOR'], `cursor ${bad}`);
  }
  for (const url of ['/v1/namespaces/a/keys?cursor=greeting', '/v1/namespaces/a/releases?cursor=2']) {
    const r = await app.inject({ url, headers: bearer(READ_KEY) });
    assert.deepEqual([r.statusCode, r.json().error.code], [400, 'INVALID_CURSOR'], `old readable cursor on ${url}`);
  }
});

test('prune vs rollback_of: a release keeps naming the release it rolled back to after that one is pruned', () => {
  const { service, releases } = testService({ RELEASE_RETENTION: '2' }, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
  service.upsertKey('web', 't', { values: { en: 'One' } }, 'x');
  service.publish('web', {}, 'x');
  service.upsertKey('web', 't', { values: { en: 'Two' } }, 'x');
  service.publish('web', {}, 'x');
  const rb = service.rollback('web', { release: 1 }, 'x');
  assert.deepEqual([rb.number, rb.rollback_of], [3, 1]);
  assert.equal(releases.get('web', 1), undefined, 'release 1 is pruned by the rollback itself');
  const { row, content } = service.release('web', 3);
  assert.deepEqual([row.rollback_of, content.keys.t.values.en], [1, 'One'], 'the rollback release is self-contained; rollbackOf is a historical number');
  assert.throws(() => service.release('web', 1), fails('RELEASE_NOT_FOUND'));
  assert.equal(JSON.parse(service.bundle('web', 'en').body).strings.t, 'One');
});
