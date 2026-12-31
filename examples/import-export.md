# Import and export

## Scenario: loading an existing `en.json`

Flat and nested objects are both accepted; nested ones are flattened on `.`.

```bash
ccurl -X POST $CONTENT/v1/namespaces/web/import -d '{
  "locale": "en",
  "strings": {
    "nav": { "home": "Home", "cart": "Cart" },
    "cart.items": "{count} items",
    "Footer": "bad key",
    "count": 3
  }
}'
```

```json
{
  "locale": "en",
  "mode": "merge",
  "dryRun": false,
  "added": 3,
  "updated": 0,
  "unchanged": 0,
  "removed": 0,
  "removedKeys": [],
  "invalidCount": 2,
  "invalid": [
    { "key": "count", "reason": "value must be a string or an object of strings" },
    { "key": "Footer", "reason": "key must match [a-z0-9][a-z0-9._-]{0,127}" }
  ]
}
```

Valid entries are applied, invalid ones reported; a new key whose value is refused is not created (the first 100; `invalidCount` is the total). The default mode, `merge`, never deletes anything.

## Then the translations

```bash
ccurl -X POST $CONTENT/v1/namespaces/web/import -d '{"locale":"tr","strings":{"nav":{"home":"Ana sayfa"},"cart.items":"ürünler","ghost":"x"}}'
```

`cart.items` is reported with a placeholder reason and `ghost` with `unknown key; import en first`: only the default locale creates keys, other locales fill keys that already have a default value.

## Replace a locale with a file

When the file is the source of truth (a translation agency sends back the whole `tr.json`), `"mode": "replace"` makes the locale hold exactly the file's keys. Try it first with `?dryRun=true`: the import runs, the report is real, and everything is rolled back.

```bash
ccurl -X POST "$CONTENT/v1/namespaces/web/import?dryRun=true" -d '{"locale":"tr","mode":"replace","strings":{"nav":{"home":"Ana sayfa"}}}'
```

```json
{ "locale": "tr", "mode": "replace", "dryRun": true, "added": 0, "updated": 0, "unchanged": 1,
  "removed": 2, "removedKeys": ["cart.items", "nav.cart"], "invalidCount": 0, "invalid": [] }
```

Looks right? Send the same request without `dryRun`. What `replace` removes:

- another locale (`tr`): the `tr` values of keys the file does not list. The keys and their other values stay.
- the default locale (`en`): the keys the file does not list, **with every locale's value, history and comments** (a key exists through its default value). Run a dry run first.

Keys listed with an invalid value count as present and are kept as they were. Removed values appear in the key history with reason `import` and `value: null`. `removed` is the total, `removedKeys` the first 100.

## Export

```bash
ccurl "$CONTENT/v1/namespaces/web/export/tr"                              # draft, flat
ccurl "$CONTENT/v1/namespaces/web/export/tr?format=nested"                # draft, nested
ccurl "$CONTENT/v1/namespaces/web/export/tr?source=published"             # latest release
```

```json
{ "namespace": "web", "locale": "tr", "source": "draft", "release": null, "strings": { "nav": { "home": "Ana sayfa" } } }
```

Export returns that locale's own values without fallback, which is what a translator or a file-based workflow wants. Applications use [bundles](bundles.md).

## Pitfalls

- `format=nested` returns `409 NESTED_CONFLICT` when a key is also a prefix of another (`nav` and `nav.home`). Use the flat format for such namespaces.
- One import is one request; `BODY_LIMIT` (1 MiB default) bounds its size.
- The same key both flat (`"a.b"`) and nested (`{"a":{"b":…}}`) in one import: the second is reported as invalid.
