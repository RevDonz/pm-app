package filter

import (
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"

	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/wib"
)

// Ctx is what Match needs besides the item and the spec.
type Ctx struct {
	// MeID is the user "me" stands for.
	MeID uuid.UUID
	// Today is the current WIB date, e.g. wib.Today(now). Match reads its
	// WIB calendar date, so a WIB midnight in any zone and a DB date column
	// value (midnight UTC) both work.
	Today time.Time
	// CurrentCycleID is the project's running cycle, nil when none runs.
	CurrentCycleID *uuid.UUID
	// Category maps the project's status ids to their category. A status
	// missing from it (deleted) has no category.
	Category map[uuid.UUID]string
}

// Match reports whether item passes s (spec §5.9). It is pure and behaves as
// matches() in web/src/lib/filter.ts; testdata/cases.json pins both.
//
//   - Fields AND together, the values of a field OR. A nil or empty field
//     does not filter. Ids are compared as strings: an id that no longer
//     exists, or any unknown value of a list field, matches nothing.
//   - assignee_ids: "me" is Ctx.MeID, "none" is an item without assignees.
//   - q: trimmed (JavaScript String.prototype.trim whitespace) and lowercased,
//     then a substring of the lowercased key or of the lowercased title.
//     Lowercasing is Go's strings.ToLower, a per-rune simple mapping; the
//     web's toLowerCase uses full Unicode mappings, so the two differ on a
//     few special cases (ruling F19): "İ" (U+0130) is "i" in Go but "i̇"
//     (i + U+0307) in JS, and JS turns a word-final "Σ" into "ς" where Go
//     gives "σ". The shared vectors avoid these; they do not occur in keys.
//   - categories: the category of the item's status in Ctx.Category.
//   - cycle_ids: "current" is Ctx.CurrentCycleID and never matches when no
//     cycle runs; "none" is an item without a cycle.
//   - module_ids: any of the item's modules; "none" is an item without one.
//   - due/start presets: today is Ctx.Today; this_week is Monday–Sunday of
//     Ctx.Today's week; none is no date; overdue (due only) is a due date
//     before today on an item whose status category is not done or
//     cancelled. Ranges are inclusive, one side may be empty, an item without
//     the date never matches. A preset wins over a range. An unknown preset,
//     or a range side that is not a YYYY-MM-DD date, does not filter.
//   - requester: "with" is an item whose requester has an email, "without"
//     the others; any other value does not filter.
//   - intake_states: empty means board items only (not archived, and
//     intake_state null or accepted); otherwise the items whose intake_state
//     is in the list.
func Match(item items.DTO, s Spec, c Ctx) bool {
	f := s.Filters
	if !matchIntake(item, f.IntakeStates) {
		return false
	}
	if len(f.Type) > 0 && !slices.Contains(f.Type, item.Type) {
		return false
	}
	if len(f.Priority) > 0 && !slices.Contains(f.Priority, item.Priority) {
		return false
	}
	if len(f.LabelIDs) > 0 && !anyID(item.LabelIDs, f.LabelIDs) {
		return false
	}
	if len(f.AssigneeIDs) > 0 && !matchAssignees(item.AssigneeIDs, f.AssigneeIDs, c.MeID) {
		return false
	}
	if q := strings.ToLower(jsTrim(f.Q)); q != "" &&
		!strings.Contains(strings.ToLower(item.Key), q) && !strings.Contains(strings.ToLower(item.Title), q) {
		return false
	}
	if len(f.StatusIDs) > 0 && !slices.Contains(f.StatusIDs, item.StatusID.String()) {
		return false
	}
	category := c.Category[item.StatusID]
	if len(f.Categories) > 0 && (category == "" || !slices.Contains(f.Categories, category)) {
		return false
	}
	if len(f.CycleIDs) > 0 && !matchCycle(item.CycleID, f.CycleIDs, c.CurrentCycleID) {
		return false
	}
	if len(f.ModuleIDs) > 0 && !matchModules(item.ModuleIDs, f.ModuleIDs) {
		return false
	}
	today := wib.Format(c.Today)
	// Closed is the shared done/cancelled rule (ruling F7). A status missing
	// from Ctx.Category (deleted) has category "" and so counts as not
	// closed: its overdue item stays overdue (spec: "kategori bukan
	// done/cancelled"; ruling F33).
	closed := projects.IsClosedCategory(category)
	if !matchDate(item.DueDate, f.Due, today, true, closed) {
		return false
	}
	if !matchDate(item.StartDate, f.Start, today, false, closed) {
		return false
	}
	switch f.Requester {
	case RequesterWith:
		if !item.Requester.HasEmail() {
			return false
		}
	case RequesterWithout:
		if item.Requester.HasEmail() {
			return false
		}
	}
	return true
}

