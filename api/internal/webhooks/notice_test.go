package webhooks_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/members"
	"pmapp/internal/token"
)

type notice struct{ To, Subject, Text, HTML string }

// notices returns and removes the queued webhook emails, by recipient.
func (e *hookEnv) notices() map[string]notice {
	e.T.Helper()
	rows, err := e.Pool.Query(e.T.Context(),
		`DELETE FROM email_outbox WHERE kind = 'webhook_notice' RETURNING to_email::text, subject, text, html`)
	require.NoError(e.T, err)
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[notice])
	require.NoError(e.T, err)
	out := map[string]notice{}
	for _, n := range all {
		require.NotContains(e.T, out, n.To, "one email per recipient")
		out[n.To] = n
		for _, body := range []string{n.Subject, n.Text, n.HTML} {
			assert.NotContains(e.T, body, "kunci-rahasia", "never the path or query of the URL")
			assert.NotContains(e.T, body, "whsec_")
			assert.NotContains(e.T, body, "https://hooks")
		}
	}
	return out
}

func TestWebhookNoticeEmails(t *testing.T) {
	e := newHookEnv(t)
	e.Exec(`UPDATE projects SET name = E'Penagihan\r\nBcc: korban@x.test' WHERE id = $1`, e.P.ID)
	const project = "Penagihan Bcc: korban@x.test"
	bID, b := e.admin("b@x.test", "Admin B")
	id := e.hook(`{"url":"https://hooks.example.com/kunci-rahasia?t=kunci-rahasia"}`).Webhook.ID

	got := e.notices()
	require.Len(t, got, 1, "the caller is the owner")
	n := got["a@x.test"]
	assert.Equal(t, "Webhook baru di proyek "+project, n.Subject)
	for _, want := range []string{project, "hooks.example.com", "Admin", "WIB", "Bila bukan Anda"} {
		assert.Contains(t, n.Text, want)
		assert.Contains(t, n.HTML, want)
	}

	// Nothing else writes: other fields, pause, resume, rotate, the same URL.
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"x","state":"paused"}`, b, nil)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor"}`, b, nil)
	e.ok(http.StatusOK, "POST", path(id, "/rotate-secret"), `{}`, b, nil)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor","take_over":true}`, e.C, nil)
	assert.Empty(t, e.notices(), "taking over one's own webhook changes nothing")

	// Another admin changes the URL: both hear of it.
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"https://baru.example.com:8443/kunci-rahasia"}`, b, nil)
	got = e.notices()
	require.Len(t, got, 2)
	assert.Equal(t, "URL webhook diubah di proyek "+project, got["a@x.test"].Subject)
	for _, to := range []string{"a@x.test", "b@x.test"} {
		assert.Contains(t, got[to].Text, "baru.example.com:8443")
		assert.Contains(t, got[to].Text, "Admin B")
	}
	assert.Contains(t, got["b@x.test"].Text, "Bila bukan Anda")
	assert.NotContains(t, got["a@x.test"].Text, "Bila bukan Anda", "the previous owner did nothing")

	// One's own URL: the caller only.
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"https://hooks.example.com/kunci-rahasia"}`, b, nil)
	got = e.notices()
	require.Len(t, got, 1)
	assert.Contains(t, got, "b@x.test")

	// Taken over, and the previous owner can no longer see the project: told,
	// without its name.
	e.Exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.P.ID, e.UID)
	e.Exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.P.ID)
	e.Exec(`DELETE FROM project_members WHERE user_id = $1`, bID)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor","take_over":true}`, e.C, nil)
	got = e.notices()
	require.Len(t, got, 2)
	assert.Equal(t, "Webhook diambil alih di proyek "+project, got["a@x.test"].Subject)
	prev := got["b@x.test"]
	assert.Equal(t, "Webhook diambil alih di proyek privat", prev.Subject)
	for _, body := range []string{prev.Text, prev.HTML} {
		assert.NotContains(t, body, "Penagihan")
		assert.Contains(t, body, "hooks.example.com")
		assert.Contains(t, body, "Admin")
	}

	// A new address is no business of someone who cannot see the project.
	e.Exec(`UPDATE webhooks SET owner_user_id = $2 WHERE id = $1`, id, bID)
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"https://internal-baru.example.com/kunci-rahasia"}`, e.C, nil)
	got = e.notices()
	require.Len(t, got, 2)
	assert.Contains(t, got["a@x.test"].Text, "internal-baru.example.com")
	prev = got["b@x.test"]
	assert.Equal(t, "URL webhook diubah di proyek privat", prev.Subject)
	for _, body := range []string{prev.Text, prev.HTML} {
		assert.NotContains(t, body, "internal-baru")
		assert.NotContains(t, body, "Penagihan")
		assert.Contains(t, body, "alamat lain")
	}

	// A deactivated previous owner gets nothing.
	e.Exec(`UPDATE webhooks SET owner_user_id = $2 WHERE id = $1`, id, bID)
	e.Exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, bID)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor","take_over":true}`, e.C, nil)
	got = e.notices()
	require.Len(t, got, 1)
	assert.Contains(t, got, "a@x.test")

	// A refused change writes no email.
	require.Equal(t, http.StatusUnprocessableEntity, e.Do("PATCH", path(id, ""), `{"url":"https://db"}`, e.C).Code)
	assert.Empty(t, e.notices())
}

