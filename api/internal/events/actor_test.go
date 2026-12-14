package events_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/jobs"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

// storedActor is the raw actor_kind/actor_via of one project_events row.
type storedActor struct {
	Type string
	Kind *string
	Via  *string
}

func storedActors(t *testing.T, pool *pgxpool.Pool, projectID uuid.UUID, since int64) []storedActor {
	t.Helper()
	rows, err := pool.Query(t.Context(),
		`SELECT type, actor_kind, actor_via FROM project_events WHERE project_id = $1 AND seq > $2 ORDER BY seq`, projectID, since)
	require.NoError(t, err)
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[storedActor])
	require.NoError(t, err)
	return out
}

func lastSeq(t *testing.T, pool *pgxpool.Pool, projectID uuid.UUID) (seq int64) {
	t.Helper()
	require.NoError(t, pool.QueryRow(t.Context(), `SELECT event_seq FROM projects WHERE id = $1`, projectID).Scan(&seq))
	return seq
}

// Every mutation path stores who acted (G62): a session, an API token, the
// requester's public link and a background job.
func TestEmitWritesActorKindAndVia(t *testing.T) {
	e := apienv.New(t, "BIL", nil)
	budi := e.User("budi@x.test", "Budi", "member")
	tok := testutil.InsertAPIToken(t, e.Pool, budi, testutil.TokenOpts{})
	it := e.Create("Judul")
	awaiting, confirmed := e.Awaiting("Mohon dicek"), e.Awaiting("Sudah benar")
	api := events.ViaAPI

	// check runs act and asserts that every event it wrote, of which there is
	// at least one of each type in want, is stored and read back as (kind, via).
	check := func(name string, want []string, kind string, via *string, act func()) {
		t.Helper()
		since := lastSeq(t, e.Pool, e.P.ID)
		act()
		rows := storedActors(t, e.Pool, e.P.ID, since)
		require.NotEmpty(t, rows, name)
		var types []string
		for _, r := range rows {
			types = append(types, r.Type)
			require.NotNil(t, r.Kind, "%s: %s", name, r.Type)
			assert.Equal(t, kind, *r.Kind, "%s: %s", name, r.Type)
			assert.Equal(t, via, r.Via, "%s: %s", name, r.Type)
		}
		assert.Subset(t, types, want, name)
		evs, err := events.LoadSince(t.Context(), e.Pool, e.P.ID, since, 100)
		require.NoError(t, err)
		require.Len(t, evs, len(rows))
		for _, ev := range evs {
			assert.Equal(t, kind, ev.ActorKind, "%s: LoadSince %s", name, ev.Type)
			if via == nil {
				assert.Empty(t, ev.ActorVia, "%s: LoadSince %s", name, ev.Type)
			} else {
				assert.Equal(t, *via, ev.ActorVia, "%s: LoadSince %s", name, ev.Type)
			}
		}
	}

	path := "/api/items/" + it.ID.String()
	check("session PATCH", []string{events.ItemUpdated}, events.ActorMember, nil, func() {
		rec := e.Do("PATCH", path, `{"title":"Dari sesi"}`, e.C)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	})
	check("token PATCH", []string{events.ItemUpdated}, events.ActorMember, &api, func() {
		rec := e.DoToken("PATCH", path, `{"title":"Dari token"}`, tok)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	})
	check("requester reply", []string{events.CommentCreated}, events.ActorRequester, nil, func() {
		rec := e.Do("POST", "/api/r/"+e.RequesterToken(awaiting.ID)+"/reply", `{"comment":"Masih salah"}`, nil)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	})
	// Confirm goes through workflow.Move, the path the expiry job and the
	// members' moves share: the item and the activity are the requester's.
	check("requester confirm", []string{events.ItemUpdated, events.ActivityCreated}, events.ActorRequester, nil, func() {
		var round uuid.UUID
		require.NoError(t, e.Pool.QueryRow(t.Context(),
			`SELECT id FROM confirmations WHERE item_id = $1 AND status = 'pending'`, confirmed.ID).Scan(&round))
		rec := e.Do("POST", "/api/r/"+e.RequesterToken(confirmed.ID)+"/confirm", `{"confirmation_id":"`+round.String()+`"}`, nil)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		require.Equal(t, "done", e.Category(confirmed.ID))
	})
	check("expiry job", []string{events.ItemUpdated}, events.ActorSystem, nil, func() {
		n, err := jobs.ExpireDue(t.Context(), e.Pool, e.WF, time.Now().Add(8*24*time.Hour))
		require.NoError(t, err)
		require.Equal(t, 1, n)
	})
}

