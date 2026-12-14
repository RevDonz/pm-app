package csvimport_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/attachments"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/testutil/apienv"
)

type env struct{ *apienv.Env }

func newEnv(t *testing.T) *env { return &env{apienv.New(t, "IMP", nil)} }

func fixture(t testing.TB, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	return string(b)
}

const (
	jiraFixture   = "../jira/testdata/jira-all-fields.csv"
	linearFixture = "../linear/testdata/linear.csv"
)

func (e *env) send(req *http.Request, c *http.Cookie) *httptest.ResponseRecorder {
	req.Header.Set("Origin", apienv.BaseURL)
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.H.ServeHTTP(rec, req)
	return rec
}

func (e *env) previewAs(c *http.Cookie, pid uuid.UUID, source, csv, contentType string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/projects/"+pid.String()+"/import/"+source+"/preview", strings.NewReader(csv))
	req.Header.Set("Content-Type", contentType)
	return e.send(req, c)
}

func (e *env) preview(source, csv string) *httptest.ResponseRecorder {
	return e.previewAs(e.C, e.P.ID, source, csv, "text/csv; charset=utf-8")
}

func (e *env) mustPreview(source, csv string) csvimport.PreviewResult {
	e.T.Helper()
	rec := e.preview(source, csv)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	var p csvimport.PreviewResult
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

func (e *env) importAs(c *http.Cookie, pid uuid.UUID, source, csv string, mapping any) *httptest.ResponseRecorder {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("csv", "export.csv")
	require.NoError(e.T, err)
	_, _ = fw.Write([]byte(csv))
	mj, err := json.Marshal(mapping)
	require.NoError(e.T, err)
	require.NoError(e.T, mw.WriteField("mapping", string(mj)))
	require.NoError(e.T, mw.Close())
	req := httptest.NewRequest("POST", "/api/projects/"+pid.String()+"/import/"+source, &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return e.send(req, c)
}

func (e *env) mustImport(source, csv string, m csvimport.Mapping) csvimport.Result {
	e.T.Helper()
	rec := e.importAs(e.C, e.P.ID, source, csv, m)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	var r csvimport.Result
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &r))
	return r
}

// suggested is the mapping the UI would send with every suggestion taken.
func suggested(p csvimport.PreviewResult) csvimport.Mapping {
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{}, MemberMap: map[string]*uuid.UUID{},
		LabelMode: "create", CreateModules: true, IncludeArchived: true, TriageToIntake: true}
	for _, s := range p.Statuses {
		if s.SuggestedStatusID != nil {
			m.StatusMap[s.Name] = *s.SuggestedStatusID
		}
	}
	for _, pp := range p.People {
		m.MemberMap[pp.Key] = pp.SuggestedUserID
	}
	return m
}

func (e *env) count(q string, args ...any) int {
	e.T.Helper()
	var n int
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

func (e *env) item(ref string) (id uuid.UUID) {
	e.T.Helper()
	require.NoError(e.T, e.Pool.QueryRow(context.Background(),
		`SELECT id FROM work_items WHERE project_id=$1 AND import_ref=$2`, e.P.ID, ref).Scan(&id))
	return id
}

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apienv.APIErr { return apienv.ErrOf(t, rec) }

func TestPreviewWritesNothing(t *testing.T) {
	e := newEnv(t)
	tables := []string{"work_items", "labels", "modules", "cycles", "project_events", "comments", "item_relations", "activities"}
	before := map[string]int{}
	for _, tb := range tables {
		before[tb] = e.count(`SELECT count(*) FROM ` + tb)
	}
	e.mustPreview("jira", fixture(t, jiraFixture))
	e.mustPreview("linear", fixture(t, linearFixture))
	for _, tb := range tables {
		assert.Equal(t, before[tb], e.count(`SELECT count(*) FROM `+tb), tb)
	}
}

func keys(t *testing.T, raw json.RawMessage) []string {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(raw, &m))
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestPreviewShape(t *testing.T) {
	e := newEnv(t)
	rina := e.User("rina@x.test", "Rina Contoh", "member")
	rec := e.preview("jira", fixture(t, jiraFixture))
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"comments", "cycles", "duplicates", "duplicates_deleted", "issues", "labels", "modules",
		"notes", "people", "source", "statuses", "warnings"}, keys(t, rec.Body.Bytes()))
	var raw struct {
		Statuses, People, Labels, Modules, Warnings []json.RawMessage
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.Equal(t, []string{"count", "name", "suggested_category", "suggested_status_id"}, keys(t, raw.Statuses[0]))
	for _, p := range raw.People {
		k := keys(t, p)
		assert.Subset(t, []string{"count", "email", "key", "name", "suggested_user_id"}, k)
		assert.Subset(t, k, []string{"count", "key", "name", "suggested_user_id"})
	}
	assert.Equal(t, []string{"count", "exists", "name"}, keys(t, raw.Labels[0]))
	assert.Equal(t, []string{"count", "exists", "name"}, keys(t, raw.Modules[0]))
	assert.Subset(t, []string{"code", "message", "row"}, keys(t, raw.Warnings[0]))

	var p csvimport.PreviewResult
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
	assert.Equal(t, "jira", p.Source)
	assert.Equal(t, 12, p.Issues)
	assert.Equal(t, 3, p.Comments)
	byName := map[string]csvimport.PreviewStatus{}
	for _, s := range p.Statuses {
		byName[s.Name] = s
	}
	require.NotNil(t, byName["In Progress"].SuggestedStatusID)
	assert.Equal(t, e.Status("started"), *byName["In Progress"].SuggestedStatusID)
	assert.Equal(t, e.Status("done"), *byName["Done"].SuggestedStatusID, "a Won't Fix resolution does not move the name's suggestion")
	assert.Equal(t, e.Status("unstarted"), *byName["Selected for Development"].SuggestedStatusID)
	assert.Equal(t, 2, byName["Done"].Count)
	var rinaP csvimport.PreviewPerson
	for _, pp := range p.People {
		if pp.Key == "fake-acc-rina" {
			rinaP = pp
		}
	}
	require.NotNil(t, rinaP.SuggestedUserID, "by case-insensitive name")
	assert.Equal(t, rina, *rinaP.SuggestedUserID)
	assert.Zero(t, p.Duplicates)
	assert.NotEmpty(t, p.Notes, "ignored columns are noted")
	wontDo := "1 issue selesai dengan resolusi tidak dikerjakan (mis. Won't Fix atau Duplicate) akan masuk ke status Dibatalkan."
	assert.Contains(t, p.Notes, wontDo)

	e.mustImport("jira", fixture(t, jiraFixture), suggested(p))
	p = e.mustPreview("jira", fixture(t, jiraFixture))
	assert.Equal(t, 12, p.Duplicates)
	assert.NotContains(t, strings.Join(p.Notes, " "), "resolusi", "already imported issues go nowhere")
	for _, l := range p.Labels {
		assert.True(t, l.Exists, l.Name)
	}
}

