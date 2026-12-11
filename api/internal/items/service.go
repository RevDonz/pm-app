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
	"pmapp/internal/rank"
	"pmapp/internal/richtext"
)

// InsertInput is the input of Insert, the single insert path shared by the
// create handler and the Trello importer.
type InsertInput struct {
	ProjectID        uuid.UUID
	Type, Title      string
	StatusID         *uuid.UUID
	Priority         string
	AssigneeIDs      []uuid.UUID
	LabelIDs         []uuid.UUID
	ModuleIDs        []uuid.UUID // validated by the caller under the project lock (ModulesInProject)
	DueDate          *time.Time
	StartDate        *time.Time // <= DueDate when both are set (checked by the caller)
	EstimatePoints   *int16     // 0-100
	ParentID         *uuid.UUID // validated by the caller under the project lock (checkParent)
	CycleID          *uuid.UUID // validated by the caller under the project lock (CheckCycle); never with Intake
	Description      json.RawMessage
	RequesterName    string
	RequesterEmail   string
	SortKey          string
	CreatedBy        uuid.UUID
	Intake           bool   // an intake request (spec §5.5): pending, in the first backlog (else unstarted) status; StatusID must be nil
	Imported         bool   // activity "imported", and no activity.created event
	SkipEvent        bool   // do not emit item.created
	ClientMutationID string // echoed in item.created
}

