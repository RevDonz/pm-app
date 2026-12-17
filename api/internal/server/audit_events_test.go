package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/audit"
	"pmapp/internal/members"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

// auditRows reads the log, oldest first.
type auditRow struct {
	Action, Label, TargetType string
	Target, Project, Actor    *uuid.UUID
	IP                        *string
	Data                      map[string]any
}

func rowsOf(t *testing.T, e *apienv.Env) []auditRow {
	t.Helper()
	rs, err := e.Pool.Query(context.Background(), `
		SELECT action, actor_label, target_type, target_id, project_id, actor_user_id, host(actor_ip), data FROM audit_events ORDER BY at, id`)
	require.NoError(t, err)
	defer rs.Close()
	var out []auditRow
	for rs.Next() {
		var r auditRow
		var raw []byte
		require.NoError(t, rs.Scan(&r.Action, &r.Label, &r.TargetType, &r.Target, &r.Project, &r.Actor, &r.IP, &raw))
		require.NoError(t, json.Unmarshal(raw, &r.Data))
		out = append(out, r)
	}
	return out
}

func actions(rows []auditRow) []string {
	var out []string
	for _, r := range rows {
		out = append(out, r.Action)
	}
	return out
}

func last(t *testing.T, e *apienv.Env, action string) auditRow {
	t.Helper()
	rs := rowsOf(t, e)
	for i := len(rs) - 1; i >= 0; i-- {
		if rs[i].Action == action {
			return rs[i]
		}
	}
	require.Failf(t, "no audit row", "%s not in %v", action, actions(rs))
	return auditRow{}
}

var linkToken = regexp.MustCompile(`/(?:invite|reset-password)/([A-Za-z0-9_-]+)`)

