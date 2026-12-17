package items

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/projects"
	"pmapp/internal/ptrs"
	"pmapp/internal/rank"
	"pmapp/internal/richtext"
)

// InsertInput is the input of Insert, the insert path shared by the create
// handler and the Trello importer, and of ImportBatch.Insert, the same path
// (prepareInsert) for many items of the CSV importers.
type InsertInput struct {
	ProjectID      uuid.UUID
	Type, Title    string
	StatusID       *uuid.UUID
	Priority       string
	AssigneeIDs    []uuid.UUID
	LabelIDs       []uuid.UUID
	ModuleIDs      []uuid.UUID // validated by the caller under the project lock (ModulesInProject)
	DueDate        *time.Time
	StartDate      *time.Time // <= DueDate when both are set (checked by the caller)
	EstimatePoints *int16     // 0-100
	ParentID       *uuid.UUID // validated by the caller under the project lock (checkParent)
	CycleID        *uuid.UUID // validated by the caller under the project lock (CheckCycle); never with Intake
	Description    json.RawMessage
	RequesterName  string
	RequesterEmail string
	// Requesters is the whole list (at most MaxRequesters, validated by
	// NormalizeRequesters); when set it replaces RequesterName/RequesterEmail,
	// which then must be empty. An intake request takes at most one.
	Requesters       []RequesterInput
	SortKey          string
	CreatedBy        uuid.UUID
	ActorLabel       string // label of the created activity (auth.User.ActorLabel); "" is the creator's name (importers)
	Intake           bool   // an intake request (spec §5.5): pending, in the first backlog (else unstarted) status; StatusID must be nil
	Imported         bool   // activity "imported", and no activity.created event
	SkipEvent        bool   // do not emit item.created
	ClientMutationID string // echoed in item.created

	// Importers only (Insert refuses them without Imported), spec §5.10.1.
	// CreatedAt is the original creation time (G46): work_items.created_at
	// and the first history row; nil is now. ResolvedAt is the original
	// done/cancelled time, read only with CreatedAt and a done or cancelled
	// target; nil is now. A time after now counts as nil, a ResolvedAt
	// without CreatedAt stands in for it (never dropped), and a ResolvedAt
	// before CreatedAt counts as CreatedAt, so the history stays in order.
	// updated_at is always the insert time.
	CreatedAt  *time.Time
	ResolvedAt *time.Time
	// ImportSource ("jira", "linear" or "trello") and ImportRef (the source's
	// own key) are both set or both empty (G51, G65). ImportRef is stored as
	// NormalizeImportRef makes it; a ref it refuses is 422
	// invalid_import_ref. The pair is unique per project, soft-deleted tasks
	// included: the caller skips refs that ImportedRefs reports, or the
	// insert fails with a unique violation.
	ImportSource string
	ImportRef    string
}

// importSources are the valid InsertInput.ImportSource values (the CHECK of
// migration 0032).
var importSources = map[string]bool{"jira": true, "linear": true, "trello": true}

// checkImport validates the import fields and returns the normalised ref.
// Import fields on a non-import insert, an unknown source and a ref without
// a source are programming errors (plain errors, 500). A source with an
// empty or invalid ref is the file's data: 422 invalid_import_ref
// (ErrImportRef), checked before anything else about the pair so such a row
// never becomes a 500.
func checkImport(in InsertInput) (string, error) {
	if !in.Imported && (in.CreatedAt != nil || in.ResolvedAt != nil || in.ImportSource != "" || in.ImportRef != "") {
		return "", errors.New("items: import fields on a non-import insert")
	}
	if in.ImportSource == "" {
		if in.ImportRef != "" {
			return "", errors.New("items: import_ref without import_source")
		}
		return "", nil
	}
	if !importSources[in.ImportSource] {
		return "", fmt.Errorf("items: unknown import source %q", in.ImportSource)
	}
	ref, err := NormalizeImportRef(in.ImportSource, in.ImportRef)
	if err != nil {
		return "", ErrImportRef()
	}
	return ref, nil
}

// pastOrNil is *t when it is not after now, else nil (now).
func pastOrNil(t *time.Time, now time.Time) *time.Time {
	if t == nil || t.After(now) {
		return nil
	}
	v := *t
	return &v
}

// ImportedRefs reports which of refs were already imported into the project
// from source, as ref -> soft-deleted (G51: a deleted import counts as a
// duplicate too, "sudah pernah diimpor (dihapus)"). The keys are the
// normalised refs (NormalizeImportRef); a ref it refuses cannot be stored
// and is left out. Refs not in the map are new. One query on
// work_items_import_ref_uq.
func ImportedRefs(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, source string, refs []string) (map[string]bool, error) {
	out := map[string]bool{}
	norm := make([]string, 0, len(refs))
	for _, r := range refs {
		if n, err := NormalizeImportRef(source, r); err == nil {
			norm = append(norm, n)
		}
	}
	if len(norm) == 0 {
		return out, nil
	}
	rows, err := q.ImportedRefs(ctx, dbq.ImportedRefsParams{ProjectID: projectID, ImportSource: source, Refs: norm})
	if err != nil {
		return nil, fmt.Errorf("items: imported refs: %w", err)
	}
	for _, r := range rows {
		out[r.ImportRef] = r.Deleted
	}
	return out, nil
}

