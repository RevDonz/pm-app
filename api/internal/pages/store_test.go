package pages_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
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

// holdProject locks the project row in another transaction until release.
func (e *storeEnv) holdProject() (release func()) {
	e.t.Helper()
	ctx := context.Background()
	conn, err := pgx.ConnectConfig(ctx, e.pool.Config().ConnConfig)
	require.NoError(e.t, err)
	tx, err := conn.Begin(ctx)
	require.NoError(e.t, err)
	_, err = tx.Exec(ctx, `SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE`, e.pid)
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
	release := e.holdProject()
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
		{"hidden project", `UPDATE projects SET is_private = true`, `UPDATE projects SET is_private = false`},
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
	req = e.docReq(2, "s3", pdoc(mentionPara("hai ", e.admin)))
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
	old := e.row().content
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
	assert.JSONEq(t, string(old), string(m.Old))
	assert.JSONEq(t, string(e.row().content), string(m.New))
	assert.NotContains(t, string(m.New), "Label palsu")

	// A failing hook rolls the save back.
	deps.Mentions = func(context.Context, pgx.Tx, pages.MentionContext) error { return fmt.Errorf("gagal") }
	_, err = pages.Store(context.Background(), e.pool, e.docReq(2, "s3", pdoc(mentionPara("x ", e.admin))), deps)
	require.Error(t, err)
	assert.EqualValues(t, 2, e.row().rev)
}

func TestStoreRevisionKeepsOldState(t *testing.T) {
	e := newStoreEnv(t)
	t0 := time.Now().Truncate(time.Microsecond)
	budi := e.writer("Budi", "write")
	e.storeAt(t0, e.req(0, "isi pertama"))
	assert.Empty(t, e.revisions(), "nothing to keep yet")
	e.storeAt(t0.Add(30*time.Minute), e.req(1, "isi kedua"))
	assert.Empty(t, e.revisions(), "within the hour")
	old := e.row()

	req := e.req(2, "isi ketiga")
	req.EditorIDs, req.LastEditorID = []uuid.UUID{budi}, &budi
	e.storeAt(t0.Add(61*time.Minute), req)
	revs := e.revisions()
	require.Len(t, revs, 1)
	assert.JSONEq(t, string(old.content), string(revs[0].content))
	assert.Equal(t, "isi kedua", revs[0].text)
	assert.Equal(t, []uuid.UUID{e.admin}, revs[0].editors)
	assert.True(t, revs[0].at.Equal(*old.at), "dated when the old state was saved")
	assert.Equal(t, []uuid.UUID{budi}, e.row().editors, "reset to this save's editors")

	e.storeAt(t0.Add(62*time.Minute), e.req(3, "isi keempat"))
	assert.Len(t, e.revisions(), 1, "the last revision (the state of minute 30) is under an hour old")
	e.storeAt(t0.Add(91*time.Minute), e.req(4, "isi kelima"))
	assert.Len(t, e.revisions(), 2)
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
