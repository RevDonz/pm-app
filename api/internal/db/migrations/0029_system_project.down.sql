-- Nothing written is lost: a system project with pages (in the trash too) or
-- tasks stays, as an ordinary project of the first admin; an empty one goes.
DELETE FROM projects p
WHERE p.is_system
  AND NOT EXISTS (SELECT 1 FROM pages WHERE project_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM work_items WHERE project_id = p.id);
UPDATE projects SET created_by = (SELECT id FROM users ORDER BY (role = 'admin') DESC, created_at, id LIMIT 1)
WHERE is_system AND created_by IS NULL;
DROP INDEX IF EXISTS projects_system_idx;
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_system_check;
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_created_by_check;
ALTER TABLE projects ALTER COLUMN created_by SET NOT NULL;
ALTER TABLE projects DROP COLUMN IF EXISTS is_system;
