import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE namespaces (
      name             TEXT PRIMARY KEY,
      default_locale   TEXT NOT NULL,
      description      TEXT NOT NULL DEFAULT '',
      created_by       TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      -- Last change to the draft (locales, keys, values).
      draft_updated_at INTEGER NOT NULL,
      -- Bumped on every draft change; published_version is the draft version the latest release
      -- holds, NULL when the latest release does not match the draft (never published, rollback).
      draft_version     INTEGER NOT NULL DEFAULT 0,
      published_version INTEGER
    );

    CREATE TABLE locales (
      ns         TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
      locale     TEXT NOT NULL,
      fallback   TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (ns, locale)
    );

    CREATE TABLE keys (
      ns          TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
      key         TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (ns, key)
    );

    CREATE TABLE translations (
      ns           TEXT NOT NULL,
      key          TEXT NOT NULL,
      locale       TEXT NOT NULL,
      value        TEXT NOT NULL,
      -- Sorted, comma-joined placeholder names; compared against the default locale's.
      placeholders TEXT NOT NULL,
      updated_by   TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (ns, key, locale),
      FOREIGN KEY (ns, key) REFERENCES keys(ns, key) ON DELETE CASCADE,
      FOREIGN KEY (ns, locale) REFERENCES locales(ns, locale) ON DELETE CASCADE
    );
    CREATE INDEX translations_locale ON translations (ns, locale);

    -- Immutable published snapshots; content is the whole namespace as JSON.
    CREATE TABLE releases (
      ns          TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
      number      INTEGER NOT NULL,
      note        TEXT NOT NULL DEFAULT '',
      rollback_of INTEGER,
      key_count   INTEGER NOT NULL,
      content     TEXT NOT NULL,
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (ns, number)
    );
    `,
    `
    -- Translator workflow: every value change resets review to pending; a different person approves
    -- or rejects it. With PUBLISH_REQUIRES_REVIEW only approved values can be published.
    ALTER TABLE translations ADD COLUMN review TEXT NOT NULL DEFAULT 'pending' CHECK (review IN ('pending', 'approved', 'rejected'));
    ALTER TABLE translations ADD COLUMN reviewed_by TEXT;
    ALTER TABLE translations ADD COLUMN reviewed_at INTEGER;
    ALTER TABLE translations ADD COLUMN review_note TEXT;
    CREATE INDEX translations_review ON translations (ns, review);
    `,
    `
    -- Every change to a draft value: who, when, why. value NULL = the value was removed. The newest
    -- HISTORY_KEEP entries are kept per (ns, key, locale); deleting the key or locale deletes its history.
    CREATE TABLE translation_history (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      ns     TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
      key    TEXT NOT NULL,
      locale TEXT NOT NULL,
      value  TEXT,
      actor  TEXT NOT NULL,
      at     INTEGER NOT NULL,
      reason TEXT NOT NULL
    );
    CREATE INDEX translation_history_key ON translation_history (ns, key, locale, id);
    `,
    `
    -- Discussion per key. media_id references a file in atc-media (a screenshot); only the id is kept,
    -- this service never fetches it. Deleting the key deletes its comments.
    CREATE TABLE key_comments (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ns         TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
      key        TEXT NOT NULL,
      author     TEXT NOT NULL,
      text       TEXT NOT NULL,
      media_id   TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX key_comments_key ON key_comments (ns, key, id);
    `,
    `
    -- Review assignment: who is asked to review a value. Kept when the value changes (the review goes
    -- back to pending, still assigned); listed across namespaces by GET /v1/reviews.
    ALTER TABLE translations ADD COLUMN assignee TEXT;
    ALTER TABLE translations ADD COLUMN assigned_by TEXT;
    ALTER TABLE translations ADD COLUMN assigned_at INTEGER;
    CREATE INDEX translations_assignee ON translations (assignee, review, ns, key, locale);
    `,
    `
    -- Translation memory: a trigram index over draft values (GET /v1/tm). Both tables cascade from
    -- translations; values written before this migration are indexed at start-up (MemoryStore.reindexMissing).
    CREATE TABLE tm_entries (
      ns     TEXT NOT NULL,
      key    TEXT NOT NULL,
      locale TEXT NOT NULL,
      grams  INTEGER NOT NULL,
      PRIMARY KEY (ns, key, locale),
      FOREIGN KEY (ns, key, locale) REFERENCES translations(ns, key, locale) ON DELETE CASCADE
    );
    CREATE TABLE tm_grams (
      locale TEXT NOT NULL,
      gram   TEXT NOT NULL,
      ns     TEXT NOT NULL,
      key    TEXT NOT NULL,
      PRIMARY KEY (locale, gram, ns, key),
      FOREIGN KEY (ns, key, locale) REFERENCES translations(ns, key, locale) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX tm_grams_owner ON tm_grams (ns, key, locale);
    `,
    `
    -- Where a value came from: 'mt' = stored from the machine translation hook (pending review),
    -- 'human' = written by a person or a client. Any later write sets it again.
    ALTER TABLE translations ADD COLUMN origin TEXT NOT NULL DEFAULT 'human' CHECK (origin IN ('human', 'mt'));
    `,
  ];
}
