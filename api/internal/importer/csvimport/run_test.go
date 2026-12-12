package csvimport_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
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
