package csvimport_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/archive"
	"pmapp/internal/auth"
	"pmapp/internal/cycles"
	"pmapp/internal/db"
	"pmapp/internal/httpx"
	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/richtext"
)

func (e *env) run(f csvimport.File, m csvimport.Mapping) (csvimport.Result, error) {
	e.T.Helper()
	if f.Warnings == nil {
		f.Warnings = &csvx.Warnings{}
	}
	var res csvimport.Result
	err := db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		res, err = csvimport.Run(ctx, tx, nil, auth.User{ID: e.UID, Role: "admin"}, e.P.ID, f, m)
		return err
	})
	return res, err
}

func warnCodes(r csvimport.Result) []string {
	var out []string
	for _, w := range r.Warnings {
		out = append(out, w.Code)
	}
	return out
}

func TestRunWontDoWithoutCancelledStatusKeepsDone(t *testing.T) {
	e := newEnv(t)
	_, err := e.Pool.Exec(context.Background(), `UPDATE statuses SET category='done' WHERE project_id=$1 AND category='cancelled'`, e.P.ID)
	require.NoError(t, err)
	done := e.Status("done")
	res, err := e.run(csvimport.File{Source: "jira", Issues: []csvimport.Issue{
		{Ref: "A-1", Title: "a", Status: "Done", WontDo: true, Line: 2},
	}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Done": done}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Equal(t, 1, res.ImportedItems)
	assert.Equal(t, []string{"wont_do_kept_done"}, warnCodes(res))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND status_id=$2`, e.P.ID, done))
}

func TestRunCyclesReuseAndOverlap(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	existing := uuid.Must(uuid.NewV7())
	_, err := e.Pool.Exec(ctx, `INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by)
		VALUES ($1, $2, 'Sprint 1', '2026-01-05', '2026-01-18', $3), ($4, $2, 'Lain', '2026-02-01', '2026-02-14', $3)`,
		existing, e.P.ID, e.UID, uuid.Must(uuid.NewV7()))
	require.NoError(t, err)
	d := func(m time.Month, day int) time.Time { return time.Date(2026, m, day, 0, 0, 0, 0, time.UTC) }
	todo := e.Status("unstarted")
	res, err := e.run(csvimport.File{Source: "linear",
		Cycles: []csvimport.Cycle{
			{Key: "1", Name: "sprint 1", Start: d(1, 5), End: d(1, 18)}, // reused (name ignoring case, same dates)
			{Key: "2", Name: "Bentrok", Start: d(2, 10), End: d(2, 20)}, // overlaps "Lain"
			{Key: "3", Name: "Baru", Start: d(3, 1), End: d(3, 14)},     // created
			{Key: "4", Name: "Tak dipakai", Start: d(4, 1), End: d(4, 14)},
		},
		Issues: []csvimport.Issue{
			{Ref: "E-1", Title: "a", Status: "Todo", CycleKey: "1"},
			{Ref: "E-2", Title: "b", Status: "Todo", CycleKey: "2"},
			{Ref: "E-3", Title: "c", Status: "Todo", CycleKey: "3"},
		}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Todo": todo}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Equal(t, 1, res.CreatedCycles, "only the cycle that is used and fits")
	assert.Equal(t, []string{"cycle_overlaps_project"}, warnCodes(res))
	assert.Equal(t, 3, e.count(`SELECT count(*) FROM cycles WHERE project_id=$1`, e.P.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE import_ref='E-1' AND cycle_id=$1`, existing))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE import_ref='E-2' AND cycle_id IS NULL`))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items w JOIN cycles c ON c.id=w.cycle_id WHERE w.import_ref='E-3' AND c.name='Baru'`))
}

