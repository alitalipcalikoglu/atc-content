import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Config, ConfigError } from '../src/config.js';
import { ContentError } from '../src/domain/errors.js';
import { MtClient } from '../src/net/mt-client.js';
import { READ_KEY, RW_KEY, bearer, buildApp, testConfig, testEnv } from './helpers.js';

const MT = { MT_URL: 'https://mt.example.com/v1/translate?model=fast', MT_API_KEY: 'm'.repeat(40) };
const publicLookup = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
const privateLookup = /** @type {any} */ (async () => [{ address: '10.0.0.7', family: 4 }]);

/**
 * A fake hook: records calls, answers with `answer(body)`.
 * @param {(body: any) => Response|Promise<Response>} answer
 */
function hook(answer) {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = [];
  const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => { calls.push({ url: String(url), init: /** @type {RequestInit} */ (init) }); return answer(JSON.parse(String(init?.body))); });
  return { calls, fetchImpl };
}
/** @param {MtClient} c @param {string} reason */
const failsWith = async (c, reason) => assert.rejects(c.translate({ source: 'x', sourceLocale: 'en', targetLocale: 'tr' }), (e) => e instanceof ContentError && e.code === 'MT_FAILED' && e.statusCode === 502 && /** @type {any} */ (e.details).reason === reason);
const json = (/** @type {unknown} */ body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('Config: MT_* both or neither, https or ALLOW_INSECURE_URLS, host allowlist, timeout range; forceExitMs follows MT_TIMEOUT_MS', () => {
  const c = testConfig(MT);
  assert.deepEqual(c.mt, { url: MT.MT_URL, apiKey: MT.MT_API_KEY, timeoutMs: 5_000, allowedHosts: ['mt.example.com'], allowPrivate: false });
  assert.equal(testConfig().mt, null);
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ MT_URL: MT.MT_URL }, /MT_URL and MT_API_KEY must be set together/);
  bad({ MT_API_KEY: 'k' }, /must be set together/);
  bad({ ...MT, MT_URL: 'http://mt.example.com/t', ALLOW_INSECURE_URLS: '' }, /MT_URL must use https/);
  bad({ ...MT, MT_ALLOWED_HOSTS: 'other.example' }, /not in MT_ALLOWED_HOSTS/);
  bad({ ...MT, MT_TIMEOUT_MS: '100' }, /MT_TIMEOUT_MS/);
  bad({ ...MT, MT_TIMEOUT_MS: '31s' }, /MT_TIMEOUT_MS/);
  assert.deepEqual(testConfig({ ...MT, MT_ALLOWED_HOSTS: 'example.com, Other.example' }).mt?.allowedHosts, ['example.com', 'other.example'], 'a parent domain allows the host');
  assert.equal(testConfig({ ...MT, MT_ALLOW_PRIVATE: 'true' }).mt?.allowPrivate, true);
  assert.equal(c.forceExitMs, 20_000, 'the default MT timeout fits the existing request drain');
  assert.equal(testConfig({ ...MT, MT_TIMEOUT_MS: '12s' }).forceExitMs, 12_000 + 5_000 + 5_000 + 5_000, 'a longer MT timeout lengthens the request drain');
});

test('MtClient: posts { source, sourceLocale, targetLocale } with the bearer key; maps failures to MT_FAILED', async () => {
  const target = testConfig(MT).mt;
  assert.ok(target);
  const ok = hook((b) => json({ translation: `[${b.targetLocale}] ${b.source}` }));
  const client = new MtClient(target, { fetch: ok.fetchImpl, lookup: publicLookup });
  assert.equal(await client.translate({ source: 'Hello', sourceLocale: 'en', targetLocale: 'tr' }), '[tr] Hello');
  assert.equal(ok.calls[0].url, MT.MT_URL);
  assert.equal(ok.calls[0].init.method, 'POST');
  assert.equal(/** @type {Record<string, string>} */ (ok.calls[0].init.headers).authorization, `Bearer ${MT.MT_API_KEY}`);
  assert.deepEqual(JSON.parse(String(ok.calls[0].init.body)), { source: 'Hello', sourceLocale: 'en', targetLocale: 'tr' });
  assert.equal(ok.calls[0].init.redirect, 'error', 'redirects are not followed');

  /** @param {MtClient} c @param {string} reason */
  await failsWith(new MtClient(target, { fetch: hook(() => json({ error: 'down' }, 503)).fetchImpl, lookup: publicLookup }), 'HTTP_503');
  await failsWith(new MtClient(target, { fetch: hook(() => json({ text: 'wrong field' })).fetchImpl, lookup: publicLookup }), 'BAD_RESPONSE');
  await failsWith(new MtClient(target, { fetch: hook(() => json({ translation: '' })).fetchImpl, lookup: publicLookup }), 'BAD_RESPONSE');
  const blocked = hook(() => json({ translation: 'x' }));
  await failsWith(new MtClient(target, { fetch: blocked.fetchImpl, lookup: privateLookup }), 'TARGET_BLOCKED');
  assert.equal(blocked.calls.length, 0, 'a host resolving to a private address is never called');
  await assert.doesNotReject(new MtClient({ ...target, allowPrivate: true }, { fetch: blocked.fetchImpl, lookup: privateLookup }).translate({ source: 'x', sourceLocale: 'en', targetLocale: 'tr' }));
  // AbortSignal.timeout does not keep the event loop alive; the extra timer stands in for the open socket.
  const slow = /** @type {typeof fetch} */ ((_url, init) => new Promise((_resolve, reject) => {
    const socket = setTimeout(() => {}, 5_000);
    init?.signal?.addEventListener('abort', () => { clearTimeout(socket); reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })); });
  }));
  await failsWith(new MtClient({ ...target, timeoutMs: 50 }, { fetch: slow, lookup: publicLookup }), 'TIMEOUT');
});

