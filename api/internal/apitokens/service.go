package apitokens

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mail"
	"pmapp/internal/token"
	"pmapp/internal/wib"
)

// MaxActive is how many active tokens one user may have (G32).
const MaxActive = 20

// ExpiryDays are the lifetimes a token can be created with (G32).
var ExpiryDays = []int{30, 90, 365}

const maxNameRunes = 60

// lockUserTokens is the class id (int4) of the two-key advisory lock that
// serialises one user's token creation (registered in jobs/prune.go).
const lockUserTokens int32 = 0x706d_0015

// ProjectRef is a project of a per-project token. ID is null for a project
// the viewer may not see (hiddenProject).
type ProjectRef struct {
	ID   *uuid.UUID `json:"id"`
	Key  string     `json:"key"`
	Name string     `json:"name"`
}

// TokenDTO is a token as its owner sees it. It is built field by field from
// queries that never select token_hash or pw_fingerprint; dbq.ApiToken is
// never serialised.
type TokenDTO struct {
	ID           uuid.UUID    `json:"id"`
	Name         string       `json:"name"`
	Prefix       string       `json:"prefix"`
	Scope        string       `json:"scope"`
	AllProjects  bool         `json:"all_projects"`
	Projects     []ProjectRef `json:"projects"` // never nil; empty when AllProjects
	CreatedAt    time.Time    `json:"created_at"`
	ExpiresAt    time.Time    `json:"expires_at"`
	ExpiresOn    string       `json:"expires_on"` // last valid WIB day, YYYY-MM-DD
	LastUsedAt   *time.Time   `json:"last_used_at"`
	RevokedAt    *time.Time   `json:"revoked_at"`
	RevokeReason *string      `json:"revoke_reason"`
	Active       bool         `json:"active"`
}

// Owner is the owner of a token on the admin page.
type Owner struct {
	ID    uuid.UUID `json:"id"`
	Name  string    `json:"name"`
	Email string    `json:"email"`
}

// AdminTokenDTO is a token as an admin sees it.
type AdminTokenDTO struct {
	TokenDTO
	User       Owner       `json:"user"`
	LastUsedIP *netip.Addr `json:"last_used_ip"`
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func errInvalidProjects() *httpx.Error {
	return unprocessable("invalid_projects", "Pilih proyek yang bisa Anda lihat.")
}

func errWrongPassword() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "wrong_password", Message: "Password salah."}
}

func errTokenNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "token_not_found", Message: "Token tidak ditemukan."}
}

// createInput is a validated creation request, before the password check.
type createInput struct {
	name       string
	scope      string
	projectIDs []uuid.UUID // nil: all projects
	days       int
	ip         string
}

// cleanTokenName trims name and reports whether it is 1–60 characters, none
// of them one that httpx.BadLabelRune refuses.
func cleanTokenName(name string) (string, bool) {
	name = strings.TrimSpace(name)
	n := utf8.RuneCountInString(name)
	return name, n >= 1 && n <= maxNameRunes && !strings.ContainsFunc(name, httpx.BadLabelRune)
}

