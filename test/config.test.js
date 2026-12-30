import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults and key roles', () => {
  const c = Config.fromEnv(testEnv());
  assert.equal(c.port, 0);
  assert.equal(Config.fromEnv(testEnv({ PORT: '' })).port, 3013);
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['console', 'readwrite'], ['web-app', 'read'], ['translator', 'write']]);
  assert.equal(c.publicBundles, false);
  assert.equal(Config.fromEnv(testEnv({ CONTENT_PUBLIC_BUNDLES: 'true' })).publicBundles, true);
  assert.deepEqual(c.limits, { maxValueLength: 4096, maxKeysPerNamespace: 20000, maxLocalesPerNamespace: 50, releaseRetention: 100, publishRequiresReview: false, historyKeep: 50 });
  assert.equal(c.audit, null);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.limits));
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ CONTENT_API_KEYS: '' }, /CONTENT_API_KEYS is required/);
  bad({ CONTENT_API_KEYS: 'a:short' }, /at least 32/);
  bad({ CONTENT_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  bad({ WEBHOOK_OUT_URL: 'http://h:3009', WEBHOOK_OUT_API_KEY: 'k', ALLOW_INSECURE_URLS: '' }, /ALLOW_INSECURE_URLS/);
  assert.deepEqual(Config.fromEnv(testEnv({ CONTENT_API_KEYS: `ops:${'z'.repeat(40)}:admin` })).apiKeys.map((k) => k.role), ['admin'], 'admin is a role');
  bad({ CONTENT_API_KEYS: `a:${'a'.repeat(40)}:read:Bad_NS` }, /invalid namespace/);
  bad({ CONTENT_API_KEYS: `a:${'a'.repeat(40)}:read:web:more` }, /id:secret\[:role/);
  bad({ CONTENT_API_KEYS: `a:${'a'.repeat(40)},b:${'a'.repeat(40)}` }, /unique/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
  bad({ AUDIT_URL: 'http://audit' }, /must be set together/);
  bad({ RELEASE_RETENTION: '0' }, /RELEASE_RETENTION/);
  bad({ HISTORY_KEEP: '0' }, /HISTORY_KEEP/);
  bad({ HISTORY_KEEP: '10001' }, /HISTORY_KEEP/);
});

test('Config: WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY come together', () => {
  assert.equal(Config.fromEnv(testEnv()).webhookOut, null);
  assert.equal(Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'http://h:3009/', WEBHOOK_OUT_API_KEY: 'k' })).webhookOut?.url, 'http://h:3009');
  assert.throws(() => Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'http://h' })), ConfigError);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