// Insert creates an item. The caller's tx must have started with
// projects.RequireWrite (the project row lock serialises number allocation and
// sort keys). It allocates the number, applies defaults, records the initial
// status in item_status_history (source create, or import; an import with
// original dates may write two rows, initialStatuses), records the
// scope (source create) when the item is created in a cycle, adds the
// creator and assignees as followers, logs activity and emits item.created, or
// intake.created for an Intake request. Input values are assumed validated by
// the caller, except that the requester email is normalized and a default
// status, priority, type and sort key are filled in.
func Insert(ctx context.Context, tx pgx.Tx, in InsertInput) (DTO, error) {
	q := dbq.New(tx)
	p, err := prepareInsert(ctx, queryStatuses{q: q, projectID: in.ProjectID}, in, time.Now())
	if err != nil {
		return DTO{}, err
	}
	if p.row.SortKey == "" {
		max, err := q.MaxItemSortKey(ctx, in.ProjectID)
		if err != nil {
			return DTO{}, err
		}
		if p.row.SortKey, err = rank.After(max); err != nil {
			return DTO{}, fmt.Errorf("items: next sort key: %w", err)
		}
	}
	num, err := q.NextItemNumber(ctx, in.ProjectID)
	if err != nil {
		return DTO{}, fmt.Errorf("items: next number: %w", err)
	}
	p.row.Number = int32(num.ItemSeq)
	id := p.row.ID
	if err := q.InsertItem(ctx, p.row); err != nil {
		return DTO{}, fmt.Errorf("items: insert: %w", err)
	}
	for _, c := range p.history {
		if err := RecordStatus(ctx, tx, c); err != nil {
			return DTO{}, err
		}
	}
	if p.scope != nil {
		if err := RecordScope(ctx, tx, *p.scope); err != nil {
			return DTO{}, err
		}
	}
	for _, uid := range p.assignees {
		if err := q.InsertItemAssignee(ctx, dbq.InsertItemAssigneeParams{ItemID: id, UserID: uid}); err != nil {
			return DTO{}, err
		}
	}
	for _, lid := range p.labels {
		if err := q.InsertItemLabel(ctx, dbq.InsertItemLabelParams{ItemID: id, LabelID: lid}); err != nil {
			return DTO{}, err
		}
	}
	for _, mid := range p.modules {
		if err := q.InsertItemModule(ctx, dbq.InsertItemModuleParams{ItemID: id, ModuleID: mid}); err != nil {
			return DTO{}, err
		}
	}
	for i, r := range p.requesters {
		rid, err := uuid.NewV7()
		if err != nil {
			return DTO{}, err
		}
		if err := q.InsertItemRequester(ctx, dbq.InsertItemRequesterParams{ID: rid, ItemID: id, Name: r.Name, Email: r.Email, Position: int16(i)}); err != nil {
			return DTO{}, fmt.Errorf("items: insert requester: %w", err)
		}
	}
	for _, uid := range p.followers {
		if err := Follow(ctx, tx, id, uid); err != nil {
			return DTO{}, err
		}
	}
	item, err := Load(ctx, q, id)
	if err != nil {
		return DTO{}, err
	}
	if !in.SkipEvent {
		if err := EmitItemChange(ctx, tx, nil, item, &in.CreatedBy, in.ClientMutationID); err != nil {
			return DTO{}, err
		}
	}
	label := in.ActorLabel
	if label == "" {
		if label, err = q.GetUserName(ctx, in.CreatedBy); err != nil {
			return DTO{}, err
		}
	}
	kind := "created"
	var data any
	if in.Imported {
		kind = KindImported
	} else {
		// The initial status, in the shape of status_changed's from/to.
		st, err := q.GetStatus(ctx, p.row.StatusID)
		if err != nil {
			return DTO{}, fmt.Errorf("items: initial status: %w", err)
		}
		data = map[string]any{"status": map[string]any{"id": st.ID, "name": st.Name, "category": st.Category}}
	}
	if err := logActivity(ctx, tx, in.ProjectID, &id, &in.CreatedBy, label, kind, data, !in.Imported); err != nil {
		return DTO{}, err
	}
	return item, nil
}

// statusSource is what prepareInsert reads of the project's statuses: from
// the database per call (queryStatuses, Insert) or from one read per import
// (cachedStatuses, ImportBatch). byCategory is the first status of the
// category (projects.StatusByCategory); both answer pgx.ErrNoRows for none.
type statusSource interface {
	category(ctx context.Context, statusID uuid.UUID) (string, error)
	byCategory(ctx context.Context, category string) (uuid.UUID, error)
}

type queryStatuses struct {
	q         *dbq.Queries
	projectID uuid.UUID
}

func (s queryStatuses) category(ctx context.Context, id uuid.UUID) (string, error) {
	st, err := s.q.GetStatus(ctx, id)
	return st.Category, err
}

func (s queryStatuses) byCategory(ctx context.Context, category string) (uuid.UUID, error) {
	st, err := projects.StatusByCategory(ctx, s.q, s.projectID, category)
	return st.ID, err
}

// preparedInsert is everything Insert and ImportBatch.Insert write for one
// item, but the sort key (empty: the caller allocates it), the number and
// the activity. row.ID is set, and history and scope name it.
type preparedInsert struct {
	row                                   dbq.InsertItemParams
	history                               []StatusChange // in order; one or two rows
	scope                                 *ScopeChange   // nil: not in a cycle
	assignees, labels, modules, followers []uuid.UUID
	requesters                            []RequesterInput // the first one is mirrored in row
}

