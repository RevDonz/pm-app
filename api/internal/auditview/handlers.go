// Package auditview is the admin-only viewer of the audit log: what happened
// (audit_events and the per-task activities, read-only) and which emails the
// app sent (email_outbox, never the body or a link). It is session only: no
// route here is in server.TokenRoutes or MCPRoutes, a token is refused twice
// (auth.RequireUser, auth.RequireAdmin), and nothing is public.
package auditview

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/httpx"
	"pmapp/internal/wib"
)

const (
	defaultLimit  = 50
	maxLimit      = 100
	exportBatch   = 500
	maxQueryRunes = 100
	// accessEvery is how often one session's views of the log are written to it.
	accessEvery = time.Minute
)

// MaxExportRows is the most rows one CSV holds.
var MaxExportRows = 50000

// SetMaxExportRowsForTest lowers the export limit until restore is called.
func SetMaxExportRowsForTest(n int) (restore func()) {
	old := MaxExportRows
	MaxExportRows = n
	return func() { MaxExportRows = old }
}

type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	now      func() time.Time

	mu     sync.Mutex
	logged map[string]time.Time // session|action -> when it was last written
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, now: time.Now, logged: map[string]time.Time{}}
}

// WithClock replaces the clock (tests).
func (h *Handlers) WithClock(now func() time.Time) *Handlers { h.now = now; return h }

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Route("/admin/audit", func(r chi.Router) {
		r.Use(noStore, auth.NoToken, auth.RequireUser(h.sessions), auth.RequireAdmin)
		r.Get("/events", h.events)
		r.Get("/emails", h.emails)
		r.Get("/events.csv", h.eventsCSV)
		r.Get("/emails.csv", h.emailsCSV)
		r.Get("/groups", h.groups)
	})
}

func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Pragma", "no-cache")
		next.ServeHTTP(w, r)
	})
}

func apiErr(status int, code, msg string) *httpx.Error {
	return &httpx.Error{Status: status, Code: code, Message: msg}
}

func internalErr() *httpx.Error {
	return apiErr(http.StatusInternalServerError, "internal", "Terjadi kesalahan pada server")
}

// filter is the parsed query string, shared by the lists and the exports.
type filter struct {
	user     *uuid.UUID
	group    *string
	from, to *time.Time // [from, to)
	q        string
	status   string // emails only
	curAt    *time.Time
	curID    *uuid.UUID
	limit    int
}

func parseFilter(r *http.Request) (filter, *httpx.Error) {
	qs := r.URL.Query()
	bad := func(msg string) (filter, *httpx.Error) {
		return filter{}, apiErr(http.StatusUnprocessableEntity, "invalid_filter", msg)
	}
	f := filter{limit: defaultLimit}
	if v := qs.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxLimit {
			return bad("Batas harus 1 sampai 100")
		}
		f.limit = n
	}
	if v := qs.Get("user"); v != "" {
		id, err := uuid.Parse(v)
		if err != nil {
			return bad("Orang tidak valid")
		}
		f.user = &id
	}
	if v := qs.Get("group"); v != "" {
		ok := false
		for _, g := range Groups {
			ok = ok || g.ID == v
		}
		if !ok {
			return bad("Kelompok aksi tidak dikenal")
		}
		f.group = &v
	}
	if v := qs.Get("from"); v != "" {
		t, err := wib.Parse(v)
		if err != nil {
			return bad("Tanggal awal tidak valid")
		}
		f.from = &t
	}
	if v := qs.Get("to"); v != "" {
		t, err := wib.Parse(v)
		if err != nil {
			return bad("Tanggal akhir tidak valid")
		}
		t = t.AddDate(0, 0, 1)
		f.to = &t
	}
	f.q = strings.TrimSpace(qs.Get("q"))
	if !utf8.ValidString(f.q) || strings.ContainsRune(f.q, 0) {
		return bad("Teks pencarian tidak valid")
	}
	if utf8.RuneCountInString(f.q) > maxQueryRunes {
		return bad("Teks pencarian terlalu panjang")
	}
	switch s := qs.Get("status"); s {
	case "", "sent", "queued", "failed":
		f.status = s
	default:
		return bad("Status tidak dikenal")
	}
	if v := qs.Get("cursor"); v != "" {
		at, id, err := decodeCursor(v)
		if err != nil {
			return bad("Kursor tidak valid")
		}
		f.curAt, f.curID = &at, &id
	}
	return f, nil
}

func encodeCursor(at time.Time, id uuid.UUID) string {
	return base64.RawURLEncoding.EncodeToString([]byte(at.UTC().Format(time.RFC3339Nano) + "|" + id.String()))
}