func TestRunTitlesDescriptionsAndLinks(t *testing.T) {
	e := newEnv(t)
	todo := e.Status("unstarted")
	closing := "— Diimpor dari Jira A-1 · dibuat 3 Des 2026"
	long := strings.Repeat("kata panjang ", richtext.MaxDocBytes/4) + "\n\n" + closing
	res, err := e.run(csvimport.File{Source: "jira", Issues: []csvimport.Issue{
		{Ref: "A-1", Title: "Baris satu\nbaris \u202edua\u200b", Status: "To Do", Description: long,
			Links: []csvimport.Link{{Kind: "blocks", ToRef: "A-2"}, {Kind: "relates_to", ToRef: "A-9"}}},
		{Ref: "A-2", Title: " \u200b ", Status: "To Do", ParentRef: "A-9", Line: 3},
	}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": todo}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"parent_not_imported", "link_not_imported"}, warnCodes(res))
	var title, text string
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT title, description_text FROM work_items WHERE import_ref='A-1'`).Scan(&title, &text))
	assert.Equal(t, "Baris satu baris dua", title, "line breaks become spaces, bidi and zero-width go")
	assert.True(t, strings.HasSuffix(strings.TrimSpace(text), closing), "the closing paragraph survives the cut")
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT title FROM work_items WHERE import_ref='A-2'`).Scan(&title))
	assert.Equal(t, "(tanpa judul)", title)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM item_relations WHERE kind='blocks'`))
}

func TestRunTriageWithoutIntakeNeedsAStatus(t *testing.T) {
	e := newEnv(t)
	f := csvimport.File{Source: "linear", Issues: []csvimport.Issue{{Ref: "E-1", Title: "a", Status: "Triage", Triage: true}}}
	_, err := e.run(f, csvimport.Mapping{StatusMap: map[string]uuid.UUID{}, LabelMode: "skip", TriageToIntake: false})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "Petakan semua status dulu.")
	res, err := e.run(f, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Triage": e.Status("backlog")}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Equal(t, 1, res.ImportedItems)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE import_ref='E-1' AND intake_state IS NULL`))
}

// Ruling B3: an archived parent is never left with an open sub-task. The
// parent stays on the board; its closed sub-task is archived as asked.
func TestRunArchivedParentWithOpenChildStaysUnarchived(t *testing.T) {
	e := newEnv(t)
	at := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Done": e.Status("done"), "Todo": e.Status("unstarted")},
		LabelMode: "skip", IncludeArchived: true, TriageToIntake: true}
	res, err := e.run(csvimport.File{Source: "linear", Issues: []csvimport.Issue{
		{Ref: "E-2", Title: "anak terbuka", Status: "Todo", ParentRef: "E-1", Line: 2}, // before its parent in the file
		{Ref: "E-1", Title: "induk", Status: "Done", ArchivedAt: &at, Line: 3},
		{Ref: "E-3", Title: "anak selesai", Status: "Done", ParentRef: "E-1", ArchivedAt: &at, Line: 4},
		{Ref: "E-4", Title: "induk beres", Status: "Done", ArchivedAt: &at, Line: 5},
		{Ref: "E-5", Title: "anak beres", Status: "Done", ParentRef: "E-4", Line: 6},
		{Ref: "E-6", Title: "anak arsip terbuka", Status: "Todo", ParentRef: "E-4", ArchivedAt: &at, Line: 7}, // skipped, so it does not hold E-4
	}}, m)
	require.NoError(t, err)
	assert.Equal(t, 5, res.ImportedItems)
	assert.Equal(t, []string{"archived_open_skipped", "archived_parent_open_child"}, warnCodes(res))
	assert.Equal(t, 3, res.Warnings[1].Row)
	for ref, want := range map[string]int{"E-1": 0, "E-2": 0, "E-3": 1, "E-4": 1, "E-5": 0} {
		assert.Equal(t, want, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1 AND import_ref=$2 AND archived_at IS NOT NULL`, e.P.ID, ref), ref)
	}
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM work_items WHERE parent_id=$1`, e.item("E-1")), "the hierarchy is kept")
	// The invariant itself, as auto-archive and Reconcile read it.
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items p JOIN work_items c ON c.parent_id=p.id JOIN statuses s ON s.id=c.status_id
		WHERE p.archived_at IS NOT NULL AND c.archived_at IS NULL AND s.category NOT IN ('done','cancelled')`))
}

// A sub-task and its parent are detached when either is an Intake request.
func TestRunIntakeDetachesParentAndChild(t *testing.T) {
	e := newEnv(t)
	res, err := e.run(csvimport.File{Source: "linear", Issues: []csvimport.Issue{
		{Ref: "E-1", Title: "induk triage", Status: "Triage", Triage: true, Line: 2},
		{Ref: "E-2", Title: "anak", Status: "Todo", ParentRef: "E-1", Line: 3},
		{Ref: "E-3", Title: "induk", Status: "Todo", Line: 4},
		{Ref: "E-4", Title: "anak triage", Status: "Triage", Triage: true, ParentRef: "E-3", Line: 5,
			Links: []csvimport.Link{{Kind: "blocks", ToRef: "E-3"}}},
	}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Todo": e.Status("unstarted")}, LabelMode: "skip", TriageToIntake: true})
	require.NoError(t, err)
	assert.Equal(t, 4, res.ImportedItems)
	assert.Equal(t, []string{"parent_intake", "link_intake", "parent_intake"}, warnCodes(res))
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items WHERE parent_id IS NOT NULL`))
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM work_items WHERE intake_state='pending'`))
	assert.Zero(t, e.count(`SELECT count(*) FROM item_relations`))
}

// create_modules off creates none but still attaches an existing module.
func TestRunWithoutCreateModulesUsesExistingModule(t *testing.T) {
	e := newEnv(t)
	mod := uuid.Must(uuid.NewV7())
	_, err := e.Pool.Exec(context.Background(), `INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, 'Web', $3)`, mod, e.P.ID, e.UID)
	require.NoError(t, err)
	res, err := e.run(csvimport.File{Source: "jira", Issues: []csvimport.Issue{
		{Ref: "A-1", Title: "a", Status: "To Do", Modules: []string{"web", "API"}},
	}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Zero(t, res.CreatedModules)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM modules WHERE project_id=$1`, e.P.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_modules WHERE item_id=$1 AND module_id=$2`, e.item("A-1"), mod))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_item_modules`))
}