// validate checks everything that needs neither the password nor the
// database. project_ids must be present: null means all projects, and a
// missing key is refused rather than read as the widest grant.
func (r createReq) validate(ip string) (createInput, *httpx.Error) {
	in := createInput{scope: r.Scope, days: r.ExpiresInDays, ip: ip}
	var ok bool
	if in.name, ok = cleanTokenName(r.Name); !ok {
		return in, unprocessable("invalid_token_name", "Nama token 1–60 karakter.")
	}
	if r.Scope != auth.ScopeRead && r.Scope != auth.ScopeWrite {
		return in, unprocessable("invalid_scope", "Pilih akses baca saja atau baca dan tulis.")
	}
	if !r.ProjectIDs.Set {
		return in, errInvalidProjects()
	}
	if r.ProjectIDs.Val != nil {
		in.projectIDs = slices.Clone(*r.ProjectIDs.Val)
		slices.SortFunc(in.projectIDs, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
		in.projectIDs = slices.Compact(in.projectIDs)
		if len(in.projectIDs) == 0 {
			return in, errInvalidProjects()
		}
	}
	if !slices.Contains(ExpiryDays, r.ExpiresInDays) {
		return in, unprocessable("invalid_expiry", "Pilih masa berlaku 30, 90, atau 365 hari.")
	}
	return in, nil
}

// expiry is the start of the WIB day after the last valid day: a token made
// today for n days is valid through the whole n-th day after today.
func expiry(now time.Time, days int) time.Time {
	return wib.DayStart(wib.Today(now).AddDate(0, 0, days+1)).UTC()
}

// expiresOn is the last valid WIB day of a token that ends at expiresAt.
func expiresOn(expiresAt time.Time) string { return wib.Format(expiresAt.Add(-time.Nanosecond)) }

// create makes the token in one transaction and queues the notice to its
// owner. verifiedHash is the password_hash the caller checked
// current_password against: both the fingerprint and the INSERT's condition
// use it, so a password change or deactivation after that check leaves no
// token (403 wrong_password).
func (h *Handlers) create(ctx context.Context, userID uuid.UUID, email, verifiedHash string, in createInput) (TokenDTO, string, error) {
	now := h.now().UTC().Truncate(time.Microsecond)
	raw, hash := token.NewAPI()
	id, err := uuid.NewV7()
	if err != nil {
		return TokenDTO{}, "", err
	}
	dto := TokenDTO{
		ID: id, Name: in.name, Prefix: token.APIPrefix(raw), Scope: in.scope, AllProjects: in.projectIDs == nil,
		Projects: []ProjectRef{}, CreatedAt: now, ExpiresAt: expiry(now, in.days), Active: true,
	}
	dto.ExpiresOn = expiresOn(dto.ExpiresAt)
	var ip *netip.Addr
	if a, err := netip.ParseAddr(in.ip); err == nil {
		ip = &a
	}
	err = db.WithTx(ctx, h.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if err := q.LockUserTokens(ctx, dbq.LockUserTokensParams{Class: lockUserTokens, UserID: userID}); err != nil {
			return fmt.Errorf("lock user tokens: %w", err)
		}
		projects := "Semua proyek"
		if in.projectIDs != nil {
			rows, err := q.VisibleProjectsAmong(ctx, dbq.VisibleProjectsAmongParams{UserID: userID, Ids: in.projectIDs})
			if err != nil {
				return fmt.Errorf("visible projects: %w", err)
			}
			if len(rows) != len(in.projectIDs) { // hidden and missing alike
				return errInvalidProjects()
			}
			keys := make([]string, len(rows))
			for i, p := range rows {
				dto.Projects = append(dto.Projects, ProjectRef{ID: &p.ID, Key: p.Key, Name: p.Name})
				keys[i] = p.Key
			}
			projects = strings.Join(keys, ", ")
		}
		active, err := q.CountActiveTokens(ctx, userID)
		if err != nil {
			return fmt.Errorf("count active: %w", err)
		}
		if active >= MaxActive {
			return &httpx.Error{Status: http.StatusConflict, Code: "too_many_tokens",
				Message: fmt.Sprintf("Maksimal %d token aktif per akun. Cabut token yang tidak dipakai.", MaxActive)}
		}
		n, err := q.InsertToken(ctx, dbq.InsertTokenParams{
			ID: id, UserID: userID, VerifiedPasswordHash: verifiedHash, PwFingerprint: Fingerprint(verifiedHash),
			Name: dto.Name, TokenHash: hash, TokenPrefix: dto.Prefix, Scope: dto.Scope, AllProjects: dto.AllProjects,
			CreatedAt: pgtype.Timestamptz{Time: dto.CreatedAt, Valid: true},
			ExpiresAt: pgtype.Timestamptz{Time: dto.ExpiresAt, Valid: true}, CreatedIp: ip,
		})
		if err != nil {
			return fmt.Errorf("insert: %w", err)
		}
		if n != 1 {
			return errWrongPassword()
		}
		if in.projectIDs != nil {
			if err := q.InsertTokenProjects(ctx, dbq.InsertTokenProjectsParams{TokenID: id, ProjectIds: in.projectIDs}); err != nil {
				return fmt.Errorf("insert projects: %w", err)
			}
		}
		scope := "semua proyek"
		if in.projectIDs != nil {
			scope = "proyek terpilih"
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "token.created", ActorID: userID, TargetType: "token", TargetID: id,
			Data: map[string]any{"name": dto.Name, "scope": dto.Scope, "kind": scope, "expires_in_days": in.days}}); err != nil {
			return err
		}
		// Always sent, whatever the owner's email preferences (G32).
		return mail.Enqueue(ctx, tx, h.renderer, mail.Message{
			Kind: "api_token_created", To: email, DedupeKey: "api_token_created:" + id.String(),
			Data: mail.TokenCreatedData{Name: dto.Name, Scope: dto.Scope, Projects: projects, IP: in.ip, At: now},
		})
	})
	if err != nil {
		return TokenDTO{}, "", err
	}
	return dto, raw, nil
}

// hiddenProject stands in for a token's project the viewer may not see: it
// is constant, with no id (a UUIDv7 tells when the project was made), key or
// name (as everywhere else, admins get no bypass), but the token does not
// look as if it had no project.
var hiddenProject = ProjectRef{Key: "Privat", Name: "Proyek privat"}

