package notify

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"

	"pmapp/internal/db/dbq"
)

// A row with no live target cannot come out of ListNotifications today (its
// WHERE, the FKs and notifications_target_check rule it out); if the query
// ever drifts, the row is skipped instead of served with an empty target.
func TestNotificationFromRowSkipsRowWithoutTarget(t *testing.T) {
	id, num, title := uuid.Must(uuid.NewV7()), int32(7), "Judul"
	_, ok := notificationFromRow(dbq.ListNotificationsRow{ID: id, ProjectKey: "BIL", ItemID: &id})
	assert.False(t, ok, "item id without number/title")
	_, ok = notificationFromRow(dbq.ListNotificationsRow{ID: id, ProjectKey: "BIL"})
	assert.False(t, ok, "no target at all")

	o, ok := notificationFromRow(dbq.ListNotificationsRow{ID: id, ProjectKey: "BIL", ItemID: &id, ItemNumber: &num, ItemTitle: &title})
	assert.True(t, ok)
	assert.Equal(t, TargetItem, o.Target)
	assert.Equal(t, "BIL-7", o.ItemKey)
	o, ok = notificationFromRow(dbq.ListNotificationsRow{ID: id, ProjectKey: "BIL", PageID: &id, PageTitle: &title})
	assert.True(t, ok)
	assert.Equal(t, TargetPage, o.Target)
	assert.Equal(t, "", o.ItemID)
}
