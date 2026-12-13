# Release diff

Before rolling back, or when someone asks "what went live with release 14?", compare two releases.

## Compare

```bash
ccurl "$CONTENT/v1/namespaces/web/releases/13/diff/14"
```

```json
{
  "namespace": "web", "from": 13, "to": 14,
  "added":   [ { "key": "promo.banner", "locale": "en", "value": "Free shipping this week" } ],
  "removed": [ { "key": "legacy.notice", "locale": "tr", "value": "Eski sürüm" } ],
  "changed": [ { "key": "checkout.pay", "locale": "tr", "from": "Öde: {amount}", "to": "{amount} öde" } ],
  "truncated": false
}
```

- `added`: the value exists in release 14 only (a new key, or a locale filled in).
- `removed`: it existed in release 13 only (key deleted or value cleared).
- `changed`: both have it, with different text.

Lists are ordered by key, then locale. Swap the numbers (`/releases/14/diff/13`) to read the change backwards, which is exactly what a rollback from 14 to 13 would do. The same number twice gives empty lists.

## Large diffs

At most 10 000 entries are returned across the three lists; `truncated: true` means more were left out (a big import, a namespace restructure). Export both releases (`GET /v1/namespaces/web/export/<locale>?source=published` only covers the latest) or fetch them with `GET /v1/namespaces/web/releases/<n>` and compare offline.

## Pitfalls

- `404 RELEASE_NOT_FOUND`: one of the releases was pruned (`RELEASE_RETENTION`) or never existed.
- The diff covers values only; a changed default locale or fallback chain shows up through the values it affects, not as an entry of its own. `GET /v1/namespaces/web/releases/<n>` has `defaultLocale` and `locales` for that.
- Values are the translated text: the read role sees them, as with releases themselves.
