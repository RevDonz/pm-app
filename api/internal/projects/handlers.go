package projects

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"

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
)

// Broadcaster tells connected clients their project list changed (wired to the hub later).
type Broadcaster interface{ BroadcastProjectsChanged() }

type Handlers struct {
	pool        *pgxpool.Pool
	sessions    *auth.Sessions
	dispatcher  *events.Dispatcher // may be nil
	broadcaster Broadcaster        // may be nil
	loaders     Loaders            // nil loaders: those snapshot arrays are empty
	mut         *mutation.Runner
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher, b Broadcaster) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, dispatcher: d, broadcaster: b,
		mut: mutation.NewRunner(pool, nil, "projects")}
}

// WithLoaders sets the loaders that fill the snapshot's arrays. It returns h.
func (h *Handlers) WithLoaders(l Loaders) *Handlers {
	h.loaders = l
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects", h.list)
		r.Get("/projects/{id}/snapshot", h.snapshot)
		r.Get("/projects/{id}/members", h.listMembers)
		r.Post("/projects/{id}/labels", h.createLabel)
		r.Patch("/labels/{id}", h.patchLabel)
		r.Delete("/labels/{id}", h.deleteLabel)
		r.Group(func(r chi.Router) {
			r.Use(auth.RequireAdmin)
			r.Post("/projects", h.create)
			r.Patch("/projects/{id}", h.patch)
			r.Post("/projects/{id}/archive", h.archive)
			r.Post("/projects/{id}/unarchive", h.unarchive)
			r.Post("/projects/{id}/members", h.addMember)
			r.Delete("/projects/{id}/members/{userId}", h.removeMember)
		})
	})
}

func (h *Handlers) broadcastOnCommit(ctx context.Context) {
	if h.broadcaster != nil {
		db.OnCommit(ctx, h.broadcaster.BroadcastProjectsChanged)
	}
}

func (h *Handlers) emit(ctx context.Context, tx pgx.Tx, r *http.Request, user auth.User, projectID uuid.UUID, typ string, entity uuid.UUID, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	uid := user.ID
	_, err = events.EmitAndNotify(ctx, tx, h.dispatcher, events.Event{
		ProjectID: projectID, Type: typ, EntityID: entity, ActorUserID: &uid,
		ClientMutationID: r.Header.Get("X-Client-Mutation-Id"), Payload: b,
	})
	return err
}

func projectID(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, notFoundErr())
		return uuid.Nil, false
	}
	return id, true
}

