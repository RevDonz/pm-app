package search

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/rank"
)

// SeedOptions is the shape of one search seed.
type SeedOptions struct {
	ProjectKey   string // the new project's key (must not exist)
	Items        int    // work items to create (numbers 1..Items)
	Comments     int    // member comments spread over those items
	CreatorEmail string // an existing user: project creator and member, item and comment author
}

// ErrSeedKeyExists is returned by Seed when the project key is taken.
var ErrSeedKeyExists = errors.New("search: seed project key already exists")

// The word lists the seed draws titles, descriptions and comments from.
// seedCommentWords appear in comments only, so a search for one exercises
// the comment branch alone.
var (
	seedVerbs = []string{"perbaiki", "tambahkan", "periksa", "rapikan", "selesaikan", "tinjau", "hapus", "ubah",
		"susun", "kirim", "hitung", "sinkronkan", "optimalkan", "dokumentasikan", "uji", "pindahkan"}
	seedNouns = []string{"laporan", "pembayaran", "faktur", "jadwal", "pengguna", "notifikasi", "halaman", "formulir",
		"anggaran", "pelanggan", "gudang", "pengiriman", "kontrak", "dasbor", "sandi", "lampiran", "invoice", "stok"}
	seedModifiers = []string{"bulanan", "harian", "mingguan", "cabang", "pusat", "mobile", "internal", "eksternal",
		"otomatis", "manual", "baru", "lama", "darurat", "tahunan"}
	seedDescTail = []string{"agar tim keuangan bisa menutup pembukuan tepat waktu", "karena pelanggan melaporkan angka yang tidak cocok",
		"sesuai permintaan kepala cabang pada rapat minggu lalu", "dan pastikan tidak ada data ganda setelah proses selesai",
		"supaya waktu muat halaman turun di bawah dua detik", "dengan mengikuti pedoman desain yang sudah disepakati"}
	seedCommentTail = []string{"sudah saya cek dan hasilnya sesuai", "masih ada selisih kecil, mohon dilihat lagi",
		"saya lanjutkan besok pagi setelah rapat", "menunggu jawaban dari tim gudang", "sudah dikirim ke staging untuk dicoba",
		"perlu persetujuan dari atasan dulu"}
	seedCommentWords = []string{"kuitansi", "notulensi", "bonggol", "tenggat", "pelunasan", "rekonsiliasi", "dispensasi",
		"verifikasi", "lembur", "restitusi"}
)

// CheckSeedTarget reports an error unless databaseURL is a dev database:
// host localhost or 127.0.0.1, port 55432, database pm, pm_e2e, test_* or pm_perf_*.
// It checks what pgx will really connect to (pgconn.ParseConfig, so ?host=,
// ?port=, ?dbname= overrides count) for the primary and every fallback.
func CheckSeedTarget(databaseURL string) error {
	cfg, err := pgconn.ParseConfig(databaseURL)
	if err != nil {
		return errors.New("DATABASE_URL tidak valid")
	}
	for _, c := range append([]*pgconn.Config{cfg}, fallbackConfigs(cfg)...) {
		if (c.Host != "localhost" && c.Host != "127.0.0.1") || c.Port != 55432 {
			return fmt.Errorf("seedsearch menolak host %s:%d: hanya localhost:55432", c.Host, c.Port)
		}
	}
	if db := cfg.Database; db != "pm" && db != "pm_e2e" && !strings.HasPrefix(db, "test_") && !(strings.HasPrefix(db, "pm_perf_") && len(db) > len("pm_perf_")) {
		return fmt.Errorf("seedsearch menolak database %q: hanya pm, pm_e2e, test_* atau pm_perf_*", db)
	}
	return nil
}

func fallbackConfigs(cfg *pgconn.Config) []*pgconn.Config {
	out := make([]*pgconn.Config, 0, len(cfg.Fallbacks))
	for _, f := range cfg.Fallbacks {
		out = append(out, &pgconn.Config{Host: f.Host, Port: f.Port})
	}
	return out
}

