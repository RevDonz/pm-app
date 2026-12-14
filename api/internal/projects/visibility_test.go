package projects_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
	"pmapp/internal/token"
)

type visFixture struct {
	e        *env
	q        *dbq.Queries
	pub, prv uuid.UUID // public project P, private project Q
	m, n     uuid.UUID // member of Q, non-member
	am, an   uuid.UUID // admin member of Q, admin non-member
	dm       uuid.UUID // deactivated member of Q
}

func (f *visFixture) users() map[string]uuid.UUID {
	return map[string]uuid.UUID{"M": f.m, "N": f.n, "AM": f.am, "AN": f.an, "DM": f.dm}
}

func newVisFixture(t *testing.T) *visFixture {
	e := newEnv(t)
	ctx := context.Background()
	f := &visFixture{e: e, q: dbq.New(e.pool)}
	f.m = e.user("m@x.test", "M", "member")
	f.n = e.user("n@x.test", "N", "member")
	f.am = e.user("am@x.test", "AM", "admin")
	f.an = e.user("an@x.test", "AN", "admin")
	f.dm = e.user("dm@x.test", "DM", "member")
	exec := func(sql string, args ...any) {
		_, err := e.pool.Exec(ctx, sql, args...)
		require.NoError(t, err)
	}
	f.pub, f.prv = uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1,'PUB','P',false,$3), ($2,'PRV','Q',true,$3)`, f.pub, f.prv, f.am)
	for _, u := range []uuid.UUID{f.m, f.am, f.dm} {
		exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1,$2)`, f.prv, u)
	}
	exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, f.dm)
	// one item and one notification per user per project
	for i, p := range []uuid.UUID{f.pub, f.prv} {
		st, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
		exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1,$2,'To Do','unstarted',1,'#000')`, st, p)
		exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, sort_key, created_by) VALUES ($1,$2,$3,'task','t',$4,'a',$5)`, it, p, i+1, st, f.am)
		for _, u := range f.users() {
			exec(`INSERT INTO notifications (id, user_id, item_id, kind) VALUES ($1,$2,$3,'comment')`, uuid.Must(uuid.NewV7()), u, it)
		}
	}
	return f
}

// want[project][user] for rules that ignore deactivation.
func (f *visFixture) matrix(includeDM bool) map[uuid.UUID]map[string]bool {
	return map[uuid.UUID]map[string]bool{
		f.pub: {"M": true, "N": true, "AM": true, "AN": true, "DM": includeDM},
		f.prv: {"M": true, "N": false, "AM": true, "AN": false, "DM": includeDM},
	}
}

