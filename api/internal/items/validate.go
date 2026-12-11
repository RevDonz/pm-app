package items

import (
	"net/http"
	"net/mail"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/httpx"
	"pmapp/internal/rank"
)

const (
	maxTitleRunes    = 300
	maxRequesterName = 100
	maxEmailLen      = 254
	maxBugAppVersion = 100
	maxBugSteps      = 10000
	maxRelationIDs   = 100
)

var (
	itemTypes  = []string{"task", "bug", "feature"}
	priorities = []string{"none", "low", "medium", "high", "urgent"}
	severities = []string{"minor", "major", "critical"}
	envs       = []string{"production", "staging", "development"}
)

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

// MsgRequesterRequired is the single message of every 422 requester_required
// (moving to Menunggu Konfirmasi, replying to the requester, or clearing the
// email while a confirmation is pending).
const MsgRequesterRequired = "Task ini perlu email pemohon. Isi email pemohon dulu."

// ErrItemArchived is the answer to a member write on an archived item (spec
// §5.3: archived items are read-only for members; delete stays allowed).
func ErrItemArchived() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "item_archived", Message: "Task ini diarsipkan. Pulihkan dulu untuk mengubahnya."}
}

// GateArchived refuses a member write on an archived item: 409 item_archived,
// else nil. Callers apply it to member actors only (PATCH, member moves,
// comment create and edit); requester and system actors are never gated, so
// a confirmation button never dies on internal state (spec §5.0.5). r must
// come from the item lock, or from a read under the project lock (every
// archive writer holds it).
func GateArchived(r Row) *httpx.Error { return gateArchivedAt(r.ArchivedAt) }

func gateArchivedAt(at pgtype.Timestamptz) *httpx.Error {
	if at.Valid {
		return ErrItemArchived()
	}
	return nil
}

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

func internalErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

func errInvalidEmail() *httpx.Error {
	return unprocessable("invalid_requester_email", "Format email pemohon tidak valid")
}

// NormalizeRequesterEmail trims and lowercases s and validates it with
// net/mail.ParseAddress, requiring the parsed address to equal the input (so
// "Nama <a@b.id>" is rejected). An empty input returns ("", nil): callers
// decide whether empty means "no requester". A failure is a 422
// *httpx.Error with code invalid_requester_email.
func NormalizeRequesterEmail(s string) (string, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return "", nil
	}
	if len(s) > maxEmailLen {
		return "", errInvalidEmail()
	}
	a, err := mail.ParseAddress(s)
	if err != nil || a.Address != s {
		return "", errInvalidEmail()
	}
	return s, nil
}

func normalizeTitle(s string) (string, *httpx.Error) {
	t := strings.TrimSpace(s)
	if n := utf8.RuneCountInString(t); n < 1 || n > maxTitleRunes {
		return "", unprocessable("invalid_title", "Judul harus 1–300 karakter")
	}
	return t, nil
}

func validType(s string) *httpx.Error {
	if !slices.Contains(itemTypes, s) {
		return unprocessable("invalid_type", "Tipe harus task, bug, atau feature")
	}
	return nil
}

func validPriority(s string) *httpx.Error {
	if !slices.Contains(priorities, s) {
		return unprocessable("invalid_priority", "Prioritas harus none, low, medium, high, atau urgent")
	}
	return nil
}

func parseDueDate(s string) (*time.Time, *httpx.Error) {
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		return nil, unprocessable("invalid_due_date", "Tanggal tenggat harus berformat YYYY-MM-DD")
	}
	return &t, nil
}

func validSortKey(s string) *httpx.Error {
	if _, err := rank.Between(s, ""); err != nil {
		return unprocessable("invalid_sort_key", "Kunci urutan tidak valid")
	}
	return nil
}

func normalizeRequesterName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if utf8.RuneCountInString(n) > maxRequesterName {
		return "", unprocessable("invalid_requester_name", "Nama pemohon maksimal 100 karakter")
	}
	return n, nil
}

// localPart is the part of an email before the last "@".
func localPart(email string) string {
	if i := strings.LastIndexByte(email, '@'); i > 0 {
		return email[:i]
	}
	return email
}

// dedupeIDs drops repeated ids keeping first-seen order and enforces the size cap.
func dedupeIDs(ids []uuid.UUID, code, msg string) ([]uuid.UUID, *httpx.Error) {
	if len(ids) > maxRelationIDs {
		return nil, unprocessable(code, msg)
	}
	return uniqueIDs(ids), nil
}

// uniqueIDs drops repeated ids keeping first-seen order, without any cap.
func uniqueIDs(ids []uuid.UUID) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(ids))
	for _, id := range ids {
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

// bugInput is the PATCH "bug" object. Missing fields are cleared.
type bugInput struct {
	Severity    *string `json:"severity"`
	AppVersion  *string `json:"app_version"`
	Environment *string `json:"environment"`
	Steps       *string `json:"steps"`
}

func emptyToNil(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

func (b bugInput) normalize() (*Bug, *httpx.Error) {
	out := &Bug{Severity: emptyToNil(b.Severity), AppVersion: emptyToNil(b.AppVersion), Environment: emptyToNil(b.Environment), Steps: emptyToNil(b.Steps)}
	bad := func() (*Bug, *httpx.Error) {
		return nil, unprocessable("invalid_bug_field", "Isian bug tidak valid")
	}
	if out.Severity != nil && !slices.Contains(severities, *out.Severity) {
		return bad()
	}
	if out.Environment != nil && !slices.Contains(envs, *out.Environment) {
		return bad()
	}
	if out.AppVersion != nil && utf8.RuneCountInString(*out.AppVersion) > maxBugAppVersion {
		return bad()
	}
	if out.Steps != nil && utf8.RuneCountInString(*out.Steps) > maxBugSteps {
		return bad()
	}
	return out, nil
}
