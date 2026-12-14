package csvimport

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
)

// PreviewResult is the preview answer (spec §5.10.1, plus notes).
type PreviewResult struct {
	Source            string          `json:"source"`
	Issues            int             `json:"issues"`
	Comments          int             `json:"comments"`
	Statuses          []PreviewStatus `json:"statuses"`
	People            []PreviewPerson `json:"people"`
	Labels            []PreviewName   `json:"labels"`
	Modules           []PreviewName   `json:"modules"`
	Cycles            []PreviewCycle  `json:"cycles"`
	Duplicates        int             `json:"duplicates"`
	DuplicatesDeleted int             `json:"duplicates_deleted"`
	Warnings          []csvx.Warning  `json:"warnings"`
	Notes             []string        `json:"notes"`
}

// PreviewStatus is one status name of the file.
type PreviewStatus struct {
	Name              string     `json:"name"`
	Count             int        `json:"count"`
	SuggestedStatusID *uuid.UUID `json:"suggested_status_id"`
	SuggestedCategory string     `json:"suggested_category"`
}

// PreviewPerson is one person of the file.
type PreviewPerson struct {
	Key             string     `json:"key"`
	Name            string     `json:"name"`
	Email           string     `json:"email,omitempty"`
	Count           int        `json:"count"`
	SuggestedUserID *uuid.UUID `json:"suggested_user_id"`
}

// PreviewName is a label or module of the file.
type PreviewName struct {
	Name   string `json:"name"`
	Count  int    `json:"count"`
	Exists bool   `json:"exists"`
}

// PreviewCycle is a cycle of the file (Linear).
type PreviewCycle struct {
	Name       string `json:"name"`
	StartDate  string `json:"start_date"`
	EndDate    string `json:"end_date"`
	Count      int    `json:"count"`
	Importable bool   `json:"importable"`
}

// maxIgnoredNamed bounds the columns named in the ignored-columns note.
const maxIgnoredNamed = 30

// Preview describes what importing f into the project would do. It runs in
// the caller's read transaction, checks the user can view the project
// (projects.Require) and is still an admin (the route checked before the
// upload), and writes nothing.
func Preview(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID, f File) (PreviewResult, error) {
	if e := projects.Require(ctx, q, user, projectID); e != nil {
		return PreviewResult{}, e
	}
	if projectID == projects.SystemID {
		return PreviewResult{}, mutation.ErrSystemProject()
	}
	if err := requireAdminNow(ctx, q, user); err != nil {
		return PreviewResult{}, err
	}
	p := PreviewResult{Source: f.Source, Issues: len(f.Issues), Statuses: []PreviewStatus{}, People: []PreviewPerson{},
		Labels: []PreviewName{}, Modules: []PreviewName{}, Cycles: []PreviewCycle{}, Notes: append([]string{}, f.Notes...)}
	for _, is := range f.Issues {
		p.Comments += len(is.Comments)
	}

	sts, err := statusesOf(ctx, q, projectID)
	if err != nil {
		return PreviewResult{}, err
	}
	p.Statuses = previewStatuses(f.Issues, sts)

	viewers, err := q.ListProjectViewerUsers(ctx, projectID)
	if err != nil {
		return PreviewResult{}, err
	}
	for _, person := range f.People {
		pp := PreviewPerson{Key: person.Key, Name: person.Name, Email: person.Email, Count: person.Count}
		pp.SuggestedUserID = suggestUser(viewers, person)
		p.People = append(p.People, pp)
	}

	existingLabels, err := q.ListLabels(ctx, projectID)
	if err != nil {
		return PreviewResult{}, err
	}
	labelSet := map[string]bool{}
	for _, l := range existingLabels {
		labelSet[strings.ToLower(l.Name)] = true
	}
	p.Labels = previewNames(f.Issues, func(is Issue) []string { return is.Labels }, labelSet)
	mods, err := q.ListProjectModules(ctx, projectID)
	if err != nil {
		return PreviewResult{}, err
	}
	modSet := map[string]bool{}
	for _, m := range mods {
		modSet[strings.ToLower(m.Name)] = true
	}
	p.Modules = previewNames(f.Issues, func(is Issue) []string { return is.Modules }, modSet)

	projCycles, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return PreviewResult{}, err
	}
	for _, c := range f.Cycles {
		_, reuse, overlap := matchCycle(projCycles, c)
		p.Cycles = append(p.Cycles, PreviewCycle{Name: c.Name, StartDate: c.Start.Format(time.DateOnly),
			EndDate: c.End.Format(time.DateOnly), Count: c.Count, Importable: reuse || !overlap})
	}

	refs := make([]string, len(f.Issues))
	for i, is := range f.Issues {
		refs[i] = is.Ref
	}
	known, err := items.ImportedRefs(ctx, q, projectID, f.Source, refs)
	if err != nil {
		return PreviewResult{}, err
	}
	for _, deleted := range known {
		p.Duplicates++
		if deleted {
			p.DuplicatesDeleted++
		}
	}
	p.Warnings = f.Warnings.List()
	if p.Warnings == nil {
		p.Warnings = []csvx.Warning{}
	}
	if note := wontDoNote(f.Issues, known, sts); note != "" {
		p.Notes = append(p.Notes, note)
	}
	if note := ignoredNote(f.Ignored); note != "" {
		p.Notes = append(p.Notes, note)
	}
	return p, nil
}

