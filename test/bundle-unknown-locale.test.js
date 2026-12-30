import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testService } from './helpers.js';

test('locales a release does not have are refused without reading the release again', () => {
  const { service, releases } = testService();
  const publish = () => {
    service.createNamespace({ name: 'web', defaultLocale: 'en' }, 'x');
    service.upsertKey('web', 'a', { values: { en: 'A' } }, 'x');
    service.publish('web', {}, 'x');
  };
  publish();
  let reads = 0;
  const content = releases.content.bind(releases);
  releases.content = (ns, number) => { reads++; return content(ns, number); };
  const refused = (/** @type {string} */ locale) => {
    assert.throws(() => service.bundle('web', locale), { code: 'LOCALE_NOT_FOUND' });
    assert.throws(() => service.exportLocale('web', locale, { source: 'published', nested: false }), { code: 'LOCALE_NOT_FOUND' });
  };
  for (const l of ['tr', 'de', 'fr', 'es', 'tr']) refused(l);
  assert.equal(reads, 1, 'one read teaches the locales of the release');

  service.setLocale('web', 'tr', {});
  service.publish('web', {}, 'x');
  assert.equal(JSON.parse(service.bundle('web', 'tr').body).strings.a, 'A', 'a new release is looked at again');
  refused('de');
  assert.equal(reads, 2);

  // Same release number, other locales: the namespace was deleted and created again.
  service.deleteNamespace('web');
  service.createNamespace({ name: 'web', defaultLocale: 'de' }, 'x');
  service.upsertKey('web', 'a', { values: { de: 'D' } }, 'x');
  service.publish('web', {}, 'x');
  service.publish('web', {}, 'x');
  assert.equal(JSON.parse(service.bundle('web', 'de').body).strings.a, 'D');
});
