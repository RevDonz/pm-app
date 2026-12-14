package apitokens_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/apitokens"
	"pmapp/internal/members"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/token"
)

const pw = "rahasia123"

// api: admin (e.C, e.UID) owns public BIL (e.P), public OPS and private PRV;
// Budi is a member who sees BIL and OPS.
type api struct {
	*apienv.Env
	OPS, Priv apienv.Project
	Budi      uuid.UUID
	BC        *http.Cookie
}

func newAPI(t *testing.T, now func() time.Time) *api {
	t.Helper()
	e := apienv.New(t, "BIL", now)
	a := &api{Env: e}
	a.OPS = e.Project(e.C, "OPS", false)
	a.Priv = e.Project(e.C, "PRV", true)
	a.Budi = e.User("budi@x.test", "Budi", "member")
	a.BC = e.Login("budi@x.test")
	return a
}

// body is a valid create body with overrides (a nil value removes the key).
func body(over map[string]any) string {
	m := map[string]any{"name": "Laporan", "scope": "read", "project_ids": nil, "expires_in_days": 90, "current_password": pw}
	for k, v := range over {
		if v == "-" {
			delete(m, k)
			continue
		}
		m[k] = v
	}
	b, _ := json.Marshal(m)
	return string(b)
}

func (a *api) create(c *http.Cookie, over map[string]any) *httptest.ResponseRecorder {
	return a.Do("POST", "/api/me/tokens", body(over), c)
}

type dto struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Prefix      string    `json:"prefix"`
	Scope       string    `json:"scope"`
	AllProjects bool      `json:"all_projects"`
	Projects    []struct {
		ID        uuid.UUID
		Key, Name string
	} `json:"projects"`
	ExpiresAt    time.Time  `json:"expires_at"`
	ExpiresOn    string     `json:"expires_on"`
	RevokedAt    *time.Time `json:"revoked_at"`
	RevokeReason *string    `json:"revoke_reason"`
	Active       bool       `json:"active"`
}

type created struct {
	Token  dto    `json:"token"`
	Secret string `json:"secret"`
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &v), rec.Body.String())
	return v
}

func (a *api) mustCreate(c *http.Cookie, over map[string]any) created {
	a.T.Helper()
	rec := a.create(c, over)
	require.Equal(a.T, http.StatusCreated, rec.Code, rec.Body.String())
	return decode[created](a.T, rec)
}

func (a *api) wantErr(rec *httptest.ResponseRecorder, status int, code, msg string) {
	a.T.Helper()
	require.Equal(a.T, status, rec.Code, rec.Body.String())
	got := apienv.ErrOf(a.T, rec)
	assert.Equal(a.T, code, got.Code)
	if msg != "" {
		assert.Equal(a.T, msg, got.Message)
	}
}

// waitBlocked waits until n connections of this database wait for a lock.
func (a *api) waitBlocked(n int) {
	a.T.Helper()
	require.Eventually(a.T, func() bool {
		return a.Count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) >= n
	}, 10*time.Second, 10*time.Millisecond)
}

func TestCreateTokenRequiresPassword(t *testing.T) {
	a := newAPI(t, nil)
	a.wantErr(a.create(a.BC, map[string]any{"current_password": "-"}), 403, "wrong_password", "Password salah.")
	for i := 2; i <= 10; i++ {
		a.wantErr(a.create(a.BC, map[string]any{"current_password": "salah-sekali"}), 403, "wrong_password", "Password salah.")
	}
	rec := a.create(a.BC, nil) // the 11th try, even with the right password
	a.wantErr(rec, 429, "rate_limited", "")
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	assert.Zero(t, a.Count(`SELECT count(*) FROM api_tokens`))
	// per user: another user is not limited
	a.mustCreate(a.C, nil)
}

