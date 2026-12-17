package items_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
}

// testNow is the items handlers' clock: 15 Des 2026, 10:00 WIB. Only the
// ended-cycle rule reads it, so the cycle fixtures keep their meaning.
var testNow = time.Date(2026, 12, 15, 3, 0, 0, 0, time.UTC)

func newEnv(t *testing.T, hooks items.Hooks) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	h := server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, ItemHooks: hooks, Now: func() time.Time { return testNow },
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	return &env{t: t, pool: pool, h: h}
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

func (e *env) do(method, path, body string, c *http.Cookie, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) login(email string) *http.Cookie {
	e.t.Helper()
	rec := e.do("POST", "/api/auth/login", `{"email":"`+email+`","password":"rahasia123"}`, nil)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.t.Fatal("no cookie")
	return nil
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Error struct{ Code string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error.Code
}

type project struct {
	ID  uuid.UUID `json:"id"`
	Key string    `json:"key"`
}

func (e *env) project(c *http.Cookie, key string, private bool) project {
	e.t.Helper()
	body, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", string(body), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p project
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

func (e *env) statusID(p project, category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: p.ID, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

func (e *env) create(c *http.Cookie, p project, body string, hdr ...string) (*httptest.ResponseRecorder, items.DTO) {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items", body, c, hdr...)
	var d items.DTO
	if rec.Code == 201 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	}
	return rec, d
}

func (e *env) mustCreate(c *http.Cookie, p project, body string) items.DTO {
	e.t.Helper()
	rec, d := e.create(c, p, body)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	return d
}

func (e *env) patch(c *http.Cookie, id uuid.UUID, body string, hdr ...string) (*httptest.ResponseRecorder, items.DTO) {
	e.t.Helper()
	rec := e.do("PATCH", "/api/items/"+id.String(), body, c, hdr...)
	var d items.DTO
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	}
	return rec, d
}

func (e *env) events(p project) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, p.ID, 0, 1000)
	require.NoError(e.t, err)
	return evs
}

func eventsOfType(evs []events.Event, typ string) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

type detail struct {
	Item     items.DTO        `json:"item"`
	Comments []any            `json:"comments"`
	Activity []items.Activity `json:"activity"`
}

func (e *env) get(c *http.Cookie, id uuid.UUID) (*httptest.ResponseRecorder, detail) {
	rec := e.do("GET", "/api/items/"+id.String(), "", c)
	var d detail
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	}
	return rec, d
}

func doc(text string) string {
	return `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"` + text + `"}]}]}`
}

func TestCreateItemDefaultsAndNumbering(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	a := e.mustCreate(c, p, `{"title":"  Pertama  "}`)
	b := e.mustCreate(c, p, `{"title":"Kedua"}`)
	assert.Equal(t, "BIL-1", a.Key)
	assert.Equal(t, "BIL-2", b.Key)
	assert.Equal(t, int32(1), a.Number)
	assert.Equal(t, "Pertama", a.Title)
	assert.Equal(t, "task", a.Type)
	assert.Equal(t, "none", a.Priority)
	assert.Equal(t, e.statusID(p, "unstarted"), a.StatusID)
	assert.Equal(t, int64(1), a.Version)
	assert.Equal(t, adminID, a.CreatedBy)
	assert.Nil(t, a.Requester)
	assert.Nil(t, a.Bug)
	assert.Nil(t, a.DueDate)
	assert.NotNil(t, a.AssigneeIDs)
	assert.Less(t, a.SortKey, b.SortKey, "new items sort after the last one")

	// creator follows; activity "created" logged
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_followers WHERE item_id=$1 AND user_id=$2`, a.ID, adminID))
	rec, d := e.get(c, a.ID)
	require.Equal(t, 200, rec.Code)
	require.Len(t, d.Activity, 1)
	assert.Equal(t, "created", d.Activity[0].Kind)
	assert.Equal(t, "Admin", *d.Activity[0].ActorLabel)
	assert.Equal(t, []any{}, d.Comments)
}

func TestCreateEmitsItemCreatedWithDTO(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	rec, it := e.create(c, p, `{"title":"Halo","type":"bug","priority":"high","due_date":"2026-12-31"}`, "X-Client-Mutation-Id", "cm-1")
	require.Equal(t, 201, rec.Code)
	assert.Equal(t, "2026-12-31", *it.DueDate)
	assert.NotNil(t, it.Bug, "bug items carry a bug object")

	evs := eventsOfType(e.events(p), events.ItemCreated)
	require.Len(t, evs, 1)
	assert.Equal(t, it.ID, evs[0].EntityID)
	assert.Equal(t, int64(1), evs[0].Version)
	assert.Equal(t, "cm-1", evs[0].ClientMutationID)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(evs[0].Payload, &payload))
	assert.Equal(t, it.ID, payload.ID)
	assert.Equal(t, "BIL-1", payload.Key)
	assert.Equal(t, "Halo", payload.Title)
	// item.created is emitted after the hooks, so after the activity row
	var order []string
	for _, ev := range e.events(p) {
		order = append(order, ev.Type)
	}
	assert.Equal(t, []string{events.ActivityCreated, events.ItemCreated}, order)
}

func TestCreateValidation(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	other := e.user("o@x.test", "Other", "member")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	p2 := e.project(c, "OTH", false)
	var foreignLabel struct{ ID uuid.UUID }
	rec := e.do("POST", "/api/projects/"+p2.ID.String()+"/labels", `{"name":"x","color":"#aabbcc"}`, c)
	require.Equal(t, 201, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &foreignLabel))
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE users SET deactivated_at=now() WHERE id=$1`, other)
		return err
	}))

	cases := []struct{ body, code string }{
		{`{"title":"   "}`, "invalid_title"},
		{`{"title":"` + strings.Repeat("x", 301) + `"}`, "invalid_title"},
		{`{"title":"a","type":"epic"}`, "invalid_type"},
		{`{"title":"a","priority":"p0"}`, "invalid_priority"},
		{`{"title":"a","due_date":"31-12-2026"}`, "invalid_due_date"},
		{`{"title":"a","sort_key":"!!"}`, "invalid_sort_key"},
		{`{"title":"a","requester_name":"` + strings.Repeat("n", 101) + `"}`, "invalid_requester_name"},
		{`{"title":"a","requester_email":"sari@"}`, "invalid_requester_email"},
		{`{"title":"a","assignee_ids":["` + other.String() + `"]}`, "invalid_assignee"},
		{`{"title":"a","assignee_ids":["` + uuid.NewString() + `"]}`, "invalid_assignee"},
		{`{"title":"a","label_ids":["` + foreignLabel.ID.String() + `"]}`, "invalid_label"},
		{`{"title":"a","status_id":"` + uuid.NewString() + `"}`, "invalid_status"},
		{`{"title":"a","status_id":"` + e.statusID(p2, "started").String() + `"}`, "invalid_status"},
	}
	for _, tc := range cases {
		rec, _ := e.create(c, p, tc.body)
		assert.Equal(t, 422, rec.Code, tc.body)
		assert.Equal(t, tc.code, errCode(t, rec), tc.body)
	}
	rec, _ = e.create(c, p, `{"title":"a"}`, "X-Client-Mutation-Id", strings.Repeat("m", 65))
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_mutation_id", errCode(t, rec))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items`))
	// a failed create must not burn a number
	assert.Equal(t, "BIL-1", e.mustCreate(c, p, `{"title":"ok"}`).Key)
}

func TestCreateInDoneOrAwaitingRejected(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	for _, cat := range []string{"awaiting_confirmation", "done", "cancelled"} {
		rec, _ := e.create(c, p, `{"title":"x","status_id":"`+e.statusID(p, cat).String()+`"}`)
		assert.Equal(t, 422, rec.Code, cat)
		assert.Equal(t, "invalid_initial_status", errCode(t, rec), cat)
	}
	started := e.statusID(p, "started")
	_, it := e.create(c, p, `{"title":"x","status_id":"`+started.String()+`"}`)
	assert.Equal(t, started, it.StatusID)
}

func TestPatchDescriptionVersionConflict409(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)

	// description without expected_description_rev
	rec, _ := e.patch(c, it.ID, `{"description":`+doc("a")+`}`)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "reload_required", errCode(t, rec))

	// expected_version is still accepted (alias for one release) but not checked
	rec, d := e.patch(c, it.ID, `{"description":`+doc("Halo dunia")+`,"expected_description_rev":0,"expected_version":99}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, int64(2), d.Version)
	var text string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT description_text FROM work_items WHERE id=$1`, it.ID).Scan(&text))
	assert.Equal(t, "Halo dunia", text)

	// stale description_rev -> 409 with the current full DTO
	rec, _ = e.patch(c, it.ID, `{"description":`+doc("Basi")+`,"expected_description_rev":0}`)
	require.Equal(t, 409, rec.Code)
	var body struct {
		Error struct{ Code string }
		Item  fullItem
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "version_conflict", body.Error.Code)
	assert.Contains(t, rec.Body.String(), "Task sudah diubah orang lain. Muat ulang lalu coba lagi.")
	assert.Equal(t, int64(2), body.Item.Version)
	assert.JSONEq(t, doc("Halo dunia"), string(body.Item.Description))
	assert.Len(t, eventsOfType(e.events(p), events.ItemUpdated), 1, "a conflict emits nothing")

	rec, _ = e.patch(c, it.ID, `{"description":{"type":"nope"},"expected_description_rev":1}`)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_description", errCode(t, rec))

	// description null clears
	rec, _ = e.patch(c, it.ID, `{"description":null,"expected_description_rev":1}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	full := decodeFull(t, rec.Body.Bytes())
	assert.JSONEq(t, `null`, string(full.Description))
	assert.Equal(t, int64(3), full.Version)
	assert.Equal(t, int32(2), *full.DescriptionRev)
	assert.False(t, *full.HasDescription)
}

// fullItem decodes an item JSON with the description fields, whatever the DTO
// shape: pointers tell "absent" from zero.
type fullItem struct {
	items.DTO
	Description    json.RawMessage `json:"description"`
	HasDescription *bool           `json:"has_description"`
	DescriptionRev *int32          `json:"description_rev"`
}

func decodeFull(t *testing.T, b []byte) fullItem {
	t.Helper()
	var f fullItem
	require.NoError(t, json.Unmarshal(b, &f), string(b))
	require.NotNil(t, f.HasDescription, "has_description missing: %s", b)
	require.NotNil(t, f.DescriptionRev, "description_rev missing: %s", b)
	return f
}

// keysOf returns the top-level keys of a JSON object.
func keysOf(t *testing.T, b []byte) map[string]json.RawMessage {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(b, &m), string(b))
	return m
}

// setDescription stores a description directly (rev untouched), as Fase-1
// data that existed before the update.
func (e *env) setDescription(id uuid.UUID, text string) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(),
		`UPDATE work_items SET description=$2::jsonb, description_text=$3 WHERE id=$1`, id, doc(text), text)
	require.NoError(e.t, err)
}

type storedDesc struct {
	Text    string
	Doc     string
	Rev     int32
	Version int64
}

func (e *env) stored(id uuid.UUID) storedDesc {
	e.t.Helper()
	var s storedDesc
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT description_text, coalesce(description::text,'null'), description_rev, version FROM work_items WHERE id=$1`, id).
		Scan(&s.Text, &s.Doc, &s.Rev, &s.Version))
	return s
}