// list serves GET /api/projects: the visible projects that are not archived,
// or with ?archived=1 the visible archived ones (spec §5.3). archived may be
// absent, empty, "0" or "1"; anything else is 422 invalid_archived_param.
func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	q := dbq.New(h.pool)
	// The principal's projects: a per-project token lists only its own.
	query := func(ctx context.Context) ([]dbq.ListViewableProjectsRow, error) {
		return q.ListViewableProjects(ctx, dbq.ListViewableProjectsParams{UserID: user.ID, TokenID: access.TokenID(user)})
	}
	archived := false
	switch r.URL.Query().Get("archived") {
	case "", "0":
	case "1":
		archived = true
		query = func(ctx context.Context) ([]dbq.ListViewableProjectsRow, error) {
			rows, err := q.ListArchivedViewableProjects(ctx, dbq.ListArchivedViewableProjectsParams{UserID: user.ID, TokenID: access.TokenID(user)})
			out := make([]dbq.ListViewableProjectsRow, len(rows))
			for i, p := range rows {
				out[i] = dbq.ListViewableProjectsRow(p)
			}
			return out, err
		}
	default:
		httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_archived_param", "Parameter archived harus 0 atau 1."))
		return
	}
	rows, err := query(r.Context())
	if err != nil {
		// One handler serves both lists: the log says which query failed.
		slog.Error("projects: list", "archived", archived, "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	out := make([]Project, len(rows))
	for i, p := range rows {
		out[i] = toProject(dbq.GetProjectRow(p))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) archive(w http.ResponseWriter, r *http.Request) { h.setArchived(w, r, true) }

func (h *Handlers) unarchive(w http.ResponseWriter, r *http.Request) { h.setArchived(w, r, false) }

// setArchived serves POST /api/projects/{id}/archive and /unarchive (admin,
// spec §5.3) and answers the Project DTO. It locks the project
// (RequireAdminProject: an archived project is allowed, a hidden one is 404)
// and, when the state really changes, emits project.updated and broadcasts
// projects_changed on commit. Archiving an archived project keeps its
// archived_at; both are idempotent.
func (h *Handlers) setArchived(w http.ResponseWriter, r *http.Request, archived bool) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	var out Project
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := mutation.RequireAdminProject(ctx, tx, user, id); e != nil {
			return e
		}
		cur, err := q.GetProject(ctx, id)
		if err != nil {
			return err
		}
		if cur.ArchivedAt.Valid == archived {
			out = toProject(cur)
			return nil
		}
		row, err := q.SetProjectArchived(ctx, dbq.SetProjectArchivedParams{ID: id, Archived: archived})
		if err != nil {
			return err
		}
		out = toProject(dbq.GetProjectRow(row))
		if err := audit.Log(ctx, tx, audit.Event{Action: map[bool]string{true: "project.archived", false: "project.unarchived"}[archived], ActorID: user.ID,
			TargetType: "project", TargetID: id, ProjectID: id, Data: map[string]any{"name": out.Name, "key": out.Key}}); err != nil {
			return err
		}
		h.broadcastOnCommit(ctx)
		return h.emit(ctx, tx, r, user, id, events.ProjectUpdated, id, out)
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

type createReq struct {
	Name      string `json:"name"`
	Key       string `json:"key"`
	Emoji     string `json:"emoji"`
	IsPrivate bool   `json:"is_private"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	var req createReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	key, e := normalizeKey(req.Key)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	name, e := normalizeName(req.Name)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !validEmoji(req.Emoji) {
		httpx.WriteError(w, invalidEmoji())
		return
	}
	var p Project
	ok := h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		p, err = createProject(ctx, tx, user.ID, key, name, req.Emoji, req.IsPrivate)
		if isUnique(err, "key") {
			return apiErr(http.StatusConflict, "project_key_taken", "Kode proyek sudah dipakai")
		}
		if err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "project.created", ActorID: user.ID, TargetType: "project", TargetID: p.ID, ProjectID: p.ID,
			Data: map[string]any{"name": p.Name, "key": p.Key, "scope": map[bool]string{true: "privat", false: "publik"}[req.IsPrivate]}}); err != nil {
			return err
		}
		h.broadcastOnCommit(ctx)
		return nil
	})
	if ok {
		httpx.WriteJSON(w, http.StatusCreated, p)
	}
}

type patchReq struct {
	Name      *string `json:"name"`
	Emoji     *string `json:"emoji"`
	IsPrivate *bool   `json:"is_private"`
	// AutoArchiveDays is the project's auto-archive setting (spec §5.3):
	// absent keeps it, null turns it off, else one of autoArchiveDayChoices.
	// Only the Fase 2 web sends it.
	AutoArchiveDays httpx.Opt[int] `json:"auto_archive_days"`
}

// autoArchiveDayChoices are the values projects.auto_archive_days may take
// (the CHECK of migration 0016); null means off.
var autoArchiveDayChoices = []int{7, 14, 30, 60, 90}

func invalidAutoArchiveDays() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_auto_archive_days", "Pilihan arsip otomatis tidak valid.")
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	var req patchReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.Name != nil {
		n, e := normalizeName(*req.Name)
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		req.Name = &n
	}
	if req.Emoji != nil && !validEmoji(*req.Emoji) {
		httpx.WriteError(w, invalidEmoji())
		return
	}
	var autoArchiveDays *int16
	if req.AutoArchiveDays.Val != nil {
		d := *req.AutoArchiveDays.Val
		if !slices.Contains(autoArchiveDayChoices, d) {
			httpx.WriteError(w, invalidAutoArchiveDays())
			return
		}
		v := int16(d)
		autoArchiveDays = &v
	}
	var out Project
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// Ruling F32: project settings (name, emoji, privacy, auto-archive)
		// stay an admin's to change in an archived project, so access can be
		// tightened without a restore; spec §5.3 freezes the content (items,
		// labels, statuses...), which goes through RequireWrite.
		if e := mutation.RequireAdminProject(ctx, tx, user, id); e != nil {
			return e
		}
		before, err := q.GetProject(ctx, id)
		if err != nil {
			return err
		}
		row, err := q.UpdateProject(ctx, dbq.UpdateProjectParams{ID: id, Name: req.Name, Emoji: req.Emoji, IsPrivate: req.IsPrivate,
			SetAutoArchiveDays: req.AutoArchiveDays.Set, AutoArchiveDays: autoArchiveDays})
		if err != nil {
			return err
		}
		out = toProject(dbq.GetProjectRow(row))
		if err := logPatch(ctx, tx, user, id, before.Name, out, req); err != nil {
			return err
		}
		h.broadcastOnCommit(ctx)
		if req.IsPrivate != nil && *req.IsPrivate {
			// Turning private must never lock the acting admin out.
			n, err := q.AddProjectMember(ctx, dbq.AddProjectMemberParams{ProjectID: id, UserID: user.ID})
			if err != nil {
				return err
			}
			if n > 0 {
				if err := h.emitMembersChanged(ctx, tx, r, user, id); err != nil {
					return err
				}
			}
		}
		return h.emit(ctx, tx, r, user, id, events.ProjectUpdated, id, out)
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// logPatch writes project.renamed when the name changed and
// project.settings_changed (with the names of the settings) for the rest.
func logPatch(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, oldName string, out Project, req patchReq) error {
	if req.Name != nil && *req.Name != oldName {
		if err := audit.Log(ctx, tx, audit.Event{Action: "project.renamed", ActorID: user.ID, TargetType: "project", TargetID: id, ProjectID: id,
			Data: map[string]any{"from": oldName, "to": out.Name, "key": out.Key}}); err != nil {
			return err
		}
	}
	var fields []string
	if req.Emoji != nil {
		fields = append(fields, "emoji")
	}
	if req.IsPrivate != nil {
		fields = append(fields, "is_private")
	}
	if req.AutoArchiveDays.Set {
		fields = append(fields, "auto_archive_days")
	}
	if len(fields) == 0 {
		return nil
	}
	return audit.Log(ctx, tx, audit.Event{Action: "project.settings_changed", ActorID: user.ID, TargetType: "project", TargetID: id, ProjectID: id,
		Data: map[string]any{"name": out.Name, "key": out.Key, "fields": fields}})
}

func (h *Handlers) snapshot(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	if e := RefuseSystemToken(user, id); e != nil {
		httpx.WriteError(w, e)
		return
	}
	s, e := LoadSnapshot(r.Context(), h.pool, user, id, h.loaders)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, s)
}

func (h *Handlers) listMembers(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	if e := RefuseSystemToken(user, id); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out []Member
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := Require(ctx, q, user, id); e != nil {
			return e
		}
		rows, err := q.ListProjectMemberUsers(ctx, id)
		if err != nil {
			return err
		}
		out = make([]Member, len(rows))
		for i, m := range rows {
			out[i] = Member{ID: m.ID, Name: m.Name, Handle: m.Handle, AvatarColor: m.AvatarColor, Role: m.Role}
		}
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// emitMembersChanged writes project.members_changed with the current member ids.
func (h *Handlers) emitMembersChanged(ctx context.Context, tx pgx.Tx, r *http.Request, user auth.User, id uuid.UUID) error {
	ids, err := dbq.New(tx).ListProjectMemberIDs(ctx, id)
	if err != nil {
		return err
	}
	if ids == nil {
		ids = []uuid.UUID{}
	}
	h.broadcastOnCommit(ctx)
	return h.emit(ctx, tx, r, user, id, events.ProjectMembersChanged, uuid.Nil, map[string]any{"member_ids": ids})
}

func (h *Handlers) addMember(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	var req struct {
		UserID uuid.UUID `json:"user_id"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// Ruling F32: membership stays changeable in an archived project:
		// access to it must stay revocable without restoring it first.
		if e := mutation.RequireAdminProject(ctx, tx, user, id); e != nil {
			return e
		}
		exists, err := q.ActiveUserExists(ctx, req.UserID)
		if err != nil {
			return err
		}
		if !exists {
			return apiErr(http.StatusNotFound, "user_not_found", "Pengguna tidak ditemukan")
		}
		n, err := q.AddProjectMember(ctx, dbq.AddProjectMemberParams{ProjectID: id, UserID: req.UserID})
		if err != nil || n == 0 {
			return err // already a member: idempotent, no event
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "project.member_added", ActorID: user.ID, TargetType: "user", TargetID: req.UserID, ProjectID: id}); err != nil {
			return err
		}
		return h.emitMembersChanged(ctx, tx, r, user, id)
	}) {
		w.WriteHeader(http.StatusNoContent)
	}
}

