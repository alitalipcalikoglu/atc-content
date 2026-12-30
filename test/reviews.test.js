import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Config, ConfigError } from '../src/config.js';
import { ContentError } from '../src/domain/errors.js';
import { ApiKeyAuth } from '../src/http/api-key-auth.js';
import { ACTORS, READ_KEY, RW_KEY, WRITE_KEY, as, bearer, buildApp, testEnv, testService, tickingClock } from './helpers.js';

/** @param {string} code */
const fails = (code) => (/** @type {unknown} */ e) => e instanceof ContentError && e.code === code;

test('REVIEWER_ROLE: default readwrite, validated, ranked read < write < readwrite < admin', () => {
  assert.equal(Config.fromEnv(testEnv()).reviewerRole, 'readwrite');
  assert.equal(Config.fromEnv(testEnv({ REVIEWER_ROLE: 'admin' })).reviewerRole, 'admin');
  assert.throws(() => Config.fromEnv(testEnv({ REVIEWER_ROLE: 'read' })), (e) => e instanceof ConfigError && /REVIEWER_ROLE/.test(e.message));
  assert.deepEqual(['read', 'write', 'readwrite', 'admin'].map((r) => ApiKeyAuth.atLeast(r, 'readwrite')), [false, false, true, true]);
  assert.equal(ApiKeyAuth.atLeast(undefined, 'write'), false);
  assert.equal(ApiKeyAuth.atLeast('owner', 'write'), false);
});

test('assignReview: assign, clear, the writer cannot be assigned, survives a value change', () => {
  const { service, content } = testService(undefined, tickingClock());
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr-CY' }] }, 'x');
  service.upsertKey('web', 'k', { values: { en: 'K' } }, 'dev');
  service.upsertKey('web', 'k', { values: { 'tr-CY': 'K tr' } }, 'translator');
  const row = service.assignReview('web', 'k:tr-cy', 'lead', 'pm');
  assert.deepEqual([row.locale, row.assignee, row.assigned_by, typeof row.assigned_at], ['tr-CY', 'lead', 'pm', 'number'], 'the locale in the id is canonicalised');
  assert.throws(() => service.assignReview('web', 'k:tr-CY', 'translator', 'pm'), fails('INVALID_VALUE'));
  assert.throws(() => service.assignReview('web', 'nope:en', 'lead', 'pm'), fails('REVIEW_NOT_FOUND'));
  assert.throws(() => service.assignReview('web', 'k:xx-yy-zz', 'lead', 'pm'), fails('REVIEW_NOT_FOUND'));
  service.upsertKey('web', 'k', { values: { 'tr-CY': 'K tr 2' } }, 'translator');
  assert.deepEqual([content.translation('web', 'k', 'tr-CY')?.review, content.translation('web', 'k', 'tr-CY')?.assignee], ['pending', 'lead'], 'a change resets the review, not the assignment');
  const cleared = service.assignReview('web', 'k:tr-CY', null, 'pm');
  assert.deepEqual([cleared.assignee, cleared.assigned_by, cleared.assigned_at], [null, null, null]);
});

