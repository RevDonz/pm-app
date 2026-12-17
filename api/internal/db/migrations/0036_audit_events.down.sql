DROP INDEX activities_created_idx;
-- The audit history is dropped with the table.
DROP FUNCTION audit_prune(int);
DROP TABLE audit_events;
DROP FUNCTION audit_events_guard();