func (h *Handlers) removeMember(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	uid, err := uuid.Parse(chi.URLParam(r, "userId"))
	if err != nil {
		uid = uuid.Nil // matches no member: still goes through Require, then a no-op 204
	}
	if h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// Ruling F32: membership stays changeable in an archived project:
		// access to it must stay revocable without restoring it first.
		if e := mutation.RequireAdminProject(ctx, tx, user, id); e != nil {
			return e
		}
		p, err := q.GetProject(ctx, id)
		if err != nil {
			return err
		}
		if p.IsPrivate {
			// Only active members keep a private project reachable; a
			// deactivated member may always be removed.
			ids, err := q.ListActiveProjectMemberIDs(ctx, id)
			if err != nil {
				return err
			}
			if len(ids) == 1 && ids[0] == uid {
				return apiErr(http.StatusConflict, "last_member", "Proyek privat harus punya minimal satu anggota")
			}
		}
		n, err := q.RemoveProjectMember(ctx, dbq.RemoveProjectMemberParams{ProjectID: id, UserID: uid})
		if err != nil || n == 0 {
			return err
		}
		// With the membership, so before the event makes collab re-check.
		if err := q.DeleteCollabGrantsOfRemovedMember(ctx, dbq.DeleteCollabGrantsOfRemovedMemberParams{ProjectID: id, UserID: uid}); err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "project.member_removed", ActorID: user.ID, TargetType: "user", TargetID: uid, ProjectID: id}); err != nil {
			return err
		}
		return h.emitMembersChanged(ctx, tx, r, user, id)
	}) {
		w.WriteHeader(http.StatusNoContent)
	}
}

