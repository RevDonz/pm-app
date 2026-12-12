package search_test

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/search"
	"pmapp/internal/testutil"
	"pmapp/internal/wib"
)

const f3Creator = "creator@fase3.test"

func f3Pool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool := testutil.NewTestDB(t)
	_, err := pool.Exec(context.Background(),
		`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		 VALUES ($1, $2, 'Pembuat', 'creator', 'x', 'admin', '#64748b')`, uuid.Must(uuid.NewV7()), f3Creator)
	require.NoError(t, err)
	return pool
}

func f3Int(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	require.NoError(t, pool.QueryRow(context.Background(), sql, args...).Scan(&n), sql)
	return n
}

func TestSeedFase3BoardShape(t *testing.T) {
	pool := f3Pool(t)
	now := time.Now()
	res, err := search.SeedFase3(context.Background(), pool, search.SeedFase3Options{
		Prefix: "T", CreatorEmail: f3Creator, Now: now, Parts: search.SeedParts{Board: true}})
	require.NoError(t, err)
	assert.Equal(t, "TB", res.BoardKey)
	b := res.Board

	assert.Equal(t, 1200, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1`, b))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM work_items w JOIN statuses s ON s.id = w.status_id
		WHERE w.project_id = $1 AND s.category NOT IN ('backlog','unstarted','started','review')`, b))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1
		AND (deleted_at IS NOT NULL OR archived_at IS NOT NULL OR intake_state IS NOT NULL)`, b))
	assert.Equal(t, 1, f3Int(t, pool, `SELECT count(*) FROM projects WHERE id = $1 AND NOT is_private AND item_seq = 1200`, b))

	assert.Equal(t, 300, f3Int(t, pool, `SELECT count(*) FROM item_relations WHERE project_id = $1 AND kind = 'blocks'`, b))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM item_relations WHERE from_item_id = to_item_id`))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM (SELECT least(from_item_id, to_item_id), greatest(from_item_id, to_item_id)
		FROM item_relations WHERE project_id = $1 GROUP BY 1, 2 HAVING count(*) > 1) d`, b))
	conflicts := f3Int(t, pool, `SELECT count(*) FROM item_relations r
		JOIN work_items a ON a.id = r.from_item_id JOIN work_items z ON z.id = r.to_item_id
		WHERE r.project_id = $1 AND z.start_date IS NOT NULL AND a.due_date IS NOT NULL AND z.start_date <= a.due_date`, b)
	assert.GreaterOrEqual(t, conflicts, 40)

	assert.Equal(t, 150, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND parent_id IS NOT NULL`, b))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM work_items c JOIN work_items p ON p.id = c.parent_id
		WHERE c.project_id = $1 AND (p.parent_id IS NOT NULL OR p.project_id <> c.project_id)`, b))

	today := wib.Today(now).Format(time.DateOnly)
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND (
		start_date < $2::date - 90 OR start_date > $2::date + 90 OR due_date < $2::date - 90 OR due_date > $2::date + 90
		OR start_date > due_date)`, b, today))
	none := f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND start_date IS NULL AND due_date IS NULL`, b)
	assert.InDelta(t, 120, none, 1)
	assert.InDelta(t, 840, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND start_date IS NOT NULL AND due_date IS NOT NULL`, b), 12)
	assert.InDelta(t, 180, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND start_date IS NULL AND due_date IS NOT NULL`, b), 12)
	assert.InDelta(t, 60, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND start_date IS NOT NULL AND due_date IS NULL`, b), 12)

	assert.Equal(t, 5, f3Int(t, pool, `SELECT count(*) FROM labels WHERE project_id = $1`, b))
	assert.Equal(t, 4, f3Int(t, pool, `SELECT count(*) FROM project_members WHERE project_id = $1`, b))
	assert.Equal(t, 3, f3Int(t, pool, `SELECT count(*) FROM users WHERE email LIKE 'seed_@fase3.test' AND password_hash = 'x'`))
	assert.Equal(t, 3, f3Int(t, pool, `SELECT count(DISTINCT a.user_id) FROM work_item_assignees a JOIN users u ON u.id = a.user_id
		WHERE u.email LIKE 'seed_@fase3.test'`))
	assert.InDelta(t, 720, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND estimate_points IS NOT NULL`, b), 24)
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1 AND estimate_points NOT IN (1,2,3,5,8)`, b))
}

