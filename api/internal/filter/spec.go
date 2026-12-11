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
	"slices"

	"pmapp/internal/httpx"
)

// Version is the only filter format version.
const Version = 1

// Size caps of Parse (ruling F33): saved views are stored and evaluated on
// the server, so a spec stays small.
const (
	MaxList = 100 // entries per list field
	MaxQ    = 200 // characters (Unicode code points) of q
)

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

// Parse reads a spec strictly, for storing it: keys that are not exactly a
// known field (encoding/json would match "Type" or "FILTERS" case-insensitively)
// or that appear twice, a version other than 1, unknown values (type,
// priority, category, preset, requester, intake state), ids that are not
// canonical lowercase uuids (besides the special words of their field),
// malformed dates, a preset together with a range, a range whose from is
// after its to, a list of more than MaxList entries and a q of more than MaxQ
// characters (ruling F33) are rejected with ErrInvalid.
//
// Callers store json.Marshal of the returned Spec (the canonical form of
// Filters.MarshalJSON), never the raw body.
func Parse(raw []byte) (Spec, error) {
	if err := exactKeys(raw); err != nil {
		return Spec{}, err
	}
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

var (
	specKeys    = []string{"v", "filters"}
	filtersKeys = []string{"assignee_ids", "label_ids", "type", "priority", "q", "status_ids", "categories",
		"cycle_ids", "module_ids", "due", "start", "requester", "intake_states"}
	dateKeys = []string{"preset", "from", "to"}
)

// exactKeys checks the object keys of raw at every level (spec, filters, due,
// start) against the known field names, case-sensitively, once each.
func exactKeys(raw []byte) error {
	top, err := object(raw, specKeys, false)
	if err != nil {
		return err
	}
	filters, err := object(top["filters"], filtersKeys, true)
	if err != nil {
		return err
	}
	for _, k := range []string{"due", "start"} {
		if _, err := object(filters[k], dateKeys, true); err != nil {
			return err
		}
	}
	return nil
}

// object reads raw as one JSON object whose keys are all in allowed and
// unique, and returns its values by key. A missing value (nil) or null is an
// empty object when nullOK.
func object(raw json.RawMessage, allowed []string, nullOK bool) (map[string]json.RawMessage, error) {
	if nullOK && (raw == nil || string(bytes.TrimSpace(raw)) == "null") {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, fmt.Errorf("%w: not an object", ErrInvalid)
	}
	out := map[string]json.RawMessage{}
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		key, _ := t.(string)
		if !slices.Contains(allowed, key) {
			return nil, fmt.Errorf("%w: unknown field %q", ErrInvalid, key)
		}
		if _, dup := out[key]; dup {
			return nil, fmt.Errorf("%w: duplicate field %q", ErrInvalid, key)
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		out[key] = v
	}
	return out, nil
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
