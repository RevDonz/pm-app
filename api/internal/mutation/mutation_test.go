package mutation_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
	"pmapp/internal/testutil"
)

func req(idLen int) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/x", nil)
	if idLen > 0 {
		r.Header.Set("X-Client-Mutation-Id", strings.Repeat("a", idLen))
	}
	return r
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	return b.Error.Code
}

func seedUser(t *testing.T, pool *pgxpool.Pool, name string) uuid.UUID {
	t.Helper()
	id, err := dbq.New(pool).CreateUser(context.Background(), dbq.CreateUserParams{
		ID: uuid.Must(uuid.NewV7()), Email: name + "@x.test", Name: name, Handle: name,
		PasswordHash: "x", Role: "member", AvatarColor: "#000000",
	})
	require.NoError(t, err)
	return id
}

func seedProject(t *testing.T, pool *pgxpool.Pool, owner uuid.UUID, key string, private bool) uuid.UUID {
	t.Helper()
	p, err := dbq.New(pool).CreateProject(context.Background(), dbq.CreateProjectParams{
		ID: uuid.Must(uuid.NewV7()), Key: key, Name: key, Emoji: "x", IsPrivate: private, CreatedBy: owner,
	})
	require.NoError(t, err)
	return p.ID
}

func TestIDRejectsOver64(t *testing.T) {
	_, e := mutation.ID(req(65))
	require.NotNil(t, e)
	assert.Equal(t, http.StatusUnprocessableEntity, e.Status)
	assert.Equal(t, "invalid_mutation_id", e.Code)
	assert.Equal(t, "X-Client-Mutation-Id maksimal 64 karakter", e.Message)

	id, e := mutation.ID(req(64))
	assert.Nil(t, e)
	assert.Len(t, id, 64)

	id, e = mutation.ID(req(0))
	assert.Nil(t, e)
	assert.Empty(t, id)
}

func TestRunRejectsLongIDBeforeTx(t *testing.T) {
	m := mutation.NewRunner(testutil.NewTestDB(t), nil, "t")
	called := false
	rec := httptest.NewRecorder()
	ok := m.Run(rec, req(65), func(context.Context, pgx.Tx) error { called = true; return nil })
	assert.False(t, ok)
	assert.False(t, called)
	assert.Equal(t, http.StatusUnprocessableEntity, rec.Code)
	assert.Equal(t, "invalid_mutation_id", errCode(t, rec))
}

func TestRunNotifiesOnlyOnCommit(t *testing.T) {
	var n atomic.Int32
	m := mutation.NewRunner(testutil.NewTestDB(t), func() { n.Add(1) }, "t")

	rec := httptest.NewRecorder()
	assert.True(t, m.Run(rec, req(0), func(context.Context, pgx.Tx) error { return nil }))
	assert.EqualValues(t, 1, n.Load())

	rec = httptest.NewRecorder()
	assert.False(t, m.Run(rec, req(0), func(context.Context, pgx.Tx) error { return errors.New("boom") }))
	assert.EqualValues(t, 1, n.Load(), "no wake-up after a rollback")
}

func TestRunWritesHTTPErrorAndRollsBack(t *testing.T) {
	pool := testutil.NewTestDB(t)
	owner := seedUser(t, pool, "owner")
	pid := seedProject(t, pool, owner, "AAA", false)
	m := mutation.NewRunner(pool, nil, "t")

	rec := httptest.NewRecorder()
	ok := m.Run(rec, req(0), func(ctx context.Context, tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO labels (id, project_id, name, color) VALUES ($1, $2, 'l', '#fff')`, uuid.Must(uuid.NewV7()), pid)
		require.NoError(t, err)
		return &httpx.Error{Status: http.StatusConflict, Code: "x", Message: "y"}
	})
	assert.False(t, ok)
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, "x", errCode(t, rec))

	var n int
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT count(*) FROM labels WHERE project_id = $1`, pid).Scan(&n))
	assert.Zero(t, n, "label insert rolled back")
}

