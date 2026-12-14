-- 0027 Pages (spec §5.6.1, plan rulings P4 and P10). Additive except one
-- loosening: notifications.item_id becomes nullable so a notification can
-- target a page instead. Every existing notification has an item_id, so the
-- new CHECK holds for all rows, and the Fase 2 image (which only inserts with
-- item_id and reads notifications through an inner JOIN on work_items) keeps
-- working on this schema (§5.0.4). Plain CREATE INDEX / CHECK: golang-migrate
-- runs this file as one transaction (§5.0.2).

-- Pages of a project. One level of sub-pages (G16) is enforced in Go under
-- the project lock; parent_id is SET NULL on purge so purging a parent never
-- fails because of a sub-page from another delete batch. ydoc_state is the
-- full Yjs state (NULL = never edited) and is written only by the collab
-- store path; content is the ProseMirror JSON as normalised by Go; and
-- content_text (<= 128 KiB in Go, G70) feeds search and snippets.
CREATE TABLE pages (
    id                     uuid PRIMARY KEY,
    project_id             uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    parent_id              uuid REFERENCES pages (id) ON DELETE SET NULL,
    title                  text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
    sort_key               text COLLATE "C" NOT NULL,
    ydoc_state             bytea,
    content_sha256         bytea,
    content                jsonb,
    content_text           text NOT NULL DEFAULT '',
    content_bytes          int NOT NULL DEFAULT 0,
    version                bigint NOT NULL DEFAULT 1,
    content_rev            bigint NOT NULL DEFAULT 0,
    editors_since_revision uuid[] NOT NULL DEFAULT '{}',
    created_by             uuid REFERENCES users (id),
    updated_by             uuid REFERENCES users (id),
    content_updated_by     uuid REFERENCES users (id),
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    content_updated_at     timestamptz,
    -- The save time of the last content event (at most one per 60 s, G69) and
    -- when the last hourly revision and the last one for a big shrink (at most
    -- one per 5 min) were taken: read with the page row, so a save needs
    -- nothing else to decide. A revision's own created_at cannot serve: it is
    -- when the old document was saved, perhaps days before it was replaced.
    last_content_event_at  timestamptz,
    last_hourly_revision_at timestamptz,
    last_shrink_revision_at timestamptz,
    deleted_at             timestamptz,
    deleted_by             uuid REFERENCES users (id),
    delete_batch           uuid,
    -- G70's cap is 131,072 bytes and is enforced in Go (the primary cap).
    -- left() counts characters, not bytes, so it is only a second guard: it
    -- bounds the indexed text at 131,072 characters (up to 4x that in bytes)
    -- if a row ever bypasses Go. A generated column is recomputed on every
    -- UPDATE of the row, so the bound also caps the cost of a title PATCH and
    -- of a content save.
    search_vec             tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('indonesian', left(content_text, 131072)), 'C')
    ) STORED,
    CONSTRAINT pages_parent_not_self CHECK (parent_id <> id)
);
-- ydoc_state is rewritten whole by every save (up to one per 2 s of typing)
-- and is already compact binary: store it out of line without trying to
-- compress it (lz4 would save 15 to 22 % of a save's WAL, measured on real
-- yjs states of Indonesian prose). Each save leaves dead TOAST chunks behind, so vacuum both the
-- table and its TOAST table at 2 % dead rows instead of 20 %.
ALTER TABLE pages ALTER COLUMN ydoc_state SET STORAGE EXTERNAL;
ALTER TABLE pages SET (autovacuum_vacuum_scale_factor = 0.02, toast.autovacuum_vacuum_scale_factor = 0.02);
-- The live tree of a project, in sibling order (list, snapshot, ranking).
CREATE INDEX pages_tree_idx ON pages (project_id, parent_id, sort_key, id) WHERE deleted_at IS NULL;
CREATE INDEX pages_search_idx ON pages USING gin (search_vec);
CREATE INDEX pages_title_trgm_idx ON pages USING gin (title gin_trgm_ops);
-- Trash list and the 30-day purge; restore and purge of a delete batch.
CREATE INDEX pages_deleted_idx ON pages (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX pages_delete_batch_idx ON pages (delete_batch) WHERE delete_batch IS NOT NULL;
-- The parent_id FK action (ON DELETE SET NULL) looks pages up by parent_id
-- on every purge; pages_tree_idx leads with project_id and skips deleted
-- rows, so it cannot serve that lookup.
CREATE INDEX pages_parent_idx ON pages (parent_id) WHERE parent_id IS NOT NULL;

-- Revisions hold the state before the save that triggered them (G26), without
-- ydoc_state: they are only previewed and copied. created_at is the old
-- content_updated_at, so it has no default. shrink marks a copy taken only
-- because the save cut the text by more than half; those have their own
-- quota, so they never push out the hourly history.
CREATE TABLE page_revisions (
    id           uuid PRIMARY KEY,
    page_id      uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    project_id   uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    content      jsonb,
    content_text text NOT NULL DEFAULT '',
    editor_ids   uuid[] NOT NULL DEFAULT '{}',
    shrink       boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL
);
CREATE INDEX page_revisions_page_idx ON page_revisions (page_id, created_at DESC);
-- The 30-day prune of page-housekeeping (every 6 h).
CREATE INDEX page_revisions_created_idx ON page_revisions (created_at);

-- Holds back repeated @mention notifications and emails per (page, user)
-- (G25, G82). Small (pruned after a day), so no further index.
CREATE TABLE page_mention_log (
    page_id     uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    notified_at timestamptz NOT NULL,
    emailed_at  timestamptz,
    PRIMARY KEY (page_id, user_id)
);

-- Live collab grants (G73): written by collab-token (upsert on the unique
-- key, mode refreshed: P4), extended by the internal check, deleted on
-- revoke, logout, deactivation, password reset or page deletion.
CREATE TABLE collab_grants (
    id         uuid PRIMARY KEY,
    page_id    uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    mode       text NOT NULL CHECK (mode IN ('read', 'write')),
    issued_at  timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    UNIQUE (page_id, user_id, session_id)
);
CREATE INDEX collab_grants_page_idx ON collab_grants (page_id, expires_at);
CREATE INDEX collab_grants_session_idx ON collab_grants (session_id);

-- Generic notification target: exactly one of item_id or page_id. Dropping
-- NOT NULL and adding a nullable column without a default rewrite nothing;
-- the CHECK validates every existing row (all have an item_id).
ALTER TABLE notifications ALTER COLUMN item_id DROP NOT NULL;
ALTER TABLE notifications ADD COLUMN page_id uuid REFERENCES pages (id) ON DELETE CASCADE;
ALTER TABLE notifications ADD CONSTRAINT notifications_target_check CHECK ((item_id IS NULL) <> (page_id IS NULL));
-- Page mentions only: everybody who edited the page in the save that mentioned
-- the recipient. The rolling-hour limit (G82) counts a mention against each of
-- them; never sent to clients, who read "Seseorang" when there were several.
ALTER TABLE notifications ADD COLUMN editor_ids uuid[];
-- Cascade on page purge; the rolling-hour limit of page mentions (P10): the
-- last hour's are few (at most 20 per editor), so time alone selects enough.
CREATE INDEX notifications_page_idx ON notifications (page_id) WHERE page_id IS NOT NULL;
CREATE INDEX notifications_page_mention_idx ON notifications (created_at) WHERE kind = 'page_mentioned';
