// Package filter is the Board/List filter format v1, extended for Fase 2
// (spec §5.9), and its evaluator. The web evaluates the same spec in
// web/src/lib/filter.ts; both pass the shared vectors in
// testdata/cases.json, so the two never drift apart.
//
// The format stays "v":1 because no v1 field changed its meaning: every new
// field is optional and an absent or empty field does not filter. Fields AND
// together; the values inside one field OR.
//
// Parse is strict and used where a spec is stored (saved views); Decode is
// lenient and used where a stored spec is evaluated, so a spec written by a
// newer version is still safe, only filtered less.
package filter

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"pmapp/internal/httpx"
)

// Version is the only filter format version.
const Version = 1

// Special values inside the id lists.
const (
	AssigneeMe   = "me"      // assignee_ids: the signed-in user (Ctx.MeID)
	None         = "none"    // assignee_ids, cycle_ids, module_ids: the item has none
	CycleCurrent = "current" // cycle_ids: the running cycle (Ctx.CurrentCycleID)
)

// Date presets. Overdue is valid for due only.
const (
	PresetOverdue  = "overdue"
	PresetToday    = "today"
	PresetThisWeek = "this_week"
	PresetNone     = "none"
)

// Requester values.
const (
	RequesterWith    = "with"    // the item has a requester email
	RequesterWithout = "without" // it has none (no requester, or a name only)
)

// ErrInvalid is wrapped by every Parse, Decode and Validate rejection of the
// spec itself; handlers answer it with ErrInvalidFilter().
var ErrInvalid = errors.New("filter: invalid")

// ErrInvalidFilter is the HTTP form of ErrInvalid: 422 invalid_filter.
func ErrInvalidFilter() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_filter", Message: "Filter tidak valid."}
}

// Spec is a stored or URL filter: {"v":1,"filters":{…}}.
type Spec struct {
	V       int     `json:"v"`
	Filters Filters `json:"filters"`
}

// Filters holds the fields of spec §5.9. A nil/empty field does not filter.
// Ids are kept as the strings the client sent (the web compares strings too);
// Parse only lets canonical lowercase uuids through.
type Filters struct {
	// v1 (Fase 1.1), unchanged.
	AssigneeIDs []string `json:"assignee_ids"` // user uuid | "me" | "none"
	LabelIDs    []string `json:"label_ids"`    // label uuid
	Type        []string `json:"type"`         // task | bug | feature
	Priority    []string `json:"priority"`     // none | low | medium | high | urgent
	Q           string   `json:"q"`            // trimmed, case-insensitive substring of key or title
	// Fase 2.
	StatusIDs    []string    `json:"status_ids"`    // status uuid
	Categories   []string    `json:"categories"`    // status category
	CycleIDs     []string    `json:"cycle_ids"`     // cycle uuid | "current" | "none"
	ModuleIDs    []string    `json:"module_ids"`    // module uuid | "none"
	Due          *DateFilter `json:"due"`           // preset overdue|today|this_week|none, or a range
	Start        *DateFilter `json:"start"`         // preset today|this_week|none, or a range
	Requester    string      `json:"requester"`     // "" | with | without
	IntakeStates []string    `json:"intake_states"` // pending | snoozed | declined; empty = board items only
}

// DateFilter is either a Preset or a From/To range of WIB dates
// (YYYY-MM-DD), inclusive, where one side may be empty. All three empty does
// not filter.
type DateFilter struct {
	Preset string `json:"preset,omitempty"`
	From   string `json:"from,omitempty"`
	To     string `json:"to,omitempty"`
}

func (d *DateFilter) empty() bool { return d == nil || (d.Preset == "" && d.From == "" && d.To == "") }

// MarshalJSON writes the canonical form: the five v1 keys always (lists as
// [], never null, as the Fase 1.1 web expects), the Fase 2 keys only when
// they filter.
func (f Filters) MarshalJSON() ([]byte, error) {
	type wire struct {
		AssigneeIDs  []string    `json:"assignee_ids"`
		LabelIDs     []string    `json:"label_ids"`
		Type         []string    `json:"type"`
		Priority     []string    `json:"priority"`
		Q            string      `json:"q"`
		StatusIDs    []string    `json:"status_ids,omitempty"`
		Categories   []string    `json:"categories,omitempty"`
		CycleIDs     []string    `json:"cycle_ids,omitempty"`
		ModuleIDs    []string    `json:"module_ids,omitempty"`
		Due          *DateFilter `json:"due,omitempty"`
		Start        *DateFilter `json:"start,omitempty"`
		Requester    string      `json:"requester,omitempty"`
		IntakeStates []string    `json:"intake_states,omitempty"`
	}
	list := func(s []string) []string {
		if s == nil {
			return []string{}
		}
		return s
	}
	date := func(d *DateFilter) *DateFilter {
		if d.empty() {
			return nil
		}
		return d
	}
	return json.Marshal(wire{
		AssigneeIDs: list(f.AssigneeIDs), LabelIDs: list(f.LabelIDs), Type: list(f.Type), Priority: list(f.Priority), Q: f.Q,
		StatusIDs: f.StatusIDs, Categories: f.Categories, CycleIDs: f.CycleIDs, ModuleIDs: f.ModuleIDs,
		Due: date(f.Due), Start: date(f.Start), Requester: f.Requester, IntakeStates: f.IntakeStates,
	})
}

// Parse reads a spec strictly, for storing it: unknown fields, a version
// other than 1, unknown values (type, priority, category, preset, requester,
// intake state), ids that are not canonical lowercase uuids (besides the
// special words of their field), malformed dates, a preset together with a
// range and a range whose from is after its to are rejected with ErrInvalid.
func Parse(raw []byte) (Spec, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var s Spec
	if err := dec.Decode(&s); err != nil {
		return Spec{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Spec{}, fmt.Errorf("%w: trailing data", ErrInvalid)
	}
	if err := check(s); err != nil {
		return Spec{}, err
	}
	return s, nil
}

// Decode reads a spec leniently, for evaluating it: unknown fields are
// ignored and unknown values are kept (Match lets them match nothing, or not
// filter for presets and requester). It still rejects what cannot be read:
// malformed JSON, a field of the wrong JSON type, and a version other than 1
// (whose fields could mean something else).
func Decode(raw []byte) (Spec, error) {
	var s Spec
	if err := json.Unmarshal(raw, &s); err != nil {
		return Spec{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if s.V != Version {
		return Spec{}, fmt.Errorf("%w: version %d", ErrInvalid, s.V)
	}
	return s, nil
}
