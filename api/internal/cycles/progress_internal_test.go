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
