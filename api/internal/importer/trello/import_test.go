package trello_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/importer/trello"
	"pmapp/internal/richtext"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	adm  *http.Cookie
	admN uuid.UUID
	pid  uuid.UUID
	st   map[string]uuid.UUID // status name -> id
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool}
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	e.admN = e.user("adm@x.test", "Admin", "admin")
	e.adm = e.login("adm@x.test")
	e.pid, e.st = e.project("BIL", false)
	return e
}

func (e *env) user(email, name, role string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: "rahasia123", Role: role})
		return err
	}))
	return id
}

func (e *env) do(method, path string, body []byte, c *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) login(email string) *http.Cookie {
	e.t.Helper()
	rec := e.do("POST", "/api/auth/login", []byte(`{"email":"`+email+`","password":"rahasia123"}`), nil)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.t.Fatal("no cookie")
	return nil
}

func (e *env) project(key string, private bool) (uuid.UUID, map[string]uuid.UUID) {
	e.t.Helper()
	body, _ := json.Marshal(map[string]any{"name": "P " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", body, e.adm)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	st := map[string]uuid.UUID{}
	rows, err := e.pool.Query(context.Background(), `SELECT name, id FROM statuses WHERE project_id=$1`, p.ID)
	require.NoError(e.t, err)
	defer rows.Close()
	for rows.Next() {
		var n string
		var id uuid.UUID
		require.NoError(e.t, rows.Scan(&n, &id))
		st[n] = id
	}
	return p.ID, st
}

func (e *env) addMember(uid uuid.UUID) {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/members", []byte(fmt.Sprintf(`{"user_id":"%s"}`, uid)), e.adm)
	require.Less(e.t, rec.Code, 300, rec.Body.String())
}

func fixture(t *testing.T) json.RawMessage {
	t.Helper()
	b, err := os.ReadFile("testdata/board.json")
	require.NoError(t, err)
	return b
}

// payload builds the request body. Zero values are filled by the test.
type payload struct {
	Board           json.RawMessage       `json:"board"`
	ListMap         map[string]uuid.UUID  `json:"list_map"`
	MemberMap       map[string]*uuid.UUID `json:"member_map"`
	LabelMode       string                `json:"label_mode"`
	IncludeArchived bool                  `json:"include_archived"`
}

func (e *env) std(t *testing.T, ani uuid.UUID) payload {
	return payload{
		Board: fixture(t),
		ListMap: map[string]uuid.UUID{
			"l_todo": e.st["To Do"], "l_doing": e.st["In Progress"], "l_done": e.st["Done"],
		},
		MemberMap: map[string]*uuid.UUID{"m_ani": &ani, "m_budi": nil},
		LabelMode: "create",
	}
}

func (e *env) post(p payload, c *http.Cookie) *httptest.ResponseRecorder {
	b, err := json.Marshal(p)
	require.NoError(e.t, err)
	return e.do("POST", "/api/projects/"+e.pid.String()+"/import/trello", b, c)
}

type result struct {
	ImportedItems     int `json:"imported_items"`
	ImportedComments  int `json:"imported_comments"`
	Skipped           int `json:"skipped"`
	Duplicates        int `json:"duplicates"`
	DuplicatesDeleted int `json:"duplicates_deleted"`
}

func (e *env) mustImport(p payload) result {
	e.t.Helper()
	rec := e.post(p, e.adm)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var r result
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &r))
	return r
}

// An import writes one audit row with the source and the counts, in its transaction.
func TestImportIsAudited(t *testing.T) {
	e := newEnv(t)
	r := e.mustImport(e.std(t, e.user("ani@x.test", "Ani", "member")))
	var action, data string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT action, data::text FROM audit_events WHERE action = 'import.done'`).Scan(&action, &data))
	assert.Contains(t, data, `"source": "Trello"`)
	assert.Contains(t, data, fmt.Sprintf(`"count": %d`, r.ImportedItems))
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Error struct{ Code string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error.Code
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

// titlesInOrder returns "<status>:<title>" per item in (sort_key) order.
func (e *env) titlesInOrder() []string {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT s.name, w.title FROM work_items w JOIN statuses s ON s.id=w.status_id
		 WHERE w.project_id=$1 ORDER BY w.sort_key COLLATE "C", w.id`, e.pid)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s, ti string
		require.NoError(e.t, rows.Scan(&s, &ti))
		out = append(out, s+":"+ti)
	}
	return out
}

