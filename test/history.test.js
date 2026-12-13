import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentError } from '../src/domain/errors.js';
import { READ_KEY, RW_KEY, WRITE_KEY, bearer, buildApp, testService, tickingClock } from './helpers.js';

/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ContentError && e.code === code;

test('history: edits, imports, removals and restores are recorded newest first, per key and locale', () => {
  const { service, content } = testService(undefined, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  service.upsertKey('web', 'hi', { values: { en: 'Hi' } }, 'ali');
  service.upsertKey('web', 'hi', { values: { en: 'Hi' } }, 'ali');
  service.importLocale('web', 'tr', { hi: 'Selam' }, 'ayse');
  service.publish('web', {}, 'x');
  service.upsertKey('web', 'hi', { values: { tr: 'Merhaba', en: 'Hello' } }, 'ali');
  service.upsertKey('web', 'hi', { values: { tr: null } }, 'ali');
  const all = service.history('web', 'hi', { limit: 10 });
  assert.deepEqual(all.map((h) => [h.locale, h.value, h.actor, h.reason]), [
    ['tr', null, 'ali', 'remove'], ['tr', 'Merhaba', 'ali', 'edit'], ['en', 'Hello', 'ali', 'edit'], ['tr', 'Selam', 'ayse', 'import'], ['en', 'Hi', 'ali', 'edit'],
  ], 'an unchanged write adds nothing');
  assert.deepEqual(service.history('web', 'hi', { locale: 'TR', limit: 10 }).map((h) => h.value), [null, 'Merhaba', 'Selam']);
  assert.deepEqual(service.history('web', 'hi', { limit: 2, before: all[1].id }).map((h) => h.value), ['Hello', 'Selam']);

  service.rollback('web', { release: 1, restoreDraft: true }, 'lead');
  assert.deepEqual(service.history('web', 'hi', { limit: 2 }).map((h) => [h.locale, h.value, h.reason]), [['tr', 'Selam', 'restore'], ['en', 'Hi', 'restore']], 'restoreDraft keeps the history and records what it changed');

  service.setLocale('web', 'de', {});
  service.upsertKey('web', 'hi', { values: { de: 'Hallo' } }, 'x');
  service.deleteLocale('web', 'de');
  assert.equal(service.history('web', 'hi', { limit: 50 }).filter((h) => h.locale === 'de').length, 0, 'a deleted locale takes its history along');
  assert.throws(() => service.history('web', 'hi', { locale: 'de', limit: 5 }), fails('LOCALE_NOT_FOUND'));
  service.deleteKey('web', 'hi');
  assert.throws(() => service.history('web', 'hi', { limit: 5 }), fails('KEY_NOT_FOUND'));
  service.upsertKey('web', 'hi', { values: { en: 'New' } }, 'x');
  assert.deepEqual(content.history('web', 'hi', { limit: 50 }).map((h) => h.value), ['New'], 'a recreated key starts a fresh history');
});

test('history: HISTORY_KEEP bounds the entries per key and locale', () => {
  const { service } = testService({ HISTORY_KEEP: '3' }, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  for (let i = 1; i <= 6; i++) service.upsertKey('web', 'k', { values: { en: `v${i}` } }, 'x');
  service.upsertKey('web', 'k', { values: { tr: 't1' } }, 'x');
  assert.deepEqual(service.history('web', 'k', { locale: 'en', limit: 50 }).map((h) => h.value), ['v6', 'v5', 'v4']);
  assert.deepEqual(service.history('web', 'k', { locale: 'tr', limit: 50 }).map((h) => h.value), ['t1'], 'the bound is per locale');
});

test('API: GET .../keys/:key/history is cursor-paged, read role, opaque cursor', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  for (const v of ['a', 'b', 'c']) await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/k', headers: h, payload: { values: { en: v } } });
  let res = await app.inject({ url: '/v1/namespaces/web/keys/k/history?limit=2', headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  const first = res.json();
  assert.deepEqual(first.items.map((/** @type {any} */ i) => [i.locale, i.value, i.actor, i.reason]), [['en', 'c', 'console', 'edit'], ['en', 'b', 'console', 'edit']]);
  assert.equal(typeof first.items[0].at, 'string');
  assert.equal(typeof first.nextCursor, 'string');
  res = await app.inject({ url: `/v1/namespaces/web/keys/k/history?limit=2&cursor=${first.nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.json().items.map((/** @type {any} */ i) => i.value), res.json().nextCursor], [['a'], null]);
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/k/history?cursor=not-a-cursor', headers: bearer(READ_KEY) })).json().error.code, 'INVALID_CURSOR');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/k/history?cursor=eyJpZCI6LTF9', headers: bearer(READ_KEY) })).json().error.code, 'INVALID_CURSOR', '{"id":-1}');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/k/history?locale=de', headers: bearer(READ_KEY) })).json().error.code, 'LOCALE_NOT_FOUND');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/nope/history', headers: bearer(READ_KEY) })).json().error.code, 'KEY_NOT_FOUND');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/k/history', headers: bearer(WRITE_KEY) })).statusCode, 403);
});
