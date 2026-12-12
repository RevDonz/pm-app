package csvimport

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// Mapping is the "mapping" part of POST /import/{jira|linear} (spec
// §5.10.1). Status names and person keys are the preview's.
type Mapping struct {
	StatusMap       map[string]uuid.UUID  `json:"status_map"`
	MemberMap       map[string]*uuid.UUID `json:"member_map"`
	LabelMode       string                `json:"label_mode"`
	CreateModules   bool                  `json:"create_modules"`
	IncludeArchived bool                  `json:"include_archived"`
	TriageToIntake  bool                  `json:"triage_to_intake"`
}

// Label modes.
const (
	LabelModeCreate = "create"
	LabelModeSkip   = "skip"
)

// MaxMappingBytes bounds the mapping part.
const MaxMappingBytes = 1 << 20

// Messages of 422 invalid_mapping (§5.10.1; the label mode one is plan).
const (
	MsgMappingAwaiting = "Status Menunggu Konfirmasi tidak bisa jadi tujuan impor."
	MsgMappingStatuses = "Petakan semua status dulu."
	MsgMappingMembers  = "Anggota yang dipilih tidak punya akses ke proyek ini."
	MsgMappingLabels   = "Pilihan label tidak valid." // (plan)
)

func invalidMapping(msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_mapping", Message: msg}
}

// projectStatus is a status of the project.
type projectStatus struct {
	id             uuid.UUID
	name, category string
	position       int32
}

// statusesOf lists the project's statuses in board order.
func statusesOf(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]projectStatus, error) {
	rows, err := q.ListStatuses(ctx, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]projectStatus, len(rows))
	for i, r := range rows {
		out[i] = projectStatus{id: r.ID, name: r.Name, category: r.Category, position: r.Position}
	}
	return out, nil
}

// needsStatus reports whether the issue's status must be mapped: a Triage
// issue turned into an Intake request needs none (G49).
func needsStatus(is Issue, m Mapping) bool { return !(is.Triage && m.TriageToIntake) }

// validate checks m against the issues to import (§5.10.1): every status
// name mapped to a status of this project, none to an awaiting_confirmation
// one (an import must not mail a requester); every mapped member an active
// user who can view the project (the ValidAssignees rule, which matters for
// private projects); a known label mode. It returns the project's statuses
// by id.
func validate(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, issues []Issue, m Mapping) (map[uuid.UUID]projectStatus, error) {
	if m.LabelMode != LabelModeCreate && m.LabelMode != LabelModeSkip {
		return nil, invalidMapping(MsgMappingLabels)
	}
	sts, err := statusesOf(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	byID := make(map[uuid.UUID]projectStatus, len(sts))
	for _, s := range sts {
		byID[s.id] = s
	}
	awaiting := false
	for _, is := range issues {
		if !needsStatus(is, m) {
			continue
		}
		id, ok := m.StatusMap[is.Status]
		st, known := byID[id]
		if !ok || !known {
			return nil, invalidMapping(MsgMappingStatuses)
		}
		if st.category == "awaiting_confirmation" {
			awaiting = true
		}
	}
	if awaiting {
		return nil, invalidMapping(MsgMappingAwaiting)
	}
	var want []uuid.UUID
	seen := map[uuid.UUID]bool{}
	for _, u := range m.MemberMap {
		if u != nil && !seen[*u] {
			seen[*u] = true
			want = append(want, *u)
		}
	}
	if len(want) > 0 {
		ok, err := q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: projectID, UserIds: want})
		if err != nil {
			return nil, err
		}
		if len(ok) != len(want) {
			return nil, invalidMapping(MsgMappingMembers)
		}
	}
	return byID, nil
}

// firstOfCategory is the project's first status (board order) of the
// category, or nil.
func firstOfCategory(sts []projectStatus, category string) *projectStatus {
	for i := range sts {
		if sts[i].category == category {
			return &sts[i]
		}
	}
	return nil
}

// statusByName is the project status whose name equals name ignoring case,
// or nil.
func statusByName(sts []projectStatus, name string) *projectStatus {
	for i := range sts {
		if strings.EqualFold(sts[i].name, name) {
			return &sts[i]
		}
	}
	return nil
}
