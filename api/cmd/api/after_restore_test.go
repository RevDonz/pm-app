package main

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
	"pmapp/internal/token"
)

func insertUser(t *testing.T, pool *pgxpool.Pool, email string) uuid.UUID {
	t.Helper()
	id := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(context.Background(), `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		VALUES ($1, $2, $3, $3, 'h', 'member', '#000')`, id, email, email[:1])
	require.NoError(t, err)
	return id
}

func TestAfterRestoreListsAndRevokesTokens(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	user := func(email string) uuid.UUID { return insertUser(t, pool, email) }
	a := testutil.InsertAPIToken(t, pool, user("a@x.test"), testutil.TokenOpts{Scope: "read"})
	b := testutil.InsertAPIToken(t, pool, user("b@x.test"), testutil.TokenOpts{})
	old := testutil.InsertAPIToken(t, pool, user("c@x.test"), testutil.TokenOpts{})
	_, err := pool.Exec(ctx, `UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(old))
	require.NoError(t, err)
	count := func(where string) int {
		var n int
		require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM api_tokens WHERE `+where).Scan(&n))
		return n
	}

	var out bytes.Buffer
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	assert.Regexp(t, token.APIPrefix(a)+`  a@x\.test  read  \d{4}-`, out.String())
	assert.Regexp(t, token.APIPrefix(b)+`  b@x\.test  write  \d{4}-`, out.String())
	assert.NotContains(t, out.String(), "c@x.test", "revoked tokens are not listed")
	assert.NotContains(t, out.String(), a[9:])
	assert.Equal(t, 2, count(`revoked_at IS NULL`), "listing revokes nothing")

	out.Reset()
	require.NoError(t, runAfterRestore(ctx, pool, &out, true))
	assert.Contains(t, out.String(), "a@x.test")
	assert.Contains(t, out.String(), "2 API token(s) revoked")
	assert.Equal(t, 2, count(`revoke_reason = 'restore' AND revoked_at IS NOT NULL`))
	assert.Equal(t, 1, count(`revoke_reason = 'user'`))

	out.Reset()
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	assert.Contains(t, out.String(), "no active API tokens")
}

func TestRevokeTokensCommand(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	a, b := insertUser(t, pool, "a@x.test"), insertUser(t, pool, "b@x.test")
	testutil.InsertAPIToken(t, pool, a, testutil.TokenOpts{})
	testutil.InsertAPIToken(t, pool, a, testutil.TokenOpts{})
	testutil.InsertAPIToken(t, pool, b, testutil.TokenOpts{})
	_, err := pool.Exec(ctx, `INSERT INTO projects (id, key, name, created_by, event_seq) VALUES ($1, 'BIL', 'P', $2, 7)`, uuid.Must(uuid.NewV7()), a)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, '\x01', now() + interval '1 day')`, uuid.Must(uuid.NewV7()), a)
	require.NoError(t, err)
	count := func(q string) int {
		var n int
		require.NoError(t, pool.QueryRow(ctx, q).Scan(&n))
		return n
	}

	// An empty --email (an unset shell variable) is an error, never "all".
	_, err = parseRevokeTokens([]string{"--email", ""})
	assert.Error(t, err)
	_, err = parseRevokeTokens([]string{"a@x.test"})
	assert.Error(t, err, "a forgotten flag is not ignored")
	none, err := parseRevokeTokens(nil)
	require.NoError(t, err)
	assert.Nil(t, none)
	email, err := parseRevokeTokens([]string{"--email", " A@x.test "})
	require.NoError(t, err)
	require.NotNil(t, email)

	var out bytes.Buffer
	unknown := "siapa@x.test"
	require.Error(t, runRevokeTokens(ctx, pool, &out, &unknown))
	assert.Equal(t, 3, count(`SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL`))

	// One user, even a deactivated one.
	_, err = pool.Exec(ctx, `UPDATE users SET deactivated_at = now() WHERE id = $1`, a)
	require.NoError(t, err)
	require.NoError(t, runRevokeTokens(ctx, pool, &out, email))
	assert.Contains(t, out.String(), "2 API token(s) of a@x.test revoked")
	assert.Equal(t, 2, count(`SELECT count(*) FROM api_tokens WHERE revoke_reason = 'admin' AND revoked_by IS NULL`))
	assert.Equal(t, 1, count(`SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL`))

	out.Reset()
	require.NoError(t, runRevokeTokens(ctx, pool, &out, nil))
	assert.Contains(t, out.String(), "1 API token(s) revoked")
	assert.Zero(t, count(`SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL`))

	assert.Equal(t, 7, count(`SELECT event_seq::int FROM projects WHERE NOT is_system`), "the event seq is not advanced")
	assert.Equal(t, 1, count(`SELECT count(*) FROM sessions`), "sessions are not touched")
}

// A backup may bring back a webhook that was deleted because its URL leaked:
// after a restore all of them wait for an admin.
func TestAfterRestorePausesWebhooks(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	owner := insertUser(t, pool, "a@x.test")
	testutil.InsertAPIToken(t, pool, owner, testutil.TokenOpts{})
	var out bytes.Buffer
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	assert.Contains(t, out.String(), "no webhooks")

	_, err := pool.Exec(ctx, `WITH p AS (INSERT INTO projects (id, key, name, created_by, event_seq) VALUES (gen_random_uuid(), 'BIL', 'P', $1, 7) RETURNING id)
		INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT gen_random_uuid(), p.id, $1, 'https://x.example.com/RAHASIA', 'whsec_x', s, 5 FROM p, unnest(ARRAY['active','failing']) s`, owner)
	require.NoError(t, err)
	out.Reset()
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	s := out.String()
	assert.Contains(t, s, "2 webhook(s) paused")
	assert.Equal(t, 2, strings.Count(s, "BIL  x.example.com  a@x.test\n"), "each one, with its host and owner")
	assert.NotContains(t, s, "RAHASIA")
	// A rotation after the backup was undone, so the old secret signs again.
	assert.Contains(t, s, "check the URL and the owner")
	assert.Contains(t, s, "segera")
	assert.Less(t, strings.Index(s, "event seq of"), strings.Index(s, "webhook(s) paused"))
	assert.Less(t, strings.Index(s, "webhook(s) paused"), strings.Index(s, "active API token(s)"))
	var n int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM webhooks w JOIN projects p ON p.id = w.project_id
		WHERE w.state = 'paused' AND w.paused_reason = 'restore' AND w.last_seq = p.event_seq
		  AND w.gap_from_seq = 6 AND w.gap_to_seq = p.event_seq AND w.gap_reason = 'restore' AND NOT w.gap_notified`).Scan(&n))
	assert.Equal(t, 2, n)
}