func (e *env) itemID(title string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT id FROM work_items WHERE project_id=$1 AND title=$2`, e.pid, title).Scan(&id))
	return id
}

func TestImportMapsListsLabelsMembersComments(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	r := e.mustImport(e.std(t, ani))
	assert.Equal(t, result{ImportedItems: 5, ImportedComments: 3, Skipped: 1}, r)

	setup := e.itemID("Setup server") // title trimmed
	var due string
	var statusName, priority, typ string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT w.due_date::text, s.name, w.priority, w.type FROM work_items w JOIN statuses s ON s.id=w.status_id WHERE w.id=$1`, setup).
		Scan(&due, &statusName, &priority, &typ))
	assert.Equal(t, "2026-03-06", due, "18:30Z is already the next day in Asia/Jakarta")
	assert.Equal(t, "To Do", statusName)
	assert.Equal(t, "none", priority)
	assert.Equal(t, "task", typ)

	// Mapped member becomes assignee; unmapped (null) member is skipped.
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_assignees WHERE item_id=$1 AND user_id=$2`, setup, ani))
	deploy := e.itemID("Deploy")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_assignees WHERE item_id=$1`, deploy))

	// Labels created: named "Bug" and the unnamed one takes its colour name.
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM labels WHERE project_id=$1 AND name='Bug'`, e.pid))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM labels WHERE project_id=$1 AND name='green'`, e.pid))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_labels WHERE item_id=$1`, setup))

	// Description: two paragraphs, the first with a hardBreak.
	var desc json.RawMessage
	var descText string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT description, description_text FROM work_items WHERE id=$1`, setup).Scan(&desc, &descText))
	assert.JSONEq(t, `{"type":"doc","content":[
		{"type":"paragraph","content":[{"type":"text","text":"Baris 1"},{"type":"hardBreak"},{"type":"text","text":"Baris 2"}]},
		{"type":"paragraph","content":[{"type":"text","text":"Paragraf dua"}]}]}`, string(desc))
	assert.Contains(t, descText, "Paragraf dua")
	assert.Equal(t, 4, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND description IS NULL`, e.pid), "only the card with desc has one")

	// Comments: mapped author -> member comment; unmapped -> system with label.
	var kind string
	var author *uuid.UUID
	var createdAt string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT kind, author_user_id, to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') FROM comments WHERE item_id=$1 AND body_text='Sudah dicek oleh Ani'`, setup).
		Scan(&kind, &author, &createdAt))
	assert.Equal(t, "member", kind)
	assert.Equal(t, ani, *author)
	assert.Equal(t, "2026-02-01T03:04:05", createdAt)
	var label *string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT kind, author_user_id, author_label FROM comments WHERE item_id=$1 AND body_text LIKE 'Catatan dari Budi%'`, setup).
		Scan(&kind, &author, &label))
	assert.Equal(t, "system", kind)
	assert.Nil(t, author)
	assert.Equal(t, "Budi Santoso (Trello)", *label)

	// Activity "imported", no created events or notifications.
	assert.Equal(t, 5, e.count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='imported'`, e.pid))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM notifications`))
}

func TestTrelloReimportSkipsDuplicates(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	first := e.mustImport(p)
	assert.Equal(t, result{ImportedItems: 5, ImportedComments: 3, Skipped: 1}, first)
	// Every imported task carries ('trello', card id) (G65).
	assert.Equal(t, 5, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND import_source='trello' AND import_ref IS NOT NULL`, e.pid))
	var ref string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT import_ref FROM work_items WHERE id=$1`, e.itemID("Deploy")).Scan(&ref))
	assert.Equal(t, "c3", ref)

	second := e.mustImport(p)
	assert.Equal(t, result{ImportedItems: 0, ImportedComments: 0, Skipped: 1, Duplicates: 5}, second)
	assert.Equal(t, 5, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.pid))

	// A deleted task is still a duplicate, counted apart, and never recreated.
	deploy := e.itemID("Deploy")
	rec := e.do("DELETE", "/api/items/"+deploy.String(), nil, e.adm)
	require.Less(t, rec.Code, 300, rec.Body.String())
	require.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE id=$1 AND deleted_at IS NOT NULL`, deploy))
	third := e.mustImport(p)
	assert.Equal(t, result{ImportedItems: 0, ImportedComments: 0, Skipped: 1, Duplicates: 5, DuplicatesDeleted: 1}, third)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND title='Deploy'`, e.pid), "the deleted task is not recreated")

	// A card that was skipped before is imported once its list is mapped.
	p.IncludeArchived = true
	fourth := e.mustImport(p)
	assert.Equal(t, result{ImportedItems: 1, Duplicates: 5, DuplicatesDeleted: 1}, fourth)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND import_ref='c6'`, e.pid))
}

