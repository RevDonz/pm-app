-- The one private-project visibility rule (spec §5.3). Pure function: no data
-- is changed, so it is safe on live data. NOT inlined by the planner (a scalar SQL
-- function with EXISTS): fine for point checks, but bulk/search queries over many
-- rows must use an inline predicate or a "visible project ids" set instead (R13, Fase 2).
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
