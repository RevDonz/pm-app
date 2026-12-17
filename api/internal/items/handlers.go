package items

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/access"
	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/wib"
)

// Handlers serves the item endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	hooks    Hooks
	mut      *mutation.Runner
	comments func(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]any, error) // nil: no comments
	now      func() time.Time                                                           // "today" (WIB) for the ended-cycle rule
}

// WithClock replaces the clock the ended-cycle rule reads (tests). It
// returns h.
func (h *Handlers) WithClock(now func() time.Time) *Handlers {
	h.now = now
	return h
}

// today is the WIB date now.
func (h *Handlers) today() time.Time { return wib.Today(h.now()) }

// WithCommentLoader sets how GET /items/{id} loads the item's comments (the
// comments package imports items, so it is injected). It returns h.
func (h *Handlers) WithCommentLoader(f func(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]any, error)) *Handlers {
	h.comments = f
	return h
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher, hooks Hooks) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, hooks: hooks, now: time.Now,
		mut: mutation.NewRunner(pool, notify, "items").WithErrorMapper(versionConflictBody)}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/projects/{id}/items", h.create)
		r.Get("/items/{id}", h.get)
		r.Patch("/items/{id}", h.patch)
		r.Delete("/items/{id}", h.delete)
	})
}

// versionConflictBody maps versionConflict to 409 {error, item}.
func versionConflictBody(err error) (int, any, bool) {
	var vc versionConflict
	if !errors.As(err, &vc) {
		return 0, nil, false
	}
	return http.StatusConflict, map[string]any{
		"error": map[string]string{"code": "version_conflict", "message": "Task sudah diubah orang lain. Muat ulang lalu coba lagi."},
		"item":  vc.item,
	}, true
}

// hidden maps the project-level 404 to the item-level one so a hidden item and
// an unknown item look the same.
func hidden(e *httpx.Error) error {
	if e.Status == http.StatusNotFound {
		return mutation.ErrItemNotFound()
	}
	return e
}

// itemProject resolves the project of an item with a plain read. project_id is immutable.
func (h *Handlers) itemProject(w http.ResponseWriter, r *http.Request) (itemID, projectID uuid.UUID, ok bool) {
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return uuid.Nil, uuid.Nil, false
	}
	projectID, err = dbq.New(h.pool).GetItemProjectID(r.Context(), itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return uuid.Nil, uuid.Nil, false
	}
	if err != nil {
		h.mut.WriteError(w, r, err)
		return uuid.Nil, uuid.Nil, false
	}
	return itemID, projectID, true
}

type createReq struct {
	Type           string      `json:"type"`
	Title          string      `json:"title"`
	StatusID       *uuid.UUID  `json:"status_id"`
	Priority       string      `json:"priority"`
	AssigneeIDs    []uuid.UUID `json:"assignee_ids"`
	LabelIDs       []uuid.UUID `json:"label_ids"`
	ModuleIDs      []uuid.UUID `json:"module_ids"`
	DueDate        *string     `json:"due_date"`
	RequesterName  Opt[string] `json:"requester_name"`
	RequesterEmail Opt[string] `json:"requester_email"`
	// Requesters is the whole list (at most 10); it excludes requester_name
	// and requester_email.
	Requesters Opt[[]RequesterInput] `json:"requesters"`
	SortKey    string                `json:"sort_key"`
	// Intake creates a request in the intake queue instead of a board item
	// (spec §5.5). It picks its own status: status_id with it is 422.
	Intake bool `json:"intake"`
	// Fase 2 fields (spec §5.2): start_date <= due_date, estimate 0-100, and
	// parent_id an active task of the project that is not a sub-task.
	StartDate      *string    `json:"start_date"`
	EstimatePoints *int       `json:"estimate_points"`
	ParentID       *uuid.UUID `json:"parent_id"`
	// CycleID (spec §5.7): absent means "inherit the parent's cycle" when
	// parent_id is set (Ruling B3) and none otherwise; an explicit null
	// means none. Refused for an intake request (409 item_in_intake).
	CycleID Opt[uuid.UUID] `json:"cycle_id"`
}

// optOr is the value of o, "" when the key was absent or null.
func optOr(o Opt[string]) string {
	if o.Val == nil {
		return ""
	}
	return *o.Val
}

