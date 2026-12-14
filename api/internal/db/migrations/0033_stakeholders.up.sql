-- 0033 Stakeholders: the admin-managed list of people who can be picked as a
-- task's requester. Additive (one new table nothing else refers to), so the
-- previous image keeps working on this schema. A task keeps its own copy of
-- the requester's name and email: there is no foreign key on purpose, and
-- editing or deleting a row here never changes a task.
CREATE TABLE stakeholders (
    id         uuid PRIMARY KEY,
    name       text NOT NULL CONSTRAINT stakeholders_name_check CHECK (char_length(name) BETWEEN 1 AND 100),
    email      citext NOT NULL CONSTRAINT stakeholders_email_check CHECK (char_length(email) BETWEEN 3 AND 254),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT stakeholders_email_key UNIQUE (email)
);
