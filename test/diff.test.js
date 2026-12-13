import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentError } from '../src/domain/errors.js';
import { ContentService } from '../src/domain/content-service.js';
import { READ_KEY, RW_KEY, WRITE_KEY, bearer, buildApp, testService, tickingClock } from './helpers.js';

/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ContentError && e.code === code;

test('releaseDiff: added, removed, changed per key and locale; either direction; same release is empty', () => {
  const { service } = testService(undefined, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  service.upsertKey('web', 'a', { values: { en: 'A', tr: 'A tr' } }, 'x');
  service.upsertKey('web', 'b', { values: { en: 'B' } }, 'x');
  service.publish('web', {}, 'x');
  service.upsertKey('web', 'a', { values: { en: 'A2', tr: null } }, 'x');
  service.deleteKey('web', 'b');
  service.upsertKey('web', 'c', { values: { en: 'C', tr: 'C tr' } }, 'x');
  service.publish('web', {}, 'x');
  const d = service.releaseDiff('web', 1, 2);
  assert.deepEqual(d, {
    namespace: 'web', from: 1, to: 2, truncated: false,
    added: [{ key: 'c', locale: 'en', value: 'C' }, { key: 'c', locale: 'tr', value: 'C tr' }],
    removed: [{ key: 'a', locale: 'tr', value: 'A tr' }, { key: 'b', locale: 'en', value: 'B' }],
    changed: [{ key: 'a', locale: 'en', from: 'A', to: 'A2' }],
  });
  const back = service.releaseDiff('web', 2, 1);
  assert.deepEqual([back.added.length, back.removed.length, back.changed[0]], [2, 2, { key: 'a', locale: 'en', from: 'A2', to: 'A' }]);
  assert.deepEqual(service.releaseDiff('web', 2, 2), { namespace: 'web', from: 2, to: 2, added: [], removed: [], changed: [], truncated: false });
  assert.throws(() => service.releaseDiff('web', 1, 9), fails('RELEASE_NOT_FOUND'));
});

test('releaseDiff: capped at DIFF_MAX entries with truncated: true', () => {
  const { service } = testService({ MAX_KEYS_PER_NAMESPACE: '20000' }, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
  service.publish('web', {}, 'x');
  /** @type {Record<string, string>} */
  const strings = {};
  for (let i = 0; i < ContentService.DIFF_MAX + 5; i++) strings[`k${String(i).padStart(5, '0')}`] = 'v';
  service.importLocale('web', 'en', strings, 'x');
  service.publish('web', {}, 'x');
  const d = service.releaseDiff('web', 1, 2);
  assert.deepEqual([d.added.length, d.truncated, d.added.at(-1)?.key], [ContentService.DIFF_MAX, true, 'k09999']);
  assert.equal(service.releaseDiff('web', 2, 2).truncated, false);
});

test('API: GET .../releases/:a/diff/:b, read role, 404 for a pruned or unknown release', async (t) => {
  const { app } = await buildApp({ RELEASE_RETENTION: '2' });
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  for (const v of ['one', 'two', 'three']) {
    await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/t', headers: h, payload: { values: { en: v } } });
    await app.inject({ method: 'POST', url: '/v1/namespaces/web/publish', headers: h, payload: {} });
  }
  const res = await app.inject({ url: '/v1/namespaces/web/releases/2/diff/3', headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().changed, [{ key: 't', locale: 'en', from: 'two', to: 'three' }]);
  assert.equal((await app.inject({ url: '/v1/namespaces/web/releases/1/diff/3', headers: bearer(READ_KEY) })).json().error.code, 'RELEASE_NOT_FOUND', 'release 1 was pruned');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/releases/0/diff/3', headers: bearer(READ_KEY) })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/releases/2/diff/3', headers: bearer(WRITE_KEY) })).statusCode, 403);
});