func TestImportJiraFixtureEndToEnd(t *testing.T) {
	e := newEnv(t)
	rina := e.User("rina@x.test", "Rina Contoh", "member")
	budi := e.User("budi@x.test", "Budi Contoh", "member")
	var seqBefore int64
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT event_seq FROM projects WHERE id=$1`, e.P.ID).Scan(&seqBefore))
	csv := fixture(t, jiraFixture)
	r := e.mustImport("jira", csv, suggested(e.mustPreview("jira", csv)))
	assert.Equal(t, 12, r.ImportedItems)
	assert.Equal(t, 3, r.ImportedComments)
	assert.Equal(t, 3, r.CreatedLabels, "frontend, ux, backend")
	assert.Equal(t, 3, r.CreatedModules, "Web, API, Pembayaran")
	assert.Zero(t, r.CreatedCycles)

	ctx := context.Background()
	type row struct {
		Title, Status, Type, Priority string
		Parent                        *uuid.UUID
	}
	get := func(ref string) row {
		var x row
		require.NoError(t, e.Pool.QueryRow(ctx, `SELECT w.title, s.name, w.type, w.priority, w.parent_id
			FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.project_id=$1 AND w.import_ref=$2`, e.P.ID, ref).
			Scan(&x.Title, &x.Status, &x.Type, &x.Priority, &x.Parent))
		return x
	}
	abc2 := get("ABC-2")
	assert.Equal(t, row{Title: "Checkout baru", Status: "In Progress", Type: "feature", Priority: "high"}, abc2)
	assert.Equal(t, "Dibatalkan", get("ABC-4").Status, "Done + Won't Fix goes to the first cancelled status")
	assert.Equal(t, "Done", get("ABC-6").Status)
	abc5 := get("ABC-5")
	require.NotNil(t, abc5.Parent)
	assert.Equal(t, e.item("ABC-2"), *abc5.Parent)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_assignees WHERE item_id=$1 AND user_id=$2`, e.item("ABC-2"), rina))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_assignees WHERE item_id=$1 AND user_id=$2`, e.item("ABC-4"), budi))
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM work_item_labels l JOIN labels x ON x.id=l.label_id WHERE l.item_id=$1 AND x.name IN ('frontend','ux')`, e.item("ABC-2")))
	assert.Equal(t, 3, e.count(`SELECT count(*) FROM work_item_modules m JOIN modules x ON x.id=m.module_id WHERE m.item_id=$1 AND x.name IN ('Web','API','Pembayaran')`, e.item("ABC-2")))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations WHERE from_item_id=$1 AND to_item_id=$2 AND kind='blocks'`, e.item("ABC-2"), e.item("ABC-4")))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations WHERE kind='relates_to' AND $1 IN (from_item_id, to_item_id) AND $2 IN (from_item_id, to_item_id)`, e.item("ABC-8"), e.item("ABC-9")))
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM item_relations WHERE project_id=$1`, e.P.ID))

	// Comments: no author_user_id, labelled by the CSV name when mapped.
	assert.Zero(t, e.count(`SELECT count(*) FROM comments c JOIN work_items w ON w.id=c.item_id WHERE w.project_id=$1 AND c.author_user_id IS NOT NULL`, e.P.ID))
	var labels []string
	rows, err := e.Pool.Query(ctx, `SELECT author_label FROM comments WHERE item_id=$1 ORDER BY created_at`, e.item("ABC-2"))
	require.NoError(t, err)
	for rows.Next() {
		var l string
		require.NoError(t, rows.Scan(&l))
		labels = append(labels, l)
	}
	assert.Equal(t, []string{"Budi Contoh (Jira)", "Rina Contoh (Jira)", "Jira"}, labels)

	// History of the Won't Fix bug: open at creation, cancelled at resolution.
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM item_status_history WHERE item_id=$1 AND source='import'`, e.item("ABC-4")))
	// The fixture resolves it on 12 Dec 2026 09:15 WIB; a resolution after
	// "now" counts as now (items.Insert), so the bound is the CSV time.
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_status_history WHERE item_id=$1 AND to_category='cancelled'
		AND at <= '2026-12-12 09:15:00+07' AND at > '2026-12-01 10:00:00+07'`, e.item("ABC-4")))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_status_history WHERE item_id=$1 AND to_category='unstarted'
		AND at = '2026-12-01 10:00:00+07'`, e.item("ABC-4")), "open at the original creation")

	// Events: one project.resync, no item.created; no notification or mail.
	evs, err := events.LoadSince(ctx, e.Pool, e.P.ID, seqBefore, 10000)
	require.NoError(t, err)
	n := map[string]int{}
	for _, ev := range evs {
		n[ev.Type]++
	}
	assert.Equal(t, 1, n[events.ProjectResync])
	assert.Len(t, evs, 1, "no item.created, module.created or other event: %v", n)
	assert.Zero(t, e.count(`SELECT count(*) FROM notifications`))
	assert.Zero(t, e.count(`SELECT count(*) FROM email_outbox`))
	assert.Equal(t, 12, e.count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='imported'`, e.P.ID))
}

func TestImportLinearFixtureEndToEnd(t *testing.T) {
	e := newEnv(t)
	e.User("budi@contoh.test", "Budi", "member")
	csv := fixture(t, linearFixture)
	p := e.mustPreview("linear", csv)
	assert.Contains(t, p.Notes, "Komentar tidak tersedia di ekspor CSV Linear.")
	require.Len(t, p.Cycles, 2)
	for _, c := range p.Cycles {
		assert.True(t, c.Importable, c.Name)
	}
	events := e.count(`SELECT count(*) FROM project_events`)
	r := e.mustImport("linear", csv, suggested(p))
	assert.Equal(t, events+1, e.count(`SELECT count(*) FROM project_events`), "project.resync alone, no module.created or cycle.created")
	assert.Equal(t, 9, r.ImportedItems, "ENG-8 is archived and open: skipped")
	assert.Equal(t, 1, r.Skipped)
	assert.Equal(t, 2, r.CreatedCycles)
	assert.Equal(t, 2, r.CreatedModules)

	ctx := context.Background()
	var state, reqName *string
	require.NoError(t, e.Pool.QueryRow(ctx, `SELECT intake_state, requester_name FROM work_items WHERE id=$1`, e.item("ENG-4")).Scan(&state, &reqName))
	require.NotNil(t, state)
	assert.Equal(t, "pending", *state)
	assert.Nil(t, reqName)
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM cycles WHERE project_id=$1`, e.P.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM cycles WHERE project_id=$1 AND name='Sprint 1' AND start_date='2026-01-05' AND end_date='2026-01-18'`, e.P.ID), "the ended cycle too")
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM work_items w JOIN cycles c ON c.id=w.cycle_id WHERE c.name='Sprint 2'`))
	var archived time.Time
	require.NoError(t, e.Pool.QueryRow(ctx, `SELECT archived_at FROM work_items WHERE id=$1`, e.item("ENG-7")).Scan(&archived))
	assert.True(t, archived.Equal(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)), "%s", archived)
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND import_ref='ENG-8'`, e.P.ID))
	var parent *uuid.UUID
	require.NoError(t, e.Pool.QueryRow(ctx, `SELECT parent_id FROM work_items WHERE id=$1`, e.item("ENG-2")).Scan(&parent))
	require.NotNil(t, parent)
	assert.Equal(t, e.item("ENG-1"), *parent)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_assignees a JOIN users u ON u.id=a.user_id WHERE a.item_id=$1 AND u.email='budi@contoh.test'`, e.item("ENG-1")))
	assert.Zero(t, e.count(`SELECT count(*) FROM email_outbox`))
}

