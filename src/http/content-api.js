import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { Actor } from '@atc-web/atc-service-core/actor';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { ContentService } from '../domain/content-service.js';
import { ContentError } from '../domain/errors.js';
import { Cursors } from './cursors.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';
import { MtClient } from '../net/mt-client.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/**
 * HTTP surface: draft editing, import/export and releases (write role to change, read role to
 * look), plus published bundles for applications (read role, or anonymous when public bundles
 * are on).
 */
export class ContentApi {
  static READY_CACHE_MS = 10_000;
  static BUNDLE_CACHE_CONTROL = 'public, max-age=60';
  /** Default page size of `GET /v1/namespaces` (max 500). */
  static NAMESPACES_PAGE = 200;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {ContentService} deps.service
   * @param {import('../store/content-store.js').ContentStore} deps.content
   * @param {import('../store/release-store.js').ReleaseStore} deps.releases
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('@atc-web/atc-service-core/events').EventPublisher} [deps.publisher]
   * @param {MtClient|null} [deps.mt]  Machine translation hook; built from `config.mt` when not given.
   */
  constructor({ config, audit, publisher, service, content, releases, db, version, logger, mt }) {
    this.config = config;
    this.audit = audit;
    this.publisher = publisher ?? null;
    this.service = service;
    this.content = content;
    this.releases = releases;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys, { publicReads: config.publicBundles });
    this.actor = new Actor({ service: 'atc-content', actors: config.actors });
    this.mt = mt !== undefined ? mt : config.mt ? new MtClient(config.mt) : null;
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: config.bodyLimit,
      // A key is up to 128 characters, and a client may percent-encode each of them; the default of 100 answered 414.
      routerOptions: { maxParamLength: 128 * 3 },
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKey', null);
    app.setErrorHandler(createErrorHandler(ContentError));
    app.addHook('onSend', this.actor.auditHook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: ContentApi.READY_CACHE_MS });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-content',
      version: this.version,
      capabilities: ['locale-fallback', 'placeholder-check', 'releases', 'bundle-etag', 'import-export', 'icu-messages', 'review', 'history', 'comments', 'release-diff', 'translation-memory', ...(this.mt ? ['machine-translation'] : []), ...(config.publicBundles ? ['public-bundles'] : [])],
      schemaVersion: this.db.schemaVersion,
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }

  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    api.addHook('onRequest', this.actor.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey ? `key:${request.apiKey.id}` : `ip:${request.ip}`,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    const scoped = async (/** @type {FastifyRequest} */ request) => ApiKeyAuth.assertNamespaceScope(request);
    const read = { preValidation: [ApiKeyAuth.require('read'), scoped] };
    const write = { preValidation: [ApiKeyAuth.require('write'), scoped] };
    const p = (/** @type {FastifyRequest} */ r) => /** @type {{ ns: string, key: string, locale: string, number: string }} */ (r.params);
    const actor = (/** @type {FastifyRequest} */ r) => this.actor.of(r);
    const nsView = (/** @type {string} */ name) => { const n = s.namespace(name); return Views.namespace(n, s.summary(n)); };
    const keyView = (/** @type {string} */ ns, /** @type {string} */ key) => Views.key(s.key(ns, key), this.content.translationsOfKey(ns, key), s.namespace(ns).default_locale);
    const nsTarget = (/** @type {FastifyRequest} */ r) => ({ type: 'namespace', id: p(r).ns });
    const keyTarget = (/** @type {FastifyRequest} */ r) => ({ type: 'key', id: `${p(r).ns}/${p(r).key}` });

    // ---- namespaces
    api.get('/namespaces', { ...read, schema: { querystring: Schemas.namespacesQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : ContentApi.NAMESPACES_PAGE;
      const rows = this.content.namespacesPage({ after: Cursors.name(q.cursor), limit: limit + 1, only: request.apiKey?.scopes ?? null });
      const page = rows.slice(0, limit);
      return { items: page.map((n) => Views.namespace(n, s.summary(n))), nextCursor: rows.length > limit ? Cursors.ofName(page.at(-1)?.name) : null };
    });

    api.post('/namespaces', { config: { idempotent: true, audit: AuditClient.route('atc-content.namespace.create', (_r, b) => ({ type: 'namespace', id: b.namespace.name }), (_r, b) => ({ defaultLocale: b.namespace.defaultLocale, locales: b.namespace.locales.map((/** @type {any} */ l) => l.locale) })) }, ...write, schema: { body: Schemas.createNamespace } }, async (request, reply) => {
      const row = s.createNamespace(/** @type {any} */ (request.body), actor(request));
      reply.header('location', `/v1/namespaces/${row.name}`);
      return reply.code(201).send({ namespace: nsView(row.name) });
    });

    api.get('/namespaces/:ns', { ...read, schema: { params: Schemas.nsParams } }, async (request) => ({ namespace: nsView(p(request).ns) }));

    api.patch('/namespaces/:ns', { config: { audit: AuditClient.route('atc-content.namespace.update', nsTarget, (r) => ({ patch: r.body })) }, ...write, schema: { params: Schemas.nsParams, body: Schemas.patchNamespace } }, async (request) => {
      const { mismatched, mismatchedCount } = s.updateNamespace(p(request).ns, /** @type {any} */ (request.body), actor(request));
      return { namespace: nsView(p(request).ns), mismatched, mismatchedCount };
    });

    api.delete('/namespaces/:ns', { config: { audit: AuditClient.route('atc-content.namespace.delete', nsTarget) }, ...write, schema: { params: Schemas.nsParams } }, async (request, reply) => {
      s.deleteNamespace(p(request).ns);
      return reply.code(204).send();
    });

    // ---- locales
    api.put('/namespaces/:ns/locales/:locale', { config: { audit: AuditClient.route('atc-content.locale.upsert', nsTarget, (r, b) => ({ locale: b.locale, fallback: /** @type {any} */ (r.body)?.fallback ?? null, created: b.created })) }, ...write, schema: { params: Schemas.localeParams, body: Schemas.putLocale } }, async (request, reply) => {
      const { created, locale } = s.setLocale(p(request).ns, p(request).locale, /** @type {any} */ (request.body ?? {}), actor(request));
      return reply.code(created ? 201 : 200).send({ created, locale, namespace: nsView(p(request).ns) });
    });

    api.delete('/namespaces/:ns/locales/:locale', { config: { audit: AuditClient.route('atc-content.locale.delete', nsTarget, (r) => ({ locale: p(r).locale })) }, ...write, schema: { params: Schemas.localeParams } }, async (request, reply) => {
      s.deleteLocale(p(request).ns, p(request).locale);
      return reply.code(204).send();
    });

    // ---- keys
    api.get('/namespaces/:ns/keys', { ...read, schema: { params: Schemas.nsParams, querystring: Schemas.keysQuery } }, async (request) => {
      const q = /** @type {Record<string, string|undefined>} */ (request.query);
      const ns = s.namespace(p(request).ns);
      const missing = q.missing ? s.localeOf(ns.name, q.missing) : undefined;
      const limit = q.limit ? Number(q.limit) : 50;
      const reviewLocale = q.reviewLocale ? s.localeOf(ns.name, q.reviewLocale) : undefined;
      const rows = this.content.listKeys(ns.name, { q: q.q, missing, review: q.review, reviewLocale, after: Cursors.name(q.cursor), limit: limit + 1 });
      const page = rows.slice(0, limit);
      return { items: page.map((k) => Views.key(k, this.content.translationsOfKey(ns.name, k.key), ns.default_locale)), nextCursor: rows.length > limit ? Cursors.ofName(page.at(-1)?.key) : null };
    });

    api.get('/namespaces/:ns/keys/:key', { ...read, schema: { params: Schemas.keyParams } }, async (request) => ({ key: keyView(p(request).ns, p(request).key) }));

    api.get('/namespaces/:ns/keys/:key/history', { ...read, schema: { params: Schemas.keyParams, querystring: Schemas.historyQuery } }, async (request) => {
      const q = /** @type {{ locale?: string, limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.history(p(request).ns, p(request).key, { locale: q.locale, before: Cursors.id(q.cursor), limit: limit + 1 });
      const page = rows.slice(0, limit);
      return { items: page.map(Views.history), nextCursor: rows.length > limit ? Cursors.ofId(page.at(-1)) : null };
    });

    // ---- comments
    api.post('/namespaces/:ns/keys/:key/comments', { config: { audit: AuditClient.route('atc-content.comment.create', keyTarget, (_r, b) => ({ comment: b.comment.id, media: b.comment.mediaId !== null })) }, ...write, schema: { params: Schemas.keyParams, body: Schemas.addComment } }, async (request, reply) => {
      const row = s.addComment(p(request).ns, p(request).key, /** @type {{ text: string, mediaId?: string }} */ (request.body), actor(request));
      return reply.code(201).send({ comment: Views.comment(row) });
    });

    api.get('/namespaces/:ns/keys/:key/comments', { ...read, schema: { params: Schemas.keyParams, querystring: Schemas.commentsQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.comments(p(request).ns, p(request).key, { before: Cursors.id(q.cursor), limit: limit + 1 });
      const page = rows.slice(0, limit);
      return { items: page.map(Views.comment), nextCursor: rows.length > limit ? Cursors.ofId(page.at(-1)) : null };
    });

    api.delete('/namespaces/:ns/keys/:key/comments/:id', { config: { audit: AuditClient.route('atc-content.comment.delete', keyTarget, (r) => ({ comment: Number(/** @type {{ id: string }} */ (r.params).id), asAdmin: r.apiKey?.role === 'admin' })) }, ...write, schema: { params: Schemas.commentParams } }, async (request, reply) => {
      const id = Number(/** @type {{ id: string }} */ (request.params).id);
      s.deleteComment(p(request).ns, p(request).key, id, actor(request), request.apiKey?.role === 'admin');
      return reply.code(204).send();
    });

    // ---- machine translation (optional hook, outbound HTTP)
    api.post('/namespaces/:ns/keys/:key/mt', { config: { audit: AuditClient.route('atc-content.translation.mt', keyTarget, (_r, b) => ({ locale: b.locale, sourceLocale: b.sourceLocale, result: b.result })) }, ...write, schema: { params: Schemas.keyParams, body: Schemas.mtBody } }, async (request, reply) => {
      if (!this.mt) throw new ContentError('MT_UNAVAILABLE', 'machine translation is not configured (MT_URL)');
      const { ns, key } = p(request);
      const b = /** @type {{ target: string, overwrite?: boolean }} */ (request.body);
      const req = s.mtRequest(ns, key, b.target, b.overwrite === true);
      const translation = await this.mt.translate(req);
      const { result } = s.storeMt(ns, key, req, translation, actor(request), b.overwrite === true);
      return reply.code(result === 'added' ? 201 : 200).send({ result, locale: req.targetLocale, sourceLocale: req.sourceLocale, key: keyView(ns, key) });
    });

    api.put('/namespaces/:ns/keys/:key', { config: { audit: AuditClient.route('atc-content.key.upsert', keyTarget, (r, b) => ({ created: b.created, locales: Object.keys(/** @type {any} */ (r.body)?.values ?? {}), description: /** @type {any} */ (r.body)?.description !== undefined })) }, ...write, schema: { params: Schemas.keyParams, body: Schemas.putKey } }, async (request, reply) => {
      const { created, mismatched } = s.upsertKey(p(request).ns, p(request).key, /** @type {any} */ (request.body ?? {}), actor(request));
      return reply.code(created ? 201 : 200).send({ created, mismatched, key: keyView(p(request).ns, p(request).key) });
    });

    api.delete('/namespaces/:ns/keys/:key', { config: { audit: AuditClient.route('atc-content.key.delete', keyTarget) }, ...write, schema: { params: Schemas.keyParams } }, async (request, reply) => {
      s.deleteKey(p(request).ns, p(request).key);
      return reply.code(204).send();
    });

    // ---- import / export
    api.post('/namespaces/:ns/import', { config: { idempotent: true, audit: AuditClient.route('atc-content.translations.import', nsTarget, (_r, b) => ({ locale: b.locale, mode: b.mode, dryRun: b.dryRun, added: b.added, updated: b.updated, unchanged: b.unchanged, removed: b.removed, invalid: b.invalidCount })) }, ...write, schema: { params: Schemas.nsParams, querystring: Schemas.importQuery, body: Schemas.importBody } }, async (request) => {
      const b = /** @type {{ locale: string, strings: Record<string, unknown>, mode?: 'merge'|'replace' }} */ (request.body);
      const dryRun = /** @type {{ dryRun?: string }} */ (request.query).dryRun === 'true';
      return s.importLocale(p(request).ns, b.locale, b.strings, actor(request), { mode: b.mode ?? 'merge', dryRun });
    });

    api.get('/namespaces/:ns/export/:locale', { ...read, schema: { params: Schemas.localeParams, querystring: Schemas.exportQuery } }, async (request) => {
      const q = /** @type {{ source?: 'draft'|'published', format?: 'flat'|'nested' }} */ (request.query);
      return s.exportLocale(p(request).ns, p(request).locale, { source: q.source ?? 'draft', nested: q.format === 'nested' });
    });

    // ---- releases
    api.post('/namespaces/:ns/publish', { config: { idempotent: true, audit: AuditClient.route('atc-content.release.publish', nsTarget, (_r, b) => ({ release: b.release.number, keys: b.release.keys })) }, ...write, schema: { params: Schemas.nsParams, body: Schemas.publish } }, async (request, reply) => {
      const row = s.publish(p(request).ns, /** @type {any} */ (request.body ?? {}), actor(request));
      return reply.code(201).send({ release: Views.release(row) });
    });

    // Every review verdict needs REVIEWER_ROLE: approve, reject, and a rollback with `restoreDraft`
    // (it marks the restored values approved). Checked with the other role guards, before the body
    // is validated, so a key below the role learns nothing about the body.
    const needReviewer = (/** @type {FastifyRequest} */ request, /** @type {string} */ what) => {
      if (!ApiKeyAuth.atLeast(request.apiKey?.role, this.config.reviewerRole)) throw new ContentError('FORBIDDEN', `${what} needs a key with the ${this.config.reviewerRole} role or above`);
    };
    const reviewer = async (/** @type {FastifyRequest} */ request) => needReviewer(request, 'reviewing values');
    // Fails closed: anything but an absent or literal `false` restoreDraft is treated as a verdict.
    const restorer = async (/** @type {FastifyRequest} */ request) => {
      const restore = /** @type {{ restoreDraft?: unknown }|null} */ (request.body)?.restoreDraft;
      if (restore !== undefined && restore !== false) needReviewer(request, 'restoring the draft (values come back approved)');
    };
    api.post('/namespaces/:ns/review', { config: { idempotent: true, audit: AuditClient.route('atc-content.value.review', nsTarget, (r, b) => ({ decision: /** @type {any} */ (r.body)?.decision, updated: b?.updated, skipped: b?.skipped?.length })) }, preValidation: [...write.preValidation, reviewer], schema: { params: Schemas.nsParams, body: Schemas.review } }, async (request) => s.review(p(request).ns, /** @type {any} */ (request.body), actor(request)));

    api.patch('/namespaces/:ns/reviews/:id', { config: { audit: AuditClient.route('atc-content.review.assign', (r) => ({ type: 'key', id: `${p(r).ns}/${ContentService.reviewId(/** @type {{ id: string }} */ (r.params).id).key}` }), (r) => ({ locale: ContentService.reviewId(/** @type {{ id: string }} */ (r.params).id).locale, assignee: /** @type {{ assignee: string|null }} */ (r.body).assignee })) }, ...write, schema: { params: Schemas.reviewParams, body: Schemas.assignReview } }, async (request) => {
      const row = s.assignReview(p(request).ns, /** @type {{ id: string }} */ (request.params).id, /** @type {{ assignee: string|null }} */ (request.body).assignee, actor(request));
      return { review: Views.review(row) };
    });

    api.get('/reviews', { ...read, schema: { querystring: Schemas.reviewsQuery } }, async (request) => {
      const q = /** @type {{ assignee?: string, state?: string, namespace?: string, limit?: string, cursor?: string }} */ (request.query);
      const scopes = request.apiKey?.scopes ?? null;
      if (q.namespace && scopes && !scopes.includes(q.namespace)) throw new ContentError('FORBIDDEN', `this API key has no access to namespace "${q.namespace}"`);
      const limit = q.limit ? Number(q.limit) : 50;
      const after = Cursors.decode(q.cursor, ContentApi.isReviewPosition);
      const rows = this.content.reviews({ assignee: q.assignee, state: q.state, namespace: q.namespace, only: scopes, after, limit: limit + 1 });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map(Views.review), nextCursor: rows.length > limit && last ? Cursor.encode({ ns: last.ns, key: last.key, locale: last.locale }) : null };
    });

    api.post('/namespaces/:ns/rollback', { config: { idempotent: true, audit: AuditClient.route('atc-content.release.rollback', nsTarget, (r, b) => ({ release: b.release.number, rollbackOf: b.release.rollbackOf, restoreDraft: /** @type {any} */ (r.body)?.restoreDraft === true })) }, preValidation: [...write.preValidation, restorer], schema: { params: Schemas.nsParams, body: Schemas.rollback } }, async (request, reply) => {
      const row = s.rollback(p(request).ns, /** @type {any} */ (request.body), actor(request));
      return reply.code(201).send({ release: Views.release(row) });
    });

    api.get('/namespaces/:ns/releases', { ...read, schema: { params: Schemas.nsParams, querystring: Schemas.releasesQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      s.namespace(p(request).ns);
      const limit = q.limit ? Number(q.limit) : 20;
      const rows = this.releases.list(p(request).ns, { limit: limit + 1, before: Cursors.id(q.cursor) });
      const page = rows.slice(0, limit);
      return { items: page.map(Views.release), nextCursor: rows.length > limit ? Cursors.ofId(page.at(-1) && { id: Number(page.at(-1)?.number) }) : null };
    });

    api.get('/namespaces/:ns/releases/:number', { ...read, schema: { params: Schemas.releaseParams } }, async (request) => {
      const { row, content } = s.release(p(request).ns, Number(p(request).number));
      return { release: { ...Views.release(row), content } };
    });

    api.get('/namespaces/:ns/releases/:a/diff/:b', { ...read, schema: { params: Schemas.diffParams } }, async (request) => {
      const { ns, a, b } = /** @type {{ ns: string, a: string, b: string }} */ (request.params);
      return s.releaseDiff(ns, Number(a), Number(b));
    });

    // ---- bundles for applications
    api.get('/bundles/:ns/:locale', { config: { publicRead: true }, preValidation: [ApiKeyAuth.require('read', { allowAnonymous: true }), scoped], schema: { params: Schemas.localeParams } }, async (request, reply) => {
      const { ns, locale } = p(request);
      const { body, etag } = s.bundle(ns, locale);
      reply.header('etag', etag).header('cache-control', ContentApi.BUNDLE_CACHE_CONTROL);
      if (ContentApi.matches(request.headers['if-none-match'], etag)) {
        s.countBundle(ns, 'notModified');
        return reply.code(304).send();
      }
      s.countBundle(ns, 'ok');
      return reply.type('application/json; charset=utf-8').send(body);
    });

    api.get('/tm', { ...read, schema: { querystring: Schemas.tmQuery } }, async (request) => {
      const q = /** @type {{ q: string, source: string, target: string, limit?: string }} */ (request.query);
      return { items: s.suggest({ query: q.q, source: q.source, target: q.target, limit: q.limit ? Number(q.limit) : ContentService.TM_MAX, only: request.apiKey?.scopes ?? null }), nextCursor: null };
    });

    api.get('/stats', read, async (request) => {
      if (request.apiKey?.scopes) throw new ContentError('FORBIDDEN', 'the totals need a key without namespace scopes');
      return s.stats();
    });
  }

  /** @param {Record<string, unknown>} p @returns {p is { ns: string, key: string, locale: string }} */
  static isReviewPosition(p) {
    return typeof p.ns === 'string' && typeof p.key === 'string' && typeof p.locale === 'string';
  }

  /**
   * Conditional GET on the strong bundle ETag alone (a hash of the body, which names the release, so
   * two publishes in one second still differ). `If-None-Match` uses weak comparison (RFC 9110
   * 13.1.2): `W/"x"` matches `"x"`, `*` matches any. Dates (`If-Modified-Since`) are not used.
   * @param {string|undefined} header
   * @param {string} etag
   */
  static matches(header, etag) {
    if (!header) return false;
    return header.split(',').some((t) => { const v = t.trim(); return v === '*' || v.replace(/^W\//, '') === etag; });
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (request, reply) => {
      if (request.apiKey?.scopes) throw new ContentError('FORBIDDEN', 'the metrics name every namespace; they need a key without namespace scopes');
      const st = this.service.stats();
      const label = (/** @type {string} */ v) => v.replace(/[\\"\n]/g, '\\$&');
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP content_namespaces Namespaces.',
        '# TYPE content_namespaces gauge',
        `content_namespaces ${st.namespaces}`,
        '# HELP content_keys Draft keys per namespace.',
        '# TYPE content_keys gauge',
        ...st.items.map((i) => `content_keys{namespace="${label(i.namespace)}"} ${i.keys}`),
        '# HELP content_locales Configured locales per namespace.',
        '# TYPE content_locales gauge',
        ...st.items.map((i) => `content_locales{namespace="${label(i.namespace)}"} ${i.locales}`),
        '# HELP content_missing_translations Draft keys without a value, per namespace and locale.',
        '# TYPE content_missing_translations gauge',
        ...st.items.flatMap((i) => Object.entries(i.missingByLocale).map(([l, n]) => `content_missing_translations{namespace="${label(i.namespace)}",locale="${label(l)}"} ${n}`)),
        '# HELP content_mismatched_translations Draft values that block publishing (placeholder drift, no default value).',
        '# TYPE content_mismatched_translations gauge',
        ...st.items.map((i) => `content_mismatched_translations{namespace="${label(i.namespace)}"} ${i.mismatched}`),
        '# HELP content_release Latest release number per namespace (0 = never published).',
        '# TYPE content_release gauge',
        ...st.items.map((i) => `content_release{namespace="${label(i.namespace)}"} ${i.release ?? 0}`),
        '# HELP content_last_publish_timestamp_seconds Time of the latest release per namespace.',
        '# TYPE content_last_publish_timestamp_seconds gauge',
        ...st.items.filter((i) => i.publishedAt).map((i) => `content_last_publish_timestamp_seconds{namespace="${label(i.namespace)}"} ${Math.floor(Date.parse(String(i.publishedAt)) / 1000)}`),
        '# HELP content_bundle_requests_total Bundle requests since start, per namespace and result.',
        '# TYPE content_bundle_requests_total counter',
        ...[...this.service.bundleRequests].flatMap(([ns, c]) => [`content_bundle_requests_total{namespace="${label(ns)}",result="ok"} ${c.ok}`, `content_bundle_requests_total{namespace="${label(ns)}",result="not_modified"} ${c.notModified}`]),
        ...AuditMetrics.lines(this.audit),
        ...(this.publisher?.metricLines() ?? []),
        '# HELP content_process_uptime_seconds Process uptime.',
        '# TYPE content_process_uptime_seconds gauge',
        `content_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
