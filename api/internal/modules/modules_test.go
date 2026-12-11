package modules_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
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
	"pmapp/internal/items"
	"pmapp/internal/modules"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	c    *http.Cookie
	pid  uuid.UUID
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	e.user("a@x.test", "Admin", "admin")
	e.c = e.login("a@x.test")
	e.pid = e.project(e.c, "MOD", false)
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

func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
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

func (e *env) project(c *http.Cookie, key string, private bool) uuid.UUID {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", string(b), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p.ID
}

func (e *env) createIn(pid uuid.UUID, c *http.Cookie, extra map[string]any) items.DTO {
	e.t.Helper()
	body := map[string]any{"title": "Task"}
	for k, v := range extra {
		body[k] = v
	}
	b, _ := json.Marshal(body)
	rec := e.do("POST", "/api/projects/"+pid.String()+"/items", string(b), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) create(title string) items.DTO {
	return e.createIn(e.pid, e.c, map[string]any{"title": title})
}

type modDTO struct {
	ID          uuid.UUID  `json:"id"`
	ProjectID   uuid.UUID  `json:"project_id"`
	Name        string     `json:"name"`
	Description *string    `json:"description"`
	LeadUserID  *uuid.UUID `json:"lead_user_id"`
	StartDate   *string    `json:"start_date"`
	TargetDate  *string    `json:"target_date"`
	Version     int64      `json:"version"`
}

type apiErr struct{ Code, Message string }

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apiErr {
	t.Helper()
	var b struct {
		Error apiErr `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error
}

func (e *env) events(pid uuid.UUID) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, pid, 0, 100000)
	require.NoError(e.t, err)
	return evs
}

func ofType(evs []events.Event, typ string) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

func (e *env) newModule(name string) modDTO {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": name})
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/modules", string(b), e.c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var m modDTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &m))
	return m
}

func (e *env) patchItem(id uuid.UUID, body string) *httptest.ResponseRecorder {
	return e.do("PATCH", "/api/items/"+id.String(), body, e.c)
}

func (e *env) getItem(id uuid.UUID) items.DTO {
	e.t.Helper()
	rec := e.do("GET", "/api/items/"+id.String(), "", e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out struct {
		Item items.DTO `json:"item"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	if out.Item.ID == uuid.Nil { // the item may be sent bare
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out.Item))
	}
	return out.Item
}

func (e *env) ids(ms ...modDTO) []uuid.UUID {
	out := make([]uuid.UUID, len(ms))
	for i, m := range ms {
		out[i] = m.ID
	}
	return out
}

func idsJSON(ids ...uuid.UUID) string {
	b, _ := json.Marshal(map[string]any{"module_ids": ids})
	return string(b)
}

