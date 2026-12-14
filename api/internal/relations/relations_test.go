package relations_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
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
	"pmapp/internal/relations"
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
	e.pid = e.project(e.c, "REL", false)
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

type relDTO struct {
	ID         uuid.UUID `json:"id"`
	ProjectID  uuid.UUID `json:"project_id"`
	Kind       string    `json:"kind"`
	FromItemID uuid.UUID `json:"from_item_id"`
	ToItemID   uuid.UUID `json:"to_item_id"`
}

func (e *env) add(src, dst uuid.UUID, kind string) *httptest.ResponseRecorder {
	b, _ := json.Marshal(map[string]any{"kind": kind, "item_id": dst})
	return e.do("POST", "/api/items/"+src.String()+"/relations", string(b), e.c)
}

func (e *env) mustAdd(src, dst uuid.UUID, kind string) relDTO {
	e.t.Helper()
	rec := e.add(src, dst, kind)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var out struct {
		Relation relDTO `json:"relation"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Relation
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

const invalidMsg = "Relasi hanya antar-task aktif di proyek yang sama."

func TestCreateRelationKinds(t *testing.T) {
	e := newEnv(t)
	a, b, c, d := e.create("A"), e.create("B"), e.create("C"), e.create("D")

	r := e.mustAdd(a.ID, b.ID, "blocks")
	assert.Equal(t, "blocks", r.Kind)
	assert.Equal(t, a.ID, r.FromItemID)
	assert.Equal(t, b.ID, r.ToItemID)
	assert.Equal(t, e.pid, r.ProjectID)

	// blocked_by (C by D) is stored as blocks D -> C.
	r = e.mustAdd(c.ID, d.ID, "blocked_by")
	assert.Equal(t, "blocks", r.Kind)
	assert.Equal(t, d.ID, r.FromItemID)
	assert.Equal(t, c.ID, r.ToItemID)

	r = e.mustAdd(b.ID, a.ID, "relates_to") // stored once, smaller id first
	lo, hi := a.ID, b.ID
	if strings.Compare(hi.String(), lo.String()) < 0 {
		lo, hi = hi, lo
	}
	assert.Equal(t, "relates_to", r.Kind)
	assert.Equal(t, lo, r.FromItemID)
	assert.Equal(t, hi, r.ToItemID)

	r = e.mustAdd(a.ID, c.ID, "duplicate_of")
	assert.Equal(t, "duplicate_of", r.Kind)
	assert.Equal(t, a.ID, r.FromItemID)
	assert.Equal(t, c.ID, r.ToItemID)

	assert.Equal(t, 422, e.add(a.ID, d.ID, "sibling").Code)
}

func TestRelationValidation(t *testing.T) {
	e := newEnv(t)
	a, b := e.create("A"), e.create("B")
	other := e.project(e.c, "OTH", false)
	foreign := e.createIn(other, e.c, nil)
	gone := e.create("Gone")
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+gone.ID.String(), "", e.c).Code)
	req := e.createIn(e.pid, e.c, map[string]any{"title": "Req", "intake": true})

	for name, rec := range map[string]*httptest.ResponseRecorder{
		"other project": e.add(a.ID, foreign.ID, "blocks"),
		"deleted":       e.add(a.ID, gone.ID, "blocks"),
		"unknown":       e.add(a.ID, uuid.New(), "relates_to"),
		"intake target": e.add(a.ID, req.ID, "blocks"),
		"intake source": e.add(req.ID, a.ID, "blocks"),
		"self":          e.add(a.ID, a.ID, "relates_to"),
	} {
		assert.Equal(t, 422, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_relation", invalidMsg}, errOf(t, rec), name)
	}
	// An intake request cannot be the source of the duplicate_of either: the
	// general endpoint rejects every kind.
	assert.Equal(t, 422, e.add(req.ID, a.ID, "duplicate_of").Code)

	e.mustAdd(a.ID, b.ID, "blocks")
	rec := e.add(a.ID, b.ID, "blocks")
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, apiErr{"relation_exists", "Relasi ini sudah ada."}, errOf(t, rec))

	// Blocked_by B,A is the same row as blocks A,B.
	assert.Equal(t, "relation_exists", errOf(t, e.add(b.ID, a.ID, "blocked_by")).Code)

	rec = e.add(b.ID, a.ID, "blocks")
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, apiErr{"relation_cycle", "Dua task tidak bisa saling memblokir."}, errOf(t, rec))
	assert.Equal(t, "relation_cycle", errOf(t, e.add(a.ID, b.ID, "blocked_by")).Code)

	e.mustAdd(a.ID, b.ID, "duplicate_of")
	rec = e.add(b.ID, a.ID, "duplicate_of")
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_relation", "Dua task tidak bisa saling menjadi duplikat."}, errOf(t, rec))

	e.mustAdd(a.ID, b.ID, "relates_to")
	assert.Equal(t, "relation_exists", errOf(t, e.add(b.ID, a.ID, "relates_to")).Code)
	assert.Equal(t, "relation_exists", errOf(t, e.add(a.ID, b.ID, "relates_to")).Code)

	// Archived source: 409 item_archived. An archived target is allowed (F5).
	arch, tgt := e.create("Arsip"), e.create("Target")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, arch.ID)
	rec = e.add(arch.ID, tgt.ID, "blocks")
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "item_archived", errOf(t, rec).Code)
	e.mustAdd(tgt.ID, arch.ID, "blocks")

	// Unknown source.
	assert.Equal(t, 404, e.add(uuid.New(), a.ID, "blocks").Code)

	// A malformed item_id is a body error: 400 invalid_json, before any item
	// is read.
	for _, body := range []string{`{"kind":"blocks","item_id":"bukan-uuid"}`, `{"kind":"blocks","item_id":42}`} {
		rec = e.do("POST", "/api/items/"+a.ID.String()+"/relations", body, e.c)
		assert.Equal(t, 400, rec.Code, body)
		assert.Equal(t, "invalid_json", errOf(t, rec).Code, body)
	}
}

// Only a direct pair is a cycle (spec §5.2: longer cycles are not checked;
// the Fase 3 Gantt must tolerate them): A blocks B, B blocks C, C blocks A is
// stored.
func TestBlocksChainOfThreeIsAllowed(t *testing.T) {
	e := newEnv(t)
	a, b, c := e.create("A"), e.create("B"), e.create("C")
	e.mustAdd(a.ID, b.ID, "blocks")
	e.mustAdd(b.ID, c.ID, "blocks")
	e.mustAdd(c.ID, a.ID, "blocks")
	assert.Equal(t, 3, e.count(`SELECT count(*) FROM item_relations WHERE kind = 'blocks'`))
	// The direct reverse of any link is still refused.
	assert.Equal(t, "relation_cycle", errOf(t, e.add(b.ID, a.ID, "blocks")).Code)
	assert.Equal(t, "relation_cycle", errOf(t, e.add(a.ID, c.ID, "blocks")).Code)
}

func TestRelationEventsAndActivity(t *testing.T) {
	e := newEnv(t)
	a, b := e.create("A"), e.create("B")
	r := e.mustAdd(a.ID, b.ID, "blocks")

	evs := ofType(e.events(e.pid), events.RelationCreated)
	require.Len(t, evs, 1)
	assert.Equal(t, r.ID, evs[0].EntityID)
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(evs[0].Payload, &m))
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	assert.ElementsMatch(t, []string{"id", "project_id", "kind", "from_item_id", "to_item_id", "created_at"}, keys)

	type act struct {
		Kind string
		Data json.RawMessage
	}
	acts := func(id uuid.UUID, kind string) []act {
		rows, err := e.pool.Query(context.Background(), `SELECT kind, data FROM activities WHERE item_id=$1 AND kind=$2`, id, kind)
		require.NoError(t, err)
		defer rows.Close()
		var out []act
		for rows.Next() {
			var x act
			require.NoError(t, rows.Scan(&x.Kind, &x.Data))
			out = append(out, x)
		}
		return out
	}
	check := func(kind string) {
		fa, ta := acts(a.ID, kind), acts(b.ID, kind)
		require.Len(t, fa, 1, kind)
		require.Len(t, ta, 1, kind)
		assert.JSONEq(t, `{"kind":"blocks","role":"from","item":{"id":"`+b.ID.String()+`","key":"`+b.Key+`"}}`, string(fa[0].Data))
		assert.JSONEq(t, `{"kind":"blocks","role":"to","item":{"id":"`+a.ID.String()+`","key":"`+a.Key+`"}}`, string(ta[0].Data))
	}
	check("relation_added")

	rec := e.do("DELETE", "/api/relations/"+r.ID.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	del := ofType(e.events(e.pid), events.RelationDeleted)
	require.Len(t, del, 1)
	assert.Equal(t, r.ID, del[0].EntityID)
	assert.JSONEq(t, `{"id":"`+r.ID.String()+`","from_item_id":"`+a.ID.String()+`","to_item_id":"`+b.ID.String()+`"}`, string(del[0].Payload))
	check("relation_removed")
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM item_relations`))

	assert.Equal(t, 404, e.do("DELETE", "/api/relations/"+r.ID.String(), "", e.c).Code)
}

