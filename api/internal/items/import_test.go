package items_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/archive"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
)

// importEnv is a project with an admin, for the import tests (spec §5.10.1).
type importEnv struct {
	*env
	admin uuid.UUID
	c     *http.Cookie
	p     project
}

func newImportEnv(t *testing.T) importEnv {
	t.Helper()
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	return importEnv{env: e, admin: adminID, c: c, p: e.project(c, "IMP", false)}
}

// insert runs items.Insert for an import in its own tx; in's project, actor
// and import flags are filled in.
func (e importEnv) insert(in items.InsertInput) (items.DTO, error) {
	e.t.Helper()
	in.ProjectID, in.CreatedBy, in.Imported, in.SkipEvent = e.p.ID, e.admin, true, true
	if in.Title == "" {
		in.Title = "Impor"
	}
	var it items.DTO
	err := db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		it, err = items.Insert(ctx, tx, in)
		return err
	})
	return it, err
}

func pgCode(err error) string {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return pe.Code
	}
	return ""
}

func TestImportRefUniqueIncludingDeleted(t *testing.T) {
	e := newImportEnv(t)
	first, err := e.insert(items.InsertInput{ImportSource: "jira", ImportRef: "ABC-1"})
	require.NoError(t, err)

	_, err = e.insert(items.InsertInput{ImportSource: "jira", ImportRef: "ABC-1"})
	require.Error(t, err)
	assert.Equal(t, "23505", pgCode(err), "unique violation: %v", err)

	_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET deleted_at = now() WHERE id = $1`, first.ID)
	require.NoError(t, err)
	_, err = e.insert(items.InsertInput{ImportSource: "jira", ImportRef: "ABC-1"})
	require.Error(t, err, "a soft-deleted import still holds its ref (G51)")
	assert.Equal(t, "23505", pgCode(err), "unique violation: %v", err)

	// The same ref from another source is another task.
	_, err = e.insert(items.InsertInput{ImportSource: "linear", ImportRef: "ABC-1"})
	require.NoError(t, err)

	// Tasks without a ref are unlimited.
	for range 3 {
		_, err = e.insert(items.InsertInput{})
		require.NoError(t, err)
	}
	assert.Equal(t, 3, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1 AND import_ref IS NULL`, e.p.ID))

	// ImportedRefs: ref -> soft-deleted; unknown refs are absent.
	refs, err := items.ImportedRefs(context.Background(), dbq.New(e.pool), e.p.ID, "jira", []string{"ABC-1", "ABC-2"})
	require.NoError(t, err)
	assert.Equal(t, map[string]bool{"ABC-1": true}, refs)
	refs, err = items.ImportedRefs(context.Background(), dbq.New(e.pool), e.p.ID, "linear", []string{"ABC-1"})
	require.NoError(t, err)
	assert.Equal(t, map[string]bool{"ABC-1": false}, refs)
	refs, err = items.ImportedRefs(context.Background(), dbq.New(e.pool), e.p.ID, "jira", nil)
	require.NoError(t, err)
	assert.Empty(t, refs)
}

func TestImportSourceAndRefTogether(t *testing.T) {
	e := newImportEnv(t)
	// The schema refuses half a pair, whatever the writer.
	var itemID uuid.UUID
	it, err := e.insert(items.InsertInput{})
	require.NoError(t, err)
	itemID = it.ID
	_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET import_source = 'jira' WHERE id = $1`, itemID)
	require.Error(t, err)
	assert.Equal(t, "23514", pgCode(err), "check violation: %v", err)
	_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET import_ref = 'ABC-1' WHERE id = $1`, itemID)
	require.Error(t, err)
	assert.Equal(t, "23514", pgCode(err), "check violation: %v", err)
	_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET import_source = 'asana', import_ref = 'X' WHERE id = $1`, itemID)
	require.Error(t, err)
	assert.Equal(t, "23514", pgCode(err), "check violation: %v", err)

	// Insert refuses half a pair before writing anything.
	_, err = e.insert(items.InsertInput{ImportSource: "jira"})
	require.Error(t, err)
	_, err = e.insert(items.InsertInput{ImportRef: "ABC-1"})
	require.Error(t, err)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1`, e.p.ID))
}

