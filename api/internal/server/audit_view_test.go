package server_test

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auditview"
	"pmapp/internal/mail"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

var auditPaths = []string{
	"/api/admin/audit/events", "/api/admin/audit/emails",
	"/api/admin/audit/events.csv", "/api/admin/audit/emails.csv", "/api/admin/audit/groups",
}

type eventsPage struct {
	Events []struct {
		ID, Actor, Action, Label, Detail, Source string
		Target                                   struct {
			Type, ID, Label string
			ProjectKey      string `json:"project_key"`
			ItemKey         string `json:"item_key"`
			Live            bool
		}
	}
	NextCursor *string `json:"next_cursor"`
}

func getEvents(t *testing.T, e *apienv.Env, q string) eventsPage {
	t.Helper()
	rec := e.Do("GET", "/api/admin/audit/events"+q, "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var p eventsPage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

// Who may read the log: an admin with a session, nobody else.
func TestAuditViewerPermissionMatrix(t *testing.T) {
	e := apienv.New(t, "AVM", nil)
	member := e.User("m@x.test", "Member", "member")
	mc := e.Login("m@x.test")
	adminToken := testutil.InsertAPIToken(t, e.Pool, e.UID, testutil.TokenOpts{Scope: "read"})
	memberToken := testutil.InsertAPIToken(t, e.Pool, member, testutil.TokenOpts{Scope: "read"})
	for _, p := range auditPaths {
		t.Run(p, func(t *testing.T) {
			admin := e.Do("GET", p, "", e.C)
			assert.Equal(t, 200, admin.Code, admin.Body.String())
			assert.Equal(t, "no-store", admin.Header().Get("Cache-Control"))
			for name, rec := range map[string]int{
				"anonymous":    e.Do("GET", p, "", nil).Code,
				"member":       e.Do("GET", p, "", mc).Code,
				"admin token":  e.DoToken("GET", p, "", adminToken).Code,
				"member token": e.DoToken("GET", p, "", memberToken).Code,
			} {
				assert.Contains(t, []int{401, 403}, rec, name)
			}
			// A token is refused even when it comes with an admin's session cookie.
			both := e.DoToken("GET", p, "", adminToken, "Cookie", e.C.Name+"="+e.C.Value)
			assert.Contains(t, []int{401, 403}, both.Code)
			assert.Equal(t, "no-store", e.Do("GET", p, "", mc).Header().Get("Cache-Control"), "errors are not cached either")
		})
	}
	// Not through MCP either: the tool table has no such route.
	assert.Equal(t, 404, e.Do("GET", "/mcp/api/admin/audit/events", "", e.C).Code)
}

func TestAuditViewerEventsUnionFiltersAndCursor(t *testing.T) {
	e := apienv.New(t, "AVE", nil)
	task := e.Create("Task untuk riwayat")
	e.Move(task.ID, e.Status("done"), nil)
	budi := e.User("budi@x.test", "Budi", "member")
	e.Do("DELETE", "/api/users/"+budi.String(), "", e.C)
	e.Do("POST", "/api/auth/login", `{"email":"a@x.test","password":"salah"}`, nil)

	all := getEvents(t, e, "?limit=100")
	srcs := map[string]int{}
	for _, ev := range all.Events {
		srcs[ev.Source]++
		assert.NotEmpty(t, ev.Label)
		assert.NotEmpty(t, ev.Actor)
	}
	assert.Positive(t, srcs["audit"])
	assert.Positive(t, srcs["task"], "task activities are in the same list")

	// Indonesian labels, a link target with the project and item key.
	var found bool
	for _, ev := range all.Events {
		if ev.Action == "task.created" {
			found = true
			assert.Equal(t, "Task dibuat", ev.Label)
			assert.Equal(t, task.Key, ev.Target.ItemKey)
			assert.Equal(t, "AVE", ev.Target.ProjectKey)
			assert.True(t, ev.Target.Live)
			assert.Equal(t, "Task untuk riwayat", ev.Target.Label)
		}
	}
	assert.True(t, found)

	// Filters.
	byGroup := getEvents(t, e, "?group=auth")
	require.NotEmpty(t, byGroup.Events)
	for _, ev := range byGroup.Events {
		assert.True(t, strings.HasPrefix(ev.Action, "auth."), ev.Action)
	}
	onlyTask := getEvents(t, e, "?group=task")
	for _, ev := range onlyTask.Events {
		assert.True(t, strings.HasPrefix(ev.Action, "task."), ev.Action)
	}
	byUser := getEvents(t, e, "?user="+budi.String())
	assert.Empty(t, byUser.Events, "budi did nothing himself")
	byAdmin := getEvents(t, e, "?user="+e.UID.String()+"&group=member")
	require.Len(t, byAdmin.Events, 1)
	assert.Equal(t, "Pengguna dinonaktifkan", byAdmin.Events[0].Label)
	assert.Empty(t, getEvents(t, e, "?q=Pengguna+dinonaktifkan&group=auth").Events)
	assert.Len(t, getEvents(t, e, "?q=dinonaktifkan").Events, 1)
	assert.NotEmpty(t, getEvents(t, e, "?q=riwayat").Events, "the task title finds its activities")
	assert.NotEmpty(t, getEvents(t, e, "?q=a@x.test&group=auth").Events, "the attempted email is in the data")
	assert.Empty(t, getEvents(t, e, "?q=%25").Events, "a percent sign is literal")
	today := time.Now().In(time.FixedZone("WIB", 7*3600)).Format("2006-01-02")
	assert.NotEmpty(t, getEvents(t, e, "?from="+today+"&to="+today).Events)
	assert.Empty(t, getEvents(t, e, "?to=2020-01-01").Events)
	for _, bad := range []string{"?from=kemarin", "?group=zzz", "?limit=0", "?limit=101", "?user=x", "?cursor=@@@", "?status=zzz"} {
		assert.Equal(t, 422, e.Do("GET", "/api/admin/audit/events"+bad, "", e.C).Code, bad)
	}

	// Cursor pagination: pages of 3 cover everything once, in order.
	var seen []string
	cur := ""
	for range 100 {
		p := getEvents(t, e, "?limit=3&cursor="+cur)
		for _, ev := range p.Events {
			seen = append(seen, ev.ID)
		}
		if p.NextCursor == nil {
			break
		}
		cur = *p.NextCursor
	}
	for _, ev := range all.Events {
		assert.Contains(t, seen, ev.ID)
	}
	assert.Equal(t, len(seen), len(map[string]bool(func() map[string]bool {
		m := map[string]bool{}
		for _, s := range seen {
			m[s] = true
		}
		return m
	}())), "no row twice")
}

// The viewer's own use is logged, at most once per session and minute.
func TestAuditViewerAccessIsLogged(t *testing.T) {
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	clock := &now
	e := apienv.New(t, "AVL", func() time.Time { return *clock })
	count := func(action string) int {
		return e.Count(`SELECT count(*) FROM audit_events WHERE action = $1`, action)
	}
	for range 5 {
		require.Equal(t, 200, e.Do("GET", "/api/admin/audit/events", "", e.C).Code)
	}
	assert.Equal(t, 1, count("audit.viewed"), "five views in one minute are one row")
	require.Equal(t, 200, e.Do("GET", "/api/admin/audit/emails", "", e.C).Code)
	assert.Equal(t, 2, count("audit.viewed"), "one per tab and minute")
	require.Equal(t, 200, e.Do("GET", "/api/admin/audit/events.csv", "", e.C).Code)
	require.Equal(t, 200, e.Do("GET", "/api/admin/audit/emails.csv", "", e.C).Code)
	assert.Equal(t, 2, count("audit.exported"), "one per tab and minute")
	*clock = clock.Add(61 * time.Second)
	require.Equal(t, 200, e.Do("GET", "/api/admin/audit/events", "", e.C).Code)
	assert.Equal(t, 3, count("audit.viewed"))
	// A refused request writes nothing; a forged cursor is a view too.
	e.Do("GET", "/api/admin/audit/events", "", nil)
	*clock = clock.Add(61 * time.Second)
	require.Equal(t, 200, e.Do("GET", "/api/admin/audit/events?cursor=OTk5OS0xMi0zMVQwMDowMDowMFp8ZmZmZmZmZmYtZmZmZi1mZmZmLWZmZmYtZmZmZmZmZmZmZmZm", "", e.C).Code)
	assert.Equal(t, 4, count("audit.viewed"))
}

func TestAuditViewerEmails(t *testing.T) {
	e := apienv.New(t, "AVX", nil)
	task := e.Create("Task dengan email")
	ctx := context.Background()
	// A queued email whose body holds a live link token, a sent one, a failed one.
	secret := "TOKEN-RAHASIA-" + uuid.NewString()
	html := `<a href="https://app/r/` + secret + `">buka</a>`
	ins := func(kind, to, status, errText string) {
		_, err := e.Pool.Exec(ctx, `
			INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status, attempts, last_error, item_id, sent_at)
			VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 1, NULLIF($8, ''), $9, CASE WHEN $7 = 'sent' THEN now() END)`,
			uuid.Must(uuid.NewV7()), kind, to, uuid.NewString(), "Subjek "+kind, html, status, errText, task.ID)
		require.NoError(t, err)
	}
	ins("awaiting_confirmation", "sari@kantor.id", "sent", "")
	ins("developer_reply", "joko@kantor.id", "failed", "smtp: 550 mailbox unavailable")
	ins("notification", "=cmd|'/c calc'!A0@x.id", "queued", "")

	rec := e.Do("GET", "/api/admin/audit/emails?limit=100", "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), secret, "no token in the list")
	assert.NotContains(t, rec.Body.String(), "html")
	assert.NotContains(t, rec.Body.String(), "dedupe")
	var out struct {
		Emails []struct {
			Kind, To, Subject, Status string
			LastError                 string  `json:"last_error"`
			TaskKey                   string  `json:"task_key"`
			TaskID                    *string `json:"task_id"`
		}
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	byKind := map[string]int{}
	for i, m := range out.Emails {
		byKind[m.Kind] = i
		assert.Equal(t, task.Key, m.TaskKey)
		require.NotNil(t, m.TaskID)
	}
	assert.Equal(t, "sent", out.Emails[byKind["awaiting_confirmation"]].Status)
	assert.Equal(t, "failed", out.Emails[byKind["developer_reply"]].Status)
	assert.Equal(t, "smtp: 550 mailbox unavailable", out.Emails[byKind["developer_reply"]].LastError)
	assert.Equal(t, "queued", out.Emails[byKind["notification"]].Status)

	for q, n := range map[string]int{"?status=sent": 1, "?status=failed": 1, "?status=queued": 1, "?q=joko": 1, "?q=Subjek": 3} {
		var p struct{ Emails []any }
		rec := e.Do("GET", "/api/admin/audit/emails"+q, "", e.C)
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		assert.Len(t, p.Emails, n, q)
	}

	// CSV: UTF-8 with a BOM, a formula neutralised, no token, no body.
	rec = e.Do("GET", "/api/admin/audit/emails.csv", "", e.C)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "text/csv; charset=utf-8", rec.Header().Get("Content-Type"))
	assert.Contains(t, rec.Header().Get("Content-Disposition"), "attachment")
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	raw := rec.Body.String()
	require.True(t, strings.HasPrefix(raw, "\xEF\xBB\xBF"), "a BOM for Excel")
	assert.NotContains(t, raw, secret)
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(raw, "\xEF\xBB\xBF"))).ReadAll()
	require.NoError(t, err)
	require.Len(t, rows, 4)
	assert.Equal(t, "Penerima", rows[0][2])
	var bad bool
	for _, r := range rows[1:] {
		if strings.Contains(r[2], "calc") {
			bad = true
			assert.True(t, strings.HasPrefix(r[2], "'="), "formula neutralised: %q", r[2])
		}
	}
	assert.True(t, bad)
	_ = mail.RedactedBody
}

func TestAuditViewerCSVOfEvents(t *testing.T) {
	e := apienv.New(t, "AVC", nil)
	// An actor and a project name that start like formulas, a name with a comma, quote and newline.
	e.Exec(`UPDATE users SET name = '=HYPERLINK("http://x","klik")' WHERE id = $1`, e.UID)
	e.Do("POST", "/api/auth/login", `{"email":"a@x.test","password":"salah"}`, nil)
	rec := e.Do("POST", "/api/stakeholders", `{"name":"+Sari, \"S\"","email":"sari@kantor.id"}`, e.C)
	require.Equal(t, 201, rec.Code)
	rec = e.Do("GET", "/api/admin/audit/events.csv", "", e.C)
	require.Equal(t, 200, rec.Code)
	raw := rec.Body.String()
	require.True(t, strings.HasPrefix(raw, "\xEF\xBB\xBF"))
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(raw, "\xEF\xBB\xBF"))).ReadAll()
	require.NoError(t, err)
	assert.Equal(t, []string{"Waktu (WIB)", "Siapa", "Aksi", "Kode aksi", "Target", "Keterangan", "Sumber"}, rows[0])
	for _, r := range rows[1:] {
		for _, c := range r {
			assert.False(t, c != "" && strings.ContainsAny(c[:1], "=+-@\t\r"), "cell starts like a formula: %q", c)
		}
	}
	// A filter applies to the export too.
	rec = e.Do("GET", "/api/admin/audit/events.csv?group=stakeholder", "", e.C)
	rows, err = csv.NewReader(strings.NewReader(strings.TrimPrefix(rec.Body.String(), "\xEF\xBB\xBF"))).ReadAll()
	require.NoError(t, err)
	require.Len(t, rows, 2)
	assert.Equal(t, "stakeholder.added", rows[1][3])
	assert.Equal(t, `'+Sari, "S"`, rows[1][4])
	assert.Equal(t, 422, e.Do("GET", "/api/admin/audit/events.csv?group=zzz", "", e.C).Code)
}