func (e *env) eventSeq(p project) int64 {
	e.t.Helper()
	var n int64
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT event_seq FROM projects WHERE id=$1`, p.ID).Scan(&n))
	return n
}

func TestSnapshotItemsAreLean(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	with := e.mustCreate(c, p, `{"title":"Dengan deskripsi"}`)
	e.mustCreate(c, p, `{"title":"Tanpa deskripsi"}`)
	e.setDescription(with.ID, "Ada isinya")

	rec := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, rec.Code)
	var snap struct {
		Items []json.RawMessage `json:"items"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	require.Len(t, snap.Items, 2)
	got := map[string]bool{}
	for _, raw := range snap.Items {
		m := keysOf(t, raw)
		assert.NotContains(t, m, "description", "snapshot items are lean")
		f := decodeFull(t, raw)
		assert.Equal(t, int32(0), *f.DescriptionRev)
		got[f.Title] = *f.HasDescription
	}
	assert.Equal(t, map[string]bool{"Dengan deskripsi": true, "Tanpa deskripsi": false}, got)
}

func TestItemEventsAreLean(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)
	e.setDescription(it.ID, "Isi")

	created := eventsOfType(e.events(p), events.ItemCreated)
	require.Len(t, created, 1)
	assert.NotContains(t, keysOf(t, created[0].Payload), "description")

	rec, _ := e.patch(c, it.ID, `{"title":"Dua"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotContains(t, keysOf(t, rec.Body.Bytes()), "description", "a title PATCH answers with the lean DTO")
	ups := eventsOfType(e.events(p), events.ItemUpdated)
	require.Len(t, ups, 1)
	assert.NotContains(t, keysOf(t, ups[0].Payload), "description")
	f := decodeFull(t, ups[0].Payload)
	assert.True(t, *f.HasDescription)
	assert.Equal(t, int32(0), *f.DescriptionRev)
	assert.Equal(t, "Dua", f.Title)
}

func TestGetItemReturnsFullDTO(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)
	e.setDescription(it.ID, "Isi lengkap")

	rec := e.do("GET", "/api/items/"+it.ID.String(), "", c)
	require.Equal(t, 200, rec.Code)
	var body struct {
		Item json.RawMessage `json:"item"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	f := decodeFull(t, body.Item)
	assert.JSONEq(t, doc("Isi lengkap"), string(f.Description))
	assert.Equal(t, int32(0), *f.DescriptionRev)
	assert.True(t, *f.HasDescription)
	assert.Equal(t, "Satu", f.Title)
}

func TestPatchDescriptionBumpsRevOnlyWhenChanged(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)
	assert.Equal(t, int32(0), e.stored(it.ID).Rev)

	rec, _ := e.patch(c, it.ID, `{"description":`+doc("Baru")+`,"expected_description_rev":0}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Contains(t, keysOf(t, rec.Body.Bytes()), "description")
	f := decodeFull(t, rec.Body.Bytes())
	assert.Equal(t, int32(1), *f.DescriptionRev)
	assert.JSONEq(t, doc("Baru"), string(f.Description))
	assert.True(t, *f.HasDescription)

	// the same doc again: no change, rev stays
	rec, _ = e.patch(c, it.ID, `{"description":`+doc("Baru")+`,"expected_description_rev":1}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	f = decodeFull(t, rec.Body.Bytes())
	assert.Equal(t, int32(1), *f.DescriptionRev)
	assert.JSONEq(t, doc("Baru"), string(f.Description))

	// a title-only PATCH leaves the rev and answers lean
	rec, _ = e.patch(c, it.ID, `{"title":"Dua"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotContains(t, keysOf(t, rec.Body.Bytes()), "description")
	f = decodeFull(t, rec.Body.Bytes())
	assert.Equal(t, int32(1), *f.DescriptionRev)
	assert.Equal(t, int32(1), e.stored(it.ID).Rev)

	// the description event carries the new rev, not the doc
	ups := eventsOfType(e.events(p), events.ItemUpdated)
	require.Len(t, ups, 2)
	assert.NotContains(t, keysOf(t, ups[0].Payload), "description")
	assert.Equal(t, int32(1), *decodeFull(t, ups[0].Payload).DescriptionRev)
}

const msgReloadRequired = "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi."

func TestPatchDescriptionWithoutExpectedRev409ReloadRequired(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)
	rec, _ := e.patch(c, it.ID, `{"description":`+doc("Asli")+`,"expected_description_rev":0}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	before, seq := e.stored(it.ID), e.eventSeq(p)
	require.Equal(t, int32(1), before.Rev)

	rec, _ = e.patch(c, it.ID, fmt.Sprintf(`{"description":%s,"expected_version":%d}`, doc("Baru"), before.Version))
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "reload_required", errCode(t, rec))
	var b struct {
		Error struct{ Message string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	assert.Equal(t, msgReloadRequired, b.Error.Message)
	assert.Equal(t, before, e.stored(it.ID), "nothing written")
	assert.Equal(t, seq, e.eventSeq(p), "no event")

	// also with other fields: the gate runs before any other work
	rec, _ = e.patch(c, it.ID, `{"title":"Lain","description":`+doc("Baru")+`}`)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "reload_required", errCode(t, rec))
	assert.Equal(t, before, e.stored(it.ID))
	assert.Equal(t, seq, e.eventSeq(p))

	// The most dangerous old-tab shape: "save empty" as a JSON null.
	rec, _ = e.patch(c, it.ID, fmt.Sprintf(`{"description":null,"expected_version":%d}`, before.Version))
	assert.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "reload_required", errCode(t, rec))
	assert.Equal(t, before, e.stored(it.ID), "the description is not cleared")
	assert.Equal(t, seq, e.eventSeq(p))
}

func TestPatchDescriptionStaleRev409VersionConflictFullDTO(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)
	rec, _ := e.patch(c, it.ID, `{"description":`+doc("Punya orang lain")+`,"expected_description_rev":0}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	before, seq := e.stored(it.ID), e.eventSeq(p)

	rec, _ = e.patch(c, it.ID, `{"description":`+doc("Punyaku")+`,"expected_description_rev":0}`)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "version_conflict", errCode(t, rec))
	var body struct {
		Item json.RawMessage `json:"item"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	f := decodeFull(t, body.Item)
	assert.JSONEq(t, doc("Punya orang lain"), string(f.Description))
	assert.Equal(t, int32(1), *f.DescriptionRev)
	assert.Equal(t, before, e.stored(it.ID))
	assert.Equal(t, seq, e.eventSeq(p))
}

// Review Focus 2: a Fase-1 bundle still open after the api update sends
// exactly these bodies. It can still edit the title, but can never overwrite
// a description (it does not know description_rev).
func TestFaseOneBundleCannotWriteDescriptionButCanEditTitle(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Lama"}`)
	e.setDescription(it.ID, "Deskripsi yang sudah ada")
	orig := e.stored(it.ID)

	cm := "X-Client-Mutation-Id"
	rec, _ := e.patch(c, it.ID, `{"title":"Baru"}`, cm, uuid.NewString())
	require.Equal(t, 200, rec.Code, rec.Body.String())
	after := e.stored(it.ID)
	assert.Equal(t, orig.Doc, after.Doc, "description untouched")
	assert.Equal(t, orig.Text, after.Text)
	assert.Equal(t, int32(0), after.Rev)
	assert.Equal(t, orig.Version+1, after.Version)
	var title string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT title FROM work_items WHERE id=$1`, it.ID).Scan(&title))
	assert.Equal(t, "Baru", title)

	seq := e.eventSeq(p)
	rec, _ = e.patch(c, it.ID, fmt.Sprintf(`{"description":%s,"expected_version":%d}`, doc("Timpa"), after.Version), cm, uuid.NewString())
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "reload_required", errCode(t, rec))
	assert.Contains(t, rec.Body.String(), msgReloadRequired)
	assert.Equal(t, after, e.stored(it.ID), "description, description_rev and version unchanged")
	assert.Equal(t, seq, e.eventSeq(p))
}

func TestPatchOtherFieldsLastWriteWins(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)

	rec, d := e.patch(c, it.ID, `{"title":"Dua","priority":"urgent","type":"feature","due_date":"2027-01-05"}`,
		"X-Client-Mutation-Id", "cm-9")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, int64(2), d.Version)
	assert.Equal(t, "Dua", d.Title)
	// a second writer with no version at all still wins
	rec, d = e.patch(c, it.ID, `{"title":"Tiga","due_date":null}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, int64(3), d.Version)
	assert.Nil(t, d.DueDate)
	assert.Equal(t, "urgent", d.Priority)

	ups := eventsOfType(e.events(p), events.ItemUpdated)
	require.Len(t, ups, 2)
	assert.Equal(t, "cm-9", ups[0].ClientMutationID)
	assert.Equal(t, int64(3), ups[1].Version)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(ups[1].Payload, &payload))
	assert.Equal(t, "Tiga", payload.Title)

	_, det := e.get(c, it.ID)
	var kinds []string
	for _, a := range det.Activity {
		kinds = append(kinds, a.Kind)
	}
	assert.Equal(t, []string{"created", "title_changed", "type_changed", "priority_changed", "due_changed", "title_changed", "due_changed"}, kinds)
	assert.JSONEq(t, `{"from":"Satu","to":"Dua"}`, string(det.Activity[1].Data))

	// validation codes
	for body, code := range map[string]string{
		`{"title":""}`: "invalid_title", `{"type":"x"}`: "invalid_type", `{"priority":"x"}`: "invalid_priority",
		`{"due_date":"nope"}`: "invalid_due_date", `{"bug":{"severity":"huge"}}`: "invalid_bug_field",
		`{"bug":{"environment":"moon"}}`: "invalid_bug_field", `{"requester_name":"` + strings.Repeat("n", 101) + `"}`: "invalid_requester_name",
	} {
		rec, _ := e.patch(c, it.ID, body)
		assert.Equal(t, 422, rec.Code, body)
		assert.Equal(t, code, errCode(t, rec), body)
	}
	rec, d = e.patch(c, it.ID, `{"bug":{"severity":"major","steps":"klik tombol"}}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "major", *d.Bug.Severity)
	assert.Nil(t, d.Bug.Environment)
}

func TestPatchNoChangeDoesNotBumpOrEmit(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu","priority":"low"}`)
	before := len(e.events(p))
	rec, d := e.patch(c, it.ID, `{"title":"Satu","priority":"low","assignee_ids":[],"label_ids":[],"due_date":null}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, int64(1), d.Version)
	rec, d = e.patch(c, it.ID, `{}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, int64(1), d.Version)
	assert.Equal(t, before, len(e.events(p)))
}