func TestImportFieldsAreForImportersOnly(t *testing.T) {
	e := newImportEnv(t)
	at := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	for _, in := range []items.InsertInput{{CreatedAt: &at}, {ResolvedAt: &at}, {ImportSource: "jira", ImportRef: "A-1"}} {
		in.ProjectID, in.CreatedBy, in.Title = e.p.ID, e.admin, "x"
		err := db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
			_, err := items.Insert(ctx, tx, in)
			return err
		})
		require.Error(t, err)
	}
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1`, e.p.ID))
}

func TestImportedOpenHistoryOneRow(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	started := e.statusID(e.p, "started")
	before := time.Now()
	it, err := e.insert(items.InsertInput{StatusID: &started, CreatedAt: &created, ImportSource: "jira", ImportRef: "ABC-1"})
	require.NoError(t, err)

	var createdAt, updatedAt time.Time
	var source, ref string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT created_at, updated_at, import_source, import_ref FROM work_items WHERE id = $1`, it.ID).
		Scan(&createdAt, &updatedAt, &source, &ref))
	assert.True(t, created.Equal(createdAt), "created_at %s", createdAt)
	assert.True(t, created.Equal(it.CreatedAt), "DTO created_at %s", it.CreatedAt)
	assert.False(t, updatedAt.Before(before.Add(-time.Second)), "updated_at stays the import time: %s", updatedAt)
	assert.Equal(t, "jira", source)
	assert.Equal(t, "ABC-1", ref)

	h := e.statusHistory(it.ID)
	require.Len(t, h, 1)
	assert.True(t, created.Equal(h[0].At), "history at %s", h[0].At)
	assert.Nil(t, h[0].From)
	assert.Equal(t, started, h[0].To)
	assert.Equal(t, "import", h[0].Source)
}

func TestImportedDoneHistoryTwoRows(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := time.Date(2026, 2, 1, 9, 30, 0, 0, time.UTC)
	done := e.statusID(e.p, "done")
	unstarted := e.statusID(e.p, "unstarted")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved, ImportSource: "jira", ImportRef: "ABC-2"})
	require.NoError(t, err)

	h := e.statusHistory(it.ID)
	require.Len(t, h, 2)
	assert.True(t, created.Equal(h[0].At), "row 1 at %s", h[0].At)
	assert.Nil(t, h[0].From)
	assert.Equal(t, unstarted, h[0].To, "the project's first unstarted status")
	assert.Equal(t, "unstarted", h[0].ToCategory)
	assert.Equal(t, "import", h[0].Source)
	assert.True(t, resolved.Equal(h[1].At), "row 2 at %s", h[1].At)
	require.NotNil(t, h[1].From)
	assert.Equal(t, unstarted, *h[1].From)
	assert.Equal(t, done, h[1].To)
	assert.Equal(t, "done", h[1].ToCategory)
	assert.Equal(t, "import", h[1].Source)
	assert.Equal(t, done, it.StatusID)
}

func TestImportedDoneHistoryFallsBackToBacklog(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	// A project without an unstarted status (statuses may be deleted).
	_, err := e.pool.Exec(context.Background(), `UPDATE statuses SET category = 'started' WHERE project_id = $1 AND category = 'unstarted'`, e.p.ID)
	require.NoError(t, err)
	done := e.statusID(e.p, "done")
	backlog := e.statusID(e.p, "backlog")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved})
	require.NoError(t, err)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 2)
	assert.Equal(t, backlog, h[0].To)
	assert.Equal(t, done, h[1].To)
}

