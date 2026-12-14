import { lookup as dnsLookup } from 'node:dns/promises';
import { NetGuard, NetGuardError } from '@atc-web/atc-service-core/http';
import { ServiceClient, ServiceClientError } from '@atc-web/atc-service-core/service-client';
import { ContentError } from '../domain/errors.js';

/** @typedef {import('../types.js').MtTarget} MtTarget */

/**
 * Client for the optional machine translation hook (`MT_URL`). One `POST MT_URL` per request with
 * `{ source, sourceLocale, targetLocale }` and `Authorization: Bearer MT_API_KEY`; the answer must be
 * `{ translation: string }`. The host is checked against `MT_ALLOWED_HOSTS` and, unless
 * `MT_ALLOW_PRIVATE`, must resolve to public addresses only, before every call. No retries: the
 * call is bounded by `MT_TIMEOUT_MS`, which also bounds the request drain at shutdown. The budget is
 * one per call and covers the DNS lookup too: the lookup races the same deadline as connect and
 * response, so a resolver that never answers cannot hold the call (or shutdown) past the limit.
 */
export class MtClient {
  static MAX_RESPONSE_BYTES = 256 * 1024;

  /**
   * @param {MtTarget} target
   * @param {{ fetch?: typeof fetch, lookup?: import('@atc-web/atc-service-core/http').NetGuard['lookup'] }} [deps]
   */
  constructor(target, { fetch: fetchImpl, lookup = dnsLookup } = {}) {
    const url = new URL(target.url);
    this.target = target;
    this.origin = url.origin;
    this.path = `${url.pathname}${url.search}`;
    this.allowHttp = url.protocol === 'http:';
    this.lookup = lookup;
    this.fetch = fetchImpl ?? fetch;
  }

  /**
   * Client for one call: its guard resolves the host under `deadline`, the same signal that ends the
   * call, and its deadline is the same `MT_TIMEOUT_MS` started at the same moment.
   * @param {AbortSignal} deadline
   */
  #client(deadline) {
    const { lookup, fetch: fetchImpl } = this;
    const bounded = /** @type {NetGuard['lookup']} */ (/** @type {unknown} */ ((/** @type {string} */ host, /** @type {{ all: true }} */ opts) => MtClient.race(lookup(host, opts), deadline)));
    return new ServiceClient({
      baseUrl: this.origin,
      apiKey: this.target.apiKey,
      name: 'machine translation',
      timeoutMs: this.target.timeoutMs,
      deadlineMs: this.target.timeoutMs,
      retries: 0,
      maxResponseBytes: MtClient.MAX_RESPONSE_BYTES,
      guard: new NetGuard({ allowHttp: this.allowHttp, allowPrivate: this.target.allowPrivate, allowedHosts: this.target.allowedHosts, lookup: bounded }),
      // The client sizes the attempt from the time left before the lookup; the call's own signal
      // also ends the request, so time spent resolving is taken from the response.
      fetch: /** @type {typeof fetch} */ ((url, init) => fetchImpl(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline })),
    });
  }

  /**
   * `work`, or a rejection as soon as `signal` aborts (the work itself cannot be cancelled: a
   * getaddrinfo call runs to its end in the thread pool, its answer is dropped).
   * @template T @param {Promise<T>} work @param {AbortSignal} signal @returns {Promise<T>}
   */
  static race(work, signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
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
    const deadline = AbortSignal.timeout(this.target.timeoutMs);
    try {
      body = await this.#client(deadline).post(this.path, { body: input, retry: false });
    } catch (err) {
      if (err instanceof ServiceClientError && deadline.aborted && err.cause instanceof NetGuardError && err.cause.code === 'DNS_FAILED') throw new ContentError('MT_FAILED', `the machine translation hook failed (TIMEOUT: no DNS answer within ${this.target.timeoutMs} ms)`, { reason: 'TIMEOUT' });
      if (err instanceof ServiceClientError) throw new ContentError('MT_FAILED', `the machine translation hook failed (${err.code}${err.status ? `, HTTP ${err.status}` : ''})`, { reason: String(err.code).slice(0, 64) });
      throw err;
    }
    const translation = body && typeof body === 'object' ? /** @type {{ translation?: unknown }} */ (body).translation : undefined;
    if (typeof translation !== 'string' || translation === '') throw new ContentError('MT_FAILED', 'the machine translation hook answered without a "translation" string', { reason: 'BAD_RESPONSE' });
    return translation;
  }
}