// projectsOf loads the projects of tokens as viewer may see them: by key,
// hidden ones last.
func projectsOf(ctx context.Context, q *dbq.Queries, viewer uuid.UUID, tokenIDs []uuid.UUID) (map[uuid.UUID][]ProjectRef, error) {
	rows, err := q.ListTokenProjects(ctx, dbq.ListTokenProjectsParams{ViewerID: viewer, TokenIds: tokenIDs})
	if err != nil {
		return nil, fmt.Errorf("token projects: %w", err)
	}
	out := make(map[uuid.UUID][]ProjectRef, len(tokenIDs))
	for _, r := range rows {
		p := hiddenProject
		if r.Visible {
			p = ProjectRef{ID: &r.ID, Key: r.Key, Name: r.Name}
		}
		out[r.TokenID] = append(out[r.TokenID], p)
	}
	return out, nil
}

func orEmpty(ps []ProjectRef) []ProjectRef {
	if ps == nil {
		return []ProjectRef{}
	}
	return ps
}

func timePtr(t pgtype.Timestamptz) *time.Time {
	if !t.Valid {
		return nil
	}
	u := t.Time.UTC()
	return &u
}

// listMine returns userID's tokens (active, and ended in the last 30 days)
// and how many are active.
func listMine(ctx context.Context, q *dbq.Queries, userID uuid.UUID) ([]TokenDTO, int, error) {
	rows, err := q.ListUserTokens(ctx, userID)
	if err != nil {
		return nil, 0, fmt.Errorf("list tokens: %w", err)
	}
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	projects, err := projectsOf(ctx, q, userID, ids)
	if err != nil {
		return nil, 0, err
	}
	out, active := make([]TokenDTO, len(rows)), 0
	for i, r := range rows {
		out[i] = TokenDTO{
			ID: r.ID, Name: r.Name, Prefix: r.TokenPrefix, Scope: r.Scope, AllProjects: r.AllProjects,
			Projects: orEmpty(projects[r.ID]), CreatedAt: r.CreatedAt.Time.UTC(), ExpiresAt: r.ExpiresAt.Time.UTC(),
			ExpiresOn: expiresOn(r.ExpiresAt.Time), LastUsedAt: timePtr(r.LastUsedAt),
			RevokedAt: timePtr(r.RevokedAt), RevokeReason: r.RevokeReason, Active: r.Active,
		}
		if r.Active {
			active++
		}
	}
	return out, active, nil
}

// listAll returns every active token for the admin page, as viewer may see it.
func listAll(ctx context.Context, q *dbq.Queries, viewer uuid.UUID) ([]AdminTokenDTO, error) {
	rows, err := q.ListActiveTokens(ctx)
	if err != nil {
		return nil, fmt.Errorf("list active tokens: %w", err)
	}
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	projects, err := projectsOf(ctx, q, viewer, ids)
	if err != nil {
		return nil, err
	}
	out := make([]AdminTokenDTO, len(rows))
	for i, r := range rows {
		out[i] = AdminTokenDTO{
			TokenDTO: TokenDTO{
				ID: r.ID, Name: r.Name, Prefix: r.TokenPrefix, Scope: r.Scope, AllProjects: r.AllProjects,
				Projects: orEmpty(projects[r.ID]), CreatedAt: r.CreatedAt.Time.UTC(), ExpiresAt: r.ExpiresAt.Time.UTC(),
				ExpiresOn: expiresOn(r.ExpiresAt.Time), LastUsedAt: timePtr(r.LastUsedAt), Active: true,
			},
			User: Owner{ID: r.UserID, Name: r.UserName, Email: r.UserEmail}, LastUsedIP: r.LastUsedIp,
		}
	}
	return out, nil
}

// revokeOwn revokes a token of userID. A token that already ended is fine
// (idempotent); one that is missing or someone else's is 404 alike.
func revokeOwn(ctx context.Context, q *dbq.Queries, userID, id uuid.UUID) (bool, error) {
	n, err := q.RevokeOwnToken(ctx, dbq.RevokeOwnTokenParams{ID: id, UserID: userID})
	if err != nil || n > 0 {
		return n > 0, err
	}
	ok, err := q.OwnTokenExists(ctx, dbq.OwnTokenExistsParams{ID: id, UserID: userID})
	if err != nil {
		return false, err
	}
	if !ok {
		return false, errTokenNotFound()
	}
	return false, nil
}

// revokeAsAdmin revokes any token, recording the admin. One that already
// ended keeps its reason.
func revokeAsAdmin(ctx context.Context, q *dbq.Queries, adminID, id uuid.UUID) (bool, error) {
	n, err := q.RevokeTokenAsAdmin(ctx, dbq.RevokeTokenAsAdminParams{ID: id, AdminID: adminID})
	if err != nil || n > 0 {
		return n > 0, err
	}
	ok, err := q.TokenExists(ctx, id)
	if err != nil {
		return false, err
	}
	if !ok {
		return false, errTokenNotFound()
	}
	return false, nil
}

// asHTTP returns err's *httpx.Error, nil when it is not one.
func asHTTP(err error) *httpx.Error {
	var he *httpx.Error
	if errors.As(err, &he) {
		return he
	}
	return nil
}