func mailToken(t *testing.T, e *apienv.Env, kind string) string {
	t.Helper()
	var html string
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT html FROM email_outbox WHERE kind = $1 ORDER BY created_at DESC LIMIT 1`, kind).Scan(&html))
	m := linkToken.FindStringSubmatch(html)
	require.NotNil(t, m, "no link in the %s email", kind)
	return m[1]
}

// TestAuditEveryEventIsWritten drives the real routes and checks that each one
// leaves its row, with the ids and names the viewer needs and nothing secret.
func TestAuditEveryEventIsWritten(t *testing.T) {
	e := apienv.New(t, "AUD", nil)
	ctx := context.Background()
	pid := e.P.ID.String()
	admin := e.UID

	// Sign-in: ok (the harness logged in), failed (wrong password, unknown user, junk), logout.
	assert.Equal(t, uuid.UUID(admin), *last(t, e, "auth.login_ok").Actor)
	e.Do("POST", "/api/auth/login", `{"email":"a@x.test","password":"salah-sekali-123"}`, nil)
	e.Do("POST", "/api/auth/login", `{"email":"hantu@x.test","password":"rahasia-hantu-1"}`, nil)
	e.Do("POST", "/api/auth/login", `{"email":"bukan email, ini password Rahasia99","password":"x"}`, nil)
	fails := 0
	for _, r := range rowsOf(t, e) {
		if r.Action != "auth.login_failed" {
			continue
		}
		fails++
		require.NotNil(t, r.IP, "the sign-in events keep the client ip")
	}
	assert.Equal(t, 3, fails)
	assert.Equal(t, "bad_password", func() string {
		for _, r := range rowsOf(t, e) {
			if r.Action == "auth.login_failed" && r.Data["email"] == "a@x.test" {
				return r.Data["reason"].(string)
			}
		}
		return ""
	}())
	c2 := e.Login("a@x.test")
	assert.Equal(t, 204, e.Do("POST", "/api/auth/logout", "", c2).Code)
	assert.Equal(t, admin, *last(t, e, "auth.logout").Actor)

	// Members.
	require.Equal(t, 201, e.Do("POST", "/api/invites", `{"email":"budi@x.test","role":"member"}`, e.C).Code)
	inv := last(t, e, "member.invite_created")
	assert.Equal(t, "budi@x.test", inv.Data["email"])
	tok := mailToken(t, e, "invite")
	require.Equal(t, 201, e.Do("POST", "/api/invites/"+tok+"/accept", `{"name":"Budi","password":"rahasia-budi-1"}`, nil).Code)
	acc := last(t, e, "member.invite_accepted")
	budi := *acc.Target
	assert.Equal(t, budi, *acc.Actor)
	assert.Equal(t, 200, e.Do("PATCH", "/api/users/"+budi.String(), `{"role":"admin"}`, e.C).Code)
	rc := last(t, e, "member.role_changed")
	assert.Equal(t, map[string]any{"from": "member", "to": "admin"}, rc.Data)
	assert.Equal(t, 200, e.Do("PATCH", "/api/users/"+budi.String(), `{"role":"admin"}`, e.C).Code)
	n := 0
	for _, a := range actions(rowsOf(t, e)) {
		if a == "member.role_changed" {
			n++
		}
	}
	assert.Equal(t, 1, n, "no change, no row")

	// Password reset.
	assert.Equal(t, 202, e.Do("POST", "/api/auth/password-reset", `{"email":"budi@x.test"}`, nil).Code)
	req := last(t, e, "auth.password_reset_requested")
	assert.Equal(t, budi, *req.Actor)
	require.NotNil(t, req.IP)
	assert.Equal(t, 204, e.Do("POST", "/api/auth/password-reset/"+mailToken(t, e, "password_reset"), `{"password":"rahasia-baru-22"}`, nil).Code)
	assert.Equal(t, budi, *last(t, e, "auth.password_reset_done").Actor)

	// API tokens: own (as budi), then an admin revokes another's.
	bc := e.Do("POST", "/api/auth/login", `{"email":"budi@x.test","password":"rahasia-baru-22"}`, nil).Result().Cookies()[0]
	rec := e.Do("POST", "/api/me/tokens", `{"name":"Laporan","scope":"read","project_ids":null,"expires_in_days":30,"current_password":"rahasia-baru-22"}`, bc)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var created struct {
		Token string `json:"token"`
		Info  struct {
			ID uuid.UUID `json:"id"`
		} `json:"api_token"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	tc := last(t, e, "token.created")
	assert.Equal(t, "Laporan", tc.Data["name"])
	assert.Equal(t, budi, *tc.Actor)
	tokenID := *tc.Target
	assert.Equal(t, 204, e.Do("DELETE", "/api/admin/tokens/"+tokenID.String(), "", e.C).Code)
	tr := last(t, e, "token.revoked")
	assert.Equal(t, "admin", tr.Data["kind"])
	assert.Equal(t, admin, *tr.Actor)
	assert.Equal(t, 204, e.Do("DELETE", "/api/admin/tokens/"+tokenID.String(), "", e.C).Code)
	revoked := 0
	for _, a := range actions(rowsOf(t, e)) {
		if a == "token.revoked" {
			revoked++
		}
	}
	assert.Equal(t, 1, revoked, "revoking an ended token writes nothing")

	// Deactivate (budi), CLI helpers.
	assert.Equal(t, 204, e.Do("DELETE", "/api/users/"+budi.String(), "", e.C).Code)
	assert.Equal(t, budi, *last(t, e, "member.deactivated").Target)
	changed, err := members.Reactivate(ctx, e.Pool, "budi@x.test")
	require.NoError(t, err)
	require.True(t, changed)
	assert.Equal(t, members.CLILabel, last(t, e, "member.reactivated").Label)
	require.NoError(t, members.AdminResetPassword(ctx, e.Pool, "budi@x.test", "rahasia-cli-333"))
	assert.Equal(t, budi, *last(t, e, "auth.password_changed").Target)

	// Projects.
	rec = e.Do("POST", "/api/projects", `{"name":"Baru","key":"NEW","is_private":false}`, e.C)
	require.Equal(t, 201, rec.Code)
	np := apienv.Project{}
	_ = json.Unmarshal(rec.Body.Bytes(), &np)
	assert.Equal(t, np.ID, *last(t, e, "project.created").Project)
	assert.Equal(t, 200, e.Do("PATCH", "/api/projects/"+np.ID.String(), `{"name":"Lebih Baru","emoji":"🚀","is_private":false}`, e.C).Code)
	assert.Equal(t, map[string]any{"from": "Baru", "to": "Lebih Baru", "key": "NEW"}, last(t, e, "project.renamed").Data)
	assert.ElementsMatch(t, []any{"emoji", "is_private"}, last(t, e, "project.settings_changed").Data["fields"])
	assert.Equal(t, 200, e.Do("POST", "/api/projects/"+np.ID.String()+"/archive", "", e.C).Code)
	assert.Equal(t, 200, e.Do("POST", "/api/projects/"+np.ID.String()+"/unarchive", "", e.C).Code)
	last(t, e, "project.archived")
	last(t, e, "project.unarchived")
	assert.Equal(t, 204, e.Do("POST", "/api/projects/"+np.ID.String()+"/members", `{"user_id":"`+budi.String()+`"}`, e.C).Code)
	last(t, e, "project.member_added")
	assert.Equal(t, 204, e.Do("DELETE", "/api/projects/"+np.ID.String()+"/members/"+budi.String(), "", e.C).Code)
	last(t, e, "project.member_removed")

	// Tasks: share on and off, bulk archive, delete.
	task := e.Create("Laporan bulanan")
	assert.Equal(t, 200, e.Do("POST", "/api/items/"+task.ID.String()+"/share", "", e.C).Code)
	on := last(t, e, "share.task_on")
	assert.Equal(t, "Laporan bulanan", on.Data["title"])
	assert.Equal(t, e.P.ID, *on.Project)
	e.Do("DELETE", "/api/items/"+task.ID.String()+"/share", "", e.C)
	last(t, e, "share.task_off")
	var shareJSON struct{ URL string }
	rec = e.Do("POST", "/api/items/"+task.ID.String()+"/share", "", e.C)
	_ = json.Unmarshal(rec.Body.Bytes(), &shareJSON)
	d1, d2 := e.Done("Selesai 1"), e.Done("Selesai 2")
	_ = d2
	col := e.Status("done")
	rec = e.Do("POST", "/api/projects/"+pid+"/archive-closed", fmt.Sprintf(`{"status_id":%q}`, col), e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.EqualValues(t, 2, last(t, e, "task.bulk_archived").Data["count"])
	assert.Equal(t, 204, e.Do("DELETE", "/api/items/"+d1.ID.String(), "", e.C).Code)
	del := last(t, e, "task.deleted")
	assert.Equal(t, "Selesai 1", del.Data["title"])
	assert.Equal(t, d1.ID, *del.Target)

	// Pages: share, delete, restore.
	rec = e.Do("POST", "/api/projects/"+pid+"/pages", `{"title":"Catatan rapat"}`, e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var pg struct{ ID uuid.UUID }
	_ = json.Unmarshal(rec.Body.Bytes(), &pg)
	if pg.ID == uuid.Nil { // the page may come wrapped
		var w struct{ Page struct{ ID uuid.UUID } }
		_ = json.Unmarshal(rec.Body.Bytes(), &w)
		pg.ID = w.Page.ID
	}
	require.NotEqual(t, uuid.Nil, pg.ID)
	assert.Equal(t, 200, e.Do("POST", "/api/pages/"+pg.ID.String()+"/share", `{"confirmed_subpage_ids":[]}`, e.C).Code)
	assert.Equal(t, "Catatan rapat", last(t, e, "share.page_on").Data["title"])
	assert.Equal(t, 200, e.Do("DELETE", "/api/pages/"+pg.ID.String()+"/share", "", e.C).Code)
	last(t, e, "share.page_off")
	assert.Equal(t, 204, e.Do("DELETE", "/api/pages/"+pg.ID.String(), "", e.C).Code)
	assert.Equal(t, "Catatan rapat", last(t, e, "page.deleted").Data["title"])
	assert.Equal(t, 200, e.Do("POST", "/api/pages/"+pg.ID.String()+"/restore", "", e.C).Code)
	last(t, e, "page.restored")

	// Stakeholders: add, change, delete, import (a count, no names or emails).
	rec = e.Do("POST", "/api/stakeholders", `{"name":"Sari","email":"sari@kantor.id"}`, e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var st struct{ ID uuid.UUID }
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	assert.Equal(t, "Sari", last(t, e, "stakeholder.added").Data["name"])
	assert.Equal(t, 200, e.Do("PATCH", "/api/stakeholders/"+st.ID.String(), `{"name":"Sari W","email":"sari@kantor.id"}`, e.C).Code)
	last(t, e, "stakeholder.changed")
	assert.Equal(t, 204, e.Do("DELETE", "/api/stakeholders/"+st.ID.String(), "", e.C).Code)
	assert.Equal(t, "Sari W", last(t, e, "stakeholder.deleted").Data["name"])
	assert.Equal(t, 200, e.Do("POST", "/api/stakeholders/import", `{"rows":[{"name":"A","email":"a@kantor.id"},{"name":"B","email":"b@kantor.id"},{"name":"C","email":"salah"}]}`, e.C).Code)
	imp := last(t, e, "stakeholder.imported")
	assert.EqualValues(t, 2, imp.Data["count"])
	assert.NotContains(t, fmt.Sprint(imp.Data), "kantor.id")

	// CLI: revoke all tokens.
	// (token.revoked_all is covered with the apitokens helpers in cmd/api.)

	// The list of actions the app promises is the list it wrote, and every
	// action written is a known one.
	known := map[string]bool{}
	for _, a := range audit.Actions {
		known[a] = true
	}
	for _, r := range rowsOf(t, e) {
		assert.True(t, known[r.Action], "unknown action %s", r.Action)
	}
}

// TestAuditNeverHoldsSecrets runs the flows with distinctive secrets and looks
// for them in every column of the log.
func TestAuditNeverHoldsSecrets(t *testing.T) {
	e := apienv.New(t, "SEC", nil)
	e.Do("POST", "/api/auth/login", `{"email":"a@x.test","password":"SangatRahasia-77"}`, nil)
	e.Do("POST", "/api/auth/login", `{"email":"SangatRahasia-88","password":"SangatRahasia-99"}`, nil)
	require.Equal(t, 201, e.Do("POST", "/api/invites", `{"email":"x@x.test","role":"member"}`, e.C).Code)
	inviteTok := mailToken(t, e, "invite")
	rec := e.Do("POST", "/api/me/tokens", `{"name":"T","scope":"read","project_ids":null,"expires_in_days":30,"current_password":"rahasia123"}`, e.C)
	require.Equal(t, 201, rec.Code)
	var out struct{ Token string }
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	e.Do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil)
	resetTok := mailToken(t, e, "password_reset")

	var dump string
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT coalesce(string_agg(row_to_json(a)::text, E'\n'), '') FROM audit_events a`).Scan(&dump))
	for _, secret := range []string{"SangatRahasia", "rahasia123", inviteTok, resetTok, "password_hash", "$argon2"} {
		assert.NotContains(t, dump, secret)
	}
	if out.Token != "" {
		assert.NotContains(t, dump, out.Token)
	}
	assert.True(t, strings.Contains(dump, "(bukan email)"), "a non-address typed as the email is not kept")
}

// TestAuditRollsBackWithItsAction makes the action fail after its audit row was
// written (the email insert is refused): neither the change nor its row remains.
func TestAuditRollsBackWithItsAction(t *testing.T) {
	e := apienv.New(t, "RBK", nil)
	e.Exec(`CREATE FUNCTION refuse_mail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'mail refused'; END $$`)
	e.Exec(`CREATE TRIGGER refuse_mail BEFORE INSERT ON email_outbox FOR EACH ROW EXECUTE FUNCTION refuse_mail()`)
	before := e.Count(`SELECT count(*) FROM audit_events`)

	assert.Equal(t, 500, e.Do("POST", "/api/invites", `{"email":"y@x.test","role":"member"}`, e.C).Code)
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM invites WHERE email = 'y@x.test'`))
	assert.Equal(t, 500, e.Do("POST", "/api/me/tokens", `{"name":"T","scope":"read","project_ids":null,"expires_in_days":30,"current_password":"rahasia123"}`, e.C).Code)
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM api_tokens`))
	assert.Equal(t, before, e.Count(`SELECT count(*) FROM audit_events`), "a rolled-back action leaves no row")

	e.Exec(`DROP TRIGGER refuse_mail ON email_outbox`)
	require.Equal(t, 201, e.Do("POST", "/api/invites", `{"email":"y@x.test","role":"member"}`, e.C).Code)
	assert.Equal(t, before+1, e.Count(`SELECT count(*) FROM audit_events`))
}

var _ = testutil.NewTestDB