func TestDeletingItemDropsRelationsSilently(t *testing.T) {
	e := newEnv(t)
	a, b, c := e.create("A"), e.create("B"), e.create("C")
	e.mustAdd(a.ID, b.ID, "blocks")
	e.mustAdd(c.ID, a.ID, "relates_to")
	e.mustAdd(b.ID, c.ID, "duplicate_of")
	require.Equal(t, 3, e.count(`SELECT count(*) FROM item_relations`))

	require.Equal(t, 204, e.do("DELETE", "/api/items/"+a.ID.String(), "", e.c).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations`), "only B->C is left")
	assert.Empty(t, ofType(e.events(e.pid), events.RelationDeleted))

	// An intake request that is deleted takes its relation (the duplicate_of) too.
	req := e.createIn(e.pid, e.c, map[string]any{"title": "Req", "intake": true})
	e.exec(`INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by)
	        VALUES (gen_random_uuid(), $1, $2, $3, 'duplicate_of', (SELECT created_by FROM work_items WHERE id = $2))`, e.pid, req.ID, c.ID)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+req.ID.String(), "", e.c).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations`))
	assert.Empty(t, ofType(e.events(e.pid), events.RelationDeleted))
}

func TestArchivingKeepsRelations(t *testing.T) {
	e := newEnv(t)
	a, b := e.create("A"), e.create("B")
	e.mustAdd(a.ID, b.ID, "blocks")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, a.ID)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations`))
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, b.ID)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations`))
	// Removing a relation of an archived item stays possible.
	var id uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM item_relations`).Scan(&id))
	assert.Equal(t, 204, e.do("DELETE", "/api/relations/"+id.String(), "", e.c).Code)
}

func TestSnapshotRelationsSkipDeletedItems(t *testing.T) {
	e := newEnv(t)
	a, b, c := e.create("A"), e.create("B"), e.create("C")
	e.mustAdd(a.ID, b.ID, "blocks")
	e.mustAdd(a.ID, c.ID, "relates_to")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, c.ID)
	// Soft delete behind the api's back (a Fase 1.1 build): the row is still there.
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id = $1`, b.ID)

	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var sn struct {
		Relations []relDTO `json:"relations"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &sn))
	require.Len(t, sn.Relations, 1, "the archived end counts, the deleted one does not")
	assert.Equal(t, "relates_to", sn.Relations[0].Kind)

	// An empty project reads [] not null.
	rec = e.do("GET", "/api/projects/"+e.project(e.c, "EMP", false).String()+"/snapshot", "", e.c)
	assert.Contains(t, rec.Body.String(), `"relations":[]`)
}

// Final review M8, kept on purpose: a relation from a declined intake
// request (the Tandai duplikat trail) stays in the snapshot although the
// request does not travel in it: spec §5.2 ruling M4 shows it on the target
// as "Punya duplikat: … (ditolak di Intake)" and the client reads relations
// from the snapshot only. A pending request's relation is there too.
func TestSnapshotRelationsKeepDeclinedDuplicate(t *testing.T) {
	e := newEnv(t)
	c := e.create("C")
	declined := e.createIn(e.pid, e.c, map[string]any{"title": "Ditolak", "intake": true})
	pending := e.createIn(e.pid, e.c, map[string]any{"title": "Menunggu", "intake": true})
	for _, req := range []uuid.UUID{declined.ID, pending.ID} {
		e.exec(`INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by)
		        VALUES (gen_random_uuid(), $1, $2, $3, 'duplicate_of', (SELECT created_by FROM work_items WHERE id = $2))`, e.pid, req, c.ID)
	}
	e.exec(`UPDATE work_items SET intake_state = 'declined', intake_declined_at = now() WHERE id = $1`, declined.ID)

	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var sn struct {
		Relations []relDTO `json:"relations"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &sn))
	from := map[uuid.UUID]bool{}
	for _, r := range sn.Relations {
		from[r.FromItemID] = true
	}
	assert.Len(t, sn.Relations, 2)
	assert.True(t, from[declined.ID], "the declined duplicate stays")
	assert.True(t, from[pending.ID])
}

