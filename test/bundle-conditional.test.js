import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentApi } from '../src/http/content-api.js';
import { READ_KEY, RW_KEY, bearer, buildApp } from './helpers.js';

test('ContentApi.notModified: If-None-Match wins; If-Modified-Since at second resolution; bad dates ignored', () => {
  const at = Date.parse('2026-11-03T10:00:00.700Z');
  const etag = '"e"';
  assert.equal(ContentApi.notModified({ 'if-modified-since': 'Tue, 03 Nov 2026 10:00:00 GMT' }, etag, at), true, 'same second');
  assert.equal(ContentApi.notModified({ 'if-modified-since': 'Tue, 03 Nov 2026 10:05:00 GMT' }, etag, at), true);
  assert.equal(ContentApi.notModified({ 'if-modified-since': 'Tue, 03 Nov 2026 09:59:59 GMT' }, etag, at), false);
  assert.equal(ContentApi.notModified({ 'if-modified-since': 'not a date' }, etag, at), false);
  assert.equal(ContentApi.notModified({ 'if-none-match': '"other"', 'if-modified-since': 'Tue, 03 Nov 2026 10:05:00 GMT' }, etag, at), false, 'a present If-None-Match decides alone');
  assert.equal(ContentApi.notModified({ 'if-none-match': etag, 'if-modified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' }, etag, at), true);
  assert.equal(ContentApi.notModified({}, etag, at), false);
});

test('API: bundles carry Last-Modified (the release time) and answer If-Modified-Since with 304', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: h, payload: { values: { en: 'A' } } });
  await app.inject({ method: 'POST', url: '/v1/namespaces/web/publish', headers: h, payload: {} });
  const first = await app.inject({ url: '/v1/bundles/web/en', headers: bearer(READ_KEY) });
  const lastModified = String(first.headers['last-modified']);
  assert.equal(lastModified, new Date(first.json().publishedAt).toUTCString());
  let res = await app.inject({ url: '/v1/bundles/web/en', headers: { ...bearer(READ_KEY), 'if-modified-since': lastModified } });
  assert.deepEqual([res.statusCode, res.body, res.headers['last-modified'], res.headers.etag], [304, '', lastModified, first.headers.etag]);
  res = await app.inject({ url: '/v1/bundles/web/en', headers: { ...bearer(READ_KEY), 'if-modified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' } });
  assert.equal(res.statusCode, 200);
  res = await app.inject({ url: '/v1/bundles/web/en', headers: { ...bearer(READ_KEY), 'if-modified-since': lastModified, 'if-none-match': '"stale"' } });
  assert.equal(res.statusCode, 200, 'a stale ETag beats a fresh date');
});
