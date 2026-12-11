// Package intake serves the intake actions (spec §5.5). The requests
// themselves are work_items with intake_state set: they are created through
// POST /api/projects/{id}/items with "intake": true (package items), listed in
// snapshot.intake, and moved only by the intake functions of package
// workflow. Every action answers {id, version} (never a DTO: the client
// applies the event echo to its store).
package intake

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/comments"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/relations"
	"pmapp/internal/richtext"
	"pmapp/internal/wib"
	"pmapp/internal/workflow"
)

// Handlers serves the intake endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	wf       *workflow.Service
	comments *comments.Service
	mut      *mutation.Runner
	now      func() time.Time
}

// NewHandlers returns the intake handlers; d may be nil.
// cs stores the reason of a decline as an internal comment.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, wf *workflow.Service, cs *comments.Service, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, wf: wf, comments: cs, now: time.Now,
		mut: mutation.NewRunner(pool, notify, "intake").WithErrorMapper(mapError)}
}

// WithClock replaces the clock the snooze date is validated against (tests).
func (h *Handlers) WithClock(now func() time.Time) *Handlers {
	h.now = now
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/intake/accept", h.accept)
		r.Post("/items/{id}/intake/decline", h.decline)
		r.Post("/items/{id}/intake/snooze", h.snooze)
		r.Post("/items/{id}/intake/reopen", h.reopen)
		r.Post("/items/{id}/intake/duplicate", h.duplicate)
		r.Get("/projects/{id}/intake", h.list)
	})
}

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

func errInvalidStatus() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_status", Message: "Status tidak valid"}
}

// mapError answers items.ErrNotFound (the item was deleted between the plain
// project read and the item lock) as 404 item_not_found.
func mapError(err error) (int, any, bool) {
	if !errors.Is(err, items.ErrNotFound) {
		return 0, nil, false
	}
	e := itemNotFound()
	return e.Status, map[string]any{"error": map[string]string{"code": e.Code, "message": e.Message}}, true
}

// versionResp is the answer of every intake action.
type versionResp struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

type acceptReq struct {
	StatusID   *uuid.UUID `json:"status_id"`
	AssignToMe bool       `json:"assign_to_me"`
	CycleID    *uuid.UUID `json:"cycle_id"` // optional: the cycle the task joins
}

// accept serves POST /api/items/{id}/intake/accept {"status_id",
// "assign_to_me", "cycle_id"}: workflow.AcceptIntake for the session user. A hidden or
// unknown item is 404 item_not_found, the same answer either way.
func (h *Handlers) accept(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req acceptReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.StatusID == nil {
		httpx.WriteError(w, errInvalidStatus())
		return
	}
	var out versionResp
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := begin(ctx, tx, user, itemID); err != nil {
			return err
		}
		ver, err := h.wf.AcceptIntake(ctx, tx, workflow.AcceptInput{
			ItemID: itemID, StatusID: *req.StatusID, AssignToMe: req.AssignToMe, CycleID: req.CycleID,
			Today:            wib.Today(h.now()),
			Actor:            items.Actor{UserID: &user.ID, Label: user.Name, Kind: "member"},
			ClientMutationID: cmid,
		})
		if err != nil {
			return err
		}
		out = versionResp{ID: itemID, Version: ver}
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// begin resolves the item's project with a plain read (project_id is
// immutable) and authorises the user with RequireWrite, which locks the
// project row first; the workflow function locks the item after it. A hidden
// project answers 404 item_not_found, like an unknown item.
func begin(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID) error {
	pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return itemNotFound()
	}
	if err != nil {
		return err
	}
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return itemNotFound()
		}
		return e
	}
	return nil
}

// MaxReasonRunes is the longest decline reason.
const MaxReasonRunes = 1000

// maxSnoozeDays is how far ahead a request can be snoozed.
const maxSnoozeDays = 365

func errInvalidReason() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_reason", Message: "Alasan maksimal 1000 karakter."}
}