// The run's warnings come before the parser's, every code's first one before
// the repeats, so the 50 cap cannot hide one.
func TestRunWarningsComeFirst(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, err := e.Pool.Exec(ctx, `UPDATE statuses SET category='done' WHERE project_id=$1 AND category='cancelled'`, e.P.ID)
	require.NoError(t, err)
	_, err = e.Pool.Exec(ctx, `INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by)
		VALUES ($1, $2, 'Lain', '2026-02-01', '2026-02-14', $3)`, uuid.Must(uuid.NewV7()), e.P.ID, e.UID)
	require.NoError(t, err)
	parser := &csvx.Warnings{}
	for i := range 80 {
		parser.Add(i+2, "invalid_date", "x")
	}
	at := time.Now().Add(-time.Hour)
	f := csvimport.File{Source: "linear", Warnings: parser, Cycles: []csvimport.Cycle{
		{Key: "1", Name: "Bentrok", Start: time.Date(2026, 2, 10, 0, 0, 0, 0, time.UTC), End: time.Date(2026, 2, 20, 0, 0, 0, 0, time.UTC)}}}
	for i := range 60 {
		f.Issues = append(f.Issues, csvimport.Issue{Ref: fmt.Sprintf("E-%d", i+1), Title: "a", Status: "Done", WontDo: true, CycleKey: "1", Line: i + 2})
	}
	f.Issues = append(f.Issues, csvimport.Issue{Ref: "E-100", Title: "a", Status: "Todo", ArchivedAt: &at, Line: 100})
	res, err := e.run(f, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Done": e.Status("done"), "Todo": e.Status("unstarted")},
		LabelMode: "skip", IncludeArchived: true})
	require.NoError(t, err)
	codes := warnCodes(res)
	require.Len(t, codes, csvx.MaxWarnings+1)
	assert.Equal(t, []string{"wont_do_kept_done", "archived_open_skipped", "cycle_overlaps_project", "wont_do_kept_done"}, codes[:4])
	last := res.Warnings[csvx.MaxWarnings]
	assert.Equal(t, "more_warnings", last.Code)
	assert.Equal(t, "…dan 92 peringatan lain.", last.Message, "60 + 1 + 1 + 80, less the 50 listed")

	// With few run warnings the parser's follow them.
	parser = &csvx.Warnings{}
	parser.Add(2, "invalid_date", "x")
	res, err = e.run(csvimport.File{Source: "linear", Warnings: parser, Issues: []csvimport.Issue{
		{Ref: "E-200", Title: "a", Status: "Todo", ParentRef: "E-1"}}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Todo": e.Status("unstarted")}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Equal(t, []string{"parent_not_imported", "invalid_date"}, warnCodes(res))
}

// A comment dated after the import counts as written at the import.
func TestRunClampsFutureComments(t *testing.T) {
	e := newEnv(t)
	past := time.Date(2026, 1, 3, 3, 0, 0, 0, time.UTC)
	_, err := e.run(csvimport.File{Source: "jira", Issues: []csvimport.Issue{{Ref: "A-1", Title: "a", Status: "To Do",
		Comments: []csvimport.Comment{{Text: "dulu", At: past}, {Text: "nanti", At: time.Now().AddDate(10, 0, 0)}}}}},
		csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE body_text='dulu' AND created_at=$1`, past))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE body_text='nanti' AND created_at <= now() AND created_at > now() - interval '5 minutes'`))
}

