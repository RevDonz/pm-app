// Package csvimport is the source-neutral model of a Jira or Linear CSV
// export (spec §5.10): the parsers (importer/jira, importer/linear) build a
// File from a csvx.Table, and one runner previews and imports it.
package csvimport

import (
	"errors"
	"time"

	"pmapp/internal/importer/csvx"
)

// Limit errors of the parsers (spec §5.10.1), mapped by the runner (T11) to
// 422 import_too_large with the message beside each. (plan)
var (
	// ErrTooManyComments: "Berkas terlalu besar (maksimal 20000 komentar)."
	ErrTooManyComments = errors.New("csvimport: too many comments")
	// ErrTooManyStatuses: "Berkas terlalu besar (maksimal 200 status)."
	ErrTooManyStatuses = errors.New("csvimport: too many statuses")
	// ErrTooManyPeople: "Berkas terlalu besar (maksimal 1000 orang)."
	ErrTooManyPeople = errors.New("csvimport: too many people")
	// ErrTooManyLabels: "Berkas terlalu besar (maksimal 1000 label)."
	ErrTooManyLabels = errors.New("csvimport: too many labels")
)

// Sources of a File (work_items.import_source).
const (
	SourceJira   = "jira"
	SourceLinear = "linear"
)

// Link kinds (item_relations).
const (
	LinkBlocks      = "blocks"
	LinkRelatesTo   = "relates_to"
	LinkDuplicateOf = "duplicate_of"
)

// File is one parsed export.
type File struct {
	Source string // SourceJira or SourceLinear
	Issues []Issue
	People []Person
	Cycles []Cycle
	// Notes are file-level remarks for the preview, e.g. "Komentar tidak
	// tersedia di ekspor CSV Linear."
	Notes []string
	// Ignored counts the non-empty cells per column the import does not use.
	Ignored  map[string]int
	Warnings *csvx.Warnings
}

// Issue is one row of the export. Ref is the source key, already passed
// through items.NormalizeImportRef by the parser (a row whose key it refuses
// is skipped with a warning). Dates are absolute instants (a date without a
// zone was read as WIB).
type Issue struct {
	Ref, Title, Type, Priority, Status, SuggestCategory, AssigneeKey string
	Labels, Modules                                                  []string
	ParentRef                                                        string
	StartDate, DueDate                                               *time.Time
	Estimate                                                         *int16
	Description                                                      string
	Comments                                                         []Comment
	Links                                                            []Link
	// CreatedAt is the original creation; ResolvedAt the done/cancel time.
	// A ResolvedAt without CreatedAt is never dropped: NormalizeDates
	// (with a warning) and items.Insert (without) use it as the creation.
	// ArchivedAt is Linear's "Archived".
	CreatedAt, ResolvedAt, ArchivedAt *time.Time
	Triage                            bool // Linear Triage: an Intake request when triage_to_intake
	// WontDo: the source closed the issue without doing it (Jira Resolution
	// Won't Do, Won't Fix, Duplicate, Cannot Reproduce). A done-category
	// target then becomes the project's first cancelled status (T11 ruling).
	WontDo   bool
	CycleKey string
	// Line is the issue's physical line in the file, for its warnings
	// (0: unknown).
	Line int
}

// Comment is one imported comment (stored without author_user_id, G83).
type Comment struct {
	AuthorKey, AuthorName, Text string
	At                          time.Time
}

// Link is one relation from the issue to the issue ToRef.
type Link struct {
	Kind, ToRef string // LinkBlocks, LinkRelatesTo or LinkDuplicateOf
}

// Person is someone the file names (assignee, comment author), keyed for
// member_map: Jira account id or name, Linear email or name.
type Person struct {
	Key, Name, Email string
	Count            int
}

// Cycle is one Linear cycle of the file.
type Cycle struct {
	Key, Name  string
	Start, End time.Time
	Count      int
}

// Warnings of NormalizeDates. (plan)
const (
	MsgCreatedFromResolved   = "Tanggal dibuat kosong; dipakai tanggal selesai."
	MsgResolvedBeforeCreated = "Tanggal selesai lebih awal dari tanggal dibuat; dipakai tanggal dibuat."
)

// NormalizeDates makes every issue's dates usable by items.Insert, with a
// warning on the issue's line for each change:
//   - a ResolvedAt without CreatedAt gives its time to CreatedAt
//     (created_from_resolved): items.Insert reads ResolvedAt with CreatedAt
//     (G46), so the original resolution is never dropped;
//   - a ResolvedAt before CreatedAt becomes CreatedAt
//     (resolved_before_created), so the history stays in order.
//
// The parsers call it last; the runner calls it again (it is idempotent).
// items.Insert applies the same rules on its own, without warnings, so no
// caller can drop a ResolvedAt silently.
func (f *File) NormalizeDates() {
	if f.Warnings == nil {
		f.Warnings = &csvx.Warnings{}
	}
	for i := range f.Issues {
		is := &f.Issues[i]
		if is.ResolvedAt == nil {
			continue
		}
		if is.CreatedAt == nil {
			t := *is.ResolvedAt
			is.CreatedAt = &t
			f.Warnings.Add(is.Line, "created_from_resolved", MsgCreatedFromResolved)
		}
		if is.ResolvedAt.Before(*is.CreatedAt) {
			t := *is.CreatedAt
			is.ResolvedAt = &t
			f.Warnings.Add(is.Line, "resolved_before_created", MsgResolvedBeforeCreated)
		}
	}
}