func TestCreateTokenValidation(t *testing.T) {
	a := newAPI(t, nil)
	name := "Nama token 1–60 karakter."
	for _, n := range []string{"", "   ", strings.Repeat("é", 61), "a\x00b"} {
		a.wantErr(a.create(a.BC, map[string]any{"name": n}), 422, "invalid_token_name", name)
	}
	projects := "Pilih proyek yang bisa Anda lihat."
	a.wantErr(a.create(a.BC, map[string]any{"project_ids": []uuid.UUID{a.Priv.ID}}), 422, "invalid_projects", projects)
	hidden := a.create(a.BC, map[string]any{"project_ids": []uuid.UUID{a.P.ID, a.Priv.ID}})
	missing := a.create(a.BC, map[string]any{"project_ids": []uuid.UUID{a.P.ID, uuid.Must(uuid.NewV7())}})
	a.wantErr(hidden, 422, "invalid_projects", projects)
	assert.Equal(t, missing.Body.String(), hidden.Body.String(), "hidden and missing projects answer alike")
	a.wantErr(a.create(a.BC, map[string]any{"project_ids": []uuid.UUID{}}), 422, "invalid_projects", projects)
	a.wantErr(a.create(a.BC, map[string]any{"project_ids": "-"}), 422, "invalid_projects", projects) // absent is never "all"
	for _, d := range []int{0, 60, 366, -30} {
		a.wantErr(a.create(a.BC, map[string]any{"expires_in_days": d}), 422, "invalid_expiry", "")
	}
	a.wantErr(a.create(a.BC, map[string]any{"scope": "admin"}), 422, "invalid_scope", "")
	assert.Zero(t, a.Count(`SELECT count(*) FROM api_tokens`))
	assert.Zero(t, a.Count(`SELECT count(*) FROM email_outbox`))

	ok := a.mustCreate(a.BC, map[string]any{"name": "  " + strings.Repeat("é", 60) + " "})
	assert.Equal(t, strings.Repeat("é", 60), ok.Token.Name)
}

func TestCreateTokenReturnsSecretOnce(t *testing.T) {
	a := newAPI(t, nil)
	rec := a.create(a.BC, map[string]any{"scope": "write", "project_ids": []uuid.UUID{a.OPS.ID, a.P.ID, a.OPS.ID}})
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	got := decode[created](t, rec)
	assert.Regexp(t, regexp.MustCompile(`^pm_[A-Za-z0-9_-]{43}[A-Za-z0-9]{6}$`), got.Secret)
	assert.Equal(t, got.Secret[:9], got.Token.Prefix)
	assert.True(t, got.Token.Active)
	require.Len(t, got.Token.Projects, 2)
	assert.Equal(t, []string{"BIL", "OPS"}, []string{got.Token.Projects[0].Key, got.Token.Projects[1].Key})

	var hash, fp []byte
	var pwHash string
	require.NoError(t, a.Pool.QueryRow(context.Background(), `SELECT t.token_hash, t.pw_fingerprint, u.password_hash
		FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = $1`, got.Token.ID).Scan(&hash, &fp, &pwHash))
	assert.Equal(t, token.Hash(got.Secret), hash)
	assert.Equal(t, apitokens.Fingerprint(pwHash), fp)

	// The token works, within its projects.
	use := a.DoToken("GET", "/api/projects", "", got.Secret)
	require.Equal(t, http.StatusOK, use.Code, use.Body.String())
	assert.Len(t, decode[[]map[string]any](t, use), 2)

	list := a.Do("GET", "/api/me/tokens", "", a.BC)
	require.Equal(t, 200, list.Code)
	admin := a.Do("GET", "/api/admin/tokens", "", a.C)
	require.Equal(t, 200, admin.Code)
	for _, s := range []string{list.Body.String(), admin.Body.String()} {
		assert.Contains(t, s, got.Token.ID.String())
		assert.NotContains(t, s, got.Secret)
		assert.NotContains(t, s, got.Secret[9:])
	}
}

