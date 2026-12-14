package events_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/events"
	"pmapp/internal/testutil"
)

const day = 24 * time.Hour

// fillEvents stores events from…to of a project whose log ends at to, all of
// the given age.
func fillEvents(t *testing.T, pool *pgxpool.Pool, projectID uuid.UUID, from, to int64, age time.Duration) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `
		WITH bump AS (UPDATE projects SET event_seq = $3 WHERE id = $1)
		INSERT INTO project_events (project_id, seq, type, payload, created_at)
		SELECT $1, g, 'item.updated', '{}', now() - $4::bigint * interval '1 second' FROM generate_series($2::bigint, $3::bigint) g`,
		projectID, from, to, int64(age/time.Second))
	require.NoError(t, err)
}

// hook stores a webhook of the project with its cursor at lastSeq.
func hook(t *testing.T, pool *pgxpool.Pool, projectID uuid.UUID, state string, lastSeq int64) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT $1, id, created_by, 'https://x.example.com', 's', $3, $4 FROM projects WHERE id = $2`, uuid.Must(uuid.NewV7()), projectID, state, lastSeq)
	require.NoError(t, err)
}

// prune runs the production prune and returns the smallest seq left.
func prune(t *testing.T, pool *pgxpool.Pool, projectID uuid.UUID) int64 {
	t.Helper()
	_, err := events.Prune(context.Background(), pool, time.Now().Add(-30*day))
	require.NoError(t, err)
	seq, err := events.MinRetainedSeq(context.Background(), pool, projectID)
	require.NoError(t, err)
	return seq
}

func TestPruneHoldsForActiveCursor(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	held, other := newProject(t, pool, u), newProject(t, pool, u)
	for _, p := range []uuid.UUID{held, other} {
		fillEvents(t, pool, p, 1, 100, 31*day)
		fillEvents(t, pool, p, 101, 110, day)
	}
	hook(t, pool, held, "active", 80)
	hook(t, pool, held, "active", 40) // the slowest decides
	assert.Equal(t, int64(41), prune(t, pool, held), "what it has is pruned, what it waits for stays")
	assert.Equal(t, int64(101), prune(t, pool, other), "another project's log does not wait")

	// Delivered everything: the same as without a webhook.
	_, err := pool.Exec(t.Context(), `UPDATE webhooks SET last_seq = 110`)
	require.NoError(t, err)
	assert.Equal(t, int64(101), prune(t, pool, held), "never anything younger than the retention")
}

func TestFailingAndOwnerLostHold(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	for _, state := range []string{"failing", "owner_lost"} {
		p := newProject(t, pool, u)
		fillEvents(t, pool, p, 1, 100, 31*day)
		hook(t, pool, p, state, 40)
		assert.Equal(t, int64(41), prune(t, pool, p), state)
	}
}

func TestPausedDoesNotHold(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	fillEvents(t, pool, p, 1, 100, 31*day)
	hook(t, pool, p, "paused", 10)
	assert.Equal(t, int64(101), prune(t, pool, p))

	// Beside one that holds it does not lower the bound either.
	fillEvents(t, pool, p, 101, 200, 31*day)
	hook(t, pool, p, "active", 150)
	assert.Equal(t, int64(151), prune(t, pool, p))
}

func TestPruneHardLimit200k(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p := newProject(t, pool, u)
	const last = 300_000
	_, err := pool.Exec(t.Context(), `UPDATE projects SET event_seq = $2 WHERE id = $1`, p, last)
	require.NoError(t, err)
	insert := func(p uuid.UUID, age string, seqs ...int64) {
		_, err := pool.Exec(t.Context(), `INSERT INTO project_events (project_id, seq, type, payload, created_at)
			SELECT $1, s, 'item.updated', '{}', now() - $2::text::interval FROM unnest($3::bigint[]) s`, p, age, seqs)
		require.NoError(t, err)
	}
	bound := last - events.CursorHoldEvents
	insert(p, "31 days", 11, bound-1, bound, bound+1, bound+2)
	insert(p, "1 day", last)
	hook(t, pool, p, "active", 10)
	assert.Equal(t, bound+1, prune(t, pool, p))

	// The limit is on what a webhook holds back. It never makes a busy
	// project lose events inside the retention.
	busy := newProject(t, pool, u)
	_, err = pool.Exec(t.Context(), `UPDATE projects SET event_seq = $2 WHERE id = $1`, busy, last)
	require.NoError(t, err)
	insert(busy, "31 days", 1, 2)
	insert(busy, "29 days", 3, 4, last)
	hook(t, pool, busy, "active", last)
	assert.Equal(t, int64(3), prune(t, pool, busy))
}

// cutoff is one row of a prune query.
type cutoff struct {
	ProjectID uuid.UUID
	MaxSeq    int64
}

// fase2Cutoffs runs the prune query of the Fase 2 image.
func fase2Cutoffs(t *testing.T, pool *pgxpool.Pool, olderThan time.Time) (out []cutoff) {
	t.Helper()
	sql, err := os.ReadFile("testdata/fase2_prune_cutoffs.sql")
	require.NoError(t, err)
	rows, err := pool.Query(t.Context(), string(sql), olderThan)
	require.NoError(t, err)
	defer rows.Close()
	for rows.Next() {
		var c cutoff
		require.NoError(t, rows.Scan(&c.ProjectID, &c.MaxSeq))
		out = append(out, c)
	}
	require.NoError(t, rows.Err())
	return out
}

func TestNoWebhooksSameAsFase2(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	old, mixed, young, empty := newProject(t, pool, u), newProject(t, pool, u), newProject(t, pool, u), newProject(t, pool, u)
	fillEvents(t, pool, old, 1, 50, 90*day)
	fillEvents(t, pool, mixed, 1, 50, 38*day)
	fillEvents(t, pool, mixed, 51, 60, 31*day)
	fillEvents(t, pool, mixed, 61, 70, 2*day)
	fillEvents(t, pool, young, 1, 5, day)
	_ = empty
	// created_at is not monotonic in seq, and a busy project is past 200,000.
	_, err := pool.Exec(t.Context(), `UPDATE project_events SET created_at = now() - interval '31 days' WHERE project_id = $1 AND seq = 64`, mixed)
	require.NoError(t, err)
	_, err = pool.Exec(t.Context(), `UPDATE projects SET event_seq = 500000 WHERE id = $1`, mixed)
	require.NoError(t, err)

	at := time.Now().Add(-30 * day)
	want := fase2Cutoffs(t, pool, at)
	require.ElementsMatch(t, []cutoff{{old, 50}, {mixed, 64}}, want)
	same := func(when string) {
		t.Helper()
		got, err := events.PruneCutoffs(t.Context(), pool, at)
		require.NoError(t, err)
		var rows []cutoff
		for _, c := range got {
			rows = append(rows, cutoff(c))
		}
		assert.ElementsMatch(t, want, rows, when)
	}
	same("no webhook")
	hook(t, pool, mixed, "paused", 3)
	same("a paused one")
}

// Neither the query nor the deletes keep a mutation waiting.
func TestPruneDoesNotBlockEmit(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	fillEvents(t, pool, p, 1, 100, 31*day)
	hook(t, pool, p, "active", 50)
	tx, err := pool.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(context.Background()) }()
	// What a Prune holds at most, in one transaction that stays open.
	_, err = events.PruneCutoffs(t.Context(), tx, time.Now().Add(-30*day))
	require.NoError(t, err)
	_, err = tx.Exec(t.Context(), `DELETE FROM project_events WHERE project_id = $1 AND seq <= 50`, p)
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	w, err := pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = w.Rollback(context.Background()) }()
	_, err = w.Exec(ctx, `SET LOCAL lock_timeout = '2s'`)
	require.NoError(t, err)
	_, err = events.Emit(ctx, w, itemEvent(p))
	assert.NoError(t, err)
}