func TestImportAllOrNothing(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 498; i++ {
		_, err := e.Pool.Exec(context.Background(), `INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, $3, $4)`,
			uuid.Must(uuid.NewV7()), e.P.ID, fmt.Sprintf("Lama %d", i), e.UID)
		require.NoError(t, err)
	}
	before := e.count(`SELECT count(*) FROM work_items`)
	csv := fixture(t, jiraFixture)
	rec := e.importAs(e.C, e.P.ID, "jira", csv, suggested(e.mustPreview("jira", csv)))
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "too_many_modules", errOf(t, rec).Code)
	assert.Equal(t, before, e.count(`SELECT count(*) FROM work_items`))
	assert.Zero(t, e.count(`SELECT count(*) FROM labels WHERE project_id=$1`, e.P.ID))
	assert.Equal(t, 498, e.count(`SELECT count(*) FROM modules WHERE project_id=$1`, e.P.ID))
}

// A refusal after the first write rolls that write back: the modules were
// already created when the cycle limit refuses the file.
func TestImportAllOrNothingAfterFirstWrite(t *testing.T) {
	e := newEnv(t)
	_, err := e.Pool.Exec(context.Background(), `INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by)
		SELECT gen_random_uuid(), $1, 'Lama ' || i, date '2000-01-01' + i, date '2000-01-01' + i, $2 FROM generate_series(1, 499) i`, e.P.ID, e.UID)
	require.NoError(t, err)
	csv := fixture(t, linearFixture) // two modules and two cycles
	m := suggested(e.mustPreview("linear", csv))
	events := e.count(`SELECT count(*) FROM project_events`)
	rec := e.importAs(e.C, e.P.ID, "linear", csv, m)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "too_many_cycles", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM modules`), "created before the refusal, rolled back")
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))
	assert.Equal(t, 499, e.count(`SELECT count(*) FROM cycles`))
	assert.Equal(t, events, e.count(`SELECT count(*) FROM project_events`))

	_, err = e.Pool.Exec(context.Background(), `DELETE FROM cycles WHERE name = 'Lama 1'`)
	require.NoError(t, err)
	r := e.mustImport("linear", csv, m)
	assert.Equal(t, 2, r.CreatedCycles, "500 fit")
	assert.Equal(t, 2, r.CreatedModules)
}

func TestMappingValidation(t *testing.T) {
	e := newEnv(t)
	csv := fixture(t, jiraFixture)
	m := suggested(e.mustPreview("jira", csv))

	bad := suggested(e.mustPreview("jira", csv))
	bad.StatusMap["Done"] = e.Status("awaiting_confirmation")
	rec := e.importAs(e.C, e.P.ID, "jira", csv, bad)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_mapping", Message: "Status Menunggu Konfirmasi tidak bisa jadi tujuan impor."}, errOf(t, rec))

	bad = suggested(e.mustPreview("jira", csv))
	delete(bad.StatusMap, "Code Review")
	rec = e.importAs(e.C, e.P.ID, "jira", csv, bad)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_mapping", Message: "Petakan semua status dulu."}, errOf(t, rec))

	bad = suggested(e.mustPreview("jira", csv))
	bad.StatusMap["Done"] = uuid.New()
	rec = e.importAs(e.C, e.P.ID, "jira", csv, bad)
	assert.Equal(t, "Petakan semua status dulu.", errOf(t, rec).Message, "a status of another project is not a mapping")

	// A private project: a member of the app who is not a member of it.
	priv := e.Project(e.C, "PRV", true)
	outsider := e.User("o@x.test", "Orang Luar", "member")
	p := suggestedFor(t, e, priv.ID, csv)
	p.MemberMap["fake-acc-rina"] = &outsider
	rec = e.importAs(e.C, priv.ID, "jira", csv, p)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_mapping", Message: "Anggota yang dipilih tidak punya akses ke proyek ini."}, errOf(t, rec))

	// Unknown mapping fields are refused.
	rec = e.importAs(e.C, e.P.ID, "jira", csv, map[string]any{"status_map": m.StatusMap, "label_mode": "create", "extra": 1})
	require.Equal(t, 400, rec.Code)
	assert.Equal(t, "invalid_json", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))
}

func suggestedFor(t *testing.T, e *env, pid uuid.UUID, csv string) csvimport.Mapping {
	rec := e.previewAs(e.C, pid, "jira", csv, "text/csv")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var p csvimport.PreviewResult
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
	return suggested(p)
}

func TestReimportReportsDuplicates(t *testing.T) {
	e := newEnv(t)
	csv := fixture(t, jiraFixture)
	m := suggested(e.mustPreview("jira", csv))
	e.mustImport("jira", csv, m)
	r := e.mustImport("jira", csv, m)
	assert.Equal(t, 0, r.ImportedItems)
	assert.Equal(t, 12, r.Duplicates)
	rec := e.Do("DELETE", "/api/items/"+e.item("ABC-3").String(), "", e.C)
	require.Less(t, rec.Code, 300, rec.Body.String())
	r = e.mustImport("jira", csv, m)
	assert.Equal(t, 0, r.ImportedItems)
	assert.Equal(t, 12, r.Duplicates)
	assert.Equal(t, 1, r.DuplicatesDeleted)
	assert.Equal(t, 12, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.P.ID))
}

func TestBodyAndFileLimits(t *testing.T) {
	e := newEnv(t)
	big := strings.Repeat("x", csvx.MaxBodyBytes+1)
	rec := e.preview("jira", big)
	require.Equal(t, 413, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "payload_too_large", Message: "Berkas terlalu besar (maks. 20 MB)."}, errOf(t, rec))
	rec = e.importAs(e.C, e.P.ID, "jira", big, csvimport.Mapping{LabelMode: "skip"})
	require.Equal(t, 413, rec.Code)
	assert.Equal(t, "Berkas terlalu besar (maks. 20 MB).", errOf(t, rec).Message)

	var b strings.Builder
	b.WriteString("Summary,Issue key\n")
	for i := 1; i <= csvx.MaxIssues+1; i++ {
		fmt.Fprintf(&b, "t,A-%d\n", i)
	}
	rec = e.preview("jira", b.String())
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "import_too_large", Message: "Berkas terlalu besar (maksimal 5000 issue)."}, errOf(t, rec))

	b.Reset()
	b.WriteString("Summary,Issue key" + strings.Repeat(",Comment", 490) + "\n")
	for i := 1; i <= 41; i++ {
		fmt.Fprintf(&b, "t,A-%d%s\n", i, strings.Repeat(",01/Jan/26 9:00 AM;x;k", 490))
	}
	rec = e.preview("jira", b.String())
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "import_too_large", Message: "Berkas terlalu besar (maksimal 20000 komentar)."}, errOf(t, rec))

	rec = e.preview("jira", "Summary,Issue key"+strings.Repeat(",x", csvx.MaxColumns)+"\n")
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_csv", Message: "Maksimal 500 kolom."}, errOf(t, rec))
}

func TestBadCSVErrors(t *testing.T) {
	e := newEnv(t)
	rec := e.preview("jira", fixture(t, "../jira/testdata/jira-latin1.csv"))
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_csv", Message: "Berkas harus CSV UTF-8."}, errOf(t, rec))

	broken := "Summary,Issue key\na,A-1\nb,A-2\nc,A-3\nd,A-4\ne,A-5\n\"f,A-6\n"
	rec = e.preview("jira", broken)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_csv", Message: "CSV tidak bisa dibaca di baris 7."}, errOf(t, rec))

	rec = e.preview("jira", fixture(t, linearFixture))
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "not_jira_csv", Message: "Berkas bukan ekspor CSV Jira (kolom Summary dan Issue key tidak ditemukan)."}, errOf(t, rec))
	rec = e.preview("linear", fixture(t, jiraFixture))
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "not_linear_csv", Message: "Berkas bukan ekspor CSV Linear (kolom ID dan Title tidak ditemukan)."}, errOf(t, rec))

	rec = e.previewAs(e.C, e.P.ID, "jira", fixture(t, jiraFixture), "application/json")
	require.Equal(t, 415, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "unsupported_media_type", Message: "Kirim berkas sebagai text/csv."}, errOf(t, rec))

	rec = e.previewAs(e.C, e.P.ID, "asana", fixture(t, jiraFixture), "text/csv")
	assert.Equal(t, 404, rec.Code)
}

func TestOneImportPerProcess(t *testing.T) {
	e := newEnv(t)
	release := csvimport.HoldImportSlotForTest()
	rec := e.preview("jira", fixture(t, jiraFixture))
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "import_busy", Message: "Impor lain sedang berjalan. Coba lagi sebentar lagi."}, errOf(t, rec))
	rec = e.importAs(e.C, e.P.ID, "jira", fixture(t, jiraFixture), csvimport.Mapping{LabelMode: "skip"})
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, "import_busy", errOf(t, rec).Code)
	release()
	e.mustPreview("jira", fixture(t, jiraFixture))

	// The memory share of the attachment decode budget: when the whole
	// budget is taken, the import is busy too.
	free, ok := attachments.ReserveMemory(context.Background(), attachments.DecodeBudget, time.Second)
	require.True(t, ok)
	rec = e.preview("jira", fixture(t, jiraFixture))
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, "import_busy", errOf(t, rec).Code)
	free()
	free() // releasing twice is harmless
	e.mustPreview("jira", fixture(t, jiraFixture))
}

func TestImportAccess(t *testing.T) {
	e := newEnv(t)
	e.User("m@x.test", "Member", "member")
	mc := e.Login("m@x.test")
	csv := fixture(t, jiraFixture)
	rec := e.previewAs(mc, e.P.ID, "jira", csv, "text/csv")
	require.Equal(t, 403, rec.Code)
	assert.Equal(t, "forbidden", errOf(t, rec).Code)
	rec = e.importAs(mc, e.P.ID, "jira", csv, csvimport.Mapping{LabelMode: "skip"})
	require.Equal(t, 403, rec.Code)

	// A private project the (other) admin is not a member of.
	e.User("a2@x.test", "Admin Dua", "admin")
	a2 := e.Login("a2@x.test")
	priv := e.Project(a2, "SEC", true)
	rec = e.previewAs(e.C, priv.ID, "jira", csv, "text/csv")
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	rec = e.importAs(e.C, priv.ID, "jira", csv, csvimport.Mapping{LabelMode: "skip"})
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	rec = e.previewAs(nil, e.P.ID, "jira", csv, "text/csv")
	assert.Equal(t, 401, rec.Code)
	// API tokens (403 token_not_allowed) come with lane P (3c T1–T3): these
	// routes are outside its token route table, which its
	// TestEveryRouteOutsideTableRejectsToken covers once both are merged.
}

func TestPreviewRateLimit(t *testing.T) {
	e := newEnv(t)
	small := "Summary,Issue key\na,A-1\n"
	for i := 0; i < 10; i++ {
		require.Equal(t, 200, e.preview("jira", small).Code, i)
	}
	rec := e.preview("jira", small)
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, "rate_limited", errOf(t, rec).Code)
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
}

func TestImportRateLimit(t *testing.T) {
	e := newEnv(t)
	small := "Summary,Issue key,Status\na,A-1,To Do\n"
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"}
	for range 5 {
		e.mustImport("jira", small, m)
	}
	rec := e.importAs(e.C, e.P.ID, "jira", small, m)
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."}, errOf(t, rec))
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	e.mustPreview("jira", small) // its own limit
	e.User("a2@x.test", "Admin Dua", "admin")
	assert.Equal(t, 200, e.importAs(e.Login("a2@x.test"), e.P.ID, "jira", small, m).Code, "per user")
}

// multipartOf is an import body with the given parts, in order.
func multipartOf(t *testing.T, parts ...[2]string) (body *bytes.Buffer, contentType string) {
	t.Helper()
	body = &bytes.Buffer{}
	mw := multipart.NewWriter(body)
	for _, p := range parts {
		require.NoError(t, mw.WriteField(p[0], p[1]))
	}
	require.NoError(t, mw.Close())
	return body, mw.FormDataContentType()
}

func TestImportParts(t *testing.T) {
	e := newEnv(t)
	csv := "Summary,Issue key,Status\na,A-1,To Do\n"
	mapping := fmt.Sprintf(`{"status_map":{"To Do":%q},"label_mode":"skip"}`, e.Status("unstarted"))
	big := `{"label_mode":"skip"}` + strings.Repeat(" ", csvimport.MaxMappingBytes)
	for _, c := range []struct {
		name   string
		parts  [][2]string
		status int
		want   apienv.APIErr
	}{
		{"mapping over 1 MiB", [][2]string{{"csv", csv}, {"mapping", big}}, 413, apienv.APIErr{Code: "payload_too_large", Message: httpx.ErrPayloadTooLarge().Message}},
		{"no csv", [][2]string{{"mapping", mapping}}, 422, apienv.APIErr{Code: "invalid_csv", Message: "Berkas CSV tidak ditemukan di permintaan."}},
		{"no mapping", [][2]string{{"csv", csv}}, 400, apienv.APIErr{Code: "invalid_json", Message: httpx.ErrInvalidJSON().Message}},
	} {
		body, ct := multipartOf(t, c.parts...)
		req := httptest.NewRequest("POST", "/api/projects/"+e.P.ID.String()+"/import/jira", body)
		req.Header.Set("Content-Type", ct)
		rec := e.send(req, e.C)
		assert.Equal(t, c.status, rec.Code, "%s: %s", c.name, rec.Body.String())
		assert.Equal(t, c.want, errOf(t, rec), c.name)
	}
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))
	// Any order, and unknown parts are ignored.
	body, ct := multipartOf(t, [2]string{"mapping", mapping}, [2]string{"x", "y"}, [2]string{"csv", csv})
	req := httptest.NewRequest("POST", "/api/projects/"+e.P.ID.String()+"/import/jira", body)
	req.Header.Set("Content-Type", ct)
	require.Equal(t, 200, e.send(req, e.C).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items`))
}

