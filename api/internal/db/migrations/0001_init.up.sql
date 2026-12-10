CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE users (
    id                   uuid PRIMARY KEY,
    email                citext NOT NULL UNIQUE,
    name                 text NOT NULL,
    handle               text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9_]+$'),
    password_hash        text NOT NULL,
    role                 text NOT NULL CHECK (role IN ('admin', 'member')),
    avatar_color         text NOT NULL,
    theme                text NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark', 'system')),
    email_notifications  boolean NOT NULL DEFAULT true,
    created_at           timestamptz NOT NULL DEFAULT now(),
    deactivated_at       timestamptz
);

CREATE TABLE sessions (
    id           uuid PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   bytea NOT NULL UNIQUE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE invites (
    id          uuid PRIMARY KEY,
    email       citext NOT NULL,
    role        text NOT NULL CHECK (role IN ('admin', 'member')),
    token_hash  bytea NOT NULL UNIQUE,
    invited_by  uuid NOT NULL REFERENCES users(id),
    expires_at  timestamptz NOT NULL,
    accepted_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invites_email_idx ON invites (email);

CREATE TABLE password_resets (
    id         uuid PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    used_at    timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_resets_user_idx ON password_resets (user_id);

CREATE TABLE projects (
    id          uuid PRIMARY KEY,
    key         text NOT NULL UNIQUE CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
    name        text NOT NULL,
    emoji       text NOT NULL DEFAULT '',
    is_private  boolean NOT NULL DEFAULT false,
    event_seq   bigint NOT NULL DEFAULT 0,
    item_seq    bigint NOT NULL DEFAULT 0,
    created_by  uuid NOT NULL REFERENCES users(id),
    created_at  timestamptz NOT NULL DEFAULT now(),
    archived_at timestamptz
);

CREATE TABLE project_members (
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user_idx ON project_members (user_id);

CREATE TABLE statuses (
    id         uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name       text NOT NULL,
    category   text NOT NULL CHECK (category IN
        ('backlog', 'unstarted', 'started', 'review', 'awaiting_confirmation', 'done', 'cancelled')),
    position   int NOT NULL,
    color      text NOT NULL
);
CREATE INDEX statuses_project_idx ON statuses (project_id, position);

CREATE TABLE labels (
    id         uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name       text NOT NULL,
    color      text NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE work_items (
    id               uuid PRIMARY KEY,
    project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number           int NOT NULL,
    type             text NOT NULL CHECK (type IN ('task', 'bug', 'feature')),
    title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
    description      jsonb,
    description_text text NOT NULL DEFAULT '',
    status_id        uuid NOT NULL REFERENCES statuses(id),
    priority         text NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
    sort_key         text COLLATE "C" NOT NULL,
    due_date         date,
    created_by       uuid NOT NULL REFERENCES users(id),
    requester_name   text,
    requester_email  citext,
    completion_note  text,
    bug_severity     text CHECK (bug_severity IN ('minor', 'major', 'critical')),
    bug_app_version  text,
    bug_environment  text CHECK (bug_environment IN ('production', 'staging', 'development')),
    bug_steps        text,
    version          bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    deleted_at       timestamptz,
    UNIQUE (project_id, number)
);
CREATE INDEX work_items_board_idx ON work_items (project_id, sort_key, id);
CREATE INDEX work_items_status_idx ON work_items (status_id);

CREATE TABLE work_item_assignees (
    item_id uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, user_id)
);
CREATE INDEX work_item_assignees_user_idx ON work_item_assignees (user_id);

CREATE TABLE work_item_labels (
    item_id  uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    label_id uuid NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, label_id)
);
CREATE INDEX work_item_labels_label_idx ON work_item_labels (label_id);

CREATE TABLE work_item_followers (
    item_id uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, user_id)
);
CREATE INDEX work_item_followers_user_idx ON work_item_followers (user_id);

CREATE TABLE requester_links (
    id         uuid PRIMARY KEY,
    item_id    uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    email      citext NOT NULL,
    token_hash bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
CREATE INDEX requester_links_item_idx ON requester_links (item_id);

CREATE TABLE confirmations (
    id          uuid PRIMARY KEY,
    item_id     uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    round       int NOT NULL,
    status      text NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired', 'cancelled')),
    note        text,
    expires_at  timestamptz NOT NULL,
    resolved_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX confirmations_one_pending_idx ON confirmations (item_id) WHERE status = 'pending';
CREATE INDEX confirmations_pending_expiry_idx ON confirmations (expires_at) WHERE status = 'pending';
CREATE INDEX confirmations_item_idx ON confirmations (item_id, round);

CREATE TABLE comments (
    id               uuid PRIMARY KEY,
    item_id          uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    kind             text NOT NULL CHECK (kind IN ('member', 'requester', 'system')),
    author_user_id   uuid REFERENCES users(id),
    author_label     text,
    requester_name   text,
    requester_email  citext,
    body             jsonb,
    body_text        text NOT NULL DEFAULT '',
    to_requester     boolean NOT NULL DEFAULT false,
    version          bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    edited_at        timestamptz,
    deleted_at       timestamptz
);
CREATE INDEX comments_item_idx ON comments (item_id, created_at);

CREATE TABLE activities (
    id            uuid PRIMARY KEY,
    project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    item_id       uuid REFERENCES work_items(id) ON DELETE CASCADE,
    actor_user_id uuid REFERENCES users(id),
    actor_label   text,
    kind          text NOT NULL,
    data          jsonb,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activities_item_idx ON activities (item_id, created_at);
CREATE INDEX activities_project_idx ON activities (project_id, created_at);

CREATE TABLE project_events (
    project_id         uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seq                bigint NOT NULL,
    type               text NOT NULL,
    entity_id          uuid,
    version            bigint,
    client_mutation_id text,
    actor_user_id      uuid REFERENCES users(id),
    payload            jsonb,
    created_at         timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, seq)
);
CREATE INDEX project_events_created_idx ON project_events (created_at);

CREATE TABLE notifications (
    id            uuid PRIMARY KEY,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id       uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    kind          text NOT NULL,
    actor_user_id uuid REFERENCES users(id),
    actor_label   text,
    data          jsonb,
    read_at       timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);

CREATE TABLE email_outbox (
    id              uuid PRIMARY KEY,
    kind            text NOT NULL,
    to_email        citext NOT NULL,
    dedupe_key      text NOT NULL UNIQUE,
    subject         text NOT NULL,
    html            text NOT NULL,
    text            text NOT NULL,
    status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
    attempts        int NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error      text,
    item_id         uuid REFERENCES work_items(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    sent_at         timestamptz
);
CREATE INDEX email_outbox_status_idx ON email_outbox (status, next_attempt_at);