func TestVisibilityMatrix(t *testing.T) {
	f := newVisFixture(t)
	ctx := context.Background()
	full := f.matrix(true)
	unknown := uuid.Must(uuid.NewV7())

	t.Run("CanViewProject", func(t *testing.T) {
		for p, row := range full {
			for name, u := range f.users() {
				got, err := f.q.CanViewProject(ctx, dbq.CanViewProjectParams{ProjectID: p, UserID: u})
				require.NoError(t, err)
				assert.Equal(t, row[name], got, "project %s user %s", p, name)
			}
		}
		for name, u := range f.users() {
			got, err := f.q.CanViewProject(ctx, dbq.CanViewProjectParams{ProjectID: unknown, UserID: u})
			require.NoError(t, err)
			assert.False(t, got, "unknown project, user %s", name)
		}
	})

	t.Run("FilterProjectViewers", func(t *testing.T) {
		all := []uuid.UUID{f.m, f.n, f.am, f.an, f.dm}
		for p, row := range full {
			got, err := f.q.FilterProjectViewers(ctx, dbq.FilterProjectViewersParams{UserIds: all, ProjectID: p})
			require.NoError(t, err)
			var want []uuid.UUID
			for name, u := range f.users() {
				if row[name] {
					want = append(want, u)
				}
			}
			assert.ElementsMatch(t, want, got)
		}
		got, err := f.q.FilterProjectViewers(ctx, dbq.FilterProjectViewersParams{UserIds: all, ProjectID: unknown})
		require.NoError(t, err)
		assert.Empty(t, got)
	})

	t.Run("ListViewableProjects", func(t *testing.T) {
		for name, u := range f.users() {
			rows, err := f.q.ListViewableProjects(ctx, dbq.ListViewableProjectsParams{UserID: u})
			require.NoError(t, err)
			got := map[uuid.UUID]bool{}
			for _, r := range rows {
				got[r.ID] = true
			}
			for p, row := range full {
				assert.Equal(t, row[name], got[p], "project %s user %s", p, name)
			}
		}
	})

	t.Run("ListNotifications and CountUnreadNotifications", func(t *testing.T) {
		for name, u := range f.users() {
			rows, err := f.q.ListNotifications(ctx, dbq.ListNotificationsParams{UserID: u, MaxRows: 50})
			require.NoError(t, err)
			keys := map[string]bool{}
			for _, r := range rows {
				keys[r.ProjectKey] = true
			}
			assert.Equal(t, full[f.pub][name], keys["PUB"], "PUB user %s", name)
			assert.Equal(t, full[f.prv][name], keys["PRV"], "PRV user %s", name)
			cnt, err := f.q.CountUnreadNotifications(ctx, u)
			require.NoError(t, err)
			assert.EqualValues(t, len(rows), cnt, "count user %s", name)
		}
	})

	t.Run("ValidAssignees", func(t *testing.T) {
		all := []uuid.UUID{f.m, f.n, f.am, f.an, f.dm}
		for p, row := range f.matrix(false) {
			got, err := f.q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: p, UserIds: all})
			require.NoError(t, err)
			var want []uuid.UUID
			for name, u := range f.users() {
				if row[name] {
					want = append(want, u)
				}
			}
			assert.ElementsMatch(t, want, got)
		}
		got, err := f.q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: unknown, UserIds: all})
		require.NoError(t, err)
		assert.Empty(t, got)
	})
}

func TestPmCanViewProjectFunction(t *testing.T) {
	f := newVisFixture(t)
	ctx := context.Background()
	check := func(p, u uuid.UUID) bool {
		var ok bool
		require.NoError(t, f.e.pool.QueryRow(ctx, `SELECT pm_can_view_project($1,$2)`, p, u).Scan(&ok))
		return ok
	}
	assert.True(t, check(f.prv, f.m))
	assert.False(t, check(f.prv, f.an))
	assert.False(t, check(uuid.Must(uuid.NewV7()), f.m))
	assert.True(t, check(f.pub, f.n))
	assert.True(t, check(f.prv, f.dm)) // no deactivation check inside the function
}

func TestVisibleProjectIDsEqualsCanView(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	ctx := context.Background()
	for _, u := range f.Users() {
		rows, err := pool.Query(ctx, `SELECT project_id FROM pm_visible_project_ids($1)`, u)
		require.NoError(t, err)
		visible := map[uuid.UUID]bool{}
		for rows.Next() {
			var id uuid.UUID
			require.NoError(t, rows.Scan(&id))
			visible[id] = true
		}
		require.NoError(t, rows.Err())
		for _, p := range f.Projects() {
			var can bool
			require.NoError(t, pool.QueryRow(ctx, `SELECT pm_can_view_project($1,$2)`, p, u).Scan(&can))
			assert.Equal(t, can, visible[p], "set vs scalar, project %s user %s", p, u)
			assert.Equal(t, f.Expect(u, p), visible[p], "set vs fixture, project %s user %s", p, u)
		}
	}
}

