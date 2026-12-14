import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentApi } from '../src/http/content-api.js';
import { READ_KEY, RW_KEY, bearer, buildApp, testService } from './helpers.js';

test('ContentApi.matches: If-None-Match lists, weak form and * match; nothing else does', () => {
  const etag = '"e"';
  assert.equal(ContentApi.matches(etag, etag), true);
  assert.equal(ContentApi.matches('W/"e"', etag), true);
  assert.equal(ContentApi.matches('"a", "e"', etag), true);
  assert.equal(ContentApi.matches('*', etag), true);
  assert.equal(ContentApi.matches('"other"', etag), false);
  assert.equal(ContentApi.matches(undefined, etag), false);
  assert.equal(ContentApi.matches('', etag), false);
});

test('bundle ETag: two publishes in the same second get different ETags', () => {
  const { service } = testService(undefined, () => 1_700_000_000_000);
  service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
  service.upsertKey('web', 'a', { values: { en: 'A' } }, 'x');
  service.publish('web', {}, 'x');
  const first = service.bundle('web', 'en').etag;
  service.upsertKey('web', 'a', { values: { en: 'B' } }, 'x');
  service.publish('web', {}, 'x');
  const second = service.bundle('web', 'en').etag;
  assert.notEqual(first, second, 'the clock did not move, the ETag did');
  assert.match(second, /^"[A-Za-z0-9_-]{32}"$/, 'strong (no W/ prefix)');
});

test('API: bundles answer If-None-Match with 304; no Last-Modified, If-Modified-Since is ignored', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: h, payload: { values: { en: 'A' } } });
  await app.inject({ method: 'POST', url: '/v1/namespaces/web/publish', headers: h, payload: {} });
  const first = await app.inject({ url: '/v1/bundles/web/en', headers: bearer(READ_KEY) });
  assert.equal(first.headers['last-modified'], undefined);
  const etag = String(first.headers.etag);
  let res = await app.inject({ url: '/v1/bundles/web/en', headers: { ...bearer(READ_KEY), 'if-none-match': etag } });
  assert.deepEqual([res.statusCode, res.body, res.headers.etag, res.headers['last-modified']], [304, '', etag, undefined]);
  res = await app.inject({ url: '/v1/bundles/web/en', headers: { ...bearer(READ_KEY), 'if-modified-since': 'Fri, 01 Jan 2100 00:00:00 GMT' } });
  assert.equal(res.statusCode, 200, 'a date alone never gives 304');
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: h, payload: { values: { en: 'B' } } });
  await app.inject({ method: 'POST', url: '/v1/namespaces/web/publish', headers: h, payload: {} });
  res = await app.inject({ url: '/v1/bundles/web/en', headers: { ...bearer(READ_KEY), 'if-none-match': etag } });
  assert.deepEqual([res.statusCode, res.json().strings.a], [200, 'B'], 'a new publish changes the ETag');
});