func TestTwentyActiveTokensMax(t *testing.T) {
	a := newAPI(t, nil)
	seed := func(n int) []string {
		var out []string
		for range n {
			out = append(out, testutil.InsertAPIToken(t, a.Pool, a.Budi, testutil.TokenOpts{}))
		}
		return out
	}
	for _, raw := range seed(3) {
		a.Exec(`UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`, token.Hash(raw))
	}
	for _, raw := range seed(2) {
		a.Exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(raw))
	}
	live := seed(19)
	a.mustCreate(a.BC, nil) // the 20th active: expired and revoked ones do not count
	a.wantErr(a.create(a.BC, nil), 409, "too_many_tokens", "Maksimal 20 token aktif per akun. Cabut token yang tidak dipakai.")
	a.mustCreate(a.C, nil) // per user

	// Two creates race for the last place. The first is held after its INSERT
	// (at the notice email), so without the per-user lock the second would
	// count 19 as well.
	a.Exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(live[0]))
	tx, err := a.Pool.Begin(context.Background())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(context.Background()) }()
	_, err = tx.Exec(context.Background(), `LOCK TABLE email_outbox IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := range codes {
		wg.Go(func() { codes[i] = a.create(a.BC, nil).Code })
	}
	a.waitBlocked(2)
	require.NoError(t, tx.Commit(context.Background()))
	wg.Wait()
	slices.Sort(codes)
	assert.Equal(t, []int{201, 409}, codes)
	assert.Equal(t, 20, a.Count(`SELECT count(*) FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`, a.Budi))
}

func TestTokenExpiryIsEndOfWIBDay(t *testing.T) {
	// 03:00 WIB on 13 December.
	a := newAPI(t, func() time.Time { return time.Date(2026, 12, 12, 20, 0, 0, 0, time.UTC) })
	for days, want := range map[int]string{30: "2027-01-12", 90: "2027-03-13", 365: "2027-12-13"} {
		got := a.mustCreate(a.BC, map[string]any{"expires_in_days": days}).Token
		assert.Equal(t, want, got.ExpiresOn, "%d days", days)
		assert.Equal(t, want+"T17:00:00Z", got.ExpiresAt.UTC().Format(time.RFC3339), "%d days", days)
	}
}

func TestCreateTokenEmailsOwner(t *testing.T) {
	a := newAPI(t, func() time.Time { return time.Date(2026, 12, 12, 20, 0, 0, 0, time.UTC) })
	a.Exec(`UPDATE users SET email_notify_kinds = '{}' WHERE id = $1`, a.Budi)
	got := a.mustCreate(a.BC, map[string]any{"name": "Rekap <b>", "project_ids": []uuid.UUID{a.OPS.ID, a.P.ID}})
	var to, key, text, html string
	require.NoError(t, a.Pool.QueryRow(context.Background(),
		`SELECT to_email::text, dedupe_key, text, html FROM email_outbox WHERE kind = 'api_token_created'`).Scan(&to, &key, &text, &html))
	assert.Equal(t, "budi@x.test", to)
	assert.Equal(t, "api_token_created:"+got.Token.ID.String(), key)
	assert.Contains(t, text, "Token API baru dibuat untuk akun Anda: Rekap <b>, Baca saja, BIL, OPS, dari IP 192.0.2.1 pada 13 Des 2026, 03.00 WIB. "+
		"Bila bukan Anda, cabut token di Pengaturan dan reset password.")
	assert.Contains(t, html, "Rekap &lt;b&gt;")
	assert.NotContains(t, text+html, got.Secret)
	assert.NotContains(t, text+html, got.Secret[9:])

	a.mustCreate(a.BC, map[string]any{"scope": "write"})
	assert.Equal(t, 1, a.Count(`SELECT count(*) FROM email_outbox WHERE text LIKE '%Laporan, Baca dan tulis, Semua proyek, dari IP%'`))
}

// The fingerprint and the INSERT use the hash that was verified: a password
// change or a deactivation that commits between the check and the insert
// leaves no token behind (controller ruling, AppSec T4 note).
func TestCreateTokenRacesPasswordChange(t *testing.T) {
	for name, change := range map[string]string{
		"password changed": `UPDATE users SET password_hash = 'lain' WHERE id = $1`,
		"deactivated":      `UPDATE users SET deactivated_at = now() WHERE id = $1`,
	} {
		t.Run(name, func(t *testing.T) {
			a := newAPI(t, nil)
			ctx := context.Background()
			tx, err := a.Pool.Begin(ctx)
			require.NoError(t, err)
			defer func() { _ = tx.Rollback(ctx) }()
			_, err = tx.Exec(ctx, change, a.Budi)
			require.NoError(t, err)

			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- a.create(a.BC, nil) }() // verifies the old, still committed hash
			a.waitBlocked(1)                            // the insert waits for the change
			require.NoError(t, tx.Commit(ctx))
			a.wantErr(<-done, 403, "wrong_password", "Password salah.")
			assert.Zero(t, a.Count(`SELECT count(*) FROM api_tokens`))
			assert.Zero(t, a.Count(`SELECT count(*) FROM email_outbox`))
		})
	}
}

func TestRevokeOwnAndAdmin(t *testing.T) {
	a := newAPI(t, nil)
	mine := a.mustCreate(a.BC, nil)
	theirs := a.mustCreate(a.C, nil)
	del := func(path string, c *http.Cookie) *httptest.ResponseRecorder { return a.Do("DELETE", path, "", c) }
	reason := func(id uuid.UUID) (r string, by *uuid.UUID) {
		require.NoError(t, a.Pool.QueryRow(context.Background(),
			`SELECT COALESCE(revoke_reason, ''), revoked_by FROM api_tokens WHERE id = $1`, id).Scan(&r, &by))
		return r, by
	}

	notFound := del("/api/me/tokens/"+theirs.Token.ID.String(), a.BC)
	a.wantErr(notFound, 404, "token_not_found", "Token tidak ditemukan.")
	assert.Equal(t, del("/api/me/tokens/"+uuid.Must(uuid.NewV7()).String(), a.BC).Body.String(), notFound.Body.String())
	a.wantErr(del("/api/me/tokens/bukan-uuid", a.BC), 404, "token_not_found", "")
	require.Equal(t, 200, a.DoToken("GET", "/api/projects", "", theirs.Secret).Code, "another user's token is untouched")

	require.Equal(t, 200, a.DoToken("GET", "/api/projects", "", mine.Secret).Code)
	require.Equal(t, 204, del("/api/me/tokens/"+mine.Token.ID.String(), a.BC).Code)
	assert.Equal(t, 401, a.DoToken("GET", "/api/projects", "", mine.Secret).Code, "revocation is immediate")
	assert.Equal(t, 204, del("/api/me/tokens/"+mine.Token.ID.String(), a.BC).Code, "idempotent")
	r, _ := reason(mine.Token.ID)
	assert.Equal(t, "user", r)

	// Admin.
	second := a.mustCreate(a.BC, nil)
	path := "/api/admin/tokens/" + second.Token.ID.String()
	a.wantErr(del(path, a.BC), 403, "forbidden", "")
	a.wantErr(a.Do("GET", "/api/admin/tokens", "", a.BC), 403, "forbidden", "")
	require.Equal(t, 204, del(path, a.C).Code)
	r, by := reason(second.Token.ID)
	assert.Equal(t, "admin", r)
	require.NotNil(t, by)
	assert.Equal(t, a.UID, *by)
	assert.Equal(t, 401, a.DoToken("GET", "/api/projects", "", second.Secret).Code)
	assert.Equal(t, 204, del(path, a.C).Code)
	require.Equal(t, 204, del("/api/admin/tokens/"+mine.Token.ID.String(), a.C).Code)
	r, _ = reason(mine.Token.ID)
	assert.Equal(t, "user", r, "an earlier revocation keeps its reason")
	a.wantErr(del("/api/admin/tokens/"+uuid.Must(uuid.NewV7()).String(), a.C), 404, "token_not_found", "")

	// Tokens cannot manage tokens, even a write token of an admin.
	for _, c := range []struct{ m, p string }{{"GET", "/api/me/tokens"}, {"POST", "/api/me/tokens"}, {"DELETE", path}, {"GET", "/api/admin/tokens"}} {
		raw := testutil.InsertAPIToken(t, a.Pool, a.UID, testutil.TokenOpts{})
		a.wantErr(a.DoToken(c.m, c.p, body(nil), raw), 403, "token_not_allowed", "")
	}
}

func TestTokenHousekeeping(t *testing.T) {
	a := newAPI(t, nil)
	now := time.Now()
	insert := func(set string, at time.Time) uuid.UUID {
		raw := testutil.InsertAPIToken(t, a.Pool, a.Budi, testutil.TokenOpts{ProjectIDs: []uuid.UUID{a.P.ID}})
		var id uuid.UUID
		require.NoError(t, a.Pool.QueryRow(context.Background(), `UPDATE api_tokens SET last_used_ip = '192.0.2.9', created_ip = '192.0.2.9', `+set+
			` WHERE token_hash = $1 RETURNING id`, token.Hash(raw), at).Scan(&id))
		return id
	}
	const revoked, expired = `revoked_at = $2, revoke_reason = 'user'`, `expires_at = $2`
	day := 24 * time.Hour
	gone := []uuid.UUID{insert(revoked, now.Add(-31*day)), insert(expired, now.Add(-31*day))}
	kept := []uuid.UUID{insert(revoked, now.Add(-29*day)), insert(expired, now.Add(-29*day)), insert(expired, now.Add(day))}

	n, err := apitokens.Housekeep(context.Background(), a.Pool, now)
	require.NoError(t, err)
	assert.EqualValues(t, 2, n)
	assert.Zero(t, a.Count(`SELECT count(*) FROM api_tokens WHERE id = ANY($1)`, gone))
	assert.Equal(t, 3, a.Count(`SELECT count(*) FROM api_tokens WHERE id = ANY($1)`, kept))
	assert.Equal(t, 3, a.Count(`SELECT count(*) FROM api_token_projects`), "project rows go with their token")
}

func keysOf(t *testing.T, v any) []string {
	t.Helper()
	m, ok := v.(map[string]any)
	require.True(t, ok)
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	slices.Sort(ks)
	return ks
}

func TestListTokensShape(t *testing.T) {
	a := newAPI(t, nil)
	got := a.mustCreate(a.BC, map[string]any{"project_ids": []uuid.UUID{a.P.ID}})
	old := func(set string) {
		raw := testutil.InsertAPIToken(t, a.Pool, a.Budi, testutil.TokenOpts{})
		a.Exec(`UPDATE api_tokens SET `+set+` WHERE token_hash = $1`, token.Hash(raw))
	}
	old(`revoked_at = now() - interval '29 days', revoke_reason = 'password'`)
	old(`expires_at = now() - interval '29 days'`)
	old(`revoked_at = now() - interval '31 days', revoke_reason = 'user'`)
	old(`expires_at = now() - interval '31 days'`)

	tokenKeys := []string{"active", "all_projects", "created_at", "expires_at", "expires_on", "id", "last_used_at", "name",
		"prefix", "projects", "revoke_reason", "revoked_at", "scope"}
	rec := a.Do("GET", "/api/me/tokens", "", a.BC)
	require.Equal(t, 200, rec.Code)
	list := decode[map[string]any](t, rec)
	assert.Equal(t, []string{"active_count", "max", "tokens"}, keysOf(t, list))
	assert.EqualValues(t, 1, list["active_count"])
	assert.EqualValues(t, 20, list["max"])
	tokens := list["tokens"].([]any)
	require.Len(t, tokens, 3, "active and inactive of the last 30 days")
	for _, tk := range tokens {
		assert.Equal(t, tokenKeys, keysOf(t, tk))
		assert.NotNil(t, tk.(map[string]any)["projects"], "never null")
	}
	assert.Equal(t, tokenKeys, keysOf(t, decode[map[string]any](t, a.create(a.BC, nil))["token"]))

	admin := a.Do("GET", "/api/admin/tokens", "", a.C)
	require.Equal(t, 200, admin.Code)
	al := decode[map[string]any](t, admin)
	assert.Equal(t, []string{"tokens"}, keysOf(t, al))
	rows := al["tokens"].([]any)
	require.Len(t, rows, 2, "active tokens only")
	adminKeys := append(slices.Clone(tokenKeys), "user", "last_used_ip")
	slices.Sort(adminKeys)
	for _, tk := range rows {
		assert.Equal(t, adminKeys, keysOf(t, tk))
		assert.Equal(t, map[string]any{"id": a.Budi.String(), "name": "Budi", "email": "budi@x.test"}, tk.(map[string]any)["user"])
	}

	// No response ever carries the stored hashes, under any name or encoding.
	var hash, fp []byte
	require.NoError(t, a.Pool.QueryRow(context.Background(), `SELECT token_hash, pw_fingerprint FROM api_tokens WHERE id = $1`, got.Token.ID).Scan(&hash, &fp))
	for _, s := range []string{rec.Body.String(), admin.Body.String()} {
		for _, bad := range []string{"token_hash", "fingerprint", fmt.Sprintf("%x", hash), fmt.Sprintf("%x", fp)} {
			assert.NotContains(t, s, bad)
		}
		for _, b := range [][]byte{hash, fp} {
			enc, _ := json.Marshal(b)
			assert.NotContains(t, s, strings.Trim(string(enc), `"`))
		}
	}
	// An empty list is [], not null.
	a.User("kosong@x.test", "Kosong", "member")
	empty := a.Do("GET", "/api/me/tokens", "", a.Login("kosong@x.test"))
	assert.JSONEq(t, `{"tokens":[],"active_count":0,"max":20}`, empty.Body.String())
}

