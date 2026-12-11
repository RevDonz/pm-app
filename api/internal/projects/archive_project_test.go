package projects_test

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/jobs"
	"pmapp/internal/mail"
	"pmapp/internal/workflow"
)

const msgProjectArchived = "Proyek ini diarsipkan. Admin bisa memulihkannya."

type archivedProjectDTO struct {
	ID              uuid.UUID  `json:"id"`
	ArchivedAt      *time.Time `json:"archived_at"`
	AutoArchiveDays *int16     `json:"auto_archive_days"`
}

func (e *env) projectAction(c *http.Cookie, id uuid.UUID, verb string) (int, archivedProjectDTO, []byte) {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+id.String()+"/"+verb, "", c)
	var p archivedProjectDTO
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	}
	return rec.Code, p, rec.Body.Bytes()
}

func (e *env) dbArchivedAt(id uuid.UUID) *time.Time {
	e.t.Helper()
	var at *time.Time
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT archived_at FROM projects WHERE id=$1`, id).Scan(&at))
	return at
}

func (e *env) eventTypes(id uuid.UUID) []string {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT type FROM project_events WHERE project_id=$1 ORDER BY seq`, id)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []string
	for rows.Next() {
		var ty string
		require.NoError(e.t, rows.Scan(&ty))
		out = append(out, ty)
	}
	return out
}

func (e *env) statusOf(pid uuid.UUID, category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: pid, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

func (e *env) createItem(c *http.Cookie, pid uuid.UUID, body string) uuid.UUID {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+pid.String()+"/items", body, c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d.ID
}

func assertProjectArchived(t *testing.T, code int, body []byte, what string) {
	t.Helper()
	require.Equal(t, 409, code, what+": "+string(body))
	var b struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(body, &b), what)
	assert.Equal(t, "project_archived", b.Error.Code, what)
	assert.Equal(t, msgProjectArchived, b.Error.Message, what)
}

