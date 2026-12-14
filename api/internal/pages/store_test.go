package pages_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/pages"
	"pmapp/internal/server"
)

// storeEnv is an env with one page and a live write grant of the admin.
type storeEnv struct {
	*env
	page meta
	sess uuid.UUID
}

func newStoreEnv(t *testing.T) *storeEnv {
	e := newEnv(t)
	s := &storeEnv{env: e, page: e.create(`{"title":"Rapat"}`), sess: e.sessionOf(e.c)}
	e.grantFor(s.page.ID, e.admin, s.sess, "write", time.Now().Add(12*time.Hour))
	return s
}

// writer is a new member with a live session and a grant of mode on the page.
func (e *storeEnv) writer(name, mode string) uuid.UUID {
	e.t.Helper()
	email := strings.ToLower(name) + "@x.test"
	id := e.user(email, name, "member")
	e.grantFor(e.page.ID, id, e.sessionOf(e.login(email)), mode, time.Now().Add(12*time.Hour))
	return id
}

func pdoc(nodes ...string) string {
	return `{"type":"doc","content":[` + strings.Join(nodes, ",") + `]}`
}

func para(text string) string {
	return `{"type":"paragraph","content":[{"type":"text","text":` + j(text) + `}]}`
}

func mentionPara(text string, id uuid.UUID) string {
	return `{"type":"paragraph","content":[{"type":"text","text":` + j(text) + `},{"type":"mention","attrs":{"id":"` + id.String() + `","label":"Label palsu"}}]}`
}

// req is a store by the admin of a page holding one paragraph; the state is
// an opaque blob for Go.
func (e *storeEnv) req(base int64, text string) pages.StoreRequest {
	return e.docReq(base, "state:"+text, pdoc(para(text)))
}

func (e *storeEnv) docReq(base int64, state, doc string) pages.StoreRequest {
	return pages.StoreRequest{PageID: e.page.ID, BaseRev: base, StateB64: base64.StdEncoding.EncodeToString([]byte(state)),
		Content: json.RawMessage(doc), EditorIDs: []uuid.UUID{e.admin}, LastEditorID: &e.admin}
}

func (e *storeEnv) post(req pages.StoreRequest) *httptest.ResponseRecorder {
	return e.callInternal("/internal/collab/store", j(req))
}

// storeAt calls Store with the clock at now.
func (e *storeEnv) storeAt(now time.Time, req pages.StoreRequest) pages.StoreResult {
	e.t.Helper()
	res, err := pages.Store(context.Background(), e.pool, req, pages.StoreDeps{Now: func() time.Time { return now }})
	require.NoError(e.t, err)
	return res
}

type storeRes struct {
	ContentRev int64 `json:"content_rev"`
	Emitted    bool  `json:"emitted"`
}

func (e *storeEnv) ok(rec *httptest.ResponseRecorder) storeRes {
	e.t.Helper()
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var r storeRes
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &r))
	return r
}

func (e *storeEnv) refused(rec *httptest.ResponseRecorder, status int, code string) {
	e.t.Helper()
	require.Equal(e.t, status, rec.Code, rec.Body.String())
	assert.Equal(e.t, code, errOf(e.t, rec).Code)
}

type pageRow struct {
	state, sha, content []byte
	text                string
	bytes               int
	rev, version        int64
	by                  *uuid.UUID
	at                  *time.Time
	editors             []uuid.UUID
	xmin                string
}

func (e *storeEnv) row() pageRow {
	e.t.Helper()
	var r pageRow
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT ydoc_state, content_sha256, content, content_text, content_bytes,
		content_rev, version, content_updated_by, content_updated_at, editors_since_revision, xmin::text FROM pages WHERE id = $1`, e.page.ID).
		Scan(&r.state, &r.sha, &r.content, &r.text, &r.bytes, &r.rev, &r.version, &r.by, &r.at, &r.editors, &r.xmin))
	return r
}

type revRow struct {
	content []byte
	text    string
	editors []uuid.UUID
	at      time.Time
}

func (e *storeEnv) revisions() []revRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT content, content_text, editor_ids, created_at FROM page_revisions WHERE page_id = $1 ORDER BY created_at`, e.page.ID)
	require.NoError(e.t, err)
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (revRow, error) {
		var v revRow
		return v, r.Scan(&v.content, &v.text, &v.editors, &v.at)
	})
	require.NoError(e.t, err)
	return out
}

func (e *storeEnv) contentEvents() []events.Event {
	var out []events.Event
	for _, ev := range e.pageEvents() {
		if ev.Type == events.PageUpdated {
			out = append(out, ev)
		}
	}
	return out
}

// holdProject locks the project row in another transaction until release;
// holdPage does so with the page row.
func (e *storeEnv) holdProject() (release func()) {
	return e.hold(`SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE`, e.pid)
}

func (e *storeEnv) holdPage() (release func()) {
	return e.hold(`SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE`, e.page.ID)
}

func (e *storeEnv) hold(q string, id uuid.UUID) (release func()) {
	e.t.Helper()
	ctx := context.Background()
	conn, err := pgx.ConnectConfig(ctx, e.pool.Config().ConnConfig)
	require.NoError(e.t, err)
	tx, err := conn.Begin(ctx)
	require.NoError(e.t, err)
	_, err = tx.Exec(ctx, q, id)
	require.NoError(e.t, err)
	done := false
	release = func() {
		if !done {
			done = true
			_ = tx.Rollback(ctx)
			_ = conn.Close(ctx)
		}
	}
	e.t.Cleanup(release)
	return release
}

