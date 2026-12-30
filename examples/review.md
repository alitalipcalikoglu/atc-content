# Translator review

Every value has a review state: `pending` (new or changed), `approved` or `rejected`. Reviews are recorded with who, when and an optional note.

## Find what needs review

```bash
curl "$CONTENT/v1/namespaces/web/keys?review=pending&reviewLocale=tr" -H "Authorization: Bearer $KEY"
```

Each key carries its review per locale:

```json
{ "key": "checkout.pay", "values": { "en": "Pay {amount}", "tr": "{amount} öde" },
  "updatedBy": { "en": "dev.ali", "tr": "translator" },
  "review": { "en": { "state": "approved", "by": "lead.ayse", "at": "2026-10-16T08:10:00.000Z", "note": null },
              "tr": { "state": "pending", "by": null, "at": null, "note": null } } }
```

`GET /v1/namespaces/web` has the counts per locale: `"review": { "tr": { "pending": 12, "approved": 230, "rejected": 1 } }`.

## Approve or reject

```bash
curl -X POST "$CONTENT/v1/namespaces/web/review" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "decision": "approve",
  "note": "checked against the style guide",
  "items": [ { "key": "checkout.pay", "locale": "tr", "value": "{amount} öde" }, { "key": "nav.home", "locale": "tr" } ]
}'
```

```json
{ "updated": 1, "skipped": [ { "key": "nav.home", "locale": "tr", "code": "SELF_REVIEW", "reason": "translator wrote this value; someone else must review it" } ] }
```

Skipped items and why:

| Code | Meaning |
|---|---|
| `SELF_REVIEW` | The reviewer is the value's last writer. Through the console the signed-in admin is the actor (`X-Actor`, signed), so two admins can review each other's work with the same console key. |
| `CHANGED` | `value` was sent and the draft value is different now: someone edited it while you were reading. Look again. |
| `NOT_FOUND` | No value for that key and locale. |
| `INVALID_LOCALE` | The locale tag is not valid. |

Rejecting works the same way with `"decision": "reject"`; put the reason in `note`. Any edit afterwards sets the value back to `pending`.

## Who may approve

Approving and rejecting both need a key whose role is at least `REVIEWER_ROLE` (default `readwrite`; `write`, `readwrite` or `admin`). A translator's `write` key can edit but gets `403 FORBIDDEN` on any `decision`. The check runs before the body is looked at. A rollback with `"restoreDraft": true` brings the values back as `approved`, so it needs the same role; a plain rollback needs `write`. Set `REVIEWER_ROLE=write` to let every write-capable key review, or `admin` to keep review to admin keys.

The four-eyes rule holds whatever the role: the value's last writer (key id, or the person proven in `X-Actor`) is skipped with `SELF_REVIEW`.

## Assign reviews

A review item is one value, identified as `<key>:<locale>` (`checkout.pay:tr`). Ask someone to review it:

```bash
ccurl -X PATCH $CONTENT/v1/namespaces/web/reviews/checkout.pay:tr -d '{"assignee":"lead.ayse"}'
```

```json
{ "review": { "id": "checkout.pay:tr", "namespace": "web", "key": "checkout.pay", "locale": "tr", "state": "pending",
  "assignee": "lead.ayse", "assignedBy": "pm.can", "assignedAt": "2026-11-03T09:00:00.000Z",
  "updatedBy": "translator", "updatedAt": "2026-11-02T17:40:00.000Z", "reviewedBy": null, "reviewedAt": null, "note": null } }
```

`{"assignee": null}` clears it. The value's writer cannot be assigned (`400 INVALID_VALUE`): they could never approve it. The assignment stays when the value changes (the state goes back to `pending`, the same person is still asked); a rollback with `restoreDraft` clears it, since restored values come back approved.

Each reviewer's queue, across namespaces:

```bash
ccurl "$CONTENT/v1/reviews?assignee=lead.ayse&state=pending&limit=50"
```

`{ items: [review, …], nextCursor }`, ordered by namespace, key and locale; filter with `assignee`, `state` and `namespace`. A key scoped to some namespaces only sees those (and `403` when it asks for another one by `namespace`). Assigning is a hint: anyone with the reviewer role may still approve, and the assignee needs that role too.

## Require approval before publishing

```
PUBLISH_REQUIRES_REVIEW=true
```

Publishing then fails while any value is not approved:

```json
{ "error": { "code": "UNPUBLISHABLE", "message": "2 value(s) must be fixed before publishing",
  "details": { "problems": [ { "key": "checkout.pay", "locale": "tr", "reason": "not approved (pending)" }, { "key": "nav.home", "locale": "tr", "reason": "not approved (rejected)" } ] } } }
```

Default-locale values need approval too. Without the setting, review states are only information.

## Pitfalls

- Imports create `pending` values; with `PUBLISH_REQUIRES_REVIEW` plan a review round after them. A rollback with `restoreDraft` restores values as `approved` (reviewer: the rollback actor, note `restored from release N`): they were published, so they had passed review.
- A key with a single writer (one API key, no `X-Actor`) can never be self-approved: give reviewers their own key, or review through the console.