func TestTrelloRepeatedCardIdInOneFileImportsOnce(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	var b map[string]any
	require.NoError(t, json.Unmarshal(p.Board, &b))
	cards := b["cards"].([]any)
	b["cards"] = append(cards, cards[0])
	raw, err := json.Marshal(b)
	require.NoError(t, err)
	p.Board = raw
	r := e.mustImport(p)
	assert.Equal(t, 5, r.ImportedItems)
	assert.Equal(t, 1, r.Duplicates)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND import_ref='c1'`, e.pid))
}

func TestTrelloInvalidCardId422(t *testing.T) {
	for name, id := range map[string]string{"nul": "c\x00x", "3 KB": strings.Repeat("c", 3<<10)} {
		e := newEnv(t)
		ani := e.user("ani@x.test", "Ani", "member")
		p := e.std(t, ani)
		var b map[string]any
		require.NoError(t, json.Unmarshal(p.Board, &b))
		b["cards"].([]any)[4].(map[string]any)["id"] = id
		raw, err := json.Marshal(b)
		require.NoError(t, err)
		p.Board = raw
		rec := e.post(p, e.adm)
		require.Equal(t, 422, rec.Code, "%s: %s", name, rec.Body.String())
		assert.Equal(t, "not_trello", errCode(t, rec))
		assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.pid), name)
	}
}

func TestImportSkipsArchivedUnlessRequested(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	r := e.mustImport(p)
	assert.Equal(t, 5, r.ImportedItems)
	assert.Equal(t, 1, r.Skipped)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE title='Kartu arsip'`))

	e2 := newEnv(t)
	ani2 := e2.user("ani@x.test", "Ani", "member")
	p2 := e2.std(t, ani2)
	p2.IncludeArchived = true
	r2 := e2.mustImport(p2)
	assert.Equal(t, result{ImportedItems: 6, ImportedComments: 3, Skipped: 0}, r2)
	var st string
	require.NoError(t, e2.pool.QueryRow(context.Background(),
		`SELECT s.name FROM work_items w JOIN statuses s ON s.id=w.status_id WHERE w.title='Kartu arsip'`).Scan(&st))
	assert.Equal(t, "Done", st)
}

func TestImportUnmappedListIsSkipped(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	delete(p.ListMap, "l_done")
	r := e.mustImport(p)
	assert.Equal(t, 4, r.ImportedItems)
	assert.Equal(t, 2, r.Skipped, "the card in the unmapped list and the archived card")
}

func TestImportKeepsTrelloOrder(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	// Existing item first: imported ones must sort after it.
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/items", []byte(`{"title":"Sudah ada"}`), e.adm)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	p := e.std(t, ani)
	p.IncludeArchived = true
	e.mustImport(p)
	assert.Equal(t, []string{
		"To Do:Sudah ada",
		"In Progress:Deploy", "In Progress:Perbaiki login", // list pos 8192 first, cards by pos
		"Done:Kartu arsip", "To Do:Tulis dokumen", "To Do:Setup server", // list pos 16384; archived card pos 512 lands in Done
		"Done:Riset awal", // list pos 32768
	}, e.titlesInOrder())
}

func TestImportEmitsSingleResyncEvent(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	var before int64
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT event_seq FROM projects WHERE id=$1`, e.pid).Scan(&before))
	e.mustImport(e.std(t, ani))
	evs, err := events.LoadSince(context.Background(), e.pool, e.pid, before, 100)
	require.NoError(t, err)
	require.Len(t, evs, 1)
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, `{"imported_items":5}`, string(evs[0].Payload))
	require.NotNil(t, evs[0].ActorUserID)
	assert.Equal(t, e.admN, *evs[0].ActorUserID)
}

func TestImportUnknownStatusId422(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	p.ListMap["l_todo"] = uuid.New()
	rec := e.post(p, e.adm)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_mapping", errCode(t, rec))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items`))
}

func TestImportStatusFromOtherProject422(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	_, other := e.project("OTH", false)
	p := e.std(t, ani)
	p.ListMap["l_todo"] = other["To Do"]
	rec := e.post(p, e.adm)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_mapping", errCode(t, rec))
}

