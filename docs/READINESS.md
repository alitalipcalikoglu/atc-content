# `atc-content` readiness contract

## Purpose
`atc-content` holds the translations and content strings of applications. A namespace (`web`,
`mobile`) has BCP 47 locales with one default locale and optional fallback chains
(`tr-CY -> tr -> en`), keys with per-locale values whose `{name}` placeholders must match the
default locale's, and a draft that is published as immutable numbered releases (with rollback).
Applications read published, fallback-resolved bundles with a strong `ETag`.

## Dependencies
- `atc-audit` (`AUDIT_URL` + `AUDIT_API_KEY`): optional, both-or-neither. When unset, the
  `AuditClient.hook` `onSend` hook is a no-op. When set, every successful (or 403-denied) write on a
  route carrying `config.audit` is queued in memory and flushed in the background every 2 s
  (`@atc-web/atc-service-core/audit`); the outbound `POST {AUDIT_URL}/v1/events/batch` never sits on
  the request path. While audit is unreachable, events accumulate in an in-memory buffer
  (`MAX_BUFFER = 5_000`, oldest dropped with a warning) and are lost on an ungraceful exit.
- `atc-webhook-out` (`WEBHOOK_OUT_URL` + `WEBHOOK_OUT_API_KEY`, a publish-role key): optional,
  both-or-neither. `content.release.published` and `content.release.rolled_back` events are published best effort from a bounded in-memory queue (500
  events, three retries, an idempotency key each) in the background; the request path never waits
  on it, and events still queued at a restart are lost (atc-stack `docs/EVENTS.md`).

- Machine translation hook (`MT_URL` + `MT_API_KEY`): optional, both-or-neither. The one outbound
  call on the request path: `POST /v1/namespaces/:ns/keys/:key/mt` waits for one
  `POST MT_URL { source, sourceLocale, targetLocale }` (bearer `MT_API_KEY`, `MT_TIMEOUT_MS`, no
  retry, redirects refused, answer capped at 256 KiB). The host must be in `MT_ALLOWED_HOSTS` and,
  unless `MT_ALLOW_PRIVATE=true`, resolve only to public addresses (service-core `NetGuard`, checked
  before every call). Unset: the route answers `503 MT_UNAVAILABLE`; nothing else depends on it.

No other service or external system is called. `mediaId` on comments is an atc-media id stored as
given; this service never fetches it.

## Persistence
SQLite via `node:sqlite` (`src/db.js`, base class from service-core): WAL, `synchronous = NORMAL`,
`busy_timeout = 5000`, foreign keys on. File: `DB_PATH`, default `./data/content.db` (Docker:
`/data/content.db`, `/data` is a volume).

Schema (`Database.MIGRATIONS[0]`):
- `namespaces`: `name` (PK), `default_locale`, `description`, `created_by`, `created_at`,
  `updated_at`, `draft_updated_at`, `draft_version` (bumped on every draft change),
  `published_version` (draft version the latest release holds; NULL when it does not match the draft).
- `locales`: `(ns, locale)` PK, `fallback`, `created_at`; cascades from `namespaces`.
- `keys`: `(ns, key)` PK, `description`, `created_at`, `updated_at`; cascades from `namespaces`.
- `translations`: `(ns, key, locale)` PK, `value`, `placeholders` (sorted, comma-joined),
  `updated_by`, `updated_at`; cascades from `keys` and `locales`; index `(ns, locale)`.
- `releases`: `(ns, number)` PK, `note`, `rollback_of`, `key_count`, `content` (whole namespace as
  JSON), `created_by`, `created_at`; cascades from `namespaces`.

- `translation_history`: `id` (autoincrement PK), `ns` (cascades from `namespaces`), `key`, `locale`,
  `value` (NULL = removed), `actor`, `at`, `reason`; index `(ns, key, locale, id)`. Kept to
  `HISTORY_KEEP` rows per `(ns, key, locale)`; the domain deletes a key's or locale's rows with it.

- `key_comments`: `id` (autoincrement PK), `ns` (cascades from `namespaces`), `key`, `author`, `text`,
  `media_id` (atc-media id, never fetched), `created_at`; index `(ns, key, id)`. At most 1 000 per key.

- `translations` review assignment (v5): `assignee`, `assigned_by`, `assigned_at`; index
  `(assignee, review, ns, key, locale)` for `GET /v1/reviews`.

- `tm_entries` (`(ns, key, locale)` PK, `grams`) and `tm_grams` (`(locale, gram, ns, key)` PK,
  `WITHOUT ROWID`, index `(ns, key, locale)`), both cascading from `translations`: the translation
  memory's trigram index, rewritten with every value write. Values written before v6 are indexed at
  start-up (`MemoryStore.reindexMissing`, one transaction, logged with the count).

- `translations.origin` (v7): `human` or `mt` (stored from the machine translation hook, not edited since).

- `draft_totals` (`ns` PK, `keys`, `blocked`) and `draft_counts` (`(ns, locale)` PK, `pending`, `approved`,
  `rejected`), v8: counters kept by triggers on `namespaces`, `locales`, `keys` and `translations`. `GET /v1/stats`,
  `/metrics` and the namespace views read them instead of the values, so their cost does not grow with the
  number of values. `blocked` counts values without a default-locale value or with other placeholders.
