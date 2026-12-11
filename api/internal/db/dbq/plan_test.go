package dbq

import (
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
	plan := testutil.Explain(t, pool, listViewableProjects, uuid.Must(uuid.NewV7()))
	testutil.RequireInlinedVisibility(t, plan)
}

func TestListArchivedViewableProjectsPlanInlinesVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	plan := testutil.Explain(t, pool, listArchivedViewableProjects, uuid.Must(uuid.NewV7()))
	testutil.RequireInlinedVisibility(t, plan)
}