func TestArchiveProjectAdminOnly(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "ARS", false)

	code, _, body := e.projectAction(mc, p.ID, "archive")
	assert.Equal(t, 403, code, string(body))
	assert.Nil(t, e.dbArchivedAt(p.ID))

	before := e.bc.n.Load()
	nEvents := len(e.eventTypes(p.ID))
	code, dto, body := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code, string(body))
	require.NotNil(t, dto.ArchivedAt)
	assert.Equal(t, p.ID, dto.ID)
	at := e.dbArchivedAt(p.ID)
	require.NotNil(t, at)
	assert.WithinDuration(t, *at, *dto.ArchivedAt, time.Millisecond)
	types := e.eventTypes(p.ID)
	assert.Equal(t, []string{"project.updated"}, types[nEvents:])
	var payload struct {
		ArchivedAt *time.Time `json:"archived_at"`
	}
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT payload FROM project_events WHERE project_id=$1 ORDER BY seq DESC LIMIT 1`, p.ID).Scan(&payload))
	assert.NotNil(t, payload.ArchivedAt, "project.updated carries archived_at")
	assert.Equal(t, before+1, e.bc.n.Load(), "projects_changed broadcast on commit")

	// Archiving again keeps the first archived_at and emits nothing.
	code, dto, _ = e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)
	assert.WithinDuration(t, *at, *dto.ArchivedAt, time.Millisecond)
	assert.Len(t, e.eventTypes(p.ID), len(types))

	code, _, _ = e.projectAction(mc, p.ID, "unarchive")
	assert.Equal(t, 403, code)
	assert.NotNil(t, e.dbArchivedAt(p.ID))
}

func TestArchivedProjectRefusesMemberWrites(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "ARS", false)
	pid := p.ID.String()
	item := e.createItem(mc, p.ID, `{"title":"Ada"}`)
	arch := e.createItem(mc, p.ID, `{"title":"Arsip"}`)
	done := e.statusOf(p.ID, "done")
	require.Equal(t, 200, e.do("POST", "/api/items/"+arch.String()+"/move", `{"status_id":"`+done.String()+`"}`, mc).Code)
	require.Equal(t, 200, e.do("POST", "/api/items/"+arch.String()+"/archive", "", mc).Code)
	rec := e.do("POST", "/api/projects/"+pid+"/labels", `{"name":"Bug","color":"#AABBCC"}`, mc)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var label struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &label))
	code, _, _ := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)
	n := len(e.eventTypes(p.ID))

	comment := `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"hai"}]}]}}`
	cases := []struct {
		what, method, path, body string
		c                        *http.Cookie
	}{
		{"create item", "POST", "/api/projects/" + pid + "/items", `{"title":"Baru"}`, mc},
		{"patch item", "PATCH", "/api/items/" + item.String(), `{"title":"Ubah"}`, mc},
		{"move", "POST", "/api/items/" + item.String() + "/move", `{"status_id":"` + e.statusOf(p.ID, "started").String() + `"}`, mc},
		{"comment", "POST", "/api/items/" + item.String() + "/comments", comment, mc},
		{"delete item", "DELETE", "/api/items/" + item.String(), "", mc},
		{"label create", "POST", "/api/projects/" + pid + "/labels", `{"name":"Lain","color":"#AABBCC"}`, mc},
		{"label patch", "PATCH", "/api/labels/" + label.ID.String(), `{"color":"#000000"}`, mc},
		{"label delete", "DELETE", "/api/labels/" + label.ID.String(), "", mc},
		{"status create", "POST", "/api/projects/" + pid + "/statuses", `{"name":"QA","category":"review","color":"#AABBCC"}`, ac},
		{"admin creates item", "POST", "/api/projects/" + pid + "/items", `{"title":"Baru"}`, ac},
		{"item unarchive", "POST", "/api/items/" + arch.String() + "/unarchive", "", mc},
		{"archive closed column", "POST", "/api/projects/" + pid + "/archive-closed", `{"status_id":"` + done.String() + `"}`, mc},
	}
	for _, c := range cases {
		rec := e.do(c.method, c.path, c.body, c.c)
		assertProjectArchived(t, rec.Code, rec.Body.Bytes(), c.what)
	}
	assert.Len(t, e.eventTypes(p.ID), n, "a refused write changes nothing")
}

func TestArchivedProjectStillReadable(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	e.user("o@x.test", "Orang", "member")
	ac, mc, oc := e.login("a@x.test"), e.login("m@x.test"), e.login("o@x.test")
	pub := e.createProject(ac, "PUB", false)
	priv := e.createProject(ac, "PRV", true)
	require.Equal(t, 204, e.do("POST", "/api/projects/"+priv.ID.String()+"/members", `{"user_id":"`+mia.String()+`"}`, ac).Code)
	live := e.createProject(ac, "LIV", false)
	for _, id := range []uuid.UUID{pub.ID, priv.ID} {
		code, _, body := e.projectAction(ac, id, "archive")
		require.Equal(t, 200, code, string(body))
	}

	rec := e.do("GET", "/api/projects/"+pub.ID.String()+"/snapshot", "", mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var snap struct {
		Project archivedProjectDTO `json:"project"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	assert.NotNil(t, snap.Project.ArchivedAt)

	list := func(c *http.Cookie, query string) []uuid.UUID {
		t.Helper()
		rec := e.do("GET", "/api/projects"+query, "", c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var ps []archivedProjectDTO
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ps))
		var ids []uuid.UUID
		for _, p := range ps {
			ids = append(ids, p.ID)
		}
		return ids
	}
	assert.Equal(t, []uuid.UUID{live.ID}, list(mc, ""), "the default list omits archived projects")
	assert.ElementsMatch(t, []uuid.UUID{pub.ID, priv.ID}, list(mc, "?archived=1"))
	assert.Equal(t, []uuid.UUID{live.ID}, list(mc, "?archived=0"))
	assert.Equal(t, []uuid.UUID{live.ID}, list(mc, "?archived="))
	for _, bad := range []string{"2", "true", "yes", "1%20"} {
		rec := e.do("GET", "/api/projects?archived="+bad, "", mc)
		require.Equal(t, 422, rec.Code, bad+": "+rec.Body.String())
		assert.Equal(t, "invalid_archived_param", errCode(t, rec))
	}
	assert.Equal(t, []uuid.UUID{pub.ID}, list(oc, "?archived=1"), "a private archived project only for its viewers")
}

var linkRe = regexp.MustCompile(regexp.QuoteMeta(baseURL) + `/r/([A-Za-z0-9_-]{43})`)

// Spec §5.3: the requester flow and the auto-close job keep working in an
// archived project (neither goes through RequireWrite).
func TestRequesterAndExpiryWorkInArchivedProject(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	ac := e.login("a@x.test")
	p := e.createProject(ac, "REQ", false)
	done := e.statusOf(p.ID, "done")
	awaiting := func(title string) uuid.UUID {
		id := e.createItem(ac, p.ID, `{"title":"`+title+`","requester_email":"sari@kantor.id"}`)
		rec := e.do("POST", "/api/items/"+id.String()+"/move", `{"status_id":"`+done.String()+`","completion_note":"Sudah"}`, ac)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		return id
	}
	conf := awaiting("Dikonfirmasi")
	exp := awaiting("Kedaluwarsa")
	var text string
	var confID uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT text FROM email_outbox WHERE item_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, conf).Scan(&text))
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(t, m, text)
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT id FROM confirmations WHERE item_id=$1 AND status='pending'`, conf).Scan(&confID))
	code, _, _ := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)

	rec := e.do("POST", "/api/r/"+m[1]+"/confirm", `{"confirmation_id":"`+confID.String()+`"}`, nil)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	category := func(id uuid.UUID) string {
		var c string
		require.NoError(t, e.pool.QueryRow(context.Background(),
			`SELECT s.category FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.id=$1`, id).Scan(&c))
		return c
	}
	assert.Equal(t, "done", category(conf))

	wf := workflow.New(mail.NewRenderer("pm-app", baseURL), baseURL, nil)
	closed, err := jobs.ExpireDue(context.Background(), e.pool, wf, time.Now().Add(8*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, 1, closed)
	assert.Equal(t, "done", category(exp))
}

func TestUnarchiveProject(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "ARS", false)
	code, _, _ := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)
	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Baru"}`, mc)
	require.Equal(t, 409, rec.Code)

	before := e.bc.n.Load()
	code, dto, body := e.projectAction(ac, p.ID, "unarchive")
	require.Equal(t, 200, code, string(body))
	assert.Nil(t, dto.ArchivedAt)
	assert.Nil(t, e.dbArchivedAt(p.ID))
	assert.Equal(t, before+1, e.bc.n.Load())
	types := e.eventTypes(p.ID)
	assert.Equal(t, "project.updated", types[len(types)-1])
	e.createItem(mc, p.ID, `{"title":"Baru"}`)

	// Unarchiving a live project is a no-op.
	n := len(e.eventTypes(p.ID))
	code, _, _ = e.projectAction(ac, p.ID, "unarchive")
	require.Equal(t, 200, code)
	assert.Len(t, e.eventTypes(p.ID), n)
}