// errTokenRequesterData is the G61 refusal by token of any key the decoder
// maps to a requester field, whatever its value or spelling (Opt.Set):
// requester data, and the emails it leads to, change only through the app.
func errTokenRequesterData() *httpx.Error {
	return auth.TokenNotAllowed("Data pemohon hanya bisa diubah lewat aplikasi.")
}

// prepareCreate validates a decoded create body. The handler answers its
// error only after RequireWrite (and the token checks), so a hidden project
// answers like a missing one whatever the body.
func prepareCreate(req createReq, user auth.User, pid uuid.UUID, cmid string) (InsertInput, error) {
	var in InsertInput
	var e *httpx.Error
	if req.Intake && req.StatusID != nil {
		return in, unprocessable("invalid_status", "Status tidak valid")
	}
	in = InsertInput{ProjectID: pid, CreatedBy: user.ID, ActorLabel: user.ActorLabel(), StatusID: req.StatusID, SortKey: req.SortKey, ClientMutationID: cmid,
		Type: req.Type, Priority: req.Priority, Intake: req.Intake}
	if in.Title, e = normalizeTitle(req.Title); e != nil {
		return in, e
	}
	if in.Type == "" {
		in.Type = "task"
	}
	if e := validType(in.Type); e != nil {
		return in, e
	}
	if in.Priority == "" {
		in.Priority = "none"
	}
	if e := validPriority(in.Priority); e != nil {
		return in, e
	}
	if req.DueDate != nil {
		if in.DueDate, e = parseDueDate(*req.DueDate); e != nil {
			return in, e
		}
	}
	if req.StartDate != nil {
		if in.StartDate, e = parseStartDate(*req.StartDate); e != nil {
			return in, e
		}
	}
	if e := checkDates(dateOf(in.StartDate), dateOf(in.DueDate)); e != nil {
		return in, e
	}
	if req.EstimatePoints != nil {
		if in.EstimatePoints, e = validEstimate(*req.EstimatePoints); e != nil {
			return in, e
		}
	}
	in.ParentID = req.ParentID
	if in.SortKey != "" {
		if e := validSortKey(in.SortKey); e != nil {
			return in, e
		}
	}
	// Opt, so the handler can tell a present key (null included) from an
	// absent one (G61); null and absent both mean "no requester".
	if in.RequesterName, e = normalizeRequesterName(optOr(req.RequesterName)); e != nil {
		return in, e
	}
	email, err := NormalizeRequesterEmail(optOr(req.RequesterEmail))
	if err != nil {
		return in, err
	}
	in.RequesterEmail = email
	if req.Requesters.Set && req.Requesters.Val != nil && len(*req.Requesters.Val) > 0 {
		if in.RequesterName != "" || email != "" {
			return in, unprocessable("requester_conflict", "Kirim requesters, atau requester_name dan requester_email, jangan keduanya")
		}
		if in.Requesters, err = NormalizeRequesters(*req.Requesters.Val); err != nil {
			return in, err
		}
		if req.Intake && len(in.Requesters) > 1 {
			return in, ErrIntakeSingleRequester()
		}
	}
	if in.AssigneeIDs, e = dedupeIDs(req.AssigneeIDs, "invalid_assignee", "Penerima tugas tidak valid"); e != nil {
		return in, e
	}
	if in.LabelIDs, e = dedupeIDs(req.LabelIDs, "invalid_label", "Label tidak valid"); e != nil {
		return in, e
	}

	if in.ModuleIDs, e = dedupeIDs(req.ModuleIDs, "invalid_module", MsgInvalidModule); e != nil {
		return in, e
	}

	return in, nil
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, access.ErrProjectNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	// The body is answered only after the project is found and writable by
	// the principal (no existence oracle), then the token's requester rule
	// (G61), then validation.
	var req createReq
	var in InsertInput
	var prepErr error
	bodyErr := httpx.DecodeJSON(r, &req)
	if bodyErr == nil {
		in, prepErr = prepareCreate(req, user, pid, cmid)
	}
	var out DTO
	replay := false
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		if bodyErr != nil {
			return bodyErr
		}
		if user.Token != nil && (req.RequesterName.Set || req.RequesterEmail.Set || req.Requesters.Set) {
			return errTokenRequesterData() // G61, as in patch
		}
		if prepErr != nil {
			return prepErr
		}
		q := dbq.New(tx)
		// A retry of the same quick-add (same creator, same mutation id) gets
		// the existing item back. The project lock taken above serialises
		// concurrent retries, so the lookup cannot miss a row being inserted.
		if cmid != "" {
			prev, err := q.GetItemByCreateMutationID(ctx, dbq.GetItemByCreateMutationIDParams{
				ProjectID: pid, CreatedBy: user.ID, CreateMutationID: &cmid})
			if err == nil {
				if prev.DeletedAt.Valid {
					return mutation.ErrItemNotFound()
				}
				if out, err = Load(ctx, q, prev.ID); err != nil {
					return err
				}
				replay = true
				return nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		if in.StatusID != nil {
			st, err := q.GetStatusInfo(ctx, *in.StatusID)
			if errors.Is(err, pgx.ErrNoRows) || (err == nil && st.ProjectID != pid) {
				return unprocessable("invalid_status", "Status tidak valid")
			}
			if err != nil {
				return err
			}
			switch st.Category {
			case "awaiting_confirmation", "done", "cancelled":
				return unprocessable("invalid_initial_status", "Buat task di kolom lain dulu, lalu pindahkan")
			}
		}
		if len(in.AssigneeIDs) > 0 {
			ok, err := q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: pid, UserIds: in.AssigneeIDs})
			if err != nil {
				return err
			}
			if len(ok) != len(in.AssigneeIDs) {
				return unprocessable("invalid_assignee", "Penerima tugas tidak valid")
			}
		}
		if len(in.LabelIDs) > 0 {
			ok, err := q.LabelsInProject(ctx, dbq.LabelsInProjectParams{ProjectID: pid, LabelIds: in.LabelIDs})
			if err != nil {
				return err
			}
			if len(ok) != len(in.LabelIDs) {
				return unprocessable("invalid_label", "Label tidak valid")
			}
		}
		if len(in.ModuleIDs) > 0 {
			names, e := moduleNamesIn(ctx, q, pid, in.ModuleIDs)
			if e != nil {
				return e
			}
			if len(names) != len(in.ModuleIDs) {
				return unprocessable("invalid_module", MsgInvalidModule)
			}
		}
		if req.CycleID.Val != nil {
			if in.Intake {
				return ErrItemInIntake()
			}
			if err := CheckCycle(ctx, q, pid, *req.CycleID.Val, h.today()); err != nil {
				return err
			}
			in.CycleID = req.CycleID.Val
		}
		if in.ParentID != nil {
			parent, err := checkParent(ctx, q, uuid.Nil, pid, in.Intake, *in.ParentID)
			if err != nil {
				return err
			}
			// Ruling B3: a sub-task inherits its parent's cycle at creation
			// only, when the request has no cycle_id key (the sub-task
			// quick-add); an explicit null keeps it out of any cycle. Later
			// the two are independent. Modules are never inherited. The
			// parent is never an intake request (checkParent), and its
			// cycle is of this project. A parent's cycle that has ended is
			// not passed on (ruling F31: nothing is added to an ended
			// cycle); the sub-task is then created in no cycle.
			if !req.CycleID.Set && parent.CycleID != nil {
				open, err := CycleOpen(ctx, q, pid, *parent.CycleID, h.today())
				if err != nil {
					return err
				}
				if open {
					in.CycleID = parent.CycleID
				}
			}
		}
		// The event is emitted after the hooks so it carries what they changed.
		in.SkipEvent = true
		item, err := Insert(ctx, tx, in)
		if err != nil {
			return err
		}
		if len(item.AssigneeIDs) > 0 && h.hooks.OnAssigned != nil {
			actor := Actor{UserID: &user.ID, Label: user.ActorLabel(), Kind: "member"}
			if err := h.hooks.OnAssigned(ctx, tx, item, item.AssigneeIDs, actor); err != nil {
				return err
			}
			if item, err = Load(ctx, q, item.ID); err != nil {
				return err
			}
		}
		// item.created, or intake.created for an intake request.
		if err := EmitItemChange(ctx, tx, nil, item, &user.ID, cmid); err != nil {
			return err
		}
		out = item
		return nil
	}) {
		return
	}
	if replay {
		httpx.WriteJSON(w, http.StatusOK, out)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, out)
}

