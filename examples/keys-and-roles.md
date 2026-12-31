# API keys and roles

`CONTENT_API_KEYS=id:secret[:role[:ns+ns]]`, comma separated. Secrets are at least 32 characters and unique (`openssl rand -hex 32`). The id becomes the actor in `createdBy`, `updatedBy` and audit events.

| Role | Can |
|---|---|
| `read` | bundles, export, list and get namespaces/keys/releases, stats, metrics |
| `write` | create/change/delete namespaces, locales and keys, import, publish, rollback |
| `readwrite` (default) | both; approves and rejects values (with the default `REVIEWER_ROLE=readwrite`) |
| `admin` | everything `readwrite` does, plus deleting anyone's comment |

Every review verdict needs at least `REVIEWER_ROLE` (default `readwrite`, order `read` < `write` < `readwrite` < `admin`): a `write` key can edit but cannot approve, reject, or roll back with `restoreDraft: true`. Deleting a comment needs to be its author or an `admin` key.

## Scenario: the usual set

```
CONTENT_API_KEYS=atc-console:<64 hex>,web-frontend:<64 hex>:read,translation-sync:<64 hex>:write
```

- `atc-console`: people editing and publishing.
- `web-frontend`: the application's server fetching bundles; cannot change anything.
- `translation-sync`: a CI job importing files from a translation vendor; cannot read bundles or stats.

```bash
curl -s -H "Authorization: Bearer $FRONTEND_KEY" -X POST $CONTENT/v1/namespaces/web/publish
# 403 { "error": { "code": "FORBIDDEN", "message": "this API key has no write access" } }
```

## Pitfalls

- Rotating a key means editing `CONTENT_API_KEYS` and restarting. To rotate without downtime, add the new key under a new id, roll it out, then remove the old one.
- A browser should not hold any key. Use `CONTENT_PUBLIC_BUNDLES=true` or fetch bundles server-side.

## Acting person (`X-Actor`)

A key listed in `ACTOR_KEYS` acts for people. Every request of it other than a read must say for whom, and prove it with the secret it shares with this service:

```
ACTOR_KEYS=atc-console
ACTOR_SIGNING_KEY=<64 hex>
```

```bash
T=$(($(date +%s) * 1000))
SIG=$(printf 'atc-actor\natc-content\nayse.k\natc-console\n%s\nadmin' "$T" | openssl dgst -sha256 -hmac "$ACTOR_SIGNING_KEY" -r | cut -d' ' -f1)
curl -s -X POST -H "Authorization: Bearer $CONSOLE_KEY" -H "X-Actor: ayse.k" -H "X-Actor-Signature: t=$T,r=admin,v1=$SIG" ...
```

The signed lines are `atc-actor`, the service id, the person, the key id, the time in milliseconds and the person's role (an empty line without `r=`). A signature is good for five minutes, for this service only.

| Status | Code | Meaning |
|---|---|---|
| 400 | `ACTOR_REQUIRED` | `X-Actor` or `X-Actor-Signature` is missing or malformed. The write is not recorded under the key instead. |
| 403 | `ACTOR_SIGNATURE_INVALID` | Another person, key, service or secret was signed, or it is older than five minutes. |

Records created by that call carry `ayse.k` (in `createdBy`, `updatedBy`) instead of `atc-console`, and so do audit events, with the key in `meta.via`. It is what the four-eyes rule of reviews compares: a console key without a proven person cannot write, publish or review at all, so nobody reviews their own value by leaving the header out. The name must match `[A-Za-z0-9][A-Za-z0-9._@-]{0,63}`. For any key not in the list both headers are ignored. The console sends the signed-in admin's username.

## Namespace scopes

A fourth field limits a key to some namespaces (`+` separated):

```bash
CONTENT_API_KEYS=atc-console:<64 hex>,web-frontend:<64 hex>:read:web+shop,translation-sync:<64 hex>:write:web
```

A scoped key gets `403 FORBIDDEN` for any route that names another namespace (bundles, keys, import, publish, ...), sees only its own namespaces in `GET /v1/namespaces`, may create a namespace only inside its scope, and is refused `GET /v1/stats` and `GET /metrics` (both cover everything). Use it for the key you hand to a front end or a gateway route: if that key leaks, only the namespaces it was given are exposed. Scopes are checked against names, not existence: a scoped key can create `web` if it is allowed `web`.