func TestRunUsesErrorMapper(t *testing.T) {
	sentinel := errors.New("mapped")
	m := mutation.NewRunner(testutil.NewTestDB(t), nil, "t").WithErrorMapper(func(err error) (int, any, bool) {
		if errors.Is(err, sentinel) {
			return http.StatusConflict, map[string]int{"item": 1}, true
		}
		return 0, nil, false
	})
	rec := httptest.NewRecorder()
	assert.False(t, m.Run(rec, req(0), func(context.Context, pgx.Tx) error { return sentinel }))
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.JSONEq(t, `{"item":1}`, rec.Body.String())

	// an unmapped error still falls through to the generic handling
	rec = httptest.NewRecorder()
	m.Run(rec, req(0), func(context.Context, pgx.Tx) error { return &httpx.Error{Status: 418, Code: "tea", Message: "m"} })
	assert.Equal(t, 418, rec.Code)
}

func TestRunInternalErrorIs500(t *testing.T) {
	m := mutation.NewRunner(testutil.NewTestDB(t), nil, "t").LogRouteOnly()
	rec := httptest.NewRecorder()
	assert.False(t, m.Run(rec, req(0), func(context.Context, pgx.Tx) error { return errors.New("boom") }))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	assert.Equal(t, "internal", errCode(t, rec))
	assert.Contains(t, rec.Body.String(), "Terjadi kesalahan pada server")
}

func TestRequireWriteHidesPrivateProject(t *testing.T) {
	pool := testutil.NewTestDB(t)
	owner := seedUser(t, pool, "owner")
	other := seedUser(t, pool, "other")
	private := seedProject(t, pool, owner, "PRV", true)
	public := seedProject(t, pool, owner, "PUB", false)
	_, err := dbq.New(pool).AddProjectMember(context.Background(), dbq.AddProjectMemberParams{ProjectID: private, UserID: owner})
	require.NoError(t, err)

	check := func(user, pid uuid.UUID) *httpx.Error {
		var e *httpx.Error
		require.NoError(t, pgxTx(t, pool, func(ctx context.Context, tx pgx.Tx) error {
			e = mutation.RequireWrite(ctx, tx, auth.User{ID: user}, pid)
			return nil
		}))
		return e
	}

	e := check(other, private)
	require.NotNil(t, e)
	assert.Equal(t, http.StatusNotFound, e.Status)
	assert.Equal(t, "project_not_found", e.Code)
	assert.Equal(t, "Proyek tidak ditemukan", e.Message)

	e = check(other, uuid.Must(uuid.NewV7()))
	require.NotNil(t, e)
	assert.Equal(t, "project_not_found", e.Code)

	assert.Nil(t, check(owner, private))
	assert.Nil(t, check(other, public))
}

func pgxTx(t *testing.T, pool *pgxpool.Pool, fn func(ctx context.Context, tx pgx.Tx) error) error {
	t.Helper()
	ctx := context.Background()
	tx, err := pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	return fn(ctx, tx)
}

func TestIgnoreMutationIDSkipsCheck(t *testing.T) {
	m := mutation.NewRunner(testutil.NewTestDB(t), nil, "t").IgnoreMutationID()
	called := false
	rec := httptest.NewRecorder()
	assert.True(t, m.Run(rec, req(200), func(context.Context, pgx.Tx) error { called = true; return nil }))
	assert.True(t, called)
}