// prepareInsert validates in and applies every rule of an insert (see
// Insert) without writing anything.
func prepareInsert(ctx context.Context, statuses statusSource, in InsertInput, now time.Time) (preparedInsert, error) {
	var p preparedInsert
	ref, err := checkImport(in)
	if err != nil {
		return p, err
	}
	in.ImportRef = ref
	createdAt, resolvedAt := pastOrNil(in.CreatedAt, now), pastOrNil(in.ResolvedAt, now)
	if createdAt == nil && resolvedAt != nil {
		// Never drop an original resolution: it stands in for the missing
		// creation (csvimport.File.NormalizeDates warns about it).
		createdAt = resolvedAt
	}
	if createdAt != nil && resolvedAt != nil && resolvedAt.Before(*createdAt) {
		resolvedAt = createdAt
	}
	email, err := NormalizeRequesterEmail(in.RequesterEmail)
	if err != nil {
		return p, err
	}
	if in.Type == "" {
		in.Type = "task"
	}
	if in.Priority == "" {
		in.Priority = "none"
	}
	statusID := in.StatusID
	var intakeState *string
	if in.Intake {
		if statusID != nil {
			return p, errors.New("items: an intake request takes no status_id")
		}
		if in.CycleID != nil {
			return p, ErrItemInIntake()
		}
		st, err := intakeStatus(ctx, statuses)
		if err != nil {
			return p, err
		}
		statusID = &st
		pending := IntakePending
		intakeState = &pending
	}
	if statusID == nil {
		st, err := statuses.byCategory(ctx, "unstarted")
		if err != nil {
			return p, fmt.Errorf("items: default status: %w", err)
		}
		statusID = &st
	}
	var desc []byte
	var descText string
	if len(in.Description) > 0 {
		if err := richtext.ValidateDoc(in.Description); err != nil {
			return p, errInvalidDescription()
		}
		desc, descText = in.Description, richtext.PlainText(in.Description)
	}
	var name *string
	var emailPtr *string
	var list []RequesterInput
	switch {
	case len(in.Requesters) > 0:
		if in.RequesterName != "" || in.RequesterEmail != "" {
			return p, errors.New("items: requesters and requester_name/email together")
		}
		if in.Intake && len(in.Requesters) > 1 {
			return p, ErrIntakeSingleRequester()
		}
		norm, err := NormalizeRequesters(in.Requesters)
		if err != nil {
			return p, err
		}
		list = fillNames(norm, nil)
		name, emailPtr = mirror(list)
	case email != "":
		n := in.RequesterName
		if n == "" {
			n = localPart(email)
		}
		list = []RequesterInput{{Name: n, Email: email}}
		name, emailPtr = &n, &email
	case in.RequesterName != "":
		// A name alone is stored; the requester flow keys off the email.
		n := in.RequesterName
		name = &n
	}
	p.requesters = list
	var createMutationID *string
	if in.ClientMutationID != "" && !in.Imported {
		createMutationID = &in.ClientMutationID
	}
	id, err := uuid.NewV7()
	if err != nil {
		return p, err
	}
	p.row = dbq.InsertItemParams{
		ID: id, ProjectID: in.ProjectID, Type: in.Type, Title: in.Title,
		Description: desc, DescriptionText: descText, StatusID: *statusID, Priority: in.Priority, SortKey: in.SortKey,
		DueDate: dateOf(in.DueDate), CreatedBy: in.CreatedBy, RequesterName: name, RequesterEmail: emailPtr,
		CreateMutationID: createMutationID, IntakeState: intakeState,
		StartDate: dateOf(in.StartDate), EstimatePoints: in.EstimatePoints, ParentID: in.ParentID,
		CycleID: in.CycleID, ImportSource: strOrNil(in.ImportSource), ImportRef: strOrNil(in.ImportRef),
		CreatedAt: tsOf(createdAt),
	}
	source := SourceCreate
	if in.Imported {
		source = SourceImport
	}
	if p.history, err = initialStatuses(ctx, statuses, StatusChange{
		ProjectID: in.ProjectID, ItemID: id, To: *statusID, ActorUserID: &in.CreatedBy, Source: source, At: createdAt,
	}, resolvedAt); err != nil {
		return p, err
	}
	if in.CycleID != nil {
		p.scope = &ScopeChange{
			ProjectID: in.ProjectID, ItemID: id, CycleID: in.CycleID, EstimatePoints: in.EstimatePoints,
			ActorUserID: &in.CreatedBy, Source: ScopeCreate, At: createdAt,
		}
	}
	p.assignees, p.labels, p.modules = uniqueIDs(in.AssigneeIDs), uniqueIDs(in.LabelIDs), uniqueIDs(in.ModuleIDs)
	p.followers = append([]uuid.UUID{in.CreatedBy}, p.assignees...)
	return p, nil
}

// importOpenCategories are where an imported closed task starts (G46): the
// project's first unstarted status, else backlog (the spec's two), then, for
// a project whose custom statuses have neither, started and review. Never
// awaiting_confirmation: imports keep out of the requester flow (§5.10.1).
var importOpenCategories = []string{"unstarted", "backlog", "started", "review"}

