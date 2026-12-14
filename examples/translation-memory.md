# Translation memory

A translator filling in `tr` for "Add to your cart" can reuse what the team already wrote for similar English strings in any namespace.

## Ask for suggestions

```bash
ccurl "$CONTENT/v1/tm?q=Add%20to%20your%20cart&source=en&target=tr"
```

```json
{
  "items": [
    { "namespace": "shop", "key": "cart.add", "score": 0.8, "source": "Add to cart", "target": "Sepete ekle", "targetReview": "approved" },
    { "namespace": "web", "key": "basket.add", "score": 0.571, "source": "Add to the basket", "target": "Sepete ekle", "targetReview": "pending" }
  ],
  "nextCursor": null
}
```

- `score` is the Dice similarity of the two texts' character trigrams (1 = same text after normalising case, whitespace and Unicode forms). Only matches of 0.5 or more are returned, best first, at most 10 (`limit` can lower that). The lookup counts shared trigrams on an index and drops every value that cannot reach 0.5 before scoring, so it stays fast as the memory grows (about 100 ms at 40 000 values).
- `source` is the matching value in the source locale, `target` the same key's value in the target locale. Keys without a target value are skipped.
- `targetReview` helps pick: an `approved` translation is safer to reuse than a `pending` one.

Any locale can be the source: `source=tr&target=de` finds German for Turkish text. Draft values are searched, not only published ones.

## Using a suggestion

Suggestions are never written by this call. Copy the one you like into the key:

```bash
ccurl -X PUT $CONTENT/v1/namespaces/web/keys/cart.add.short -d '{"values":{"tr":"Sepete ekle"}}'
```

The usual checks apply: the placeholders must match the default value's, so a suggestion with `{count}` will not fit a source without it.

## Pitfalls

- A key scoped to some namespaces only gets suggestions from those namespaces.
- Only the first 256 characters of a value are indexed; long paragraphs match on their beginning.
- Very short queries (one or two characters) rarely reach 0.5 against longer texts; that is expected.
- Suggestions contain translated text from other namespaces: a read key for one application can see wording of another unless the key is scoped.