func TestPatchStatusRejectedUseMove(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"Satu"}`)
	rec, _ := e.patch(c, it.ID, `{"status_id":"`+e.statusID(p, "started").String()+`"}`)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "use_move", errCode(t, rec))
	_, d := e.get(c, it.ID)
	assert.Equal(t, it.StatusID, d.Item.StatusID)
}

func TestRequesterEmailNormalizedAndValidated(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	it := e.mustCreate(c, p, `{"title":"x","requester_email":" Sari@Kantor.ID "}`)
	require.NotNil(t, it.Requester)
	assert.Equal(t, "sari@kantor.id", it.Requester.Email)
	assert.Equal(t, "sari", it.Requester.Name, "name defaults to the local part")
	assert.Nil(t, it.Requester.Confirmation)
	assert.Nil(t, it.Requester.LastEmail)

	for _, bad := range []string{"sari@", "sari", "Sari <sari@kantor.id>", "a b@x.id", "@x.id"} {
		rec, _ := e.create(c, p, `{"title":"x","requester_email":"`+bad+`"}`)
		assert.Equal(t, 422, rec.Code, bad)
		assert.Equal(t, "invalid_requester_email", errCode(t, rec), bad)
		rec, _ = e.patch(c, it.ID, `{"requester_email":"`+bad+`"}`)
		assert.Equal(t, 422, rec.Code, bad)
		assert.Equal(t, "invalid_requester_email", errCode(t, rec), bad)
	}
	recMsg := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"x","requester_email":"sari@"}`, c)
	assert.Contains(t, recMsg.Body.String(), "Format email pemohon tidak valid")

	rec2, d := e.patch(c, it.ID, `{"requester_email":"  BUDI@Kantor.id ","requester_name":" Budi S "}`)
	require.Equal(t, 200, rec2.Code)
	assert.Equal(t, "budi@kantor.id", d.Requester.Email)
	assert.Equal(t, "Budi S", d.Requester.Name)

	// clearing the email keeps the name; clearing the name too removes the requester
	rec2, d = e.patch(c, it.ID, `{"requester_email":null}`)
	require.Equal(t, 200, rec2.Code)
	require.NotNil(t, d.Requester)
	assert.Equal(t, "", d.Requester.Email)
	rec2, d = e.patch(c, it.ID, `{"requester_name":null}`)
	require.Equal(t, 200, rec2.Code)
	assert.Nil(t, d.Requester)
	cleared := d.Version
	rec2, d = e.patch(c, it.ID, `{"requester_email":""}`)
	require.Equal(t, 200, rec2.Code)
	assert.Equal(t, cleared, d.Version, "clearing an already-empty email changes nothing")
}

func TestChangingRequesterEmailRevokesLinks(t *testing.T) {
	var hookCalls []items.DTO
	e := newEnv(t, items.Hooks{OnRequestersChanged: func(_ context.Context, _ pgx.Tx, it items.DTO, _ items.RequestersChange, _ items.Actor) error {
		hookCalls = append(hookCalls, it)
		return nil
	}})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","requester_email":"sari@kantor.id"}`)
	addLink := func(email string) {
		_, err := e.pool.Exec(context.Background(),
			`INSERT INTO requester_links (id, item_id, email, token_hash) VALUES ($1,$2,$3,$4)`, uuid.New(), it.ID, email, uuid.NewString())
		require.NoError(t, err)
	}
	addLink("sari@kantor.id")
	addLink("sari@kantor.id")
	live := func() int {
		return e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND revoked_at IS NULL`, it.ID)
	}

	// same address (different case) is not a change
	_, _ = e.patch(c, it.ID, `{"requester_email":"SARI@kantor.id"}`)
	assert.Equal(t, 2, live())

	rec, _ := e.patch(c, it.ID, `{"requester_email":"budi@kantor.id"}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, 0, live())
	assert.Empty(t, hookCalls, "hook only fires while awaiting_confirmation")

	addLink("budi@kantor.id")
	rec, _ = e.patch(c, it.ID, `{"requester_email":null}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, 0, live())
	_, det := e.get(c, it.ID)
	assert.Equal(t, "requester_changed", det.Activity[len(det.Activity)-1].Kind)

	// awaiting_confirmation: hook fires on a new address, clearing is refused
	rec, _ = e.patch(c, it.ID, `{"requester_email":"sari@kantor.id"}`)
	require.Equal(t, 200, rec.Code)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET status_id=$2 WHERE id=$1`, it.ID, e.statusID(p, "awaiting_confirmation"))
	require.NoError(t, err)
	rec, _ = e.patch(c, it.ID, `{"requester_email":null}`)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "requester_required", errCode(t, rec))
	assert.Contains(t, rec.Body.String(), "Task ini perlu email pemohon. Isi email pemohon dulu.")
	rec, d := e.patch(c, it.ID, `{"requester_email":"baru@kantor.id"}`)
	require.Equal(t, 200, rec.Code)
	require.Len(t, hookCalls, 1)
	assert.Equal(t, "baru@kantor.id", hookCalls[0].Requester.Email)
	assert.Equal(t, d.Version, hookCalls[0].Version)
}

func TestAssigningCallsOnAssignedHook(t *testing.T) {
	type call struct {
		item  items.DTO
		ids   []uuid.UUID
		actor items.Actor
	}
	var calls []call
	e := newEnv(t, items.Hooks{OnAssigned: func(_ context.Context, _ pgx.Tx, it items.DTO, ids []uuid.UUID, a items.Actor) error {
		calls = append(calls, call{it, ids, a})
		return nil
	}})
	adminID := e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	raka := e.user("r@x.test", "Raka", "member")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	it := e.mustCreate(c, p, `{"title":"x","assignee_ids":["`+mia.String()+`"]}`)
	require.Len(t, calls, 1)
	assert.Equal(t, []uuid.UUID{mia}, calls[0].ids)
	assert.Equal(t, it.ID, calls[0].item.ID)
	assert.Equal(t, adminID, *calls[0].actor.UserID)
	assert.Equal(t, "Admin", calls[0].actor.Label)
	assert.Equal(t, "member", calls[0].actor.Kind)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_followers WHERE item_id=$1 AND user_id=$2`, it.ID, mia))

	// only newly added ids are passed
	rec, d := e.patch(c, it.ID, `{"assignee_ids":["`+mia.String()+`","`+raka.String()+`"]}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.Len(t, calls, 2)
	assert.Equal(t, []uuid.UUID{raka}, calls[1].ids)
	assert.ElementsMatch(t, []uuid.UUID{mia, raka}, d.AssigneeIDs)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_followers WHERE item_id=$1 AND user_id=$2`, it.ID, raka))

	// removal: no hook, activity logged, follower stays
	rec, d = e.patch(c, it.ID, `{"assignee_ids":["`+raka.String()+`"]}`)
	require.Equal(t, 200, rec.Code)
	assert.Len(t, calls, 2)
	assert.Equal(t, []uuid.UUID{raka}, d.AssigneeIDs)
	_, det := e.get(c, it.ID)
	var kinds []string
	for _, a := range det.Activity {
		kinds = append(kinds, a.Kind)
	}
	assert.Equal(t, []string{"created", "assignee_added", "assignee_removed"}, kinds)
}

func TestAssigneeHookErrorRollsBack(t *testing.T) {
	e := newEnv(t, items.Hooks{OnAssigned: func(context.Context, pgx.Tx, items.DTO, []uuid.UUID, items.Actor) error {
		return assert.AnError
	}})
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	rec, _ := e.create(c, p, `{"title":"x","assignee_ids":["`+mia.String()+`"]}`)
	assert.Equal(t, 500, rec.Code)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items`))
	assert.Empty(t, e.events(p))
}

func TestLabelsAndAssigneeValidationOnPatch(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	p2 := e.project(c, "OTH", false)
	mk := func(pr project, name string) uuid.UUID {
		rec := e.do("POST", "/api/projects/"+pr.ID.String()+"/labels", `{"name":"`+name+`","color":"#aabbcc"}`, c)
		require.Equal(t, 201, rec.Code)
		var l struct{ ID uuid.UUID }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &l))
		return l.ID
	}
	l1, l2, foreign := mk(p, "ui"), mk(p, "api"), mk(p2, "x")
	it := e.mustCreate(c, p, `{"title":"x","label_ids":["`+l1.String()+`"]}`)
	assert.Equal(t, []uuid.UUID{l1}, it.LabelIDs)

	rec, _ := e.patch(c, it.ID, `{"label_ids":["`+foreign.String()+`"]}`)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_label", errCode(t, rec))
	rec, _ = e.patch(c, it.ID, `{"assignee_ids":["`+uuid.NewString()+`"]}`)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_assignee", errCode(t, rec))

	rec, d := e.patch(c, it.ID, `{"label_ids":["`+l2.String()+`"]}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, []uuid.UUID{l2}, d.LabelIDs)
	_, det := e.get(c, it.ID)
	var got []string
	for _, a := range det.Activity {
		got = append(got, a.Kind)
	}
	assert.Equal(t, []string{"created", "label_added", "label_removed"}, got)
	assert.JSONEq(t, `{"label_id":"`+l1.String()+`","name":"ui"}`, string(det.Activity[2].Data))
}

func TestPrivateProjectItemsForbidden404(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.project(ac, "SEC", true)
	it := e.mustCreate(ac, p, `{"title":"rahasia"}`)

	rec, _ := e.create(mc, p, `{"title":"x"}`)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errCode(t, rec))

	hiddenBody := ""
	for _, tc := range []struct{ method, body string }{{"GET", ""}, {"PATCH", `{"title":"x"}`}, {"DELETE", ""}} {
		rec := e.do(tc.method, "/api/items/"+it.ID.String(), tc.body, mc)
		assert.Equal(t, 404, rec.Code, tc.method)
		assert.Equal(t, "item_not_found", errCode(t, rec), tc.method)
		assert.Contains(t, rec.Body.String(), "Task tidak ditemukan", tc.method)
		hiddenBody = rec.Body.String()
	}
	// an unknown id is indistinguishable
	rec = e.do("GET", "/api/items/"+uuid.NewString(), "", mc)
	assert.Equal(t, hiddenBody, rec.Body.String())
	rec = e.do("GET", "/api/items/not-a-uuid", "", mc)
	assert.Equal(t, 404, rec.Code)

	var title string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT title FROM work_items WHERE id=$1`, it.ID).Scan(&title))
	assert.Equal(t, "rahasia", title)
	assert.Equal(t, 401, e.do("GET", "/api/items/"+it.ID.String(), "", nil).Code)
}

func TestLogActivityEmitsActivityCreated(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x"}`)
	before := len(e.events(p))

	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return items.LogActivity(ctx, tx, p.ID, &it.ID, &adminID, "Admin", "comment_added", map[string]any{"comment_id": "c1"})
	}))
	evs := e.events(p)
	require.Len(t, evs, before+1)
	ev := evs[len(evs)-1]
	assert.Equal(t, events.ActivityCreated, ev.Type)
	assert.Equal(t, int64(1), ev.Version)
	var row items.Activity
	require.NoError(t, json.Unmarshal(ev.Payload, &row))
	assert.Equal(t, ev.EntityID, row.ID)
	assert.Equal(t, it.ID, *row.ItemID)
	assert.Equal(t, adminID, *row.ActorUserID)
	assert.Equal(t, "Admin", *row.ActorLabel)
	assert.Equal(t, "comment_added", row.Kind)
	assert.JSONEq(t, `{"comment_id":"c1"}`, string(row.Data))
	assert.WithinDuration(t, time.Now(), row.CreatedAt, time.Minute)
	var raw map[string]any
	require.NoError(t, json.Unmarshal(ev.Payload, &raw))
	assert.Len(t, raw, 7)

	// a system activity with no actor and no item
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return items.LogActivity(ctx, tx, p.ID, nil, nil, "", "imported", nil)
	}))
	// rolled-back activity leaves no event
	n := len(e.events(p))
	_ = db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		_ = items.LogActivity(ctx, tx, p.ID, &it.ID, nil, "x", "created", nil)
		return assert.AnError
	})
	assert.Len(t, e.events(p), n)
}

func TestImportedInsertLogsImportedWithoutEvent(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	done := e.statusID(p, "done")
	var it items.DTO
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		it, err = items.Insert(ctx, tx, items.InsertInput{
			ProjectID: p.ID, Title: "Impor", StatusID: &done, CreatedBy: adminID, Imported: true, SkipEvent: true,
		})
		return err
	}))
	assert.Equal(t, done, it.StatusID, "Insert does not restrict the initial status")
	assert.Empty(t, e.events(p))
	_, det := e.get(c, it.ID)
	require.Len(t, det.Activity, 1)
	assert.Equal(t, "imported", det.Activity[0].Kind)
}

