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
    `
    -- Counters behind GET /v1/stats, /metrics and the namespace views, kept by triggers so that reading
    -- them costs a few rows however many values there are. draft_totals.blocked counts the values in
    -- other locales that stop a publish: no default-locale value, or placeholders that differ from it.
    CREATE TABLE draft_totals (
      ns      TEXT PRIMARY KEY REFERENCES namespaces(name) ON DELETE CASCADE,
      keys    INTEGER NOT NULL DEFAULT 0,
      blocked INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE draft_counts (
      ns       TEXT NOT NULL,
      locale   TEXT NOT NULL,
      pending  INTEGER NOT NULL DEFAULT 0,
      approved INTEGER NOT NULL DEFAULT 0,
      rejected INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (ns, locale),
      FOREIGN KEY (ns, locale) REFERENCES locales(ns, locale) ON DELETE CASCADE
    ) WITHOUT ROWID;

    INSERT INTO draft_totals (ns, keys, blocked)
      SELECT n.name, (SELECT COUNT(*) FROM keys k WHERE k.ns = n.name),
        (SELECT COUNT(*) FROM translations t LEFT JOIN translations d ON d.ns = t.ns AND d.key = t.key AND d.locale = n.default_locale
          WHERE t.ns = n.name AND t.locale <> n.default_locale AND (d.key IS NULL OR d.placeholders <> t.placeholders))
      FROM namespaces n;
    INSERT INTO draft_counts (ns, locale, pending, approved, rejected)
      SELECT l.ns, l.locale, COALESCE(SUM(t.review = 'pending'), 0), COALESCE(SUM(t.review = 'approved'), 0), COALESCE(SUM(t.review = 'rejected'), 0)
      FROM locales l LEFT JOIN translations t ON t.ns = l.ns AND t.locale = l.locale GROUP BY l.ns, l.locale;

    -- Release metadata without the content: created_by and created_at sit behind it in the row, so
    -- reading them there walks every page of a release that can hold megabytes.
    CREATE INDEX releases_meta ON releases (ns, number, note, rollback_of, key_count, created_by, created_at);

    CREATE TRIGGER draft_totals_namespace AFTER INSERT ON namespaces BEGIN
      INSERT INTO draft_totals (ns) VALUES (NEW.name);
    END;
    CREATE TRIGGER draft_counts_locale AFTER INSERT ON locales BEGIN
      INSERT INTO draft_counts (ns, locale) VALUES (NEW.ns, NEW.locale);
    END;
    CREATE TRIGGER draft_totals_key_insert AFTER INSERT ON keys BEGIN
      UPDATE draft_totals SET keys = keys + 1 WHERE ns = NEW.ns;
    END;
    CREATE TRIGGER draft_totals_key_delete AFTER DELETE ON keys BEGIN
      UPDATE draft_totals SET keys = keys - 1 WHERE ns = OLD.ns;
    END;
    CREATE TRIGGER draft_counts_insert AFTER INSERT ON translations BEGIN
      UPDATE draft_counts SET pending = pending + (NEW.review = 'pending'), approved = approved + (NEW.review = 'approved'), rejected = rejected + (NEW.review = 'rejected')
        WHERE ns = NEW.ns AND locale = NEW.locale;
    END;
    CREATE TRIGGER draft_counts_delete AFTER DELETE ON translations BEGIN
      UPDATE draft_counts SET pending = pending - (OLD.review = 'pending'), approved = approved - (OLD.review = 'approved'), rejected = rejected - (OLD.review = 'rejected')
        WHERE ns = OLD.ns AND locale = OLD.locale;
    END;
    CREATE TRIGGER draft_counts_review AFTER UPDATE OF review ON translations WHEN OLD.review <> NEW.review BEGIN
      UPDATE draft_counts SET pending = pending + (NEW.review = 'pending') - (OLD.review = 'pending'),
        approved = approved + (NEW.review = 'approved') - (OLD.review = 'approved'), rejected = rejected + (NEW.review = 'rejected') - (OLD.review = 'rejected')
        WHERE ns = NEW.ns AND locale = NEW.locale;
    END;

    -- A value of another locale is blocked on its own; the default value decides for every other locale of its key.
    CREATE TRIGGER draft_blocked_insert_other AFTER INSERT ON translations WHEN NEW.locale <> (SELECT default_locale FROM namespaces WHERE name = NEW.ns) BEGIN
      UPDATE draft_totals SET blocked = blocked + 1 - EXISTS (SELECT 1 FROM translations d WHERE d.ns = NEW.ns AND d.key = NEW.key AND d.locale = (SELECT default_locale FROM namespaces WHERE name = NEW.ns) AND d.placeholders = NEW.placeholders) WHERE ns = NEW.ns;
    END;
    CREATE TRIGGER draft_blocked_insert_default AFTER INSERT ON translations WHEN NEW.locale = (SELECT default_locale FROM namespaces WHERE name = NEW.ns) BEGIN
      UPDATE draft_totals SET blocked = blocked - (SELECT COUNT(*) FROM translations o WHERE o.ns = NEW.ns AND o.key = NEW.key AND o.locale <> NEW.locale AND o.placeholders = NEW.placeholders) WHERE ns = NEW.ns;
    END;
    CREATE TRIGGER draft_blocked_delete_other AFTER DELETE ON translations WHEN OLD.locale <> (SELECT default_locale FROM namespaces WHERE name = OLD.ns) BEGIN
      UPDATE draft_totals SET blocked = blocked - 1 + EXISTS (SELECT 1 FROM translations d WHERE d.ns = OLD.ns AND d.key = OLD.key AND d.locale = (SELECT default_locale FROM namespaces WHERE name = OLD.ns) AND d.placeholders = OLD.placeholders) WHERE ns = OLD.ns;
    END;
    CREATE TRIGGER draft_blocked_delete_default AFTER DELETE ON translations WHEN OLD.locale = (SELECT default_locale FROM namespaces WHERE name = OLD.ns) BEGIN
      UPDATE draft_totals SET blocked = blocked + (SELECT COUNT(*) FROM translations o WHERE o.ns = OLD.ns AND o.key = OLD.key AND o.locale <> OLD.locale AND o.placeholders = OLD.placeholders) WHERE ns = OLD.ns;
    END;
    CREATE TRIGGER draft_blocked_update_other AFTER UPDATE OF placeholders ON translations
      WHEN OLD.placeholders <> NEW.placeholders AND NEW.locale <> (SELECT default_locale FROM namespaces WHERE name = NEW.ns) BEGIN
      UPDATE draft_totals SET blocked = blocked + EXISTS (SELECT 1 FROM translations d WHERE d.ns = NEW.ns AND d.key = NEW.key AND d.locale = (SELECT default_locale FROM namespaces WHERE name = NEW.ns) AND d.placeholders = OLD.placeholders)
        - EXISTS (SELECT 1 FROM translations d WHERE d.ns = NEW.ns AND d.key = NEW.key AND d.locale = (SELECT default_locale FROM namespaces WHERE name = NEW.ns) AND d.placeholders = NEW.placeholders) WHERE ns = NEW.ns;
    END;
    CREATE TRIGGER draft_blocked_update_default AFTER UPDATE OF placeholders ON translations
      WHEN OLD.placeholders <> NEW.placeholders AND NEW.locale = (SELECT default_locale FROM namespaces WHERE name = NEW.ns) BEGIN
      UPDATE draft_totals SET blocked = blocked + (SELECT COUNT(*) FROM translations o WHERE o.ns = NEW.ns AND o.key = NEW.key AND o.locale <> NEW.locale AND o.placeholders = OLD.placeholders)
        - (SELECT COUNT(*) FROM translations o WHERE o.ns = NEW.ns AND o.key = NEW.key AND o.locale <> NEW.locale AND o.placeholders = NEW.placeholders) WHERE ns = NEW.ns;
    END;
    CREATE TRIGGER draft_blocked_default_locale AFTER UPDATE OF default_locale ON namespaces WHEN OLD.default_locale <> NEW.default_locale BEGIN
      UPDATE draft_totals SET blocked = (SELECT COUNT(*) FROM translations t LEFT JOIN translations d ON d.ns = t.ns AND d.key = t.key AND d.locale = NEW.default_locale
        WHERE t.ns = NEW.name AND t.locale <> NEW.default_locale AND (d.key IS NULL OR d.placeholders <> t.placeholders)) WHERE ns = NEW.name;
    END;
    `,
  ];
}
