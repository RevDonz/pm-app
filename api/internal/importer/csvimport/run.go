package csvimport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/archive"
	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/comments"
	"pmapp/internal/cycles"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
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
	// Set by resolveParents.
	parentRef string // the parent in this run; empty: none
	openChild bool   // a sub-task in this run stays open
	archive   bool   // archived at is.ArchivedAt
}

// Bounds of one chunk of the import: items, and bytes of their descriptions
// (one description is at most richtext.MaxDocBytes), so a chunk's documents
// stay well inside the import's memory share.
const (
	chunkItems = 500
	chunkBytes = 4 << 20
)

// Run imports f into the project in the caller's transaction (db.WithTx;
// ctx is the one it passed): projects.RequireWrite first, so the project
// lock is held for the whole import and nothing else writes the project
// meanwhile; then the user must still be an active admin, since the upload
// may have taken minutes. Any error rolls everything back. Issues already imported from
// the same source (by ref, deleted ones included) are skipped and counted;
// an archived issue is skipped unless m.IncludeArchived, and then also when
// its target is not done or cancelled (an archived open task would be
// restored by Reconcile anyway); an archived parent whose sub-task stays
// open is imported unarchived (Ruling B3). Items are created through
// items.ImportBatch, in chunks, parents before their sub-tasks (activity
// "imported", no item.created); modules and cycles through modules.Insert /
// cycles.Insert (their limits, no events), labels like the Trello importer;
// comments through comments.InsertImportedBatch without author_user_id
// (G83); relations last, directly (both ends are new items of this run,
// capped by the parser at relations.MaxPerItem); one project.resync at the
// end covers it all.
func Run(ctx context.Context, tx pgx.Tx, d *events.Dispatcher, user auth.User, projectID uuid.UUID, f File, m Mapping) (Result, error) {
	if e := projects.RequireWrite(ctx, tx, user, projectID); e != nil {
		return Result{}, e
	}
	q := dbq.New(tx)
	if err := requireAdminNow(ctx, q, user); err != nil {
		return Result{}, err
	}
	f.NormalizeDates()
	w := &runWarnings{}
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
					w.add(is.Line, "wont_do_kept_done", "Resolusi menyatakan tidak dikerjakan, tetapi proyek tidak punya status Dibatalkan; status yang dipetakan dipakai.")
				}
			}
			id := st.id
			p.statusID = &id
			p.closed = projects.IsClosedCategory(st.category)
		}
		if is.ArchivedAt != nil && !p.closed {
			w.add(is.Line, "archived_open_skipped", "Issue yang diarsipkan dengan status terbuka dilewati.")
			res.Skipped++
			continue
		}
		plans = append(plans, p)
	}
	roots, children := resolveParents(plans, w)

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

	batch, err := items.NewImportBatch(ctx, tx, projectID, user.ID, len(plans))
	if err != nil {
		return Result{}, err
	}
	idByRef := make(map[string]uuid.UUID, len(plans))
	src := SourceName(f.Source)
	input := func(p *plan) items.InsertInput {
		is := p.is
		in := items.InsertInput{
			ProjectID: projectID, Type: itemType(is.Type), Title: cleanTitle(is.Title), StatusID: p.statusID,
			Priority: itemPriority(is.Priority), AssigneeIDs: assignees(is, m), DueDate: is.DueDate, StartDate: is.StartDate,
			EstimatePoints: is.Estimate, Description: descDoc(is.Description), SortKey: p.sortKey,
			CreatedBy: user.ID, Intake: p.intake, Imported: true, SkipEvent: true,
			CreatedAt: is.CreatedAt, ResolvedAt: is.ResolvedAt, ImportSource: f.Source, ImportRef: is.Ref,
		}
		if p.parentRef != "" {
			id := idByRef[p.parentRef]
			in.ParentID = &id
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
		return in
	}
	// store inserts one chunk: the items, then their comments.
	store := func(chunk []*plan, ins []items.InsertInput) error {
		ids, err := batch.Insert(ctx, ins)
		if err != nil {
			return err
		}
		var cs []comments.ImportedInput
		for i, p := range chunk {
			idByRef[p.is.Ref] = ids[i]
			for _, c := range p.is.Comments {
				cs = append(cs, comments.ImportedInput{ItemID: ids[i], AuthorLabel: authorLabel(c, m, src), Text: c.Text, CreatedAt: c.At})
			}
		}
		n, err := comments.InsertImportedBatch(ctx, tx, cs)
		if err != nil {
			return err
		}
		res.ImportedItems += len(ids)
		res.ImportedComments += n
		return nil
	}
	// Parents first, then their sub-tasks (one level: the parser detached
	// deeper ones), so a child's parent has its id.
	for _, level := range [][]*plan{roots, children} {
		start, size := 0, 0
		var ins []items.InsertInput
		for i, p := range level {
			in := input(p)
			ins = append(ins, in)
			if size += len(in.Description); size < chunkBytes && len(ins) < chunkItems && i < len(level)-1 {
				continue
			}
			if err := store(level[start:i+1], ins); err != nil {
				return Result{}, err
			}
			start, size, ins = i+1, 0, nil
		}
	}

	if err := insertLinks(ctx, q, user, projectID, plans, idByRef, w); err != nil {
		return Result{}, err
	}
	var archived []archive.ImportedArchive
	for _, p := range plans {
		if p.archive {
			archived = append(archived, archive.ImportedArchive{ItemID: idByRef[p.is.Ref], At: *p.is.ArchivedAt})
		}
	}
	if err := archive.ArchiveImported(ctx, tx, archived); err != nil {
		return Result{}, err
	}
	if err := noteAutoArchive(ctx, q, projectID, plans, w); err != nil {
		return Result{}, err
	}

	if err := audit.Log(ctx, tx, audit.Event{Action: "import.done", ActorID: user.ID, TargetType: "project", TargetID: projectID, ProjectID: projectID,
		Data: map[string]any{"source": src, "count": res.ImportedItems, "skipped": res.Skipped + res.Duplicates, "comments": res.ImportedComments}}); err != nil {
		return Result{}, err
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
	res.Warnings = w.with(f.Warnings)
	return res, nil
}

// requireAdminNow is auth.RequireAdmin read again in the transaction: 403
// forbidden for a user demoted or deactivated while the file was uploaded.
func requireAdminNow(ctx context.Context, q *dbq.Queries, user auth.User) error {
	u, err := q.GetActiveUserRole(ctx, user.ID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("csvimport: user role: %w", err)
	}
	if err != nil || u.Role != "admin" {
		return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Anda tidak punya akses"}
	}
	return nil
}

// resolveParents sets each plan's parentRef (a plan of this run, or none)
// and archive, and splits the plans into those without a parent and the
// sub-tasks. A parent that is not imported this time, or an Intake request
// on either end, detaches the issue with a warning. An archived parent with
// a sub-task that stays open is not archived: the archive never holds a
// parent of unfinished work (Ruling B3, archive.HasOpenSubtasks), and the
// hierarchy is worth more than the archive mark.
func resolveParents(plans []plan, w *runWarnings) (roots, children []*plan) {
	byRef := make(map[string]*plan, len(plans))
	for i := range plans {
		byRef[plans[i].is.Ref] = &plans[i]
	}
	for i := range plans {
		p := &plans[i]
		p.archive = p.is.ArchivedAt != nil
		if p.is.ParentRef == "" {
			roots = append(roots, p)
			continue
		}
		parent := byRef[p.is.ParentRef]
		switch {
		case parent == nil:
			w.add(p.is.Line, "parent_not_imported", "Induk issue tidak ikut diimpor kali ini; issue diimpor tanpa induk.")
			roots = append(roots, p)
		case p.intake || parent.intake:
			w.add(p.is.Line, "parent_intake", "Permintaan Intake tidak bisa jadi sub-task atau induk; issue diimpor tanpa induk.")
			roots = append(roots, p)
		default:
			p.parentRef = p.is.ParentRef
			parent.openChild = parent.openChild || !p.closed
			children = append(children, p)
		}
	}
	for i := range plans {
		if p := &plans[i]; p.archive && p.openChild {
			p.archive = false
			w.add(p.is.Line, "archived_parent_open_child", "Induk yang diarsipkan masih punya sub-task terbuka; diimpor tanpa diarsipkan.")
		}
	}
	return roots, children
}

// noteAutoArchive warns when the project's auto-archive will take imported
// tasks: one closed long ago at its source is archived like a native one
// (its clock is the original resolution).
func noteAutoArchive(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, plans []plan, w *runWarnings) error {
	p, err := q.GetProject(ctx, projectID)
	if err != nil {
		return fmt.Errorf("csvimport: project: %w", err)
	}
	if p.AutoArchiveDays == nil {
		return nil
	}
	cutoff := archive.AutoArchiveCutoff(time.Now(), int(*p.AutoArchiveDays))
	n := 0
	for _, p := range plans {
		if p.closed && !p.archive && !p.openChild && p.is.ResolvedAt != nil && p.is.ResolvedAt.Before(cutoff) {
			n++
		}
	}
	if n > 0 {
		w.add(0, "auto_archive_on", fmt.Sprintf("Arsip otomatis proyek ini aktif: %d task yang selesai atau dibatalkan lebih dari %d hari lalu akan diarsipkan otomatis.", n, *p.AutoArchiveDays))
	}
	return nil
}

// authorLabel is the label of an imported comment: "{nama} (Jira)" for an
// author the mapping knows, else the source alone (G83). Every project
// viewer reads it, so it never holds an address (Reporter): an export may
// have e-mails in its name or id columns.
func authorLabel(c Comment, m Mapping, src string) string {
	if c.AuthorKey == "" || m.MemberMap[c.AuthorKey] == nil {
		return src
	}
	n := Reporter(c.AuthorName)
	if n == "" {
		n = Reporter(c.AuthorKey)
	}
	if n = csvx.CleanName(n, maxAuthorNameRunes); n == "" {
		return src
	}
	return n + " (" + src + ")"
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
		mod, err := modules.Insert(ctx, tx, projectID, modules.Input{Name: n}, user.ID)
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
// before any is created (422 too_many_cycles). Every reused cycle gets items
// of this run, with backdated history, so its version is bumped
// (cycles.Touch).
func ensureCycles(ctx context.Context, tx pgx.Tx, q *dbq.Queries, user auth.User, projectID uuid.UUID, fileCycles []Cycle, plans []plan, w *runWarnings) (map[string]uuid.UUID, int, error) {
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
	reused := map[uuid.UUID]bool{}
	for _, c := range fileCycles {
		if !used[c.Key] {
			continue
		}
		id, reuse, overlap := matchCycle(proj, c)
		switch {
		case reuse:
			ids[c.Key] = id
			reused[id] = true // two file cycles may match one
		case overlap:
			w.add(0, "cycle_overlaps_project", "Satu siklus di berkas bertumpuk dengan siklus proyek; siklus itu tidak diimpor.")
		default:
			create = append(create, c)
		}
	}
	if len(proj)+len(create) > cycles.MaxCycles {
		return nil, 0, cycles.ErrTooManyCycles()
	}
	if err := cycles.Touch(ctx, tx, projectID, slices.Collect(maps.Keys(reused))); err != nil {
		return nil, 0, err
	}
	for _, c := range create {
		cy, err := cycles.Insert(ctx, tx, projectID, cycles.Input{
			Name:      c.Name,
			StartDate: pgtype.Date{Time: c.Start, Valid: true},
			EndDate:   pgtype.Date{Time: c.End, Valid: true},
		}, user.ID)
		if err != nil {
			return nil, 0, err
		}
		ids[c.Key] = cy.ID
	}
	return ids, len(create), nil
}

// maxNewLabels is the most labels one import creates; a project has no cap
// of its own, and every label is in every snapshot.
const maxNewLabels = 500

// MsgTooManyNewLabels is the message of 422 too_many_labels. (plan)
const MsgTooManyNewLabels = "Impor ini akan membuat lebih dari 500 label baru. Pilih \"Lewati label\" atau rapikan label di berkas."

// ensureLabels maps every label of the plans (lower-cased) to a project
// label, creating the missing ones, at most maxNewLabels (422
// too_many_labels, before any is created).
func ensureLabels(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, plans []plan) (map[string]uuid.UUID, int, error) {
	existing, err := q.ListLabels(ctx, projectID)
	if err != nil {
		return nil, 0, err
	}
	ids := make(map[string]uuid.UUID, len(existing))
	for _, l := range existing {
		ids[strings.ToLower(l.Name)] = l.ID
	}
	var names []string
	want := map[string]bool{}
	for _, p := range plans {
		for _, n := range p.is.Labels {
			if k := strings.ToLower(n); !want[k] {
				if _, ok := ids[k]; !ok {
					want[k] = true
					names = append(names, n)
				}
			}
		}
	}
	if len(names) > maxNewLabels {
		return nil, 0, &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "too_many_labels", Message: MsgTooManyNewLabels}
	}
	for _, n := range names {
		id, err := uuid.NewV7()
		if err != nil {
			return nil, 0, err
		}
		if _, err := q.CreateLabel(ctx, dbq.CreateLabelParams{ID: id, ProjectID: projectID, Name: n, Color: defaultLabelHex}); err != nil {
			return nil, 0, fmt.Errorf("csvimport: create label: %w", err)
		}
		ids[strings.ToLower(n)] = id
	}
	return ids, len(names), nil
}

// linkRows is how many relations one statement inserts.
const linkRows = 5000

// insertLinks stores the links whose two ends were created by this run and
// are not Intake requests. The parser deduplicated them, dropped two-way
// cycles and capped each issue at relations.MaxPerItem; the items are new,
// so no other relation counts toward that cap. relates_to is stored once
// per unordered pair, ordered like relations.Create.
func insertLinks(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID, plans []plan, idByRef map[string]uuid.UUID, w *runWarnings) error {
	intake := map[string]bool{}
	for _, p := range plans {
		if p.intake {
			intake[p.is.Ref] = true
		}
	}
	rows := dbq.InsertImportedRelationsParams{ProjectID: projectID, CreatedBy: user.ID}
	flush := func() error {
		if len(rows.Ids) == 0 {
			return nil
		}
		if err := q.InsertImportedRelations(ctx, rows); err != nil {
			return fmt.Errorf("csvimport: insert relations: %w", err)
		}
		rows.Ids, rows.FromItemIds, rows.ToItemIds, rows.Kinds = nil, nil, nil, nil
		return nil
	}
	for _, p := range plans {
		for _, l := range p.is.Links {
			from, ok1 := idByRef[p.is.Ref]
			to, ok2 := idByRef[l.ToRef]
			if !ok1 || !ok2 {
				w.add(p.is.Line, "link_not_imported", "Tautan ke issue yang tidak ikut diimpor dilewati.")
				continue
			}
			if intake[p.is.Ref] || intake[l.ToRef] {
				w.add(p.is.Line, "link_intake", "Tautan dengan permintaan Intake dilewati.")
				continue
			}
			if l.Kind == LinkRelatesTo && from.String() > to.String() {
				from, to = to, from
			}
			id, err := uuid.NewV7()
			if err != nil {
				return err
			}
			rows.Ids = append(rows.Ids, id)
			rows.FromItemIds = append(rows.FromItemIds, from)
			rows.ToItemIds = append(rows.ToItemIds, to)
			rows.Kinds = append(rows.Kinds, l.Kind)
			if len(rows.Ids) == linkRows {
				if err := flush(); err != nil {
					return err
				}
			}
		}
	}
	return flush()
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