func TestGetItemDTOHasLatestConfirmationAndLastEmail(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","requester_email":"sari@kantor.id"}`)
	ctx := context.Background()
	exp := time.Now().Add(7 * 24 * time.Hour)
	for round, status := range map[int]string{1: "rejected", 2: "pending"} {
		note := any(nil)
		if status == "rejected" {
			note = "belum benar"
		}
		_, err := e.pool.Exec(ctx, `INSERT INTO confirmations (id,item_id,round,status,note,expires_at) VALUES ($1,$2,$3,$4,$5,$6)`,
			uuid.New(), it.ID, round, status, note, exp)
		require.NoError(t, err)
	}
	var outboxID uuid.UUID
	for i, kind := range []string{"awaiting_confirmation", "developer_reply", "invite"} {
		id := uuid.Must(uuid.NewV7())
		if kind == "developer_reply" {
			outboxID = id
		}
		_, err := e.pool.Exec(ctx, `INSERT INTO email_outbox (id,kind,to_email,dedupe_key,subject,html,text,item_id,status,created_at)
			VALUES ($1,$2,'sari@kantor.id',$3,'s','h','t',$4,$5, now() + $6::interval)`,
			id, kind, uuid.NewString(), it.ID, map[bool]string{true: "sent", false: "queued"}[i == 1], time.Duration(i)*time.Millisecond)
		require.NoError(t, err)
	}
	// "invite" is newest but not a requester email; developer_reply is the latest relevant one
	rec, det := e.get(c, it.ID)
	require.Equal(t, 200, rec.Code)
	r := det.Item.Requester
	require.NotNil(t, r)
	require.NotNil(t, r.Confirmation)
	assert.Equal(t, int32(2), r.Confirmation.Round)
	assert.Equal(t, "pending", r.Confirmation.Status)
	require.NotNil(t, r.LastEmail)
	assert.Equal(t, outboxID, r.LastEmail.OutboxID)
	assert.Equal(t, "developer_reply", r.LastEmail.Kind)
	assert.Equal(t, "sent", r.LastEmail.Status)
}

func TestSnapshotIncludesItemsOrdered(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	a := e.mustCreate(c, p, `{"title":"A","assignee_ids":["`+mia.String()+`"],"requester_email":"s@x.id"}`)
	b := e.mustCreate(c, p, `{"title":"B"}`)
	gone := e.mustCreate(c, p, `{"title":"C"}`)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+gone.ID.String(), "", c).Code)

	rec := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, rec.Code)
	var snap struct {
		Items []items.DTO `json:"items"`
		Seq   int64       `json:"seq"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	require.Len(t, snap.Items, 2)
	assert.Equal(t, []uuid.UUID{a.ID, b.ID}, []uuid.UUID{snap.Items[0].ID, snap.Items[1].ID})
	assert.Equal(t, []uuid.UUID{mia}, snap.Items[0].AssigneeIDs)
	assert.Equal(t, "s@x.id", snap.Items[0].Requester.Email)
	assert.Equal(t, int64(len(e.events(p))), snap.Seq)

	empty := e.project(c, "EMP", false)
	rec = e.do("GET", "/api/projects/"+empty.ID.String()+"/snapshot", "", c)
	assert.Contains(t, rec.Body.String(), `"items":[]`)
}

func TestDeleteSoftDeletesAndEmits(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	c, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x"}`)

	// any user who can view may delete
	rec := e.do("DELETE", "/api/items/"+it.ID.String(), "", mc, "X-Client-Mutation-Id", "cm-d")
	require.Equal(t, 204, rec.Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE id=$1 AND deleted_at IS NOT NULL`, it.ID))
	dels := eventsOfType(e.events(p), events.ItemDeleted)
	require.Len(t, dels, 1)
	assert.Equal(t, it.ID, dels[0].EntityID)
	assert.Equal(t, int64(2), dels[0].Version)
	assert.Equal(t, "cm-d", dels[0].ClientMutationID)
	assert.JSONEq(t, `{"id":"`+it.ID.String()+`","reason":"deleted"}`, string(dels[0].Payload))

	assert.Equal(t, 404, e.do("GET", "/api/items/"+it.ID.String(), "", c).Code)
	assert.Equal(t, 404, e.do("DELETE", "/api/items/"+it.ID.String(), "", c).Code)
	rec2, _ := e.patch(c, it.ID, `{"title":"y"}`)
	assert.Equal(t, 404, rec2.Code)
	// numbers are never reused
	assert.Equal(t, "BIL-2", e.mustCreate(c, p, `{"title":"z"}`).Key)
}

func TestConcurrentCreatesGetDistinctNumbers(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	const n = 8
	keys := make(chan string, n)
	for range n {
		go func() {
			rec, d := e.create(c, p, `{"title":"x"}`)
			if rec.Code != 201 {
				keys <- rec.Body.String()
				return
			}
			keys <- d.Key
		}()
	}
	seen := map[string]bool{}
	for range n {
		seen[<-keys] = true
	}
	assert.Len(t, seen, n)
	// events are gap-free and ordered: item.created seq order matches number order
	evs := e.events(p)
	assert.Len(t, evs, 2*n)
}

func TestPatchSameDueDateIsNoChange(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","due_date":"2026-12-31","type":"bug"}`)
	rec, d := e.patch(c, it.ID, `{"due_date":"2026-12-31","bug":{}}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, int64(1), d.Version)
}

func TestPatchValidatesOnlyNewlyAddedAssignees(t *testing.T) {
	var hooked [][]uuid.UUID
	e := newEnv(t, items.Hooks{OnAssigned: func(_ context.Context, _ pgx.Tx, _ items.DTO, ids []uuid.UUID, _ items.Actor) error {
		hooked = append(hooked, ids)
		return nil
	}})
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	raka := e.user("r@x.test", "Raka", "member")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","assignee_ids":["`+mia.String()+`"]}`)
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now() WHERE id=$1`, mia)
	require.NoError(t, err)
	hooked = nil

	rec, d := e.patch(c, it.ID, `{"assignee_ids":["`+mia.String()+`","`+raka.String()+`"]}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.ElementsMatch(t, []uuid.UUID{mia, raka}, d.AssigneeIDs)
	assert.Equal(t, [][]uuid.UUID{{raka}}, hooked)

	// a deactivated user still cannot be newly added
	nina := e.user("n@x.test", "Nina", "member")
	_, err = e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now() WHERE id=$1`, nina)
	require.NoError(t, err)
	rec, _ = e.patch(c, it.ID, `{"assignee_ids":["`+nina.String()+`"]}`)
	assert.Equal(t, 422, rec.Code)
}

func addConfirmationHook(pool *pgxpool.Pool) items.Hooks {
	add := func(ctx context.Context, tx pgx.Tx, id uuid.UUID) error {
		_, err := tx.Exec(ctx, `INSERT INTO confirmations (id,item_id,round,status,expires_at) VALUES ($1,$2,1,'pending',now()+interval '7 days')`, uuid.New(), id)
		return err
	}
	return items.Hooks{
		OnAssigned: func(ctx context.Context, tx pgx.Tx, it items.DTO, _ []uuid.UUID, _ items.Actor) error {
			return add(ctx, tx, it.ID)
		},
		OnRequestersChanged: func(ctx context.Context, tx pgx.Tx, it items.DTO, _ items.RequestersChange, _ items.Actor) error {
			return add(ctx, tx, it.ID)
		},
	}
}

func TestEventAndResponseReflectHookChanges(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	// rebuild the handler with a hook that inserts a confirmation row
	e.h = server.New(server.Deps{Pool: e.pool, BaseURL: baseURL, ItemHooks: addConfirmationHook(e.pool),
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	// create with an assignee and a requester: the hook adds the confirmation
	rec, it := e.create(c, p, `{"title":"x","requester_email":"s@x.id","assignee_ids":["`+mia.String()+`"]}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	require.NotNil(t, it.Requester.Confirmation, "response")
	evs := eventsOfType(e.events(p), events.ItemCreated)
	require.Len(t, evs, 1)
	var pl items.DTO
	require.NoError(t, json.Unmarshal(evs[0].Payload, &pl))
	require.NotNil(t, pl.Requester.Confirmation, "created event")

	// patch: assigning a new user runs the hook, which adds a second pending... use a fresh item
	it2 := e.mustCreate(c, p, `{"title":"y","requester_email":"s@x.id"}`)
	rec, d := e.patch(c, it2.ID, `{"assignee_ids":["`+mia.String()+`"]}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NotNil(t, d.Requester.Confirmation, "patch response")
	ups := eventsOfType(e.events(p), events.ItemUpdated)
	require.Len(t, ups, 1)
	require.NoError(t, json.Unmarshal(ups[0].Payload, &pl))
	require.NotNil(t, pl.Requester.Confirmation, "updated event")
}

func TestDeleteClosesRequesterAccess(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","requester_email":"s@x.id"}`)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		_, err := e.pool.Exec(ctx, `INSERT INTO requester_links (id,item_id,email,token_hash) VALUES ($1,$2,'s@x.id',$3)`, uuid.New(), it.ID, uuid.NewString())
		require.NoError(t, err)
	}
	_, err := e.pool.Exec(ctx, `INSERT INTO confirmations (id,item_id,round,status,expires_at) VALUES ($1,$2,1,'pending',now()+interval '7 days')`, uuid.New(), it.ID)
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, `INSERT INTO confirmations (id,item_id,round,status,expires_at,resolved_at) VALUES ($1,$2,0,'confirmed',now(),now())`, uuid.New(), it.ID)
	require.NoError(t, err)

	require.Equal(t, 204, e.do("DELETE", "/api/items/"+it.ID.String(), "", c).Code)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND revoked_at IS NULL`, it.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM confirmations WHERE item_id=$1 AND status='pending'`, it.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM confirmations WHERE item_id=$1 AND status='cancelled' AND resolved_at IS NOT NULL`, it.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM confirmations WHERE item_id=$1 AND status='confirmed'`, it.ID), "resolved rounds untouched")
}

func TestInsertDoesNotDropManyIDs(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	var ids []uuid.UUID
	for i := 0; i < 101; i++ {
		ids = append(ids, e.user(fmt.Sprintf("u%d@x.test", i), fmt.Sprintf("U%d", i), "member"))
	}
	var it items.DTO
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		it, err = items.Insert(ctx, tx, items.InsertInput{ProjectID: p.ID, Title: "x", CreatedBy: adminID, AssigneeIDs: append(ids, ids[0]), SkipEvent: true})
		return err
	}))
	assert.Len(t, it.AssigneeIDs, 101)
}

type statusHistoryRow struct {
	ProjectID  uuid.UUID
	From       *uuid.UUID
	To         uuid.UUID
	ToName     string
	ToCategory string
	Actor      *uuid.UUID
	Source     string
	At         time.Time
}

func (e *env) statusHistory(itemID uuid.UUID) []statusHistoryRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `
		SELECT project_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at
		FROM item_status_history WHERE item_id = $1 ORDER BY at, id`, itemID)
	require.NoError(e.t, err)
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (statusHistoryRow, error) {
		var h statusHistoryRow
		err := r.Scan(&h.ProjectID, &h.From, &h.To, &h.ToName, &h.ToCategory, &h.Actor, &h.Source, &h.At)
		return h, err
	})
	require.NoError(e.t, err)
	return out
}