func TestStoreHappyPath(t *testing.T) {
	e := newStoreEnv(t)
	doc := pdoc(`{"type":"heading","attrs":{"level":9,"onclick":"x"},"content":[{"type":"text","text":"Judul"}]}`, para("Isi <b> & lain"))
	req := e.docReq(0, "state-1", doc)
	got := e.ok(e.post(req))
	assert.Equal(t, storeRes{ContentRev: 1, Emitted: true}, got)

	r := e.row()
	sum := sha256.Sum256([]byte("state-1"))
	assert.Equal(t, []byte("state-1"), r.state)
	assert.Equal(t, sum[:], r.sha)
	assert.Equal(t, 7, r.bytes)
	assert.JSONEq(t, pdoc(`{"type":"heading","attrs":{"level":3},"content":[{"type":"text","text":"Judul"}]}`, para("Isi <b> & lain")), string(r.content), "normalised")
	assert.Equal(t, "Judul\n\nIsi <b> & lain", r.text)
	assert.EqualValues(t, 1, r.rev)
	assert.Equal(t, e.page.Version+1, r.version)
	require.NotNil(t, r.by)
	assert.Equal(t, e.admin, *r.by)
	require.NotNil(t, r.at)
	assert.WithinDuration(t, time.Now(), *r.at, 5*time.Second)
	assert.Equal(t, []uuid.UUID{e.admin}, r.editors)

	evs := e.contentEvents()
	require.Len(t, evs, 1)
	assert.Equal(t, e.page.ID, evs[0].EntityID)
	assert.Equal(t, r.version, evs[0].Version)
	require.NotNil(t, evs[0].ActorUserID)
	assert.Equal(t, e.admin, *evs[0].ActorUserID)
	assert.Equal(t, sorted(append([]string{"fields"}, metaKeys...)), keysOf(t, evs[0].Payload), "Meta and fields, no content")
	m := e.get(e.page.ID)
	assert.True(t, m.HasContent)
	assert.Equal(t, "Rapat", m.Title)

	// The stored state is what load hands out.
	rec := e.load(e.page.ID)
	assert.Equal(t, []byte("state-1"), rec.Body.Bytes())
	assert.Equal(t, "1", rec.Header().Get("X-Content-Rev"))
}

// A null last_editor_id (collab: no editor since the last success) and an
// empty editor list are valid: nobody is attributed, nobody is the actor.
func TestStoreNullLastEditor(t *testing.T) {
	e := newStoreEnv(t)
	st := base64.StdEncoding.EncodeToString([]byte("s"))
	rec := e.callInternal("/internal/collab/store", `{"page_id":"`+e.page.ID.String()+`","base_rev":0,"state_b64":"`+st+`","content":`+pdoc(para("a"))+`,"editor_ids":[],"last_editor_id":null}`)
	assert.Equal(t, storeRes{1, true}, e.ok(rec))
	r := e.row()
	assert.Nil(t, r.by)
	assert.Empty(t, r.editors)
	evs := e.contentEvents()
	require.Len(t, evs, 1)
	assert.Nil(t, evs[0].ActorUserID)
}

type staleBody struct {
	Error      apiErr  `json:"error"`
	ContentRev int64   `json:"content_rev"`
	StateB64   *string `json:"state_b64"`
}

func TestStoreConcurrentSameBaseRev(t *testing.T) {
	e := newStoreEnv(t)
	e.ok(e.post(e.req(0, "awal")))
	release := e.holdPage()
	type answer struct {
		state string
		rec   *httptest.ResponseRecorder
	}
	res := make(chan answer, 2)
	for _, s := range []string{"kiri", "kanan"} {
		go func() { res <- answer{"state:" + s, e.post(e.req(1, s))} }()
	}
	e.waitBlocked(2)
	release()
	won, lost := <-res, <-res
	if won.rec.Code != 200 {
		won, lost = lost, won
	}
	assert.Equal(t, int64(2), e.ok(won.rec).ContentRev)
	require.Equal(t, 409, lost.rec.Code, lost.rec.Body.String())
	var b staleBody
	require.NoError(t, json.Unmarshal(lost.rec.Body.Bytes(), &b))
	assert.Equal(t, apiErr{"stale_store", "Isi halaman sudah berubah."}, b.Error)
	assert.Equal(t, int64(2), b.ContentRev)
	require.NotNil(t, b.StateB64)
	assert.Equal(t, base64.StdEncoding.EncodeToString([]byte(won.state)), *b.StateB64, "the winner's state, standard base64 with padding")
	assert.Equal(t, won.state, string(e.row().state))
}

// base_rev must equal content_rev exactly: below and above are both 409, and
// a page that was never saved answers an empty string, never null.
func TestStoreBaseRevExact(t *testing.T) {
	e := newStoreEnv(t)
	stale := func(base, rev int64, state string) {
		t.Helper()
		rec := e.post(e.req(base, "x"))
		require.Equal(t, 409, rec.Code, rec.Body.String())
		var b staleBody
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
		assert.Equal(t, rev, b.ContentRev)
		require.NotNil(t, b.StateB64)
		assert.Equal(t, base64.StdEncoding.EncodeToString([]byte(state)), *b.StateB64)
	}
	stale(5, 0, "")
	e.ok(e.post(e.req(0, "satu")))
	e.ok(e.post(e.req(1, "dua")))
	stale(0, 2, "state:dua")
	stale(1, 2, "state:dua")
	stale(3, 2, "state:dua")
	assert.Equal(t, "state:dua", string(e.row().state))
}

func TestStoreUnchangedState(t *testing.T) {
	e := newStoreEnv(t)
	e.ok(e.post(e.req(0, "sama")))
	before, evs := e.row(), len(e.events())
	assert.Equal(t, storeRes{ContentRev: 1, Emitted: false}, e.ok(e.post(e.req(1, "sama"))), "the current content_rev")
	assert.Equal(t, before, e.row(), "no UPDATE (xmin unchanged)")
	assert.Len(t, e.events(), evs)
	// The monotonic guard comes first: the same state on an old base is 409.
	assert.Equal(t, 409, e.post(e.req(0, "sama")).Code)
}

func TestStoreDeletedPage(t *testing.T) {
	e := newStoreEnv(t)
	e.exec(`UPDATE pages SET deleted_at = now() WHERE id = $1`, e.page.ID)
	e.refused(e.post(e.req(0, "x")), 410, "page_deleted")
	assert.Nil(t, e.row().state)
	// Purged or never existed: 404, whatever the grant.
	e.exec(`DELETE FROM pages WHERE id = $1`, e.page.ID)
	e.refused(e.post(e.req(0, "x")), 404, "page_not_found")
}

func TestStoreTooLarge(t *testing.T) {
	e := newStoreEnv(t)
	e.refused(e.post(e.docReq(0, strings.Repeat("a", pages.MaxStateBytes+1), pdoc(para("x")))), 413, "page_too_large")
	// The document JSON has the same bound.
	e.refused(e.post(e.docReq(0, "s", pdoc(para(strings.Repeat("a", 2<<20))))), 413, "page_too_large")
	assert.Nil(t, e.row().state)
	// Both at their limit fit the endpoint's body limit and are stored.
	doc := pdoc(para(strings.Repeat("a", 2<<20-len(pdoc(para(""))))))
	require.Len(t, doc, 2<<20)
	e.ok(e.post(e.docReq(0, strings.Repeat("a", pages.MaxStateBytes), doc)))
	// Beyond the body limit: 413 before the JSON is read.
	rec := e.callInternal("/internal/collab/store", strings.Repeat(" ", pages.MaxInternalBody+1))
	e.refused(rec, 413, "body_too_large")
}