// seedFixtureNotifications writes one item and one page per fixture project and
// one item notification and one page notification per (user, project),
// returning the fixture and project key by project id.
func seedFixtureNotifications(t *testing.T) (testutil.VisFixture, *dbq.Queries, map[uuid.UUID]string) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		_, err := pool.Exec(ctx, sql, args...)
		require.NoError(t, err)
	}
	keys := map[uuid.UUID]string{f.Public: "VPUB", f.Private: "VPRV", f.Flipped: "VFLP"}
	for i, p := range f.Projects() {
		st, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
		exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1,$2,'To Do','unstarted',1,'#000')`, st, p)
		exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, sort_key, created_by) VALUES ($1,$2,$3,'task','t',$4,'a',$5)`, it, p, i+1, st, f.AdminMember)
		pg := uuid.Must(uuid.NewV7())
		exec(`INSERT INTO pages (id, project_id, title, sort_key, created_by) VALUES ($1,$2,'h','a',$3)`, pg, p, f.AdminMember)
		for _, u := range f.Users() {
			exec(`INSERT INTO notifications (id, user_id, item_id, kind) VALUES ($1,$2,$3,'comment')`, uuid.Must(uuid.NewV7()), u, it)
			exec(`INSERT INTO notifications (id, user_id, page_id, kind) VALUES ($1,$2,$3,'page_mentioned')`, uuid.Must(uuid.NewV7()), u, pg)
		}
	}
	return f, dbq.New(pool), keys
}

func TestNotificationsFollowVisibilityFixture(t *testing.T) {
	f, q, keys := seedFixtureNotifications(t)
	ctx := context.Background()
	for _, u := range f.Users() {
		rows, err := q.ListNotifications(ctx, dbq.ListNotificationsParams{UserID: u, MaxRows: 50})
		require.NoError(t, err)
		got := map[string]int{}
		for _, r := range rows {
			got[r.ProjectKey]++
		}
		want := 0
		for _, p := range f.Projects() {
			expect := 0
			if f.Expect(u, p) {
				expect = 2 // the item and the page notification
			}
			assert.Equal(t, expect, got[keys[p]], "project %s user %s", keys[p], u)
			want += expect
		}
		assert.Len(t, rows, want)
		cnt, err := q.CountUnreadNotifications(ctx, u)
		require.NoError(t, err)
		assert.EqualValues(t, want, cnt)
	}
}

func TestListViewableProjectsFollowsFixture(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	q := dbq.New(pool)
	for _, u := range f.Users() {
		rows, err := q.ListViewableProjects(context.Background(), dbq.ListViewableProjectsParams{UserID: u})
		require.NoError(t, err)
		got := map[uuid.UUID]bool{}
		for _, r := range rows {
			got[r.ID] = true
		}
		for _, p := range f.Projects() {
			assert.Equal(t, f.Expect(u, p), got[p], "project %s user %s", p, u)
		}
	}
}

// GET /api/projects?archived=1 follows the same visibility rule.
func TestListArchivedViewableProjectsFollowsFixture(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	_, err := pool.Exec(context.Background(), `UPDATE projects SET archived_at = now() WHERE NOT is_system`)
	require.NoError(t, err)
	q := dbq.New(pool)
	for _, u := range f.Users() {
		live, err := q.ListViewableProjects(context.Background(), dbq.ListViewableProjectsParams{UserID: u})
		require.NoError(t, err)
		assert.Empty(t, live)
		rows, err := q.ListArchivedViewableProjects(context.Background(), dbq.ListArchivedViewableProjectsParams{UserID: u})
		require.NoError(t, err)
		got := map[uuid.UUID]bool{}
		for _, r := range rows {
			got[r.ID] = true
		}
		for _, p := range f.Projects() {
			assert.Equal(t, f.Expect(u, p), got[p], "project %s user %s", p, u)
		}
	}
}

// projectSet runs a one-column uuid query and returns its rows as a set.
func projectSet(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) map[uuid.UUID]bool {
	t.Helper()
	rows, err := pool.Query(context.Background(), sql, args...)
	require.NoError(t, err)
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	require.NoError(t, err)
	set := map[uuid.UUID]bool{}
	for _, id := range ids {
		require.False(t, set[id], "project %s listed twice", id)
		set[id] = true
	}
	return set
}

func TestPrincipalProjectIDsEqualsVisibleForSession(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	// a token of another user must not change what a session (NULL token) sees
	testutil.InsertAPIToken(t, pool, f.Member, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Private}})
	for _, u := range f.Users() {
		principal := projectSet(t, pool, `SELECT project_id FROM pm_principal_project_ids($1, NULL)`, u)
		visible := projectSet(t, pool, `SELECT project_id FROM pm_visible_project_ids($1)`, u)
		assert.Equal(t, visible, principal, "user %s", u)
	}
}