test('MtClient: the DNS lookup runs inside MT_TIMEOUT_MS; a hung resolver times out, a slow one shortens the call', async () => {
  const target = { url: MT.MT_URL, apiKey: MT.MT_API_KEY, timeoutMs: 600, allowedHosts: ['mt.example.com'], allowPrivate: false };
  const ok = hook(() => json({ translation: 'Merhaba' }));
  // A resolver that never answers; the timer stands in for the pending getaddrinfo call.
  const hung = /** @type {any} */ (() => new Promise(() => { setTimeout(() => {}, 2_000); }));
  const started = Date.now();
  await failsWith(new MtClient(target, { fetch: ok.fetchImpl, lookup: hung }), 'TIMEOUT');
  const took = Date.now() - started;
  assert.ok(took >= 550 && took < 1_500, `ended at the deadline (${took} ms)`);
  assert.equal(ok.calls.length, 0, 'nothing is sent without a resolved address');

  // 400 ms of lookup leaves 200 ms of the 600 ms budget: a 300 ms answer is too late.
  const slowLookup = /** @type {any} */ (() => new Promise((resolve) => setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 400)));
  const late = /** @type {typeof fetch} */ ((_url, init) => new Promise((resolve, reject) => {
    const answer = setTimeout(() => resolve(json({ translation: 'late' })), 300);
    init?.signal?.addEventListener('abort', () => { clearTimeout(answer); reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })); });
  }));
  await failsWith(new MtClient(target, { fetch: late, lookup: slowLookup }), 'TIMEOUT');
  await assert.doesNotReject(new MtClient(target, { fetch: ok.fetchImpl, lookup: slowLookup }).translate({ source: 'x', sourceLocale: 'en', targetLocale: 'tr' }), 'within the budget the call succeeds');
});