// A client that stops sending is cut at the read deadline with 400
// upload_timeout, and the process's import slot is free again. The deadline
// covers the upload alone: an import that runs past it is not cut.
func TestStalledUploadReleasesTheSlot(t *testing.T) {
	e := newEnv(t)
	srv := httptest.NewServer(e.H)
	defer srv.Close()
	csv := fixture(t, jiraFixture)
	m := suggested(e.mustPreview("jira", csv))
	body, ct := multipartOf(t, [2]string{"csv", csv}, [2]string{"mapping", "{}"})

	restore := csvimport.SetUploadDeadlineForTest(500 * time.Millisecond)
	defer restore()
	for _, c := range []struct{ path, contentType, sent string }{
		{"/import/jira/preview", "text/csv", csv[:200]},
		{"/import/jira", ct, body.String()[:300]},          // in the csv part
		{"/import/jira", ct, body.String()[:len(csv)+200]}, // between or in the parts
	} {
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		require.NoError(t, err)
		_, err = fmt.Fprintf(conn, "POST /api/projects/%s%s HTTP/1.1\r\nHost: x\r\nOrigin: %s\r\nCookie: %s=%s\r\nContent-Type: %s\r\nContent-Length: %d\r\n\r\n%s",
			e.P.ID, c.path, apienv.BaseURL, e.C.Name, e.C.Value, c.contentType, len(csv)+5000, c.sent)
		require.NoError(t, err)
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(15*time.Second)))
		start := time.Now()
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		require.NoError(t, err, c.path)
		b, _ := io.ReadAll(res.Body)
		_ = conn.Close()
		assert.Equal(t, 400, res.StatusCode, "%s: %s", c.path, b)
		assert.JSONEq(t, `{"error":{"code":"upload_timeout","message":"Unggahan terlalu lama (maks. 2 menit). Periksa koneksi lalu coba lagi."}}`, string(b))
		assert.GreaterOrEqual(t, time.Since(start), 300*time.Millisecond)
	}

	// The slot is free, and the transaction outlives the upload's deadline:
	// another transaction holds the project until well past it.
	ctx := context.Background()
	holder, err := e.Pool.Begin(ctx)
	require.NoError(t, err)
	_, err = holder.Exec(ctx, `SELECT 1 FROM projects WHERE id=$1 FOR UPDATE`, e.P.ID)
	require.NoError(t, err)
	released := time.AfterFunc(1500*time.Millisecond, func() { _ = holder.Rollback(ctx) })
	defer released.Stop()
	mj, err := json.Marshal(m)
	require.NoError(t, err)
	body, ct = multipartOf(t, [2]string{"csv", csv}, [2]string{"mapping", string(mj)})
	req, err := http.NewRequest("POST", srv.URL+"/api/projects/"+e.P.ID.String()+"/import/jira", body)
	require.NoError(t, err)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("Origin", apienv.BaseURL)
	req.AddCookie(e.C)
	start := time.Now()
	res, err := srv.Client().Do(req)
	require.NoError(t, err)
	defer res.Body.Close()
	assert.Equal(t, 200, res.StatusCode)
	assert.Greater(t, time.Since(start), time.Second)
	assert.Equal(t, 12, e.count(`SELECT count(*) FROM work_items`))
}