// The seq jump and the pause stand or fall together: with the first alone, the
// api would start with active webhooks that jump over the gap.
func TestAfterRestoreIsAllOrNothing(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `WITH p AS (INSERT INTO projects (id, key, name, created_by, event_seq) VALUES (gen_random_uuid(), 'BIL', 'P', $1, 7) RETURNING id)
		INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT gen_random_uuid(), p.id, $1, 'https://x.example.com', 's', 'active', 5 FROM p`, insertUser(t, pool, "a@x.test"))
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$;
		CREATE TRIGGER refuse BEFORE UPDATE ON webhooks FOR EACH ROW EXECUTE FUNCTION refuse()`)
	require.NoError(t, err)

	var out bytes.Buffer
	err = runAfterRestore(ctx, pool, &out, false)
	require.ErrorContains(t, err, "disk full")
	assert.ErrorContains(t, err, "do not start the api")
	assert.Empty(t, out.String(), "nothing is reported as done")
	state := func() (seq, last int64, st string) {
		require.NoError(t, pool.QueryRow(ctx, `SELECT p.event_seq, w.last_seq, w.state FROM webhooks w JOIN projects p ON p.id = w.project_id`).Scan(&seq, &last, &st))
		return
	}
	seq, last, st := state()
	assert.Equal(t, []any{int64(7), int64(5), "active"}, []any{seq, last, st})

	_, err = pool.Exec(ctx, `DROP TRIGGER refuse ON webhooks`)
	require.NoError(t, err)
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	seq, last, st = state()
	assert.Equal(t, []any{int64(1_000_007), int64(1_000_007), "paused"}, []any{seq, last, st})
}

// The command runs before the migrations, so on a dump of an older version
// the tables of Fase 3 may not exist yet.
func TestAfterRestoreOnOlderDump(t *testing.T) {
	ctx := context.Background()
	for version, tokens := range map[uint]bool{23: false, 30: true} { // Fase 2; tokens without webhooks
		url := testutil.NewEmptyDBURL(t)
		require.NoError(t, db.MigrateTo(url, version))
		pool, err := db.Open(ctx, url)
		require.NoError(t, err)
		t.Cleanup(pool.Close)
		owner := insertUser(t, pool, "a@x.test")
		_, err = pool.Exec(ctx, `INSERT INTO projects (id, key, name, created_by, event_seq) VALUES (gen_random_uuid(), 'BIL', 'P', $1, 7)`, owner)
		require.NoError(t, err)
		// The project of the test, not the system project 0029 adds.
		const seqSQL = `SELECT event_seq FROM projects WHERE key = 'BIL'`
		if tokens {
			testutil.InsertAPIToken(t, pool, owner, testutil.TokenOpts{})
		}
		var out bytes.Buffer
		require.NoError(t, runAfterRestore(ctx, pool, &out, true), "version %d", version)
		var seq int64
		require.NoError(t, pool.QueryRow(ctx, seqSQL).Scan(&seq))
		assert.EqualValues(t, 1_000_007, seq)
		assert.Contains(t, out.String(), "this backup has no webhooks table")
		if tokens {
			assert.Contains(t, out.String(), "1 API token(s) revoked")
		} else {
			assert.Contains(t, out.String(), "this backup has no API tokens table")
		}
	}
}

// The operator commands that change access leave their rows in the audit log,
// in the transaction of the change; a dump too old to have the table still works
// (TestAfterRestoreOnOlderDump).
func TestOperatorCommandsAreAudited(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	a := insertUser(t, pool, "a@x.test")
	testutil.InsertAPIToken(t, pool, a, testutil.TokenOpts{})
	testutil.InsertAPIToken(t, pool, insertUser(t, pool, "b@x.test"), testutil.TokenOpts{})
	var out bytes.Buffer
	email := "a@x.test"
	require.NoError(t, runRevokeTokens(ctx, pool, &out, &email))
	require.NoError(t, runRevokeTokens(ctx, pool, &out, nil))
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))

	rows, err := pool.Query(ctx, `SELECT action, actor_label, actor_user_id IS NULL, data::text FROM audit_events ORDER BY at, id`)
	require.NoError(t, err)
	defer rows.Close()
	var got []string
	for rows.Next() {
		var action, label, data string
		var noUser bool
		require.NoError(t, rows.Scan(&action, &label, &noUser, &data))
		got = append(got, action)
		assert.Equal(t, "admin CLI", label)
		assert.True(t, noUser, "no user is the actor of a command run on the server")
		if action == "token.revoked_all" {
			assert.Contains(t, data, `"reason": "admin"`)
		}
	}
	assert.Equal(t, []string{"token.revoked_all", "token.revoked_all", "admin.after_restore"}, got)
}