func TestHiddenArchivedProjectStill404(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("b@x.test", "Admin Dua", "admin")
	e.user("o@x.test", "Orang", "member")
	ac, bc, oc := e.login("a@x.test"), e.login("b@x.test"), e.login("o@x.test")
	p := e.createProject(ac, "PRV", true)
	code, _, _ := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)

	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Baru"}`, oc)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "project_not_found", errCode(t, rec))
	rec = e.do("POST", "/api/projects/"+p.ID.String()+"/labels", `{"name":"x","color":"#AABBCC"}`, oc)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errCode(t, rec))
	// An admin who cannot see the private project cannot archive or restore it.
	code, _, body := e.projectAction(bc, p.ID, "unarchive")
	require.Equal(t, 404, code, string(body))
	code, _, _ = e.projectAction(ac, uuid.New(), "archive")
	assert.Equal(t, 404, code)
}

// Admin project settings and membership stay changeable in an archived
// project (access must stay revocable); content does not.
func TestArchivedProjectAdminSettingsStayWritable(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "PRV", true)
	id := p.ID.String()
	require.Equal(t, 204, e.do("POST", "/api/projects/"+id+"/members", `{"user_id":"`+mia.String()+`"}`, ac).Code)
	code, _, _ := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)

	rec := e.do("PATCH", "/api/projects/"+id, `{"name":"Lama","auto_archive_days":30}`, ac)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var dto archivedProjectDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &dto))
	assert.NotNil(t, dto.ArchivedAt)
	require.NotNil(t, dto.AutoArchiveDays)
	assert.Equal(t, int16(30), *dto.AutoArchiveDays)
	assert.Equal(t, 204, e.do("DELETE", "/api/projects/"+id+"/members/"+mia.String(), "", ac).Code)
	assert.Equal(t, 404, e.do("GET", "/api/projects/"+id+"/snapshot", "", mc).Code, "access revoked")
	assert.Equal(t, 403, e.do("PATCH", "/api/projects/"+id, `{"name":"x"}`, mc).Code)
}

// Ruling F32b (like F21b): the member's requester email resend stays allowed
// in an archived project; it only re-queues an existing failed email.
func TestRequesterResendAllowedInArchivedProject(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "RES", false)
	id := e.createItem(mc, p.ID, `{"title":"Batal","requester_email":"sari@kantor.id"}`)
	rec := e.do("POST", "/api/items/"+id.String()+"/move", `{"status_id":"`+e.statusOf(p.ID, "cancelled").String()+`"}`, mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var outbox uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT id FROM email_outbox WHERE item_id=$1 AND kind='cancelled'`, id).Scan(&outbox))
	_, err := e.pool.Exec(context.Background(), `UPDATE email_outbox SET status='failed', attempts=8, last_error='x' WHERE id=$1`, outbox)
	require.NoError(t, err)
	code, _, _ := e.projectAction(ac, p.ID, "archive")
	require.Equal(t, 200, code)

	rec = e.do("POST", "/api/items/"+id.String()+"/requester/resend", "", mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var status string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT status FROM email_outbox WHERE id=$1`, outbox).Scan(&status))
	assert.Equal(t, "queued", status)

	// Still only for viewers of the project.
	e.user("o@x.test", "Orang", "member")
	oc := e.login("o@x.test")
	priv := e.createProject(ac, "PRV", true)
	pid := e.createItem(ac, priv.ID, `{"title":"Rahasia","requester_email":"sari@kantor.id"}`)
	code, _, _ = e.projectAction(ac, priv.ID, "archive")
	require.Equal(t, 200, code)
	rec = e.do("POST", "/api/items/"+pid.String()+"/requester/resend", "", oc)
	assert.Equal(t, 404, rec.Code, rec.Body.String())
}