func TestImportedResolvedBeforeCreatedIsClamped(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := created.Add(-48 * time.Hour)
	done := e.statusID(e.p, "done")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved})
	require.NoError(t, err)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 2)
	assert.True(t, created.Equal(h[1].At), "a resolution before creation lands at creation: %s", h[1].At)
	assert.Equal(t, done, h[1].To, "the target stays the latest row")
}

func TestImportedCancelledWithoutResolvedUsesNow(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	cancelled := e.statusID(e.p, "cancelled")
	unstarted := e.statusID(e.p, "unstarted")
	before := time.Now()
	it, err := e.insert(items.InsertInput{StatusID: &cancelled, CreatedAt: &created, ImportSource: "linear", ImportRef: "ENG-1"})
	require.NoError(t, err)
	after := time.Now()

	h := e.statusHistory(it.ID)
	require.Len(t, h, 2)
	assert.True(t, created.Equal(h[0].At))
	assert.Equal(t, unstarted, h[0].To)
	assert.Equal(t, cancelled, h[1].To)
	assert.Equal(t, "cancelled", h[1].ToCategory)
	assert.False(t, h[1].At.Before(before.Add(-time.Second)) || h[1].At.After(after.Add(time.Second)),
		"row 2 at the import time: %s", h[1].At)
}

func TestImportedWithoutCreatedAtKeepsOneRow(t *testing.T) {
	// The Trello importer has no original dates: nil CreatedAt keeps the
	// Fase 2 history (one row at the import time, even for a closed target).
	e := newImportEnv(t)
	done := e.statusID(e.p, "done")
	it, err := e.insert(items.InsertInput{StatusID: &done, ImportSource: "trello", ImportRef: "c1"})
	require.NoError(t, err)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 1)
	assert.Equal(t, done, h[0].To)
	assert.WithinDuration(t, time.Now(), h[0].At, time.Minute)
	assert.WithinDuration(t, time.Now(), it.CreatedAt, time.Minute)
}

func TestArchiveImportedKeepsTime(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	archivedAt := time.Date(2026, 3, 1, 4, 5, 6, 0, time.UTC)
	done := e.statusID(e.p, "done")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved, ImportSource: "linear", ImportRef: "ENG-2"})
	require.NoError(t, err)
	eventsBefore := len(e.events(e.p))
	activitiesBefore := e.count(`SELECT count(*) FROM activities WHERE project_id = $1`, e.p.ID)

	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return archive.ArchiveImported(ctx, tx, []archive.ImportedArchive{{ItemID: it.ID, At: archivedAt}})
	}))
	var got time.Time
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT archived_at FROM work_items WHERE id = $1`, it.ID).Scan(&got))
	assert.True(t, archivedAt.Equal(got), "archived_at %s", got)
	assert.Len(t, e.events(e.p), eventsBefore, "no project event: the import's project.resync covers it")
	assert.Equal(t, activitiesBefore, e.count(`SELECT count(*) FROM activities WHERE project_id = $1`, e.p.ID))

	// Already archived, or an item in an open status: refused, nothing written.
	err = db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return archive.ArchiveImported(ctx, tx, []archive.ImportedArchive{{ItemID: it.ID, At: time.Now()}})
	})
	require.Error(t, err)
	open, err := e.insert(items.InsertInput{CreatedAt: &created, ImportSource: "linear", ImportRef: "ENG-3"})
	require.NoError(t, err)
	err = db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return archive.ArchiveImported(ctx, tx, []archive.ImportedArchive{{ItemID: open.ID, At: archivedAt}})
	})
	require.Error(t, err, "Reconcile would restore an archived open item")
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE id = $1 AND archived_at IS NOT NULL`, open.ID))
}

func TestImportedDoneHistoryWithoutUnstartedOrBacklogUsesStarted(t *testing.T) {
	// Fix round 1: "the project's first open status" falls back further, to
	// started then review, so the task is open (remaining, F27) from its
	// creation until its resolution.
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	_, err := e.pool.Exec(context.Background(),
		`UPDATE statuses SET category = 'started' WHERE project_id = $1 AND category IN ('unstarted', 'backlog')`, e.p.ID)
	require.NoError(t, err)
	done := e.statusID(e.p, "done")
	started := e.statusID(e.p, "started")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved})
	require.NoError(t, err)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 2)
	assert.True(t, created.Equal(h[0].At))
	assert.Equal(t, started, h[0].To)
	assert.Equal(t, "started", h[0].ToCategory)
	assert.True(t, resolved.Equal(h[1].At))
	assert.Equal(t, done, h[1].To)
}