// wontDoNote says how many new issues their resolution (Issue.WontDo) sends
// to the project's first cancelled status although their status name means
// done: the mapping table does not show it, since it maps names. Empty when
// there are none, or no cancelled status (the import then keeps the mapping
// and warns). (plan)
func wontDoNote(issues []Issue, known map[string]bool, sts []projectStatus) string {
	cancelled := firstOfCategory(sts, "cancelled")
	if cancelled == nil {
		return ""
	}
	n := 0
	for _, is := range issues {
		if _, dup := known[is.Ref]; !dup && is.WontDo && baseCategory(is) == "done" {
			n++
		}
	}
	if n == 0 {
		return ""
	}
	return fmt.Sprintf("%d issue selesai dengan resolusi tidak dikerjakan (mis. Won't Fix atau Duplicate) akan masuk ke status %s.", n, cancelled.name)
}

// baseCategory is the category an issue's status name suggests: a Won't
// Fix–style resolution does not move its status name away from done (the
// import moves such issues on its own, Run).
func baseCategory(is Issue) string {
	if is.WontDo && is.SuggestCategory == "cancelled" {
		return "done"
	}
	return is.SuggestCategory
}

// previewStatuses lists the status names in first-seen order with their
// counts and a suggestion: the first status of the most frequent suggested
// category, else the status of the same name; never an
// awaiting_confirmation one.
func previewStatuses(issues []Issue, sts []projectStatus) []PreviewStatus {
	type acc struct {
		count int
		cats  map[string]int
		order []string
	}
	byName := map[string]*acc{}
	var names []string
	for _, is := range issues {
		a := byName[is.Status]
		if a == nil {
			a = &acc{cats: map[string]int{}}
			byName[is.Status] = a
			names = append(names, is.Status)
		}
		a.count++
		if c := baseCategory(is); c != "" {
			if a.cats[c] == 0 {
				a.order = append(a.order, c)
			}
			a.cats[c]++
		}
	}
	out := make([]PreviewStatus, 0, len(names))
	for _, n := range names {
		a := byName[n]
		ps := PreviewStatus{Name: n, Count: a.count}
		for _, c := range a.order {
			if a.cats[c] > a.cats[ps.SuggestedCategory] {
				ps.SuggestedCategory = c
			}
		}
		var st *projectStatus
		if ps.SuggestedCategory != "" && ps.SuggestedCategory != "awaiting_confirmation" {
			st = firstOfCategory(sts, ps.SuggestedCategory)
		}
		if st == nil {
			if s := statusByName(sts, n); s != nil && s.category != "awaiting_confirmation" {
				st = s
			}
		}
		if st != nil {
			id := st.id
			ps.SuggestedStatusID = &id
		}
		out = append(out, ps)
	}
	return out
}

// suggestUser picks a viewer by e-mail, then by name, ignoring case.
func suggestUser(viewers []dbq.ListProjectViewerUsersRow, p Person) *uuid.UUID {
	if p.Email != "" {
		for _, v := range viewers {
			if strings.EqualFold(v.Email, p.Email) {
				id := v.ID
				return &id
			}
		}
	}
	for _, name := range []string{p.Name, p.Key} {
		if name == "" {
			continue
		}
		for _, v := range viewers {
			if strings.EqualFold(strings.TrimSpace(v.Name), name) {
				id := v.ID
				return &id
			}
		}
	}
	return nil
}

// previewNames counts the labels or modules of the issues (case-insensitive,
// first spelling shown), most used first.
func previewNames(issues []Issue, of func(Issue) []string, existing map[string]bool) []PreviewName {
	idx := map[string]int{}
	out := []PreviewName{}
	for _, is := range issues {
		for _, n := range of(is) {
			k := strings.ToLower(n)
			i, ok := idx[k]
			if !ok {
				i = len(out)
				idx[k] = i
				out = append(out, PreviewName{Name: n, Exists: existing[k]})
			}
			out[i].Count++
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	return out
}

// ignoredNote names the columns the import does not read. (plan)
func ignoredNote(ignored map[string]int) string {
	if len(ignored) == 0 {
		return ""
	}
	names := make([]string, 0, len(ignored))
	for n := range ignored {
		names = append(names, n)
	}
	sort.Strings(names)
	parts := make([]string, 0, min(len(names), maxIgnoredNamed))
	for _, n := range names[:min(len(names), maxIgnoredNamed)] {
		parts = append(parts, fmt.Sprintf("%s (%d)", n, ignored[n]))
	}
	note := "Kolom yang tidak diimpor: " + strings.Join(parts, ", ")
	if rest := len(names) - maxIgnoredNamed; rest > 0 {
		note += fmt.Sprintf(", dan %d kolom lain", rest)
	}
	return note + "."
}

// matchCycle compares a file cycle with the project's: reuse when a project
// cycle has the same name (ignoring case) and the same dates (§5.10.3),
// overlap when another project cycle shares a day.
func matchCycle(proj []dbq.ListProjectCyclesRow, c Cycle) (id uuid.UUID, reuse, overlap bool) {
	for _, pc := range proj {
		s, e := pc.StartDate.Time, pc.EndDate.Time
		if strings.EqualFold(pc.Name, c.Name) && s.Equal(c.Start) && e.Equal(c.End) {
			return pc.ID, true, false
		}
	}
	for _, pc := range proj {
		if !pc.StartDate.Time.After(c.End) && !c.Start.After(pc.EndDate.Time) {
			return uuid.Nil, false, true
		}
	}
	return uuid.Nil, false, false
}