func nested(depth int) string { // depth counts the doc and the text
	s := `{"type":"text","text":"x"}`
	s = `{"type":"paragraph","content":[` + s + `]}`
	for i := 0; i < depth-3; i++ {
		s = `{"type":"blockquote","content":[` + s + `]}`
	}
	return pdoc(s)
}

func TestStoreInvalidContent(t *testing.T) {
	e := newStoreEnv(t)
	for _, doc := range []string{`null`, `[]`, `"teks"`, `{"content":[]}`, `{"type":"paragraph"}`, nested(65)} {
		e.refused(e.post(e.docReq(0, "s", doc)), 422, "invalid_content")
	}
	// No content at all, a state that is not base64, and an empty state
	// (never a valid Yjs update; it would wipe the page).
	req := e.req(0, "x")
	b := strings.Replace(j(req), `"content":`+string(req.Content)+`,`, "", 1)
	require.NotContains(t, b, `"content"`)
	e.refused(e.callInternal("/internal/collab/store", b), 422, "invalid_content")
	req.StateB64 = "%%%"
	e.refused(e.post(req), 422, "invalid_content")
	req.StateB64 = ""
	e.refused(e.post(req), 422, "invalid_content")
	assert.Equal(t, 400, e.callInternal("/internal/collab/store", `{bukan`).Code)
	assert.EqualValues(t, 0, e.row().rev)

	e.ok(e.post(e.docReq(0, "s", nested(64))))
	// U+0000, which jsonb refuses (22P05), never gets that far: the
	// normaliser removes it (3b T5).
	e.ok(e.post(e.docReq(1, "s2", `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a\u0000b"}]}]}`)))
	assert.Equal(t, "ab", e.row().text)
}

// Data errors from Postgres are 422 invalid_content, never 500 (G70).
func TestStorePostgresDataErrors(t *testing.T) {
	e := newStoreEnv(t)
	for _, state := range []string{"22P05", "22021", "54000"} {
		e.exec(`CREATE OR REPLACE FUNCTION test_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom' USING ERRCODE = '` + state + `'; END $$`)
		e.exec(`CREATE OR REPLACE TRIGGER test_boom BEFORE UPDATE OF ydoc_state ON pages FOR EACH ROW EXECUTE FUNCTION test_boom()`)
		e.refused(e.post(e.req(0, "x")), 422, "invalid_content")
	}
	assert.EqualValues(t, 0, e.row().rev)
}

func TestStoreBusyWhenProjectLocked(t *testing.T) {
	e := newStoreEnv(t)
	release := e.holdProject()
	start := time.Now()
	e.refused(e.post(e.req(0, "x")), 503, "page_busy")
	assert.InDelta(t, 3.0, time.Since(start).Seconds(), 1.5)
	release()
	e.ok(e.post(e.req(0, "x")))
}

func TestStoreNeedsWriteGrant(t *testing.T) {
	e := newStoreEnv(t)
	logs := captureLog(t)
	e.exec(`DELETE FROM collab_grants`)
	e.refused(e.post(e.req(0, "x")), 403, "no_grant")
	assert.Contains(t, logs.String(), "collab: request without grant")
	assert.Contains(t, logs.String(), "endpoint=store")
	assert.Contains(t, logs.String(), "page_id="+e.page.ID.String())
	e.grantFor(e.page.ID, e.admin, e.sess, "read", time.Now().Add(time.Hour))
	e.refused(e.post(e.req(0, "x")), 403, "no_grant")
	e.exec(`UPDATE collab_grants SET mode = 'write', expires_at = now() - interval '1 second'`)
	rec := e.post(e.req(7, "x"))
	e.refused(rec, 403, "no_grant")
	assert.NotContains(t, rec.Body.String(), "state_b64", "refused before the state is compared")
	assert.Nil(t, e.row().state)
}

// The same authority as load: a write grant counts only while its session is
// live, its user active and able to view the project.
func TestStoreNeedsAuthorisedGrant(t *testing.T) {
	e := newStoreEnv(t)
	e.exec(`DELETE FROM collab_grants`)
	mia := e.writer("Mia", "write")
	req := e.req(0, "x")
	req.EditorIDs, req.LastEditorID = []uuid.UUID{mia}, &mia
	for _, c := range []struct{ name, revoke, undo string }{
		{"deactivated", `UPDATE users SET deactivated_at = now() WHERE name = 'Mia'`, `UPDATE users SET deactivated_at = NULL`},
		{"hidden project", `UPDATE projects SET is_private = true WHERE NOT is_system`, `UPDATE projects SET is_private = false`},
		{"session expired", `UPDATE sessions SET expires_at = now() - interval '1 second'`, `UPDATE sessions SET expires_at = now() + interval '1 hour'`},
	} {
		e.exec(c.revoke)
		e.refused(e.post(req), 403, "no_grant")
		e.exec(c.undo)
	}
	assert.Equal(t, int64(1), e.ok(e.post(req)).ContentRev)
	e.exec(`DELETE FROM sessions WHERE user_id = $1`, mia)
	e.refused(e.post(e.req(1, "y")), 403, "no_grant")
}

