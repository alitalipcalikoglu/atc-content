import { lookup as dnsLookup } from 'node:dns/promises';
import { NetGuard } from '@atc-web/atc-service-core/http';
import { ServiceClient, ServiceClientError } from '@atc-web/atc-service-core/service-client';
import { ContentError } from '../domain/errors.js';

/** @typedef {import('../types.js').MtTarget} MtTarget */

/**
 * Client for the optional machine translation hook (`MT_URL`). One `POST MT_URL` per request with
 * `{ source, sourceLocale, targetLocale }` and `Authorization: Bearer MT_API_KEY`; the answer must be
 * `{ translation: string }`. The host is checked against `MT_ALLOWED_HOSTS` and, unless
 * `MT_ALLOW_PRIVATE`, must resolve to public addresses only, before every call. No retries: the
 * call is bounded by `MT_TIMEOUT_MS`, which also bounds the request drain at shutdown. The core
 * client gives the call one budget for the DNS lookup, connect and response, so a resolver that
 * never answers cannot hold the call (or shutdown) past the limit.
 */
export class MtClient {
  static MAX_RESPONSE_BYTES = 256 * 1024;

  /**
   * @param {MtTarget} target
   * @param {{ fetch?: typeof fetch, lookup?: NetGuard['lookup'] }} [deps]
   */
  constructor(target, { fetch: fetchImpl, lookup = dnsLookup } = {}) {
    const url = new URL(target.url);
    this.target = target;
    this.path = `${url.pathname}${url.search}`;
    this.client = new ServiceClient({
      baseUrl: url.origin,
      apiKey: target.apiKey,
      name: 'machine translation',
      timeoutMs: target.timeoutMs,
      deadlineMs: target.timeoutMs,
      retries: 0,
      maxResponseBytes: MtClient.MAX_RESPONSE_BYTES,
      guard: new NetGuard({ allowHttp: url.protocol === 'http:', allowPrivate: target.allowPrivate, allowedHosts: target.allowedHosts, lookup }),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  }

  /**
   * @param {{ source: string, sourceLocale: string, targetLocale: string }} input
   * @returns {Promise<string>}
   * @throws {ContentError} MT_FAILED (502) when the hook fails, times out, is blocked or answers without a translation.
   */
  async translate(input) {
    /** @type {unknown} */
    let body;
    try {
      body = await this.client.post(this.path, { body: input, retry: false });
    } catch (err) {
      if (err instanceof ServiceClientError) throw new ContentError('MT_FAILED', `the machine translation hook failed (${err.code}${err.status ? `, HTTP ${err.status}` : ''})`, { reason: String(err.code).slice(0, 64) });
      throw err;
    }
    const translation = body && typeof body === 'object' ? /** @type {{ translation?: unknown }} */ (body).translation : undefined;
    if (typeof translation !== 'string' || translation === '') throw new ContentError('MT_FAILED', 'the machine translation hook answered without a "translation" string', { reason: 'BAD_RESPONSE' });
    return translation;
  }
}
