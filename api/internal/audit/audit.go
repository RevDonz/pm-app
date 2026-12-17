// Package audit is the audit log: one row in audit_events for every change of
// access or configuration and every sign-in, written inside the transaction of
// the action itself, so a rolled-back action leaves no row and a committed one
// always has its row.
//
// What the log never holds: passwords, tokens, secrets, email bodies, comment
// text or descriptions. data carries ids, names or titles at the time, and
// counts only; Log drops every key that is not in allowedData and every value
// that is not a short string, number, bool or short list of strings.
package audit

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Retention is how long events are kept. The database enforces it too: its
// guard refuses to delete anything younger (migration 0036).
const Retention = 365 * 24 * time.Hour

const (
	maxString = 120
	maxList   = 20
	maxLabel  = 200
)

// Event is one thing that happened. Zero ids are stored as NULL.
type Event struct {
	ActorID    uuid.UUID // who did it; uuid.Nil for the system or a visitor
	ActorLabel string    // name (or email) at that time; filled from users when empty and ActorID is set
	IP         string    // only kept for auth.* events
	Action     string    // dotted, see Actions
	TargetType string    // "user", "project", "page", "task", "token", ...
	TargetID   uuid.UUID
	ProjectID  uuid.UUID
	Data       map[string]any
}

// allowedData is the whitelist of data keys: ids, names, titles and counts.
var allowedData = map[string]bool{
	"name": true, "title": true, "key": true, "email": true, "role": true, "from": true, "to": true,
	"count": true, "created": true, "updated": true, "skipped": true, "source": true, "scope": true,
	"reason": true, "kind": true, "fields": true, "tab": true, "format": true, "rows": true,
	"user_id": true, "user": true, "item_key": true, "tokens": true, "sessions": true, "paused": true,
	"expires_in_days": true, "limited": true, "locked": true, "total": true, "pages": true, "tasks": true,
	"projects": true, "revoked": true, "comments": true,
}

// Log writes e inside tx. A failure must fail the action: the caller returns it.
func Log(ctx context.Context, tx pgx.Tx, e Event) error {
	if !validAction(e.Action) {
		return errors.New("audit: bad action " + e.Action)
	}
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	label := clip(e.ActorLabel, maxLabel)
	if label == "" && e.ActorID != uuid.Nil {
		// A missing user (system actor) leaves the label empty.
		if err := tx.QueryRow(ctx, `SELECT name FROM users WHERE id = $1`, e.ActorID).Scan(&label); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	var ip *netip.Addr
	if strings.HasPrefix(e.Action, "auth.") {
		if a, err := netip.ParseAddr(e.IP); err == nil {
			ip = &a
		}
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO audit_events (id, actor_user_id, actor_label, actor_ip, action, target_type, target_id, project_id, data)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		id, nilID(e.ActorID), label, ip, e.Action, e.TargetType, nilID(e.TargetID), nilID(e.ProjectID), clean(e.Data))
	return err
}

func nilID(id uuid.UUID) *uuid.UUID {
	if id == uuid.Nil {
		return nil
	}
	return &id
}

func validAction(a string) bool {
	if a == "" || len(a) > 60 {
		return false
	}
	dot := strings.IndexByte(a, '.')
	return dot > 0 && dot < len(a)-1 && strings.Count(a, ".") == 1 && strings.ToLower(a) == a
}

func clip(s string, n int) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) {
			return ' '
		}
		return r
	}, s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + "…"
}

// clean keeps the whitelisted keys with small plain values.
func clean(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		if !allowedData[k] {
			slog.Warn("audit: data key dropped", "key", k)
			continue
		}
		switch x := v.(type) {
		case string:
			out[k] = clip(x, maxString)
		case bool, int, int32, int64, uint, uint32, uint64, float64:
			out[k] = x
		case uuid.UUID:
			out[k] = x.String()
		case []string:
			l := make([]string, 0, min(len(x), maxList))
			for _, s := range x[:min(len(x), maxList)] {
				l = append(l, clip(s, maxString))
			}
			out[k] = l
		case nil:
		default:
			slog.Warn("audit: data value dropped", "key", k)
		}
	}
	return out
}

// LogPool writes e in a short transaction of its own, for the things that happen
// outside any other write (a failed sign-in, a logout, the viewer's own access).
func LogPool(ctx context.Context, pool *pgxpool.Pool, e Event) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	if err := Log(ctx, tx, e); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

const pruneBatch = 1000

// Prune deletes events older than Retention through audit_prune(), the only
// way the guard trigger allows a delete, and returns how many it deleted.
func Prune(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	var total int64
	for {
		var n int64
		if err := pool.QueryRow(ctx, `SELECT audit_prune($1)`, pruneBatch).Scan(&n); err != nil {
			return total, err
		}
		total += n
		if n < pruneBatch {
			return total, nil
		}
	}
}

// LogIfAvailable is Log for the operator commands that may run on a database
// restored from a backup older than migration 0036, before the api migrated
// it: without the table there is nothing to write to, and the command must go on.
func LogIfAvailable(ctx context.Context, tx pgx.Tx, e Event) error {
	var ok bool
	if err := tx.QueryRow(ctx, `SELECT to_regclass('audit_events') IS NOT NULL`).Scan(&ok); err != nil || !ok {
		return err
	}
	return Log(ctx, tx, e)
}