// A complete multipart whose declared length promises more: the rest is read
// under the upload's deadline and size cap, before the import runs.
func TestBytesAfterTheMultipart(t *testing.T) {
	e := newEnv(t)
	srv := httptest.NewServer(e.H)
	defer srv.Close()
	// Over 2 KB of answer (50 warnings): the server reads the rest of the
	// body before it sends one.
	var csv strings.Builder
	csv.WriteString("Summary,Issue key,Status,Due Date\n")
	for i := 1; i <= 60; i++ {
		fmt.Fprintf(&csv, "t,A-%d,To Do,bukan tanggal\n", i)
	}
	body, ct := multipartOf(t, [2]string{"csv", csv.String()},
		[2]string{"mapping", fmt.Sprintf(`{"status_map":{"To Do":%q},"label_mode":"skip"}`, e.Status("unstarted"))})
	defer csvimport.SetUploadDeadlineForTest(time.Second)()

	post := func(length int, chunked bool, rest func(net.Conn)) (int, string) {
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		require.NoError(t, err)
		defer conn.Close()
		framing, sent := fmt.Sprintf("Content-Length: %d", length), body.String()
		if chunked {
			framing, sent = "Transfer-Encoding: chunked", fmt.Sprintf("%x\r\n%s\r\n", body.Len(), body.String())
		}
		_, err = fmt.Fprintf(conn, "POST /api/projects/%s/import/jira HTTP/1.1\r\nHost: x\r\nOrigin: %s\r\nCookie: %s=%s\r\nContent-Type: %s\r\n%s\r\n\r\n%s",
			e.P.ID, apienv.BaseURL, e.C.Name, e.C.Value, ct, framing, sent)
		require.NoError(t, err)
		if rest != nil {
			go rest(conn)
		}
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(20*time.Second)))
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		require.NoError(t, err)
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}

	code, b := post(body.Len()+5000, false, nil)
	assert.Equal(t, 400, code, b)
	assert.Contains(t, b, "upload_timeout")
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`), "refused before the transaction")
	e.mustPreview("jira", "Summary,Issue key\na,A-1\n") // the slot is free

	// Without a declared length the size cap still applies to the rest.
	code, b = post(0, true, func(c net.Conn) {
		chunk := fmt.Sprintf("%x\r\n%s\r\n", 1<<20, strings.Repeat("x", 1<<20))
		for range 22 {
			if _, err := io.WriteString(c, chunk); err != nil {
				return
			}
		}
	})
	assert.Equal(t, 413, code, b)
	assert.Contains(t, b, "payload_too_large")
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))

	// The rest arriving in time is ignored.
	code, b = post(body.Len()+10, false, func(c net.Conn) { _, _ = io.WriteString(c, "0123456789") })
	assert.Equal(t, 200, code, b)
	assert.Equal(t, 60, e.count(`SELECT count(*) FROM work_items`))
}

// An import that cannot get the project lock in time is 503 project_busy.
func TestImportLockTimeoutIsProjectBusy(t *testing.T) {
	assert.Equal(t, 30*time.Second, csvimport.ImportLockTimeoutForTest())
	e := newEnv(t)
	defer csvimport.SetImportLockTimeoutForTest(200 * time.Millisecond)()
	csv := "Summary,Issue key,Status\na,A-1,To Do\n"
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"}
	ctx := context.Background()
	holder, err := e.Pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = holder.Rollback(ctx) }()
	_, err = holder.Exec(ctx, `SELECT 1 FROM projects WHERE id=$1 FOR UPDATE`, e.P.ID)
	require.NoError(t, err)
	rec := e.importAs(e.C, e.P.ID, "jira", csv, m)
	require.Equal(t, 503, rec.Code, rec.Body.String())
	assert.Equal(t, apienv.APIErr{Code: "project_busy", Message: "Proyek sedang sibuk. Coba lagi sebentar."}, errOf(t, rec))
	assert.Equal(t, "5", rec.Header().Get("Retry-After"))
	require.NoError(t, holder.Rollback(ctx))
	assert.Equal(t, 1, e.mustImport("jira", csv, m).ImportedItems)
}

// A large import refreshes the planner statistics after its commit; a small
// one does not, and an ANALYZE that cannot run neither fails nor holds up
// the import.
func TestLargeImportAnalyzes(t *testing.T) {
	e := newEnv(t)
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"}
	file := func(key string, n int) string {
		var b strings.Builder
		b.WriteString("Summary,Issue key,Status\n")
		for i := 1; i <= n; i++ {
			fmt.Fprintf(&b, "t,%s-%d,To Do\n", key, i)
		}
		return b.String()
	}
	tuples := func() int { // -1: never analyzed
		return e.count(`SELECT reltuples::int FROM pg_class WHERE oid = 'work_items'::regclass`)
	}
	before := tuples()
	e.mustImport("jira", file("A", 499), m)
	assert.Equal(t, before, tuples(), "a small import")

	restore := csvimport.SetAnalyzeTimeoutForTest(300 * time.Millisecond)
	defer restore()
	ctx := context.Background()
	holder, err := e.Pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = holder.Rollback(ctx) }()
	_, err = holder.Exec(ctx, `LOCK TABLE work_items IN SHARE UPDATE EXCLUSIVE MODE`) // blocks ANALYZE, not the import
	require.NoError(t, err)
	assert.Equal(t, 500, e.mustImport("jira", file("B", 500), m).ImportedItems)
	assert.Equal(t, before, tuples(), "timed out")
	require.NoError(t, holder.Rollback(ctx))

	restore()
	e.mustImport("jira", file("C", 500), m)
	assert.Equal(t, 1499, tuples())
	for _, tb := range []string{"comments", "item_status_history"} {
		assert.GreaterOrEqual(t, e.count(`SELECT reltuples::int FROM pg_class WHERE oid = $1::regclass`, tb), 0, tb)
	}
}

// budgetCSV is a Jira export at both limits: 5000 issues and 20000
// comments. The realistic shape is a migrated project: every issue done
// (two history rows), with 3 labels, a module, an assignee and a link to the
// next issue. The small one has open issues with a label and a module.
func budgetCSV(realistic bool) string {
	var b strings.Builder
	b.WriteString("Summary,Issue key,Issue Type,Priority,Created,Description,Component/s,Comment,Comment,Comment,Comment,Status")
	if realistic {
		b.WriteString(",Resolved,Assignee,Assignee Id,Labels,Labels,Labels,Outward issue link (Blocks)\n")
	} else {
		b.WriteString(",Labels\n")
	}
	for i := 1; i <= csvx.MaxIssues; i++ {
		fmt.Fprintf(&b, "Task %d,BIG-%d,Task,Medium,02/Jan/26 3:04 PM,Deskripsi %d,m%d", i, i, i, i%40)
		for j := 0; j < 4; j++ {
			fmt.Fprintf(&b, ",03/Jan/26 10:00 AM;acc-%d;Komentar %d", j, j)
		}
		if !realistic {
			fmt.Fprintf(&b, ",To Do,l%d\n", i%50)
			continue
		}
		link := ""
		if i < csvx.MaxIssues {
			link = fmt.Sprintf("BIG-%d", i+1)
		}
		fmt.Fprintf(&b, ",Done,05/Jan/26 4:00 PM,Rina Contoh,acc-1,l%d,l%d,l%d,%s\n", i%50, (i+1)%50, (i+2)%50, link)
	}
	return b.String()
}

func TestImportBudget(t *testing.T) {
	if os.Getenv("PM_IMPORT_BENCH") != "1" {
		t.Skip("PM_IMPORT_BENCH=1 runs the 5000-issue / 20000-comment budget")
	}
	for _, shape := range []struct {
		name      string
		realistic bool
	}{{"realistic", true}, {"small", false}} {
		t.Run(shape.name, func(t *testing.T) {
			e := newEnv(t)
			e.User("rina@x.test", "Rina Contoh", "member")
			csv := budgetCSV(shape.realistic)
			start := time.Now()
			p := e.mustPreview("jira", csv)
			previewDur := time.Since(start)
			start = time.Now()
			r := e.mustImport("jira", csv, suggested(p))
			importDur := time.Since(start)
			t.Logf("preview %s, import %s (%d issues, %d comments)", previewDur, importDur, r.ImportedItems, r.ImportedComments)
			assert.Equal(t, csvx.MaxIssues, r.ImportedItems)
			assert.Equal(t, csvx.MaxComments, r.ImportedComments)
			if shape.realistic {
				assert.Equal(t, 2*csvx.MaxIssues, e.count(`SELECT count(*) FROM item_status_history WHERE project_id=$1`, e.P.ID))
				assert.Equal(t, 3*csvx.MaxIssues, e.count(`SELECT count(*) FROM work_item_labels`))
				assert.Equal(t, csvx.MaxIssues, e.count(`SELECT count(*) FROM work_item_assignees`))
				assert.Equal(t, csvx.MaxIssues-1, e.count(`SELECT count(*) FROM item_relations`))
			}
			assert.Less(t, previewDur, 5*time.Second)
			// The spec's budget is 60 s; measured 6–10 s on the shared host. A
			// row-by-row regression (35–57 s) must fail here.
			assert.Less(t, importDur, 30*time.Second)
		})
	}
}
