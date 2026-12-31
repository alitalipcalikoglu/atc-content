import assert from 'node:assert/strict';
import { test } from 'node:test';
import { READ_KEY, RW_KEY, bearer, buildApp, testService, tickingClock } from './helpers.js';

/** web: en (default), tr; keys a, b, c with en values; tr for a, b. */
function seeded() {
  const t = testService(undefined, tickingClock());
  t.service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  t.service.importLocale('web', 'en', { a: 'A', b: 'B', c: 'C' }, 'x');
  t.service.importLocale('web', 'tr', { a: 'A tr', b: 'B tr' }, 'x');
  return t;
}

test('replace on another locale removes the values the file lacks; keys stay', () => {
  const { service, content } = seeded();
  const r = service.importLocale('web', 'tr', { a: 'A tr 2' }, 'ayse', { mode: 'replace' });
  assert.deepEqual([r.mode, r.updated, r.removed, r.removedKeys], ['replace', 1, 1, ['b']]);
  assert.equal(content.translation('web', 'b', 'tr'), undefined);
  assert.equal(content.translation('web', 'b', 'en')?.value, 'B', 'other locales untouched');
  assert.deepEqual(service.history('web', 'b', { locale: 'tr', limit: 1 }).map((h) => [h.value, h.reason, h.actor]), [[null, 'import', 'ayse']]);
});

test('replace on the default locale deletes absent keys with every locale; invalid entries count as present', () => {
  const { service, content } = seeded();
  const r = service.importLocale('web', 'en', { a: 'A', c: 5 }, 'x', { mode: 'replace' });
  assert.deepEqual([r.unchanged, r.removed, r.removedKeys, r.invalidCount], [1, 1, ['b'], 1]);
  assert.equal(content.key('web', 'b'), undefined);
  assert.equal(content.translation('web', 'c', 'en')?.value, 'C', 'c was in the file (with a bad value) and stays');
});

test('dryRun reports without storing anything; merge never removes', () => {
  const { service, content, db } = seeded();
  const version = service.namespace('web').draft_version;
  const r = service.importLocale('web', 'en', { a: 'A!', d: 'D' }, 'x', { mode: 'replace', dryRun: true });
  assert.deepEqual([r.dryRun, r.added, r.updated, r.removed, r.removedKeys], [true, 1, 1, 2, ['b', 'c']]);
  assert.deepEqual(content.allKeys('web').map((k) => k.key), ['a', 'b', 'c'], 'nothing stored');
  assert.equal(content.translation('web', 'a', 'en')?.value, 'A');
  assert.equal(service.namespace('web').draft_version, version, 'draft version untouched');
  assert.equal(db.inTransaction, false);
  const m = service.importLocale('web', 'tr', { a: 'A tr' }, 'x');
  assert.deepEqual([m.mode, m.removed, content.translation('web', 'b', 'tr')?.value], ['merge', 0, 'B tr']);
});

test('API: mode and ?dryRun=true on import', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'POST', url: '/v1/namespaces/web/import', headers: h, payload: { locale: 'en', strings: { a: 'A', b: 'B' } } });
  let res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/import?dryRun=true', headers: h, payload: { locale: 'en', mode: 'replace', strings: { a: 'A' } } });
  assert.deepEqual([res.statusCode, res.json().dryRun, res.json().removed, res.json().removedKeys], [200, true, 1, ['b']]);
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/b', headers: bearer(READ_KEY) })).statusCode, 200, 'dry run kept b');
  res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/import', headers: h, payload: { locale: 'en', mode: 'replace', strings: { a: 'A' } } });
  assert.deepEqual([res.json().dryRun, res.json().removed], [false, 1]);
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/b', headers: bearer(READ_KEY) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/import', headers: h, payload: { locale: 'en', mode: 'wipe', strings: {} } })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/import?dryRun=yes', headers: h, payload: { locale: 'en', strings: {} } })).json().error.code, 'VALIDATION_FAILED');
});

test('import: a new key with a refused value is not created, in either mode, and does not use up the key limit', () => {
  const t = testService({ MAX_KEYS_PER_NAMESPACE: '4' }, tickingClock());
  t.service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [] }, 'x');
  t.service.importLocale('web', 'en', { a: 'A', b: 'B', c: 'C' }, 'x');
  for (const mode of /** @type {const} */ (['merge', 'replace'])) {
    const r = t.service.importLocale('web', 'en', { a: 'A', b: 'B', c: 'C', bad: '{n, plural, one {a}}', d: 'D' }, 'x', { mode });
    assert.deepEqual([r.invalidCount, r.invalid[0].key], [1, 'bad'], mode);
    assert.deepEqual(t.content.allKeys('web').map((k) => k.key).sort(), ['a', 'b', 'c', 'd'], mode);
  }
});

test('one PUT may remove the default value together with every other one', () => {
  const { service, content } = seeded();
  service.upsertKey('web', 'a', { values: { en: null, tr: null } }, 'x');
  assert.deepEqual(content.translationsOfKey('web', 'a'), []);
  assert.throws(() => service.upsertKey('web', 'b', { values: { en: null } }, 'x'), /remove the tr values before the en value/);
  service.upsertKey('web', 'a', { values: { tr: 'yeni {x}', en: 'new {x}' } }, 'x');
  assert.equal(content.translation('web', 'a', 'tr')?.value, 'yeni {x}', 'a new default still comes first');
});