func TestImportInvalidMemberOrLabelMode422(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	ghost := uuid.New()
	p.MemberMap["m_ani"] = &ghost
	rec := e.post(p, e.adm)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_mapping", errCode(t, rec))

	// A user who cannot see the private project is not assignable either.
	e.pid, e.st = e.project("PRV", true)
	rec = e.post(e.std(t, ani), e.adm)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_mapping", errCode(t, rec))
	e.addMember(ani)
	e.mustImport(e.std(t, ani))

	p = e.std(t, ani)
	p.LabelMode = "bogus"
	rec = e.post(p, e.adm)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_mapping", errCode(t, rec))
}

func TestImportReusesExistingLabelCaseInsensitive(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/labels", []byte(`{"name":"bUG","color":"#112233"}`), e.adm)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	e.mustImport(e.std(t, ani))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM labels WHERE project_id=$1 AND lower(name)='bug'`, e.pid))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_labels wl JOIN labels l ON l.id=wl.label_id WHERE l.name='bUG'`))
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM labels WHERE project_id=$1`, e.pid))
}

func TestImportLabelModeSkip(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	p := e.std(t, ani)
	p.LabelMode = "skip"
	e.mustImport(p)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM labels`))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_item_labels`))
}

func TestImportDescriptionHardBreakAndTitleRules(t *testing.T) {
	e := newEnv(t)
	board := map[string]any{
		"lists": []any{map[string]any{"id": "l", "pos": 1}},
		"cards": []any{
			map[string]any{"id": "a", "idList": "l", "name": "   ", "desc": "satu\r\ndua\r\n\r\n\r\ntiga", "pos": 1},
			map[string]any{"id": "b", "idList": "l", "name": strings.Repeat("é", 400) + "\x00", "desc": "", "pos": 2},
		},
	}
	raw, _ := json.Marshal(board)
	r := e.mustImport(payload{Board: raw, ListMap: map[string]uuid.UUID{"l": e.st["To Do"]}, LabelMode: "skip"})
	assert.Equal(t, 2, r.ImportedItems)
	var desc json.RawMessage
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT description FROM work_items WHERE title='(tanpa judul)'`).Scan(&desc))
	assert.JSONEq(t, `{"type":"doc","content":[
		{"type":"paragraph","content":[{"type":"text","text":"satu"},{"type":"hardBreak"},{"type":"text","text":"dua"}]},
		{"type":"paragraph","content":[{"type":"text","text":"tiga"}]}]}`, string(desc))
	var n int
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT char_length(title) FROM work_items WHERE title LIKE 'ééé%'`).Scan(&n))
	assert.Equal(t, 300, n)
}

func TestImportNotTrello422(t *testing.T) {
	e := newEnv(t)
	for _, board := range []string{`{"foo":1}`, `{"lists":[]}`, `{"cards":[]}`, `[]`, `null`} {
		rec := e.post(payload{Board: json.RawMessage(board), LabelMode: "skip"}, e.adm)
		assert.Equal(t, 422, rec.Code, board)
		assert.Equal(t, "not_trello", errCode(t, rec), board)
	}
}

func TestImportTooManyCards422(t *testing.T) {
	e := newEnv(t)
	cards := make([]map[string]any, 5001)
	for i := range cards {
		cards[i] = map[string]any{"id": fmt.Sprint(i), "idList": "l", "name": "x", "pos": i}
	}
	board, _ := json.Marshal(map[string]any{"lists": []any{map[string]any{"id": "l", "pos": 1}}, "cards": cards})
	rec := e.post(payload{Board: board, ListMap: map[string]uuid.UUID{"l": e.st["To Do"]}, LabelMode: "skip"}, e.adm)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "import_too_large", errCode(t, rec))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items`))
}

func TestImportBodyOver20MiB413(t *testing.T) {
	e := newEnv(t)
	body := []byte(`{"board":{"lists":[],"cards":[],"pad":"` + strings.Repeat("a", 21<<20) + `"}}`)
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/import/trello", body, e.adm)
	assert.Equal(t, 413, rec.Code)
	assert.Equal(t, "payload_too_large", errCode(t, rec))
}

func TestImportRejectsUnknownTopLevelField(t *testing.T) {
	e := newEnv(t)
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/import/trello", []byte(`{"board":{"lists":[],"cards":[]},"bogus":1}`), e.adm)
	assert.Equal(t, 400, rec.Code)
	assert.Equal(t, "invalid_json", errCode(t, rec))
}

