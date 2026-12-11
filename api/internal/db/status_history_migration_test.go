package db_test

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// versionBefore returns the highest migration version below v found in
// ./migrations (0007 once the visibility migration is merged).
func versionBefore(t *testing.T, v uint) uint {
	t.Helper()
	entries, err := os.ReadDir("migrations")
	require.NoError(t, err)
	re := regexp.MustCompile(`^(\d+)_.*\.up\.sql$`)
	var best uint
	for _, e := range entries {
		m := re.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		n, err := strconv.ParseUint(m[1], 10, 32)
		require.NoError(t, err)
		if uint(n) < v && uint(n) > best {
			best = uint(n)
		}
	}
	require.NotZero(t, best)
	return best
}

type histRow struct {
	From   *uuid.UUID
	To     uuid.UUID
	ToName string
	ToCat  string
	Actor  *uuid.UUID
	Source string
	At     time.Time
}

// TestStatusHistoryBackfill seeds Fase-1 shaped activities on a database at
// the version before 0008, applies 0008's up file and checks the backfilled
// rows and the reconciliation notice.
func TestStatusHistoryBackfill(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 8)))
	ctx := context.Background()

	var mu sync.Mutex
	var notices []string
	cfg, err := pgx.ParseConfig(url)
	require.NoError(t, err)
	cfg.OnNotice = func(_ *pgconn.PgConn, n *pgconn.Notice) {
		mu.Lock()
		notices = append(notices, n.Message)
		mu.Unlock()
	}
	conn, err := pgx.ConnectConfig(ctx, cfg)
	require.NoError(t, err)
	defer conn.Close(ctx)

	exec := func(sql string, args ...any) {
		t.Helper()
		_, err := conn.Exec(ctx, sql, args...)
		require.NoError(t, err)
	}
	newID := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }
	t0 := time.Date(2026, 3, 1, 8, 0, 0, 0, time.UTC)
	at := func(min int) time.Time { return t0.Add(time.Duration(min) * time.Minute) }

	u := newID()
	exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
	      VALUES ($1, 'u@x.test', 'Budi', 'budi', 'x', 'admin', '#fff')`, u)
	proj := newID()
	exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'Billing', $2)`, proj, u)

	type st struct {
		id        uuid.UUID
		name, cat string
	}
	sts := map[string]st{}
	for i, s := range [][2]string{
		{"Backlog", "backlog"}, {"To Do", "unstarted"}, {"In Progress", "started"}, {"In Review", "review"},
		{"Menunggu Konfirmasi", "awaiting_confirmation"}, {"Done", "done"}, {"Dibatalkan", "cancelled"},
	} {
		x := st{newID(), s[0], s[1]}
		sts[s[0]] = x
		exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, $3, $4, $5, '#999')`,
			x.id, proj, x.name, x.cat, i)
	}
	ref := func(s st) map[string]any { return map[string]any{"id": s.id, "name": s.name, "category": s.cat} }

	num := 0
	item := func(status string, created time.Time, deleted bool) uuid.UUID {
		t.Helper()
		num++
		id := newID()
		var del *time.Time
		if deleted {
			d := created.Add(24 * time.Hour)
			del = &d
		}
		exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by, created_at, updated_at, deleted_at)
		      VALUES ($1, $2, $3, 'task', 'T', $4, 'none', $5, $6, $7, $7, $8)`,
			id, proj, num, sts[status].id, "a"+strconv.Itoa(num), u, created, del)
		return id
	}
	activity := func(id, itemID uuid.UUID, actor *uuid.UUID, label *string, kind string, data any, when time.Time) {
		t.Helper()
		var raw []byte
		if data != nil {
			var err error
			raw, err = json.Marshal(data)
			require.NoError(t, err)
		}
		exec(`INSERT INTO activities (id, project_id, item_id, actor_user_id, actor_label, kind, data, created_at)
		      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, id, proj, itemID, actor, label, kind, raw, when)
	}
	budi, sistem, sari := "Budi", "Sistem", "Sari"
	moved := func(itemID uuid.UUID, actor *uuid.UUID, label *string, from, to string, when time.Time) {
		t.Helper()
		activity(newID(), itemID, actor, label, "status_changed", map[string]any{"from": ref(sts[from]), "to": ref(sts[to])}, when)
	}
	created := func(itemID uuid.UUID, when time.Time) {
		activity(newID(), itemID, &u, &budi, "created", nil, when)
	}

	// A: member moves, then the 7-day auto-close.
	a := item("Done", at(0), false)
	created(a, at(0))
	moved(a, &u, &budi, "To Do", "In Progress", at(10))
	activity(newID(), a, &u, &budi, "title_changed", map[string]any{"from": "x", "to": "T"}, at(15))
	moved(a, &u, &budi, "In Progress", "Menunggu Konfirmasi", at(20))
	moved(a, nil, &sistem, "Menunggu Konfirmasi", "Done", at(30))
	activity(newID(), a, nil, &sistem, "confirmation_expired", map[string]any{"reason": "ditutup otomatis, tidak ada respons pemohon"}, at(30))

	// B: imported, never moved.
	b := item("Backlog", at(40), false)
	activity(newID(), b, &u, &budi, "imported", nil, at(40))

	// C: created straight into awaiting, confirmed by the requester.
	c := item("Done", at(50), false)
	created(c, at(50))
	moved(c, nil, &sari, "Menunggu Konfirmasi", "Done", at(60))
	activity(newID(), c, nil, &sari, "confirmation_confirmed", nil, at(60))

	// D: soft-deleted.
	d := item("Done", at(70), true)
	created(d, at(70))
	moved(d, &u, &budi, "To Do", "Done", at(80))

	// E: the last move does not match the current status.
	e := item("In Review", at(90), false)
	created(e, at(90))
	moved(e, &u, &budi, "To Do", "In Progress", at(100))

	// F: two moves in one transaction (shared created_at), ids x < y. y is
	// inserted first so only the id order can put x first.
	f := item("In Review", at(110), false)
	created(f, at(110))
	x, y := newID(), newID()
	require.Negative(t, strings.Compare(x.String(), y.String()))
	activity(y, f, &u, &budi, "status_changed", map[string]any{"from": ref(sts["In Progress"]), "to": ref(sts["In Review"])}, at(120))
	activity(x, f, &u, &budi, "status_changed", map[string]any{"from": ref(sts["To Do"]), "to": ref(sts["In Progress"])}, at(120))

	// G: created, never moved.
	g := item("To Do", at(130), false)
	created(g, at(130))

	up, err := os.ReadFile("migrations/0008_item_status_history.up.sql")
	require.NoError(t, err)
	_, err = conn.Exec(ctx, string(up))
	require.NoError(t, err, "reconciliation never fails the migration")

	rows := func(itemID uuid.UUID) []histRow {
		t.Helper()
		rs, err := conn.Query(ctx, `
			SELECT from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at
			FROM item_status_history WHERE item_id = $1 AND project_id = $2 ORDER BY at, id`, itemID, proj)
		require.NoError(t, err)
		out, err := pgx.CollectRows(rs, func(r pgx.CollectableRow) (histRow, error) {
			var h histRow
			err := r.Scan(&h.From, &h.To, &h.ToName, &h.ToCat, &h.Actor, &h.Source, &h.At)
			h.At = h.At.UTC()
			return h, err
		})
		require.NoError(t, err)
		return out
	}
	row := func(from, to string, actor *uuid.UUID, source string, when time.Time) histRow {
		var f *uuid.UUID
		if from != "" {
			id := sts[from].id
			f = &id
		}
		return histRow{From: f, To: sts[to].id, ToName: to, ToCat: sts[to].cat, Actor: actor, Source: source, At: when}
	}

	assert.Equal(t, []histRow{
		row("", "To Do", &u, "create", at(0)),
		row("To Do", "In Progress", &u, "move", at(10)),
		row("In Progress", "Menunggu Konfirmasi", &u, "move", at(20)),
		row("Menunggu Konfirmasi", "Done", nil, "auto_close", at(30)),
	}, rows(a), "A")
	assert.Equal(t, []histRow{row("", "Backlog", &u, "import", at(40))}, rows(b), "B")
	assert.Equal(t, []histRow{
		row("", "Menunggu Konfirmasi", &u, "create", at(50)),
		row("Menunggu Konfirmasi", "Done", nil, "requester", at(60)),
	}, rows(c), "C")
	assert.Equal(t, []histRow{
		row("", "To Do", &u, "create", at(70)),
		row("To Do", "Done", &u, "move", at(80)),
	}, rows(d), "D (soft-deleted)")
	assert.Equal(t, []histRow{
		row("", "To Do", &u, "create", at(90)),
		row("To Do", "In Progress", &u, "move", at(100)),
	}, rows(e), "E")
	assert.Equal(t, []histRow{
		row("", "To Do", &u, "create", at(110)),
		row("To Do", "In Progress", &u, "move", at(120)),
		row("In Progress", "In Review", &u, "move", at(120)),
	}, rows(f), "F: x before y")
	assert.Equal(t, []histRow{row("", "To Do", &u, "create", at(130))}, rows(g), "G")

	var total int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM item_status_history`).Scan(&total))
	assert.Equal(t, 15, total, "4+1+2+2+2+3+1")

	mu.Lock()
	defer mu.Unlock()
	require.Len(t, notices, 1, "only E mismatches: %v", notices)
	assert.Contains(t, notices[0], "1 item(s)")
	assert.Contains(t, notices[0], "item_status_history")
}

