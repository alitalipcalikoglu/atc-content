# atc-content

Translations and content strings for applications: namespaces (`web`, `mobile`), BCP 47 locales with one default locale and fallback chains (`tr-CY -> tr -> en`), `{name}` placeholders checked against the default locale, a draft published as immutable numbered releases with rollback, JSON import/export, and fallback-resolved bundles with a strong `ETag` for applications. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `@atc-web/atc-service-core`. Storage is SQLite via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set CONTENT_API_KEYS
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-content .
docker run -p 3013:3013 -v atc-content-data:/data --env-file .env atc-content
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **Namespace**: one application's strings. Name `[a-z][a-z0-9-]{0,63}`, one default locale.
- **Locale**: BCP 47 `language[-Script][-REGION]` (`en`, `tr-CY`, `zh-Hant-TW`, `es-419`), canonicalised on input. Optional `fallback` to another locale of the namespace; every chain ends at the default locale. Cycles and a fallback on the default are rejected.
- **Key**: `[a-z0-9][a-z0-9._-]{0,127}`, optional description, one value per locale.
- **Messages**: ICU MessageFormat. Simple `{name}` (letters, digits, `_`), formatted `{n, number}`, `{d, date, short}`, and complex `{count, plural, one {# item} other {# items}}`, `{rank, selectordinal, …}`, `{gender, select, female {…} other {…}}` with nested messages. Values are stored and served as written; clients format them with their ICU library. The service parses them: a complex argument needs `other`, plural and ordinal categories must exist in the value's locale (CLDR: `few` is valid in `pl`, not in `en`), braces must balance (`400 INVALID_MESSAGE`). A `{` that does not start an argument (`{ x`, `{1}`) and `'{quoted}'` text stay literal.
- **Placeholders**: the argument names of a message, nested ones included. A value in any locale other than the default must use exactly the default value's placeholder set (`PLACEHOLDER_MISMATCH`) and needs a default value (`DEFAULT_REQUIRED`). Changing the default's placeholders is allowed; drifted values are reported and block publishing until fixed.
- **Review**: every value is `pending`, `approved` or `rejected`. `POST /v1/namespaces/:ns/review` approves or rejects values; whoever wrote a value cannot review it (actors are compared, so the console admins proven in `X-Actor` count as people, and the console's key cannot write or review without one), and any later change puts it back to `pending`. Every verdict (approve or reject) needs a key with at least the `REVIEWER_ROLE` role (default `readwrite`), and so does a rollback with `restoreDraft: true`, which brings the values back approved. A value (review id `<key>:<locale>`) can be assigned to a person, and `GET /v1/reviews` lists each reviewer's queue across namespaces. With `PUBLISH_REQUIRES_REVIEW=true` only a draft whose every value is approved can be published; otherwise review is informational.
- **Draft and releases**: every edit changes the draft. `publish` snapshots the whole namespace as release N+1 (immutable). `rollback` publishes an earlier release's content as a new release (optionally replacing the draft too; restored values come back `approved`, since they had been published, with the release noted in the review). The newest `RELEASE_RETENTION` releases are kept. A rollback release holds its own copy of the content, so it keeps working after the release it rolled back to is pruned; its `rollbackOf` then names a number that answers `404 RELEASE_NOT_FOUND`.
- **History**: every change to a draft value (edit, import, removal, MT suggestion, restore by rollback) is appended to the key's history with the value, actor, time and reason; the newest `HISTORY_KEEP` entries are kept per key and locale. Deleting a key or locale deletes its history.
- **Comments**: a thread per key (text up to 2 000 characters, optional `mediaId` of a screenshot in atc-media; the service stores the id and never fetches it). Its author or an `admin` key may delete a comment. At most 1 000 per key; deleting the key deletes them.
- **Machine translation (optional)**: with `MT_URL` and `MT_API_KEY` set, `POST /v1/namespaces/:ns/keys/:key/mt { target }` sends the key's default-locale value to the hook and stores the answer as a `pending` value with `origin: 'mt'`, under the same ICU and placeholder checks as any write. Without them the route answers `503 MT_UNAVAILABLE` and `/v1/info` does not list `machine-translation`.
- **Translation memory**: `GET /v1/tm` suggests existing translations for a source text: values in the source locale across every namespace the key may reach, scored by trigram Dice similarity (≥ 0.5, best 10), each with the same key's target-locale value. Suggestions only; nothing is written. The trigram index lives in SQLite next to the values and follows every write; a query first keeps only values that share enough trigrams to reach 0.5 (counted on the index), then scores those few exactly, so 40 000 values answer within about 100 ms.
- **Bundle**: the latest release for one locale, each key resolved along the locale's chain, as a flat `{ key: string }` map.

## API

All `/v1/*` routes and `/metrics` need `Authorization: Bearer <secret>`; bundles may be public (below). Full contract: [openapi.yaml](openapi.yaml), also served at `GET /openapi.yaml`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness, readiness (DB ping, cached 10 s), identity and capabilities |
| GET | `/metrics` | read, without namespace scopes | Prometheus text. It names every namespace, so a scoped key gets `403` |
| GET | `/v1/namespaces` | read | Namespaces with locales, chains and counts; `limit`, `cursor` |
| POST | `/v1/namespaces` | write | Create with default locale and optional locales |
| GET / PATCH / DELETE | `/v1/namespaces/:ns` | read / write / write | One namespace; change description or default locale (the answer lists the values the new default leaves unpublishable in `mismatched`); delete with every release |
| PUT / DELETE | `/v1/namespaces/:ns/locales/:locale` | write | Add a locale or set its fallback; remove it |
| GET | `/v1/namespaces/:ns/keys` | read | Keys with values and review state; `q`, `missing=<locale>`, `review=pending\|approved\|rejected` (with `reviewLocale`), `limit`, `cursor` |
| GET / PUT / DELETE | `/v1/namespaces/:ns/keys/:key` | read / write / write | One key; create or merge values (`null` removes); delete |
| POST | `/v1/namespaces/:ns/keys/:key/mt` | write | `{ target, overwrite? }`: machine translation of the default value into `target`, stored `pending` with origin `mt` (calls `MT_URL`) |
| POST / GET | `/v1/namespaces/:ns/keys/:key/comments` | write / read | Add `{ text, mediaId? }`; list newest first (`limit`, `cursor`) |
| DELETE | `/v1/namespaces/:ns/keys/:key/comments/:id` | write (author) or admin | Delete a comment |
| GET | `/v1/namespaces/:ns/keys/:key/history` | read | Value changes newest first: `{ id, locale, value, actor, at, reason }`; `locale`, `limit`, `cursor` |
| POST | `/v1/namespaces/:ns/import` | write | Load flat or nested JSON into one locale; `mode: merge` (default) or `replace` (drops what the file lacks, reported as `removed`); `?dryRun=true` reports without storing |
| GET | `/v1/namespaces/:ns/export/:locale` | read | One locale's own values; `source=draft\|published`, `format=flat\|nested` |
| POST | `/v1/namespaces/:ns/review` | `REVIEWER_ROLE` | `{ decision: approve\|reject, note?, items: [{ key, locale, value? }] }` → `{ updated, skipped: [{ key, locale, code, reason }] }` |
| PATCH | `/v1/namespaces/:ns/reviews/:id` | write | `{ assignee }` (or `null`) on one value; `id` is `<key>:<locale>` |
| GET | `/v1/reviews` | read | Values across namespaces as review items; `assignee`, `state`, `namespace`, `limit`, `cursor` |
| POST | `/v1/namespaces/:ns/publish` | write | Draft to release N+1; `409 UNPUBLISHABLE` with the problems while values drifted |
| POST | `/v1/namespaces/:ns/rollback` | write | `{ release, restoreDraft? }`: earlier content as a new release |
| GET | `/v1/namespaces/:ns/releases`, `/v1/namespaces/:ns/releases/:number` | read | Release history; one release with content |
| GET | `/v1/namespaces/:ns/releases/:a/diff/:b` | read | `{ added, removed, changed: [{ key, locale, from, to }], truncated }` from release `a` to `b`, at most 10 000 entries |
| GET | `/v1/bundles/:ns/:locale` | read, or none when public | Published, fallback-resolved strings; strong `ETag` / `If-None-Match` → `304` (no `Last-Modified`), `Cache-Control: public, max-age=60` |
| GET | `/v1/tm` | read | Translation memory: `q`, `source`, `target`, `limit` (≤ 10) → `{ items: [{ namespace, key, score, source, target, targetReview }], nextCursor: null }` |
| GET | `/v1/stats` | read | Totals (namespaces, keys, locales, missing, mismatched, releases, last publish) and one row per namespace |

Errors are `{ "error": { "code", "message", "details"? } }` with stable codes: `VALIDATION_FAILED`, `INVALID_LOCALE`, `INVALID_FALLBACK`, `INVALID_VALUE`, `INVALID_MESSAGE`, `DEFAULT_REQUIRED`, `PLACEHOLDER_MISMATCH`, `INVALID_CURSOR` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `NAMESPACE_NOT_FOUND`, `LOCALE_NOT_FOUND`, `KEY_NOT_FOUND`, `RELEASE_NOT_FOUND`, `NOT_PUBLISHED`, `COMMENT_NOT_FOUND`, `REVIEW_NOT_FOUND`, `NOT_FOUND` (404); `NAMESPACE_EXISTS`, `LOCALE_IN_USE`, `NESTED_CONFLICT`, `UNPUBLISHABLE`, `LIMIT_EXCEEDED`, `TRANSLATION_EXISTS`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `RATE_LIMITED` (429); `MT_FAILED` (502); `MT_UNAVAILABLE` (503). A review answers 200 and lists the items it skipped with `SELF_REVIEW` or `CHANGED`. Full contract: [openapi.yaml](openapi.yaml).

### From an application

```bash
curl -s -H "Authorization: Bearer $READ_KEY" http://localhost:3013/v1/bundles/web/tr-CY
# {"namespace":"web","locale":"tr-CY","chain":["tr-CY","tr","en"],"release":5,"publishedAt":"…","strings":{"cart.items":"{count} ürün","nav.cart":"Cart"}}
```

Keep the `ETag` and send it as `If-None-Match`; an unchanged release answers `304`. A small caching client is in [examples/bundles.md](examples/bundles.md).

`/v1/info` capabilities: `locale-fallback`, `placeholder-check`, `releases`, `bundle-etag`, `import-export`, `icu-messages`, `review`, `history`, `comments`, `release-diff`, `translation-memory`, `machine-translation` when `MT_URL` is set, and `public-bundles` when `CONTENT_PUBLIC_BUNDLES=true`.

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. `GET /v1/namespaces` pages by name (`limit` default 200, max 500; a namespace-scoped key only ever sees its own names); releases page newest first. Every cursor is opaque (base64url); an edited or foreign one is `400 INVALID_CURSOR`.
- Namespace creation, import, publish, review and rollback honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`.

## Examples

Scenario walkthroughs for every feature (requests, responses, pitfalls): [examples/README.md](examples/README.md).

## Configuration

All configuration is environment variables; see [.env.example](.env.example) for every variable with comments.

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `3013`, `0.0.0.0` | Listen address |
| `CONTENT_API_KEYS` | required | `id:secret[:role[:ns+ns]]`, comma separated; role `read`, `write`, `readwrite` (default) or `admin` (also deletes anyone's comments); optional namespace scope; secrets ≥ 32 chars, unique |
| `ACTOR_KEYS` | empty | Key ids (the console) that act for people: every write must name the person in `X-Actor` and prove it in `X-Actor-Signature`, else `400 ACTOR_REQUIRED` or `403 ACTOR_SIGNATURE_INVALID`; records show that person instead of the key id. Both headers are ignored for every other key |
| `ACTOR_SIGNING_KEY` | empty | Secret (≥ 32 characters) shared with the console, which signs `X-Actor` with it. Set together with `ACTOR_KEYS`, both or neither; not an API key, and a different one per service |
| `CONTENT_PUBLIC_BUNDLES` | `false` | Serve bundles to requests without an `Authorization` header |
| `DB_PATH`, `DB_BACKUP_DIR` | `./data/content.db`, next to the file | SQLite file; pre-migration snapshot directory |
| `BODY_LIMIT` | `1048576` | Request body bytes (bounds one import) |
| `RATE_LIMIT_MAX` | `1200` | Requests per minute per key (per IP for anonymous bundles) |
| `MAX_VALUE_LENGTH` | `4096` | Characters per value |
| `MAX_KEYS_PER_NAMESPACE`, `MAX_LOCALES_PER_NAMESPACE` | `20000`, `50` | Size limits |
| `RELEASE_RETENTION` | `100` | Releases kept per namespace |
| `PUBLISH_REQUIRES_REVIEW` | `false` | Publishing needs every draft value approved by someone other than its writer |
| `REVIEWER_ROLE` | `readwrite` | Minimum key role that may approve or reject values (and roll back with `restoreDraft`): `write`, `readwrite` or `admin` (order `read` < `write` < `readwrite` < `admin`) |
| `HISTORY_KEEP` | `50` | History entries kept per key and locale (1 to 10 000); older ones are deleted on write |
| `MT_URL`, `MT_API_KEY` | empty | Machine translation hook (both or neither): full endpoint URL, https (http only with `ALLOW_INSECURE_URLS=true`), called with `Authorization: Bearer MT_API_KEY` |
| `MT_ALLOWED_HOSTS` | the host of `MT_URL` | Hosts (or parent domains) the hook may be on; `MT_URL` must match one |
| `MT_ALLOW_PRIVATE` | `false` | Allow the hook to resolve to private or loopback addresses (an on-premises MT server); link-local and cloud metadata addresses are refused in every case |
| `MT_TIMEOUT_MS` | `5000` | One hook call, 500 to 30 000 ms, no retry; DNS lookup, connect and response share this one budget. Above 5 000 it lengthens the shutdown budget: raise PM2 `kill_timeout` with it |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, comma separated, no host names. The client is the first unlisted address in `X-Forwarded-For`, from the right; any other peer's forwarding headers are ignored. Behind atc-gateway the address it connects from (`127.0.0.1,::1` on one host), never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start |
| `TLS_CERT_PATH`, `TLS_KEY_PATH` | empty | Serve HTTPS directly (both or neither) |
| `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY`, `WEBHOOK_OUT_TIMEOUT_MS` | empty, empty, `5000` | Publish events to atc-webhook-out (URL and key both or neither; a `publish` key) |
| `AUDIT_URL`, `AUDIT_API_KEY` | empty | Forward audit events (both or neither) |
| `AUDIT_DRAIN_MS` | `5000` | Shutdown budget for delivering the audit backlog (`30s` and the other duration forms are accepted). The force-exit budget is max(5 000, `MT_TIMEOUT_MS`) + `WEBHOOK_OUT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 (20 000 ms by default); PM2 `kill_timeout` (25 000) must exceed it, see [docs/READINESS.md](docs/READINESS.md) |
| `LOG_LEVEL` | `info` | Pino level |

Invalid configuration stops the process at start with a readable message.

## Security notes

- API keys are compared in constant time over every configured key; roles are enforced per route.
- With public bundles on, only `GET /v1/bundles/*` is reachable without a key, and only published strings are exposed. A request that sends a key is still verified.
- Request bodies are schema-validated and unknown fields rejected. Locales, keys and namespace names are pattern-checked; values are length-capped.
- Values are plain strings. Applications must escape them for their output context (HTML, attributes, SQL) like any other text.
- Audit events never contain translated text or comment text, only keys, locales, ids and counts.
- The machine translation hook is the only call made on the request path: the key's default-locale value leaves the platform for `MT_URL`. The host is allowlisted (`MT_ALLOWED_HOSTS`), checked to resolve to public addresses (unless `MT_ALLOW_PRIVATE`), redirects are refused, the answer is capped at 256 KiB and validated like any other write before it is stored.

## Code layout

```
src/
  index.js               entry point
  application.js         composition root, lifecycle
  config.js              environment parsing and validation
  db.js                  schema migrations
  domain/
    content-service.js   draft rules, history, comments, review, publish/rollback/diff, bundles, import/export, MT, TM, stats
    rules.js             Locales (canonical tags, chains), Placeholders, KeyPaths (flatten/nest)
    trigrams.js          Trigrams (normalisation, Dice) for the translation memory
    errors.js            ContentError codes and statuses
  store/                 ContentStore (draft, history, comments), MemoryStore (trigram index), ReleaseStore (releases)
  net/mt-client.js       MtClient: the optional machine translation hook
  http/                  ContentApi routes, ApiKeyAuth, Schemas, Views, Cursors
test/                    node:test suites
examples/                feature walkthroughs
docs/READINESS.md        operational contract
```

## Out of scope by design

- Formatting messages on the server: bundles carry ICU source strings, clients format them. The parser checks structure and plural categories, not number or date skeletons inside a style (`{n, number, ::currency/EUR}` is accepted as written).
- Rich content (HTML, Markdown, media). Values are plain strings.
- Machine translation engines: the service calls one hook (`MT_URL`) with a fixed contract; adapting a vendor API is the hook's job. Bulk machine translation of a whole locale is not offered (one key per call).
- Restoring a value from history in one call: history is read-only, write the old text again.
- Automatic locale truncation: `de-CH` does not fall back to `de` unless `de-CH` is configured with `fallback: "de"`.
- Key rotation without restart (edit `CONTENT_API_KEYS` and restart; keys can be limited to namespaces).
- Fetching or validating comment screenshots: `mediaId` is an opaque atc-media id, resolved by the client.

## Events

With `WEBHOOK_OUT_URL` set, a publish sends `content.release.published` and a rollback `content.release.rolled_back` (namespace, release number, actor). Subscribers refresh their copy instead of waiting for `max-age`. Best effort: events wait in memory (at most 500; the oldest is dropped when full) and a crash before delivery loses them, so a mirror such as atc-search then stays on the previous release until the next publish or a manual sync of that namespace; `events_publish_total{outcome="dropped"}` counts the losses. See [examples/events.md](examples/events.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor (or, for a key in `ACTOR_KEYS`, the proven person as actor and the key in `meta.via`), the namespace or key as target, client IP, user agent and request id. Actions: `atc-content.namespace.create|update|delete`, `atc-content.locale.upsert|delete`, `atc-content.key.upsert|delete`, `atc-content.comment.create|delete`, `atc-content.review.assign`, `atc-content.value.review`, `atc-content.translation.mt`, `atc-content.translations.import`, `atc-content.release.publish|rollback`. Events are buffered and sent in batches; the audit service being down never fails a request. Event shape and `meta` per action: [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process owns one SQLite file (`ecosystem.config.cjs` pins `instances: 1`). The serialized-bundle cache is keyed by release number and always correct; bundle request counters are per process. See [docs/READINESS.md](docs/READINESS.md) for the full contract.

## Observability

Structured request logs with request id and trace context, `/metrics` in Prometheus text (namespaces, keys, locales, missing and mismatched translations, latest release and publish time per namespace, bundle requests), `/v1/stats` for dashboards, and `/ready` that pings the database (cached 10 s). See [docs/READINESS.md](docs/READINESS.md).

Event publishing is observable as `events_publish_enabled`, `events_publish_total{result="published|sent|dropped|failed"}` and `events_publish_pending`.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The only state to protect is the SQLite file at `DB_PATH` (default `./data/content.db`, plus its WAL sidecars while running). Take an online copy with `sqlite3 data/content.db "VACUUM INTO 'backup.db'"`. Restore by stopping the service, replacing the file and starting again. Before applying a pending migration to an existing database the service snapshots the file to `DB_PATH.pre-v<N>-<timestamp>-<pid>` (directory overridable with `DB_BACKUP_DIR`). Migrations are not reversible; to roll back, restore the pre-migration copy and run the previous version.

## License

MIT, see [LICENSE](LICENSE).