func TestImportAdminOnlyAndHiddenProject(t *testing.T) {
	e := newEnv(t)
	ani := e.user("ani@x.test", "Ani", "member")
	mc := e.login("ani@x.test")
	rec := e.post(e.std(t, ani), mc)
	assert.Equal(t, 403, rec.Code)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items`))

	// Admins get no bypass: a private project they are not in is a 404.
	body, _ := json.Marshal(map[string]any{"name": "Rahasia", "key": "SEC", "is_private": true})
	rec = e.do("POST", "/api/projects", body, e.adm)
	require.Equal(t, 201, rec.Code)
	var pr struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pr))
	_, err := e.pool.Exec(context.Background(), `DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, pr.ID, e.admN)
	require.NoError(t, err)
	e.pid = pr.ID
	rec = e.post(e.std(t, ani), e.adm)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errCode(t, rec))
	rec = e.do("POST", "/api/projects/"+uuid.NewString()+"/import/trello", []byte(`{}`), e.adm)
	assert.Equal(t, 404, rec.Code)
}

func (e *env) importRaw(board string) (*httptest.ResponseRecorder, payload) {
	p := payload{Board: json.RawMessage(board), ListMap: map[string]uuid.UUID{"l": e.st["To Do"]}, LabelMode: "skip"}
	return e.post(p, e.adm), p
}

func TestImportCountCapsRejectBeforeDecoding(t *testing.T) {
	e := newEnv(t)
	list := `{"id":"l","pos":1}`
	rep := func(s string, n int) string { return strings.TrimSuffix(strings.Repeat(s+",", n), ",") }
	cases := map[string]string{
		"cards":   `{"lists":[` + list + `],"cards":[` + rep(`{}`, 6000) + `]}`,
		"actions": `{"lists":[` + list + `],"cards":[],"actions":[` + rep(`{}`, 50001) + `]}`,
		"members": `{"lists":[` + list + `],"cards":[],"members":[` + rep(`{}`, 1001) + `]}`,
		"labels":  `{"lists":[` + list + `],"cards":[],"labels":[` + rep(`{}`, 1001) + `]}`,
		"lists":   `{"lists":[` + rep(`{}`, 1001) + `],"cards":[]}`,
	}
	for name, board := range cases {
		rec, _ := e.importRaw(board)
		assert.Equal(t, 422, rec.Code, name)
		assert.Equal(t, "import_too_large", errCode(t, rec), name)
	}
}

func TestParseBoardStopsAtCap(t *testing.T) {
	// The cap trips while streaming: far fewer than all elements are kept.
	raw := json.RawMessage(`{"lists":[],"cards":[` + strings.TrimSuffix(strings.Repeat(`{},`, 1_000_000), ",") + `]}`)
	b, err := trello.ParseBoardForTest(raw)
	require.Error(t, err)
	assert.LessOrEqual(t, len(b.Cards), trello.MaxCards)
}

func TestImportCommentsPerCardCapped(t *testing.T) {
	e := newEnv(t)
	var acts []string
	for i := 0; i < 1005; i++ {
		acts = append(acts, fmt.Sprintf(`{"type":"commentCard","date":"2026-02-01T00:00:00.000Z","data":{"text":"k%d","card":{"id":"c"}},"memberCreator":{"fullName":"X"}}`, i))
	}
	rec, _ := e.importRaw(`{"lists":[{"id":"l","pos":1}],"cards":[{"id":"c","idList":"l","name":"A","pos":1}],"actions":[` + strings.Join(acts, ",") + `]}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, 1000, e.count(`SELECT count(*) FROM comments`))
}

func TestImportHugeManyLineTextFitsDocLimit(t *testing.T) {
	e := newEnv(t)
	text := strings.Repeat("a\\n", 16000) // thousands of short lines -> text+hardBreak nodes
	rec, _ := e.importRaw(`{"lists":[{"id":"l","pos":1}],"cards":[{"id":"c","idList":"l","name":"A","desc":"` + text + `","pos":1}],` +
		`"actions":[{"type":"commentCard","date":"2026-02-01T00:00:00.000Z","data":{"text":"` + text + `","card":{"id":"c"}},"memberCreator":{"fullName":"X"}}]}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var dl, cl int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT octet_length(description::text) FROM work_items`).Scan(&dl))
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT octet_length(body::text) FROM comments`).Scan(&cl))
	assert.Greater(t, dl, 1000)
	assert.LessOrEqual(t, dl, richtext.MaxDocBytes)
	assert.Greater(t, cl, 1000)
	assert.LessOrEqual(t, cl, richtext.MaxDocBytes)
}