func decodeCursor(s string) (time.Time, uuid.UUID, error) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return time.Time{}, uuid.Nil, err
	}
	a, b2, ok := strings.Cut(string(b), "|")
	if !ok {
		return time.Time{}, uuid.Nil, errors.New("cursor")
	}
	at, err := time.Parse(time.RFC3339Nano, a)
	if err != nil {
		return time.Time{}, uuid.Nil, err
	}
	id, err := uuid.Parse(b2)
	return at, id, err
}

// like turns user text into an ILIKE pattern that matches it literally.
func like(q string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(q) + "%"
}

// logAccess writes audit.viewed or audit.exported, at most once per session and
// action per minute, in a transaction of its own. A failure is logged, not
// shown: the viewer must not break because its own trace could not be written.
func (h *Handlers) logAccess(ctx context.Context, user auth.User, action, tab string) {
	key := user.SessionID.String() + "|" + action + "|" + tab
	now := h.now()
	h.mu.Lock()
	if last, ok := h.logged[key]; ok && now.Sub(last) < accessEvery {
		h.mu.Unlock()
		return
	}
	for k, t := range h.logged { // forget what is old enough to be logged again anyway
		if now.Sub(t) >= accessEvery {
			delete(h.logged, k)
		}
	}
	h.mu.Unlock()
	if err := audit.LogPool(context.WithoutCancel(ctx), h.pool, audit.Event{
		Action: action, ActorID: user.ID, TargetType: "audit", Data: map[string]any{"tab": tab},
	}); err != nil {
		slog.Error("audit: access not written", "err", err)
		return
	}
	h.mu.Lock()
	h.logged[key] = now
	h.mu.Unlock()
}

func (h *Handlers) groups(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"groups": Groups})
}

// Target is what an event is about; the web links it when Live.
type Target struct {
	Type       string `json:"type"`
	ID         string `json:"id,omitempty"`
	Label      string `json:"label"`
	ProjectKey string `json:"project_key,omitempty"`
	ItemKey    string `json:"item_key,omitempty"`
	Live       bool   `json:"live"`
}

// EventRow is one line of "Aktivitas".
type EventRow struct {
	ID        string    `json:"id"`
	At        time.Time `json:"at"`
	Source    string    `json:"source"` // "audit" or "task"
	ActorID   *string   `json:"actor_user_id"`
	Actor     string    `json:"actor"`
	Action    string    `json:"action"`
	Label     string    `json:"label"`
	Detail    string    `json:"detail"`
	Target    Target    `json:"target"`
	ProjectID *string   `json:"project_id"`
}

