-- 0021 attachments (spec §5.6). Additive: two new tables, nothing else changes,
-- so the Fase 1.1 api keeps working on a database that has them.
--
-- attachments: one row per uploaded file of a task. content_type is the
-- sniffed type (http.DetectContentType), never the client's. storage_key and
-- thumb_key name blobs in the storage.Store (64 hex chars, never sent to
-- clients); thumb_key is the JPEG preview of an image. width/height are the
-- displayed size (EXIF orientation applied), null for non-images.
CREATE TABLE attachments (
    id               uuid PRIMARY KEY,
    project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    item_id          uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    uploader_user_id uuid NOT NULL REFERENCES users(id),
    file_name        text NOT NULL CHECK (octet_length(file_name) BETWEEN 1 AND 255),
    content_type     text NOT NULL,
    size_bytes       bigint NOT NULL CHECK (size_bytes >= 0),
    sha256           bytea NOT NULL CHECK (octet_length(sha256) = 32),
    storage_key      text NOT NULL UNIQUE,
    thumb_key        text,
    width            int CHECK (width > 0),
    height           int CHECK (height > 0),
    created_at       timestamptz NOT NULL DEFAULT now(),
    CHECK ((width IS NULL) = (height IS NULL))
);
CREATE INDEX attachments_item_idx ON attachments (item_id, created_at);

-- deleted_attachments: blobs of attachment rows that were deleted (delete an
-- attachment, delete its task). Written in the same transaction as the row
-- delete; deleted_at starts the sweep's 24-hour grace, which keeps a backup
-- (pg_dump, then the uploads volume) consistent.
CREATE TABLE deleted_attachments (
    storage_key text PRIMARY KEY,
    thumb_key   text,
    deleted_at  timestamptz NOT NULL DEFAULT now()
);