// The kind is the explicit field, else the context's, else derived from
// ActorUserID; the via is the field, else the context's, else NULL.
func TestEmitActorPrecedence(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p := newProject(t, pool, u)
	emitAs := func(ctx context.Context, mod func(*events.Event)) storedActor {
		t.Helper()
		ev := itemEvent(p)
		mod(&ev)
		since := lastSeq(t, pool, p)
		require.NoError(t, db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
			_, err := events.Emit(ctx, tx, ev)
			return err
		}))
		rows := storedActors(t, pool, p, since)
		require.Len(t, rows, 1)
		return rows[0]
	}
	bg := t.Context()
	none := func(*events.Event) {}
	byUser := func(e *events.Event) { e.ActorUserID = &u }
	requester := events.WithActorKind(bg, events.ActorRequester)
	api := events.ViaAPI

	for _, tc := range []struct {
		name string
		ctx  context.Context
		mod  func(*events.Event)
		kind string
		via  *string
	}{
		{"derived member", bg, byUser, "member", nil},
		{"derived system", bg, none, "system", nil},
		{"context kind", requester, none, "requester", nil},
		{"context kind beats the derived one", events.WithActorKind(bg, events.ActorSystem), byUser, "system", nil},
		{"field beats the context", requester, func(e *events.Event) { e.ActorKind = events.ActorSystem }, "system", nil},
		{"context via", events.WithActorVia(bg, events.ViaAPI), byUser, "member", &api},
		{"field via", bg, func(e *events.Event) { byUser(e); e.ActorVia = events.ViaAPI }, "member", &api},
	} {
		got := emitAs(tc.ctx, tc.mod)
		require.NotNil(t, got.Kind, tc.name)
		assert.Equal(t, tc.kind, *got.Kind, tc.name)
		assert.Equal(t, tc.via, got.Via, tc.name)
	}
}

// Rows written before 0031, or by a Fase 2 image after a rollback, have no
// kind: they read as member when a user acted, else as system.
func TestLegacyRowsReadAsDerived(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p := newProject(t, pool, u)
	// The Fase 2 image's InsertProjectEvent, verbatim.
	const fase2Insert = `INSERT INTO project_events (project_id, seq, type, entity_id, version, client_mutation_id, actor_user_id, payload)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`
	for seq, actor := range map[int64]*uuid.UUID{1: &u, 2: nil} {
		_, err := pool.Exec(t.Context(), fase2Insert, p, seq, events.ItemUpdated, uuid.Must(uuid.NewV7()), 1, nil, actor, []byte(`{}`))
		require.NoError(t, err)
	}
	for _, r := range storedActors(t, pool, p, 0) {
		require.Nil(t, r.Kind)
		require.Nil(t, r.Via)
	}
	evs, err := events.LoadSince(t.Context(), pool, p, 0, 10)
	require.NoError(t, err)
	require.Len(t, evs, 2)
	assert.Equal(t, events.ActorMember, evs[0].ActorKind)
	assert.Equal(t, events.ActorSystem, evs[1].ActorKind)
	assert.Empty(t, evs[0].ActorVia)
	assert.Empty(t, evs[1].ActorVia)
}

// Kind and via are for webhooks only: no JSON of an event has them.
func TestEventJSONShapeUnchanged(t *testing.T) {
	b, err := json.Marshal(events.Event{ActorKind: "member", ActorVia: "api"})
	require.NoError(t, err)
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(b, &m))
	var keys []string
	for k := range m {
		keys = append(keys, k)
	}
	assert.ElementsMatch(t, []string{"project_id", "seq", "type", "entity_id", "version",
		"client_mutation_id", "actor_user_id", "payload", "created_at"}, keys)
}