func errInvalidSnooze() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_snooze", Message: "Pilih tanggal setelah hari ini."}
}

func errInvalidState() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_state", Message: "Keadaan tidak valid."}
}

func errInvalidCursor() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_cursor", Message: "cursor tidak valid"}
}

func projectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

// act runs one intake action of the session user: the item id and the
// mutation id are parsed, the project is authorised (RequireWrite) and fn
// returns the item's new version. The answer is {id, version}.
func (h *Handlers) act(w http.ResponseWriter, r *http.Request,
	fn func(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, cmid string) (int64, error)) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	h.actWith(w, r, user, itemID, cmid, fn)
}

func (h *Handlers) actWith(w http.ResponseWriter, r *http.Request, user auth.User, itemID uuid.UUID, cmid string,
	fn func(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, cmid string) (int64, error)) {
	var out versionResp
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := begin(ctx, tx, user, itemID); err != nil {
			return err
		}
		ver, err := fn(ctx, tx, user, itemID, cmid)
		if err != nil {
			return err
		}
		out = versionResp{ID: itemID, Version: ver}
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func memberActor(user auth.User) items.Actor {
	return items.Actor{UserID: &user.ID, Label: user.Name, Kind: "member"}
}

type declineReq struct {
	Reason          *string `json:"reason"`
	NotifyRequester *bool   `json:"notify_requester"`
}

// decline serves POST /api/items/{id}/intake/decline {"reason"?,
// "notify_requester"?}: workflow.DeclineIntake, and a non-empty reason is
// stored in the same tx as an internal member comment (not to the requester).
// The body may be empty.
func (h *Handlers) decline(w http.ResponseWriter, r *http.Request) {
	var req declineReq
	if r.ContentLength != 0 {
		if e := httpx.DecodeJSON(r, &req); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	reason := ""
	if req.Reason != nil {
		reason = strings.TrimSpace(*req.Reason)
	}
	if utf8.RuneCountInString(reason) > MaxReasonRunes {
		httpx.WriteError(w, errInvalidReason())
		return
	}
	h.act(w, r, func(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, cmid string) (int64, error) {
		ver, err := h.wf.DeclineIntake(ctx, tx, workflow.DeclineInput{
			ItemID: itemID, NotifyRequester: req.NotifyRequester, Reason: reason,
			Actor: memberActor(user), ClientMutationID: cmid,
		})
		if err != nil {
			return 0, err
		}
		if reason != "" {
			// The item is locked by the decline; the comment never bumps the
			// version (internal, not to the requester).
			if _, err := h.comments.Create(ctx, tx, user, itemID, richtext.DocFromText(reason), false, cmid); err != nil {
				return 0, err
			}
		}
		return ver, nil
	})
}

type snoozeReq struct {
	Until string `json:"until"`
}

// snooze serves POST /api/items/{id}/intake/snooze {"until":"YYYY-MM-DD"}:
// today (WIB, computed in Go) < until <= today + 365 days, else 422
// invalid_snooze.
func (h *Handlers) snooze(w http.ResponseWriter, r *http.Request) {
	var req snoozeReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	until, err := wib.Parse(req.Until)
	today := wib.Today(h.now())
	if err != nil || !until.After(today) || until.After(today.AddDate(0, 0, maxSnoozeDays)) {
		httpx.WriteError(w, errInvalidSnooze())
		return
	}
	h.act(w, r, func(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, cmid string) (int64, error) {
		return h.wf.SnoozeIntake(ctx, tx, itemID, until, memberActor(user), cmid)
	})
}

// reopen serves POST /api/items/{id}/intake/reopen.
func (h *Handlers) reopen(w http.ResponseWriter, r *http.Request) {
	h.act(w, r, func(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, cmid string) (int64, error) {
		return h.wf.ReopenIntake(ctx, tx, itemID, memberActor(user), cmid)
	})
}

// KindIntakeDuplicate is the activity logged on the declined request:
// {"item":{"id","key"}} names the task it duplicates.
const KindIntakeDuplicate = "intake_duplicate"

type duplicateReq struct {
	ItemID          uuid.UUID `json:"item_id"`
	NotifyRequester *bool     `json:"notify_requester"`
}

// duplicate serves POST /api/items/{id}/intake/duplicate {"item_id",
// "notify_requester"?}: decline the request (workflow.DeclineIntake, no
// reason), then a duplicate_of relation from it to the active task item_id of
// the same project: the one relation an intake request may start (spec §5.2),
// which the general relation endpoint refuses. All in one tx: an unusable
// target (422 invalid_relation) leaves the request untouched.
func (h *Handlers) duplicate(w http.ResponseWriter, r *http.Request) {
	var req duplicateReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	h.act(w, r, func(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, cmid string) (int64, error) {
		actor := memberActor(user)
		ver, err := h.wf.DeclineIntake(ctx, tx, workflow.DeclineInput{
			ItemID: itemID, NotifyRequester: req.NotifyRequester, Actor: actor, ClientMutationID: cmid,
		})
		if err != nil {
			return 0, err
		}
		pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
		if err != nil {
			return 0, err
		}
		if _, err := relations.Create(ctx, tx, relations.CreateInput{
			ProjectID: pid, Source: itemID, Target: req.ItemID, Kind: relations.KindDuplicateOf,
			Actor: actor, ClientMutationID: cmid, FromIntakeDuplicate: true,
		}); err != nil {
			return 0, err
		}
		ref, err := dbq.New(tx).GetItemRef(ctx, req.ItemID)
		if err != nil {
			return 0, err
		}
		if err := items.LogActivity(ctx, tx, pid, &itemID, actor.UserID, user.Name, KindIntakeDuplicate,
			map[string]any{"item": map[string]any{"id": ref.ID, "key": ref.Key}}); err != nil {
			return 0, err
		}
		return ver, nil
	})
}

// PageSize is the number of requests per page of the declined list.
const PageSize = 50

type page struct {
	Items      []items.DTO `json:"items"`
	NextCursor *string     `json:"next_cursor"`
}

// list serves GET /api/projects/{id}/intake?state=declined&cursor=: one page
// of declined requests, newest change first. Only state=declined exists (the
// pending and snoozed ones travel in the snapshot): anything else is 422
// invalid_state. A hidden project is 404 project_not_found.
func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return
	}
	if r.URL.Query().Get("state") != items.IntakeDeclined {
		httpx.WriteError(w, errInvalidState())
		return
	}
	params := dbq.ListDeclinedIntakeParams{ProjectID: pid, Lim: PageSize + 1}
	if c := r.URL.Query().Get("cursor"); c != "" {
		at, id, ok := parseCursor(c)
		if !ok {
			httpx.WriteError(w, errInvalidCursor())
			return
		}
		params.CursorAt = pgtype.Timestamptz{Time: at, Valid: true}
		params.CursorID = &id
	}
	out := page{Items: []items.DTO{}}
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		found, err := q.ListDeclinedIntake(ctx, params)
		if err != nil {
			return err
		}
		more := len(found) > PageSize
		if more {
			found = found[:PageSize]
		}
		rows := make([]items.Row, len(found))
		for i, f := range found {
			rows[i] = items.Row(f)
		}
		if out.Items, err = items.LoadRows(ctx, q, pid, rows); err != nil {
			return err
		}
		if more {
			last := rows[len(rows)-1]
			c := last.UpdatedAt.Time.UTC().Format(time.RFC3339Nano) + "," + last.ID.String()
			out.NextCursor = &c
		}
		return nil
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// parseCursor reads "<RFC3339Nano updated_at>,<id>".
func parseCursor(s string) (time.Time, uuid.UUID, bool) {
	ts, ids, ok := strings.Cut(s, ",")
	if !ok {
		return time.Time{}, uuid.Nil, false
	}
	at, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	id, err := uuid.Parse(ids)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	return at, id, true
}