func TestStoreFiltersEditors(t *testing.T) {
	e := newStoreEnv(t)
	foreign := e.user("asing@x.test", "Asing", "member")
	reader := e.writer("Pembaca", "read")
	e.ok(e.post(e.req(0, "awal")))

	called := 0
	deps := pages.StoreDeps{Mentions: func(context.Context, pgx.Tx, pages.MentionContext) error { called++; return nil }}
	req := e.docReq(1, "s2", pdoc(mentionPara("halo ", e.admin)))
	req.EditorIDs = []uuid.UUID{reader, e.admin, foreign, e.admin, uuid.Must(uuid.NewV7())}
	req.LastEditorID = &foreign
	_, err := pages.Store(context.Background(), e.pool, req, deps)
	require.NoError(t, err)
	r := e.row()
	assert.Equal(t, []uuid.UUID{e.admin}, r.editors)
	require.NotNil(t, r.by)
	assert.Equal(t, e.admin, *r.by, "unchanged (P20)")
	assert.Zero(t, called, "no validated actor: no mentions (G25)")

	budi := e.writer("Budi", "write")
	req = e.docReq(2, "s3", pdoc(mentionPara("hai ", foreign)))
	req.EditorIDs, req.LastEditorID = []uuid.UUID{budi}, &budi
	_, err = pages.Store(context.Background(), e.pool, req, deps)
	require.NoError(t, err)
	assert.Equal(t, 1, called)
	r = e.row()
	assert.Equal(t, []uuid.UUID{e.admin, budi}, r.editors, "union")
	assert.Equal(t, budi, *r.by)
}

func TestStoreMentionHook(t *testing.T) {
	e := newStoreEnv(t)
	e.exec(`UPDATE projects SET name = 'Proyek' WHERE id = $1`, e.pid)
	e.ok(e.post(e.req(0, "lama")))
	var got []pages.MentionContext
	deps := pages.StoreDeps{Mentions: func(ctx context.Context, tx pgx.Tx, m pages.MentionContext) error {
		var rev int64
		require.NoError(t, tx.QueryRow(ctx, `SELECT content_rev FROM pages WHERE id = $1`, m.PageID).Scan(&rev))
		assert.EqualValues(t, 2, rev, "in the store's transaction, after the save")
		got = append(got, m)
		return nil
	}}
	_, err := pages.Store(context.Background(), e.pool, e.docReq(1, "s2", pdoc(mentionPara("halo ", e.admin))), deps)
	require.NoError(t, err)
	require.Len(t, got, 1)
	m := got[0]
	assert.Equal(t, []any{e.page.ID, e.pid, "HAL", "Rapat", e.admin, "halo @Admin"}, []any{m.PageID, m.ProjectID, m.ProjectKey, m.PageTitle, m.Actor, m.ContentText})
	assert.Equal(t, []uuid.UUID{e.admin}, m.Added)
	assert.NotContains(t, m.ContentText, "Label palsu")

	// Nobody new: not called. Somebody beside an old mention: only they are added.
	budi := e.user("budi@x.test", "Budi", "member")
	deps.Mentions = func(_ context.Context, _ pgx.Tx, m pages.MentionContext) error { got = append(got, m); return nil }
	_, err = pages.Store(context.Background(), e.pool, e.docReq(2, "s3", pdoc(mentionPara("lagi ", e.admin))), deps)
	require.NoError(t, err)
	require.Len(t, got, 1)
	_, err = pages.Store(context.Background(), e.pool, e.docReq(3, "s4", pdoc(mentionPara("lagi ", e.admin), mentionPara("dan ", budi))), deps)
	require.NoError(t, err)
	require.Len(t, got, 2)
	assert.Equal(t, []uuid.UUID{budi}, got[1].Added)

	// Who typed is certain only when the save has one editor.
	assert.True(t, got[1].OnlyEditor)
	carla := e.writer("Carla", "write")
	req := e.docReq(4, "s5", pdoc(mentionPara("x ", carla)))
	req.EditorIDs = []uuid.UUID{e.admin, uuid.Must(uuid.NewV7())} // the other one has no grant, but did edit
	_, err = pages.Store(context.Background(), e.pool, req, deps)
	require.NoError(t, err)
	require.Len(t, got, 3)
	assert.False(t, got[2].OnlyEditor)
}

func TestStoreRevisionKeepsOldState(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now().Truncate(time.Microsecond)
	budi := e.writer("Budi", "write")
	e.storeAt(t0, e.req(0, "isi pertama"))
	assert.Empty(t, e.revisions(), "nothing to keep yet")
	e.storeAt(t0.Add(5*time.Minute), e.req(1, "isi kedua"))
	assert.Empty(t, e.revisions(), "within ten minutes")
	old := e.row()

	req := e.req(2, "isi ketiga")
	req.EditorIDs, req.LastEditorID = []uuid.UUID{budi}, &budi
	e.storeAt(t0.Add(11*time.Minute), req)
	revs := e.revisions()
	require.Len(t, revs, 1)
	assert.JSONEq(t, string(old.content), string(revs[0].content))
	assert.Equal(t, "isi kedua", revs[0].text)
	assert.Equal(t, []uuid.UUID{e.admin}, revs[0].editors)
	assert.True(t, revs[0].at.Equal(*old.at), "dated when the old state was saved")
	assert.Equal(t, []uuid.UUID{budi}, e.row().editors, "reset to this save's editors")

	e.storeAt(t0.Add(12*time.Minute), e.req(3, "isi keempat"))
	e.storeAt(t0.Add(21*time.Minute), e.req(4, "isi kelima"))
	assert.Len(t, e.revisions(), 1, "the last one was taken in minute 11, though it holds minute 5")
	e.storeAt(t0.Add(22*time.Minute), e.req(5, "isi keenam"))
	revs = e.revisions()
	require.Len(t, revs, 2)
	assert.Equal(t, "isi kelima", revs[1].text)
}

// A session takes one revision when it starts, the last document of the
// session before, and then one every ten minutes.
func TestStoreOneRevisionPerSessionStart(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now().Truncate(time.Microsecond)
	rev := int64(0)
	save := func(at time.Time) {
		e.storeAt(at, e.req(rev, fmt.Sprint("simpan ", rev)))
		rev++
	}
	texts := func() (out []string) {
		for _, r := range e.revisions() {
			out = append(out, r.text)
		}
		return out
	}
	e.exec(`UPDATE pages SET created_at = $2 WHERE id = $1`, e.page.ID, t0)
	for m := range 3 { // a short first session: simpan 0 to 2
		save(t0.Add(time.Duration(m) * time.Minute))
	}
	assert.Empty(t, texts())
	day2 := t0.Add(24 * time.Hour)
	for s := range 7 { // simpan 3 to 9, ten seconds apart
		save(day2.Add(time.Duration(s) * 10 * time.Second))
	}
	assert.Equal(t, []string{"simpan 2"}, texts(), "one, not one per save of the first minutes")
	save(day2.Add(10 * time.Minute)) // simpan 10
	assert.Len(t, texts(), 1, "not yet more than ten minutes")
	save(day2.Add(10*time.Minute + 10*time.Second)) // simpan 11
	assert.Equal(t, []string{"simpan 2", "simpan 10"}, texts())
	// A page edited once a day keeps one revision a day.
	for d := 2; d <= 6; d++ {
		save(t0.Add(time.Duration(d) * 24 * time.Hour)) // simpan 12 to 16
	}
	assert.Equal(t, []string{"simpan 2", "simpan 10", "simpan 11", "simpan 12", "simpan 13", "simpan 14", "simpan 15"}, texts())
}