func TestSeedFase3OverviewShape(t *testing.T) {
	pool := f3Pool(t)
	now := time.Now()
	res, err := search.SeedFase3(context.Background(), pool, search.SeedFase3Options{
		Prefix: "T", CreatorEmail: f3Creator, Now: now, Scale: 0.05, Parts: search.SeedParts{Overview: true}})
	require.NoError(t, err)
	require.Len(t, res.Projects, 10)
	ids := res.Projects
	assert.Equal(t, 10, f3Int(t, pool, `SELECT count(*) FROM projects WHERE id = ANY($1)`, ids))
	assert.Equal(t, 3, f3Int(t, pool, `SELECT count(*) FROM projects WHERE id = ANY($1) AND is_private`, ids))
	assert.Equal(t, 10, f3Int(t, pool, `SELECT count(*) FROM project_members m JOIN users u ON u.id = m.user_id
		WHERE m.project_id = ANY($1) AND u.email = $2`, ids, f3Creator))
	assert.Equal(t, 500, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = ANY($1)`, ids))
	assert.Equal(t, 3000, f3Int(t, pool, `SELECT count(*) FROM item_status_history WHERE project_id = ANY($1)`, ids))

	lo := now.AddDate(0, -12, 0)
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM item_status_history h JOIN work_items w ON w.id = h.item_id
		WHERE h.project_id = ANY($1) AND (h.at <= $2 OR h.at > $3 OR h.at < w.created_at)`, ids, lo, now))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM work_items w WHERE w.project_id = ANY($1) AND w.status_id <>
		(SELECT to_status_id FROM item_status_history h WHERE h.item_id = w.id ORDER BY at DESC, id DESC LIMIT 1)`, ids))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM (SELECT from_status_id, to_status_id,
		lag(to_status_id) OVER (PARTITION BY item_id ORDER BY at, id) prev FROM item_status_history WHERE project_id = ANY($1)) x
		WHERE from_status_id IS DISTINCT FROM prev OR from_status_id = to_status_id`, ids))
	assert.GreaterOrEqual(t, f3Int(t, pool, `SELECT count(*) FROM item_status_history WHERE project_id = ANY($1) AND source = 'reassign'`, ids), 1)
	assert.GreaterOrEqual(t, f3Int(t, pool, `SELECT count(*) FROM (SELECT item_id, to_category, lag(to_category) OVER (PARTITION BY item_id ORDER BY at, id) p
		FROM item_status_history WHERE project_id = ANY($1)) x WHERE p = 'done' AND to_category <> 'done'`, ids), 1)

	assert.InDelta(t, 25, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = ANY($1) AND archived_at IS NOT NULL`, ids), 12)
	assert.InDelta(t, 5, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = ANY($1) AND deleted_at IS NOT NULL`, ids), 5)
	assert.InDelta(t, 10, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = ANY($1) AND intake_state = 'pending'`, ids), 8)

	// Children: labels on every board or closed item (4/3 on average), one
	// assignee (a project member) on 3 of 4, none on pending requests.
	items := f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = ANY($1) AND intake_state IS NULL`, ids)
	labels := f3Int(t, pool, `SELECT count(*) FROM work_item_labels l JOIN work_items w ON w.id = l.item_id
		JOIN labels x ON x.id = l.label_id AND x.project_id = w.project_id WHERE w.project_id = ANY($1) AND w.intake_state IS NULL`, ids)
	assignees := f3Int(t, pool, `SELECT count(*) FROM work_item_assignees a JOIN work_items w ON w.id = a.item_id
		JOIN project_members m ON m.project_id = w.project_id AND m.user_id = a.user_id WHERE w.project_id = ANY($1) AND w.intake_state IS NULL`, ids)
	assert.InDelta(t, float64(items)*4/3, labels, float64(items)*0.1)
	assert.InDelta(t, float64(items)*3/4, assignees, float64(items)*0.1)
	assert.Equal(t, labels, f3Int(t, pool, `SELECT count(*) FROM work_item_labels`), "every label row is of its item's project")
	assert.Equal(t, assignees, f3Int(t, pool, `SELECT count(*) FROM work_item_assignees`), "every assignee is a member")
	assert.Equal(t, 8, f3Int(t, pool, `SELECT count(DISTINCT user_id) FROM work_item_assignees`))

	o1 := res.Projects[0]
	today := wib.Today(now).Format(time.DateOnly)
	assert.Equal(t, 12, f3Int(t, pool, `SELECT count(*) FROM cycles WHERE project_id = $1 AND end_date - start_date = 13 AND end_date < $2::date`, o1, today))
	assert.Equal(t, 12, f3Int(t, pool, `SELECT count(DISTINCT cycle_id) FROM item_scope_history WHERE project_id = $1`, o1))
}

func TestSeedFase3RefusesExistingKey(t *testing.T) {
	pool := f3Pool(t)
	o := search.SeedFase3Options{Prefix: "T", CreatorEmail: f3Creator, Now: time.Now(), Scale: 0.05, Parts: search.SeedParts{Board: true, Heavy: true}}
	res, err := search.SeedFase3(context.Background(), pool, o)
	require.NoError(t, err)
	assert.Equal(t, "TN", res.HeavyKey)
	assert.Equal(t, 500, f3Int(t, pool, `SELECT count(*) FROM work_items WHERE project_id = $1`, res.Heavy))
	assert.Equal(t, 3000, f3Int(t, pool, `SELECT count(*) FROM item_status_history WHERE project_id = $1`, res.Heavy))
	assert.Equal(t, 12, f3Int(t, pool, `SELECT count(*) FROM cycles WHERE project_id = $1`, res.Heavy))

	_, err = search.SeedFase3(context.Background(), pool, o)
	assert.ErrorIs(t, err, search.ErrSeedKeyExists)
	o.Parts = search.SeedParts{Overview: true}
	_, err = search.SeedFase3(context.Background(), pool, o) // O keys are free, so this works...
	require.NoError(t, err)
	o.Parts = search.SeedParts{Board: true, Overview: true}
	_, err = search.SeedFase3(context.Background(), pool, o) // ...and now nothing is partially written
	assert.ErrorIs(t, err, search.ErrSeedKeyExists)
}