// initialStatuses is the status history of a new item: one row at
// c.At (nil: now()). An import with an original creation time (c.At set,
// G46) whose target is done or cancelled gets two rows instead: the
// project's first open status (importOpenCategories) at c.At, then the
// target at resolvedAt (nil: now()). The burndown reads the category as a
// state per day (F27), so the task is open, i.e. remaining, from its
// creation until its resolution, and "Selesai" (G11) counts it on the
// resolution day. A project with no such open status gets the target alone
// at resolvedAt: before it the task has no state, and it is still counted
// on the right day; writing the closed target at c.At instead would finish
// the task on its creation day.
func initialStatuses(ctx context.Context, statuses statusSource, c StatusChange, resolvedAt *time.Time) ([]StatusChange, error) {
	if c.At == nil {
		return []StatusChange{c}, nil
	}
	target, err := statuses.category(ctx, c.To)
	if err != nil {
		return nil, fmt.Errorf("items: initial status: %w", err)
	}
	if !projects.IsClosedCategory(target) {
		return []StatusChange{c}, nil
	}
	var open uuid.UUID
	err = pgx.ErrNoRows
	for _, cat := range importOpenCategories {
		if open, err = statuses.byCategory(ctx, cat); !errors.Is(err, pgx.ErrNoRows) {
			break
		}
	}
	if errors.Is(err, pgx.ErrNoRows) {
		c.At = resolvedAt
		return []StatusChange{c}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("items: first open status: %w", err)
	}
	first := c
	first.To = open
	c.From, c.At = &open, resolvedAt
	return []StatusChange{first, c}, nil
}

func strOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// intakeStatus is where a new intake request waits: the first backlog
// status of the project, else the first unstarted one.
func intakeStatus(ctx context.Context, statuses statusSource) (uuid.UUID, error) {
	st, err := statuses.byCategory(ctx, "backlog")
	if errors.Is(err, pgx.ErrNoRows) {
		st, err = statuses.byCategory(ctx, "unstarted")
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("items: intake status: %w", err)
	}
	return st, nil
}

func errInvalidDescription() *httpx.Error {
	return unprocessable("invalid_description", "Deskripsi tidak valid")
}

// Opt is a JSON field that distinguishes absent from null (httpx.Opt).
type Opt[T any] = httpx.Opt[T]

// patchReq is the PATCH /api/items/{id} body. Status changes are rejected
// (use_move) by the handler before any DB work.
type patchReq struct {
	Title       *string      `json:"title"`
	Type        *string      `json:"type"`
	Priority    *string      `json:"priority"`
	DueDate     Opt[string]  `json:"due_date"`
	AssigneeIDs *[]uuid.UUID `json:"assignee_ids"`
	LabelIDs    *[]uuid.UUID `json:"label_ids"`
	// ModuleIDs is the full set of modules (spec §5.8); absent leaves it alone.
	ModuleIDs   *[]uuid.UUID         `json:"module_ids"`
	Description Opt[json.RawMessage] `json:"description"`
	// ExpectedDescriptionRev is required whenever description is present: it
	// is the description_rev the client edited. Fase-1 bundles never send it,
	// so they cannot overwrite a description (reload_required).
	ExpectedDescriptionRev *int32 `json:"expected_description_rev"`
	// ExpectedVersion is still accepted (Fase-1 bundles send it) but no
	// longer checked: the description conflict key is description_rev.
	ExpectedVersion *int64      `json:"expected_version"`
	RequesterName   Opt[string] `json:"requester_name"`
	RequesterEmail  Opt[string] `json:"requester_email"`
	// Requesters is the whole list (at most 10, unique by email); it excludes
	// requester_name and requester_email.
	Requesters Opt[[]RequesterInput] `json:"requesters"`
	Bug        Opt[bugInput]         `json:"bug"`
	StatusID   json.RawMessage       `json:"status_id"`
	// Fase 2 fields (spec §5.2). Only the Fase 2 web sends them; an older
	// bundle's PATCH leaves the stored values alone.
	StartDate      Opt[string]    `json:"start_date"`
	EstimatePoints Opt[int]       `json:"estimate_points"`
	ParentID       Opt[uuid.UUID] `json:"parent_id"`
	// CycleID (spec §5.7): a cycle of the item's project, or null; an
	// intake request cannot join one (409 item_in_intake).
	CycleID Opt[uuid.UUID] `json:"cycle_id"`
}

// MsgReloadRequired answers a description write from a client that does not
// know description_rev (a bundle from before the update).
const MsgReloadRequired = "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi."

// versionConflict carries the current full DTO for the 409 body: the client's
// conflict flow compares the descriptions.
type versionConflict struct{ item FullDTO }

func (versionConflict) Error() string { return "items: version conflict" }

func sameJSON(a, b []byte) bool {
	if len(a) == 0 || len(b) == 0 {
		return len(a) == len(b)
	}
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	return reflect.DeepEqual(x, y)
}