// A private project is never named to someone who cannot see it, not even to
// an admin, nor to the owner after losing access.
func TestTokenListsHidePrivateProjects(t *testing.T) {
	a := newAPI(t, nil)
	a.User("adm2@x.test", "Admin Dua", "admin")
	c2 := a.Login("adm2@x.test")
	a.Exec(`UPDATE projects SET name = 'Akuisisi Rahasia' WHERE id = $1`, a.Priv.ID)
	a.Exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, a.Priv.ID, a.Budi)
	a.mustCreate(a.BC, map[string]any{"project_ids": []uuid.UUID{a.P.ID, a.Priv.ID}})

	assert.Contains(t, a.Do("GET", "/api/me/tokens", "", a.BC).Body.String(), "Akuisisi Rahasia")
	assert.Contains(t, a.Do("GET", "/api/admin/tokens", "", a.C).Body.String(), "Akuisisi Rahasia", "this admin is a member")
	hidden := a.Do("GET", "/api/admin/tokens", "", c2).Body.String()
	assert.NotContains(t, hidden, "Akuisisi Rahasia")
	assert.NotContains(t, hidden, `"PRV"`)
	assert.Contains(t, hidden, `"projects":[{"id":"`+a.P.ID.String()+`","key":"BIL","name":"Proyek BIL"},{"id":null,"key":"Privat","name":"Proyek privat"}]`,
		"its presence is shown, without its id")
	assert.NotContains(t, hidden, a.Priv.ID.String())
	a.Exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, a.Priv.ID, a.Budi)
	mine := a.Do("GET", "/api/me/tokens", "", a.BC).Body.String()
	assert.NotContains(t, mine, "Akuisisi Rahasia")
	assert.NotContains(t, mine, a.Priv.ID.String())

	// Hidden projects come last whatever their key, so their place in the
	// list says nothing about it.
	first := a.Project(a.C, "AAA", true)
	a.Exec(`INSERT INTO api_token_projects (token_id, project_id) SELECT id, $1 FROM api_tokens`, first.ID)
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"owner": a.Do("GET", "/api/me/tokens", "", a.BC), "admin": a.Do("GET", "/api/admin/tokens", "", c2),
	} {
		ps := decode[struct {
			Tokens []struct {
				Projects []struct {
					ID  *uuid.UUID
					Key string
				}
			}
		}](t, rec).Tokens[0].Projects
		require.Len(t, ps, 3, name)
		assert.Equal(t, []string{"BIL", "Privat", "Privat"}, []string{ps[0].Key, ps[1].Key, ps[2].Key}, name)
		assert.Nil(t, ps[1].ID, name)
		assert.Nil(t, ps[2].ID, name)
		assert.NotContains(t, rec.Body.String(), first.ID.String(), name)
	}
}