func TestModuleCRUD(t *testing.T) {
	e := newEnv(t)
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/modules",
		`{"name":"  API  ","description":"Endpoint publik","start_date":"2026-12-01","target_date":"2027-01-20"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.ElementsMatch(t, []string{"id", "project_id", "name", "description", "lead_user_id", "start_date", "target_date", "version", "created_at"}, keys(raw))
	var m modDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
	assert.Equal(t, "API", m.Name)
	assert.Equal(t, int64(1), m.Version)
	assert.Equal(t, "2027-01-20", *m.TargetDate)

	// module.created carries exactly the DTO keys.
	created := ofType(e.events(e.pid), events.ModuleCreated)
	require.Len(t, created, 1)
	var payload map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(created[0].Payload, &payload))
	assert.ElementsMatch(t, keys(raw), keys(payload))

	// Same name ignoring case: 409.
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"api"}`, e.c)
	require.Equal(t, 409, rec.Code)
	assert.Equal(t, apiErr{"module_name_taken", "Nama modul sudah dipakai."}, errOf(t, rec))

	for _, name := range []string{`""`, `"   "`, `"` + strings.Repeat("x", 81) + `"`} {
		rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":`+name+`}`, e.c)
		require.Equal(t, 422, rec.Code, name)
		assert.Equal(t, apiErr{"invalid_module_name", "Nama modul 1–80 karakter."}, errOf(t, rec))
	}
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Z","description":"`+strings.Repeat("d", 2001)+`"}`, e.c)
	assert.Equal(t, 422, rec.Code)
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Z","start_date":"2027-02-01","target_date":"2027-01-01"}`, e.c)
	assert.Equal(t, 422, rec.Code)
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Z","start_date":"1 Jan","target_date":"2027-01-02"}`, e.c)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_module_date", "Tanggal tidak valid. Pilih ulang tanggal mulai dan target."}, errOf(t, rec))

	// PATCH: rename bumps the version and emits module.updated; a no-op does neither.
	rec = e.do("PATCH", "/api/modules/"+m.ID.String(), `{"name":"API v2","target_date":null}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var up modDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &up))
	assert.Equal(t, "API v2", up.Name)
	assert.Nil(t, up.TargetDate)
	assert.Equal(t, int64(2), up.Version)
	assert.Equal(t, "Endpoint publik", *up.Description)
	rec = e.do("PATCH", "/api/modules/"+m.ID.String(), `{"name":"API v2"}`, e.c)
	require.Equal(t, 200, rec.Code)
	assert.Len(t, ofType(e.events(e.pid), events.ModuleUpdated), 1)

	// Renaming onto another module's name (any case): 409.
	other := e.newModule("Web")
	rec = e.do("PATCH", "/api/modules/"+other.ID.String(), `{"name":"api V2"}`, e.c)
	require.Equal(t, 409, rec.Code)
	assert.Equal(t, "module_name_taken", errOf(t, rec).Code)
	// Its own name in another case is fine.
	rec = e.do("PATCH", "/api/modules/"+other.ID.String(), `{"name":"WEB"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// A lead who cannot view the private project: 422 invalid_module.
	priv := e.project(e.c, "PRV", true)
	outsider := e.user("o@x.test", "Outsider", "member")
	rec = e.do("POST", "/api/projects/"+priv.String()+"/modules", `{"name":"Rahasia","lead_user_id":"`+outsider.String()+`"}`, e.c)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_module", "Modul tidak valid."}, errOf(t, rec))
	// A deactivated user cannot lead either; an active member can.
	lead := e.user("l@x.test", "Lead", "member")
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Dipimpin","lead_user_id":"`+lead.String()+`"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	e.exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, lead)
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Lain","lead_user_id":"`+lead.String()+`"}`, e.c)
	assert.Equal(t, 422, rec.Code)
}

func keys(m map[string]json.RawMessage) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// Any member with write access manages modules; a user who cannot see the
// project gets 404, not 403.
func TestModulePermissions(t *testing.T) {
	e := newEnv(t)
	e.user("m@x.test", "Member", "member")
	mc := e.login("m@x.test")
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Oleh anggota"}`, mc)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var m modDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
	rec = e.do("PATCH", "/api/modules/"+m.ID.String(), `{"name":"Diganti"}`, mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rec = e.do("DELETE", "/api/modules/"+m.ID.String(), "", mc)
	require.Equal(t, 204, rec.Code, rec.Body.String())

	priv := e.project(e.c, "PRV", true)
	rec = e.do("POST", "/api/projects/"+priv.String()+"/modules", `{"name":"X"}`, e.c)
	require.Equal(t, 201, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
	rec = e.do("POST", "/api/projects/"+priv.String()+"/modules", `{"name":"Y"}`, mc)
	assert.Equal(t, 404, rec.Code)
	rec = e.do("PATCH", "/api/modules/"+m.ID.String(), `{"name":"Y"}`, mc)
	assert.Equal(t, 404, rec.Code)
	rec = e.do("DELETE", "/api/modules/"+m.ID.String(), "", mc)
	assert.Equal(t, 404, rec.Code)
	rec = e.do("DELETE", "/api/modules/"+uuid.NewString(), "", e.c)
	assert.Equal(t, 404, rec.Code)
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Anon"}`, nil)
	assert.Equal(t, 401, rec.Code)
}

func TestItemModuleIDs(t *testing.T) {
	e := newEnv(t)
	m1, m2 := e.newModule("Satu"), e.newModule("Dua")
	it := e.create("Task")
	assert.Empty(t, it.ModuleIDs)

	rec := e.patchItem(it.ID, idsJSON(m1.ID, m2.ID))
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var got items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	want := e.ids(m1, m2)
	slices.SortFunc(want, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	assert.Equal(t, want, got.ModuleIDs)
	assert.Equal(t, it.Version+1, got.Version)
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='module_added'`, it.ID))
	var data string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT data::text FROM activities WHERE item_id=$1 AND kind='module_added' AND data->>'module_id'=$2`, it.ID, m1.ID.String()).Scan(&data))
	assert.JSONEq(t, `{"module_id":"`+m1.ID.String()+`","name":"Satu"}`, data)
	updated := ofType(e.events(e.pid), events.ItemUpdated)
	require.NotEmpty(t, updated)
	assert.Contains(t, string(updated[len(updated)-1].Payload), m1.ID.String())

	// Re-sending the same set changes nothing: no version bump.
	rec = e.patchItem(it.ID, idsJSON(m2.ID, m1.ID))
	require.Equal(t, 200, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, it.Version+1, got.Version)

	// Dropping one logs module_removed with its name.
	rec = e.patchItem(it.ID, idsJSON(m2.ID))
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='module_removed' AND data->>'name'='Satu'`, it.ID))
	// An empty set clears; the key is then omitted from the JSON (ruling F3).
	rec = e.patchItem(it.ID, `{"module_ids":[]}`)
	require.Equal(t, 200, rec.Code)
	assert.NotContains(t, rec.Body.String(), "module_ids")

	// A module of another project (or unknown) is refused, nothing is written.
	otherPid := e.project(e.c, "OTH", false)
	rec = e.do("POST", "/api/projects/"+otherPid.String()+"/modules", `{"name":"Asing"}`, e.c)
	var foreign modDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &foreign))
	for _, id := range []uuid.UUID{foreign.ID, uuid.New()} {
		rec = e.patchItem(it.ID, idsJSON(m1.ID, id))
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_module", "Modul tidak valid."}, errOf(t, rec))
	}
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_item_modules WHERE item_id=$1`, it.ID))

	// Create with module_ids; a foreign module is 422 and creates nothing.
	made := e.createIn(e.pid, e.c, map[string]any{"title": "Dengan modul", "module_ids": []uuid.UUID{m1.ID}})
	assert.Equal(t, []uuid.UUID{m1.ID}, made.ModuleIDs)
	before := e.count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.pid)
	b, _ := json.Marshal(map[string]any{"title": "Salah", "module_ids": []uuid.UUID{foreign.ID}})
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/items", string(b), e.c)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_module", errOf(t, rec).Code)
	assert.Equal(t, before, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.pid))
}