// The backfilled ids are UUIDv7 (all ids are), and a clean database gets no notice.
func TestStatusHistoryBackfillIDsAndNoNoticeWhenClean(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 8)))
	ctx := context.Background()
	var notices []string
	cfg, err := pgx.ParseConfig(url)
	require.NoError(t, err)
	cfg.OnNotice = func(_ *pgconn.PgConn, n *pgconn.Notice) { notices = append(notices, n.Message) }
	conn, err := pgx.ConnectConfig(ctx, cfg)
	require.NoError(t, err)
	defer conn.Close(ctx)

	u, p, s, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, []any{u}},
		{`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, []any{p, u}},
		{`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'To Do', 'unstarted', 0, '#999')`, []any{s, p}},
		{`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by, created_at)
		  VALUES ($1, $2, 1, 'task', 'T', $3, 'none', 'a0', $4, '2026-03-01T08:00:00.123456Z')`, []any{it, p, s, u}},
	} {
		_, err := conn.Exec(ctx, q.sql, q.args...)
		require.NoError(t, err)
	}
	up, err := os.ReadFile("migrations/0008_item_status_history.up.sql")
	require.NoError(t, err)
	_, err = conn.Exec(ctx, string(up))
	require.NoError(t, err)
	assert.Empty(t, notices)

	var id uuid.UUID
	require.NoError(t, conn.QueryRow(ctx, `SELECT id FROM item_status_history WHERE item_id = $1`, it).Scan(&id))
	assert.Equal(t, uuid.Version(7), id.Version())
	assert.Equal(t, uuid.RFC4122, id.Variant())
	sec, nsec := id.Time().UnixTime()
	assert.Equal(t, time.Date(2026, 3, 1, 8, 0, 0, 123_000_000, time.UTC), time.Unix(sec, nsec).UTC(),
		"the timestamp part is work_items.created_at (ms)")
}