// Names go into emails and an admin table: characters that are invisible or
// reorder and break lines are refused; ZWJ stays, emoji sequences need it.
func TestTokenNameCharacters(t *testing.T) {
	a := newAPI(t, nil)
	for what, n := range map[string]string{
		"control": "a\tb", "bidi override": "a\u202eb", "zero-width space": "a\u200bb", "BOM": "a\ufeffb",
		"soft hyphen": "a\u00adb", "bidi isolate": "a\u2066b", "line separator": "a\u2028b", "paragraph separator": "a\u2029b",
	} {
		rec := a.create(a.BC, map[string]any{"name": n})
		assert.Equal(t, 422, rec.Code, what)
		assert.Equal(t, "invalid_token_name", apienv.ErrOf(t, rec).Code, what)
	}
	for _, n := range []string{"Tim 👩\u200d💻 laporan", "Café – día 1", "日本語"} {
		assert.Equal(t, n, a.mustCreate(a.BC, map[string]any{"name": n}).Token.Name)
	}
}

// The other order: a reset that starts while a token is being inserted waits
// for it, and then revokes it.
func TestPasswordResetRevokesTokenBeingCreated(t *testing.T) {
	a := newAPI(t, nil)
	ctx := context.Background()
	// Hold creation after its INSERT, at the notice email.
	tx, err := a.Pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `LOCK TABLE email_outbox IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)
	made := make(chan *httptest.ResponseRecorder, 1)
	go func() { made <- a.create(a.BC, nil) }()
	a.waitBlocked(1)
	reset := make(chan error, 1)
	go func() { reset <- members.AdminResetPassword(ctx, a.Pool, "budi@x.test", "rahasia456") }()
	a.waitBlocked(2)
	require.NoError(t, tx.Commit(ctx))

	rec := <-made
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	require.NoError(t, <-reset)
	got := decode[created](t, rec)
	assert.Equal(t, 1, a.Count(`SELECT count(*) FROM api_tokens WHERE id = $1 AND revoke_reason = 'password'`, got.Token.ID))
	assert.Equal(t, http.StatusUnauthorized, a.DoToken("GET", "/api/projects", "", got.Secret).Code)
}