func TestRequireWriteRefusesArchivedProject(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	owner := seedUser(t, pool, "owner")
	other := seedUser(t, pool, "other")
	pub := seedProject(t, pool, owner, "PUB", false)
	priv := seedProject(t, pool, owner, "PRV", true)
	_, err := pool.Exec(ctx, `UPDATE projects SET archived_at = now() WHERE id = ANY($1)`, []uuid.UUID{pub, priv})
	require.NoError(t, err)
	check := func(fn func(context.Context, pgx.Tx, auth.User, uuid.UUID) *httpx.Error, user auth.User, pid uuid.UUID) *httpx.Error {
		t.Helper()
		tx, err := pool.Begin(ctx)
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(ctx) }()
		return fn(ctx, tx, user, pid)
	}
	member := auth.User{ID: other, Role: "member"}
	admin := auth.User{ID: other, Role: "admin"}

	e := check(mutation.RequireWrite, member, pub)
	require.NotNil(t, e)
	assert.Equal(t, &httpx.Error{Status: 409, Code: "project_archived", Message: "Proyek ini diarsipkan. Admin bisa memulihkannya."}, e)
	assert.Equal(t, mutation.ErrProjectArchived(), e)
	e = check(mutation.RequireWrite, admin, pub)
	require.NotNil(t, e)
	assert.Equal(t, "project_archived", e.Code, "admins too")
	e = check(mutation.RequireWrite, member, priv)
	require.NotNil(t, e)
	assert.Equal(t, 404, e.Status, "a hidden archived project stays hidden")
	assert.Equal(t, "project_not_found", e.Code)
}

func TestRequireAdminProject(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	owner := seedUser(t, pool, "owner")
	other := seedUser(t, pool, "other")
	pub := seedProject(t, pool, owner, "PUB", false)
	priv := seedProject(t, pool, owner, "PRV", true)
	_, err := pool.Exec(ctx, `UPDATE projects SET archived_at = now() WHERE id = $1`, pub)
	require.NoError(t, err)
	check := func(user auth.User, pid uuid.UUID) *httpx.Error {
		t.Helper()
		tx, err := pool.Begin(ctx)
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(ctx) }()
		return mutation.RequireAdminProject(ctx, tx, user, pid)
	}
	assert.Nil(t, check(auth.User{ID: other, Role: "admin"}, pub), "archived allowed")
	e := check(auth.User{ID: other, Role: "member"}, pub)
	require.NotNil(t, e)
	assert.Equal(t, 403, e.Status)
	e = check(auth.User{ID: other, Role: "admin"}, priv)
	require.NotNil(t, e)
	assert.Equal(t, 404, e.Status, "no bypass for private projects")
	e = check(auth.User{ID: other, Role: "admin"}, uuid.New())
	require.NotNil(t, e)
	assert.Equal(t, 404, e.Status)
}

// captureLog swaps the default slog logger for one writing to a buffer.
func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return &buf
}

// Requester paths hold raw tokens: with LogRouteOnly the 500 log line carries
// the chi pattern, never the URL path.
func TestLogRouteOnlyLogsPatternNotToken(t *testing.T) {
	pool := testutil.NewTestDB(t)
	for _, routeOnly := range []bool{true, false} {
		buf := captureLog(t)
		m := mutation.NewRunner(pool, nil, "t")
		if routeOnly {
			m.LogRouteOnly()
		}
		rt := chi.NewRouter()
		rt.Post("/r/{token}/reply", func(w http.ResponseWriter, r *http.Request) {
			m.Run(w, r, func(context.Context, pgx.Tx) error { return errors.New("boom") })
		})
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/r/RAHASIA-TOKEN-123/reply", nil))
		require.Equal(t, http.StatusInternalServerError, rec.Code)
		if routeOnly {
			assert.Contains(t, buf.String(), "path=/r/{token}/reply")
			assert.NotContains(t, buf.String(), "RAHASIA-TOKEN-123")
		} else {
			assert.Contains(t, buf.String(), "path=/r/RAHASIA-TOKEN-123/reply", "control: the plain runner logs the path")
		}
	}
}

// Only printable ASCII is accepted: other bytes would make Postgres reject the
// insert of the id (a noisy 500 instead of a 422).
func TestIDRejectsNonPrintableASCII(t *testing.T) {
	for _, bad := range []string{"ab\x80cd", "ab cd", "ab\tcd", "é"} {
		r := httptest.NewRequest(http.MethodPost, "/x", nil)
		r.Header["X-Client-Mutation-Id"] = []string{bad}
		_, e := mutation.ID(r)
		require.NotNil(t, e, "%q", bad)
		assert.Equal(t, http.StatusUnprocessableEntity, e.Status)
		assert.Equal(t, "invalid_mutation_id", e.Code)
		assert.Equal(t, "X-Client-Mutation-Id tidak valid", e.Message)
	}
	r := httptest.NewRequest(http.MethodPost, "/x", nil)
	r.Header.Set("X-Client-Mutation-Id", "0193b2c4-7e1a-7c3d-9f00-aa11bb22cc33")
	id, e := mutation.ID(r)
	assert.Nil(t, e)
	assert.Equal(t, "0193b2c4-7e1a-7c3d-9f00-aa11bb22cc33", id)
}

