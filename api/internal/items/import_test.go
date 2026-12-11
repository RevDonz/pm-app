package items_test

import (
	"context"
	"errors"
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
	"pmapp/internal/items"
)

// importEnv is a project with an admin, for the import tests (spec §5.10.1).
type importEnv struct {
	*env
	admin uuid.UUID
	p     project
}

func newImportEnv(t *testing.T) importEnv {
	t.Helper()
	e := newEnv(t, items.Hooks{})
	adminID := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	return importEnv{env: e, admin: adminID, p: e.project(c, "IMP", false)}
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
		return archive.ArchiveImported(ctx, tx, it.ID, archivedAt)
	}))
	var got time.Time
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT archived_at FROM work_items WHERE id = $1`, it.ID).Scan(&got))
	assert.True(t, archivedAt.Equal(got), "archived_at %s", got)
	assert.Len(t, e.events(e.p), eventsBefore, "no project event: the import's project.resync covers it")
	assert.Equal(t, activitiesBefore, e.count(`SELECT count(*) FROM activities WHERE project_id = $1`, e.p.ID))

	// Already archived, or an item in an open status: refused, nothing written.
	err = db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return archive.ArchiveImported(ctx, tx, it.ID, time.Now())
	})
	require.Error(t, err)
	open, err := e.insert(items.InsertInput{CreatedAt: &created, ImportSource: "linear", ImportRef: "ENG-3"})
	require.NoError(t, err)
	err = db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return archive.ArchiveImported(ctx, tx, open.ID, archivedAt)
	})
	require.Error(t, err, "Reconcile would restore an archived open item")
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE id = $1 AND archived_at IS NOT NULL`, open.ID))
}
