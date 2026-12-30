# Comments and screenshots

Translators and developers discuss a key next to it: "the button is too narrow for this", with a screenshot of the screen in question.

## Attach a screenshot

Upload the image to atc-media first (that service owns files); keep the id it returns. This service only stores the id, it never downloads or checks the file:

```bash
ccurl -X POST $CONTENT/v1/namespaces/web/keys/checkout.pay/comments -d '{
  "text": "The German text wraps on small phones, see screenshot.",
  "mediaId": "f_8Jk2mQ"
}'
```

`201`:

```json
{ "comment": { "id": 41, "author": "ayse.k", "text": "The German text wraps on small phones, see screenshot.", "mediaId": "f_8Jk2mQ", "createdAt": "2026-11-03T10:20:00.000Z" } }
```

The author is the actor: the key id, or the proven person in `X-Actor` for a console key listed in `ACTOR_KEYS`. Leave `mediaId` out for a plain comment.

## Read the thread

```bash
ccurl "$CONTENT/v1/namespaces/web/keys/checkout.pay/comments?limit=20"
```

Newest first, `{ items, nextCursor }`; pass `nextCursor` back as `cursor` for older comments. The client turns `mediaId` into an image URL through atc-media.

## Delete

```bash
ccurl -X DELETE $CONTENT/v1/namespaces/web/keys/checkout.pay/comments/41    # 204
```

Only the comment's author (same actor, write-capable key) or an `admin` key may delete it; anyone else gets `403 FORBIDDEN`. Deleting is final. Deleting the key deletes all its comments.

## Pitfalls

- `400 VALIDATION_FAILED`: empty text, more than 2 000 characters, or a `mediaId` with characters other than letters, digits, `_` and `-`.
- `409 LIMIT_EXCEEDED`: a key holds at most 1 000 comments.
- `404 COMMENT_NOT_FOUND`: wrong id, already deleted, or the id belongs to another key.
- Deleting a comment does not delete the screenshot in atc-media; remove it there if it is no longer needed.
- Audit events record the comment id and whether a screenshot was attached, never the text.