func TestRelationHiddenProject404(t *testing.T) {
	e := newEnv(t)
	priv := e.project(e.c, "PRV", true)
	a, b := e.createIn(priv, e.c, nil), e.createIn(priv, e.c, nil)
	r := e.mustAdd(a.ID, b.ID, "blocks")

	e.user("m@x.test", "Member", "member")
	mc := e.login("m@x.test")
	body := `{"kind":"blocks","item_id":"` + b.ID.String() + `"}`
	rec := e.do("POST", "/api/items/"+a.ID.String()+"/relations", body, mc)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "item_not_found", errOf(t, rec).Code)
	rec = e.do("DELETE", "/api/relations/"+r.ID.String(), "", mc)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "relation_not_found", errOf(t, rec).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations`))

	// A member of a public project aiming at an item of the hidden one gets the
	// same answer as for an unknown item.
	pub := e.createIn(e.pid, e.c, nil)
	rec = e.do("POST", "/api/items/"+pub.ID.String()+"/relations", body, mc)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_relation", invalidMsg}, errOf(t, rec))
	unknown := `{"kind":"blocks","item_id":"` + uuid.NewString() + `"}`
	rec2 := e.do("POST", "/api/items/"+pub.ID.String()+"/relations", unknown, mc)
	assert.Equal(t, rec.Body.String(), rec2.Body.String())
}

// AppSec L4: a task takes part in at most 100 relations (either end); a new
// one on a full task, as source or as target, is 422 too_many_relations.
func TestRelationsCappedPerItem(t *testing.T) {
	e := newEnv(t)
	full, free, other := e.create("Penuh"), e.create("Bebas"), e.create("Lain")
	e.exec(`WITH t AS (
		INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		SELECT gen_random_uuid(), w.project_id, 1000 + g, 'task', 'T' || g, w.status_id, 'none', 'z' || lpad(g::text, 4, '0'), w.created_by
		FROM work_items w, generate_series(1, $2::int - 1) g WHERE w.id = $1
		RETURNING id, project_id, created_by)
		INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by)
		SELECT gen_random_uuid(), t.project_id, $1, t.id, 'blocks', t.created_by FROM t`, full.ID, relations.MaxPerItem)
	e.mustAdd(other.ID, full.ID, "relates_to") // the 100th
	want := apiErr{"too_many_relations", "Maksimal 100 relasi per task."}
	rec := e.add(full.ID, free.ID, "blocks")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, want, errOf(t, rec))
	rec = e.add(free.ID, full.ID, "duplicate_of")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, want, errOf(t, rec))
	e.mustAdd(free.ID, other.ID, "blocks")
}