func TestImportedDoneHistoryWithoutOpenStatusUsesResolvedAt(t *testing.T) {
	// No backlog, unstarted, started or review status at all: one row, at
	// the resolution (G11 counts it on that day), never at the creation.
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	_, err := e.pool.Exec(context.Background(),
		`UPDATE statuses SET category = 'awaiting_confirmation' WHERE project_id = $1 AND category NOT IN ('done', 'cancelled')`, e.p.ID)
	require.NoError(t, err)
	done := e.statusID(e.p, "done")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved})
	require.NoError(t, err)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 1)
	assert.True(t, resolved.Equal(h[0].At), "at %s", h[0].At)
	assert.Equal(t, done, h[0].To)

	// Without a resolution time: now.
	it, err = e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created})
	require.NoError(t, err)
	h = e.statusHistory(it.ID)
	require.Len(t, h, 1)
	assert.WithinDuration(t, time.Now(), h[0].At, time.Minute)
	var createdAt time.Time
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT created_at FROM work_items WHERE id = $1`, it.ID).Scan(&createdAt))
	assert.True(t, created.Equal(createdAt), "created_at stays the original")
}

func TestNormalizeImportRef(t *testing.T) {
	// Jira and Linear keys are ASCII [A-Z0-9_-] only, upper-cased byte-wise
	// (strings.ToUpper would fold U+017F "ſ" to "S" and U+0131 "ı" to "I",
	// making two different keys one). Trello ids keep the general rule.
	ok := []struct{ source, in, want string }{
		{"jira", "ABC-123", "ABC-123"},
		{"jira", "  abc-123\t", "ABC-123"},
		{"linear", "eng-7", "ENG-7"},
		{"trello", " 5f1a2bC3d4 ", "5f1a2bC3d4"},
		{"jira", strings.Repeat("A", 200), strings.Repeat("A", 200)},
		{"trello", strings.Repeat("é", 200), strings.Repeat("é", 200)},
		{"jira", "eng_core-12", "ENG_CORE-12"},
	}
	for _, c := range ok {
		got, err := items.NormalizeImportRef(c.source, c.in)
		require.NoError(t, err, "%q", c.in)
		assert.Equal(t, c.want, got)
	}
	bad := map[string]string{
		"empty":        "",
		"blank":        " \t\n ",
		"nul":          "ABC\x00-1",
		"control":      "ABC\x07-1",
		"newline":      "ABC\n-1",
		"invalid utf8": "ABC-\xff",
		"201 runes":    strings.Repeat("A", 201),
		"3 KB":         strings.Repeat("x", 3<<10),
		"bidi":         "ABC\u202e-1",
		"zero width":   "ABC\u200b-1",
		"only zw":      "\u200b",
		"bom":          "\ufeffABC-1",
		"line sep":     "ABC\u2028-1",
		"para sep":     "ABC\u2029-1",
		"long s":       "\u017f-1",
		"dotless i":    "\u0131-1",
		"accent":       "\u00e9-1",
		"inner space":  "ABC 1",
		"dot":          "ABC.1",
		"fullwidth":    "\uff21-1",
	}
	for name, in := range bad {
		_, err := items.NormalizeImportRef("jira", in)
		assert.ErrorIs(t, err, items.ErrInvalidImportRef, name)
	}
	for _, in := range []string{"", "c\x00", "c\u200b", "c\u2028d", strings.Repeat("c", 201)} {
		_, err := items.NormalizeImportRef("trello", in)
		assert.ErrorIs(t, err, items.ErrInvalidImportRef, "trello %q", in)
	}
}

func TestInsertInvalidImportRef422(t *testing.T) {
	e := newImportEnv(t)
	for _, ref := range []string{"ABC\x00-1", strings.Repeat("x", 3<<10), "   "} {
		_, err := e.insert(items.InsertInput{ImportSource: "jira", ImportRef: ref})
		var he *httpx.Error
		require.ErrorAs(t, err, &he, "an invalid ref is a client error, never a 500")
		assert.Equal(t, http.StatusUnprocessableEntity, he.Status)
		assert.Equal(t, "invalid_import_ref", he.Code)
	}
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1`, e.p.ID))

	// Insert stores the normalised ref.
	it, err := e.insert(items.InsertInput{ImportSource: "jira", ImportRef: " abc-9 "})
	require.NoError(t, err)
	var ref string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT import_ref FROM work_items WHERE id = $1`, it.ID).Scan(&ref))
	assert.Equal(t, "ABC-9", ref)
	// ImportedRefs normalises its input the same way and skips invalid refs.
	refs, err := items.ImportedRefs(context.Background(), dbq.New(e.pool), e.p.ID, "jira", []string{"abc-9", "ABC\x00"})
	require.NoError(t, err)
	assert.Equal(t, map[string]bool{"ABC-9": false}, refs)
}

func TestImportRefLengthCheck(t *testing.T) {
	e := newImportEnv(t)
	it, err := e.insert(items.InsertInput{})
	require.NoError(t, err)
	for _, ref := range []string{"", strings.Repeat("A", 201)} {
		_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET import_source = 'jira', import_ref = $2 WHERE id = $1`, it.ID, ref)
		require.Error(t, err, "%d chars", len(ref))
		assert.Equal(t, "23514", pgCode(err))
	}
	_, err = e.pool.Exec(context.Background(), `UPDATE work_items SET import_source = 'jira', import_ref = $2 WHERE id = $1`, it.ID, strings.Repeat("É", 200))
	require.NoError(t, err, "200 characters (not bytes) fit")
}

