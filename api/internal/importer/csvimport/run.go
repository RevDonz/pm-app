package csvimport

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/archive"
	"pmapp/internal/auth"
	"pmapp/internal/comments"
	"pmapp/internal/cycles"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/items"
	"pmapp/internal/modules"
	"pmapp/internal/projects"
	"pmapp/internal/rank"
	"pmapp/internal/richtext"
)

// Result is the import answer (spec §5.10.1, plus duplicates_deleted as in
// the preview and the Trello importer).
type Result struct {
	ImportedItems     int            `json:"imported_items"`
	ImportedComments  int            `json:"imported_comments"`
	Skipped           int            `json:"skipped"`
	Duplicates        int            `json:"duplicates"`
	DuplicatesDeleted int            `json:"duplicates_deleted"`
	CreatedLabels     int            `json:"created_labels"`
	CreatedModules    int            `json:"created_modules"`
	CreatedCycles     int            `json:"created_cycles"`
	Warnings          []csvx.Warning `json:"warnings"`
}

// defaultLabelHex is the colour of a created label (the Trello importer's).
const defaultLabelHex = "#5b4cf0"

// maxAuthorNameRunes bounds the name in a comment label "{nama} (Jira)".
const maxAuthorNameRunes = 50

// SourceName is the product name of a source ("Jira", "Linear").
func SourceName(source string) string {
	switch source {
	case SourceJira:
		return "Jira"
	case SourceLinear:
		return "Linear"
	}
	return source
}

// plan is one issue to import with everything resolved.
type plan struct {
	is       Issue
	statusID *uuid.UUID // nil: an Intake request
	intake   bool
	closed   bool // the target is done or cancelled
	sortKey  string
}