// Membership of an archived item is kept, but the item is read-only.
func TestArchivedItemModuleIDsReadOnly(t *testing.T) {
	e := newEnv(t)
	m := e.newModule("Satu")
	it := e.createIn(e.pid, e.c, map[string]any{"title": "Arsip", "module_ids": []uuid.UUID{m.ID}})
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id=$1`, it.ID)
	rec := e.patchItem(it.ID, `{"module_ids":[]}`)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "item_archived", errOf(t, rec).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_modules WHERE item_id=$1`, it.ID))
}

func TestDeleteModuleKeepsItemVersions(t *testing.T) {
	e := newEnv(t)
	m, keep := e.newModule("Hapus"), e.newModule("Tetap")
	a := e.createIn(e.pid, e.c, map[string]any{"title": "A", "module_ids": []uuid.UUID{m.ID, keep.ID}})
	b := e.createIn(e.pid, e.c, map[string]any{"title": "B", "module_ids": []uuid.UUID{m.ID}})
	before := len(e.events(e.pid))

	rec := e.do("DELETE", "/api/modules/"+m.ID.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())

	assert.Equal(t, a.Version, e.getItem(a.ID).Version)
	assert.Equal(t, b.Version, e.getItem(b.ID).Version)
	assert.Equal(t, []uuid.UUID{keep.ID}, e.getItem(a.ID).ModuleIDs)
	assert.Empty(t, e.getItem(b.ID).ModuleIDs)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_item_modules WHERE module_id=$1`, m.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM modules WHERE id=$1`, m.ID))

	evs := e.events(e.pid)[before:]
	require.Len(t, evs, 1, "one module.deleted, no per-item events")
	assert.Equal(t, events.ModuleDeleted, evs[0].Type)
	assert.JSONEq(t, `{"id":"`+m.ID.String()+`"}`, string(evs[0].Payload))

	rec = e.do("DELETE", "/api/modules/"+m.ID.String(), "", e.c)
	assert.Equal(t, 404, rec.Code)
}