func TestCheckSeedTargetAcceptsPerfDB(t *testing.T) {
	assert.NoError(t, search.CheckSeedTarget("postgres://pm:pm@localhost:55432/pm_perf_board?sslmode=disable"))
	assert.NoError(t, search.CheckSeedTarget("postgres://pm:pm@127.0.0.1:55432/pm_perf_x"))
	for _, bad := range []string{
		"postgres://pm:pm@localhost:55432/pmx",
		"postgres://pm:pm@localhost:55432/prod",
		"postgres://pm:pm@localhost:55432/pm_perf",
		"postgres://pm:pm@db.example:55432/pm_perf_board",
		"postgres://pm:pm@localhost:5432/pm_perf_board",
	} {
		assert.Error(t, search.CheckSeedTarget(bad), bad)
	}
}

func TestSeedFase3BoardAndOverview(t *testing.T) {
	pool := f3Pool(t)
	now := time.Now()
	res, err := search.SeedFase3(context.Background(), pool, search.SeedFase3Options{
		Prefix: "T", CreatorEmail: f3Creator, Now: now, Scale: 0.05, Parts: search.SeedParts{Board: true, Overview: true}})
	require.NoError(t, err)
	require.Len(t, res.Projects, 10)
	assert.Equal(t, res.Board, res.Projects[0])
	assert.Equal(t, res.Overview1, res.Projects[1])
	assert.Equal(t, 9, f3Int(t, pool, `SELECT count(*) FROM projects WHERE key ~ '^TO[0-9]+$'`))
	assert.Equal(t, 3, f3Int(t, pool, `SELECT count(*) FROM projects WHERE key ~ '^TO[0-9]+$' AND is_private`))
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM projects WHERE id = $1 AND is_private`, res.Board))
	assert.Equal(t, 12, f3Int(t, pool, `SELECT count(*) FROM cycles WHERE project_id = $1`, res.Overview1))
}

func TestSeedFase3Conventions(t *testing.T) {
	pool := f3Pool(t)
	now := time.Now()
	res, err := search.SeedFase3(context.Background(), pool, search.SeedFase3Options{
		Prefix: "T", CreatorEmail: f3Creator, Now: now, Scale: 0.1, Parts: search.SeedParts{Board: true, Overview: true}})
	require.NoError(t, err)
	// relations: from_item_id is the blocker of kind 'blocks' (relations service: "blocked by" is stored reversed).
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM item_relations r JOIN work_items a ON a.id = r.from_item_id
		JOIN work_items z ON z.id = r.to_item_id WHERE r.project_id = $1 AND a.number >= z.number`, res.Board))
	// Board history never lies in the future.
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM item_status_history WHERE project_id = $1 AND at > $2`, res.Board, now))
	// A pending intake request has no status move.
	assert.Equal(t, 0, f3Int(t, pool, `SELECT count(*) FROM item_status_history h JOIN work_items w ON w.id = h.item_id
		WHERE w.intake_state = 'pending' AND h.source <> 'create'`))
	assert.Equal(t, 6000, f3Int(t, pool, `SELECT count(*) FROM item_status_history h
		WHERE h.project_id = ANY($1) AND h.project_id <> $2`, res.Projects, res.Board))
	// Bad scales are refused.
	for _, sc := range []float64{-1, math.NaN(), math.Inf(1), 1000} {
		_, err := search.SeedFase3(context.Background(), pool, search.SeedFase3Options{
			Prefix: "U", CreatorEmail: f3Creator, Scale: sc, Parts: search.SeedParts{Board: true}})
		assert.Error(t, err, sc)
	}
}

func TestCheckSeedTargetFase3RefusesSharedDevDB(t *testing.T) {
	assert.Error(t, search.CheckSeedTargetFase3("postgres://pm:pm@localhost:55432/pm"))
	assert.Error(t, search.CheckSeedTargetFase3("postgres://pm:pm@localhost:55432/x?dbname=pm"))
	for _, ok := range []string{"pm_e2e", "test_abc", "pm_perf_board"} {
		assert.NoError(t, search.CheckSeedTargetFase3("postgres://pm:pm@localhost:55432/"+ok), ok)
	}
	assert.NoError(t, search.CheckSeedTarget("postgres://pm:pm@localhost:55432/pm")) // the old search seed keeps pm
}
