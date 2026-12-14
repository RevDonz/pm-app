package projects

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

const (
	maxNameLen      = 100
	maxEmojiBytes   = 16
	maxLabelNameLen = 50
)

// SystemID is the hidden project of the general pages ("Halaman umum",
// migration 0029). Every account reads and writes its pages; it is left out of
// every list of projects and refuses everything but pages.
var SystemID = uuid.MustParse("00000000-0000-7000-8000-000000000001")

var (
	keyRe   = regexp.MustCompile(`^[A-Z][A-Z0-9]{1,9}$`)
	colorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
)

type defaultStatus struct{ name, category, color string }

// defaultStatuses are seeded on project create, in board order.
var defaultStatuses = []defaultStatus{
	{"Backlog", "backlog", "#94a3b8"},
	{"To Do", "unstarted", "#64748b"},
	{"In Progress", "started", "#3b82f6"},
	{"In Review", "review", "#8b5cf6"},
	{"Menunggu Konfirmasi", "awaiting_confirmation", "#f59e0b"},
	{"Done", "done", "#16a34a"},
	{"Dibatalkan", "cancelled", "#ef4444"},
}

// Project is the project DTO.
type Project struct {
	ID        uuid.UUID `json:"id"`
	Key       string    `json:"key"`
	Name      string    `json:"name"`
	Emoji     string    `json:"emoji"`
	IsPrivate bool      `json:"is_private"`
	CreatedAt time.Time `json:"created_at"`
	// ArchivedAt is set on an archived project (spec §5.3): readable by its
	// viewers, read-only for every member write (409 project_archived).
	ArchivedAt *time.Time `json:"archived_at"`
	// AutoArchiveDays is the auto-archive setting: null = off, else 7, 14,
	// 30, 60 or 90.
	AutoArchiveDays *int16 `json:"auto_archive_days"`
}

// Status is the status DTO.
type Status struct {
	ID       uuid.UUID `json:"id"`
	Name     string    `json:"name"`
	Category string    `json:"category"`
	Position int32     `json:"position"`
	Color    string    `json:"color"`
}

// Label is the label DTO.
type Label struct {
	ID        uuid.UUID `json:"id"`
	ProjectID uuid.UUID `json:"project_id"`
	Name      string    `json:"name"`
	Color     string    `json:"color"`
}

// Member is a user as listed in a snapshot or a members list. No email, no hash.
type Member struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Handle      string    `json:"handle"`
	AvatarColor string    `json:"avatar_color"`
	Role        string    `json:"role"`
}

func apiErr(status int, code, msg string) *httpx.Error {
	return &httpx.Error{Status: status, Code: code, Message: msg}
}

func invalidName() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_name", "Nama proyek harus 1–100 karakter")
}

func invalidEmoji() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_emoji", "Emoji terlalu panjang")
}

func normalizeKey(s string) (string, *httpx.Error) {
	k := strings.ToUpper(strings.TrimSpace(s))
	if !keyRe.MatchString(k) {
		return "", apiErr(http.StatusUnprocessableEntity, "invalid_project_key", "Kode proyek harus 2–10 huruf/angka, diawali huruf")
	}
	return k, nil
}

func normalizeName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if c := utf8.RuneCountInString(n); c < 1 || c > maxNameLen {
		return "", invalidName()
	}
	return n, nil
}

func validEmoji(s string) bool { return len(s) <= maxEmojiBytes }

func normalizeLabelName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if c := utf8.RuneCountInString(n); c < 1 || c > maxLabelNameLen {
		return "", apiErr(http.StatusUnprocessableEntity, "invalid_label_name", "Nama label harus 1–50 karakter")
	}
	return n, nil
}

// ValidColor checks a label or status color (the ColorPicker palette is
// #rrggbb): nil when valid, else 422 invalid_color.
func ValidColor(s string) *httpx.Error {
	if !colorRe.MatchString(s) {
		return apiErr(http.StatusUnprocessableEntity, "invalid_color", "Warna harus berformat #rrggbb")
	}
	return nil
}