func TestInsertWritesStatusHistory(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	it := e.mustCreate(c, p, `{"title":"x"}`)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 1)
	assert.Equal(t, p.ID, h[0].ProjectID)
	assert.Nil(t, h[0].From)
	assert.Equal(t, e.statusID(p, "unstarted"), h[0].To)
	assert.Equal(t, "To Do", h[0].ToName)
	assert.Equal(t, "unstarted", h[0].ToCategory)
	assert.Equal(t, "create", h[0].Source)
	require.NotNil(t, h[0].Actor)
	assert.Equal(t, adminID, *h[0].Actor)
	var createdAt time.Time
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT created_at FROM work_items WHERE id=$1`, it.ID).Scan(&createdAt))
	assert.True(t, createdAt.Equal(h[0].At), "same transaction time as the item")

	// A rolled-back insert leaves no history row.
	before := e.count(`SELECT count(*) FROM item_status_history`)
	_ = db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := items.Insert(ctx, tx, items.InsertInput{ProjectID: p.ID, Title: "batal", CreatedBy: adminID}); err != nil {
			return err
		}
		return assert.AnError
	})
	assert.Equal(t, before, e.count(`SELECT count(*) FROM item_status_history`))
}

func TestCreatedActivityCarriesInitialStatus(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	it := e.mustCreate(c, p, `{"title":"x"}`)
	_, det := e.get(c, it.ID)
	require.Len(t, det.Activity, 1)
	assert.Equal(t, "created", det.Activity[0].Kind)
	want := fmt.Sprintf(`{"status":{"id":%q,"name":"To Do","category":"unstarted"}}`, e.statusID(p, "unstarted"))
	assert.JSONEq(t, want, string(det.Activity[0].Data))

	// The activity.created event carries the same data.
	var ev *events.Event
	for _, x := range eventsOfType(e.events(p), events.ActivityCreated) {
		ev = &x
	}
	require.NotNil(t, ev)
	var row items.Activity
	require.NoError(t, json.Unmarshal(ev.Payload, &row))
	assert.Equal(t, "created", row.Kind)
	assert.JSONEq(t, want, string(row.Data))
}

func TestImportedInsertWritesImportHistory(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	done := e.statusID(p, "done")
	var it items.DTO
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		it, err = items.Insert(ctx, tx, items.InsertInput{
			ProjectID: p.ID, Title: "Impor", StatusID: &done, CreatedBy: adminID, Imported: true, SkipEvent: true,
		})
		return err
	}))
	h := e.statusHistory(it.ID)
	require.Len(t, h, 1)
	assert.Nil(t, h[0].From)
	assert.Equal(t, done, h[0].To)
	assert.Equal(t, "Done", h[0].ToName)
	assert.Equal(t, "done", h[0].ToCategory)
	assert.Equal(t, "import", h[0].Source)
	require.NotNil(t, h[0].Actor)
	assert.Equal(t, adminID, *h[0].Actor)

	_, det := e.get(c, it.ID)
	require.Len(t, det.Activity, 1)
	assert.Equal(t, "imported", det.Activity[0].Kind)
	assert.Contains(t, []string{"", "null"}, string(det.Activity[0].Data), "imported keeps data null")
}

const cmidHeader = "X-Client-Mutation-Id"

func (e *env) sideEffects(p project) [4]int {
	e.t.Helper()
	return [4]int{
		e.count(`SELECT count(*) FROM project_events WHERE project_id = $1`, p.ID),
		e.count(`SELECT count(*) FROM activities WHERE project_id = $1`, p.ID),
		e.count(`SELECT count(*) FROM item_status_history WHERE project_id = $1`, p.ID),
		e.count(`SELECT count(*) FROM notifications`),
	}
}

func TestQuickAddRetrySameMutationIDReturnsSameItem(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	rec, first := e.create(c, p, `{"title":"Satu"}`, cmidHeader, "m-1")
	require.Equal(t, 201, rec.Code, rec.Body.String())
	before := e.sideEffects(p)

	rec2 := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Satu"}`, c, cmidHeader, "m-1")
	require.Equal(t, 200, rec2.Code, rec2.Body.String())
	var again items.DTO
	require.NoError(t, json.Unmarshal(rec2.Body.Bytes(), &again))
	assert.Equal(t, first.ID, again.ID)
	assert.Equal(t, first.Key, again.Key)
	_, hasDesc := keysOf(t, rec2.Body.Bytes())["description"]
	assert.False(t, hasDesc, "replay returns the lean DTO")
	assert.Equal(t, before, e.sideEffects(p))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1`, p.ID))

	// the replay shows the item's current state
	rec3, _ := e.patch(c, first.ID, `{"title":"Berubah"}`)
	require.Equal(t, 200, rec3.Code)
	rec4 := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Satu"}`, c, cmidHeader, "m-1")
	require.Equal(t, 200, rec4.Code)
	require.NoError(t, json.Unmarshal(rec4.Body.Bytes(), &again))
	assert.Equal(t, "Berubah", again.Title)
}

func TestQuickAddRetryAfterDeleteIs404(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	rec, it := e.create(c, p, `{"title":"Satu"}`, cmidHeader, "m-1")
	require.Equal(t, 201, rec.Code)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+it.ID.String(), "", c).Code)
	before := e.sideEffects(p)
	rec2 := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Satu"}`, c, cmidHeader, "m-1")
	assert.Equal(t, 404, rec2.Code)
	assert.Equal(t, "item_not_found", errCode(t, rec2))
	assert.Equal(t, before, e.sideEffects(p))
}

func TestQuickAddSameMutationIDOtherCreatorCreatesNew(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	e.user("b@x.test", "Budi", "admin")
	ca, cb := e.login("a@x.test"), e.login("b@x.test")
	p := e.project(ca, "BIL", false)
	rec, a := e.create(ca, p, `{"title":"A"}`, cmidHeader, "m-1")
	require.Equal(t, 201, rec.Code)
	rec, b := e.create(cb, p, `{"title":"B"}`, cmidHeader, "m-1")
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.NotEqual(t, a.ID, b.ID)
}

func TestQuickAddConcurrentRetriesCreateOne(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	codes := make(chan int, 2)
	for range 2 {
		go func() {
			codes <- e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Satu"}`, c, cmidHeader, "m-1").Code
		}()
	}
	got := []int{<-codes, <-codes}
	assert.ElementsMatch(t, []int{200, 201}, got)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1`, p.ID))
}

func TestImportedItemsStoreNoCreateMutationID(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	var it items.DTO
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		it, err = items.Insert(ctx, tx, items.InsertInput{
			ProjectID: p.ID, Title: "Impor", CreatedBy: adminID, Imported: true, SkipEvent: true, ClientMutationID: "m-1",
		})
		return err
	}))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE id = $1 AND create_mutation_id IS NOT NULL`, it.ID))
	// no header → NULL too
	rec, plain := e.create(c, p, `{"title":"x"}`)
	require.Equal(t, 201, rec.Code)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE id = $1 AND create_mutation_id IS NOT NULL`, plain.ID))
	rec, stored := e.create(c, p, `{"title":"x"}`, cmidHeader, "m-9")
	require.Equal(t, 201, rec.Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE id = $1 AND create_mutation_id = 'm-9'`, stored.ID))
}

// A requester name belongs to the address it came with: a new address set
// without a name must not greet its owner with the previous requester's name
// (AppSec minor 1), while a name-only requester keeps its name when an email
// is added.
func TestRequesterNameNotCarriedToNewAddress(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	// Direct replacement A -> C.
	it := e.mustCreate(c, p, `{"title":"x","requester_email":"budi@kantor.id","requester_name":"Budi"}`)
	rec, d := e.patch(c, it.ID, `{"requester_email":"cici@lain.id"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "cici@lain.id", d.Requester.Email)
	assert.Equal(t, "cici", d.Requester.Name)

	// Same address in another case is no change: the name stays.
	rec, d = e.patch(c, it.ID, `{"requester_name":"Cici W"}`)
	require.Equal(t, 200, rec.Code)
	rec, d = e.patch(c, it.ID, `{"requester_email":"CICI@lain.id"}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "Cici W", d.Requester.Name)

	// Clear A (the name stays), then fill in C: the name left over from A goes.
	it2 := e.mustCreate(c, p, `{"title":"y","requester_email":"budi@kantor.id","requester_name":"Budi"}`)
	rec, d = e.patch(c, it2.ID, `{"requester_email":null}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "Budi", d.Requester.Name)
	rec, d = e.patch(c, it2.ID, `{"requester_email":"cici@lain.id"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "cici", d.Requester.Name)

	// An explicit name in the same request wins.
	rec, d = e.patch(c, it2.ID, `{"requester_email":"dodi@lain.id","requester_name":"Dodi"}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "Dodi", d.Requester.Name)

	// A name-only requester keeps the name when an email is added.
	it3 := e.mustCreate(c, p, `{"title":"z","requester_name":"Eka"}`)
	rec, d = e.patch(c, it3.ID, `{"requester_email":"eka@kantor.id"}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "Eka", d.Requester.Name)

	// A name re-typed after the clear is the user's choice and stays too.
	it4 := e.mustCreate(c, p, `{"title":"w","requester_email":"budi@kantor.id","requester_name":"Budi"}`)
	_, _ = e.patch(c, it4.ID, `{"requester_email":null}`)
	_, _ = e.patch(c, it4.ID, `{"requester_name":"Fani"}`)
	rec, d = e.patch(c, it4.ID, `{"requester_email":"fani@kantor.id"}`)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "Fani", d.Requester.Name)
}

func TestRequesterNameWithoutEmailIsStored(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","requester_name":"Budi"}`)
	require.NotNil(t, it.Requester)
	assert.Equal(t, "Budi", it.Requester.Name)
	assert.Equal(t, "", it.Requester.Email)
	assert.Nil(t, it.Requester.Confirmation)
	assert.Nil(t, it.Requester.LastEmail)

	// clearing the email of an item that has one keeps the name
	it2 := e.mustCreate(c, p, `{"title":"y","requester_email":"sari@kantor.id","requester_name":"Sari"}`)
	rec, d := e.patch(c, it2.ID, `{"requester_email":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NotNil(t, d.Requester)
	assert.Equal(t, "Sari", d.Requester.Name)
	assert.Equal(t, "", d.Requester.Email)

	// without an email the requester flow does not run, and Done is still reachable
	done := e.statusID(p, "done")
	rec = e.do("POST", "/api/items/"+it.ID.String()+"/move", fmt.Sprintf(`{"status_id":%q}`, done), c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var moved items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &moved))
	assert.Equal(t, done, moved.StatusID)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM confirmations WHERE item_id = $1`, it.ID))

	// clearing the name too removes the requester
	rec, d = e.patch(c, it2.ID, `{"requester_name":null}`)
	require.Equal(t, 200, rec.Code)
	assert.Nil(t, d.Requester)
}

// jsonType names the JSON type of a raw value.
func jsonType(raw json.RawMessage) string {
	var v any
	_ = json.Unmarshal(raw, &v)
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "bool"
	case float64:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	}
	return "object"
}

// itemKeyTypes is the contract of the lean item DTO: key -> JSON type. Later
// tasks that add a DTO key extend this map (ruling F2; replaces the byte-exact
// golden used while the lean-row refactor landed).
var itemKeyTypes = map[string]string{
	"id": "string", "project_id": "string", "number": "number", "key": "string", "type": "string",
	"title": "string", "has_description": "bool", "description_rev": "number", "status_id": "string",
	"priority": "string", "sort_key": "string", "due_date": "null", "assignee_ids": "array",
	"label_ids": "array", "created_by": "string", "requester": "null", "bug": "null", "version": "number",
	"created_at": "string", "updated_at": "string",
}

func requireKeyTypes(t *testing.T, raw json.RawMessage, want map[string]string, ctx string) {
	t.Helper()
	got := map[string]string{}
	for k, v := range keysOf(t, raw) {
		got[k] = jsonType(v)
	}
	assert.Equal(t, want, got, ctx)
}

