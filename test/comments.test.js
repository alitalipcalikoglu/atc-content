import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { ContentError } from '../src/domain/errors.js';
import { ContentService } from '../src/domain/content-service.js';
import { READ_KEY, RW_KEY, WRITE_KEY, bearer, buildApp, testService, tickingClock } from './helpers.js';

/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ContentError && e.code === code;

test('comments: add, list newest first, delete by author or admin, gone with the key', () => {
  const { service, content } = testService(undefined, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
  service.upsertKey('web', 'k', { values: { en: 'K' } }, 'x');
  const a = service.addComment('web', 'k', { text: '  Too long for the button  ', mediaId: 'f_123' }, 'ali');
  const b = service.addComment('web', 'k', { text: 'Agreed' }, 'ayse');
  assert.deepEqual([a.text, a.media_id, a.author, b.media_id], ['Too long for the button', 'f_123', 'ali', null], 'text is trimmed; the media id is kept as given');
  assert.deepEqual(service.comments('web', 'k', { limit: 10 }).map((c) => c.id), [b.id, a.id]);
  assert.deepEqual(service.comments('web', 'k', { limit: 10, before: b.id }).map((c) => c.id), [a.id]);
  assert.throws(() => service.addComment('web', 'k', { text: '   ' }, 'x'), fails('INVALID_VALUE'));
  assert.throws(() => service.addComment('web', 'k', { text: 'x'.repeat(2_001) }, 'x'), fails('INVALID_VALUE'));
  assert.throws(() => service.addComment('web', 'nope', { text: 'x' }, 'x'), fails('KEY_NOT_FOUND'));
  assert.throws(() => service.deleteComment('web', 'k', a.id, 'ayse', false), fails('FORBIDDEN'), 'not the author');
  service.deleteComment('web', 'k', a.id, 'ali', false);
  service.deleteComment('web', 'k', b.id, 'ops', true);
  assert.throws(() => service.deleteComment('web', 'k', b.id, 'ops', true), fails('COMMENT_NOT_FOUND'));
  service.addComment('web', 'k', { text: 'again' }, 'x');
  service.deleteKey('web', 'k');
  service.upsertKey('web', 'k', { values: { en: 'K' } }, 'x');
  assert.equal(content.commentCount('web', 'k'), 0, 'a recreated key has no old comments');
});

test('comments: at most COMMENTS_PER_KEY per key', () => {
  const { service } = testService(undefined, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
  service.upsertKey('web', 'k', { values: { en: 'K' } }, 'x');
  for (let i = 0; i < ContentService.COMMENTS_PER_KEY; i++) service.addComment('web', 'k', { text: `c${i}` }, 'x');
  assert.throws(() => service.addComment('web', 'k', { text: 'one more' }, 'x'), fails('LIMIT_EXCEEDED'));
});

test('API: comments routes, roles, author or admin delete, audit without the text', async (t) => {
  const ADMIN = 'z'.repeat(40);
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const { app } = await buildApp({ CONTENT_API_KEYS: `console:${RW_KEY},viewer:${READ_KEY}:read,translator:${WRITE_KEY}:write,ops:${ADMIN}:admin`, ACTOR_KEYS: 'console' }, { audit });
  t.after(() => app.close());
  const ali = { ...bearer(RW_KEY), 'x-actor': 'ali' };
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: ali, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/k', headers: ali, payload: { values: { en: 'K' } } });
  let res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/k/comments', headers: ali, payload: { text: 'secret wording here', mediaId: 'scr-1' } });
  assert.equal(res.statusCode, 201, res.body);
  const c1 = res.json().comment;
  assert.deepEqual([c1.author, c1.text, c1.mediaId, typeof c1.createdAt], ['ali', 'secret wording here', 'scr-1', 'string']);
  const created = audit.buffer.at(-1);
  assert.deepEqual([created?.action, created?.target, created?.meta], ['atc-content.comment.create', { type: 'key', id: 'web/k' }, { comment: c1.id, media: true, via: 'console' }]);
  assert.ok(!JSON.stringify(audit.buffer).includes('secret wording'), 'audit never carries the comment text');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/k/comments', headers: bearer(READ_KEY), payload: { text: 'x' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/k/comments', headers: ali, payload: { text: 'x', mediaId: '../etc/passwd' } })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/k/comments', headers: ali, payload: { text: 'x'.repeat(2_001) } })).json().error.code, 'VALIDATION_FAILED');
  const c2 = (await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/k/comments', headers: bearer(WRITE_KEY), payload: { text: 'second' } })).json().comment;

  res = await app.inject({ url: '/v1/namespaces/web/keys/k/comments?limit=1', headers: bearer(READ_KEY) });
  assert.deepEqual(res.json().items.map((/** @type {any} */ c) => c.id), [c2.id]);
  res = await app.inject({ url: `/v1/namespaces/web/keys/k/comments?limit=1&cursor=${res.json().nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.json().items.map((/** @type {any} */ c) => c.id), res.json().nextCursor], [[c1.id], null]);
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/k/comments?cursor=%%%', headers: bearer(READ_KEY) })).json().error.code, 'INVALID_CURSOR');

  res = await app.inject({ method: 'DELETE', url: `/v1/namespaces/web/keys/k/comments/${c1.id}`, headers: bearer(WRITE_KEY) });
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'FORBIDDEN'], 'translator is not the author');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/namespaces/web/keys/k/comments/${c1.id}`, headers: ali })).statusCode, 204);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/namespaces/web/keys/k/comments/${c2.id}`, headers: bearer(ADMIN) })).statusCode, 204, 'an admin key deletes any comment');
  assert.deepEqual(audit.buffer.at(-1)?.meta, { comment: c2.id, asAdmin: true });
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/namespaces/web/keys/k/comments/${c2.id}`, headers: bearer(ADMIN) })).json().error.code, 'COMMENT_NOT_FOUND');
});
