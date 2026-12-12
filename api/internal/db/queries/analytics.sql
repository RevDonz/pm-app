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

-- name: ListAnalyticsHistory :many
-- GET /api/projects/{id}/analytics (spec §5.5, G11): the project's status
-- history rows with at in [from_t, to_t), without 'reassign' rows (never
-- counted and never a predecessor), of the analytics item set (not deleted,
-- not in intake; archived included). Only the rows Compute's LAG rule can
-- use: the rows into done or cancelled (hit) and, for each, the row just
-- before it in the range (pred; itself left out when it is a hit). Between a
-- hit and its pred the item has no other row, so Go's LAG over the returned
-- rows finds the same predecessor as over all of them; a predecessor before
-- from_t comes from ListAnalyticsPredecessors. Unordered: Go sorts.
-- Served by item_status_history_project_at_idx and ..._item_at_idx (0008).
WITH hit AS (
    SELECT h.id, h.item_id, h.to_category, h.at
    FROM item_status_history h
    JOIN work_items w ON w.id = h.item_id
    WHERE h.project_id = sqlc.arg(project_id)::uuid
      AND h.at >= sqlc.arg(from_t)::timestamptz
      AND h.at < sqlc.arg(to_t)::timestamptz
      AND h.source <> 'reassign'
      AND h.to_category IN ('done', 'cancelled')
      AND w.project_id = sqlc.arg(project_id)::uuid
      AND w.deleted_at IS NULL
      AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
)
SELECT hit.id, hit.item_id, hit.to_category, hit.at FROM hit
UNION ALL
SELECT pred.id, pred.item_id, pred.to_category, pred.at
FROM hit
CROSS JOIN LATERAL (
    SELECT s.id, s.item_id, s.to_category, s.at
    FROM item_status_history s
    WHERE s.item_id = hit.item_id
      AND s.at >= sqlc.arg(from_t)::timestamptz
      AND s.at <= hit.at
      AND (s.at < hit.at OR s.id < hit.id)
      AND s.source <> 'reassign'
    ORDER BY s.at DESC, s.id DESC
    LIMIT 1
) pred
WHERE pred.to_category NOT IN ('done', 'cancelled');

-- name: ListAnalyticsPredecessors :many
-- One predecessor per item of the analytics item set: its last non-reassign
-- history row before from_t (the LAG of its first row in the range). Served
-- by item_status_history_item_at_idx (0008).
SELECT DISTINCT ON (h.item_id) h.id, h.item_id, h.to_category, h.at
FROM item_status_history h
WHERE h.item_id IN (
        SELECT w.id FROM work_items w
        WHERE w.project_id = sqlc.arg(project_id)::uuid
          AND w.deleted_at IS NULL
          AND (w.intake_state IS NULL OR w.intake_state = 'accepted'))
  AND h.at < sqlc.arg(from_t)::timestamptz
  AND h.source <> 'reassign'
ORDER BY h.item_id, h.at DESC, h.id DESC;

-- name: AnalyticsUserNames :many
-- Names of the given users whatever their state (by_assignee keeps former
-- members and deactivated users under their own name).
SELECT id, name FROM users WHERE id = ANY(sqlc.arg(ids)::uuid[]);
