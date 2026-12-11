-- Saved views (spec §5.9): named filters per project. A personal view is
-- its owner's alone (no project lock, no project event); a shared view is
-- managed by any writer of the project and synced through view.* events.
-- scope never changes ("Bagikan" copies). Names are unique ignoring case per
-- owner (personal) or per project (shared): 409 view_name_taken. The filter
-- is the canonical json.Marshal of filter.Parse's result, never a raw body.
CREATE TABLE saved_views (
    id            uuid PRIMARY KEY,
    project_id    uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
    scope         text NOT NULL CHECK (scope IN ('personal', 'shared')),
    owner_user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    name          text NOT NULL,
    filter        jsonb NOT NULL,
    layout        text NOT NULL CHECK (layout IN ('board', 'list')),
    sort          jsonb,
    version       bigint NOT NULL DEFAULT 1,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    updated_by    uuid REFERENCES users (id)
);

-- Also serve the personal list (project, owner) and the shared list
-- (project: the snapshot) and their counts for the 50-view limits.
CREATE UNIQUE INDEX saved_views_personal_name_idx ON saved_views (project_id, owner_user_id, lower(name)) WHERE scope = 'personal';
CREATE UNIQUE INDEX saved_views_shared_name_idx ON saved_views (project_id, lower(name)) WHERE scope = 'shared';
