package dbq

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
)

const principalProjects = `SELECT project_id FROM pm_principal_project_ids($1, $2)`

// requireUncorrelatedTokenBranch fails when a token subplan is re-run per
// project row (it would reference the outer p.id); both token branches must be
// evaluated once per query (InitPlan / one hashed SubPlan).
func requireUncorrelatedTokenBranch(t *testing.T, plan string) {
	t.Helper()
	if strings.Contains(plan, "p.id)") {
		t.Fatalf("token branch is correlated with the project row:\n%s", plan)
	}
}

// The session form (token NULL) folds the token branch away: same plan as
// pm_visible_project_ids, never touching api_tokens.
func TestPrincipalFnInlinedForSession(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, `SELECT project_id FROM pm_principal_project_ids($1, NULL::uuid)`, uuid.Must(uuid.NewV7()))
	testutil.RequireInlinedVisibility(t, plan)
	if strings.Contains(plan, "api_tokens") {
		t.Fatalf("session plan reads api_tokens:\n%s", plan)
	}
}

func TestPrincipalFnInlinedForToken(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, principalProjects, uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()))
	testutil.RequireInlinedVisibility(t, plan)
	if !strings.Contains(plan, "api_tokens") {
		t.Fatalf("token plan does not read api_tokens:\n%s", plan)
	}
	requireUncorrelatedTokenBranch(t, plan)
}

// pgx caches prepared statements; after five executions the server may switch
// to a generic plan, where $2 is unknown. The function must stay inlined there.
func TestPrincipalFnInlinedGenericPlan(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	for _, sql := range []string{
		`SET plan_cache_mode = force_generic_plan`,
		`PREPARE principal_projects(uuid, uuid) AS ` + principalProjects,
	} {
		if _, err := conn.Exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	// EXPLAIN EXECUTE is a utility statement and takes no bind parameters, so
	// the values are uuid literals (formatted by uuid.UUID, never user input).
	explain := func(user uuid.UUID, tok *uuid.UUID) string {
		t.Helper()
		arg := "NULL"
		if tok != nil {
			arg = "'" + tok.String() + "'"
		}
		rows, err := conn.Query(ctx, `EXPLAIN EXECUTE principal_projects('`+user.String()+`', `+arg+`)`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var b strings.Builder
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatal(err)
			}
			b.WriteString(line + "\n")
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return b.String()
	}
	tokenID := uuid.Must(uuid.NewV7())
	for name, tok := range map[string]*uuid.UUID{"session": nil, "token": &tokenID} {
		plan := explain(uuid.Must(uuid.NewV7()), tok)
		t.Logf("%s generic plan:\n%s", name, plan)
		if !strings.Contains(plan, "$1") {
			t.Fatalf("%s: not a generic plan (no $1):\n%s", name, plan)
		}
		testutil.RequireInlinedVisibility(t, plan) // no Function Scan, no ProjectSet
		requireUncorrelatedTokenBranch(t, plan)
		if !strings.Contains(plan, "api_tokens") {
			t.Fatalf("%s: generic plan should keep the token branch:\n%s", name, plan)
		}
	}
}

// §8 token budget: the per-request lookup is one probe of the token_hash
// unique index, then the token's own project rows by primary key prefix.
// Seeded and analysed, so the plan is the one a populated table gets (on an
// empty table any index looks as cheap).
func TestGetTokenPrincipalUsesHashIndex(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	for _, sql := range []string{
		`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		 SELECT gen_random_uuid(), 'u' || i || '@plan.test', 'u' || i, 'u' || i, 'x', 'member', '#000'
		 FROM generate_series(1, 200) i`,
		`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, pw_fingerprint, scope, all_projects, expires_at)
		 SELECT gen_random_uuid(), u.id, 't', sha256(convert_to(u.id::text || i, 'UTF8')), 'pm_abcdef',
		        sha256(convert_to(u.password_hash, 'UTF8')), 'read', true, now() + interval '90 days'
		 FROM users u, generate_series(1, 10) i`,
		`ANALYZE users; ANALYZE api_tokens; ANALYZE api_token_projects`,
	} {
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	plan := testutil.Explain(t, pool, getTokenPrincipal, make([]byte, 32))
	t.Logf("plan:\n%s", plan)
	for _, idx := range []string{"api_tokens_token_hash_key", "users_pkey"} {
		if !strings.Contains(plan, idx) {
			t.Fatalf("plan does not use %s:\n%s", idx, plan)
		}
	}
	if strings.Contains(plan, "Seq Scan on api_tokens") {
		t.Fatalf("plan scans api_tokens:\n%s", plan)
	}
}

// GET /api/projects (live and archived) runs on pm_principal_project_ids:
// inlined for a session (no api_tokens) and for a token.
func TestListViewableProjectsPlanInlinesPrincipal(t *testing.T) {
	pool := testutil.NewTestDB(t)
	tokenID := uuid.Must(uuid.NewV7())
	for _, query := range []string{listViewableProjects, listArchivedViewableProjects} {
		require.Contains(t, query, "pm_principal_project_ids")
		session := testutil.Explain(t, pool, query, uuid.Must(uuid.NewV7()), (*uuid.UUID)(nil))
		testutil.RequireInlinedVisibility(t, session)
		if strings.Contains(session, "api_tokens") {
			t.Fatalf("session plan reads api_tokens:\n%s", session)
		}
		tok := testutil.Explain(t, pool, query, uuid.Must(uuid.NewV7()), &tokenID)
		testutil.RequireInlinedVisibility(t, tok)
		if !strings.Contains(tok, "api_tokens") {
			t.Fatalf("token plan does not read api_tokens:\n%s", tok)
		}
		// the correlated form probed api_token_projects by project, per row
		if strings.Contains(tok, "api_token_projects_project_idx") {
			t.Fatalf("token branch correlated per project:\n%s", tok)
		}
	}
}

// The analytics overview runs on pm_principal_project_ids too.
func TestAnalyticsOverviewPlanInlinesPrincipal(t *testing.T) {
	pool := testutil.NewTestDB(t)
	tokenID := uuid.Must(uuid.NewV7())
	from, to := time.Now().Add(-30*24*time.Hour), time.Now()
	require.Contains(t, analyticsOverview, "pm_principal_project_ids")
	for _, tok := range []*uuid.UUID{nil, &tokenID} {
		plan := testutil.Explain(t, pool, analyticsOverview, uuid.Must(uuid.NewV7()), tok, from, to, to)
		testutil.RequireInlinedVisibility(t, plan)
		if tok == nil && strings.Contains(plan, "api_tokens") {
			t.Fatalf("session plan reads api_tokens:\n%s", plan)
		}
	}
}