func TestArchiveImportedClampsTime(t *testing.T) {
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	done := e.statusID(e.p, "done")
	archive1 := func(at time.Time) time.Time {
		it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created})
		require.NoError(t, err)
		require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
			return archive.ArchiveImported(ctx, tx, []archive.ImportedArchive{{ItemID: it.ID, At: at}})
		}))
		var got time.Time
		require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT archived_at FROM work_items WHERE id = $1`, it.ID).Scan(&got))
		return got
	}
	assert.True(t, created.Equal(archive1(created.Add(-24*time.Hour))), "never before created_at")
	assert.WithinDuration(t, time.Now(), archive1(time.Now().Add(365*24*time.Hour)), time.Minute, "never after now")
}

func TestImportedCycleScopeAtCreatedAt(t *testing.T) {
	// An imported task in an imported (past) cycle enters the scope at its
	// original creation, like its status rows, so the burndown of that cycle
	// shows the work and its completion instead of an empty chart (F27).
	e := newImportEnv(t)
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)  // 09:00 WIB, 5 Jan
	resolved := time.Date(2026, 1, 7, 3, 0, 0, 0, time.UTC) // 10:00 WIB, 7 Jan
	cycleID := uuid.Must(uuid.NewV7())
	_, err := e.pool.Exec(context.Background(),
		`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1, $2, 'Sprint 1', '2026-01-05', '2026-01-09', $3)`,
		cycleID, e.p.ID, e.admin)
	require.NoError(t, err)
	done := e.statusID(e.p, "done")
	it, err := e.insert(items.InsertInput{StatusID: &done, CreatedAt: &created, ResolvedAt: &resolved, CycleID: &cycleID})
	require.NoError(t, err)
	sc := e.scopeRows(it.ID)
	require.Len(t, sc, 1)
	assert.True(t, created.Equal(sc[0].At), "scope at %s", sc[0].At)
	assert.Equal(t, "create", sc[0].Source)

	rec := e.do("GET", "/api/cycles/"+cycleID.String()+"/burndown?metric=count", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var bd struct {
		Days []struct {
			Date             string
			Scope, Remaining *int
		}
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &bd))
	got := map[string][2]int{}
	for _, d := range bd.Days {
		require.NotNil(t, d.Scope, d.Date)
		got[d.Date] = [2]int{*d.Scope, *d.Remaining}
	}
	assert.Equal(t, map[string][2]int{
		"2026-01-05": {1, 1}, "2026-01-06": {1, 1}, "2026-01-07": {1, 0}, "2026-01-08": {1, 0}, "2026-01-09": {1, 0},
	}, got)
}

func TestInsertSourceWithEmptyOrInvalidRef422(t *testing.T) {
	// T7 review carry-over: a source with an empty or invalid ref is the
	// client's data (a row), never a 500.
	e := newImportEnv(t)
	for _, ref := range []string{"", "\u200b", "A\u2028B"} {
		_, err := e.insert(items.InsertInput{ImportSource: "linear", ImportRef: ref})
		var he *httpx.Error
		require.ErrorAs(t, err, &he, "%q", ref)
		assert.Equal(t, "invalid_import_ref", he.Code)
	}
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1`, e.p.ID))
}