func TestStoreRevisionOnBigShrink(t *testing.T) {
	for _, c := range []struct{ to, want int }{{400, 1}, {600, 0}, {500, 0}, {499, 1}} {
		t.Run(fmt.Sprint(c.to), func(t *testing.T) {
			e := newStoreEnv(t)
			t0 := time.Now()
			e.storeAt(t0, e.req(0, strings.Repeat("a", 1000)))
			e.storeAt(t0.Add(time.Minute), e.req(1, strings.Repeat("b", c.to)))
			revs := e.revisions()
			require.Len(t, revs, c.want)
			if c.want == 1 {
				assert.Equal(t, strings.Repeat("a", 1000), revs[0].text)
			}
		})
	}
}

func TestStoreEventCoalescing(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now()
	assert.True(t, e.storeAt(t0, e.req(0, "a")).Emitted)
	assert.False(t, e.storeAt(t0.Add(10*time.Second), e.req(1, "b")).Emitted)
	assert.True(t, e.storeAt(t0.Add(70*time.Second), e.req(2, "c")).Emitted)
	evs := e.contentEvents()
	require.Len(t, evs, 2)
	for i, rev := range []int64{1, 3} {
		var p struct {
			meta
			Fields []string `json:"fields"`
		}
		require.NoError(t, json.Unmarshal(evs[i].Payload, &p))
		assert.Equal(t, rev, p.ContentRev)
		assert.Equal(t, rev+1, p.Version)
		assert.Equal(t, evs[i].Version, p.Version)
		assert.Equal(t, []string{"content"}, p.Fields)
	}
}

// Continuous typing (a save every 10 s) still emits once a minute: the list's
// "Diubah … lalu" lags by at most 60 s (G69). A title change in between does
// not count as a content event.
func TestStoreEventsDuringContinuousTyping(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now()
	var at []int
	for i := 0; i <= 30; i++ {
		if i == 4 {
			require.Equal(t, 200, e.patch(e.page.ID, `{"title":"Judul lain"}`).Code)
		}
		if e.storeAt(t0.Add(time.Duration(i)*10*time.Second), e.req(int64(i), fmt.Sprint("ketik ", i))).Emitted {
			at = append(at, i*10)
		}
	}
	assert.Equal(t, []int{0, 60, 120, 180, 240, 300}, at)
}

func TestStoreArchivedProjectStillSaves(t *testing.T) {
	e := newStoreEnv(t)
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)
	assert.Equal(t, int64(1), e.ok(e.post(e.req(0, "terakhir"))).ContentRev)
}

// Names come from the users who can view the project, never from the
// document; anyone else (a member of another team, an unknown id) reads
// "Anggota tidak dikenal", so content_text is no id → name oracle.
func TestStoreContentTextMentions(t *testing.T) {
	e := newStoreEnv(t)
	budi := e.user("budi@x.test", "Budi", "member")
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.pid, budi)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.pid, e.admin)
	rahasia := e.user("rahasia@x.test", "Nama Rahasia", "member")
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.pid)
	doc := pdoc(mentionPara("a ", budi), mentionPara("b ", rahasia), mentionPara("c ", uuid.Must(uuid.NewV7())), mentionPara("d ", budi), para("@akhir"))
	e.ok(e.post(e.docReq(0, "s", doc)))
	r := e.row()
	assert.Equal(t, "a @Budi\n\nb @Anggota tidak dikenal\n\nc @Anggota tidak dikenal\n\nd @Budi\n\n@akhir", r.text)
	assert.NotContains(t, string(r.content), "Label palsu")
	// NUL in the document cannot forge the mention placeholder.
	forged := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\u0000` + rahasia.String() + `\u0000"}]}]}`
	e.ok(e.post(e.docReq(1, "s2", forged)))
	assert.Equal(t, rahasia.String(), e.row().text)
}

func TestStoreTextCappedAt128KiB(t *testing.T) {
	e := newStoreEnv(t)
	e.ok(e.post(e.req(0, "a"+strings.Repeat("é", 100<<10)))) // 200 KiB + 1: the cap falls inside a rune
	r := e.row()
	assert.Len(t, r.text, 131071)
	assert.True(t, utf8.ValidString(r.text))
	e.ok(e.post(e.docReq(1, "m", pdoc(append([]string{para(strings.Repeat("x", 131060))}, mentionPara("", e.admin), mentionPara("y", e.admin))...))))
	assert.LessOrEqual(t, len(e.row().text), 131072)
}

// Slow stores never take the slots of check and load: with every store slot
// waiting on a project lock, a revocation check still answers at once, and a
// further store is told to come back.
func TestStoreSlotsDoNotBlockCheck(t *testing.T) {
	e := newStoreEnv(t)
	cfg := e.pool.Config()
	cfg.MaxConns = 20
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	h := server.NewInternal(server.InternalDeps{Pool: pool, Secret: testCollabToAPI})
	call := func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+string(testCollabToAPI))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	release := e.holdProject()
	const extra = 4
	codes := make(chan int, 8+extra)
	for i := 0; i < 8+extra; i++ {
		go func() { codes <- call("/internal/collab/store", j(e.req(0, fmt.Sprint(i)))).Code }()
	}
	e.waitBlocked(8)
	start := time.Now()
	body := `{"checks":[{"page_id":"` + e.page.ID.String() + `","users":[{"user_id":"` + e.admin.String() + `","session_id":"` + e.sess.String() + `"}]}]}`
	rec := call("/internal/collab/check", body)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"mode":"write"`)
	assert.Equal(t, 200, call("/internal/collab/load", `{"page_id":"`+e.page.ID.String()+`"}`).Code)
	assert.Less(t, time.Since(start), time.Second)
	assert.Equal(t, 8, e.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`), "never more than 8 stores in the database")
	for i := 0; i < 8+extra; i++ {
		assert.Equal(t, 503, <-codes)
	}
	release()
	assert.Equal(t, 200, call("/internal/collab/store", j(e.req(0, "x"))).Code, "slots are free again")
}

