import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustProxyHops } from '@atc-web/atc-service-core/config';
import { NetGuard } from '@atc-web/atc-service-core/http';
import { EventPublisher } from './events/event-publisher.js';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustProxyHops = v.trustProxyHops;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.webhookOut = v.webhookOut;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.actorKeys = v.actorKeys;
    this.publicBundles = v.publicBundles;
    this.rateLimitMax = v.rateLimitMax;
    this.limits = Object.freeze({ ...v.limits });
    this.reviewerRole = v.reviewerRole;
    this.mt = v.mt ? Object.freeze({ ...v.mt, allowedHosts: [...v.mt.allowedHosts] }) : null;
    Object.freeze(this);
  }

  /** Bound on the in-flight requests `app.close()` waits for when no request makes an outbound call: database work only. */
  static REQUEST_DRAIN_MS = 5_000;
  /** Room for the close calls (server, database) after the drains. */
  static SHUTDOWN_MARGIN_MS = 5_000;
  /** How long the event publisher may keep delivering at shutdown when no webhook-out target sets its own timeout. */
  static PUBLISHER_CLOSE_MS = 5_000;

  /** Bound on the request drain: the database bound, or one machine translation call (`MT_TIMEOUT_MS`) when longer. */
  get requestDrainMs() { return Math.max(Config.REQUEST_DRAIN_MS, this.mt?.timeoutMs ?? 0); }

  /** Bound on the event publisher's drain at shutdown: one delivery timeout. */
  get publisherCloseMs() { return this.webhookOut?.timeoutMs ?? Config.PUBLISHER_CLOSE_MS; }

  /**
   * Force-exit budget of a graceful shutdown: the request drain (`requestDrainMs`), the event publisher's drain, the audit
   * drain budget and a margin for the close calls. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it.
   */
  get forceExitMs() { return this.requestDrainMs + this.publisherCloseMs + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS; }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);

    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    const apiKeys = Config.#parseApiKeys(r.required('CONTENT_API_KEYS'));
    return new Config({
      port: r.port('PORT', 3013),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustProxyHops: parseTrustProxyHops(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      webhookOut: EventPublisher.parseEnv(r, ConfigError),
      bodyLimit: r.integer('BODY_LIMIT', 1_048_576, { min: 1_024 }),
      dbPath: r.optional('DB_PATH') || './data/content.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys,
      actorKeys: Config.#actorKeys(r, apiKeys),
      publicBundles: r.boolean('CONTENT_PUBLIC_BUNDLES', false),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 1_200, { min: 1 }),
      mt: Config.#parseMt(r),
      reviewerRole: r.enum('REVIEWER_ROLE', /** @type {const} */ (['write', 'readwrite', 'admin']), 'readwrite'),
      limits: {
        maxValueLength: r.integer('MAX_VALUE_LENGTH', 4_096, { min: 16, max: 1_000_000 }),
        maxKeysPerNamespace: r.integer('MAX_KEYS_PER_NAMESPACE', 20_000, { min: 1 }),
        maxLocalesPerNamespace: r.integer('MAX_LOCALES_PER_NAMESPACE', 50, { min: 1, max: 500 }),
        releaseRetention: r.integer('RELEASE_RETENTION', 100, { min: 1 }),
        publishRequiresReview: r.boolean('PUBLISH_REQUIRES_REVIEW', false),
        historyKeep: r.integer('HISTORY_KEEP', 50, { min: 1, max: 10_000 }),
      },
    });
  }

  /**
   * `MT_URL` + `MT_API_KEY` (both or neither): the machine translation hook. https only (http with
   * `ALLOW_INSECURE_URLS=true`); its host must be in `MT_ALLOWED_HOSTS` (default: that host alone).
   * @param {EnvReader} r
   * @returns {import('./types.js').MtTarget|null}
   */
  static #parseMt(r) {
    const url = r.url('MT_URL');
    const apiKey = r.optional('MT_API_KEY');
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError('MT_URL and MT_API_KEY must be set together');
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const allowedHosts = r.list('MT_ALLOWED_HOSTS', host).map((h) => h.toLowerCase());
    try {
      new NetGuard({ allowHttp: parsed.protocol === 'http:', allowedHosts }).check(url);
    } catch {
      throw new ConfigError(`MT_URL host "${host}" is not in MT_ALLOWED_HOSTS`);
    }
    return { url, apiKey, timeoutMs: r.duration('MT_TIMEOUT_MS', 5_000, { min: 500, max: 30_000 }), allowedHosts, allowPrivate: r.boolean('MT_ALLOW_PRIVATE', false) };
  }

  /**
   * `ACTOR_KEYS`: ids of keys allowed to name the acting person in `X-Actor` (the console).
   * @param {EnvReader} r @param {ApiKey[]} apiKeys
   */
  static #actorKeys(r, apiKeys) {
    const ids = r.optional('ACTOR_KEYS').split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of ids) if (!apiKeys.some((k) => k.id === id)) throw new ConfigError(`ACTOR_KEYS names "${id}", which is not a key id in the API keys`);
    return ids;
  }

  /**
   * Parse `id:secret[:role]`. Role defaults to `readwrite`.
   * @param {string} raw
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw) {
    return parseApiKeys(raw, 'CONTENT_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], scopePattern: /^[a-z][a-z0-9-]{0,63}$/, scopeNoun: 'namespace', minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role, scopes }) => ({ id, secret, role: /** @type {KeyRole} */ (role), scopes }));
  }
}
