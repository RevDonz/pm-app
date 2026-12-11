package filter

import (
	"context"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
)

var (
	types        = []string{"task", "bug", "feature"}
	priorities   = []string{"none", "low", "medium", "high", "urgent"}
	categories   = []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"}
	intakeStates = []string{"pending", "snoozed", "declined"}
	duePresets   = []string{PresetOverdue, PresetToday, PresetThisWeek, PresetNone}
	startPresets = []string{PresetToday, PresetThisWeek, PresetNone}
)

// check is Parse's value check (the JSON shape is already known).
func check(s Spec) error {
	if s.V != Version {
		return fmt.Errorf("%w: version %d", ErrInvalid, s.V)
	}
	f := s.Filters
	lists := map[string][]string{
		"assignee_ids": f.AssigneeIDs, "label_ids": f.LabelIDs, "type": f.Type, "priority": f.Priority,
		"status_ids": f.StatusIDs, "categories": f.Categories, "cycle_ids": f.CycleIDs, "module_ids": f.ModuleIDs,
		"intake_states": f.IntakeStates,
	}
	for field, l := range lists {
		if len(l) > MaxList {
			return fmt.Errorf("%w: %s has %d entries, at most %d", ErrInvalid, field, len(l), MaxList)
		}
	}
	if n := utf8.RuneCountInString(f.Q); n > MaxQ {
		return fmt.Errorf("%w: q has %d characters, at most %d", ErrInvalid, n, MaxQ)
	}
	if err := idList("assignee_ids", f.AssigneeIDs, AssigneeMe, None); err != nil {
		return err
	}
	if err := idList("label_ids", f.LabelIDs); err != nil {
		return err
	}
	if err := idList("status_ids", f.StatusIDs); err != nil {
		return err
	}
	if err := idList("cycle_ids", f.CycleIDs, CycleCurrent, None); err != nil {
		return err
	}
	if err := idList("module_ids", f.ModuleIDs, None); err != nil {
		return err
	}
	if err := enumList("type", f.Type, types); err != nil {
		return err
	}
	if err := enumList("priority", f.Priority, priorities); err != nil {
		return err
	}
	if err := enumList("categories", f.Categories, categories); err != nil {
		return err
	}
	if err := enumList("intake_states", f.IntakeStates, intakeStates); err != nil {
		return err
	}
	if err := dateFilter("due", f.Due, duePresets); err != nil {
		return err
	}
	if err := dateFilter("start", f.Start, startPresets); err != nil {
		return err
	}
	switch f.Requester {
	case "", RequesterWith, RequesterWithout:
	default:
		return fmt.Errorf("%w: requester %q", ErrInvalid, f.Requester)
	}
	return nil
}

// isUUID reports whether s is a uuid in canonical form (lowercase, hyphens,
// no braces or urn prefix): the form the snapshot sends, so the web and Match
// can compare ids as strings.
func isUUID(s string) bool {
	u, err := uuid.Parse(s)
	return err == nil && u.String() == s
}

func idList(field string, ids []string, words ...string) error {
	_, err := uuids(field, ids, words...)
	return err
}

func enumList(field string, values, allowed []string) error {
	for _, v := range values {
		if !slices.Contains(allowed, v) {
			return fmt.Errorf("%w: %s value %q", ErrInvalid, field, v)
		}
	}
	return nil
}

// isDate reports whether s is a real YYYY-MM-DD date.
func isDate(s string) bool {
	t, err := time.Parse(time.DateOnly, s)
	return err == nil && t.Format(time.DateOnly) == s
}

