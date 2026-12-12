package cycles

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
)

// split hands each cycle the rows of its own candidates only; an item that
// moved between two cycles is a candidate of both.
func TestSplitGivesEachCycleItsCandidates(t *testing.T) {
	c1, c2 := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	a, b, m := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	at := time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC)
	row := func(item uuid.UUID, c *uuid.UUID) ScopeRow {
		return ScopeRow{ID: uuid.Must(uuid.NewV7()), ItemID: item, CycleID: c, At: at}
	}
	h := history{
		scope: []ScopeRow{row(a, &c1), row(b, &c2), row(m, &c1), row(m, &c2), row(m, nil)},
		status: []StatusRow{
			{ID: uuid.Must(uuid.NewV7()), ItemID: a, Category: "done", At: at},
			{ID: uuid.Must(uuid.NewV7()), ItemID: b, Category: "started", At: at},
		},
		deleted: map[uuid.UUID]time.Time{b: at},
	}
	parts := h.split()
	assert.Len(t, parts, 2)
	items := func(rows []ScopeRow) map[uuid.UUID]int {
		out := map[uuid.UUID]int{}
		for _, r := range rows {
			out[r.ItemID]++
		}
		return out
	}
	assert.Equal(t, map[uuid.UUID]int{a: 1, m: 3}, items(parts[c1].scope))
	assert.Equal(t, map[uuid.UUID]int{b: 1, m: 3}, items(parts[c2].scope))
	assert.Len(t, parts[c1].status, 1)
	assert.Empty(t, parts[c1].deleted)
	assert.Equal(t, map[uuid.UUID]time.Time{b: at}, parts[c2].deleted)
}

// Velocity entries share the progress key (id, version) but not its map; a
// nil cache never holds anything; a full map starts over.
func TestProgressCacheVelocityEntries(t *testing.T) {
	var none *ProgressCache
	none.putVelocity(Cycle{ID: uuid.Must(uuid.NewV7())}, VelocityParts{CompletedCount: 1})
	_, ok := none.getVelocity(Cycle{})
	assert.False(t, ok)

	c := &ProgressCache{}
	cy := Cycle{ID: uuid.Must(uuid.NewV7()), Version: 1}
	want := VelocityParts{CommittedCount: 4, CommittedPoints: 9, CompletedCount: 3, CompletedPoints: 7, AnyPoints: true}
	c.putVelocity(cy, want)
	got, ok := c.getVelocity(cy)
	assert.True(t, ok)
	assert.Equal(t, want, got)
	_, ok = c.get(cy)
	assert.False(t, ok, "a velocity entry is not a progress entry")
	bumped := cy
	bumped.Version = 2
	_, ok = c.getVelocity(bumped)
	assert.False(t, ok, "a new version is a new key")

	for len(c.vel) < maxCachedProgress {
		c.putVelocity(Cycle{ID: uuid.Must(uuid.NewV7())}, VelocityParts{})
	}
	c.putVelocity(bumped, want)
	assert.Len(t, c.vel, 1, "a full map starts over")
	_, ok = c.getVelocity(cy)
	assert.False(t, ok)
}