func matchIntake(item items.DTO, states []string) bool {
	if len(states) == 0 {
		return item.ArchivedAt == nil && (item.IntakeState == nil || *item.IntakeState == "accepted")
	}
	return item.IntakeState != nil && slices.Contains(states, *item.IntakeState)
}

// anyID reports whether one of have is in want.
func anyID(have []uuid.UUID, want []string) bool {
	for _, id := range have {
		if slices.Contains(want, id.String()) {
			return true
		}
	}
	return false
}

func matchAssignees(have []uuid.UUID, want []string, me uuid.UUID) bool {
	for _, a := range want {
		switch a {
		case None:
			if len(have) == 0 {
				return true
			}
		case AssigneeMe:
			if slices.Contains(have, me) {
				return true
			}
		default:
			if slices.ContainsFunc(have, func(id uuid.UUID) bool { return id.String() == a }) {
				return true
			}
		}
	}
	return false
}

func matchModules(have []uuid.UUID, want []string) bool {
	if len(have) == 0 {
		return slices.Contains(want, None)
	}
	return anyID(have, want)
}

func matchCycle(cycle *uuid.UUID, want []string, current *uuid.UUID) bool {
	for _, w := range want {
		switch w {
		case None:
			if cycle == nil {
				return true
			}
		case CycleCurrent:
			if current != nil && cycle != nil && *cycle == *current {
				return true
			}
		default:
			if cycle != nil && cycle.String() == w {
				return true
			}
		}
	}
	return false
}

// matchDate applies a due (isDue) or start filter to date (YYYY-MM-DD or nil).
// today is the WIB date; closed is whether the item's category is done or
// cancelled (overdue only).
func matchDate(date *string, d *DateFilter, today string, isDue, closed bool) bool {
	if d.empty() {
		return true
	}
	switch d.Preset {
	case "":
		// A range, below.
	case PresetNone:
		return date == nil
	case PresetToday:
		return date != nil && *date == today
	case PresetThisWeek:
		if date == nil {
			return false
		}
		mon, sun := week(today)
		return mon <= *date && *date <= sun
	case PresetOverdue:
		if !isDue {
			return true // not a start preset: does not filter
		}
		return date != nil && *date < today && !closed
	default:
		return true // a preset from a newer version: does not filter
	}
	from, to := d.From, d.To
	if !isDate(from) {
		from = ""
	}
	if !isDate(to) {
		to = ""
	}
	if from == "" && to == "" {
		return true
	}
	if date == nil {
		return false
	}
	return (from == "" || from <= *date) && (to == "" || *date <= to)
}

// week returns the Monday and the Sunday (YYYY-MM-DD) of the week of today.
func week(today string) (mon, sun string) {
	t, err := time.Parse(time.DateOnly, today)
	if err != nil {
		return "", ""
	}
	back := (int(t.Weekday()) + 6) % 7 // days since Monday
	m := t.AddDate(0, 0, -back)
	return m.Format(time.DateOnly), m.AddDate(0, 0, 6).Format(time.DateOnly)
}

// jsTrim trims what JavaScript's String.prototype.trim trims: Unicode
// White_Space and U+FEFF, but not U+0085 (which Go's unicode.IsSpace counts).
func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return r == 0xFEFF || (r != 0x85 && unicode.IsSpace(r))
	})
}
