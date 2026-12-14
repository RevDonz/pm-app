package pages_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
)

// G76: collab's own re-check sees a logout without any push, and what it
// held cannot be stored any more.
func TestCheckAfterLogoutIsNone(t *testing.T) {
	e := newStoreEnv(t)
	again := e.login("a@x.test") // the same user, another session
	e.grantFor(e.page.ID, e.admin, e.sessionOf(again), "write", time.Now().Add(time.Hour))
	other := e.sessionOf(again)
	pair := checkPage{PageID: e.page.ID.String(), Users: []checkUser{
		{UserID: e.admin.String(), SessionID: e.sess.String()}, {UserID: e.admin.String(), SessionID: other.String()}}}
	modes := func() []string {
		u := e.check(pair)[0].Users
		return []string{u[0].Mode, u[1].Mode}
	}
	require.Equal(t, []string{"write", "write"}, modes())
	require.Equal(t, 204, e.do("POST", "/api/auth/logout", "", e.c).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM collab_grants`))
	assert.Equal(t, []string{"none", "write"}, modes())
	require.Equal(t, 204, e.do("POST", "/api/auth/logout", "", again).Code)
	assert.Equal(t, []string{"none", "none"}, modes())
	e.refused(e.post(e.req(0, "terlambat")), 403, "no_grant")
	assert.Equal(t, 403, e.load(e.page.ID).Code)
}

// The other half of TestCollabTokenLosesToConcurrentLogout: the token was
// first. The revocation waits for it at the session row, and then sees (and
// deletes) the grant it wrote.
func TestRevokeDeletesGrantOfConcurrentToken(t *testing.T) {
	e := newCollabEnv(t)
	mia := e.user("m@x.test", "Mia", "member")
	p := e.create(`{"title":"Balapan"}`)
	ctx := context.Background()
	for name, revoke := range map[string]func(*http.Cookie){
		"logout": func(c *http.Cookie) { assert.Equal(t, 204, e.do("POST", "/api/auth/logout", "", c).Code) },
		"all for user": func(*http.Cookie) {
			assert.NoError(t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
				return auth.NewSessions(e.pool).RevokeAllForUser(ctx, tx, mia, auth.RevokedPassword)
			}))
		},
	} {
		c := e.login("m@x.test")
		sess := e.sessionOf(c)
		tx, err := e.pool.Begin(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `SELECT 1 FROM sessions WHERE id = $1 FOR KEY SHARE`, sess)
		require.NoError(t, err)
		done := make(chan struct{})
		go func() { defer close(done); revoke(c) }()
		e.waitBlocked(1)
		_, err = tx.Exec(ctx, `INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'write', now() + interval '12 hours')`, uuid.Must(uuid.NewV7()), p.ID, e.pid, mia, sess)
		require.NoError(t, err)
		require.NoError(t, tx.Commit(ctx))
		<-done
		assert.Empty(t, e.grants(p.ID), name)
	}
}

// Every writer of several grants locks them in id order (check, page delete,
// housekeeping): a revocation that waits for the last one already holds the
// first one, whatever order they were written in.
func TestRevokeLocksGrantsInIDOrder(t *testing.T) {
	e := newCollabEnv(t)
	ids := make([]uuid.UUID, 4)
	for i := range ids {
		ids[i] = uuid.Must(uuid.NewV7())
	}
	sess := e.sessionOf(e.c)
	for i := len(ids) - 1; i >= 0; i-- { // the highest id first
		e.exec(`INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at) VALUES ($1, $2, $3, $4, $5, 'write', now() + interval '1 hour')`,
			ids[i], e.create(`{"title":"P"}`).ID, e.pid, e.admin, sess)
	}
	ctx := context.Background()
	revokeWhileLastIsHeld := func(name string, revoke func()) {
		tx, err := e.pool.Begin(ctx)
		require.NoError(t, err)
		defer tx.Rollback(ctx) //nolint:errcheck
		_, err = tx.Exec(ctx, `SELECT 1 FROM collab_grants WHERE id = $1 FOR UPDATE`, ids[3])
		require.NoError(t, err)
		done := make(chan struct{})
		go func() { defer close(done); revoke() }()
		e.waitBlocked(1)
		assert.Equal(t, 0, e.count(`WITH x AS (SELECT 1 FROM collab_grants FOR UPDATE SKIP LOCKED) SELECT count(*) FROM x`), "%s: holds the three before it", name)
		require.NoError(t, tx.Rollback(ctx))
		<-done
	}
	undo := errors.New("undo")
	revokeWhileLastIsHeld("all for user", func() {
		assert.ErrorIs(t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
			if err := auth.NewSessions(e.pool).RevokeAllForUser(ctx, tx, e.admin, auth.RevokedPassword); err != nil {
				return err
			}
			return undo
		}), undo)
	})
	require.Equal(t, 4, e.count(`SELECT count(*) FROM collab_grants`))
	revokeWhileLastIsHeld("logout", func() { assert.Equal(t, 204, e.do("POST", "/api/auth/logout", "", e.c).Code) })
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM collab_grants`))
}

// Removing a member of a private project takes their grants on its pages
// along, before the event that makes collab re-check; a grant of somebody
// who can still view the project stays, so nothing typed is lost.
func TestRemoveMemberDeletesGrants(t *testing.T) {
	e := newStoreEnv(t)
	mia := e.writer("Mia", "write")
	budi := e.writer("Budi", "write")
	second := e.create(`{"title":"Kedua"}`)
	e.grantFor(second.ID, mia, e.sessionOf(e.login("mia@x.test")), "write", time.Now().Add(time.Hour))
	priv := e.project(e.c, "PRV", true)
	rec := e.createRaw(priv, e.c, `{"title":"Lain"}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var elsewhere struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &elsewhere))
	for _, u := range []uuid.UUID{mia, budi, e.admin} {
		for _, p := range []uuid.UUID{e.pid, priv} {
			e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, p, u)
		}
	}
	e.grantFor(elsewhere.Page.ID, mia, e.sessionOf(e.login("mia@x.test")), "write", time.Now().Add(time.Hour))
	n := func(user uuid.UUID) int {
		return e.count(`SELECT count(*) FROM collab_grants WHERE user_id = $1`, user)
	}
	remove := func() {
		t.Helper()
		require.Equal(t, 204, e.do("DELETE", "/api/projects/"+e.pid.String()+"/members/"+mia.String(), "", e.c).Code)
	}
	remove()
	assert.Equal(t, 3, n(mia), "a public project: still allowed")
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, e.pid, mia)
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.pid)
	remove()
	assert.Equal(t, 1, n(mia), "only the other project's")
	assert.Equal(t, 1, n(budi))
	assert.Equal(t, 1, n(e.admin))
}

// Archiving must not take a grant: what was typed before it is still stored
// (G24).
func TestArchiveKeepsGrants(t *testing.T) {
	e := newStoreEnv(t)
	require.Equal(t, 200, e.do("POST", "/api/projects/"+e.pid.String()+"/archive", "", e.c).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM collab_grants WHERE mode = 'write'`))
	e.ok(e.post(e.req(0, "diketik sebelum arsip")))
}