// collab gives up after its own timeout: the abandoned store must not commit
// later.
func TestStoreAbandonedRollsBack(t *testing.T) {
	e := newStoreEnv(t)
	srv := httptest.NewServer(e.internal())
	defer srv.Close()
	release := e.holdProject()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, "POST", srv.URL+"/internal/collab/store", bytes.NewReader([]byte(j(e.req(0, "terlambat")))))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+string(testCollabToAPI))
	errc := make(chan error, 1)
	go func() {
		_, err := http.DefaultClient.Do(req)
		errc <- err
	}()
	e.waitBlocked(1)
	cancel()
	require.Error(t, <-errc)
	time.Sleep(200 * time.Millisecond) // the handler has seen the disconnect
	release()
	require.Eventually(t, func() bool {
		return e.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid()`) == 0
	}, 5*time.Second, 20*time.Millisecond)
	r := e.row()
	assert.EqualValues(t, 0, r.rev)
	assert.Nil(t, r.state)
}

func TestStoreErrorTypes(t *testing.T) {
	e := newStoreEnv(t)
	ctx := context.Background()
	_, err := pages.Store(ctx, e.pool, e.req(3, "x"), pages.StoreDeps{})
	var st *pages.StaleError
	require.ErrorAs(t, err, &st)
	assert.EqualValues(t, 0, st.ContentRev)
	assert.Empty(t, st.State)
	e.exec(`DELETE FROM collab_grants`)
	_, err = pages.Store(ctx, e.pool, e.req(0, "x"), pages.StoreDeps{})
	var he *httpx.Error
	require.ErrorAs(t, err, &he)
	assert.Equal(t, "no_grant", he.Code)
}

// crafted is a 2 MiB document nested as deep as allowed: the most expensive
// one to parse.
func crafted() string {
	s := `{"type":"paragraph","content":[` + strings.TrimSuffix(strings.Repeat(`{"type":"text","text":"x"},`, 75000), ",") + `]}`
	for i := 0; i < 60; i++ {
		s = `{"type":"blockquote","content":[` + s + `]}`
	}
	return pdoc(s)
}

// However many stores run, at most two documents are parsed at once (one
// crafted document takes some 100 MiB while it is), and an ordinary save
// queued behind crafted ones still gets its answer within collab's timeout.
func TestStoreParsesAtMostTwoAtOnce(t *testing.T) {
	e := newStoreEnv(t)
	var mu sync.Mutex
	running, most := 0, 0
	pages.WrapParsePage(t, func() {
		mu.Lock()
		running++
		most = max(most, running)
		mu.Unlock()
	}, func() {
		mu.Lock()
		running--
		mu.Unlock()
	})
	doc := crafted()
	require.Less(t, len(doc), 2<<20)
	h := e.internal()
	call := func(r pages.StoreRequest) int {
		req := httptest.NewRequest("POST", "/internal/collab/store", strings.NewReader(j(r)))
		req.Header.Set("Authorization", "Bearer "+string(testCollabToAPI))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	var wg sync.WaitGroup
	for i := 0; i < 7; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			assert.Contains(t, []int{200, 409, 503}, call(e.docReq(0, fmt.Sprint("s", i), doc)))
		}()
	}
	require.Eventually(t, func() bool { mu.Lock(); defer mu.Unlock(); return most > 0 }, 20*time.Second, time.Millisecond)
	start := time.Now()
	assert.Contains(t, []int{200, 409, 503}, call(e.req(0, "kecil")))
	assert.Less(t, time.Since(start), 10*time.Second)
	wg.Wait()
	assert.Equal(t, 2, most)
}

// With both parse slots taken a store gives up with a retryable 503 and
// never holds a database connection; refusals that need no parsing are
// answered at once.
func TestStoreParseSlotsBusy(t *testing.T) {
	e := newStoreEnv(t)
	e.ok(e.post(e.req(0, "awal")))
	entered, release := make(chan struct{}, 3), make(chan struct{})
	pages.WrapParsePage(t, func() {
		entered <- struct{}{}
		select {
		case <-release:
		case <-time.After(6 * time.Second): // longer than any store waits; a broken cap fails, not hangs
		}
	}, func() {})
	done := make(chan int, 2)
	for i := 0; i < 2; i++ {
		go func() { done <- e.post(e.req(1, fmt.Sprint("lama ", i))).Code }()
	}
	<-entered
	<-entered
	start := time.Now()
	assert.Equal(t, 200, e.post(e.req(1, "awal")).Code, "same state: no parsing")
	assert.Equal(t, 409, e.post(e.req(0, "x")).Code)
	e.exec(`UPDATE collab_grants SET mode = 'read'`)
	assert.Equal(t, 403, e.post(e.req(1, "x")).Code)
	e.exec(`UPDATE collab_grants SET mode = 'write'`)
	assert.Less(t, time.Since(start), 2*time.Second, "no parse slot needed")
	e.refused(e.post(e.req(1, "antre")), 503, "busy")
	assert.Zero(t, e.pool.Stat().AcquiredConns())
	close(release)
	assert.ElementsMatch(t, []int{200, 409}, []int{<-done, <-done})
}

func TestStoreDeadline(t *testing.T) {
	e := newStoreEnv(t)
	pages.SetStoreDeadline(t, 300*time.Millisecond)
	release := e.holdProject()
	start := time.Now()
	e.refused(e.post(e.req(0, "x")), 503, "page_busy")
	assert.Less(t, time.Since(start), 2*time.Second, "before the 3 s lock_timeout")
	release()
}

// A document that only passes 2 MiB once normalised is as full as any other.
func TestStoreTooLargeAfterNormalising(t *testing.T) {
	e := newStoreEnv(t)
	doc := pdoc(strings.TrimSuffix(strings.Repeat(`{"type":"heading"},`, 100000), ","))
	require.Less(t, len(doc), 2<<20)
	e.refused(e.post(e.docReq(0, "s", doc)), 413, "page_too_large")
}

// A save with no event and no revision due locks only the page: it succeeds
// while another transaction holds the project. One that is due waits for the
// project and is told to retry.
func TestStoreNotDueIgnoresProjectLock(t *testing.T) {
	e := newStoreEnv(t)
	e.ok(e.post(e.req(0, strings.Repeat("a", 1000))))
	release := e.holdProject()
	start := time.Now()
	assert.Equal(t, storeRes{2, false}, e.ok(e.post(e.req(1, strings.Repeat("b", 900)))))
	assert.Less(t, time.Since(start), 2*time.Second)
	// A revision is due (big shrink): found out under the page lock, started
	// again with the project lock.
	e.refused(e.post(e.req(2, "c")), 503, "page_busy")
	assert.Empty(t, e.revisions())
	release()
	assert.Equal(t, storeRes{3, false}, e.ok(e.post(e.req(2, "c"))))
	assert.Len(t, e.revisions(), 1)
}

// An event that falls due between the unlocked check and the page lock is
// emitted by the one retry, with the project lock.
func TestStoreDueAfterPageLock(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now()
	e.storeAt(t0, e.req(0, "a"))
	calls := 0
	clock := func() time.Time {
		calls++
		if calls == 1 {
			return t0.Add(59 * time.Second)
		}
		return t0.Add(60 * time.Second)
	}
	res, err := pages.Store(context.Background(), e.pool, e.req(1, "b"), pages.StoreDeps{Now: clock})
	require.NoError(t, err)
	assert.Equal(t, pages.StoreResult{ContentRev: 2, Emitted: true}, res)
	assert.Equal(t, 3, calls, "unlocked, under the page lock, under both")
	assert.Len(t, e.contentEvents(), 2)
}

// Stores that lock only the page, stores that lock the project too, title
// changes, deletes and restores of one page all at once: no deadlock, no
// lost rev, and the page's version follows its events.
func TestStoreRacesPageWrites(t *testing.T) {
	e := newStoreEnv(t)
	e.ok(e.post(e.req(0, "awal")))
	logs := captureLog(t)
	stop := time.Now().Add(3 * time.Second)
	path := "/api/pages/" + e.page.ID.String()
	var saved atomic.Int64
	var wg sync.WaitGroup
	run := func(f func(i int)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; time.Now().Before(stop); i++ {
				f(i)
			}
		}()
	}
	for w := 0; w < 4; w++ {
		run(func(i int) {
			rev := int64(e.count(`SELECT content_rev FROM pages WHERE id = $1`, e.page.ID))
			d := pages.StoreDeps{}
			if i%3 == 0 { // due: the event interval has passed
				d.Now = func() time.Time { return time.Now().Add(time.Duration(rev) * time.Minute) }
			}
			_, err := pages.Store(context.Background(), e.pool, e.req(rev, fmt.Sprint(w, "-", i)), d)
			var he *httpx.Error
			var st *pages.StaleError
			switch {
			case err == nil:
				saved.Add(1)
			case errors.As(err, &st):
			case errors.As(err, &he):
				assert.Contains(t, []int{403, 410}, he.Status, he.Code)
			default:
				assert.NoError(t, err)
			}
		})
	}
	run(func(i int) {
		assert.Contains(t, []int{200, 404}, e.patch(e.page.ID, `{"title":"Judul `+fmt.Sprint(i)+`"}`).Code)
	})
	run(func(int) {
		assert.Contains(t, []int{200, 204}, e.do("DELETE", path, "", e.c).Code)
		rec := e.do("POST", path+"/restore", "", e.c)
		assert.Equal(t, 200, rec.Code, rec.Body.String())
		_, err := e.pool.Exec(context.Background(), `INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'write', now() + interval '1 hour') ON CONFLICT DO NOTHING`, uuid.Must(uuid.NewV7()), e.page.ID, e.pid, e.admin, e.sess)
		assert.NoError(t, err)
		time.Sleep(20 * time.Millisecond)
	})
	wg.Wait()
	assert.NotContains(t, logs.String(), "request failed")
	assert.NotContains(t, logs.String(), "40P01")
	assert.Positive(t, saved.Load())
	assert.Equal(t, saved.Load()+1, e.row().rev, "every 200 is one content_rev")
	last := int64(0)
	for _, ev := range e.pageEvents() {
		assert.Greater(t, ev.Version, last, "event versions only grow")
		last = ev.Version
	}
}

// Typing that was under way when the project was archived is saved: the
// archive's check answers read, but the write grant stays, unextended.
func TestStoreAfterArchiveCheck(t *testing.T) {
	e := &storeEnv{env: newCollabEnv(t)}
	e.page, e.sess = e.create(`{"title":"Rapat"}`), e.sessionOf(e.c)
	exp := time.Now().Add(2 * time.Hour).Truncate(time.Microsecond)
	e.grantFor(e.page.ID, e.admin, e.sess, "write", exp)
	grant := func() (string, time.Time) {
		t.Helper()
		var mode string
		var at time.Time
		require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT mode, expires_at FROM collab_grants WHERE page_id = $1 AND user_id = $2`, e.page.ID, e.admin).Scan(&mode, &at))
		return mode, at
	}
	check := func(user, sess uuid.UUID) string {
		t.Helper()
		return e.check(checkPage{PageID: e.page.ID.String(), Users: []checkUser{{UserID: user.String(), SessionID: sess.String()}}})[0].Users[0].Mode
	}
	e.ok(e.post(e.req(0, "sebelum")))
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)

	assert.Equal(t, "read", check(e.admin, e.sess))
	mode, at := grant()
	assert.Equal(t, "write", mode)
	assert.True(t, at.Equal(exp), "not extended")
	e.ok(e.post(e.req(1, "terakhir")))

	// The client reconnects in read mode before the last save arrives.
	rec, tok := e.collabToken(e.page.ID, e.c)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "read", tok.Mode)
	mode, at = grant()
	assert.Equal(t, "write", mode)
	assert.True(t, at.Equal(exp))
	e.ok(e.post(e.req(2, "paling akhir")))

	// Who only ever had read cannot store, after a check either.
	mia := e.user("mia@x.test", "Mia", "member")
	mc := e.login("mia@x.test")
	rec, _ = e.collabToken(e.page.ID, mc)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, "read", check(mia, e.sessionOf(mc)))
	e.exec(`UPDATE collab_grants SET expires_at = now() - interval '1 second' WHERE user_id = $1`, e.admin)
	req := e.req(3, "mia")
	req.EditorIDs, req.LastEditorID = []uuid.UUID{mia}, &mia
	e.refused(e.post(req), 403, "no_grant")
	// An expired write grant is replaced by the read token's.
	rec, _ = e.collabToken(e.page.ID, e.c)
	require.Equal(t, 200, rec.Code)
	mode, _ = grant()
	assert.Equal(t, "read", mode)

	// Unarchived: write again, and extended.
	e.exec(`UPDATE projects SET archived_at = NULL WHERE id = $1`, e.pid)
	assert.Equal(t, "write", check(e.admin, e.sess))
	mode, at = grant()
	assert.Equal(t, "write", mode)
	assert.WithinDuration(t, time.Now().Add(12*time.Hour), at, 10*time.Second)
	e.ok(e.post(e.req(3, "lagi")))
}

