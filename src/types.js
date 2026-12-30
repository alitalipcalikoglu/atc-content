/**
 * Shared JSDoc typedefs for the content service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 * @property {string[]|null} scopes  Namespaces this key may reach; null = all.
 */

/**
 * @typedef {object} Limits
 * @property {number} maxValueLength          Characters per translated value.
 * @property {number} maxKeysPerNamespace
 * @property {number} maxLocalesPerNamespace
 * @property {number} releaseRetention        Releases kept per namespace; older ones are pruned on publish.
 * @property {boolean} publishRequiresReview  Only approved values may be published.
 * @property {number} historyKeep             History entries kept per key and locale.
 */

/**
 * Machine translation hook (`MT_*`).
 * @typedef {object} MtTarget
 * @property {string} url             Full endpoint, https (http only with ALLOW_INSECURE_URLS=true).
 * @property {string} apiKey
 * @property {number} timeoutMs       Bound on one call; also bounds the request drain at shutdown.
 * @property {string[]} allowedHosts  Hosts (or parent domains) the hook may be on; the URL's own host by default.
 * @property {boolean} allowPrivate   Allow private/loopback addresses (an on-premises MT server).
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut  atc-webhook-out target for events; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {{ keys: string[], signingKey: string|null }} actors  Keys that act for people (`ACTOR_KEYS`) and the secret their `X-Actor` is signed with (`ACTOR_SIGNING_KEY`).
 * @property {boolean} publicBundles   Serve `GET /v1/bundles/*` without a key.
 * @property {number} rateLimitMax
 * @property {Limits} limits
 * @property {'write'|'readwrite'|'admin'} reviewerRole  Minimum key role that may approve values.
 * @property {MtTarget|null} mt   Machine translation hook; null = off.
 */

/**
 * @typedef {object} NamespaceRow
 * @property {string} name
 * @property {string} default_locale
 * @property {string} description
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 * @property {number} draft_updated_at
 * @property {number} draft_version
 * @property {number|null} published_version
 */

/**
 * @typedef {object} LocaleRow
 * @property {string} ns
 * @property {string} locale
 * @property {string|null} fallback
 * @property {number} created_at
 */

/**
 * @typedef {object} KeyRow
 * @property {string} ns
 * @property {string} key
 * @property {string} description
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} TranslationRow
 * @property {string} ns
 * @property {string} key
 * @property {string} locale
 * @property {string} value
 * @property {string} placeholders   Sorted, comma-joined names.
 * @property {string} updated_by
 * @property {number} updated_at
 * @property {'pending'|'approved'|'rejected'} review
 * @property {string|null} reviewed_by
 * @property {number|null} reviewed_at
 * @property {string|null} review_note
 * @property {'human'|'mt'} origin       `mt`: stored from the machine translation hook and not edited since.
 * @property {string|null} assignee      Person asked to review the value.
 * @property {string|null} assigned_by
 * @property {number|null} assigned_at
 */

/** @typedef {'edit'|'import'|'remove'|'restore'|'mt'} HistoryReason */

/**
 * One change to a draft value.
 * @typedef {object} HistoryRow
 * @property {number} id
 * @property {string} ns
 * @property {string} key
 * @property {string} locale
 * @property {string|null} value   null = removed.
 * @property {string} actor
 * @property {number} at
 * @property {HistoryReason} reason
 */

/**
 * A comment on a key.
 * @typedef {object} CommentRow
 * @property {number} id
 * @property {string} ns
 * @property {string} key
 * @property {string} author
 * @property {string} text
 * @property {string|null} media_id   atc-media file id (a screenshot); stored, never fetched.
 * @property {number} created_at
 */

/**
 * @typedef {object} ReleaseRow
 * @property {string} ns
 * @property {number} number
 * @property {string} note
 * @property {number|null} rollback_of
 * @property {number} key_count
 * @property {string} created_by
 * @property {number} created_at
 */

/**
 * Whole published namespace, stored as JSON on the release.
 * @typedef {object} ReleaseContent
 * @property {string} defaultLocale
 * @property {{ locale: string, fallback: string|null }[]} locales
 * @property {Record<string, { description: string, values: Record<string, string> }>} keys
 */

/**
 * @typedef {object} ImportReport
 * @property {string} locale
 * @property {'merge'|'replace'} mode
 * @property {boolean} dryRun    True: nothing was stored; the counts say what would have happened.
 * @property {number} removed    `replace` only: values (or, for the default locale, keys) deleted because the file lacks them.
 * @property {string[]} removedKeys  First 100 removed keys.
 * @property {number} added
 * @property {number} updated
 * @property {number} unchanged
 * @property {number} invalidCount
 * @property {{ key: string, reason: string }[]} invalid   First 100 rejected entries.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
