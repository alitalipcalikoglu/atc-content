# Machine translation

An optional hook turns the default-locale text into a first draft for another locale. The draft is stored as `pending`, marked `origin: "mt"`, and must be approved by someone else like any other value.

## Configure

```
MT_URL=https://mt.internal.example.com/v1/translate
MT_API_KEY=<the key your MT gateway expects>
MT_TIMEOUT_MS=5000
# MT_ALLOWED_HOSTS=example.com      # default: the host of MT_URL only
# MT_ALLOW_PRIVATE=true             # only for an MT server on a private network
```

`MT_URL` is https (http only with `ALLOW_INSECURE_URLS=true` on a local install). `/v1/info` lists `machine-translation` when it is set. Without it, the route answers `503 MT_UNAVAILABLE`.

## The hook contract

The service sends one request per translation, no retry:

```http
POST /v1/translate HTTP/1.1
Host: mt.internal.example.com
Authorization: Bearer <MT_API_KEY>
Content-Type: application/json

{ "source": "Hello {name}, you have {count, plural, one {# message} other {# messages}}", "sourceLocale": "en", "targetLocale": "tr" }
```

and expects `200` with:

```json
{ "translation": "Merhaba {name}, {count, plural, other {# mesajınız}} var" }
```

Put an adapter in front of a commercial engine if its API looks different. Keep ICU arguments intact: the answer goes through the same checks as a human edit.

## Translate one key

```bash
ccurl -X POST $CONTENT/v1/namespaces/web/keys/inbox.greeting/mt -d '{"target":"tr"}'
```

`201`:

```json
{ "result": "added", "locale": "tr", "sourceLocale": "en",
  "key": { "key": "inbox.greeting", "values": { "en": "Hello {name}, …", "tr": "Merhaba {name}, …" },
           "origin": { "en": "human", "tr": "mt" },
           "review": { "tr": { "state": "pending", "by": null, "at": null, "note": null, "assignee": null } }, "…": "…" } }
```

The key history gets an entry with reason `mt` and the requester as actor. Because the requester counts as the writer, they cannot approve the suggestion themselves (`SELF_REVIEW`). Assign it (`PATCH …/reviews/inbox.greeting:tr`) to a reviewer who reads Turkish. Any human edit sets `origin` back to `human`.

## When a value exists

A target that already has a value is refused before the hook is called:

```json
{ "error": { "code": "TRANSLATION_EXISTS", "message": "\"inbox.greeting\" already has a tr value; send overwrite: true to replace it" } }
```

Send `{"target":"tr","overwrite":true}` to replace it (`200`, `result: "updated"`).

## Failures

`502 MT_FAILED`, nothing stored, with `details.reason`:

| `reason` | Meaning |
|---|---|
| `TIMEOUT`, `NETWORK` | No answer within `MT_TIMEOUT_MS` (the DNS lookup counts: a resolver that never answers ends the call at the limit), or the host is unreachable |
| `TARGET_BLOCKED` | The host resolved to a private address without `MT_ALLOW_PRIVATE`, or is not in `MT_ALLOWED_HOSTS` |
| `HTTP_503`, `QUOTA`, … | The hook answered an error: its status, or its own `error.code` |
| `BAD_RESPONSE` | No non-empty `translation` string in the answer |
| `PLACEHOLDER_MISMATCH`, `INVALID_MESSAGE`, `INVALID_VALUE` | The answer broke ICU structure, changed placeholders or was too long |
| `SOURCE_CHANGED` | Someone edited the default value while the hook was working; request again |

Other refusals: `400 INVALID_VALUE` when `target` is the default locale, `404 LOCALE_NOT_FOUND` when it is not configured, `400 DEFAULT_REQUIRED` when the key has no default value.

## Pitfalls

- The default-locale text leaves the platform for `MT_URL`. Point it only at an engine you are allowed to send that text to.
- Each call holds the request open up to `MT_TIMEOUT_MS`. Raising it above 5 000 also raises the shutdown budget (`forceExitMs`); raise PM2 `kill_timeout` and `docker stop -t` to stay above it.
- Audit events (`atc-content.translation.mt`) carry the locales and the result, never the text.