// Archived and no longer a member: none wins, the grant goes as ever.
func TestStoreArchivedRemovedMember(t *testing.T) {
	e := newStoreEnv(t)
	e.exec(`UPDATE projects SET archived_at = now(), is_private = true WHERE id = $1`, e.pid)
	e.exec(`DELETE FROM project_members WHERE project_id = $1`, e.pid)
	e.refused(e.post(e.req(0, "x")), 403, "no_grant")
	res := e.check(checkPage{PageID: e.page.ID.String(), Users: []checkUser{{UserID: e.admin.String(), SessionID: e.sess.String()}}})
	assert.Equal(t, "none", res[0].Users[0].Mode)
	assert.Zero(t, e.count(`SELECT count(*) FROM collab_grants`))
}

// Cutting the text and putting it back, 300 times: shrink revisions come at
// most once per 5 minutes, never exceed their quota and never evict the
// hourly history or the first copy of the real text.
func TestStoreShrinkToggles(t *testing.T) {
	for _, step := range []time.Duration{10 * time.Second, 150 * time.Second} {
		t.Run(step.String(), func(t *testing.T) {
			e := newStoreEnv(t)
			t0 := time.Now()
			e.exec(`INSERT INTO page_revisions (id, page_id, project_id, content_text, created_at)
				SELECT gen_random_uuid(), $1, $2, 'jam ' || i, $3::timestamptz - i * interval '1 hour' - interval '1 minute' FROM generate_series(1, 40) i`, e.page.ID, e.pid, t0)
			e.exec(`INSERT INTO page_revisions (id, page_id, project_id, content_text, created_at) VALUES (gen_random_uuid(), $1, $2, 'baru', $3)`, e.page.ID, e.pid, t0)
			e.storeAt(t0, e.req(0, "ASLI "+strings.Repeat("a", 1000)))
			var taken []time.Time // every distinct last_shrink_revision_at
			for i := 1; i <= 300; i++ {
				at := t0.Add(time.Duration(i) * step)
				text := "sisa"
				if i%2 == 0 {
					text = fmt.Sprint("ulang ", i, strings.Repeat("b", 1000))
				}
				e.storeAt(at, e.req(int64(i), text))
				var last *time.Time
				require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT last_shrink_revision_at FROM pages WHERE id = $1`, e.page.ID).Scan(&last))
				if last != nil && (len(taken) == 0 || !last.Equal(taken[len(taken)-1])) {
					taken = append(taken, *last)
				}
			}
			for i := 1; i < len(taken); i++ {
				assert.GreaterOrEqual(t, taken[i].Sub(taken[i-1]), 5*time.Minute)
			}
			assert.Greater(t, len(taken), 5)
			assert.GreaterOrEqual(t, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND NOT shrink`, e.page.ID), 41+int(300*step/(pages.RevisionInterval+step)), "hourly revisions go on meanwhile")
			shrinks := e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND shrink`, e.page.ID)
			assert.LessOrEqual(t, shrinks, pages.MaxShrinkRevisions)
			assert.Equal(t, 40, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND content_text LIKE 'jam %'`, e.page.ID), "hourly history untouched")
			assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND content_text LIKE 'ASLI%'`, e.page.ID), "the real text survives")
			assert.LessOrEqual(t, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1`, e.page.ID), pages.MaxRevisionsPerPage)
			t.Logf("%d saves: %d shrink revisions taken, %d kept, %d in all", 301, len(taken), shrinks, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1`, e.page.ID))
		})
	}
}

// Hourly revisions have their own quota, the oldest going first.
func TestStoreHourlyQuota(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now()
	e.storeAt(t0, e.req(0, "awal"))
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, content_text, shrink, created_at)
		SELECT gen_random_uuid(), $1, $2, 'r' || i, i > 160, $3::timestamptz - i * interval '2 hours' FROM generate_series(1, 180) i`, e.page.ID, e.pid, t0)
	e.storeAt(t0.Add(time.Hour), e.req(1, "baru"))
	assert.Equal(t, pages.MaxRevisionsPerPage-pages.MaxShrinkRevisions, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND NOT shrink`, e.page.ID))
	assert.Equal(t, 20, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND shrink`, e.page.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND content_text = 'r149'`, e.page.ID))
	assert.Zero(t, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1 AND content_text = 'r150'`, e.page.ID))
}