// Run imports f into the project in the caller's transaction (db.WithTx;
// ctx is the one it passed): projects.RequireWrite first, so the project
// lock is held for the whole import and nothing else writes the project
// meanwhile. Any error rolls everything back. Issues already imported from
// the same source (by ref, deleted ones included) are skipped and counted;
// an archived issue is skipped unless m.IncludeArchived, and then also when
// its target is not done or cancelled (an archived open task would be
// restored by Reconcile anyway). Items are created through items.Insert
// (Imported, SkipEvent: activity "imported", no item.created); modules and
// cycles through modules.Create / cycles.Create (their limits; their own
// created events), labels like the Trello importer; comments through
// comments.InsertImported without author_user_id (G83); relations last,
// directly (both ends are new items of this run, capped by the parser at
// relations.MaxPerItem); one project.resync at the end.
func Run(ctx context.Context, tx pgx.Tx, d *events.Dispatcher, user auth.User, projectID uuid.UUID, f File, m Mapping) (Result, error) {
	if e := projects.RequireWrite(ctx, tx, user, projectID); e != nil {
		return Result{}, e
	}
	q := dbq.New(tx)
	f.NormalizeDates()
	w := f.warnings()
	var res Result

	refs := make([]string, len(f.Issues))
	for i, is := range f.Issues {
		refs[i] = is.Ref
	}
	known, err := items.ImportedRefs(ctx, q, projectID, f.Source, refs)
	if err != nil {
		return Result{}, err
	}
	var todo []Issue
	for _, is := range f.Issues {
		if deleted, dup := known[is.Ref]; dup {
			res.Duplicates++
			if deleted {
				res.DuplicatesDeleted++
			}
			continue
		}
		if is.ArchivedAt != nil && !m.IncludeArchived {
			res.Skipped++
			continue
		}
		todo = append(todo, is)
	}

	byID, err := validate(ctx, q, projectID, todo, m)
	if err != nil {
		return Result{}, err
	}
	sts, err := statusesOf(ctx, q, projectID)
	if err != nil {
		return Result{}, err
	}
	cancelled := firstOfCategory(sts, "cancelled")

	// Targets: the mapped status; a Won't Fix–style resolution mapped to a
	// done status goes to the first cancelled status (ruling, T9 report).
	var plans []plan
	for _, is := range todo {
		p := plan{is: is}
		if !needsStatus(is, m) {
			p.intake = true
		} else {
			st := byID[m.StatusMap[is.Status]]
			if is.WontDo && st.category == "done" {
				if cancelled != nil {
					st = *cancelled
				} else {
					w.Add(is.Line, "wont_do_kept_done", "Resolusi menyatakan tidak dikerjakan, tetapi proyek tidak punya status Dibatalkan; status yang dipetakan dipakai.")
				}
			}
			id := st.id
			p.statusID = &id
			p.closed = projects.IsClosedCategory(st.category)
		}
		if is.ArchivedAt != nil && !p.closed {
			w.Add(is.Line, "archived_open_skipped", "Issue yang diarsipkan dengan status terbuka dilewati.")
			res.Skipped++
			continue
		}
		plans = append(plans, p)
	}

	moduleIDs, created, err := ensureModules(ctx, tx, q, user, projectID, plans, m.CreateModules)
	if err != nil {
		return Result{}, err
	}
	res.CreatedModules = created
	cycleIDs, created, err := ensureCycles(ctx, tx, q, user, projectID, f.Cycles, plans, w)
	if err != nil {
		return Result{}, err
	}
	res.CreatedCycles = created
	labelIDs := map[string]uuid.UUID{}
	if m.LabelMode == LabelModeCreate {
		if labelIDs, res.CreatedLabels, err = ensureLabels(ctx, q, projectID, plans); err != nil {
			return Result{}, err
		}
	}

	// Sort keys in file order, after the project's last item.
	key, err := q.MaxItemSortKey(ctx, projectID)
	if err != nil {
		return Result{}, err
	}
	for i := range plans {
		if key, err = rank.After(key); err != nil {
			return Result{}, fmt.Errorf("csvimport: sort key: %w", err)
		}
		plans[i].sortKey = key
	}

	actorName, err := q.GetUserName(ctx, user.ID)
	if err != nil {
		return Result{}, err
	}
	// Parents first, then their sub-tasks (one level: the parser detached
	// deeper ones), so a child's ParentID exists when it is inserted.
	idByRef := map[string]uuid.UUID{}
	intakeRef := map[string]bool{}
	src := SourceName(f.Source)
	insert := func(p plan, parent *uuid.UUID) error {
		is := p.is
		in := items.InsertInput{
			ProjectID: projectID, Type: itemType(is.Type), Title: cleanTitle(is.Title), StatusID: p.statusID,
			Priority: itemPriority(is.Priority), AssigneeIDs: assignees(is, m), DueDate: is.DueDate, StartDate: is.StartDate,
			EstimatePoints: is.Estimate, ParentID: parent, Description: descDoc(is.Description), SortKey: p.sortKey,
			CreatedBy: user.ID, Intake: p.intake, Imported: true, SkipEvent: true, LeanResult: true, ActorName: actorName,
			CreatedAt: is.CreatedAt, ResolvedAt: is.ResolvedAt, ImportSource: f.Source, ImportRef: is.Ref,
		}
		if in.StartDate != nil && in.DueDate != nil && in.StartDate.After(*in.DueDate) {
			in.StartDate = nil
		}
		for _, l := range is.Labels {
			if id, ok := labelIDs[strings.ToLower(l)]; ok {
				in.LabelIDs = append(in.LabelIDs, id)
			}
		}
		for _, mn := range is.Modules {
			if id, ok := moduleIDs[strings.ToLower(mn)]; ok {
				in.ModuleIDs = append(in.ModuleIDs, id)
			}
		}
		if id, ok := cycleIDs[is.CycleKey]; ok && is.CycleKey != "" && !p.intake {
			in.CycleID = &id
		}
		item, err := items.Insert(ctx, tx, in)
		if err != nil {
			return err
		}
		idByRef[is.Ref] = item.ID
		intakeRef[is.Ref] = p.intake
		res.ImportedItems++
		batch := make([]comments.ImportedInput, 0, len(is.Comments))
		for _, c := range is.Comments {
			label := src
			if c.AuthorKey != "" && m.MemberMap[c.AuthorKey] != nil {
				n := c.AuthorName
				if n == "" {
					n = c.AuthorKey
				}
				label = csvx.CleanName(n, maxAuthorNameRunes) + " (" + src + ")"
			}
			batch = append(batch, comments.ImportedInput{ItemID: item.ID, AuthorLabel: label, Text: c.Text, CreatedAt: c.At})
		}
		n, err := comments.InsertImportedBatch(ctx, tx, batch)
		if err != nil {
			return err
		}
		res.ImportedComments += n
		return nil
	}
	inRun := map[string]bool{}
	for _, p := range plans {
		inRun[p.is.Ref] = true
	}
	var children []plan
	for _, p := range plans {
		if p.is.ParentRef != "" && inRun[p.is.ParentRef] {
			children = append(children, p)
			continue
		}
		if p.is.ParentRef != "" {
			w.Add(p.is.Line, "parent_not_imported", "Induk issue tidak ikut diimpor kali ini; issue diimpor tanpa induk.")
		}
		if err := insert(p, nil); err != nil {
			return Result{}, err
		}
	}
	for _, p := range children {
		var parent *uuid.UUID
		if p.intake || intakeRef[p.is.ParentRef] {
			w.Add(p.is.Line, "parent_intake", "Permintaan Intake tidak bisa jadi sub-task atau induk; issue diimpor tanpa induk.")
		} else {
			id := idByRef[p.is.ParentRef]
			parent = &id
		}
		if err := insert(p, parent); err != nil {
			return Result{}, err
		}
	}

	if err := insertLinks(ctx, q, user, projectID, plans, idByRef, intakeRef, w); err != nil {
		return Result{}, err
	}
	for _, p := range plans {
		if p.is.ArchivedAt != nil {
			if err := archive.ArchiveImported(ctx, tx, idByRef[p.is.Ref], *p.is.ArchivedAt); err != nil {
				return Result{}, err
			}
		}
	}

	payload, err := json.Marshal(map[string]int{"imported_items": res.ImportedItems})
	if err != nil {
		return Result{}, err
	}
	if _, err := events.EmitAndNotify(ctx, tx, d, events.Event{
		ProjectID: projectID, Type: events.ProjectResync, ActorUserID: &user.ID, Payload: payload,
	}); err != nil {
		return Result{}, err
	}
	res.Warnings = w.List()
	if res.Warnings == nil {
		res.Warnings = []csvx.Warning{}
	}
	return res, nil
}