func dateFilter(field string, d *DateFilter, presets []string) error {
	if d.empty() {
		return nil
	}
	if d.Preset != "" {
		if d.From != "" || d.To != "" {
			return fmt.Errorf("%w: %s has a preset and a range", ErrInvalid, field)
		}
		if !slices.Contains(presets, d.Preset) {
			return fmt.Errorf("%w: %s preset %q", ErrInvalid, field, d.Preset)
		}
		return nil
	}
	for _, v := range []string{d.From, d.To} {
		if v != "" && !isDate(v) {
			return fmt.Errorf("%w: %s date %q", ErrInvalid, field, v)
		}
	}
	if d.From != "" && d.To != "" && d.From > d.To {
		return fmt.Errorf("%w: %s from %s is after to %s", ErrInvalid, field, d.From, d.To)
	}
	return nil
}

// uuids parses the uuid entries of ids, skipping the special words; a value
// that is neither is ErrInvalid (a spec from Decode may hold one).
func uuids(field string, ids []string, words ...string) ([]uuid.UUID, error) {
	var out []uuid.UUID
	for _, s := range ids {
		if slices.Contains(words, s) {
			continue
		}
		if !isUUID(s) {
			return nil, fmt.Errorf("%w: %s value %q", ErrInvalid, field, s)
		}
		u := uuid.MustParse(s)
		if !slices.Contains(out, u) {
			out = append(out, u)
		}
	}
	return out, nil
}

// Validate checks, when a spec is saved, that its ids exist: labels,
// statuses, cycles and modules in projectID, assignees as active users (any
// active user may be assigned in a public project). A missing id is
// ErrInvalid; a database failure is returned as is. q may be a pool or a
// transaction.
func Validate(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, s Spec) error {
	f := s.Filters

	labels, err := uuids("label_ids", f.LabelIDs)
	if err != nil {
		return err
	}
	if len(labels) > 0 {
		rows, err := q.LabelsInProject(ctx, dbq.LabelsInProjectParams{ProjectID: projectID, LabelIds: labels})
		if err != nil {
			return fmt.Errorf("filter: labels: %w", err)
		}
		if len(rows) != len(labels) {
			return fmt.Errorf("%w: a label is not in the project", ErrInvalid)
		}
	}

	modules, err := uuids("module_ids", f.ModuleIDs, None)
	if err != nil {
		return err
	}
	if len(modules) > 0 {
		rows, err := q.ModulesInProject(ctx, dbq.ModulesInProjectParams{ProjectID: projectID, ModuleIds: modules})
		if err != nil {
			return fmt.Errorf("filter: modules: %w", err)
		}
		if len(rows) != len(modules) {
			return fmt.Errorf("%w: a module is not in the project", ErrInvalid)
		}
	}

	statuses, err := uuids("status_ids", f.StatusIDs)
	if err != nil {
		return err
	}
	if len(statuses) > 0 {
		rows, err := q.ListStatuses(ctx, projectID)
		if err != nil {
			return fmt.Errorf("filter: statuses: %w", err)
		}
		for _, id := range statuses {
			if !slices.ContainsFunc(rows, func(r dbq.ListStatusesRow) bool { return r.ID == id }) {
				return fmt.Errorf("%w: status %s is not in the project", ErrInvalid, id)
			}
		}
	}

	cycles, err := uuids("cycle_ids", f.CycleIDs, CycleCurrent, None)
	if err != nil {
		return err
	}
	if len(cycles) > 0 {
		rows, err := q.ListProjectCycles(ctx, projectID)
		if err != nil {
			return fmt.Errorf("filter: cycles: %w", err)
		}
		for _, id := range cycles {
			if !slices.ContainsFunc(rows, func(r dbq.ListProjectCyclesRow) bool { return r.ID == id }) {
				return fmt.Errorf("%w: cycle %s is not in the project", ErrInvalid, id)
			}
		}
	}

	users, err := uuids("assignee_ids", f.AssigneeIDs, AssigneeMe, None)
	if err != nil {
		return err
	}
	if len(users) > 0 {
		active, err := q.ActiveUserIDsIn(ctx, users)
		if err != nil {
			return fmt.Errorf("filter: users: %w", err)
		}
		if len(active) != len(users) {
			return fmt.Errorf("%w: an assignee is not an active user", ErrInvalid)
		}
	}
	return nil
}
