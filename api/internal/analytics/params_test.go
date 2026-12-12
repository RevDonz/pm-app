package analytics

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/httpx"
	"pmapp/internal/wib"
)

func TestParseRange(t *testing.T) {
	now := time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC) // 10.00 WIB
	parse := func(kv ...string) (Range, *httpx.Error) {
		q := url.Values{}
		for i := 0; i+1 < len(kv); i += 2 {
			q.Set(kv[i], kv[i+1])
		}
		return ParseRange(q, now)
	}
	ok := func(from, to, bucket string, kv ...string) {
		t.Helper()
		r, e := parse(kv...)
		require.Nil(t, e, "%v", kv)
		assert.Equal(t, from, wib.Format(r.From), "from %v", kv)
		assert.Equal(t, to, wib.Format(r.To), "to %v", kv)
		assert.Equal(t, bucket, r.Bucket, "bucket %v", kv)
		assert.Equal(t, wib.Loc, r.From.Location())
		assert.Equal(t, 0, r.From.Hour()+r.From.Minute()+r.From.Second()+r.From.Nanosecond(), "00:00 WIB")
		assert.Equal(t, 0, r.To.Hour()+r.To.Minute()+r.To.Second()+r.To.Nanosecond(), "00:00 WIB")
	}
	bad := func(kv ...string) {
		t.Helper()
		_, e := parse(kv...)
		require.NotNil(t, e, "%v", kv)
		assert.Equal(t, http.StatusUnprocessableEntity, e.Status, "%v", kv)
		assert.Equal(t, "invalid_range", e.Code, "%v", kv)
		assert.Equal(t, "Rentang maksimal 366 hari.", e.Message, "%v", kv)
	}

	// R9 defaults: to = today WIB, from = to - 89 (90 days), week (> 31 days).
	ok("2026-09-14", "2026-12-12", "week")
	// Today is the WIB date: 2026-12-12T17:00Z is already 13 Dec in WIB.
	r, e := ParseRange(url.Values{}, time.Date(2026, 12, 12, 17, 0, 0, 0, time.UTC))
	require.Nil(t, e)
	assert.Equal(t, "2026-12-13", wib.Format(r.To))
	// Only one end given: the other is its default.
	ok("2026-09-14", "2026-12-12", "week", "from", "2026-09-14")
	ok("2026-09-03", "2026-12-01", "week", "to", "2026-12-01")

	ok("2026-01-01", "2026-12-31", "week", "from", "2026-01-01", "to", "2026-12-31") // 365 days
	ok("2025-12-31", "2026-12-31", "week", "from", "2025-12-31", "to", "2026-12-31") // 366 days
	bad("from", "2025-12-30", "to", "2026-12-31")                                    // 367 days
	bad("from", "2026-12-12", "to", "2026-12-11")                                    // from > to
	ok("2026-12-12", "2026-12-12", "day", "from", "2026-12-12", "to", "2026-12-12")  // one day
	bad("from", "2026-13-01", "to", "2026-12-31")
	bad("from", "2026-02-30", "to", "2026-12-31")
	bad("from", "2026-1-01", "to", "2026-12-31")
	bad("to", "kemarin")
	bad("from", "2026-12-01T00:00:00Z")

	ok("2026-12-01", "2026-12-31", "day", "from", "2026-12-01", "to", "2026-12-31")  // 31 days
	ok("2026-11-30", "2026-12-31", "week", "from", "2026-11-30", "to", "2026-12-31") // 32 days
	ok("2026-09-14", "2026-12-12", "day", "bucket", "day")
	ok("2026-12-01", "2026-12-31", "week", "from", "2026-12-01", "to", "2026-12-31", "bucket", "week")
	bad("bucket", "hour")
	bad("bucket", "Week")
}