// ensureModules maps every module name of the plans (lower-cased) to a
// project module: an existing one of that name, else, when create, a new
// one. The MaxModules cap is checked for all new names before any is
// created (422 too_many_modules).
func ensureModules(ctx context.Context, tx pgx.Tx, q *dbq.Queries, user auth.User, projectID uuid.UUID, plans []plan, create bool) (map[string]uuid.UUID, int, error) {
	existing, err := q.ListProjectModules(ctx, projectID)
	if err != nil {
		return nil, 0, err
	}
	ids := make(map[string]uuid.UUID, len(existing))
	for _, mod := range existing {
		ids[strings.ToLower(mod.Name)] = mod.ID
	}
	if !create {
		return ids, 0, nil
	}
	var names []string
	want := map[string]bool{}
	for _, p := range plans {
		for _, n := range p.is.Modules {
			k := strings.ToLower(n)
			if _, ok := ids[k]; !ok && !want[k] {
				want[k] = true
				names = append(names, n)
			}
		}
	}
	if len(existing)+len(names) > modules.MaxModules {
		return nil, 0, modules.ErrTooManyModules()
	}
	for _, n := range names {
		mod, err := modules.Create(ctx, tx, projectID, modules.Input{Name: n}, user.ID, "")
		if err != nil {
			return nil, 0, err
		}
		ids[strings.ToLower(n)] = mod.ID
	}
	return ids, len(names), nil
}

// ensureCycles maps the file's cycles that the plans use to project cycles:
// reused when a project cycle has the same name and dates, skipped with a
// warning when they overlap another project cycle, else created (ended
// cycles too: the importer's exception to F31). The MaxCycles cap is checked
// before any is created (422 too_many_cycles).
func ensureCycles(ctx context.Context, tx pgx.Tx, q *dbq.Queries, user auth.User, projectID uuid.UUID, fileCycles []Cycle, plans []plan, w *csvx.Warnings) (map[string]uuid.UUID, int, error) {
	ids := map[string]uuid.UUID{}
	used := map[string]bool{}
	for _, p := range plans {
		if p.is.CycleKey != "" && !p.intake {
			used[p.is.CycleKey] = true
		}
	}
	if len(used) == 0 {
		return ids, 0, nil
	}
	proj, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return nil, 0, err
	}
	var create []Cycle
	for _, c := range fileCycles {
		if !used[c.Key] {
			continue
		}
		id, reuse, overlap := matchCycle(proj, c)
		switch {
		case reuse:
			ids[c.Key] = id
		case overlap:
			w.Add(0, "cycle_overlaps_project", "Satu siklus di berkas bertumpuk dengan siklus proyek; siklus itu tidak diimpor.")
		default:
			create = append(create, c)
		}
	}
	if len(proj)+len(create) > cycles.MaxCycles {
		return nil, 0, cycles.ErrTooManyCycles()
	}
	for _, c := range create {
		cy, err := cycles.Create(ctx, tx, projectID, cycles.Input{
			Name:      c.Name,
			StartDate: pgtype.Date{Time: c.Start, Valid: true},
			EndDate:   pgtype.Date{Time: c.End, Valid: true},
		}, user.ID, "")
		if err != nil {
			return nil, 0, err
		}
		ids[c.Key] = cy.ID
	}
	return ids, len(create), nil
}