func TestAuditViewerExportRowLimit(t *testing.T) {
	e := apienv.New(t, "AVR", nil)
	_, err := e.Pool.Exec(context.Background(), `
		INSERT INTO audit_events (id, at, action, actor_label)
		SELECT gen_random_uuid(), now() - (n || ' seconds')::interval, 'project.created', 'sistem'
		FROM generate_series(1, 120) n`)
	require.NoError(t, err)
	rec := e.Do("GET", "/api/admin/audit/events.csv?limit=5", "", e.C)
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(rec.Body.String(), "\xEF\xBB\xBF"))).ReadAll()
	require.NoError(t, err)
	assert.GreaterOrEqual(t, len(rows), 121, "more than a page: batches are followed")
	assert.NotContains(t, fmt.Sprint(rows[len(rows)-1]), "dibatasi", "below the limit there is no note")
	_ = http.StatusOK

	defer auditview.SetMaxExportRowsForTest(10)()
	rec = e.Do("GET", "/api/admin/audit/events.csv", "", e.C)
	r := csv.NewReader(strings.NewReader(strings.TrimPrefix(rec.Body.String(), "\xEF\xBB\xBF")))
	r.FieldsPerRecord = -1
	rows, err = r.ReadAll()
	require.NoError(t, err)
	require.Len(t, rows, 12, "header, 10 rows, one note")
	assert.Contains(t, rows[11][0], "dibatasi 10 baris")
}