// Imported closed tasks follow the project's auto-archive setting; the
// result says how many it will take, and the job takes exactly those.
func TestRunNotesAutoArchive(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	old, recent := time.Now().AddDate(0, 0, -40), time.Now().AddDate(0, 0, -2)
	issues := func(pre string) []csvimport.Issue {
		return []csvimport.Issue{
			{Ref: pre + "-1", Title: "lama", Status: "Done", CreatedAt: &old, ResolvedAt: &old},
			{Ref: pre + "-2", Title: "baru", Status: "Done", CreatedAt: &old, ResolvedAt: &recent},
			{Ref: pre + "-3", Title: "tanpa tanggal", Status: "Done"},
			{Ref: pre + "-4", Title: "terbuka", Status: "Todo", CreatedAt: &old},
			{Ref: pre + "-5", Title: "induk lama", Status: "Done", CreatedAt: &old, ResolvedAt: &old},
			{Ref: pre + "-6", Title: "anak terbuka", Status: "Todo", ParentRef: pre + "-5"},
			{Ref: pre + "-7", Title: "lama, sudah diarsipkan", Status: "Done", CreatedAt: &old, ResolvedAt: &old, ArchivedAt: &recent},
		}
	}
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Done": e.Status("done"), "Todo": e.Status("unstarted")}, LabelMode: "skip", IncludeArchived: true}
	res, err := e.run(csvimport.File{Source: "linear", Issues: issues("A")}, m)
	require.NoError(t, err)
	assert.Empty(t, res.Warnings, "auto-archive is off")

	_, err = e.Pool.Exec(ctx, `UPDATE work_items SET deleted_at=now()`)
	require.NoError(t, err)
	_, err = e.Pool.Exec(ctx, `UPDATE projects SET auto_archive_days=30 WHERE id=$1`, e.P.ID)
	require.NoError(t, err)
	res, err = e.run(csvimport.File{Source: "linear", Issues: issues("B")}, m)
	require.NoError(t, err)
	require.Equal(t, []string{"auto_archive_on"}, warnCodes(res))
	assert.Equal(t, "Arsip otomatis proyek ini aktif: 1 task yang selesai atau dibatalkan lebih dari 30 hari lalu akan diarsipkan otomatis.", res.Warnings[0].Message)
	assert.Zero(t, res.Warnings[0].Row)
	auto, err := archive.AutoArchive(ctx, e.Pool, time.Now(), nil)
	require.NoError(t, err)
	assert.Equal(t, 1, auto.Archived)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE import_ref='B-1' AND archived_at IS NOT NULL`))
}

// One import creates at most 500 labels; a file with more is refused before
// any is created, unless the labels are skipped or exist already.
func TestRunCapsNewLabels(t *testing.T) {
	e := newEnv(t)
	f := csvimport.File{Source: "jira"}
	for i := range 11 {
		is := csvimport.Issue{Ref: fmt.Sprintf("A-%d", i+1), Title: "a", Status: "To Do"}
		for j := range min(50, 501-50*i) {
			is.Labels = append(is.Labels, fmt.Sprintf("label %d", 50*i+j))
		}
		f.Issues = append(f.Issues, is)
	}
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "create"}
	_, err := e.run(f, m)
	var he *httpx.Error
	require.ErrorAs(t, err, &he)
	assert.Equal(t, 422, he.Status)
	assert.Equal(t, "too_many_labels", he.Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM labels WHERE project_id=$1`, e.P.ID))
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))

	_, err = e.Pool.Exec(context.Background(), `INSERT INTO labels (id, project_id, name, color) VALUES ($1, $2, 'LABEL 0', '#fff')`, uuid.Must(uuid.NewV7()), e.P.ID)
	require.NoError(t, err)
	res, err := e.run(f, m)
	require.NoError(t, err)
	assert.Equal(t, 500, res.CreatedLabels)
	assert.Equal(t, 501, e.count(`SELECT count(*) FROM work_item_labels`))
}

