// Package wib computes calendar dates in Western Indonesia Time (WIB,
// Asia/Jakarta, UTC+7, no DST). Every "today", overdue, unsnooze,
// auto-archive, cycle-state and burndown decision uses it: the DB session zone
// is UTC, so SQL current_date would switch days at 07:00 WIB. Queries take the
// date or instant computed here as a parameter instead.
package wib

import (
	"fmt"
	"time"
	_ "time/tzdata" // the api image may ship without a zoneinfo database
)

// Loc is Asia/Jakarta.
var Loc = mustLoad("Asia/Jakarta")

func mustLoad(name string) *time.Location {
	l, err := time.LoadLocation(name)
	if err != nil {
		panic(fmt.Sprintf("wib: load %s: %v", name, err))
	}
	return l
}

// Today returns 00:00 WIB of now's WIB date, in Loc.
func Today(now time.Time) time.Time {
	y, m, d := now.In(Loc).Date()
	return time.Date(y, m, d, 0, 0, 0, 0, Loc)
}

// DayStart returns the instant of 00:00 WIB on date's year, month and day as
// written in date's own zone (a DB date column reads back as midnight UTC,
// whose Y-M-D is the date meant), in Loc. For an instant use Today(t);
// DayStart is only for date column values.
func DayStart(date time.Time) time.Time {
	y, m, d := date.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, Loc)
}

// Format returns t's WIB date as YYYY-MM-DD.
func Format(t time.Time) string {
	return t.In(Loc).Format(time.DateOnly)
}

// Parse reads a YYYY-MM-DD date and returns 00:00 WIB of it, in Loc.
func Parse(s string) (time.Time, error) {
	t, err := time.ParseInLocation(time.DateOnly, s, Loc)
	if err != nil {
		return time.Time{}, fmt.Errorf("wib: parse %q: %w", s, err)
	}
	return t, nil
}
