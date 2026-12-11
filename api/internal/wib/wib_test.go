package wib_test

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/wib"
)

func utc(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

func TestTodayCrossesAtWIBMidnight(t *testing.T) {
	assert.Equal(t, "2026-12-14", wib.Format(wib.Today(utc("2026-12-14T16:59:59Z"))))
	assert.Equal(t, "2026-12-15", wib.Format(wib.Today(utc("2026-12-14T17:00:00Z"))))

	today := wib.Today(utc("2026-12-14T17:00:00Z"))
	assert.Equal(t, wib.Loc, today.Location())
	assert.True(t, today.Equal(utc("2026-12-14T17:00:00Z")), "00:00 WIB of 15 Dec")
	assert.True(t, wib.Today(utc("2026-12-14T16:59:59Z")).Equal(utc("2026-12-13T17:00:00Z")))
}

func TestDayStartIsSeventeenUTC(t *testing.T) {
	// The date's Y-M-D counts, whatever its zone: a DB date column comes back
	// as midnight UTC, a WIB time near midnight keeps its WIB date.
	want := utc("2026-12-14T17:00:00Z")
	assert.True(t, wib.DayStart(time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)).Equal(want))
	assert.True(t, wib.DayStart(time.Date(2026, 12, 15, 23, 59, 0, 0, wib.Loc)).Equal(want))
	assert.Equal(t, wib.Loc, wib.DayStart(want).Location())
}

func TestFormatAndParseRoundTrip(t *testing.T) {
	assert.Equal(t, "2026-12-15", wib.Format(utc("2026-12-14T17:00:00Z")))
	assert.Equal(t, "2026-12-14", wib.Format(utc("2026-12-14T16:59:59Z")))
	d, err := wib.Parse("2026-12-15")
	require.NoError(t, err)
	assert.True(t, d.Equal(utc("2026-12-14T17:00:00Z")), "Parse gives 00:00 WIB")
	assert.Equal(t, wib.Loc, d.Location())
	assert.Equal(t, "2026-12-15", wib.Format(d))
	for _, bad := range []string{"", "2026-13-01", "2026-02-30", "15-12-2026", "2026-12-15T00:00:00Z", " 2026-12-15"} {
		_, err := wib.Parse(bad)
		assert.Error(t, err, bad)
	}
}

func TestLocIsJakartaWithoutDST(t *testing.T) {
	assert.Equal(t, "Asia/Jakarta", wib.Loc.String())
	for _, m := range []time.Month{time.January, time.July} {
		_, off := time.Date(2026, m, 1, 0, 0, 0, 0, wib.Loc).Zone()
		assert.Equal(t, 7*3600, off)
	}
}