func TestImportedResolvedWithoutCreatedKeepsResolution(t *testing.T) {
	// A ResolvedAt without CreatedAt is never dropped: the resolution time
	// stands in for the creation (csvimport.File.NormalizeDates warns).
	e := newImportEnv(t)
	resolved := time.Date(2026, 2, 1, 9, 0, 0, 0, time.UTC)
	done := e.statusID(e.p, "done")
	it, err := e.insert(items.InsertInput{StatusID: &done, ResolvedAt: &resolved})
	require.NoError(t, err)
	assert.True(t, resolved.Equal(it.CreatedAt), "created_at %s", it.CreatedAt)
	h := e.statusHistory(it.ID)
	require.Len(t, h, 2)
	assert.True(t, resolved.Equal(h[1].At), "done at the original resolution: %s", h[1].At)
	assert.Equal(t, done, h[1].To)
}

// ImportBatch.Insert must store exactly what Insert stores for the same
// import: every input shape goes through both, into two projects, and every
// column of every table they write is compared, but the ids and the insert
// time.
func TestImportBatchStoresWhatInsertStores(t *testing.T) {
	e := newImportEnv(t)
	ctx := context.Background()
	rina := e.user("rina@x.test", "Rina", "member")
	other := e.project(e.c, "BAT", false)
	day := func(d int) *time.Time { x := time.Date(2026, 1, d, 2, 0, 0, 0, time.UTC); return &x }
	points := func(n int16) *int16 { return &n }
	future := time.Now().Add(48 * time.Hour)
	doc := json.RawMessage(`{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Halo 'dunia' {\\} \"x\""}]}]}`)

	inputs := func(p project) []items.InsertInput {
		id := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }
		label, label2, module, cycle := id(), id(), id(), id()
		exec := func(q string, args ...any) {
			_, err := e.pool.Exec(ctx, q, args...)
			require.NoError(t, err)
		}
		exec(`INSERT INTO labels (id, project_id, name, color) VALUES ($1, $3, 'a', '#fff'), ($2, $3, 'b', '#fff')`, label, label2, p.ID)
		exec(`INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, 'm', $3)`, module, p.ID, e.admin)
		exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1, $2, 'c', '2026-01-01', '2026-01-14', $3)`, cycle, p.ID, e.admin)
		st := func(c string) *uuid.UUID { s := e.statusID(p, c); return &s }
		in := []items.InsertInput{
			{Title: "minimal"},
			{Title: "terbuka", StatusID: st("started"), CreatedAt: day(5), Priority: "high", Type: "bug"},
			{Title: "selesai", StatusID: st("done"), CreatedAt: day(5), ResolvedAt: day(9), ImportSource: "jira", ImportRef: " abc-1 ",
				AssigneeIDs: []uuid.UUID{rina, e.admin, rina}, LabelIDs: []uuid.UUID{label, label2, label}, ModuleIDs: []uuid.UUID{module},
				DueDate: day(20), StartDate: day(6), EstimatePoints: points(0), CycleID: &cycle, Description: doc},
			{Title: "batal tanpa tanggal selesai", StatusID: st("cancelled"), CreatedAt: day(5), CycleID: &cycle, EstimatePoints: points(100)},
			{Title: "selesai tanpa dibuat", StatusID: st("done"), ResolvedAt: day(9)},
			{Title: "selesai sebelum dibuat", StatusID: st("done"), CreatedAt: day(9), ResolvedAt: day(5)},
			{Title: "masa depan", StatusID: st("done"), CreatedAt: &future, ResolvedAt: &future},
			{Title: "intake", Intake: true, CreatedAt: day(5)},
		}
		for i := range in {
			in[i].ProjectID, in[i].CreatedBy, in[i].Imported, in[i].SkipEvent = p.ID, e.admin, true, true
			in[i].SortKey = string(rune('a' + i))
		}
		return in
	}
	child := func(p project, parent uuid.UUID) items.InsertInput {
		return items.InsertInput{ProjectID: p.ID, CreatedBy: e.admin, Imported: true, SkipEvent: true, SortKey: "z",
			Title: "anak", ParentID: &parent}
	}

	require.NoError(t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var first uuid.UUID
		for i, in := range append(inputs(e.p), items.InsertInput{}) {
			if in.Title == "" {
				in = child(e.p, first)
			}
			it, err := items.Insert(ctx, tx, in)
			require.NoError(t, err, "%d %s", i, in.Title)
			if i == 0 {
				first = it.ID
			}
		}
		return nil
	}))
	require.NoError(t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
		in := inputs(other)
		b, err := items.NewImportBatch(ctx, tx, other.ID, e.admin, len(in)+1)
		require.NoError(t, err)
		ids, err := b.Insert(ctx, in)
		require.NoError(t, err)
		require.Len(t, ids, len(in))
		_, err = b.Insert(ctx, []items.InsertInput{child(other, ids[0])})
		require.NoError(t, err)
		_, err = b.Insert(ctx, []items.InsertInput{child(other, ids[0])})
		require.Error(t, err, "no reserved number left")
		return nil
	}))

	// Times written "now" differ between the two transactions: shown as such.
	const at = `CASE WHEN %[1]s > now() - interval '1 hour' THEN 'now' ELSE %[1]s::text END`
	dump := func(p project, what, q string) []string {
		q = strings.ReplaceAll(q, "{w.created_at}", fmt.Sprintf(at, "w.created_at"))
		q = strings.ReplaceAll(q, "{h.at}", fmt.Sprintf(at, "h.at"))
		rows, err := e.pool.Query(ctx, q, p.ID)
		require.NoError(t, err, what)
		out, err := pgx.CollectRows(rows, pgx.RowTo[string])
		require.NoError(t, err, what)
		return out
	}
	for what, q := range map[string]string{
		"items": `SELECT (to_jsonb(w) - 'id' - 'project_id' - 'status_id' - 'cycle_id' - 'parent_id' - 'created_at' - 'updated_at')::text
			|| ' ' || s.name || ' ' || (w.cycle_id IS NOT NULL) || ' ' || coalesce(pa.title, '-') || ' ' || {w.created_at}
			|| ' ' || (w.updated_at > now() - interval '1 hour')
			FROM work_items w JOIN statuses s ON s.id = w.status_id LEFT JOIN work_items pa ON pa.id = w.parent_id
			WHERE w.project_id = $1 ORDER BY w.number`,
		"history": `SELECT concat_ws(' ', w.title, coalesce(f.name, '-'), h.to_status_name, h.to_category, h.actor_user_id, h.source, {h.at})
			FROM item_status_history h JOIN work_items w ON w.id = h.item_id LEFT JOIN statuses f ON f.id = h.from_status_id
			WHERE h.project_id = $1 ORDER BY w.number, h.id`,
		"scope": `SELECT concat_ws(' ', w.title, h.cycle_id = w.cycle_id, h.estimate_points, h.removed, h.actor_user_id, h.source, {h.at})
			FROM item_scope_history h JOIN work_items w ON w.id = h.item_id WHERE h.project_id = $1 ORDER BY w.number`,
		"assignees": `SELECT w.title || a.user_id FROM work_item_assignees a JOIN work_items w ON w.id = a.item_id WHERE w.project_id = $1 ORDER BY 1`,
		"followers": `SELECT w.title || a.user_id FROM work_item_followers a JOIN work_items w ON w.id = a.item_id WHERE w.project_id = $1 ORDER BY 1`,
		"labels":    `SELECT w.title || l.name FROM work_item_labels x JOIN labels l ON l.id = x.label_id JOIN work_items w ON w.id = x.item_id WHERE w.project_id = $1 ORDER BY 1`,
		"modules":   `SELECT w.title || l.name FROM work_item_modules x JOIN modules l ON l.id = x.module_id JOIN work_items w ON w.id = x.item_id WHERE w.project_id = $1 ORDER BY 1`,
		"activities": `SELECT concat_ws(' ', w.title, a.actor_user_id, a.actor_label, a.kind, coalesce(a.data::text, 'NULL'))
			FROM activities a JOIN work_items w ON w.id = a.item_id WHERE a.project_id = $1 ORDER BY w.number`,
		"sequence": `SELECT item_seq::text FROM projects WHERE id = $1`,
	} {
		want, got := dump(e.p, what, q), dump(other, what, q)
		assert.NotEmpty(t, want, what)
		assert.Equal(t, want, got, what)
	}
	assert.Equal(t, 9, e.count(`SELECT count(*) FROM work_items WHERE project_id = $1 AND version = 1`, other.ID))
	assert.Zero(t, e.count(`SELECT count(*) FROM project_events WHERE project_id = $1 AND type LIKE 'item.%'`, other.ID))
}

// Inputs an importer must not send are refused before anything is written.
func TestImportBatchRefuses(t *testing.T) {
	e := newImportEnv(t)
	ok := items.InsertInput{ProjectID: e.p.ID, CreatedBy: e.admin, Imported: true, SkipEvent: true, SortKey: "a", Title: "x"}
	for name, change := range map[string]func(*items.InsertInput){
		"not imported":  func(in *items.InsertInput) { in.Imported = false },
		"with event":    func(in *items.InsertInput) { in.SkipEvent = false },
		"other project": func(in *items.InsertInput) { in.ProjectID = uuid.New() },
		"other creator": func(in *items.InsertInput) { in.CreatedBy = uuid.New() },
		"no sort key":   func(in *items.InsertInput) { in.SortKey = "" },
		"requester":     func(in *items.InsertInput) { in.RequesterEmail = "a@b.test" },
		"invalid ref":   func(in *items.InsertInput) { in.ImportSource, in.ImportRef = "jira", "a b" },
		"status of another project": func(in *items.InsertInput) {
			s, at := uuid.New(), time.Now().Add(-time.Hour)
			in.StatusID, in.CreatedAt = &s, &at
		},
		"intake with a status": func(in *items.InsertInput) { s := e.statusID(e.p, "done"); in.StatusID, in.Intake = &s, true },
		"invalid description":  func(in *items.InsertInput) { in.Description = json.RawMessage(`{"type":"x"}`) },
	} {
		t.Run(name, func(t *testing.T) {
			in := ok
			change(&in)
			err := db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
				b, err := items.NewImportBatch(ctx, tx, e.p.ID, e.admin, 2)
				require.NoError(t, err)
				_, err = b.Insert(ctx, []items.InsertInput{ok, in})
				return err
			})
			require.Error(t, err)
		})
	}
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))
}