func ptrEq(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func strOr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// nameFromClearedEmail reports whether oldName belongs to an earlier address:
// the requester had one (oldEmail set), or the newest requester change cleared
// an address and left this name behind. A name typed without an email (or
// re-typed after the clear) is the user's choice and is kept.
func nameFromClearedEmail(ctx context.Context, q *dbq.Queries, itemID uuid.UUID, oldEmail, oldName string) (bool, error) {
	if oldEmail != "" {
		return true, nil
	}
	raw, err := q.LastRequesterChange(ctx, &itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var ch struct {
		From, To struct{ Name, Email string }
	}
	if json.Unmarshal(raw, &ch) != nil {
		return false, nil
	}
	return ch.From.Email != "" && ch.To.Email == "" && ch.To.Name == oldName, nil
}

// applyPatch applies req to the locked row cur. The tx must have started with
// RequireWrite and cur must come from LockItem. It returns the current DTO
// unchanged (no version bump, no event) when nothing differs.
func applyPatch(ctx context.Context, tx pgx.Tx, h *Handlers, user auth.User, cur dbq.LockItemRow, req patchReq, cmid string) (DTO, error) {
	q := dbq.New(tx)
	// An archived item is read-only for members (PATCH is always a member).
	// An intake request is editable (spec §5.5): its PATCH is intake.updated.
	if e := GateArchived(lockedRow(cur)); e != nil {
		return DTO{}, e
	}
	// The description write gate runs before any other work: nothing is
	// written and no event is emitted when it refuses.
	if req.Description.Set {
		if req.ExpectedDescriptionRev == nil {
			return DTO{}, &httpx.Error{Status: http.StatusConflict, Code: "reload_required", Message: MsgReloadRequired}
		}
		if *req.ExpectedDescriptionRev != cur.DescriptionRev {
			current, err := LoadFull(ctx, q, cur.ID)
			if err != nil {
				return DTO{}, err
			}
			return DTO{}, versionConflict{item: current}
		}
	}

	// A parent deleted without detaching (Fase 1.1 api, rollback window)
	// reads as no parent; any write of this row clears the stale pointer.
	liveParentID, err := liveParent(ctx, q, cur.ParentID)
	if err != nil {
		return DTO{}, err
	}
	cur.ParentID = liveParentID
	next := cur
	var acts []activityEntry
	log := func(kind string, data any) { acts = append(acts, activityEntry{kind, data}) }

	if req.Title != nil {
		t, e := normalizeTitle(*req.Title)
		if e != nil {
			return DTO{}, e
		}
		if t != cur.Title {
			next.Title = t
			log("title_changed", map[string]any{"from": cur.Title, "to": t})
		}
	}
	if req.Type != nil {
		if e := validType(*req.Type); e != nil {
			return DTO{}, e
		}
		if *req.Type != cur.Type {
			next.Type = *req.Type
			log("type_changed", map[string]any{"from": cur.Type, "to": *req.Type})
		}
	}
	if req.Priority != nil {
		if e := validPriority(*req.Priority); e != nil {
			return DTO{}, e
		}
		if *req.Priority != cur.Priority {
			next.Priority = *req.Priority
			log("priority_changed", map[string]any{"from": cur.Priority, "to": *req.Priority})
		}
	}
	if req.DueDate.Set {
		oldDue, newDue := (*string)(nil), (*string)(nil)
		if cur.DueDate.Valid {
			s := cur.DueDate.Time.Format(time.DateOnly)
			oldDue = &s
		}
		next.DueDate = dateOf(nil)
		if req.DueDate.Val != nil {
			t, e := parseDueDate(*req.DueDate.Val)
			if e != nil {
				return DTO{}, e
			}
			next.DueDate = dateOf(t)
			s := t.Format(time.DateOnly)
			newDue = &s
		}
		if !ptrEq(oldDue, newDue) {
			log("due_changed", map[string]any{"from": oldDue, "to": newDue})
		}
	}
	if req.StartDate.Set {
		next.StartDate = dateOf(nil)
		if req.StartDate.Val != nil {
			t, e := parseStartDate(*req.StartDate.Val)
			if e != nil {
				return DTO{}, e
			}
			next.StartDate = dateOf(t)
		}
		if from, to := dateString(cur.StartDate), dateString(next.StartDate); !ptrEq(from, to) {
			log(KindStartChanged, map[string]any{"from": from, "to": to})
		}
	}
	// Against the stored side when only one changes (spec §5.2). Checked only
	// when a date was sent, so an unrelated edit never fails on dates.
	if req.StartDate.Set || req.DueDate.Set {
		if e := checkDates(next.StartDate, next.DueDate); e != nil {
			return DTO{}, e
		}
	}
	if req.EstimatePoints.Set {
		next.EstimatePoints = nil
		if req.EstimatePoints.Val != nil {
			p, e := validEstimate(*req.EstimatePoints.Val)
			if e != nil {
				return DTO{}, e
			}
			next.EstimatePoints = p
		}
		if !ptrs.Equal(cur.EstimatePoints, next.EstimatePoints) {
			log(KindEstimateChanged, map[string]any{"from": cur.EstimatePoints, "to": next.EstimatePoints})
		}
	}
	// Re-sending the current parent is no change and is not re-validated
	// (the parent may have been archived since).
	if req.ParentID.Set && !ptrs.Equal(req.ParentID.Val, cur.ParentID) {
		if req.ParentID.Val != nil {
			if _, err := checkParent(ctx, q, cur.ID, cur.ProjectID, InIntake(cur.IntakeState), *req.ParentID.Val); err != nil {
				return DTO{}, err
			}
		}
		from, err := refOf(ctx, q, cur.ParentID)
		if err != nil {
			return DTO{}, err
		}
		to, err := refOf(ctx, q, req.ParentID.Val)
		if err != nil {
			return DTO{}, err
		}
		next.ParentID = req.ParentID.Val
		log(KindParentChanged, map[string]any{"from": from, "to": to})
	}
	// Re-sending the current cycle is no change and is not re-validated.
	if req.CycleID.Set && !ptrs.Equal(req.CycleID.Val, cur.CycleID) {
		if InIntake(cur.IntakeState) {
			return DTO{}, ErrItemInIntake()
		}
		if req.CycleID.Val != nil {
			if err := CheckCycle(ctx, q, cur.ProjectID, *req.CycleID.Val, h.today()); err != nil {
				return DTO{}, err
			}
		}
		next.CycleID = req.CycleID.Val
	}
	if req.Description.Set {
		if req.Description.Val == nil {
			next.Description, next.DescriptionText = nil, ""
		} else {
			if err := richtext.ValidateDoc(*req.Description.Val); err != nil {
				return DTO{}, errInvalidDescription()
			}
			if !sameJSON(cur.Description, *req.Description.Val) {
				next.Description = *req.Description.Val
				next.DescriptionText = richtext.PlainText(*req.Description.Val)
			}
		}
	}
	if req.Bug.Set {
		nb := &Bug{}
		if req.Bug.Val != nil {
			var e *httpx.Error
			if nb, e = req.Bug.Val.normalize(); e != nil {
				return DTO{}, e
			}
		}
		next.BugSeverity, next.BugAppVersion, next.BugEnvironment, next.BugSteps = nb.Severity, nb.AppVersion, nb.Environment, nb.Steps
	}

	// Requesters. The list is the truth (item_requesters); the old
	// requester_name/requester_email fields act on the FIRST requester, and
	// work_items keeps mirroring the first one.
	st, err := q.GetStatusInfo(ctx, cur.StatusID)
	if err != nil {
		return DTO{}, err
	}
	haveList, err := Requesters(ctx, q, cur.ID)
	if err != nil {
		return DTO{}, err
	}
	oldEmail, oldName := strOr(cur.RequesterEmail), strOr(cur.RequesterName)
	wantList := haveList
	nameOnly := ""
	switch {
	case req.Requesters.Set && (req.RequesterEmail.Set || req.RequesterName.Set):
		return DTO{}, unprocessable("requester_conflict", "Kirim requesters, atau requester_name dan requester_email, jangan keduanya")
	case req.Requesters.Set:
		var in []RequesterInput
		if req.Requesters.Val != nil {
			in = *req.Requesters.Val
		}
		norm, err := NormalizeRequesters(in)
		if err != nil {
			return DTO{}, err
		}
		wantList = fillNames(norm, haveList)
	case req.RequesterEmail.Set || req.RequesterName.Set:
		newEmail, newName := oldEmail, oldName
		if req.RequesterEmail.Set {
			newEmail = ""
			if req.RequesterEmail.Val != nil {
				n, err := NormalizeRequesterEmail(*req.RequesterEmail.Val)
				if err != nil {
					return DTO{}, err
				}
				newEmail = n
			}
		}
		if req.RequesterName.Set {
			newName = ""
			if req.RequesterName.Val != nil {
				n, e := normalizeRequesterName(*req.RequesterName.Val)
				if e != nil {
					return DTO{}, e
				}
				newName = n
			}
		}
		if newEmail != oldEmail && newEmail != "" && !req.RequesterName.Set && oldName != "" {
			// A name belongs to the address it came with: never greet a new address
			// with the previous requester's name. A name-only requester keeps it.
			stale, err := nameFromClearedEmail(ctx, q, cur.ID, oldEmail, oldName)
			if err != nil {
				return DTO{}, err
			}
			if stale {
				newName = ""
			}
		}
		if newEmail != "" && newName == "" {
			newName = localPart(newEmail)
		}
		wantList = append([]RequesterInput(nil), haveList...)
		switch {
		case newEmail == "" && len(wantList) > 0:
			wantList = wantList[1:] // clears the first requester
			nameOnly = newName
		case newEmail == "":
			nameOnly = newName // a name without an email
		case len(wantList) > 0:
			wantList[0] = RequesterInput{Name: newName, Email: newEmail}
		default:
			wantList = []RequesterInput{{Name: newName, Email: newEmail}}
		}
		if newEmail != "" {
			for i, w := range wantList {
				if i > 0 && w.Email == newEmail {
					return DTO{}, errDuplicateRequester()
				}
			}
		}
		if len(wantList) > 0 {
			nameOnly = ""
		}
	}
	if len(wantList) == 0 && len(haveList) > 0 && st.Category == "awaiting_confirmation" {
		return DTO{}, unprocessable("requester_required", MsgRequesterRequired)
	}
	if len(wantList) > 1 && InIntake(cur.IntakeState) {
		return DTO{}, ErrIntakeSingleRequester()
	}
	listChanged := !sameList(haveList, wantList)
	if len(wantList) > 0 {
		n, e := mirror(wantList)
		next.RequesterName, next.RequesterEmail = n, e
	} else {
		next.RequesterName, next.RequesterEmail = nil, nil
		switch {
		case req.Requesters.Set:
		case nameOnly != "":
			next.RequesterName = &nameOnly
		case len(haveList) == 0 && !req.RequesterEmail.Set && !req.RequesterName.Set:
			next.RequesterName = cur.RequesterName // a name-only requester stays
		}
	}
	var reqChange RequestersChange
	var reqActs []activityEntry
	if listChanged && len(haveList) <= 1 && len(wantList) <= 1 {
		// What the single requester API always logged (the previous web and
		// nameFromClearedEmail read it): requester_changed, whose "to" keeps a
		// name left behind when the address was cleared.
		reqActs = []activityEntry{{"requester_changed", map[string]any{
			"from": map[string]string{"name": oldName, "email": oldEmail},
			"to":   map[string]string{"name": strOr(next.RequesterName), "email": strOr(next.RequesterEmail)},
		}}}
	} else if listChanged {
		reqActs = requesterActivities(haveList, wantList, diffRequesters(haveList, wantList))
	} else if !ptrEq(next.RequesterName, cur.RequesterName) || !ptrEq(next.RequesterEmail, cur.RequesterEmail) {
		// A name-only requester changed (no list entry).
		reqActs = []activityEntry{{"requester_changed", map[string]any{
			"from": map[string]string{"name": oldName, "email": oldEmail},
			"to":   map[string]string{"name": strOr(next.RequesterName), "email": strOr(next.RequesterEmail)},
		}}}
	}
	for _, a := range reqActs {
		log(a.kind, a.data)
	}

	// Relations.
	var addedAssignees, removedAssignees []uuid.UUID
	if req.AssigneeIDs != nil {
		want, e := dedupeIDs(*req.AssigneeIDs, "invalid_assignee", "Penerima tugas tidak valid")
		if e != nil {
			return DTO{}, e
		}
		have, err := q.ListItemAssignees(ctx, []uuid.UUID{cur.ID})
		if err != nil {
			return DTO{}, err
		}
		haveIDs := make([]uuid.UUID, len(have))
		for i, a := range have {
			haveIDs[i] = a.UserID
		}
		// Only newly added ids are validated: existing assignments survive
		// deactivation and private-member removal.
		toAdd, _ := diffIDs(haveIDs, want)
		if len(toAdd) > 0 {
			ok, err := q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: cur.ProjectID, UserIds: toAdd})
			if err != nil {
				return DTO{}, err
			}
			if len(ok) != len(toAdd) {
				return DTO{}, unprocessable("invalid_assignee", "Penerima tugas tidak valid")
			}
		}
		addedAssignees, removedAssignees = diffIDs(haveIDs, want)
	}
	var addedLabels, removedLabels []uuid.UUID
	labelNames := map[uuid.UUID]string{}
	if req.LabelIDs != nil {
		want, e := dedupeIDs(*req.LabelIDs, "invalid_label", "Label tidak valid")
		if e != nil {
			return DTO{}, e
		}
		if len(want) > 0 {
			rows, err := q.LabelsInProject(ctx, dbq.LabelsInProjectParams{ProjectID: cur.ProjectID, LabelIds: want})
			if err != nil {
				return DTO{}, err
			}
			if len(rows) != len(want) {
				return DTO{}, unprocessable("invalid_label", "Label tidak valid")
			}
			for _, r := range rows {
				labelNames[r.ID] = r.Name
			}
		}
		have, err := q.ListItemLabels(ctx, []uuid.UUID{cur.ID})
		if err != nil {
			return DTO{}, err
		}
		haveIDs := make([]uuid.UUID, len(have))
		for i, l := range have {
			haveIDs[i] = l.LabelID
		}
		addedLabels, removedLabels = diffIDs(haveIDs, want)
		if len(removedLabels) > 0 {
			// Names of removed labels for the activity text.
			rows, err := q.LabelsInProject(ctx, dbq.LabelsInProjectParams{ProjectID: cur.ProjectID, LabelIds: removedLabels})
			if err != nil {
				return DTO{}, err
			}
			for _, r := range rows {
				labelNames[r.ID] = r.Name
			}
		}
	}

	var addedModules, removedModules []uuid.UUID
	moduleNames := map[uuid.UUID]string{}
	if req.ModuleIDs != nil {
		want, e := dedupeIDs(*req.ModuleIDs, "invalid_module", MsgInvalidModule)
		if e != nil {
			return DTO{}, e
		}
		have, err := q.ListItemModules(ctx, []uuid.UUID{cur.ID})
		if err != nil {
			return DTO{}, err
		}
		haveIDs := make([]uuid.UUID, len(have))
		for i, m := range have {
			haveIDs[i] = m.ModuleID
		}
		addedModules, removedModules = diffIDs(haveIDs, want)
		// Only newly added ids are validated, like assignees: a stored
		// membership never fails a later edit.
		names, e := moduleNamesIn(ctx, q, cur.ProjectID, append(append([]uuid.UUID{}, addedModules...), removedModules...))
		if e != nil {
			return DTO{}, e
		}
		moduleNames = names
		for _, id := range addedModules {
			if _, ok := moduleNames[id]; !ok {
				return DTO{}, unprocessable("invalid_module", MsgInvalidModule)
			}
		}
	}

	rowChanged := next.Title != cur.Title || next.Type != cur.Type || next.Priority != cur.Priority ||
		next.DueDate.Valid != cur.DueDate.Valid || !next.DueDate.Time.Equal(cur.DueDate.Time) || !bytes.Equal(next.Description, cur.Description) ||
		!ptrEq(next.RequesterEmail, cur.RequesterEmail) || !ptrEq(next.RequesterName, cur.RequesterName) || listChanged ||
		!ptrEq(next.BugSeverity, cur.BugSeverity) || !ptrEq(next.BugAppVersion, cur.BugAppVersion) ||
		!ptrEq(next.BugEnvironment, cur.BugEnvironment) || !ptrEq(next.BugSteps, cur.BugSteps) ||
		next.StartDate.Valid != cur.StartDate.Valid || !next.StartDate.Time.Equal(cur.StartDate.Time) ||
		!ptrs.Equal(next.EstimatePoints, cur.EstimatePoints) || !ptrs.Equal(next.ParentID, cur.ParentID) ||
		!ptrs.Equal(next.CycleID, cur.CycleID)
	if !rowChanged && len(addedAssignees)+len(removedAssignees)+len(addedLabels)+len(removedLabels)+len(addedModules)+len(removedModules) == 0 {
		return Load(ctx, q, cur.ID)
	}

	if err := q.UpdateItemFields(ctx, dbq.UpdateItemFieldsParams{
		ID: cur.ID, Title: next.Title, Type: next.Type, Priority: next.Priority, DueDate: next.DueDate,
		Description: next.Description, DescriptionText: next.DescriptionText,
		RequesterName: next.RequesterName, RequesterEmail: next.RequesterEmail,
		BugSeverity: next.BugSeverity, BugAppVersion: next.BugAppVersion, BugEnvironment: next.BugEnvironment, BugSteps: next.BugSteps,
		StartDate: next.StartDate, EstimatePoints: next.EstimatePoints, ParentID: next.ParentID,
		CycleID: next.CycleID,
	}); err != nil {
		return DTO{}, err
	}
	// The scope state after this PATCH, whenever the cycle or the estimate
	// changed (in a cycle or not: the row is the item's full state).
	if !ptrs.Equal(next.CycleID, cur.CycleID) || !ptrs.Equal(next.EstimatePoints, cur.EstimatePoints) {
		if err := RecordScope(ctx, tx, ScopeChange{
			ProjectID: cur.ProjectID, ItemID: cur.ID, CycleID: next.CycleID, EstimatePoints: next.EstimatePoints,
			ActorUserID: &user.ID, Source: ScopePatch,
		}); err != nil {
			return DTO{}, err
		}
	}
	if len(removedAssignees) > 0 {
		if err := q.DeleteItemAssignees(ctx, dbq.DeleteItemAssigneesParams{ItemID: cur.ID, UserIds: removedAssignees}); err != nil {
			return DTO{}, err
		}
	}
	for _, uid := range addedAssignees {
		if err := Assign(ctx, tx, cur.ID, uid); err != nil {
			return DTO{}, err
		}
		log(KindAssigneeAdded, map[string]any{"user_id": uid})
	}
	for _, uid := range removedAssignees {
		log(KindAssigneeRemoved, map[string]any{"user_id": uid})
	}
	if len(removedLabels) > 0 {
		if err := q.DeleteItemLabels(ctx, dbq.DeleteItemLabelsParams{ItemID: cur.ID, LabelIds: removedLabels}); err != nil {
			return DTO{}, err
		}
	}
	for _, lid := range addedLabels {
		if err := q.InsertItemLabel(ctx, dbq.InsertItemLabelParams{ItemID: cur.ID, LabelID: lid}); err != nil {
			return DTO{}, err
		}
		log("label_added", map[string]any{"label_id": lid, "name": labelNames[lid]})
	}
	for _, lid := range removedLabels {
		log("label_removed", map[string]any{"label_id": lid, "name": labelNames[lid]})
	}
	if len(removedModules) > 0 {
		if err := q.DeleteItemModules(ctx, dbq.DeleteItemModulesParams{ItemID: cur.ID, ModuleIds: removedModules}); err != nil {
			return DTO{}, err
		}
	}
	for _, mid := range addedModules {
		if err := q.InsertItemModule(ctx, dbq.InsertItemModuleParams{ItemID: cur.ID, ModuleID: mid}); err != nil {
			return DTO{}, err
		}
		log(KindModuleAdded, map[string]any{"module_id": mid, "name": moduleNames[mid]})
	}
	for _, mid := range removedModules {
		log(KindModuleRemoved, map[string]any{"module_id": mid, "name": moduleNames[mid]})
	}
	if listChanged {
		var err error
		if reqChange, err = writeRequesters(ctx, q, cur.ID, haveList, wantList); err != nil {
			return DTO{}, err
		}
	}
	actorID := user.ID
	for _, a := range acts {
		if err := LogActivity(ctx, tx, cur.ProjectID, &cur.ID, &actorID, user.ActorLabel(), a.kind, a.data); err != nil {
			return DTO{}, err
		}
	}
	item, err := Load(ctx, q, cur.ID)
	if err != nil {
		return DTO{}, err
	}
	actor := Actor{UserID: &actorID, Label: user.ActorLabel(), Kind: "member"}
	hookRan := false
	if len(addedAssignees) > 0 && h.hooks.OnAssigned != nil {
		hookRan = true
		if err := h.hooks.OnAssigned(ctx, tx, item, addedAssignees, actor); err != nil {
			return DTO{}, err
		}
	}
	if reqChange.Changed() && st.Category == "awaiting_confirmation" && h.hooks.OnRequestersChanged != nil {
		hookRan = true
		if err := h.hooks.OnRequestersChanged(ctx, tx, item, reqChange, actor); err != nil {
			return DTO{}, err
		}
	}
	if hookRan {
		// Hooks may add outbox rows or confirmation rounds, which are DTO fields.
		if item, err = Load(ctx, q, cur.ID); err != nil {
			return DTO{}, err
		}
	}
	// A PATCH never moves the item between board, archive and intake.
	if err := EmitItemChange(ctx, tx, &item, item, &actorID, cmid); err != nil {
		return DTO{}, err
	}
	return item, nil
}

type activityEntry struct {
	kind string
	data any
}

// Activity kinds of module membership (spec §5.8), data {"module_id","name"}.
const (
	KindModuleAdded   = "module_added"
	KindModuleRemoved = "module_removed"
)

// MsgInvalidModule is the message of every 422 invalid_module.
const MsgInvalidModule = "Modul tidak valid."

// moduleNamesIn returns id -> name of those ids that are modules of the
// project; an id missing from the result is not a module of the project.
func moduleNamesIn(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]string, *httpx.Error) {
	out := map[uuid.UUID]string{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.ModulesInProject(ctx, dbq.ModulesInProjectParams{ProjectID: projectID, ModuleIds: ids})
	if err != nil {
		return nil, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan"}
	}
	for _, r := range rows {
		out[r.ID] = r.Name
	}
	return out, nil
}
