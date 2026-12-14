package notify

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

const (
	defaultLimit = 50
	maxLimit     = 100
	maxReadIDs   = 500
)

// Handlers serves the notification endpoints. Every query is scoped to the
// authenticated user's own rows.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/notifications", h.list)
		r.Get("/notifications/unread-count", h.unreadCount)
		r.Post("/notifications/read", h.read)
	})
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func (h *Handlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	slog.Error("notify: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	limit := defaultLimit
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 {
			httpx.WriteError(w, unprocessable("invalid_limit", "limit harus berupa angka positif"))
			return
		}
		limit = min(n, maxLimit)
	}
	var before pgtype.Timestamptz
	if s := r.URL.Query().Get("before"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			httpx.WriteError(w, unprocessable("invalid_before", "before harus berformat RFC3339"))
			return
		}
		before = pgtype.Timestamptz{Time: t, Valid: true}
	}
	var curAt pgtype.Timestamptz
	var curID *uuid.UUID
	if s := r.URL.Query().Get("cursor"); s != "" {
		at, id, ok := parseCursor(s)
		if !ok {
			httpx.WriteError(w, unprocessable("invalid_cursor", "cursor tidak valid"))
			return
		}
		curAt = pgtype.Timestamptz{Time: at, Valid: true}
		curID = &id
	}
	q := dbq.New(h.pool)
	rows, err := q.ListNotifications(r.Context(), dbq.ListNotificationsParams{
		UserID: user.ID, UnreadOnly: r.URL.Query().Get("unread") == "true", Before: before,
		CursorAt: curAt, CursorID: curID, MaxRows: int32(limit),
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	out := make([]Notification, 0, len(rows))
	for _, n := range rows {
		if o, ok := notificationFromRow(n); ok {
			out = append(out, o)
		}
	}
	// next_cursor is the position of the last row of a full page, else null.
	var next *string
	if len(rows) == limit {
		last := rows[len(rows)-1]
		c := last.CreatedAt.Time.UTC().Format(time.RFC3339Nano) + "," + last.ID.String()
		next = &c
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"notifications": out, "next_cursor": next})
}

// notificationFromRow maps a list row to its client shape. The query only
// returns rows whose (single) target is live, so exactly one target branch
// holds. A row with neither (schema or query drift) is logged and skipped
// (ok=false) rather than served with an empty target; the handler's
// next_cursor still advances over it, because it is computed from the rows.
func notificationFromRow(n dbq.ListNotificationsRow) (Notification, bool) {
	o := Notification{
		ID: n.ID, ProjectKey: n.ProjectKey, Kind: n.Kind, ActorLabel: n.ActorLabel, Data: json.RawMessage(n.Data), CreatedAt: n.CreatedAt.Time,
	}
	switch {
	case n.ItemID != nil && n.ItemNumber != nil && n.ItemTitle != nil:
		o.Target = TargetItem
		o.ItemID = n.ItemID.String()
		o.ItemKey = n.ProjectKey + "-" + strconv.Itoa(int(*n.ItemNumber))
		o.ItemTitle = *n.ItemTitle
	case n.PageID != nil && n.PageTitle != nil:
		o.Target = TargetPage
		o.PageID = n.PageID.String()
		o.PageTitle = *n.PageTitle
	default:
		slog.Error("notify: notification row without a live target skipped", "notification_id", n.ID)
		return Notification{}, false
	}
	if n.Excerpt != "" {
		ex := n.Excerpt
		o.Excerpt = &ex
	}
	if n.ReadAt.Valid {
		t := n.ReadAt.Time
		o.ReadAt = &t
	}
	return o, true
}

// parseCursor reads "<created_at RFC3339Nano>,<uuid id>".
func parseCursor(s string) (time.Time, uuid.UUID, bool) {
	at, idStr, found := strings.Cut(s, ",")
	if !found {
		return time.Time{}, uuid.Nil, false
	}
	t, err := time.Parse(time.RFC3339Nano, at)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	id, err := uuid.Parse(idStr)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	return t, id, true
}

func (h *Handlers) unreadCount(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	n, err := dbq.New(h.pool).CountUnreadNotifications(r.Context(), user.ID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int64{"unread_count": n})
}

func (h *Handlers) read(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	var req struct {
		IDs []uuid.UUID `json:"ids"`
		All bool        `json:"all"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if len(req.IDs) > maxReadIDs {
		httpx.WriteError(w, unprocessable("too_many_ids", "Terlalu banyak id"))
		return
	}
	q := dbq.New(h.pool)
	var err error
	switch {
	case req.All:
		err = q.MarkAllNotificationsRead(r.Context(), user.ID)
	case len(req.IDs) > 0:
		// Ids of other users' rows simply match nothing.
		err = q.MarkNotificationsRead(r.Context(), dbq.MarkNotificationsReadParams{UserID: user.ID, Ids: req.IDs})
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	n, err := q.CountUnreadNotifications(r.Context(), user.ID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int64{"unread_count": n})
}