func isUnique(err error, constraintPart string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation && strings.Contains(pgErr.ConstraintName, constraintPart)
}

func toProject(p dbq.GetProjectRow) Project {
	out := Project{ID: p.ID, Key: p.Key, Name: p.Name, Emoji: p.Emoji, IsPrivate: p.IsPrivate, CreatedAt: p.CreatedAt.Time,
		AutoArchiveDays: p.AutoArchiveDays}
	if p.ArchivedAt.Valid {
		at := p.ArchivedAt.Time
		out.ArchivedAt = &at
	}
	return out
}

func toLabel(l dbq.Label) Label {
	return Label{ID: l.ID, ProjectID: l.ProjectID, Name: l.Name, Color: l.Color}
}

// IsOpenCategory reports whether a status category is open work: backlog,
// unstarted, started or review (ruling F7). "Not closed" is IsOpenCategory
// plus awaiting_confirmation; done and cancelled are closed. Targets that a
// member picks for work to continue (intake accept, bulk moves) use
// IsOpenCategory, never "not closed".
func IsOpenCategory(category string) bool {
	switch category {
	case "backlog", "unstarted", "started", "review":
		return true
	}
	return false
}

// IsClosedCategory reports whether a status category is closed work: done
// or cancelled (ruling F7), the categories an item may be archived in. An
// unknown category ("" for a deleted status) is not closed.
func IsClosedCategory(category string) bool {
	return category == "done" || category == "cancelled"
}

// IsNotClosedCategory reports whether a status category is unfinished work:
// IsOpenCategory plus awaiting_confirmation (ruling F7's "not closed"; done
// and cancelled are closed). A sub-task in such a status holds its parent
// back from the archive (Ruling B3).
func IsNotClosedCategory(category string) bool {
	return IsOpenCategory(category) || category == "awaiting_confirmation"
}

// StatusByCategory returns the lowest-position status of the project in
// category (ties by id): lowest position = the first status. It is the "first
// status" rule of the workflow redirects (a rejected requester round goes to
// the first started/unstarted status, Done with a requester to the first
// Menunggu Konfirmasi), so it stays valid when admins add, rename, reorder or
// delete statuses (spec §5.1). Callers run it under the project lock.
func StatusByCategory(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, category string) (dbq.Status, error) {
	r, err := q.StatusByCategory(ctx, dbq.StatusByCategoryParams{ProjectID: projectID, Category: category})
	if err != nil {
		return dbq.Status{}, err
	}
	return dbq.Status{ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Category: r.Category, Position: r.Position, Color: r.Color}, nil
}

// createProject inserts the project, seeds statuses and makes creator a member.
func createProject(ctx context.Context, tx pgx.Tx, creator uuid.UUID, key, name, emoji string, private bool) (Project, error) {
	q := dbq.New(tx)
	id, err := uuid.NewV7()
	if err != nil {
		return Project{}, err
	}
	row, err := q.CreateProject(ctx, dbq.CreateProjectParams{ID: id, Key: key, Name: name, Emoji: emoji, IsPrivate: private, CreatedBy: creator})
	if err != nil {
		return Project{}, err
	}
	for i, s := range defaultStatuses {
		sid, err := uuid.NewV7()
		if err != nil {
			return Project{}, err
		}
		if err := q.InsertStatus(ctx, dbq.InsertStatusParams{ID: sid, ProjectID: id, Name: s.name, Category: s.category, Position: int32(i), Color: s.color}); err != nil {
			return Project{}, err
		}
	}
	if _, err := q.AddProjectMember(ctx, dbq.AddProjectMemberParams{ProjectID: id, UserID: creator}); err != nil {
		return Project{}, err
	}
	return toProject(dbq.GetProjectRow(row)), nil
}