// ensureLabels maps every label of the plans (lower-cased) to a project
// label, creating the missing ones.
func ensureLabels(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, plans []plan) (map[string]uuid.UUID, int, error) {
	existing, err := q.ListLabels(ctx, projectID)
	if err != nil {
		return nil, 0, err
	}
	ids := make(map[string]uuid.UUID, len(existing))
	for _, l := range existing {
		ids[strings.ToLower(l.Name)] = l.ID
	}
	created := 0
	for _, p := range plans {
		for _, n := range p.is.Labels {
			k := strings.ToLower(n)
			if _, ok := ids[k]; ok {
				continue
			}
			id, err := uuid.NewV7()
			if err != nil {
				return nil, 0, err
			}
			if _, err := q.CreateLabel(ctx, dbq.CreateLabelParams{ID: id, ProjectID: projectID, Name: n, Color: defaultLabelHex}); err != nil {
				return nil, 0, fmt.Errorf("csvimport: create label: %w", err)
			}
			ids[k] = id
			created++
		}
	}
	return ids, created, nil
}

// insertLinks stores the links whose two ends were created by this run and
// are not Intake requests. The parser deduplicated them, dropped two-way
// cycles and capped each issue at relations.MaxPerItem; the items are new,
// so no other relation counts toward that cap. relates_to is stored once
// per unordered pair, ordered like relations.Create.
func insertLinks(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID, plans []plan, idByRef map[string]uuid.UUID, intake map[string]bool, w *csvx.Warnings) error {
	for _, p := range plans {
		for _, l := range p.is.Links {
			from, ok1 := idByRef[p.is.Ref]
			to, ok2 := idByRef[l.ToRef]
			if !ok1 || !ok2 {
				w.Add(p.is.Line, "link_not_imported", "Tautan ke issue yang tidak ikut diimpor dilewati.")
				continue
			}
			if intake[p.is.Ref] || intake[l.ToRef] {
				w.Add(p.is.Line, "link_intake", "Tautan dengan permintaan Intake dilewati.")
				continue
			}
			if l.Kind == LinkRelatesTo && from.String() > to.String() {
				from, to = to, from
			}
			id, err := uuid.NewV7()
			if err != nil {
				return err
			}
			if _, err := q.InsertRelation(ctx, dbq.InsertRelationParams{
				ID: id, ProjectID: projectID, FromItemID: from, ToItemID: to, Kind: l.Kind, CreatedBy: user.ID,
			}); err != nil {
				return fmt.Errorf("csvimport: insert relation: %w", err)
			}
		}
	}
	return nil
}

func assignees(is Issue, m Mapping) []uuid.UUID {
	if is.AssigneeKey == "" {
		return nil
	}
	if u := m.MemberMap[is.AssigneeKey]; u != nil {
		return []uuid.UUID{*u}
	}
	return nil
}

// cleanTitle is a title the API's title validator accepts (1–300 runes,
// trimmed) without the characters it would keep but a title must not have:
// line breaks and control characters become spaces, format characters
// (bidi, zero width) go.
func cleanTitle(t string) string {
	if c := csvx.CleanName(t, MaxTitleRunes); c != "" {
		return c
	}
	return Untitled
}

func itemType(t string) string {
	switch t {
	case "task", "bug", "feature":
		return t
	}
	return "task"
}

func itemPriority(p string) string {
	switch p {
	case "none", "low", "medium", "high", "urgent":
		return p
	}
	return "none"
}

// closingMarker starts the closing paragraph the parsers append.
const closingMarker = "\n\n— Diimpor dari "

// descDoc is the description document. richtext.DocFromText cuts an
// oversized text from the end; the closing paragraph ("— Diimpor dari …")
// is kept by cutting the body instead, a quarter at a time.
func descDoc(desc string) json.RawMessage {
	doc := richtext.DocFromText(desc)
	i := strings.LastIndex(desc, closingMarker)
	if doc == nil || i < 0 {
		return doc
	}
	closing := desc[i+2:]
	if strings.Contains(richtext.PlainText(doc), closing) {
		return doc
	}
	body := []rune(desc[:i])
	for len(body) > 0 {
		body = body[:len(body)*3/4]
		if d := richtext.DocFromText(string(body) + "\n\n" + closing); d != nil && strings.Contains(richtext.PlainText(d), closing) {
			return d
		}
	}
	return richtext.DocFromText(closing)
}