// A DB error in RequireWrite (lock timeout, deadlock, cancel) is a 500 that
// must still leave a log line.
func TestRequireWriteLogsDBError(t *testing.T) {
	pool := testutil.NewTestDB(t)
	buf := captureLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	tx, err := pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(context.Background())
	cancel()
	e := mutation.RequireWrite(ctx, tx, auth.User{ID: uuid.Must(uuid.NewV7())}, uuid.Must(uuid.NewV7()))
	require.NotNil(t, e)
	assert.Equal(t, http.StatusInternalServerError, e.Status)
	assert.Contains(t, buf.String(), "require write")
}

// A write waiting for a project another transaction holds (an import) is
// 503 project_busy with Retry-After, whether the wait was RequireWrite's or
// a plain statement's; nothing is written and fn's mapper never sees it.
func TestRunLockTimeoutIsProjectBusy(t *testing.T) {
	assert.Equal(t, 15*time.Second, mutation.LockTimeoutForTest())
	defer mutation.SetLockTimeoutForTest(200 * time.Millisecond)()
	pool := testutil.NewTestDB(t)
	owner := seedUser(t, pool, "owner")
	pid := seedProject(t, pool, owner, "AAA", false)
	ctx := context.Background()
	holder, err := pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = holder.Rollback(ctx) }()
	_, err = dbq.New(holder).LockProject(ctx, pid)
	require.NoError(t, err)

	user := auth.User{ID: owner, Role: "member"}
	mapped := false
	m := mutation.NewRunner(pool, nil, "t").WithErrorMapper(func(error) (int, any, bool) { mapped = true; return 0, nil, false })
	for name, fn := range map[string]func(context.Context, pgx.Tx) error{
		"RequireWrite": func(ctx context.Context, tx pgx.Tx) error {
			if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
				return e
			}
			return nil
		},
		// The prologue of a page write (and of items, comments, …): the busy
		// answer passes through, it is not turned into the entity's 404.
		"RequireEntityWrite": func(ctx context.Context, tx pgx.Tx) error {
			_, err := mutation.RequireEntityWrite(ctx, tx, user, func(*dbq.Queries) (uuid.UUID, error) { return pid, nil },
				func() *httpx.Error { return &httpx.Error{Status: http.StatusNotFound, Code: "page_not_found"} },
				mutation.RequirePagesWrite)
			return err
		},
		"statement": func(ctx context.Context, tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `UPDATE projects SET name = 'x' WHERE id = $1`, pid)
			return fmt.Errorf("rename: %w", err)
		},
	} {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			assert.False(t, m.Run(rec, req(0), fn))
			assert.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
			assert.JSONEq(t, `{"error":{"code":"project_busy","message":"Proyek sedang sibuk. Coba lagi sebentar."}}`, rec.Body.String())
			assert.Equal(t, "5", rec.Header().Get("Retry-After"))
			assert.False(t, mapped)
		})
	}

	// The limit is the transaction's only: the pooled connection keeps the
	// server's setting, so jobs and imports wait as before.
	require.NoError(t, holder.Rollback(ctx))
	rec := httptest.NewRecorder()
	assert.True(t, m.Run(rec, req(0), func(ctx context.Context, tx pgx.Tx) error {
		var v string
		require.NoError(t, tx.QueryRow(ctx, `SHOW lock_timeout`).Scan(&v))
		assert.Equal(t, "200ms", v)
		return nil
	}))
	for range 4 {
		var v string
		require.NoError(t, pool.QueryRow(ctx, `SHOW lock_timeout`).Scan(&v))
		assert.Equal(t, "0", v)
	}
}
