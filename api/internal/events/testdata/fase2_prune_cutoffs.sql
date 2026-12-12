-- ListEventPruneCutoffs of the Fase 2 image, word for word. A test fixture:
-- after a rollback that image prunes by time only, whatever webhooks wait for.
SELECT project_id, max(seq)::bigint AS max_seq
FROM project_events
WHERE created_at < $1
GROUP BY project_id;
