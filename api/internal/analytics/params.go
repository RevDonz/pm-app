package analytics

import (
	"net/http"
	"net/url"
	"time"

	"pmapp/internal/httpx"
	"pmapp/internal/wib"
)

const (
	// MaxRangeDays is the longest range a request may ask for (G55).
	MaxRangeDays = 366
	// defaultRangeDays is the default range, today included (R9).
	defaultRangeDays = 90
	// maxDayBucketDays is the longest range whose default bucket is a day (§5.5).
	maxDayBucketDays = 31
)

// Bucket sizes.
const (
	BucketDay  = "day"
	BucketWeek = "week"
)

// Range is an analytics date range: From and To are 00:00 WIB of the first
// and the last day, both included; Bucket is "day" or "week".
type Range struct {
	From, To time.Time
	Bucket   string
}

// End is the exclusive end instant of r: 00:00 WIB of the day after To.
func (r Range) End() time.Time { return r.To.AddDate(0, 0, 1) }

// Days is the number of days of r, both ends included.
func (r Range) Days() int { return dayNumber(r.To) - dayNumber(r.From) + 1 }

// RangeOut is the "range" object of an analytics response.
type RangeOut struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Bucket string `json:"bucket"`
}

// Out returns r as the response's "range".
func (r Range) Out() RangeOut {
	return RangeOut{From: wib.Format(r.From), To: wib.Format(r.To), Bucket: r.Bucket}
}

// ErrInvalidRange is 422 invalid_range, for every bad from, to or bucket.
func ErrInvalidRange() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_range", Message: "Rentang maksimal 366 hari."}
}

// ParseRange reads from, to (YYYY-MM-DD, WIB dates) and bucket from q.
// Defaults (R9): to = today in WIB at now, from = to - 89 days; bucket = week
// when the range is longer than 31 days, else day. A bad date, from after to,
// a range over 366 days or a bucket other than day/week is 422 invalid_range.
func ParseRange(q url.Values, now time.Time) (Range, *httpx.Error) {
	to := wib.Today(now)
	if s := q.Get("to"); s != "" {
		d, err := wib.Parse(s)
		if err != nil {
			return Range{}, ErrInvalidRange()
		}
		to = d
	}
	from := to.AddDate(0, 0, -(defaultRangeDays - 1))
	if s := q.Get("from"); s != "" {
		d, err := wib.Parse(s)
		if err != nil {
			return Range{}, ErrInvalidRange()
		}
		from = d
	}
	r := Range{From: from, To: to}
	if from.After(to) || r.Days() > MaxRangeDays {
		return Range{}, ErrInvalidRange()
	}
	switch b := q.Get("bucket"); b {
	case "":
		r.Bucket = BucketDay
		if r.Days() > maxDayBucketDays {
			r.Bucket = BucketWeek
		}
	case BucketDay, BucketWeek:
		r.Bucket = b
	default:
		return Range{}, ErrInvalidRange()
	}
	return r, nil
}

// Bucket is one bar of a series: Start is 00:00 WIB of its first day (a
// Monday for week buckets), StartDate the same as YYYY-MM-DD.
type Bucket struct {
	Start     time.Time
	StartDate string
}

// Buckets lists r's buckets in order (R8): one per WIB day, or one per
// Monday-Sunday week starting on the Monday on or before From; the first and
// last week may be partial, and only days in [From, To] count into them.
func Buckets(r Range) []Bucket {
	step, d := 1, r.From
	if r.Bucket == BucketWeek {
		step, d = 7, monday(r.From)
	}
	var out []Bucket
	for ; !d.After(r.To); d = d.AddDate(0, 0, step) {
		out = append(out, Bucket{Start: d, StartDate: wib.Format(d)})
	}
	return out
}

// BucketIndex returns the index in Buckets(r) of the bucket holding instant t
// (by its WIB date), or -1 when t's WIB date is outside [From, To].
func BucketIndex(r Range, t time.Time) int {
	day := dayNumber(wib.Today(t))
	if day < dayNumber(r.From) || day > dayNumber(r.To) {
		return -1
	}
	if r.Bucket == BucketWeek {
		return (day - dayNumber(monday(r.From))) / 7
	}
	return day - dayNumber(r.From)
}

// monday returns the Monday on or before d (00:00 WIB).
func monday(d time.Time) time.Time {
	return d.AddDate(0, 0, -((int(d.Weekday()) + 6) % 7))
}

// dayNumber numbers d's calendar date (as written in d's zone) by days since
// 1970-01-01, so date differences never depend on the zone's offsets.
func dayNumber(d time.Time) int {
	y, m, day := d.Date()
	return int(time.Date(y, m, day, 0, 0, 0, 0, time.UTC).Unix() / 86400)
}