func TestRangeEndIsExclusiveNextDay(t *testing.T) {
	r, e := ParseRange(url.Values{"from": {"2026-12-01"}, "to": {"2026-12-10"}}, time.Now())
	require.Nil(t, e)
	assert.Equal(t, time.Date(2026, 11, 30, 17, 0, 0, 0, time.UTC), r.From.UTC())
	assert.Equal(t, time.Date(2026, 12, 10, 17, 0, 0, 0, time.UTC), r.End().UTC())
	assert.Equal(t, 10, r.Days())
}

func TestBucketsUseWIBDays(t *testing.T) {
	week := Range{From: mustDay(t, "2026-12-02"), To: mustDay(t, "2026-12-12"), Bucket: "week"}
	bs := Buckets(week)
	require.Len(t, bs, 2)
	assert.Equal(t, "2026-11-30", bs[0].StartDate, "R8: a week bucket starts on its Monday even before from")
	assert.Equal(t, "2026-12-07", bs[1].StartDate)
	for _, b := range bs {
		assert.Equal(t, time.Monday, b.Start.Weekday())
		assert.Equal(t, b.StartDate, wib.Format(b.Start))
	}
	at := func(s string) time.Time {
		t.Helper()
		v, err := time.Parse(time.RFC3339, s)
		require.NoError(t, err)
		return v
	}
	assert.Equal(t, 0, BucketIndex(week, at("2026-12-06T16:59:59Z")), "Sun 23:59:59 WIB")
	assert.Equal(t, 1, BucketIndex(week, at("2026-12-06T17:00:00Z")), "Mon 00:00 WIB")
	assert.Equal(t, 0, BucketIndex(week, at("2026-12-01T17:00:00Z")), "from (2 Dec WIB) is counted")
	assert.Equal(t, -1, BucketIndex(week, at("2026-12-01T16:59:59Z")), "1 Dec WIB is before from: not counted (R8)")
	assert.Equal(t, 1, BucketIndex(week, at("2026-12-12T16:59:59Z")), "to is counted")
	assert.Equal(t, -1, BucketIndex(week, at("2026-12-12T17:00:00Z")), "13 Dec WIB is after to")

	day := Range{From: mustDay(t, "2026-12-05"), To: mustDay(t, "2026-12-07"), Bucket: "day"}
	bs = Buckets(day)
	require.Len(t, bs, 3)
	assert.Equal(t, []string{"2026-12-05", "2026-12-06", "2026-12-07"}, []string{bs[0].StartDate, bs[1].StartDate, bs[2].StartDate})
	assert.Equal(t, -1, BucketIndex(day, at("2026-12-04T16:59:59Z")))
	assert.Equal(t, 0, BucketIndex(day, at("2026-12-04T17:00:00Z")))
	assert.Equal(t, 0, BucketIndex(day, at("2026-12-05T16:59:59Z")))
	assert.Equal(t, 1, BucketIndex(day, at("2026-12-05T17:00:00Z")), "day buckets switch at 17:00Z")
	assert.Equal(t, 2, BucketIndex(day, at("2026-12-07T16:59:59Z")))
	assert.Equal(t, -1, BucketIndex(day, at("2026-12-07T17:00:00Z")))

	// A Monday from: no partial first week; a whole year has 53 week buckets
	// at most and one day bucket per day.
	mon := Range{From: mustDay(t, "2026-11-30"), To: mustDay(t, "2026-12-06"), Bucket: "week"}
	require.Len(t, Buckets(mon), 1)
	assert.Equal(t, "2026-11-30", Buckets(mon)[0].StartDate)
	year := Range{From: mustDay(t, "2025-12-31"), To: mustDay(t, "2026-12-31"), Bucket: "day"}
	assert.Len(t, Buckets(year), 366)
	year.Bucket = "week"
	assert.Len(t, Buckets(year), 53)
	assert.Equal(t, 52, BucketIndex(year, at("2026-12-31T00:00:00Z")))
}

func mustDay(t *testing.T, s string) time.Time {
	t.Helper()
	d, err := wib.Parse(s)
	require.NoError(t, err)
	return d
}