func with(m map[string]string, kv ...string) map[string]string {
	out := map[string]string{}
	for k, v := range m {
		out[k] = v
	}
	for i := 0; i+1 < len(kv); i += 2 {
		out[kv[i]] = kv[i+1]
	}
	return out
}

// TestSnapshotItemKeySet pins the key set and JSON types of the snapshot items
// and of GET /api/items/{id} for a plain, a bug and a requester item.
func TestSnapshotItemKeySet(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	bob := e.user("b@x.test", "Bob", "member")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	ctx := context.Background()
	exec := func(q string, args ...any) {
		e.t.Helper()
		_, err := e.pool.Exec(ctx, q, args...)
		require.NoError(e.t, err)
	}

	plain := e.mustCreate(c, p, `{"title":"Biasa"}`)
	bug := e.mustCreate(c, p, `{"title":"Bug lengkap","type":"bug","priority":"high"}`)
	req := e.mustCreate(c, p, `{"title":"Dari peminta"}`)
	e.setDescription(plain.ID, "Ada isinya")

	exec(`UPDATE work_items SET bug_severity='major', bug_app_version='1.2.3', bug_environment='production',
	      bug_steps='langkah 1', due_date='2026-12-24' WHERE id=$1`, bug.ID)
	exec(`UPDATE work_items SET requester_name='Sari', requester_email='sari@x.test', completion_note='catatan' WHERE id=$1`, req.ID)
	exec(`INSERT INTO confirmations (id, item_id, round, status, note, expires_at)
	      VALUES ($1, $2, 1, 'pending', 'mohon cek', '2027-01-01T00:00:00Z')`, uuid.New(), req.ID)
	exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status, item_id, sent_at)
	      VALUES ($1, 'awaiting_confirmation', 'sari@x.test', 'k1', 's', 'h', 't', 'sent', $2, now())`, uuid.New(), req.ID)
	exec(`INSERT INTO work_item_assignees (item_id, user_id) VALUES ($1, $2)`, bug.ID, bob)

	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/labels", `{"name":"x","color":"#aabbcc"}`, c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var lab struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &lab))
	exec(`INSERT INTO work_item_labels (item_id, label_id) VALUES ($1, $2)`, bug.ID, lab.ID)

	snap := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, snap.Code)
	var sn struct {
		Items []json.RawMessage `json:"items"`
	}
	require.NoError(t, json.Unmarshal(snap.Body.Bytes(), &sn))
	require.Len(t, sn.Items, 3)

	bugKeys := with(itemKeyTypes, "bug", "object", "due_date", "string", "assignee_ids", "array")
	reqKeys := with(itemKeyTypes, "requester", "object")
	plainKeys := itemKeyTypes
	want := map[uuid.UUID]map[string]string{plain.ID: plainKeys, bug.ID: bugKeys, req.ID: reqKeys}
	for _, raw := range sn.Items {
		var id struct{ ID uuid.UUID }
		require.NoError(t, json.Unmarshal(raw, &id))
		requireKeyTypes(t, raw, want[id.ID], "snapshot "+id.ID.String())
		assert.Equal(t, id.ID == plain.ID, *decodeFull(t, raw).HasDescription, "snapshot has_description "+id.ID.String())
	}
	for id, keys := range want {
		r := e.do("GET", "/api/items/"+id.String(), "", c)
		require.Equal(t, 200, r.Code)
		var d struct {
			Item json.RawMessage `json:"item"`
		}
		require.NoError(t, json.Unmarshal(r.Body.Bytes(), &d))
		assert.Equal(t, id == plain.ID, *decodeFull(t, d.Item).HasDescription, "detail has_description "+id.String())
		requireKeyTypes(t, d.Item, with(keys, "description", map[bool]string{true: "object", false: "null"}[id == plain.ID]), "detail "+id.String())
	}

	// Nested shapes: bug fields, requester with confirmation and last email.
	for _, raw := range sn.Items {
		m := keysOf(t, raw)
		if rb := m["bug"]; jsonType(rb) == "object" {
			requireKeyTypes(t, rb, map[string]string{"severity": "string", "app_version": "string", "environment": "string", "steps": "string"}, "bug")
		}
		if rq := m["requester"]; jsonType(rq) == "object" {
			requireKeyTypes(t, rq, map[string]string{"name": "string", "email": "string", "confirmation": "object", "last_email": "object"}, "requester")
			rm := keysOf(t, rq)
			requireKeyTypes(t, rm["confirmation"], map[string]string{"id": "string", "round": "number", "status": "string", "expires_at": "string", "note": "string", "confirmed": "number", "total": "number"}, "confirmation")
			requireKeyTypes(t, rm["last_email"], map[string]string{"outbox_id": "string", "kind": "string", "status": "string", "updated_at": "string"}, "last_email")
		}
	}
}

// --- Task 9: start date, estimate, one-level sub-tasks ---

const (
	msgInvalidDates    = "Tanggal mulai harus sebelum atau sama dengan tenggat."
	msgInvalidEstimate = "Estimasi harus angka 0–100."
	msgParentSelf      = "Task tidak bisa menjadi induk dirinya sendiri."
	msgParentNotActive = "Induk harus task aktif di proyek yang sama."
	msgParentIsSubtask = "Sub-task tidak bisa punya sub-task."
	msgItemHasSubtasks = "Task yang punya sub-task tidak bisa dijadikan sub-task."
	msgParentArchived  = "Task arsip tidak bisa dijadikan induk."
	msgItemInIntake    = "Terima task ini dulu dari Intake."
)

type apiErr struct{ Code, Message string }

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apiErr {
	t.Helper()
	var b struct{ Error apiErr }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error
}

type actRow struct {
	Kind  string
	Data  string
	Actor *uuid.UUID
}

// activities returns the item's activity rows of one kind, oldest first.
func (e *env) activities(itemID uuid.UUID, kind string) []actRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT kind, coalesce(data::text, 'null'), actor_user_id FROM activities WHERE item_id = $1 AND kind = $2 ORDER BY created_at, id`, itemID, kind)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []actRow
	for rows.Next() {
		var a actRow
		require.NoError(e.t, rows.Scan(&a.Kind, &a.Data, &a.Actor))
		out = append(out, a)
	}
	require.NoError(e.t, rows.Err())
	return out
}