- Index `releases_meta` (v8) covers every release column except `content`: listing releases or checking the
  newest one does not read their content.

Migrations: 8 so far (v1 the tables above, v2 the review workflow columns, v3 `translation_history`, v4 `key_comments`, v5 review assignment, v6 translation memory index, v7 `translations.origin`, v8 the counters and `releases_meta`; about 0.3 s for 200 000 values); ordered SQL blocks, each in `BEGIN IMMEDIATE`/`COMMIT`, tracked by `PRAGMA user_version`
and `schema_migrations`; an existing database is snapshotted with `VACUUM INTO` before the first
pending migration. A database newer than the build refuses to open. No down migrations.

## Health endpoint
`GET /health` returns `{ status: 'ok' }` without I/O. Logged at `warn`.

## Readiness endpoint
`GET /ready` runs `db.ping()` (`SELECT 1`), cached for `ContentApi.READY_CACHE_MS = 10_000` ms; a
failure returns `503 { status: 'unavailable', error: 'a dependency is not ready' }` and logs the cause (never
returned: the route needs no credentials). Read-only, safe to poll.

## Graceful shutdown
`SIGTERM`/`SIGINT` run, in order: `app.close()` (stop accepting, drain in-flight requests) →
`publisher.close(publisherCloseMs)` (the webhook-out event publisher drains for at most one delivery
timeout) → `audit.drain({ timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the buffered audit events with backoff until the buffer is empty or the budget is spent) → `audit.close()` (one last request per pending batch, no backoff; what still fails is lost and logged once) → `db.close()`. The force-exit timer is derived, not fixed: `Config.forceExitMs` = max(5 000, `MT_TIMEOUT_MS`)
(request drain: database work, or one machine translation call) + `WEBHOOK_OUT_TIMEOUT_MS` (5 000, also the bound when events are off) + `AUDIT_DRAIN_MS`
(5 000) + 5 000 margin = 20 000 ms by default (`Lifecycle.install`). PM2 `kill_timeout` is 25 s, above it
(`test/shutdown.test.js`). An unhandled rejection runs the same steps and exits 1; `uncaughtException`
exits immediately.

## Resource limits
- `BODY_LIMIT` (default 1 MiB): request body cap; bounds one import.
- `MAX_VALUE_LENGTH` (4096 characters per value), `MAX_KEYS_PER_NAMESPACE` (20 000),
  `MAX_LOCALES_PER_NAMESPACE` (50): `LIMIT_EXCEEDED` (409) / `INVALID_VALUE` (400) beyond.
- `RELEASE_RETENTION` (100): releases kept per namespace; older ones are deleted on publish.
- `HISTORY_KEEP` (50): history entries kept per key and locale; older ones are deleted on the write that adds one.
- Import reports list at most 100 invalid entries (`invalidCount` has the total) and 100 removed keys (`removed` has the total).
- Translation memory: the first 256 characters of each value are indexed (at most 258 grams per value); a query sends at most 257 grams and returns at most 10 suggestions. Measured worst case (40 000 near-identical values): about 1 s per query, 3 s for a 20 000-key import including indexing.
- Release diff: at most 10 000 entries (`truncated: true` beyond). Comments: 1 000 per key, 2 000 characters each.
- Bundle cache: at most 1 000 serialized bundles in memory, reset when full. The locales of each namespace's
  newest release are remembered too, so asking for a locale it does not have parses the release once at most.
- `RATE_LIMIT_MAX` (1 200) requests per minute per key, per IP for anonymous bundle requests.
- PM2 `max_memory_restart: '300M'`.

## Timeouts
- Audit outbound call: 5 s per attempt (service-core default).
- Shutdown force-exit: derived, `Config.forceExitMs` (20 s by default, see Graceful shutdown). PM2 `listen_timeout`: 10 s.
- Machine translation hook: `MT_TIMEOUT_MS` (default 5 s, 500 ms to 30 s), one attempt. It is the only
  synchronous outbound call in the request path.

## Retry policy
Only audit forwarding retries, on its own timer: up to 6 attempts per batch with exponential
backoff (500 ms doubling, capped at 30 s); an event the audit service finds
invalid (400, 413, 422) is isolated and dropped alone; 401, 403, 404 and redirects keep every event
and pause the timer (5 s doubling to 5 min); exhausted batches
stay buffered for the next flush. Nothing in the request path retries.

## Idempotency
- `POST /v1/namespaces`, `.../import`, `.../publish`, `.../review` and `.../rollback` honour
  `Idempotency-Key` (core `Idempotency`, 24 h, per API key and caller): a repeat replays the first
  2xx answer instead of creating a second release. Without the header a repeated namespace create
  is `409 NAMESPACE_EXISTS` and a repeated publish creates another release.
- `PUT .../locales/:locale` and `PUT .../keys/:key` are idempotent; a repeat that changes nothing
  leaves the draft version untouched (`unpublishedChanges` stays false).
- `POST .../import` is idempotent in result: a repeat reports everything `unchanged` (a `replace`
  repeat removes nothing more). `?dryRun=true` never changes anything.
- `PATCH .../reviews/:id` is idempotent (sets the assignee).
- `POST .../keys/:key/comments` is not: each call adds a comment.
- `POST .../keys/:key/mt` calls the hook every time; a repeat without `overwrite` is
  `409 TRANSLATION_EXISTS` before any call, with `overwrite` it replaces the value again.
- `POST .../publish` and `POST .../rollback` are not: each call creates a new release.
- `DELETE` routes return 404 on repeat.
- Reads (bundles, export, lists, history, comments, reviews, diff, translation memory, stats) are naturally idempotent.

## Backup
State: the SQLite file at `DB_PATH` plus its `-wal`/`-shm` sidecars while running. Online copy:
`sqlite3 <DB_PATH> "VACUUM INTO '<dest>'"`. No backup job ships in this repository.

## Restore
Stop the service, replace the file (remove stale sidecars), start. Forward migrations apply
automatically. Self-contained: no ordering constraint with other services' data.

## Metrics
`GET /metrics` (read role): `content_namespaces`, `content_keys{namespace}`,
`content_locales{namespace}`, `content_missing_translations{namespace,locale}`,
`content_mismatched_translations{namespace}`, `content_release{namespace}`,
`content_last_publish_timestamp_seconds{namespace}` (all read from the database),
`content_bundle_requests_total{namespace,result}` and `content_process_uptime_seconds`
(process-local, reset on restart).

`audit_forward_enabled`, `audit_forward_events_total{result}`, `audit_forward_pending` and
`audit_forward_refused_status` cover audit forwarding (process-local, reset on restart):
alert on a rising `dropped`, a `pending` that does not drain or a non-zero `refused_status`.

## Logging

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify request logging via service-core `requestOptions`: `reqId` (from `X-Request-Id` or a fresh
UUID), `traceId`/`spanId`, `authorization` redacted. Probes and metrics log at `warn`. 5xx errors
are logged with the error object; error bodies are `{ error: { code, message, details? } }`.

## Tracing
`X-Request-Id` is accepted (up to 128 characters) or generated; `traceparent` is continued from one of the `TRUSTED_PROXIES`
(`registerRequestContext`), otherwise a fresh trace starts. The only outbound request-path call goes
to the machine translation hook, an external system: no trace or request-id headers are sent to it.

## Security model
Bearer API keys (`CONTENT_API_KEYS=id:secret[:role]`), compared in constant time over every key.
Roles `read`, `write`, `readwrite`, `admin` enforced per route; approving values needs at least `REVIEWER_ROLE` (default `readwrite`), and deleting another person's comment needs `admin`. With `CONTENT_PUBLIC_BUNDLES=true`, only
`GET /v1/bundles/:ns/:locale` accepts a request without an `Authorization` header; a presented key
is always verified (wrong key 401, no read role 403). Actor identity: a key in `ACTOR_KEYS` (the console) must prove the person behind every write with a signature
under `ACTOR_SIGNING_KEY` over service id, person, key id, time and role (service-core `Actor`, checked before
validation and idempotent replay); a leaked console key alone cannot write, nor name anyone.
Reviews compare these people, so leaving the header out is no way around the four-eyes rule. Bodies are schema-validated with unknown
fields rejected; locales are canonicalised with `Intl.getCanonicalLocales` and restricted to
`language[-Script][-REGION]`; key and namespace names are pattern-checked; values are length-capped.
Values are stored and served as plain strings: applications must escape them for their output
context (HTML, SQL, shell) like any other text. Out of scope: per-namespace key scoping, key
rotation without restart, authenticating end users.

## Scaling model
**B — single-node stateful**: one process per SQLite file (`instances: 1`). The bundle cache and
bundle request counters are per process; two processes on one file would serve correct bundles
(cache keys include the release number, read fresh per request) but report diverging counters.

## Single-node / multi-node guarantees
Only the single-process topology is shipped and tested. Every write is one SQLite transaction;
publish reads the draft and writes the release in the same transaction, so a release is always a
consistent snapshot. No distributed coordination exists.

## Known failure modes
- **Disk full**: the write transaction rolls back, the request fails with 500, the draft and
  releases keep their previous state.
- **Audit unreachable**: no effect on requests; events buffer up to 5 000, then oldest are dropped.
- **Killed without shutdown**: buffered audit events are lost; the database stays consistent (WAL).
- **Source text changed**: values in other locales whose placeholders no longer match block
  `publish` (`409 UNPUBLISHABLE` with the list) until fixed; bundles keep serving the last release.
- **Machine translation hook down or slow**: `POST …/mt` answers `502 MT_FAILED` (with `details.reason`:
  `TIMEOUT`, `NETWORK`, `TARGET_BLOCKED`, `HTTP_<status>` or the hook's own error code) after at most
  `MT_TIMEOUT_MS`; nothing is stored, nothing else is affected.
- **Release pruned**: rollback to (or a diff with) a release older than `RELEASE_RETENTION` returns 404. A rollback release keeps its own content copy, so pruning the release it names in `rollbackOf` does not affect it.