type labelReq struct {
	Name  *string `json:"name"`
	Color *string `json:"color"`
}

func (h *Handlers) createLabel(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := projectID(w, r)
	if !ok {
		return
	}
	var req labelReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var rawName, color string
	if req.Name != nil {
		rawName = *req.Name
	}
	if req.Color != nil {
		color = *req.Color
	}
	name, e := normalizeLabelName(rawName)
	if e == nil {
		e = ValidColor(color)
	}
	var out Label
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := RequireWrite(ctx, tx, user, id); e != nil { // 404 before validation errors, so hidden projects stay hidden
			return e
		}
		if e != nil {
			return e
		}
		lid, err := uuid.NewV7()
		if err != nil {
			return err
		}
		l, err := q.CreateLabel(ctx, dbq.CreateLabelParams{ID: lid, ProjectID: id, Name: name, Color: color})
		if isUnique(err, "labels") {
			return labelTaken()
		}
		if err != nil {
			return err
		}
		out = toLabel(l)
		return h.emit(ctx, tx, r, user, id, events.LabelCreated, l.ID, out)
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, out)
}

func labelTaken() *httpx.Error {
	return apiErr(http.StatusConflict, "label_name_taken", "Nama label sudah dipakai")
}

func labelNotFound() *httpx.Error {
	return apiErr(http.StatusNotFound, "label_not_found", "Label tidak ditemukan")
}

// loadLabel resolves the label and its project's visibility. A label whose
// project the user cannot view is 404 label_not_found, like an unknown one.
func loadLabel(ctx context.Context, tx pgx.Tx, user auth.User, r *http.Request) (dbq.Label, *httpx.Error) {
	lid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		return dbq.Label{}, labelNotFound()
	}
	q := dbq.New(tx)
	l, err := q.GetLabel(ctx, lid)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.Label{}, labelNotFound()
	}
	if err != nil {
		return dbq.Label{}, internalErr()
	}
	if e := RequireWrite(ctx, tx, user, l.ProjectID); e != nil {
		if e.Status == http.StatusNotFound { // a hidden label reads like an unknown one
			return dbq.Label{}, labelNotFound()
		}
		return dbq.Label{}, e
	}
	return l, nil
}

func (h *Handlers) patchLabel(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	var req labelReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var verr *httpx.Error
	if req.Name != nil {
		var n string
		if n, verr = normalizeLabelName(*req.Name); verr == nil {
			req.Name = &n
		}
	}
	if verr == nil && req.Color != nil {
		verr = ValidColor(*req.Color)
	}
	var out Label
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		l, e := loadLabel(ctx, tx, user, r)
		if e != nil {
			return e
		}
		if verr != nil {
			return verr
		}
		row, err := q.UpdateLabel(ctx, dbq.UpdateLabelParams{ID: l.ID, Name: req.Name, Color: req.Color})
		if isUnique(err, "labels") {
			return labelTaken()
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return labelNotFound()
		}
		if err != nil {
			return err
		}
		out = toLabel(row)
		return h.emit(ctx, tx, r, user, l.ProjectID, events.LabelUpdated, l.ID, out)
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) deleteLabel(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	if h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		l, e := loadLabel(ctx, tx, user, r)
		if e != nil {
			return e
		}
		n, err := q.DeleteLabel(ctx, l.ID)
		if err != nil {
			return err
		}
		if n == 0 {
			return labelNotFound()
		}
		return h.emit(ctx, tx, r, user, l.ProjectID, events.LabelDeleted, l.ID, map[string]uuid.UUID{"id": l.ID})
	}) {
		w.WriteHeader(http.StatusNoContent)
	}
}