func (h *Handlers) get(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, pid, ok := h.itemProject(w, r)
	if !ok {
		return
	}
	var resp struct {
		Item     FullDTO    `json:"item"`
		Comments []any      `json:"comments"`
		Activity []Activity `json:"activity"`
	}
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return hidden(e)
		}
		item, err := LoadFull(ctx, q, itemID)
		if errors.Is(err, ErrNotFound) {
			return mutation.ErrItemNotFound()
		}
		if err != nil {
			return err
		}
		act, err := ListActivity(ctx, q, itemID)
		if err != nil {
			return err
		}
		resp.Item, resp.Activity, resp.Comments = item, act, []any{}
		if h.comments != nil {
			if resp.Comments, err = h.comments(ctx, q, itemID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// lockedItem runs the mutation prologue: RequireWrite on the project first,
// then the item row FOR UPDATE.
func lockedItem(ctx context.Context, tx pgx.Tx, user auth.User, pid, itemID uuid.UUID) (dbq.LockItemRow, error) {
	if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
		return dbq.LockItemRow{}, hidden(e)
	}
	row, err := dbq.New(tx).LockItem(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.LockItemRow{}, mutation.ErrItemNotFound()
	}
	return row, err
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	cmid, e := mutation.ID(r) // the same answer for every item, so no oracle
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	// The body is answered only after the item is found and writable by the
	// principal: a hidden item answers exactly like a missing one, whatever
	// the body (no existence oracle; spec §5.8.4 check order).
	var req patchReq
	bodyErr := httpx.DecodeJSON(r, &req)
	// A PATCH that carried description answers with the full DTO (the
	// client's editor needs the stored doc and its new rev); any other PATCH
	// answers lean.
	var out any
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return mutation.ErrItemNotFound()
		}
		if err != nil {
			return err
		}
		cur, err := lockedItem(ctx, tx, user, pid, itemID)
		if err != nil {
			return err
		}
		if bodyErr != nil {
			return bodyErr
		}
		// G61, from what the decoder populated (Opt.Set is true for any key
		// it mapped onto the field, null included, whatever its spelling).
		if user.Token != nil && (req.RequesterName.Set || req.RequesterEmail.Set || req.Requesters.Set) {
			return errTokenRequesterData()
		}
		if req.StatusID != nil {
			return unprocessable("use_move", "Ubah status lewat pemindahan kartu (move)")
		}
		item, err := applyPatch(ctx, tx, h, user, cur, req, cmid)
		if err != nil {
			return err
		}
		out = item
		if req.Description.Set {
			out, err = withDescription(ctx, dbq.New(tx), item)
		}
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, pid, ok := h.itemProject(w, r)
	if !ok {
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := lockedItem(ctx, tx, user, pid, itemID); err != nil {
			return err
		}
		q := dbq.New(tx)
		before, err := Load(ctx, q, itemID)
		if err != nil {
			return err
		}
		// Sub-tasks are released, not deleted (spec §5.2).
		if err := detachChildren(ctx, tx, before, user.ID, user.ActorLabel(), cmid); err != nil {
			return err
		}
		ver, err := q.SoftDeleteItem(ctx, itemID)
		if err != nil {
			return err
		}
		// The burndown counts it out of its cycle from now on (removed).
		// cycle_id stays on the row: the history keeps where it was.
		if before.CycleID != nil {
			if err := RecordScope(ctx, tx, ScopeChange{
				ProjectID: before.ProjectID, ItemID: itemID, CycleID: before.CycleID, EstimatePoints: before.EstimatePoints,
				Removed: true, ActorUserID: &user.ID, Source: ScopeItemDelete,
			}); err != nil {
				return err
			}
		}
		// A deleted item must not be confirmable, auto-closed or emailed.
		if err := q.RevokeRequesterLinks(ctx, itemID); err != nil {
			return err
		}
		if err := q.CancelPendingConfirmations(ctx, itemID); err != nil {
			return err
		}
		if err := q.CancelUnsentRequesterEmails(ctx, &itemID); err != nil {
			return err
		}
		after := Removed(before)
		after.Version = ver
		for _, hook := range h.hooks.OnDelete {
			if err := hook(ctx, tx, after); err != nil {
				return err
			}
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "task.deleted", ActorID: user.ID, ActorLabel: user.ActorLabel(), TargetType: "task", TargetID: itemID, ProjectID: before.ProjectID,
			Data: map[string]any{"title": before.Title, "item_key": before.Key}}); err != nil {
			return err
		}
		return EmitItemChange(ctx, tx, &before, after, &user.ID, cmid)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
