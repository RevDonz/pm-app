-- 0029 "Halaman umum": pages outside any project live in one hidden system
-- project, so the pages machinery (collab, history, trash, search, mentions,
-- public links) serves them unchanged. The api hides that project everywhere
-- and refuses everything in it but pages.
--
-- Additive for the previous image: a column with a default, and a looser
-- created_by (no user exists yet on a fresh install; the CHECK keeps it
-- required for every other project). After a rollback the previous image shows
-- it as an ordinary public project "Halaman umum" (with the default statuses,
-- so its board works); tasks made then are hidden again after the upgrade.
ALTER TABLE projects ADD COLUMN is_system boolean NOT NULL DEFAULT false;
ALTER TABLE projects ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE projects ADD CONSTRAINT projects_created_by_check CHECK (created_by IS NOT NULL OR is_system);
CREATE UNIQUE INDEX projects_system_idx ON projects (is_system) WHERE is_system;

-- The id is fixed (projects.SystemID, web lib/pages.ts). A project that has
-- it already was the system project before a down: take it back.
UPDATE projects SET is_system = true, name = 'Halaman umum', is_private = false, archived_at = NULL, auto_archive_days = NULL
WHERE id = '00000000-0000-7000-8000-000000000001';

-- Never private, archived or auto-archived: the previous image offers an admin
-- all three, and nothing in this one could undo them. It fails there instead.
ALTER TABLE projects ADD CONSTRAINT projects_system_check
    CHECK (NOT is_system OR (NOT is_private AND archived_at IS NULL AND auto_archive_days IS NULL));

-- The key is the first of HALUMUM, HALUMUM2, ... that nobody uses.
INSERT INTO projects (id, key, name, emoji, is_system)
SELECT '00000000-0000-7000-8000-000000000001', k.key, 'Halaman umum', '📄', true
FROM (SELECT n, 'HALUMUM' || CASE WHEN n = 1 THEN '' ELSE n::text END AS key FROM generate_series(1, 999) AS n) k
WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.key = k.key)
  AND NOT EXISTS (SELECT 1 FROM projects WHERE is_system)
ORDER BY k.n
LIMIT 1;

INSERT INTO statuses (id, project_id, name, category, position, color)
SELECT gen_random_uuid(), p.id, s.name, s.category, s.position, s.color
FROM projects p, (VALUES
    ('Backlog', 'backlog', 0, '#94a3b8'),
    ('To Do', 'unstarted', 1, '#64748b'),
    ('In Progress', 'started', 2, '#3b82f6'),
    ('In Review', 'review', 3, '#8b5cf6'),
    ('Menunggu Konfirmasi', 'awaiting_confirmation', 4, '#f59e0b'),
    ('Done', 'done', 5, '#16a34a'),
    ('Dibatalkan', 'cancelled', 6, '#ef4444')
) AS s (name, category, position, color)
WHERE p.is_system AND NOT EXISTS (SELECT 1 FROM statuses x WHERE x.project_id = p.id);
