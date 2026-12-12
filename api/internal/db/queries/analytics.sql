-- name: AnalyticsOverview :many
-- GET /api/analytics/overview (spec §5.5, G11, G15, 3a R11): one row per
-- project the user can see that is not archived, ordered open DESC, name, id.
-- Items: not deleted and not intake (intake_state NULL or 'accepted').
--   open/overdue: items on the board (not archived) whose category is not
--     done/cancelled; overdue also has due_date < today (WIB date, from Go).
--   created: created_at in [from_t, to_t), archived items included.
--   done: history rows into 'done' (not 'reassign') with at in
--     [from_t, to_t) whose predecessor - LAG over the item's non-reassign rows
--     before to_t, so a row before from_t still counts as predecessor - is
--     not 'done' or does not exist (the first row counts); archived included.
-- Visibility is the inlined pm_visible_project_ids join (3c T12 swaps it for
-- pm_principal_project_ids).
WITH vis AS (
    SELECT p.id, p.key, p.name, p.emoji
    FROM projects p
    JOIN pm_visible_project_ids(sqlc.arg(user_id)::uuid) v ON v.project_id = p.id
    WHERE p.archived_at IS NULL
), live AS (
    SELECT w.id, w.project_id, w.created_at, w.archived_at, w.due_date, s.category
    FROM work_items w
    JOIN statuses s ON s.id = w.status_id
    WHERE w.project_id IN (SELECT vis.id FROM vis)
      AND w.deleted_at IS NULL
      AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
), cur AS (
    SELECT live.project_id,
           count(*) FILTER (WHERE live.created_at >= sqlc.arg(from_t)::timestamptz
                              AND live.created_at < sqlc.arg(to_t)::timestamptz) AS created,
           count(*) FILTER (WHERE live.archived_at IS NULL AND live.category NOT IN ('done', 'cancelled')) AS open,
           count(*) FILTER (WHERE live.archived_at IS NULL AND live.category NOT IN ('done', 'cancelled')
                              AND live.due_date < sqlc.arg(today)::date) AS overdue
    FROM live
    GROUP BY live.project_id
), cand AS (
    -- Items with a 'done' row in the range: only their rows need LAG. The
    -- window then sorts those items' rows, not every history row before
    -- to_t (which grows with the whole history, and spilled to disk on the
    -- fase3 seed). LAG within an item is unchanged by leaving other items out.
    SELECT DISTINCT h.item_id
    FROM item_status_history h
    WHERE h.project_id IN (SELECT vis.id FROM vis)
      AND h.to_category = 'done'
      AND h.source <> 'reassign'
      AND h.at >= sqlc.arg(from_t)::timestamptz
      AND h.at < sqlc.arg(to_t)::timestamptz
), seq AS (
    SELECT h.item_id, h.to_category, h.at,
           lag(h.to_category) OVER (PARTITION BY h.item_id ORDER BY h.at, h.id) AS prev_category
    FROM item_status_history h
    WHERE h.item_id IN (SELECT cand.item_id FROM cand)
      AND h.source <> 'reassign'
      AND h.at < sqlc.arg(to_t)::timestamptz
), done AS (
    SELECT live.project_id, count(*) AS done
    FROM seq
    JOIN live ON live.id = seq.item_id
    WHERE seq.to_category = 'done'
      AND seq.at >= sqlc.arg(from_t)::timestamptz
      AND seq.prev_category IS DISTINCT FROM 'done'
    GROUP BY live.project_id
)
SELECT vis.id, vis.key, vis.name, vis.emoji,
       coalesce(cur.open, 0)::bigint AS open,
       coalesce(cur.overdue, 0)::bigint AS overdue,
       coalesce(cur.created, 0)::bigint AS created,
       coalesce(done.done, 0)::bigint AS done
FROM vis
LEFT JOIN cur ON cur.project_id = vis.id
LEFT JOIN done ON done.project_id = vis.id
ORDER BY open DESC, vis.name, vis.id;