// Insert creates an item. The caller's tx must have started with
// projects.RequireWrite (the project row lock serialises number allocation and
// sort keys). It allocates the number, applies defaults, records the initial
// status in item_status_history (source create, or import), records the
// scope (source create) when the item is created in a cycle, adds the
// creator and assignees as followers, logs activity and emits item.created, or
// intake.created for an Intake request. Input values are assumed validated by
// the caller, except that the requester email is normalized and a default
// status, priority, type and sort key are filled in.
func Insert(ctx context.Context, tx pgx.Tx, in InsertInput) (DTO, error) {
	q := dbq.New(tx)
	email, err := NormalizeRequesterEmail(in.RequesterEmail)
	if err != nil {
		return DTO{}, err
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
			return DTO{}, errors.New("items: an intake request takes no status_id")
		}
		if in.CycleID != nil {
			return DTO{}, ErrItemInIntake()
		}
		st, err := intakeStatus(ctx, q, in.ProjectID)
		if err != nil {
			return DTO{}, err
		}
		statusID = &st
		pending := IntakePending
		intakeState = &pending
	}
	if statusID == nil {
		st, err := projects.StatusByCategory(ctx, q, in.ProjectID, "unstarted")
		if err != nil {
			return DTO{}, fmt.Errorf("items: default status: %w", err)
		}
		statusID = &st.ID
	}
	sortKey := in.SortKey
	if sortKey == "" {
		max, err := q.MaxItemSortKey(ctx, in.ProjectID)
		if err != nil {
			return DTO{}, err
		}
		if sortKey, err = rank.After(max); err != nil {
			return DTO{}, fmt.Errorf("items: next sort key: %w", err)
		}
	}
	var desc []byte
	var descText string
	if len(in.Description) > 0 {
		if err := richtext.ValidateDoc(in.Description); err != nil {
			return DTO{}, errInvalidDescription()
		}
		desc, descText = in.Description, richtext.PlainText(in.Description)
	}
	var name *string
	var emailPtr *string
	if email != "" {
		n := in.RequesterName
		if n == "" {
			n = localPart(email)
		}
		name, emailPtr = &n, &email
	} else if in.RequesterName != "" {
		// A name alone is stored; the requester flow keys off the email.
		n := in.RequesterName
		name = &n
	}
	var createMutationID *string
	if in.ClientMutationID != "" && !in.Imported {
		createMutationID = &in.ClientMutationID
	}
	num, err := q.NextItemNumber(ctx, in.ProjectID)
	if err != nil {
		return DTO{}, fmt.Errorf("items: next number: %w", err)
	}
	id, err := uuid.NewV7()
	if err != nil {
		return DTO{}, err
	}
	if err := q.InsertItem(ctx, dbq.InsertItemParams{
		ID: id, ProjectID: in.ProjectID, Number: int32(num.ItemSeq), Type: in.Type, Title: in.Title,
		Description: desc, DescriptionText: descText, StatusID: *statusID, Priority: in.Priority, SortKey: sortKey,
		DueDate: dateOf(in.DueDate), CreatedBy: in.CreatedBy, RequesterName: name, RequesterEmail: emailPtr,
		CreateMutationID: createMutationID, IntakeState: intakeState,
		StartDate: dateOf(in.StartDate), EstimatePoints: in.EstimatePoints, ParentID: in.ParentID,
		CycleID: in.CycleID,
	}); err != nil {
		return DTO{}, fmt.Errorf("items: insert: %w", err)
	}
	source := SourceCreate
	if in.Imported {
		source = SourceImport
	}
	if err := RecordStatus(ctx, tx, StatusChange{
		ProjectID: in.ProjectID, ItemID: id, To: *statusID, ActorUserID: &in.CreatedBy, Source: source,
	}); err != nil {
		return DTO{}, err
	}
	if in.CycleID != nil {
		if err := RecordScope(ctx, tx, ScopeChange{
			ProjectID: in.ProjectID, ItemID: id, CycleID: in.CycleID, EstimatePoints: in.EstimatePoints,
			ActorUserID: &in.CreatedBy, Source: ScopeCreate,
		}); err != nil {
			return DTO{}, err
		}
	}
	assignees := uniqueIDs(in.AssigneeIDs)
	for _, uid := range assignees {
		if err := q.InsertItemAssignee(ctx, dbq.InsertItemAssigneeParams{ItemID: id, UserID: uid}); err != nil {
			return DTO{}, err
		}
	}
	labels := uniqueIDs(in.LabelIDs)
	for _, lid := range labels {
		if err := q.InsertItemLabel(ctx, dbq.InsertItemLabelParams{ItemID: id, LabelID: lid}); err != nil {
			return DTO{}, err
		}
	}
	for _, mid := range uniqueIDs(in.ModuleIDs) {
		if err := q.InsertItemModule(ctx, dbq.InsertItemModuleParams{ItemID: id, ModuleID: mid}); err != nil {
			return DTO{}, err
		}
	}
	for _, uid := range append([]uuid.UUID{in.CreatedBy}, assignees...) {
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
	label, err := q.GetUserName(ctx, in.CreatedBy)
	if err != nil {
		return DTO{}, err
	}
	kind := "created"
	var data any
	if in.Imported {
		kind = "imported"
	} else {
		// The initial status, in the shape of status_changed's from/to.
		st, err := q.GetStatus(ctx, *statusID)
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

// intakeStatus is where a new intake request waits: the first backlog
// status of the project, else the first unstarted one.
func intakeStatus(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) (uuid.UUID, error) {
	st, err := projects.StatusByCategory(ctx, q, projectID, "backlog")
	if errors.Is(err, pgx.ErrNoRows) {
		st, err = projects.StatusByCategory(ctx, q, projectID, "unstarted")
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("items: intake status: %w", err)
	}
	return st.ID, nil
}

func errInvalidDescription() *httpx.Error {
	return unprocessable("invalid_description", "Deskripsi tidak valid")
}

// Opt is a JSON field that distinguishes absent from null.
type Opt[T any] struct {
	Set bool
	Val *T // nil when the JSON value was null
}

func (o *Opt[T]) UnmarshalJSON(b []byte) error {
	o.Set = true
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		o.Val = nil
		return nil
	}
	var v T
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	o.Val = &v
	return nil
}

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
	ExpectedVersion *int64          `json:"expected_version"`
	RequesterName   Opt[string]     `json:"requester_name"`
	RequesterEmail  Opt[string]     `json:"requester_email"`
	Bug             Opt[bugInput]   `json:"bug"`
	StatusID        json.RawMessage `json:"status_id"`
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
		if !int16PtrEq(cur.EstimatePoints, next.EstimatePoints) {
			log(KindEstimateChanged, map[string]any{"from": cur.EstimatePoints, "to": next.EstimatePoints})
		}
	}
	// Re-sending the current parent is no change and is not re-validated
	// (the parent may have been archived since).
	if req.ParentID.Set && !uuidPtrEq(req.ParentID.Val, cur.ParentID) {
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
	if req.CycleID.Set && !uuidPtrEq(req.CycleID.Val, cur.CycleID) {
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

	// Requester.
	oldEmail, oldName := strOr(cur.RequesterEmail), strOr(cur.RequesterName)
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
	st, err := q.GetStatusInfo(ctx, cur.StatusID)
	if err != nil {
		return DTO{}, err
	}
	if newEmail == "" && oldEmail != "" && st.Category == "awaiting_confirmation" {
		return DTO{}, unprocessable("requester_required", MsgRequesterRequired)
	}
	emailChanged := newEmail != oldEmail
	if emailChanged && newEmail != "" && !req.RequesterName.Set && oldName != "" {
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
	if emailChanged || newName != oldName {
		next.RequesterEmail, next.RequesterName = nil, nil
		if newEmail != "" {
			next.RequesterEmail = &newEmail
		}
		if newName != "" {
			next.RequesterName = &newName
		}
		log("requester_changed", map[string]any{
			"from": map[string]string{"name": oldName, "email": oldEmail},
			"to":   map[string]string{"name": newName, "email": newEmail},
		})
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
		!ptrEq(next.RequesterEmail, cur.RequesterEmail) || !ptrEq(next.RequesterName, cur.RequesterName) ||
		!ptrEq(next.BugSeverity, cur.BugSeverity) || !ptrEq(next.BugAppVersion, cur.BugAppVersion) ||
		!ptrEq(next.BugEnvironment, cur.BugEnvironment) || !ptrEq(next.BugSteps, cur.BugSteps) ||
		next.StartDate.Valid != cur.StartDate.Valid || !next.StartDate.Time.Equal(cur.StartDate.Time) ||
		!int16PtrEq(next.EstimatePoints, cur.EstimatePoints) || !uuidPtrEq(next.ParentID, cur.ParentID) ||
		!uuidPtrEq(next.CycleID, cur.CycleID)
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
	if !uuidPtrEq(next.CycleID, cur.CycleID) || !int16PtrEq(next.EstimatePoints, cur.EstimatePoints) {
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
		if err := q.InsertItemAssignee(ctx, dbq.InsertItemAssigneeParams{ItemID: cur.ID, UserID: uid}); err != nil {
			return DTO{}, err
		}
		if err := Follow(ctx, tx, cur.ID, uid); err != nil {
			return DTO{}, err
		}
		log("assignee_added", map[string]any{"user_id": uid})
	}
	for _, uid := range removedAssignees {
		log("assignee_removed", map[string]any{"user_id": uid})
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
	if emailChanged {
		if err := q.RevokeRequesterLinks(ctx, cur.ID); err != nil {
			return DTO{}, err
		}
	}
	actorID := user.ID
	for _, a := range acts {
		if err := LogActivity(ctx, tx, cur.ProjectID, &cur.ID, &actorID, user.Name, a.kind, a.data); err != nil {
			return DTO{}, err
		}
	}
	item, err := Load(ctx, q, cur.ID)
	if err != nil {
		return DTO{}, err
	}
	actor := Actor{UserID: &actorID, Label: user.Name, Kind: "member"}
	hookRan := false
	if len(addedAssignees) > 0 && h.hooks.OnAssigned != nil {
		hookRan = true
		if err := h.hooks.OnAssigned(ctx, tx, item, addedAssignees, actor); err != nil {
			return DTO{}, err
		}
	}
	if emailChanged && newEmail != "" && st.Category == "awaiting_confirmation" && h.hooks.OnRequesterEmailChanged != nil {
		hookRan = true
		if err := h.hooks.OnRequesterEmailChanged(ctx, tx, item); err != nil {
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