// The role is read again in the transaction: the upload may take minutes.
func TestRunChecksAdminAgain(t *testing.T) {
	e := newEnv(t)
	f := csvimport.File{Source: "jira", Issues: []csvimport.Issue{{Ref: "A-1", Title: "a", Status: "To Do"}}}
	m := csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"}
	for _, change := range []string{`UPDATE users SET role='member' WHERE id=$1`, `UPDATE users SET role='admin', deactivated_at=now() WHERE id=$1`} {
		_, err := e.Pool.Exec(context.Background(), change, e.UID)
		require.NoError(t, err)
		_, err = e.run(f, m) // the session's user still says admin
		var he *httpx.Error
		require.ErrorAs(t, err, &he, change)
		assert.Equal(t, 403, he.Status)
		assert.Equal(t, "forbidden", he.Code)
	}
	assert.Zero(t, e.count(`SELECT count(*) FROM work_items`))
}

// More items than one chunk, with sub-tasks before their parents: numbers,
// order and parents survive the chunks.
func TestRunManyItemsInChunks(t *testing.T) {
	e := newEnv(t)
	const n = 1203
	f := csvimport.File{Source: "jira"}
	for i := 1; i <= n; i++ {
		is := csvimport.Issue{Ref: fmt.Sprintf("A-%d", i), Title: fmt.Sprintf("t%d", i), Status: "To Do",
			Comments: []csvimport.Comment{{Text: fmt.Sprintf("k%d", i), At: time.Now().Add(-time.Hour)}}}
		if i%2 == 1 && i < n { // odd: sub-task of the next one
			is.ParentRef = fmt.Sprintf("A-%d", i+1)
		}
		f.Issues = append(f.Issues, is)
	}
	res, err := e.run(f, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Equal(t, n, res.ImportedItems)
	assert.Equal(t, n, res.ImportedComments)
	assert.Equal(t, n, e.count(`SELECT count(DISTINCT number) FROM work_items WHERE number BETWEEN 1 AND $1`, n))
	assert.Equal(t, n, e.count(`SELECT item_seq FROM projects WHERE id=$1`, e.P.ID))
	assert.Equal(t, n/2, e.count(`SELECT count(*) FROM work_items c JOIN work_items p ON p.id=c.parent_id
		WHERE substr(p.title,2)::int = substr(c.title,2)::int + 1`))
	assert.Equal(t, n, e.count(`SELECT count(*) FROM (SELECT title, row_number() OVER (ORDER BY sort_key) AS r FROM work_items) x WHERE substr(title,2)::int = r`), "file order")
	assert.Equal(t, n, e.count(`SELECT count(*) FROM comments c JOIN work_items w ON w.id=c.item_id WHERE substr(c.body_text,2) = substr(w.title,2)`))
}

// An import into an ended cycle changes its past: the progress cached per
// (cycle, version) must not survive it. Cycles that get no item keep their
// version.
func TestRunIntoEndedCycleRefreshesCachedProgressAndVelocity(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	ended, other := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	_, err := e.Pool.Exec(ctx, `INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by)
		VALUES ($1, $2, 'Sprint 1', '2026-01-05', '2026-01-18', $3), ($4, $2, 'Sprint 2', '2026-01-19', '2026-02-01', $3)`,
		ended, e.P.ID, e.UID, other)
	require.NoError(t, err)
	progress := func() map[uuid.UUID]cycles.CycleProgress { // through the api, whose handlers keep the cache
		rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/progress", "", e.C)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var p cycles.Progress
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		out := map[uuid.UUID]cycles.CycleProgress{}
		for _, c := range p.Cycles {
			out[c.CycleID] = c
		}
		return out
	}
	assert.Zero(t, progress()[ended].Scope)
	// The analytics keep the velocity of ended cycles the same way, per
	// (id, version), in a cache of their own.
	velocity := func() map[uuid.UUID]cycles.VelocityCycle {
		rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/analytics", "", e.C)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var rep analytics.Report
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &rep))
		out := map[uuid.UUID]cycles.VelocityCycle{}
		for _, c := range rep.Velocity.Cycles {
			out[c.ID] = c
		}
		return out
	}
	before := velocity()
	require.Len(t, before, 2, "both cycles have ended")
	assert.Zero(t, before[ended].Committed)
	assert.Zero(t, before[ended].Completed)

	at := func(day int) *time.Time { x := time.Date(2026, 1, day, 3, 0, 0, 0, time.UTC); return &x }
	res, err := e.run(csvimport.File{Source: "linear",
		Cycles: []csvimport.Cycle{
			{Key: "1", Name: "Sprint 1", Start: time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC), End: time.Date(2026, 1, 18, 0, 0, 0, 0, time.UTC)},
			{Key: "2", Name: "Sprint 2", Start: time.Date(2026, 1, 19, 0, 0, 0, 0, time.UTC), End: time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)}},
		Issues: []csvimport.Issue{
			{Ref: "E-1", Title: "a", Status: "Done", CycleKey: "1", CreatedAt: at(6), ResolvedAt: at(9)},
			{Ref: "E-2", Title: "b", Status: "Todo", CycleKey: "1", CreatedAt: at(5)},
		}}, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"Done": e.Status("done"), "Todo": e.Status("unstarted")}, LabelMode: "skip"})
	require.NoError(t, err)
	assert.Zero(t, res.CreatedCycles)
	got := progress()[ended]
	assert.Equal(t, 2, got.Scope)
	assert.Equal(t, 1, got.Done)
	assert.Equal(t, 1, got.Remaining)
	after := velocity()
	assert.Equal(t, 1, after[ended].Committed, "E-2 was there on the first day")
	assert.Equal(t, 1, after[ended].Completed)
	assert.Equal(t, before[other], after[other])
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM cycles WHERE id=$1 AND version=2`, ended))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM cycles WHERE id=$1 AND version=1`, other))
}