func TestStartDateAndEstimate(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x","due_date":"2026-12-19"}`)

	rec, _ := e.patch(c, it.ID, `{"start_date":"2026-12-20"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_dates", msgInvalidDates}, errOf(t, rec))

	for _, bad := range []string{"101", "-1"} {
		rec, _ = e.patch(c, it.ID, `{"estimate_points":`+bad+`}`)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_estimate", msgInvalidEstimate}, errOf(t, rec))
	}
	rec, _ = e.patch(c, it.ID, `{"start_date":"19-12-2026"}`)
	assert.Equal(t, 422, rec.Code, "a malformed start date")
	assert.Equal(t, it.Version, e.load(it.ID).Version, "refused patches change nothing")

	rec, d := e.patch(c, it.ID, `{"estimate_points":13}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NotNil(t, d.EstimatePoints)
	assert.Equal(t, int16(13), *d.EstimatePoints)
	acts := e.activities(it.ID, "estimate_changed")
	require.Len(t, acts, 1)
	assert.JSONEq(t, `{"from":null,"to":13}`, acts[0].Data)

	// The start date may equal the due date.
	rec, d = e.patch(c, it.ID, `{"start_date":"2026-12-19"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NotNil(t, d.StartDate)
	assert.Equal(t, "2026-12-19", *d.StartDate)
	acts = e.activities(it.ID, "start_changed")
	require.Len(t, acts, 1)
	assert.JSONEq(t, `{"from":null,"to":"2026-12-19"}`, acts[0].Data)

	// 0 is a valid estimate; clearing logs {from, null}.
	rec, d = e.patch(c, it.ID, `{"estimate_points":0}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, int16(0), *d.EstimatePoints)
	assert.Contains(t, rec.Body.String(), `"estimate_points":0`)
	rec, d = e.patch(c, it.ID, `{"estimate_points":null,"start_date":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Nil(t, d.EstimatePoints)
	assert.Nil(t, d.StartDate)
	acts = e.activities(it.ID, "estimate_changed")
	require.Len(t, acts, 3)
	assert.JSONEq(t, `{"from":0,"to":null}`, acts[2].Data)
	acts = e.activities(it.ID, "start_changed")
	require.Len(t, acts, 2)
	assert.JSONEq(t, `{"from":"2026-12-19","to":null}`, acts[1].Data)
}

func TestStartDateCheckedAgainstStoredDue(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x"}`)
	rec, _ := e.patch(c, it.ID, `{"start_date":"2026-12-10"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// Only due_date sent, earlier than the stored start.
	rec, _ = e.patch(c, it.ID, `{"due_date":"2026-12-09"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_dates", msgInvalidDates}, errOf(t, rec))
	// Both sides in one request are checked against each other.
	rec, _ = e.patch(c, it.ID, `{"start_date":"2026-12-15","due_date":"2026-12-14"}`)
	assert.Equal(t, 422, rec.Code, rec.Body.String())
	rec, d := e.patch(c, it.ID, `{"start_date":"2026-12-01","due_date":"2026-12-09"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "2026-12-01", *d.StartDate)
	assert.Equal(t, "2026-12-09", *d.DueDate)
	// No due date: any start.
	rec, _ = e.patch(c, it.ID, `{"due_date":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rec, _ = e.patch(c, it.ID, `{"start_date":"2027-06-01"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
}

func TestParentRules(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	other := e.project(c, "OTH", false)
	parent := e.mustCreate(c, p, `{"title":"induk"}`)
	child := e.mustCreate(c, p, `{"title":"anak","parent_id":"`+parent.ID.String()+`"}`)
	free := e.mustCreate(c, p, `{"title":"bebas"}`)
	foreign := e.mustCreate(c, other, `{"title":"asing"}`)
	gone := e.mustCreate(c, p, `{"title":"hapus"}`)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+gone.ID.String(), "", c).Code)
	intake := e.mustCreate(c, p, `{"title":"permintaan","intake":true}`)
	archived := e.mustCreate(c, p, `{"title":"arsip"}`)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET archived_at = now() WHERE id = $1`, archived.ID)
	require.NoError(t, err)

	setParent := func(id, parentID uuid.UUID) *httptest.ResponseRecorder {
		rec, _ := e.patch(c, id, `{"parent_id":"`+parentID.String()+`"}`)
		return rec
	}
	check := func(rec *httptest.ResponseRecorder, status int, want apiErr) {
		t.Helper()
		require.Equal(t, status, rec.Code, rec.Body.String())
		assert.Equal(t, want, errOf(t, rec))
	}

	check(setParent(free.ID, free.ID), 422, apiErr{"invalid_parent", msgParentSelf})
	for _, bad := range []uuid.UUID{foreign.ID, gone.ID, intake.ID, uuid.New()} {
		check(setParent(free.ID, bad), 422, apiErr{"invalid_parent", msgParentNotActive})
	}
	check(setParent(free.ID, child.ID), 422, apiErr{"invalid_parent", msgParentIsSubtask})
	check(setParent(parent.ID, free.ID), 422, apiErr{"invalid_parent", msgItemHasSubtasks})
	check(setParent(free.ID, archived.ID), 409, apiErr{"item_archived", msgParentArchived}) // ruling F5
	check(setParent(intake.ID, free.ID), 409, apiErr{"item_in_intake", msgItemInIntake})
	assert.Equal(t, free.Version, e.load(free.ID).Version, "refused patches change nothing")

	// The same rules on create.
	rec, _ := e.create(c, p, `{"title":"x","parent_id":"`+child.ID.String()+`"}`)
	check(rec, 422, apiErr{"invalid_parent", msgParentIsSubtask})
	rec, _ = e.create(c, p, `{"title":"x","parent_id":"`+foreign.ID.String()+`"}`)
	check(rec, 422, apiErr{"invalid_parent", msgParentNotActive})
	rec, _ = e.create(c, p, `{"title":"x","parent_id":"`+archived.ID.String()+`"}`)
	check(rec, 409, apiErr{"item_archived", msgParentArchived})
	rec, _ = e.create(c, p, `{"title":"x","intake":true,"parent_id":"`+free.ID.String()+`"}`)
	check(rec, 409, apiErr{"item_in_intake", msgItemInIntake})

	// A deleted sub-task does not make its old parent a parent any more.
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+child.ID.String(), "", c).Code)
	rec = setParent(parent.ID, free.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	// Re-sending the current parent is a no-op even when the parent was archived since.
	_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET archived_at = now() WHERE id = $1`, free.ID)
	require.NoError(t, err)
	v := e.load(parent.ID).Version
	rec = setParent(parent.ID, free.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, v, e.load(parent.ID).Version)
}

// Two concurrent PATCHes that would make A the parent of B and B the parent
// of A (T9 review): the project lock serialises them, so the second sees the
// first's parent and is refused; the tree never gets a two-level chain.
func TestConcurrentParentSwapKeepsOneLevel(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	for round := range 10 {
		a := e.mustCreate(c, p, fmt.Sprintf(`{"title":"a%d"}`, round))
		b := e.mustCreate(c, p, fmt.Sprintf(`{"title":"b%d"}`, round))
		codes := make(chan int, 2)
		start := make(chan struct{})
		for _, pair := range [][2]uuid.UUID{{a.ID, b.ID}, {b.ID, a.ID}} {
			go func() {
				<-start
				// e.do, not e.patch: no require off the test goroutine.
				codes <- e.do("PATCH", "/api/items/"+pair[0].String(), `{"parent_id":"`+pair[1].String()+`"}`, c).Code
			}()
		}
		close(start)
		got := []int{<-codes, <-codes}
		assert.ElementsMatch(t, []int{200, 422}, got, "round %d", round)
		var withParent int
		require.NoError(t, e.pool.QueryRow(context.Background(),
			`SELECT count(*) FROM work_items WHERE id = ANY($1) AND parent_id IS NOT NULL`, []uuid.UUID{a.ID, b.ID}).Scan(&withParent))
		assert.Equal(t, 1, withParent, "round %d", round)
	}
}

func TestParentChangedActivity(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	parent := e.mustCreate(c, p, `{"title":"induk"}`)
	it := e.mustCreate(c, p, `{"title":"anak"}`)
	n := len(e.events(p))

	rec, d := e.patch(c, it.ID, `{"parent_id":"`+parent.ID.String()+`"}`, "X-Client-Mutation-Id", "cm-p")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NotNil(t, d.ParentID)
	assert.Equal(t, parent.ID, *d.ParentID)
	acts := e.activities(it.ID, "parent_changed")
	require.Len(t, acts, 1)
	assert.JSONEq(t, `{"from":null,"to":{"id":"`+parent.ID.String()+`","key":"BIL-1"}}`, acts[0].Data)
	ups := eventsOfType(e.events(p)[n:], events.ItemUpdated)
	require.Len(t, ups, 1)
	assert.Equal(t, it.Version+1, ups[0].Version)
	var ev items.DTO
	require.NoError(t, json.Unmarshal(ups[0].Payload, &ev))
	require.NotNil(t, ev.ParentID)
	assert.Equal(t, parent.ID, *ev.ParentID)

	rec, d = e.patch(c, it.ID, `{"parent_id":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Nil(t, d.ParentID)
	assert.NotContains(t, rec.Body.String(), `"parent_id"`, "omitted when null (ruling F3)")
	acts = e.activities(it.ID, "parent_changed")
	require.Len(t, acts, 2)
	assert.JSONEq(t, `{"from":{"id":"`+parent.ID.String()+`","key":"BIL-1"},"to":null}`, acts[1].Data)
	assert.Empty(t, e.activities(parent.ID, "parent_changed"), "logged on the sub-task only")
}

func TestDeleteParentDetachesChildren(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	c, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.project(c, "BIL", false)
	parent := e.mustCreate(c, p, `{"title":"induk"}`)
	body := `{"title":"anak","parent_id":"` + parent.ID.String() + `"}`
	kids := []items.DTO{e.mustCreate(c, p, body), e.mustCreate(c, p, body)}
	other := e.mustCreate(c, p, `{"title":"lain"}`)
	arch := e.mustCreate(c, p, `{"title":"anak arsip","parent_id":"`+parent.ID.String()+`"}`)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET archived_at = now() WHERE id = $1`, arch.ID)
	require.NoError(t, err)
	n := len(e.events(p))

	rec := e.do("DELETE", "/api/items/"+parent.ID.String(), "", mc, "X-Client-Mutation-Id", "cm-del")
	require.Equal(t, 204, rec.Code, rec.Body.String())
	evs := e.events(p)[n:]
	for _, k := range kids {
		d := e.load(k.ID)
		assert.Nil(t, d.ParentID, "detached")
		assert.Nil(t, d.ArchivedAt)
		assert.Equal(t, k.Version+1, d.Version)
		var mine []events.Event
		for _, ev := range evs {
			if ev.EntityID == k.ID {
				mine = append(mine, ev)
			}
		}
		require.Len(t, mine, 1, "one item.updated per child")
		assert.Equal(t, events.ItemUpdated, mine[0].Type)
		assert.Equal(t, d.Version, mine[0].Version)
		assert.Equal(t, "cm-del", mine[0].ClientMutationID)
		assert.NotContains(t, string(mine[0].Payload), `"parent_id"`)
		acts := e.activities(k.ID, "parent_changed")
		require.Len(t, acts, 1)
		assert.JSONEq(t, `{"from":{"id":"`+parent.ID.String()+`","key":"BIL-1"},"to":null}`, acts[0].Data)
		assert.Equal(t, &mia, acts[0].Actor)
	}
	// An archived sub-task is released too, silently (archived items emit
	// nothing; spec §5.0.5).
	a := e.load(arch.ID)
	assert.Nil(t, a.ParentID)
	assert.NotNil(t, a.ArchivedAt)
	assert.Equal(t, arch.Version+1, a.Version)
	for _, ev := range evs {
		assert.NotEqual(t, arch.ID, ev.EntityID, ev.Type)
	}
	assert.Len(t, e.activities(arch.ID, "parent_changed"), 1)
	dels := eventsOfType(evs, events.ItemDeleted)
	require.Len(t, dels, 1)
	assert.Equal(t, parent.ID, dels[0].EntityID)
	assert.Equal(t, other.Version, e.load(other.ID).Version, "other items untouched")
	assert.Equal(t, 3, e.count(`SELECT count(*) FROM work_items WHERE title LIKE 'anak%' AND deleted_at IS NULL AND parent_id IS NULL`), "children are not deleted")
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE parent_id = $1`, parent.ID))
}

func TestCreateWithNewFields(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	parent := e.mustCreate(c, p, `{"title":"induk"}`)

	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items",
		`{"title":"anak","start_date":"2026-12-01","due_date":"2026-12-05","estimate_points":5,"parent_id":"`+parent.ID.String()+`"}`, c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &d))
	require.NotNil(t, d.StartDate)
	assert.Equal(t, "2026-12-01", *d.StartDate)
	require.NotNil(t, d.EstimatePoints)
	assert.Equal(t, int16(5), *d.EstimatePoints)
	require.NotNil(t, d.ParentID)
	assert.Equal(t, parent.ID, *d.ParentID)
	requireKeyTypes(t, rec.Body.Bytes(), with(itemKeyTypes, "due_date", "string",
		"start_date", "string", "estimate_points", "number", "parent_id", "string"), "create with new fields")
	// The snapshot carries them too; a plain item omits them (ruling F3).
	snap := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, snap.Code)
	var sn struct{ Items []items.DTO }
	require.NoError(t, json.Unmarshal(snap.Body.Bytes(), &sn))
	require.Len(t, sn.Items, 2)
	assert.Equal(t, parent.ID, *sn.Items[1].ParentID)
	plain := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"biasa"}`, c)
	require.Equal(t, 201, plain.Code)
	requireKeyTypes(t, plain.Body.Bytes(), itemKeyTypes, "plain create")

	for body, want := range map[string]apiErr{
		`{"title":"x","start_date":"2026-12-06","due_date":"2026-12-05"}`: {"invalid_dates", msgInvalidDates},
		`{"title":"x","estimate_points":101}`:                             {"invalid_estimate", msgInvalidEstimate},
	} {
		rec, _ := e.create(c, p, body)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, want, errOf(t, rec), body)
	}
}

func TestOldBundlePatchKeepsNewFields(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	parent := e.mustCreate(c, p, `{"title":"induk"}`)
	it := e.mustCreate(c, p, `{"title":"anak","start_date":"2026-12-01","estimate_points":8,"parent_id":"`+parent.ID.String()+`"}`)

	rec, d := e.patch(c, it.ID, `{"title":"x","due_date":"2026-12-24","priority":"high"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "x", d.Title)
	require.NotNil(t, d.StartDate)
	assert.Equal(t, "2026-12-01", *d.StartDate)
	require.NotNil(t, d.EstimatePoints)
	assert.Equal(t, int16(8), *d.EstimatePoints)
	require.NotNil(t, d.ParentID)
	assert.Equal(t, parent.ID, *d.ParentID)
	assert.Empty(t, e.activities(it.ID, "start_changed"))
	assert.Empty(t, e.activities(it.ID, "estimate_changed"))
	assert.Empty(t, e.activities(it.ID, "parent_changed"))
}

func (e *env) load(id uuid.UUID) items.DTO {
	e.t.Helper()
	d, err := items.Load(context.Background(), dbq.New(e.pool), id)
	require.NoError(e.t, err)
	return d
}