test('API: POST .../keys/:key/mt stores a pending mt value; 503 without MT_URL; overwrite, placeholders, four eyes, audit', async (t) => {
  const off = await buildApp();
  t.after(() => off.app.close());
  assert.ok(!(await off.app.inject({ url: '/v1/info' })).json().capabilities.includes('machine-translation'));
  await off.app.inject({ method: 'POST', url: '/v1/namespaces', headers: bearer(RW_KEY), payload: { name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] } });
  await off.app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/hi', headers: bearer(RW_KEY), payload: { values: { en: 'Hi' } } });
  const unavailable = await off.app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hi/mt', headers: bearer(RW_KEY), payload: { target: 'tr' } });
  assert.deepEqual([unavailable.statusCode, unavailable.json().error.code], [503, 'MT_UNAVAILABLE']);

  let answer = (/** @type {any} */ b) => json({ translation: b.source === 'Hello {name}' ? 'Merhaba {name}' : 'Merhaba' });
  const fake = hook((b) => answer(b));
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const cfg = testConfig({ ...MT, ACTOR_KEYS: 'console' });
  const { app } = await buildApp({ ...MT, ACTOR_KEYS: 'console' }, { audit, mt: new MtClient(/** @type {any} */ (cfg.mt), { fetch: fake.fetchImpl, lookup: publicLookup }) });
  t.after(() => app.close());
  assert.ok((await app.inject({ url: '/v1/info' })).json().capabilities.includes('machine-translation'));
  const ali = { ...bearer(RW_KEY), 'x-actor': 'ali' };
  await app.inject({ method: 'POST', url: '/v1/namespaces', headers: ali, payload: { name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }, { locale: 'de' }] } });
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/hello', headers: ali, payload: { values: { en: 'Hello {name}' } } });

  let res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'TR' } });
  assert.equal(res.statusCode, 201, res.body);
  assert.deepEqual([res.json().result, res.json().locale, res.json().sourceLocale, res.json().key.values.tr, res.json().key.origin.tr, res.json().key.review.tr.state], ['added', 'tr', 'en', 'Merhaba {name}', 'mt', 'pending']);
  assert.deepEqual(JSON.parse(String(fake.calls[0].init.body)), { source: 'Hello {name}', sourceLocale: 'en', targetLocale: 'tr' });
  assert.deepEqual([audit.buffer.at(-1)?.action, audit.buffer.at(-1)?.target, audit.buffer.at(-1)?.meta], ['atc-content.translation.mt', { type: 'key', id: 'web/hello' }, { locale: 'tr', sourceLocale: 'en', result: 'added', via: 'console' }]);
  assert.ok(!JSON.stringify(audit.buffer).includes('Merhaba'), 'no translated text in audit');
  const hist = (await app.inject({ url: '/v1/namespaces/web/keys/hello/history?locale=tr', headers: bearer(READ_KEY) })).json().items;
  assert.deepEqual([hist[0].reason, hist[0].actor], ['mt', 'ali']);
  const self = (await app.inject({ method: 'POST', url: '/v1/namespaces/web/review', headers: ali, payload: { decision: 'approve', items: [{ key: 'hello', locale: 'tr' }] } })).json();
  assert.equal(self.skipped[0].code, 'SELF_REVIEW', 'whoever requested the suggestion cannot approve it');

  res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'tr' } });
  assert.deepEqual([res.statusCode, res.json().error.code], [409, 'TRANSLATION_EXISTS']);
  assert.equal(fake.calls.length, 1, 'refused before calling the hook');
  answer = () => json({ translation: 'Selam {name}' });
  res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'tr', overwrite: true } });
  assert.deepEqual([res.statusCode, res.json().result, res.json().key.values.tr], [200, 'updated', 'Selam {name}']);
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/hello', headers: ali, payload: { values: { tr: 'Merhaba {name}!' } } });
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/hello', headers: bearer(READ_KEY) })).json().key.origin.tr, 'human', 'a human edit clears the mt origin');

  answer = () => json({ translation: 'Hallo {nom}' });
  res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'de' } });
  assert.deepEqual([res.statusCode, res.json().error.code, res.json().error.details.reason], [502, 'MT_FAILED', 'PLACEHOLDER_MISMATCH']);
  assert.equal((await app.inject({ url: '/v1/namespaces/web/keys/hello', headers: bearer(READ_KEY) })).json().key.values.de, undefined, 'nothing stored');
  answer = () => json({ error: { code: 'QUOTA', message: 'over quota' } }, 429);
  res = await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'de' } });
  assert.deepEqual([res.statusCode, res.json().error.details.reason], [502, 'QUOTA']);

  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'en' } })).json().error.code, 'INVALID_VALUE');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: ali, payload: { target: 'fr' } })).json().error.code, 'LOCALE_NOT_FOUND');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/hello/mt', headers: bearer(READ_KEY), payload: { target: 'de' } })).statusCode, 403);
  await app.inject({ method: 'PUT', url: '/v1/namespaces/web/keys/empty', headers: ali, payload: {} });
  assert.equal((await app.inject({ method: 'POST', url: '/v1/namespaces/web/keys/empty/mt', headers: ali, payload: { target: 'de' } })).json().error.code, 'DEFAULT_REQUIRED');
});

test('storeMt: a source changed during the call is refused', async () => {
  const { testService } = await import('./helpers.js');
  const { service } = testService();
  service.createNamespace({ name: 'web', defaultLocale: 'en', locales: [{ locale: 'tr' }] }, 'x');
  service.upsertKey('web', 'k', { values: { en: 'One' } }, 'x');
  const req = service.mtRequest('web', 'k', 'tr', false);
  service.upsertKey('web', 'k', { values: { en: 'Two' } }, 'x');
  assert.throws(() => service.storeMt('web', 'k', req, 'Bir', 'x', false), (e) => e instanceof ContentError && e.code === 'MT_FAILED' && /** @type {any} */ (e.details).reason === 'SOURCE_CHANGED');
});
