package dbq

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"pmapp/internal/testutil"
)

func TestListNotificationsPlanInlinesVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, listNotifications, uuid.Must(uuid.NewV7()), false, nil, nil, nil, int32(50))
	testutil.RequireInlinedVisibility(t, plan)
}

func TestCountUnreadPlanInlinesVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, countUnreadNotifications, uuid.Must(uuid.NewV7()))
	testutil.RequireInlinedVisibility(t, plan)
}

func TestListViewableProjectsPlanInlinesVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, listViewableProjects, uuid.Must(uuid.NewV7()), (*uuid.UUID)(nil))
	testutil.RequireInlinedVisibility(t, plan)
}

func TestListArchivedViewableProjectsPlanInlinesVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, listArchivedViewableProjects, uuid.Must(uuid.NewV7()), (*uuid.UUID)(nil))
	testutil.RequireInlinedVisibility(t, plan)
}

// planWithoutSeqScan is the EXPLAIN of query with sequential scans disabled:
// an empty test table would otherwise always be scanned, so the plan shows
// whether a usable index exists at all.
func planWithoutSeqScan(t *testing.T, query string, args ...any) string {
	t.Helper()
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, "SET enable_seqscan = off"); err != nil {
		t.Fatal(err)
	}
	rows, err := conn.Query(ctx, "EXPLAIN "+query, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		b.WriteString(line + "\n")
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// Final review M1: the snapshot's relations are read by project through an
// index, not a scan of every project's relations.
func TestListProjectRelationsUsesProjectIndex(t *testing.T) {
	plan := planWithoutSeqScan(t, listProjectRelations, uuid.Must(uuid.NewV7()))
	if !strings.Contains(plan, "item_relations_project_idx") {
		t.Fatalf("plan does not use item_relations_project_idx:\n%s", plan)
	}
}

// Final review M2: a "Ditolak" page reads the declined partial index.
func TestListDeclinedIntakePlanUsesDeclinedIndex(t *testing.T) {
	plan := planWithoutSeqScan(t, listDeclinedIntake, uuid.Must(uuid.NewV7()), nil, nil, int32(51))
	if !strings.Contains(plan, "work_items_declined_idx") {
		t.Fatalf("plan does not use work_items_declined_idx:\n%s", plan)
	}
}

// Final review round 2: the hourly intake reconcile reads only live intake
// requests through their partial index, not every work item.
func TestListIntakeReconcileProjectsUsesIntakeIndex(t *testing.T) {
	plan := planWithoutSeqScan(t, listIntakeReconcileProjects, int32(200))
	if !strings.Contains(plan, "work_items_intake_live_idx") {
		t.Fatalf("plan does not use work_items_intake_live_idx:\n%s", plan)
	}
}

// Final review round 2: the module-membership sweep starts from the
// soft-deleted items' partial index.
func TestDeleteDeletedItemsModuleMembershipsUsesDeletedIndex(t *testing.T) {
	plan := planWithoutSeqScan(t, deleteDeletedItemsModuleMemberships, int32(1000))
	if !strings.Contains(plan, "work_items_deleted_idx") {
		t.Fatalf("plan does not use work_items_deleted_idx:\n%s", plan)
	}
}