// A parent soft-deleted without detaching its sub-tasks (a Fase 1.1 api
// during a rollback window) reads as no parent everywhere.
func TestDeletedParentReadsAsNoParent(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	parent := e.mustCreate(c, p, `{"title":"induk"}`)
	kid := e.mustCreate(c, p, `{"title":"anak","parent_id":"`+parent.ID.String()+`"}`)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET deleted_at = now() WHERE id = $1`, parent.ID)
	require.NoError(t, err)

	assert.Nil(t, e.load(kid.ID).ParentID, "Load")
	rec, d := e.get(c, kid.ID)
	require.Equal(t, 200, rec.Code)
	assert.Nil(t, d.Item.ParentID, "GET")
	snap := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, snap.Code)
	assert.NotContains(t, snap.Body.String(), `"parent_id"`, "snapshot")

	// Clearing it is no change; it may become a parent; a new parent logs from null.
	v := e.load(kid.ID).Version
	rec, _ = e.patch(c, kid.ID, `{"parent_id":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, v, e.load(kid.ID).Version)
	assert.Empty(t, e.activities(kid.ID, "parent_changed"))
	other := e.mustCreate(c, p, `{"title":"lain"}`)
	rec, _ = e.patch(c, other.ID, `{"parent_id":"`+kid.ID.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	newParent := e.mustCreate(c, p, `{"title":"induk baru"}`)
	rec, _ = e.patch(c, other.ID, `{"parent_id":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rec, d2 := e.patch(c, kid.ID, `{"parent_id":"`+newParent.ID.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, newParent.ID, *d2.ParentID)
	acts := e.activities(kid.ID, "parent_changed")
	require.Len(t, acts, 1)
	assert.JSONEq(t, `{"from":null,"to":{"id":"`+newParent.ID.String()+`","key":"`+newParent.Key+`"}}`, acts[0].Data)
}

// --- Task 16: cycles and scope history ---

// cycle creates a cycle of p through the API and returns its id.
func (e *env) cycle(c *http.Cookie, p project, name, start, end string) uuid.UUID {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": name, "start_date": start, "end_date": end})
	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/cycles", string(b), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var out struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.ID
}

type scopeRow struct {
	CycleID *uuid.UUID
	Points  *int16
	Removed bool
	Actor   *uuid.UUID
	Source  string
	At      time.Time
}

// scopeRows returns the item's item_scope_history rows in (at, id) order.
func (e *env) scopeRows(itemID uuid.UUID) []scopeRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT cycle_id, estimate_points, removed, actor_user_id, source, at FROM item_scope_history WHERE item_id = $1 ORDER BY at, id`, itemID)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []scopeRow
	for rows.Next() {
		var r scopeRow
		require.NoError(e.t, rows.Scan(&r.CycleID, &r.Points, &r.Removed, &r.Actor, &r.Source, &r.At))
		out = append(out, r)
	}
	require.NoError(e.t, rows.Err())
	return out
}

// itemTime reads one timestamp column of the item (written with now() by the
// same transaction as the scope row).
func (e *env) itemTime(id uuid.UUID, col string) time.Time {
	e.t.Helper()
	var at time.Time
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT `+col+` FROM work_items WHERE id = $1`, id).Scan(&at))
	return at
}

func i16(v int16) *int16 { return &v }

func TestScopeHistoryWriters(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	admin := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	cyc := e.cycle(c, p, "Sprint 1", "2026-12-14", "2026-12-27")
	cyc2 := e.cycle(c, p, "Sprint 2", "2026-12-28", "2027-01-10")

	// Create in a cycle: one row, source create, the full state.
	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"a","estimate_points":3,"cycle_id":"`+cyc.String()+`"}`, c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	requireKeyTypes(t, rec.Body.Bytes(), with(itemKeyTypes, "estimate_points", "number", "cycle_id", "string"), "create in a cycle")
	var it items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &it))
	require.NotNil(t, it.CycleID)
	assert.Equal(t, cyc, *it.CycleID)
	rows := e.scopeRows(it.ID)
	require.Len(t, rows, 1)
	assert.Equal(t, scopeRow{CycleID: &cyc, Points: i16(3), Actor: &admin, Source: items.ScopeCreate, At: rows[0].At}, rows[0])
	assert.True(t, rows[0].At.Equal(e.itemTime(it.ID, "created_at")), "at is the transaction's now()")

	// PATCH estimate: a patch row with the full state (cycle kept).
	rec, d := e.patch(c, it.ID, `{"estimate_points":5}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, cyc, *d.CycleID)
	rows = e.scopeRows(it.ID)
	require.Len(t, rows, 2)
	assert.Equal(t, scopeRow{CycleID: &cyc, Points: i16(5), Actor: &admin, Source: items.ScopePatch, At: rows[1].At}, rows[1])
	assert.True(t, rows[1].At.Equal(e.itemTime(it.ID, "updated_at")))

	// Neither cycle nor estimate changes: no row (re-sending both included).
	rec, _ = e.patch(c, it.ID, `{"title":"b","estimate_points":5,"cycle_id":"`+cyc.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Len(t, e.scopeRows(it.ID), 2)

	// PATCH cycle_id null: a row with cycle null; the DTO omits cycle_id.
	rec, d = e.patch(c, it.ID, `{"cycle_id":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Nil(t, d.CycleID)
	assert.NotContains(t, rec.Body.String(), `"cycle_id"`)
	rows = e.scopeRows(it.ID)
	require.Len(t, rows, 3)
	assert.Equal(t, scopeRow{Points: i16(5), Actor: &admin, Source: items.ScopePatch, At: rows[2].At}, rows[2])
	assert.True(t, rows[2].At.Equal(e.itemTime(it.ID, "updated_at")))

	// Into another cycle and the estimate cleared in one PATCH: one row.
	rec, d = e.patch(c, it.ID, `{"cycle_id":"`+cyc2.String()+`","estimate_points":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, cyc2, *d.CycleID)
	rows = e.scopeRows(it.ID)
	require.Len(t, rows, 4)
	assert.Equal(t, scopeRow{CycleID: &cyc2, Actor: &admin, Source: items.ScopePatch, At: rows[3].At}, rows[3])
	evs := eventsOfType(e.events(p), events.ItemUpdated)
	var last items.DTO
	require.NoError(t, json.Unmarshal(evs[len(evs)-1].Payload, &last))
	assert.Equal(t, cyc2, *last.CycleID, "item.updated carries cycle_id")

	// Delete: removed true, source item_delete, the state it was deleted in.
	rec = e.do("DELETE", "/api/items/"+it.ID.String(), "", c)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	rows = e.scopeRows(it.ID)
	require.Len(t, rows, 5)
	assert.Equal(t, scopeRow{CycleID: &cyc2, Removed: true, Actor: &admin, Source: items.ScopeItemDelete, At: rows[4].At}, rows[4])
	assert.True(t, rows[4].At.Equal(e.itemTime(it.ID, "deleted_at")))

	// An item never in a cycle: an estimate change still records the state
	// (cycle null); a delete outside a cycle records nothing.
	plain := e.mustCreate(c, p, `{"title":"tanpa siklus"}`)
	assert.Empty(t, e.scopeRows(plain.ID))
	rec, _ = e.patch(c, plain.ID, `{"estimate_points":2}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rows = e.scopeRows(plain.ID)
	require.Len(t, rows, 1)
	assert.Equal(t, scopeRow{Points: i16(2), Actor: &admin, Source: items.ScopePatch, At: rows[0].At}, rows[0])
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+plain.ID.String(), "", c).Code)
	assert.Len(t, e.scopeRows(plain.ID), 1)

	// A cycle of another project, or no cycle at all: 422 invalid_cycle.
	q := e.project(c, "OTH", false)
	foreign := e.cycle(c, q, "Lain", "2026-12-14", "2026-12-27")
	other := e.mustCreate(c, p, `{"title":"lain"}`)
	for _, id := range []uuid.UUID{foreign, uuid.Must(uuid.NewV7())} {
		rec, _ = e.create(c, p, `{"title":"x","cycle_id":"`+id.String()+`"}`)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_cycle", "Siklus tidak valid."}, errOf(t, rec))
		rec, _ = e.patch(c, other.ID, `{"cycle_id":"`+id.String()+`"}`)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_cycle", "Siklus tidak valid."}, errOf(t, rec))
	}
	assert.Empty(t, e.scopeRows(other.ID))
}

// A sub-task created under a parent inherits the parent's cycle at creation
// only, and only when the request names no cycle (Ruling B3).
func TestSubtaskInheritsParentCycleOnCreate(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	a := e.cycle(c, p, "Sprint 1", "2026-12-14", "2026-12-27")
	b := e.cycle(c, p, "Sprint 2", "2026-12-28", "2027-01-10")
	parent := e.mustCreate(c, p, `{"title":"induk","cycle_id":"`+a.String()+`"}`)

	kid := e.mustCreate(c, p, `{"title":"anak","estimate_points":1,"parent_id":"`+parent.ID.String()+`"}`)
	require.NotNil(t, kid.CycleID)
	assert.Equal(t, a, *kid.CycleID)
	rows := e.scopeRows(kid.ID)
	require.Len(t, rows, 1, "the inherited cycle is recorded like any create in a cycle")
	assert.Equal(t, a, *rows[0].CycleID)
	assert.Equal(t, items.ScopeCreate, rows[0].Source)

	// The parent is in a: an explicit other cycle wins over it.
	own := e.mustCreate(c, p, `{"title":"anak sendiri","parent_id":"`+parent.ID.String()+`","cycle_id":"`+b.String()+`"}`)
	require.NotNil(t, own.CycleID)
	assert.Equal(t, b, *own.CycleID, "an explicit cycle wins")
	none := e.mustCreate(c, p, `{"title":"anak tanpa siklus","parent_id":"`+parent.ID.String()+`","cycle_id":null}`)
	assert.Nil(t, none.CycleID, "an explicit null is not inherited")
	assert.Empty(t, e.scopeRows(none.ID))

	rec, _ := e.patch(c, parent.ID, `{"cycle_id":"`+b.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, a, *e.load(kid.ID).CycleID, "the child does not follow its parent later")

	// A parent without a cycle passes nothing on.
	bare := e.mustCreate(c, p, `{"title":"induk polos"}`)
	kid2 := e.mustCreate(c, p, `{"title":"anak polos","parent_id":"`+bare.ID.String()+`"}`)
	assert.Nil(t, kid2.CycleID)
}

// Ruling F31: nothing is ADDED to a cycle that has ended (end_date before
// today WIB); items already in it keep it. The clock is testNow (15 Des WIB).
func TestItemCannotJoinEndedCycle(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	ended := e.cycle(c, p, "Sprint 1", "2026-12-01", "2026-12-14")
	lastDay := e.cycle(c, p, "Sprint 2", "2026-12-15", "2026-12-15") // ends today: not ended
	invalid := apiErr{"invalid_cycle", "Siklus tidak valid."}

	rec, _ := e.create(c, p, `{"title":"x","cycle_id":"`+ended.String()+`"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, invalid, errOf(t, rec))
	it := e.mustCreate(c, p, `{"title":"a"}`)
	rec, _ = e.patch(c, it.ID, `{"cycle_id":"`+ended.String()+`"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, invalid, errOf(t, rec))
	assert.Empty(t, e.scopeRows(it.ID))
	rec, d := e.patch(c, it.ID, `{"cycle_id":"`+lastDay.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, lastDay, *d.CycleID, "a cycle ending today is still open")

	// An item already in the ended cycle keeps it: re-sending it, editing
	// other fields and its estimate all work.
	old := e.mustCreate(c, p, `{"title":"lama"}`)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET cycle_id = $2 WHERE id = $1`, old.ID, ended)
	require.NoError(t, err)
	rec, d = e.patch(c, old.ID, `{"title":"lama 2","cycle_id":"`+ended.String()+`","estimate_points":3}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, ended, *d.CycleID)
	rows := e.scopeRows(old.ID)
	require.Len(t, rows, 1)
	assert.Equal(t, ended, *rows[0].CycleID)

	// A sub-task does not inherit an ended cycle: it is created in none.
	kid := e.mustCreate(c, p, `{"title":"anak","parent_id":"`+old.ID.String()+`"}`)
	assert.Nil(t, kid.CycleID)
	assert.Empty(t, e.scopeRows(kid.ID))
}

// An archived item is read-only: a cycle change is 409 item_archived.
func TestArchivedItemCycleReadOnly(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	cyc := e.cycle(c, p, "Sprint 1", "2026-12-14", "2026-12-27")
	it := e.mustCreate(c, p, `{"title":"arsip"}`)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET archived_at = now() WHERE id = $1`, it.ID)
	require.NoError(t, err)
	for _, body := range []string{`{"cycle_id":"` + cyc.String() + `"}`, `{"cycle_id":null,"estimate_points":2}`} {
		rec, _ := e.patch(c, it.ID, body)
		require.Equal(t, 409, rec.Code, rec.Body.String())
		assert.Equal(t, "item_archived", errOf(t, rec).Code, body)
	}
	assert.Nil(t, e.load(it.ID).CycleID)
	assert.Empty(t, e.scopeRows(it.ID))
}