func (h *Handlers) events(w http.ResponseWriter, r *http.Request) {
	f, e := parseFilter(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	user, _ := auth.UserFrom(r.Context())
	rows, err := queryEvents(r.Context(), h.pool, f, f.limit+1)
	if err != nil {
		slog.Error("auditview: events", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	next := ""
	if len(rows) > f.limit {
		rows = rows[:f.limit]
		last := rows[len(rows)-1]
		next = encodeCursor(last.At, uuid.MustParse(last.ID))
	}
	h.logAccess(r.Context(), user, "audit.viewed", "aktivitas") // every page, so a forged cursor hides nothing; the throttle limits the volume
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"events": rows, "next_cursor": nullable(next)})
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// queryEvents reads one page: audit_events UNION ALL activities, newest first.
func queryEvents(ctx context.Context, db interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, f filter, limit int) ([]EventRow, error) {
	var pat *string
	var actions, kinds []string
	if f.q != "" {
		p := like(f.q)
		pat = &p
		actions = actionsMatching(f.q)
		kinds = kindOf(actions)
	}
	if actions == nil {
		actions = []string{}
	}
	if kinds == nil {
		kinds = []string{}
	}
	taskOnly := f.group != nil && *f.group == "task"
	auditOnly := f.group != nil && *f.group != "task"
	var grp *string
	if f.group != nil {
		g := *f.group
		grp = &g
	}
	rows, err := db.Query(ctx, eventsSQL, f.curAt, f.curID, f.user, grp, f.from, f.to, pat, actions, kinds, limit, !taskOnly, !auditOnly)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EventRow{}
	for rows.Next() {
		var (
			id, actorLabel, action, ttype, src, projKey, taskTitle, taskKey, pageTitle, userName, projName string
			at                                                                                             time.Time
			actorID, targetID, projectID                                                                   *uuid.UUID
			data                                                                                           []byte
			taskLive, pageLive, projLive                                                                   bool
			actorName                                                                                      *string
		)
		if err := rows.Scan(&id, &at, &actorID, &actorLabel, &action, &ttype, &targetID, &projectID, &data, &src,
			&actorName, &projKey, &projName, &projLive, &taskTitle, &taskKey, &taskLive, &pageTitle, &pageLive, &userName); err != nil {
			return nil, err
		}
		var d map[string]any
		_ = json.Unmarshal(data, &d)
		row := EventRow{ID: id, At: at, Source: src, Action: action, Label: Label(action), Detail: detail(d),
			Actor: firstNonEmpty(actorLabel, deref(actorName), "Sistem")}
		if actorID != nil {
			s := actorID.String()
			row.ActorID = &s
		}
		if projectID != nil {
			s := projectID.String()
			row.ProjectID = &s
		}
		t := Target{Type: ttype, ProjectKey: projKey}
		if targetID != nil {
			t.ID = targetID.String()
		}
		str := func(k string) string { s, _ := d[k].(string); return s }
		switch ttype {
		case "task":
			t.Label, t.ItemKey, t.Live = taskTitle, taskKey, taskLive
			if t.Label == "" {
				t.Label = str("title")
			}
			if t.ItemKey == "" {
				t.ItemKey = str("item_key")
			}
		case "page":
			t.Label, t.Live = firstNonEmpty(pageTitle, str("title")), pageLive
		case "project":
			t.Label, t.Live = firstNonEmpty(projName, str("name")), projLive
		case "user":
			t.Label = firstNonEmpty(userName, str("name"), str("email"))
		default:
			t.Label = firstNonEmpty(str("title"), str("name"))
		}
		if !(ttype == "task" || ttype == "page" || ttype == "project") {
			t.Live = false
		}
		if t.ProjectKey == "" {
			t.Live = false
		}
		row.Target = t
		out = append(out, row)
	}
	return out, rows.Err()
}

func firstNonEmpty(ss ...string) string {
	for _, s := range ss {
		if s != "" {
			return s
		}
	}
	return ""
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// EmailRow is one line of "Email keluar": never the subject's body or a link.
type EmailRow struct {
	ID         string     `json:"id"`
	At         time.Time  `json:"at"`
	SentAt     *time.Time `json:"sent_at"`
	Kind       string     `json:"kind"`
	To         string     `json:"to"`
	Subject    string     `json:"subject"`
	Status     string     `json:"status"` // sent, queued or failed
	Attempts   int        `json:"attempts"`
	LastError  string     `json:"last_error"`
	TaskID     *string    `json:"task_id"`
	TaskKey    string     `json:"task_key"`
	TaskTitle  string     `json:"task_title"`
	ProjectKey string     `json:"project_key"`
}

func (h *Handlers) emails(w http.ResponseWriter, r *http.Request) {
	f, e := parseFilter(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	user, _ := auth.UserFrom(r.Context())
	rows, err := queryEmails(r.Context(), h.pool, f, f.limit+1)
	if err != nil {
		slog.Error("auditview: emails", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	next := ""
	if len(rows) > f.limit {
		rows = rows[:f.limit]
		last := rows[len(rows)-1]
		next = encodeCursor(last.At, uuid.MustParse(last.ID))
	}
	h.logAccess(r.Context(), user, "audit.viewed", "email")
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"emails": rows, "next_cursor": nullable(next)})
}

const maxErrorRunes = 300

func queryEmails(ctx context.Context, db interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, f filter, limit int) ([]EmailRow, error) {
	var pat *string
	if f.q != "" {
		p := like(f.q)
		pat = &p
	}
	var status *string
	switch f.status {
	case "sent":
		status = ptr("sent")
	case "failed":
		status = ptr("failed")
	case "queued":
		status = ptr("queued") // queued and sending
	}
	rows, err := db.Query(ctx, emailsSQL, f.curAt, f.curID, f.from, f.to, pat, status, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EmailRow{}
	for rows.Next() {
		var e EmailRow
		var id uuid.UUID
		var taskID *uuid.UUID
		var lastErr *string
		if err := rows.Scan(&id, &e.At, &e.SentAt, &e.Kind, &e.To, &e.Subject, &e.Status, &e.Attempts, &lastErr, &taskID, &e.TaskKey, &e.TaskTitle, &e.ProjectKey); err != nil {
			return nil, err
		}
		e.ID = id.String()
		if e.Status == "sending" {
			e.Status = "queued"
		}
		if lastErr != nil {
			e.LastError = clipRunes(*lastErr, maxErrorRunes)
		}
		if taskID != nil {
			s := taskID.String()
			e.TaskID = &s
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func ptr[T any](v T) *T { return &v }

func clipRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n]) + "…"
}