func TestSnapshotModules(t *testing.T) {
	e := newEnv(t)
	m := e.newModule("Satu")
	in := e.createIn(e.pid, e.c, map[string]any{"title": "Anggota", "module_ids": []uuid.UUID{m.ID}})
	out := e.create("Bukan anggota")
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var snap struct {
		Modules []modDTO `json:"modules"`
		Items   []struct {
			ID        uuid.UUID   `json:"id"`
			ModuleIDs []uuid.UUID `json:"module_ids"`
		} `json:"items"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	require.Len(t, snap.Modules, 1)
	assert.Equal(t, m.ID, snap.Modules[0].ID)
	assert.Equal(t, "Satu", snap.Modules[0].Name)
	for _, it := range snap.Items {
		switch it.ID {
		case in.ID:
			assert.Equal(t, []uuid.UUID{m.ID}, it.ModuleIDs)
		case out.ID:
			assert.Empty(t, it.ModuleIDs)
		}
	}
	// An item without modules carries no module_ids key at all (ruling F3).
	var raw struct {
		Items []map[string]json.RawMessage `json:"items"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	for _, it := range raw.Items {
		var id uuid.UUID
		require.NoError(t, json.Unmarshal(it["id"], &id))
		_, has := it["module_ids"]
		assert.Equal(t, id == in.ID, has)
	}
	// A private project's modules are not readable by a non-member.
	priv := e.project(e.c, "PRV", true)
	e.user("o@x.test", "Out", "member")
	rec = e.do("GET", "/api/projects/"+priv.String()+"/snapshot", "", e.login("o@x.test"))
	assert.Equal(t, 404, rec.Code)
}

// A deleted item keeps its membership rows (soft delete); they never surface.
func TestSoftDeletedItemMembershipHidden(t *testing.T) {
	e := newEnv(t)
	m := e.newModule("Satu")
	it := e.createIn(e.pid, e.c, map[string]any{"title": "Hapus", "module_ids": []uuid.UUID{m.ID}})
	rec := e.do("DELETE", "/api/items/"+it.ID.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	rec = e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	assert.NotContains(t, rec.Body.String(), it.ID.String())
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), q, args...)
	require.NoError(e.t, err)
}

// Every module event echoes the request's X-Client-Mutation-Id and carries
// the DTO of the answer (module.updated) or {"id"} (module.deleted): the
// payloads a subscribe replays after a reconnect (T11 review). Re-sending
// the stored dates is a no-op (no version, no event).
func TestModuleEventsCarryMutationIDAndDTO(t *testing.T) {
	e := newEnv(t)
	send := func(method, path, body, cmid string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Client-Mutation-Id", cmid)
		req.AddCookie(e.c)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		return rec
	}
	rec := send("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"API","start_date":"2026-12-01","target_date":"2027-01-20"}`, "cm-create")
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var m modDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
	rec = send("PATCH", "/api/modules/"+m.ID.String(), `{"description":"Baru"}`, "cm-update")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	updatedBody := rec.Body.String()

	// The same dates again: nothing changes.
	rec = send("PATCH", "/api/modules/"+m.ID.String(), `{"start_date":"2026-12-01","target_date":"2027-01-20"}`, "cm-same")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var same modDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &same))
	assert.Equal(t, int64(2), same.Version)

	require.Equal(t, 204, send("DELETE", "/api/modules/"+m.ID.String(), "", "cm-delete").Code)

	evs := e.events(e.pid)
	var got []string
	for _, ev := range evs {
		if strings.HasPrefix(ev.Type, "module.") {
			got = append(got, ev.Type+" "+ev.ClientMutationID)
		}
	}
	assert.Equal(t, []string{"module.created cm-create", "module.updated cm-update", "module.deleted cm-delete"}, got)
	upd := ofType(evs, events.ModuleUpdated)
	require.Len(t, upd, 1)
	assert.JSONEq(t, updatedBody, string(upd[0].Payload), "module.updated carries the PATCH answer")
	assert.Equal(t, int64(2), upd[0].Version)
}

// AppSec L4: a project holds at most 500 modules (every one is in every
// snapshot); the 501st is 422 too_many_modules.
func TestModulesCappedPerProject(t *testing.T) {
	e := newEnv(t)
	e.exec(`INSERT INTO modules (id, project_id, name, created_by)
		SELECT gen_random_uuid(), $1, 'Lama ' || g, (SELECT created_by FROM projects WHERE id = $1)
		FROM generate_series(1, $2::int - 1) g`, e.pid, modules.MaxModules)
	e.newModule("Terakhir")
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Kelebihan"}`, e.c)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"code":"too_many_modules"`)
	assert.Contains(t, rec.Body.String(), `"message":"Maksimal 500 modul per proyek. Hapus modul lama yang tidak dipakai."`)
}