// Seed creates project o.ProjectKey with o.Items work items, o.Comments
// comments and their status history, by bulk INSERT ... SELECT. Titles,
// descriptions and comments are Indonesian-ish text; sort keys are a valid
// rank chain; items spread over the project's seven default-category statuses
// (chosen by category) with consistent history rows (create, then a move to
// the item's current status); about 5% are archived and 1% soft-deleted. It
// refuses an existing key and writes everything in one transaction.
//
// It is a search-only seed (no intake mix, assignees, labels or confirmations).
func Seed(ctx context.Context, pool *pgxpool.Pool, o SeedOptions) (uuid.UUID, error) {
	if o.Items < 1 || o.Comments < 0 {
		return uuid.Nil, errors.New("search: seed needs Items >= 1 and Comments >= 0")
	}
	keys := make([]string, o.Items)
	prev := ""
	for i := range keys {
		k, err := rank.After(prev)
		if err != nil {
			return uuid.Nil, fmt.Errorf("search: seed sort keys: %w", err)
		}
		keys[i], prev = k, k
	}
	pid := uuid.Must(uuid.NewV7())
	tx, err := pool.Begin(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var creator uuid.UUID
	if err := tx.QueryRow(ctx, `SELECT id FROM users WHERE email = $1`, o.CreatorEmail).Scan(&creator); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return uuid.Nil, fmt.Errorf("search: seed creator %q not found", o.CreatorEmail)
		}
		return uuid.Nil, err
	}
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM projects WHERE key = $1)`, o.ProjectKey).Scan(&exists); err != nil {
		return uuid.Nil, err
	}
	if exists {
		return uuid.Nil, ErrSeedKeyExists
	}
	steps := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO projects (id, key, name, emoji, is_private, item_seq, created_by)
		  VALUES ($1, $2, 'Proyek uji pencarian', '🔎', false, $3, $4)`, []any{pid, o.ProjectKey, int64(o.Items), creator}},
		{`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, []any{pid, creator}},
		// Statuses by category: name, category, position.
		{`INSERT INTO statuses (id, project_id, name, category, position, color)
		  SELECT gen_random_uuid(), $1, s.name, s.category, s.pos, '#64748b'
		  FROM (VALUES ('Backlog','backlog',1), ('To Do','unstarted',2), ('In Progress','started',3),
		               ('In Review','review',4), ('Menunggu Konfirmasi','awaiting_confirmation',5),
		               ('Done','done',6), ('Dibatalkan','cancelled',7)) AS s(name, category, pos)`, []any{pid}},
		// Items. Status category by n mod 20: 0-3 backlog, 4-8 unstarted, 9-12 started, 13-14 review,
		// 15 awaiting_confirmation, 16-18 done, 19 cancelled. Created over the last 180 days, updated
		// after creation.
		{`INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, priority,
		                         sort_key, created_by, created_at, updated_at, archived_at, deleted_at)
		  SELECT gen_random_uuid(), $1, g.n,
		         (ARRAY['task','bug','feature'])[1 + g.n % 3],
		         ($4::text[])[1 + (g.n * 7) % cardinality($4::text[])] || ' ' ||
		           ($5::text[])[1 + (g.n * 13) % cardinality($5::text[])] || ' ' ||
		           ($6::text[])[1 + (g.n * 31) % cardinality($6::text[])] ||
		           CASE WHEN g.n % 3 = 0 THEN ' tahap ' || (g.n % 50) ELSE '' END,
		         ($4::text[])[1 + (g.n * 11) % cardinality($4::text[])] || ' ' ||
		           ($5::text[])[1 + (g.n * 17) % cardinality($5::text[])] || ' ' ||
		           ($7::text[])[1 + (g.n * 5) % cardinality($7::text[])] || '.',
		         st.id, (ARRAY['none','low','medium','high','urgent'])[1 + g.n % 5],
		         ($8::text[])[g.n], $3,
		         now() - make_interval(secs => (180 * 86400 * (1 - g.n::float8 / $2::int))::int + 3600),
		         now() - make_interval(secs => (180 * 86400 * (1 - g.n::float8 / $2::int))::int),
		         CASE WHEN g.n % 20 = 17 THEN now() - interval '1 day' END,
		         CASE WHEN g.n % 100 = 99 THEN now() - interval '2 days' END
		  FROM generate_series(1, $2::int) AS g(n)
		  JOIN statuses st ON st.project_id = $1 AND st.category = (CASE
		        WHEN g.n % 20 < 4 THEN 'backlog' WHEN g.n % 20 < 9 THEN 'unstarted' WHEN g.n % 20 < 13 THEN 'started'
		        WHEN g.n % 20 < 15 THEN 'review' WHEN g.n % 20 = 15 THEN 'awaiting_confirmation'
		        WHEN g.n % 20 < 19 THEN 'done' ELSE 'cancelled' END)`,
			[]any{pid, int32(o.Items), creator, seedVerbs, seedNouns, seedModifiers, seedDescTail, keys}},
		// History: every item is created in Backlog, then moved once to its current status
		// when that differs.
		{`INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name,
		                                  to_category, actor_user_id, source, at)
		  SELECT gen_random_uuid(), w.project_id, w.id, NULL, b.id, b.name, b.category, $2, 'create', w.created_at
		  FROM work_items w JOIN statuses b ON b.project_id = w.project_id AND b.category = 'backlog'
		  WHERE w.project_id = $1`, []any{pid, creator}},
		{`INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name,
		                                  to_category, actor_user_id, source, at)
		  SELECT gen_random_uuid(), w.project_id, w.id, b.id, s.id, s.name, s.category, $2, 'move', w.updated_at
		  FROM work_items w
		  JOIN statuses s ON s.id = w.status_id
		  JOIN statuses b ON b.project_id = w.project_id AND b.category = 'backlog'
		  WHERE w.project_id = $1 AND s.category <> 'backlog'`, []any{pid, creator}},
		// Comments: item picked by (c * 37) mod Items; every 10th comment carries one of the
		// comment-only words, so each such word is on ~1% of the comments.
		{`INSERT INTO comments (id, item_id, kind, author_user_id, body_text, created_at)
		  SELECT gen_random_uuid(), w.id, 'member', $2,
		         ($4::text[])[1 + (g.c * 3) % cardinality($4::text[])] || ' ' ||
		           ($5::text[])[1 + (g.c * 5) % cardinality($5::text[])] ||
		           CASE WHEN g.c % 10 = 0 THEN ' ' || ($6::text[])[1 + (g.c / 10) % cardinality($6::text[])] ELSE '' END || ', ' ||
		           ($7::text[])[1 + (g.c * 7) % cardinality($7::text[])] || '.',
		         w.created_at + make_interval(secs => g.c % 86400 + 60)
		  FROM generate_series(1, $3::int) AS g(c)
		  JOIN work_items w ON w.project_id = $1 AND w.number = 1 + (g.c * 37) % $8::int`,
			[]any{pid, creator, int32(o.Comments), seedVerbs, seedNouns, seedCommentWords, seedCommentTail, int32(o.Items)}},
	}
	for i, s := range steps {
		if _, err := tx.Exec(ctx, s.sql, s.args...); err != nil {
			return uuid.Nil, fmt.Errorf("search: seed step %d: %w", i, err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return uuid.Nil, err
	}
	return pid, nil
}

// CheckSeedTargetFase3 is CheckSeedTarget minus the shared dev database: the
// Fase 3 seed and the pages seed write tens of thousands of rows (the latter
// also GB of WAL) and must never land in `pm`.
func CheckSeedTargetFase3(databaseURL string) error {
	if err := CheckSeedTarget(databaseURL); err != nil {
		return err
	}
	cfg, _ := pgconn.ParseConfig(databaseURL)
	if cfg.Database == "pm" {
		return errors.New("seedsearch: the fase3 presets and -pages refuse the shared dev database pm (use pm_e2e, test_* or pm_perf_*)")
	}
	return nil
}