test('API: PATCH .../reviews/:id and GET /v1/reviews across namespaces with scopes and cursor', async (t) => {
  const SCOPED = 's'.repeat(40);
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const { app } = await buildApp({ CONTENT_API_KEYS: `console:${RW_KEY},viewer:${READ_KEY}:read,translator:${WRITE_KEY}:write,site:${SCOPED}:read:shop`, ...ACTORS }, { audit });
  t.after(() => app.close());
  const pm = { ...bearer(RW_KEY), ...as('pm') };
  for (const ns of ['shop', 'web']) {
    await app.inject({ method: 'POST', url: '/v1/namespaces', headers: pm, payload: { name: ns, defaultLocale: 'en', locales: [{ locale: 'tr' }] } });
    await app.inject({ method: 'PUT', url: `/v1/namespaces/${ns}/keys/a`, headers: pm, payload: { values: { en: 'A' } } });
    await app.inject({ method: 'PUT', url: `/v1/namespaces/${ns}/keys/a`, headers: bearer(WRITE_KEY), payload: { values: { tr: 'A tr' } } });
  }
  let res = await app.inject({ method: 'PATCH', url: '/v1/namespaces/web/reviews/a:tr', headers: pm, payload: { assignee: 'lead.ayse' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().review.id, res.json().review.assignee, res.json().review.assignedBy, res.json().review.state], ['a:tr', 'lead.ayse', 'pm', 'pending']);
  assert.deepEqual([audit.buffer.at(-1)?.action, audit.buffer.at(-1)?.target, audit.buffer.at(-1)?.meta], ['atc-content.review.assign', { type: 'key', id: 'web/a' }, { locale: 'tr', assignee: 'lead.ayse', via: 'console' }]);
  await app.inject({ method: 'PATCH', url: '/v1/namespaces/shop/reviews/a:tr', headers: pm, payload: { assignee: 'lead.ayse' } });
  await app.inject({ method: 'PATCH', url: '/v1/namespaces/shop/reviews/a:en', headers: pm, payload: { assignee: 'other' } });
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/namespaces/web/reviews/a:tr', headers: pm, payload: { assignee: 'translator' } })).json().error.code, 'INVALID_VALUE');
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/namespaces/web/reviews/a:de', headers: pm, payload: { assignee: 'x' } })).json().error.code, 'REVIEW_NOT_FOUND');
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/namespaces/web/reviews/a', headers: pm, payload: { assignee: 'x' } })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/namespaces/web/reviews/a:tr', headers: bearer(READ_KEY), payload: { assignee: 'x' } })).statusCode, 403);

  res = await app.inject({ url: '/v1/reviews?assignee=lead.ayse&state=pending&limit=1', headers: bearer(READ_KEY) });
  assert.deepEqual(res.json().items.map((/** @type {any} */ r) => `${r.namespace}/${r.id}`), ['shop/a:tr']);
  res = await app.inject({ url: `/v1/reviews?assignee=lead.ayse&state=pending&limit=1&cursor=${res.json().nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.json().items.map((/** @type {any} */ r) => `${r.namespace}/${r.id}`), res.json().nextCursor], [['web/a:tr'], null]);
  assert.deepEqual((await app.inject({ url: '/v1/reviews?state=pending&namespace=shop', headers: bearer(READ_KEY) })).json().items.map((/** @type {any} */ r) => r.id), ['a:en', 'a:tr']);
  assert.deepEqual((await app.inject({ url: '/v1/reviews?assignee=lead.ayse', headers: bearer(SCOPED) })).json().items.map((/** @type {any} */ r) => r.namespace), ['shop'], 'a scoped key only sees its namespaces');
  assert.equal((await app.inject({ url: '/v1/reviews?namespace=web', headers: bearer(SCOPED) })).statusCode, 403);
  assert.equal((await app.inject({ url: '/v1/reviews?cursor=eyJucyI6MX0', headers: bearer(READ_KEY) })).json().error.code, 'INVALID_CURSOR');
  assert.equal((await app.inject({ url: '/v1/reviews?state=done', headers: bearer(READ_KEY) })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/a', headers: bearer(READ_KEY) })).json().key.review.tr.assignee, 'lead.ayse');

  // Four eyes still apply to the assignee: the translator cannot approve their own value even with the role.
  const self = await app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers: { ...bearer(RW_KEY), ...as('translator') }, payload: { decision: 'approve', items: [{ key: 'a', locale: 'tr' }] } });
  assert.equal(self.json().skipped[0].code, 'SELF_REVIEW');
  const denied = await app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers: bearer(WRITE_KEY), payload: { decision: 'approve', items: 'not even valid' } });
  assert.deepEqual([denied.statusCode, denied.json().error.code], [403, 'FORBIDDEN'], 'the reviewer-role check runs before body validation');
  const reject = await app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers: bearer(WRITE_KEY), payload: { decision: 'reject', items: [{ key: 'a', locale: 'en' }] } });
  assert.deepEqual([reject.statusCode, reject.json().error.code], [403, 'FORBIDDEN'], 'rejecting is a verdict too: it needs REVIEWER_ROLE');
});

test('reviewer gate: below REVIEWER_ROLE every verdict (approve, reject, anything) is refused before validation', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: bearer(WRITE_KEY), payload: { values: { en: 'A' } } });
  const post = (/** @type {Record<string, string>} */ headers, /** @type {unknown} */ decision) => app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers, payload: { decision, items: [{ key: 'a', locale: 'en' }] } });
  for (const decision of ['approve', 'reject', ['approve'], 'maybe']) {
    const res = await post(bearer(WRITE_KEY), decision);
    assert.deepEqual([res.statusCode, res.json().error.code], [403, 'FORBIDDEN'], `${JSON.stringify(decision)} with a write key`);
  }
  let res = await post(h, ['approve']);
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'VALIDATION_FAILED'], 'a reviewer-role key with a malformed decision gets the schema error');
  res = await post(h, 'reject');
  assert.deepEqual([res.statusCode, res.json().updated], [200, 1], 'a reviewer-role key rejects');
});

test('REVIEWER_ROLE: lowered to write, a write key approves and rejects; raised to admin, readwrite cannot reject', async (t) => {
  const ADMIN = 'a'.repeat(40);
  const keys = `console:${RW_KEY},root:${ADMIN}:admin,translator:${WRITE_KEY}:write`;
  for (const [role, key, status] of /** @type {const} */ ([['write', WRITE_KEY, 200], ['admin', RW_KEY, 403], ['admin', ADMIN, 200]])) {
    const { app } = await buildApp({ CONTENT_API_KEYS: keys, REVIEWER_ROLE: role });
    t.after(() => app.close());
    await app.inject({ method: 'POST', url: '/v1/namespaces', headers: bearer(ADMIN), payload: { name: 'web', defaultLocale: 'en' } });
    await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: { ...bearer(ADMIN), ...as('dev') }, payload: { values: { en: 'A' } } });
    for (const decision of ['reject', 'approve']) {
      const res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers: { ...bearer(key), ...as('lead') }, payload: { decision, items: [{ key: 'a', locale: 'en' }] } });
      assert.equal(res.statusCode, status, `REVIEWER_ROLE=${role}, ${decision}`);
    }
  }
});

test('REVIEWER_ROLE gates a rollback that restores the draft (values come back approved); a plain rollback needs write', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: h, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: h, payload: { values: { en: 'A' } } });
  await app.inject({ method: 'POST', url: '/v1/namespaces/web/publish', headers: h, payload: {} });
  const rollback = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ body) => app.inject({ method: 'POST', url: '/v1/namespaces/web/rollback', headers: bearer(key), payload: body });
  for (const restoreDraft of [true, 'yes', 1]) {
    const res = await rollback(WRITE_KEY, { release: 1, restoreDraft });
    assert.deepEqual([res.statusCode, res.json().error.code], [403, 'FORBIDDEN'], `restoreDraft ${JSON.stringify(restoreDraft)} with a write key`);
  }
  assert.equal((await rollback(WRITE_KEY, { release: 1 })).statusCode, 201);
  assert.equal((await rollback(WRITE_KEY, { release: 1, restoreDraft: false })).statusCode, 201);
  assert.equal((await rollback(RW_KEY, { release: 1, restoreDraft: true })).statusCode, 201);
});

test('four eyes: a key that acts for people cannot review its own value by leaving X-Actor out', async (t) => {
  const { app } = await buildApp({ ...ACTORS });
  t.after(() => app.close());
  const ali = { ...bearer(RW_KEY), ...as('ali') };
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: ali, payload: { name: 'web', defaultLocale: 'en' } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/a', headers: ali, payload: { values: { en: 'A' } } });
  const review = (/** @type {Record<string, string>} */ headers) => app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers, payload: { decision: 'approve', items: [{ key: 'a', locale: 'en' }] } });
  const state = async () => (await app.inject({ url: '/v1/namespaces/web/keys/a', headers: bearer(RW_KEY) })).json().key.review.en.state;
  assert.equal((await review(ali)).json().skipped[0].code, 'SELF_REVIEW');
  assert.deepEqual([(await review(bearer(RW_KEY))).json().error?.code, await state()], ['ACTOR_REQUIRED', 'pending'], 'not taken for the key, which is someone else');
  assert.deepEqual([(await review({ ...bearer(RW_KEY), 'x-actor': 'lead' })).json().error?.code, await state()], ['ACTOR_REQUIRED', 'pending'], 'nor for a name nobody proved');
  assert.equal((await review({ ...bearer(RW_KEY), ...as('lead') })).statusCode, 200);
  assert.equal(await state(), 'approved');
});