// pauseState is a webhook's state, pause reason and cursor.
func (e *hookEnv) pauseState(id uuid.UUID) (state string, reason *string, seq int64) {
	e.T.Helper()
	require.NoError(e.T, e.Pool.QueryRow(e.T.Context(),
		`SELECT state, paused_reason, last_seq FROM webhooks WHERE id = $1`, id).Scan(&state, &reason, &seq))
	return
}

// A password reset is how an account is recovered: what a thief may have set
// up with it must stop, like its sessions and tokens.
func TestPasswordResetPausesWebhooks(t *testing.T) {
	for name, reset := range map[string]func(e *hookEnv){
		"reset link": func(e *hookEnv) {
			raw, hash := token.New()
			e.Exec(`INSERT INTO password_resets (id, user_id, token_hash, expires_at) SELECT gen_random_uuid(), id, $1, now() + interval '1 hour'
				FROM users WHERE email = 'b@x.test'`, hash)
			rec := e.Do("POST", "/api/auth/password-reset/"+raw, `{"password":"password-baru"}`, nil)
			require.Equal(e.T, http.StatusNoContent, rec.Code, rec.Body.String())
		},
		"CLI": func(e *hookEnv) {
			require.NoError(e.T, members.AdminResetPassword(e.T.Context(), e.Pool, "b@x.test", "password-baru"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newHookEnv(t)
			bID, _ := e.admin("b@x.test", "Admin B")
			active, failing := e.rawHook(bID, "active"), e.rawHook(bID, "failing")
			lost, other := e.rawHook(bID, "owner_lost"), e.rawHook(e.UID, "active")
			paused := e.rawHook(bID, "paused")
			e.Exec(`UPDATE webhooks SET paused_reason = 'gone' WHERE id = $1`, paused)
			e.emit("item.updated", `{}`)
			_, _, cursor := e.pauseState(active)
			seq := e.seq()

			reset(e)
			for _, id := range []uuid.UUID{active, failing} {
				state, reason, at := e.pauseState(id)
				assert.Equal(t, "paused", state)
				require.NotNil(t, reason)
				assert.Equal(t, "owner_reset", *reason)
				assert.Equal(t, cursor, at, "the cursor stays")
			}
			state, _, _ := e.pauseState(lost)
			assert.Equal(t, "owner_lost", state)
			state, _, _ = e.pauseState(other)
			assert.Equal(t, "active", state, "another owner's webhook")
			_, reason, _ := e.pauseState(paused)
			assert.Equal(t, "gone", *reason)
			assert.Equal(t, seq, e.seq(), "no event")

			// Any project admin resumes it, like any other pause.
			var p one
			e.ok(http.StatusOK, "POST", path(active, "/resume"), `{"from":"cursor"}`, e.C, &p)
			assert.Equal(t, "active", p.Webhook.State)
			assert.Nil(t, p.Webhook.PausedReason)
			assert.Equal(t, bID, p.Webhook.Owner.ID)
			assert.EqualValues(t, 1, p.Webhook.Pending)
		})
	}
}

// Deactivating stops a user's webhooks (the worker finds the owner gone), and
// reactivating must not start them again by itself.
func TestReactivatePausesWebhooks(t *testing.T) {
	e := newHookEnv(t)
	bID, _ := e.admin("b@x.test", "Admin B")
	active, other := e.rawHook(bID, "active"), e.rawHook(e.UID, "active")
	require.Equal(t, http.StatusNoContent, e.Do("DELETE", "/api/users/"+bID.String(), "", e.C).Code)
	changed, err := members.Reactivate(t.Context(), e.Pool, "b@x.test")
	require.NoError(t, err)
	require.True(t, changed)
	state, reason, _ := e.pauseState(active)
	assert.Equal(t, "paused", state)
	require.NotNil(t, reason)
	assert.Equal(t, "owner_reset", *reason)
	state, _, _ = e.pauseState(other)
	assert.Equal(t, "active", state)

	// Already active: nothing to reactivate, nothing paused.
	e.Exec(`UPDATE webhooks SET state = 'active', paused_reason = NULL WHERE id = $1`, active)
	changed, err = members.Reactivate(t.Context(), e.Pool, "b@x.test")
	require.NoError(t, err)
	require.False(t, changed)
	state, _, _ = e.pauseState(active)
	assert.Equal(t, "active", state)
}

// The pause belongs to the reset flows, not to storing a password: a plain
// change (there is no endpoint for one yet) leaves the webhooks alone.
func TestPasswordChangeKeepsWebhooks(t *testing.T) {
	e := newHookEnv(t)
	id := e.rawHook(e.UID, "active")
	require.NoError(t, db.WithTx(t.Context(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		n, err := dbq.New(tx).SetUserPassword(ctx, dbq.SetUserPasswordParams{ID: e.UID, PasswordHash: "lain"})
		assert.EqualValues(t, 1, n)
		return err
	}))
	state, _, _ := e.pauseState(id)
	assert.Equal(t, "active", state)
}

// The notifier forgets a paused webhook's project right after the commit.
func TestPasswordResetRefreshesNotifier(t *testing.T) {
	e := newHookEnv(t)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); e.notifier.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	e.defaultHook()
	require.Eventually(t, func() bool { return e.notifier.HasActive(e.P.ID) }, 5*time.Second, 5*time.Millisecond)
	raw, hash := token.New()
	e.Exec(`INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, e.UID, hash)
	require.Equal(t, http.StatusNoContent, e.Do("POST", "/api/auth/password-reset/"+raw, `{"password":"password-baru"}`, nil).Code)
	require.Eventually(t, func() bool { return !e.notifier.HasActive(e.P.ID) }, 5*time.Second, 5*time.Millisecond)
}

// waitLocked waits until n statements of the test database wait for a lock.
func (e *hookEnv) waitLocked(n int) {
	e.T.Helper()
	require.Eventually(e.T, func() bool {
		return e.Count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) >= n
	}, 10*time.Second, 10*time.Millisecond)
}

// A request of the old session that is already past authentication when the
// reset commits must not leave an active webhook behind.
func TestResetBeatsInFlightWebhookChange(t *testing.T) {
	for name, do := range map[string]func(e *hookEnv, hook uuid.UUID, c *http.Cookie) *httptest.ResponseRecorder{
		"create": func(e *hookEnv, _ uuid.UUID, c *http.Cookie) *httptest.ResponseRecorder {
			return e.Do("POST", e.listPath(), `{"url":"https://jahat.example.com/"}`, c)
		},
		"take over": func(e *hookEnv, id uuid.UUID, c *http.Cookie) *httptest.ResponseRecorder {
			return e.Do("POST", path(id, "/resume"), `{"from":"cursor","take_over":true}`, c)
		},
		"change url": func(e *hookEnv, id uuid.UUID, c *http.Cookie) *httptest.ResponseRecorder {
			return e.Do("PATCH", path(id, ""), `{"url":"https://jahat.example.com/"}`, c)
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newHookEnv(t)
			bID, b := e.admin("b@x.test", "Admin B")
			hook := e.rawHook(e.UID, "active")

			// Hold the project: the request waits behind its authentication.
			tx, err := e.Pool.Begin(t.Context())
			require.NoError(t, err)
			defer func() { _ = tx.Rollback(context.Background()) }()
			_, err = tx.Exec(t.Context(), `SELECT 1 FROM projects WHERE id = $1 FOR UPDATE`, e.P.ID)
			require.NoError(t, err)
			res := make(chan *httptest.ResponseRecorder, 1)
			go func() { res <- do(e, hook, b) }()
			e.waitLocked(1)
			require.NoError(t, members.AdminResetPassword(t.Context(), e.Pool, "b@x.test", "password-baru"))
			require.NoError(t, tx.Rollback(t.Context()))

			e.wantErr(<-res, http.StatusUnauthorized, "unauthenticated", "Silakan masuk terlebih dahulu")
			assert.Zero(t, e.Count(`SELECT count(*) FROM webhooks WHERE owner_user_id = $1`, bID))
		})
	}

	// The other order: the take-over is first, the reset waits and then pauses
	// the webhook it just gained.
	t.Run("reset waits", func(t *testing.T) {
		e := newHookEnv(t)
		bID, b := e.admin("b@x.test", "Admin B")
		hook := e.rawHook(e.UID, "active")
		tx, err := e.Pool.Begin(t.Context())
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(context.Background()) }()
		_, err = tx.Exec(t.Context(), `SELECT 1 FROM webhooks WHERE id = $1 FOR UPDATE`, hook)
		require.NoError(t, err)
		res, reset := make(chan *httptest.ResponseRecorder, 1), make(chan error, 1)
		go func() { res <- e.Do("POST", path(hook, "/resume"), `{"from":"cursor","take_over":true}`, b) }()
		e.waitLocked(1)
		go func() { reset <- members.AdminResetPassword(context.Background(), e.Pool, "b@x.test", "password-baru") }()
		e.waitLocked(2)
		require.NoError(t, tx.Rollback(t.Context()))
		assert.Equal(t, http.StatusOK, (<-res).Code)
		require.NoError(t, <-reset)
		w := e.get(hook)
		assert.Equal(t, bID, w.Owner.ID)
		assert.Equal(t, "paused", w.State)
		assert.Equal(t, "owner_reset", *w.PausedReason)
	})
}
