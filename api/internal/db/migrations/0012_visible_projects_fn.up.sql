-- Set-returning counterpart of pm_can_view_project (spec §3) for many-row queries.
-- Pure function: no data is changed, safe on live data. The body is a single SELECT,
-- LANGUAGE sql STABLE, not STRICT / SECURITY DEFINER / SET / BEGIN ATOMIC, so the planner
-- inlines it into the calling query (the EXISTS becomes a semi-join on project_members).
-- Call it only in FROM/JOIN or IN (SELECT v.project_id FROM ...), never in a SELECT list.
-- Same rule as pm_can_view_project: no admin bypass, no deactivation check.
CREATE FUNCTION pm_visible_project_ids(p_user_id uuid) RETURNS TABLE (project_id uuid)
LANGUAGE sql STABLE AS $$
    SELECT p.id FROM projects p
    WHERE NOT p.is_private
       OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = p_user_id)
$$;