func TestPrincipalProjectIDsHonoursTokenProjects(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	ctx := context.Background()
	tokenID := func(raw string) uuid.UUID {
		var id uuid.UUID
		require.NoError(t, pool.QueryRow(ctx, `SELECT id FROM api_tokens WHERE token_hash = $1`, token.Hash(raw)).Scan(&id))
		return id
	}
	principal := func(u, tok uuid.UUID) map[uuid.UUID]bool {
		return projectSet(t, pool, `SELECT project_id FROM pm_principal_project_ids($1, $2)`, u, tok)
	}

	// Member token limited to Private → only Private.
	priv := tokenID(testutil.InsertAPIToken(t, pool, f.Member, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Private}}))
	assert.Equal(t, map[uuid.UUID]bool{f.Private: true}, principal(f.Member, priv))

	// A token never widens visibility: NonMember's token naming Private sees nothing.
	wide := tokenID(testutil.InsertAPIToken(t, pool, f.NonMember, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Private, f.Flipped}}))
	assert.Empty(t, principal(f.NonMember, wide))

	// all_projects → exactly what the owner may see.
	for _, u := range f.Users() {
		all := tokenID(testutil.InsertAPIToken(t, pool, u, testutil.TokenOpts{}))
		// The system project of the general pages is public: an all-projects
		// token reads its pages like the session does. A per-project token
		// (below and above) never has it.
		want := map[uuid.UUID]bool{projects.SystemID: true}
		for _, p := range f.Projects() {
			if f.Expect(u, p) {
				want[p] = true
			}
		}
		assert.Equal(t, want, principal(u, all), "all-projects token of user %s", u)
	}

	// A per-project token whose project rows are gone reads nothing (never "all").
	gone := tokenID(testutil.InsertAPIToken(t, pool, f.AdminMember, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Private}}))
	_, err := pool.Exec(ctx, `DELETE FROM api_token_projects WHERE token_id = $1`, gone)
	require.NoError(t, err)
	assert.Empty(t, principal(f.AdminMember, gone))

	// An unknown token id sees nothing.
	assert.Empty(t, principal(f.AdminMember, uuid.Must(uuid.NewV7())))
}

// Defense in depth (Task 1 fix round 1): the function itself ignores a token
// id that is revoked or belongs to another user, even though GetTokenPrincipal
// already refuses such tokens before any visibility query runs.
func TestPrincipalProjectIDsIgnoresRevokedAndForeignTokens(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := testutil.NewVisFixture(t, pool)
	ctx := context.Background()
	tokenID := func(raw string) uuid.UUID {
		var id uuid.UUID
		require.NoError(t, pool.QueryRow(ctx, `SELECT id FROM api_tokens WHERE token_hash = $1`, token.Hash(raw)).Scan(&id))
		return id
	}
	principal := func(u, tok uuid.UUID) map[uuid.UUID]bool {
		return projectSet(t, pool, `SELECT project_id FROM pm_principal_project_ids($1, $2)`, u, tok)
	}
	allTok := tokenID(testutil.InsertAPIToken(t, pool, f.AdminMember, testutil.TokenOpts{}))
	perTok := tokenID(testutil.InsertAPIToken(t, pool, f.AdminMember, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Public, f.Private}}))
	require.Len(t, principal(f.AdminMember, allTok), 4) // with the system project
	require.Len(t, principal(f.AdminMember, perTok), 2)

	// Another user's token ids read nothing, even for a user who sees those projects.
	assert.Empty(t, principal(f.Member, allTok), "foreign all-projects token")
	assert.Empty(t, principal(f.Member, perTok), "foreign per-project token")

	// Revoked tokens read nothing.
	_, err := pool.Exec(ctx, `UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE id = ANY($1)`, []uuid.UUID{allTok, perTok})
	require.NoError(t, err)
	assert.Empty(t, principal(f.AdminMember, allTok), "revoked all-projects token")
	assert.Empty(t, principal(f.AdminMember, perTok), "revoked per-project token")
}