// An undo changes the Yjs state but not the document: content and
// content_text keep their TOAST chunks.
func TestStoreUnchangedDocumentNotRewritten(t *testing.T) {
	e := newStoreEnv(t)
	var b strings.Builder
	for i := 0; b.Len() < 60000; i++ {
		b.WriteString(uuid.NewString())
	}
	doc := pdoc(para(b.String()))
	toast := func() (c, txt uint32) {
		t.Helper()
		require.NoError(t, e.pool.QueryRow(context.Background(),
			`SELECT pg_column_toast_chunk_id(content), pg_column_toast_chunk_id(content_text) FROM pages WHERE id = $1`, e.page.ID).Scan(&c, &txt))
		return c, txt
	}
	e.ok(e.post(e.docReq(0, "s1", doc)))
	c1, t1 := toast()
	e.ok(e.post(e.docReq(1, "s2", doc)))
	c2, t2 := toast()
	assert.Equal(t, []uint32{c1, t1}, []uint32{c2, t2})
	assert.Equal(t, "s2", string(e.row().state))
	e.ok(e.post(e.docReq(2, "s3", pdoc(para(b.String()+"x")))))
	c3, t3 := toast()
	assert.NotEqual(t, c1, c3)
	assert.NotEqual(t, t1, t3)
	assert.Equal(t, b.String()+"x", e.row().text)
}