// The comment label never shows an address, whichever column held it.
func TestRunCommentLabelNeverAnAddress(t *testing.T) {
	e := newEnv(t)
	at := time.Date(2026, 1, 3, 3, 0, 0, 0, time.UTC)
	f := csvimport.File{Source: "jira", Issues: []csvimport.Issue{{Ref: "A-1", Title: "a", Status: "To Do"}}}
	members := map[string]*uuid.UUID{}
	want := []string{}
	for i, c := range []struct{ key, name, label string }{
		{"acc-1", "Rina Contoh", "Rina Contoh (Jira)"},
		{"acc-2", "budi@x.test", "budi (Jira)"},
		{"acc-3", "Budi <budi@x.test>", "Budi (Jira)"},
		{"ani@x.test", "", "ani (Jira)"},
		{"acc-5", "@x.test", "acc-5 (Jira)"},
		{"@x.test", "", "Jira"},
	} {
		members[c.key] = &e.UID
		want = append(want, c.label)
		f.Issues[0].Comments = append(f.Issues[0].Comments, csvimport.Comment{AuthorKey: c.key, AuthorName: c.name,
			Text: "x", At: at.Add(time.Duration(i) * time.Minute)})
	}
	_, err := e.run(f, csvimport.Mapping{StatusMap: map[string]uuid.UUID{"To Do": e.Status("unstarted")}, MemberMap: members, LabelMode: "skip"})
	require.NoError(t, err)
	rows, err := e.Pool.Query(context.Background(), `SELECT author_label FROM comments ORDER BY created_at`)
	require.NoError(t, err)
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(t, err)
	assert.Equal(t, want, got)
}
