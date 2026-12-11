-- The one private-project visibility rule (spec §5.3). Pure function: no data
-- is changed, so it is safe on live data. A single SQL expression, so the planner
-- inlines it into the calling query (indexes on projects/project_members still apply).
-- No admin bypass and no deactivation check: callers needing "active" test users.deactivated_at themselves.
CREATE FUNCTION pm_can_view_project(p_project_id uuid, p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM projects p
        WHERE p.id = p_project_id
          AND (NOT p.is_private
               OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = p_user_id))
    )
$$;