func requireCheckViolation(t *testing.T, err error, constraint string) {
	t.Helper()
	var pgErr *pgconn.PgError
	require.True(t, errors.As(err, &pgErr), "%s: %v", constraint, err)
	assert.Equal(t, "23514", pgErr.Code, constraint)
	assert.Equal(t, constraint, pgErr.ConstraintName)
}

func TestWebhookTablesChecks(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p := newProject(t, pool, u)
	ctx := t.Context()
	id := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(ctx, `INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		VALUES ($1, $2, $3, 'https://x.test/h', 'whsec_x', 'active', 0)`, id, p, u)
	require.NoError(t, err)

	var attempt int
	var gapNotified bool
	var version int64
	require.NoError(t, pool.QueryRow(ctx, `SELECT attempt, gap_notified, version FROM webhooks WHERE id = $1`, id).Scan(&attempt, &gapNotified, &version))
	assert.Zero(t, attempt)
	assert.True(t, gapNotified)
	assert.Equal(t, int64(1), version)

	set := func(col string, v any) error {
		_, err := pool.Exec(ctx, `UPDATE webhooks SET `+col+` = $2 WHERE id = $1`, id, v)
		return err
	}
	long := func(n int) string { // n characters, 2n bytes: the limits count characters
		b := make([]rune, n)
		for i := range b {
			b[i] = 'é'
		}
		return string(b)
	}
	for _, tc := range []struct {
		col, constraint string
		ok              []any
		bad             any
	}{
		{"state", "webhooks_state_check", []any{"active", "paused", "failing", "owner_lost"}, "x"},
		{"paused_reason", "webhooks_paused_reason_check", []any{"admin", "gone", "restore", "owner_reset", nil}, "x"},
		{"gap_reason", "webhooks_gap_reason_check", []any{"pruned", "restore", "skipped", nil}, "x"},
		{"url", "webhooks_url_check", []any{long(2048)}, long(2049)},
		{"description", "webhooks_description_check", []any{long(200), nil}, long(201)},
		{"last_error", "webhooks_last_error_check", []any{long(500), nil}, long(501)},
	} {
		for _, v := range tc.ok {
			require.NoError(t, set(tc.col, v), tc.col)
		}
		requireCheckViolation(t, set(tc.col, tc.bad), tc.constraint)
	}

	_, err = pool.Exec(ctx, `INSERT INTO project_events (project_id, seq, type, actor_kind) VALUES ($1, 1, 'x', 'x')`, p)
	requireCheckViolation(t, err, "project_events_actor_kind_check")
	_, err = pool.Exec(ctx, `INSERT INTO project_events (project_id, seq, type, actor_via) VALUES ($1, 1, 'x', 'x')`, p)
	requireCheckViolation(t, err, "project_events_actor_via_check")

	// Deliveries: seq is NULL for a ping; they go with their webhook, and the
	// webhook with its project.
	deliver := func(kind, text any) error {
		_, err := pool.Exec(ctx, `INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, event_type, attempt, error_kind, error, duration_ms)
			VALUES ($1, $2, 'd', 'webhook.ping', 1, $3, $4, 12)`, uuid.Must(uuid.NewV7()), id, kind, text)
		return err
	}
	for _, kind := range []any{nil, "timeout", "connect", "blocked_address", "redirect", "http"} {
		require.NoError(t, deliver(kind, long(500)), "%v", kind)
	}
	require.NoError(t, deliver(nil, nil))
	requireCheckViolation(t, deliver("x", nil), "webhook_deliveries_error_kind_check")
	requireCheckViolation(t, deliver("http", long(501)), "webhook_deliveries_error_check")
	_, err = pool.Exec(ctx, `DELETE FROM projects WHERE id = $1`, p)
	require.NoError(t, err)
	var n int
	require.NoError(t, pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM webhooks) + (SELECT count(*) FROM webhook_deliveries)`).Scan(&n))
	assert.Zero(t, n)
}
