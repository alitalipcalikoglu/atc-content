# Key history

Every change to a draft value is recorded: the new value, who wrote it, when and why. Use it to answer "who changed the checkout button text last week?" or to copy an older wording back.

## Read a key's history

```bash
ccurl "$CONTENT/v1/namespaces/web/keys/checkout.pay/history?locale=tr&limit=2"
```

```json
{
  "items": [
    { "id": 812, "locale": "tr", "value": "{amount} öde", "actor": "ayse.k", "at": "2026-11-02T09:14:00.000Z", "reason": "edit" },
    { "id": 640, "locale": "tr", "value": "Öde: {amount}", "actor": "translator", "at": "2026-10-20T16:02:11.000Z", "reason": "import" }
  ],
  "nextCursor": "eyJpZCI6NjQwfQ"
}
```

Pass `nextCursor` back as `cursor` for older entries; it is `null` on the last page. Leave out `locale` to see every locale of the key in one timeline.

| `reason` | Written by |
|---|---|
| `edit` | `PUT /v1/namespaces/:ns/keys/:key` with a string value |
| `import` | `POST /v1/namespaces/:ns/import` (a `replace` import also records the values it drops, with `value: null`) |
| `remove` | `PUT …/keys/:key` with `null` for that locale |
| `mt` | `POST …/keys/:key/mt`, the machine translation suggestion |
| `restore` | `POST …/rollback` with `restoreDraft: true`, for every value it changed (`null` for a value it dropped) |

A write that does not change the value (the same text again, an import reporting `unchanged`) adds nothing.

## Copy an old wording back

History is read-only; to bring a wording back, write it again:

```bash
ccurl -X PUT $CONTENT/v1/namespaces/web/keys/checkout.pay -d '{"values":{"tr":"Öde: {amount}"}}'
```

That is a new `edit` entry and sends the value back to review (`pending`).

## Retention

`HISTORY_KEEP` (default 50) entries are kept per key and locale; the write that adds the 51st deletes the oldest. Deleting a key or a locale deletes its history; a key created again under the same name starts empty.

## Pitfalls

- `400 INVALID_CURSOR`: the cursor was edited or comes from another list.
- `404 KEY_NOT_FOUND`: history lives with the key; once the key is deleted it is gone too. Published releases still hold the old values.
- Values in history are the translated text itself: the read role is enough to see them, the same as for the key.
