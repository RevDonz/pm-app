package realtime

import (
	"testing"

	"pmapp/internal/items"
)

// TestSendQueueFitsBulkBursts pins the send queue to the bulk rule (final
// review M4): a per-item bulk of items.BulkThreshold items sends up to
// 2 frames per item plus a few (resync, the operation's own event), and a
// slow tab must survive several such bursts in one project at once (two
// admins, an auto-archive round), with a subscribe replay below the high
// water mark on top of one burst.
func TestSendQueueFitsBulkBursts(t *testing.T) {
	burst := 2*items.BulkThreshold + 3
	if sendQueueSize < 4*burst {
		t.Fatalf("sendQueueSize %d holds fewer than 4 bulk bursts of %d frames", sendQueueSize, burst)
	}
	if backlogHighWater+burst > sendQueueSize {
		t.Fatalf("a replay at the high water mark (%d) plus one burst (%d) overflows the queue (%d)", backlogHighWater, burst, sendQueueSize)
	}
}
