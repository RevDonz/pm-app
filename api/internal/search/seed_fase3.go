package search

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/rank"
	"pmapp/internal/wib"
)

// SeedParts selects which parts of the Fase 3 seed SeedFase3 writes.
type SeedParts struct{ Board, Overview, Heavy bool }

// SeedFase3Options is the shape of one Fase 3 seed.
type SeedFase3Options struct {
	Prefix       string    // project key prefix, 1-7 chars [A-Z][A-Z0-9]*: keys {Prefix}B, {Prefix}O1.., {Prefix}N
	CreatorEmail string    // an existing user: creator and member of every project
	Now          time.Time // "now" of the seed (zero: time.Now())
	Scale        float64   // 1 (or 0) = the spec numbers
	Parts        SeedParts
}

// SeedFase3Result names what SeedFase3 wrote. Projects lists every project of
// the Board and Overview parts (Board first when written, then O1, O2, ...);
// Overview1 is {Prefix}O1, the one with the 12 ended cycles.
type SeedFase3Result struct {
	Board, Heavy, Overview1 uuid.UUID
	BoardKey, HeavyKey      string
	Projects                []uuid.UUID
	Items, History          int // items and history rows of all parts (Board's few history rows excluded)
}

var seedPrefixRe = regexp.MustCompile(`^[A-Z][A-Z0-9]{0,6}$`)

const (
	f3BoardItems    = 1200
	f3BoardBlocks   = 300
	f3BoardSubtasks = 150
	f3OverviewItems = 10000
	f3OverviewHist  = 60000
	f3Projects      = 10
	f3Private       = 3
	f3Cycles        = 12
	f3Assignees     = 8 // seed1..seed8@fase3.test, members of every bulk project
)

// SeedFase3 writes the Fase 3 seed: Board (a public project of 1 200 open
// items with dates, blocks relations, sub-tasks, labels and assignees),
// Overview (10 projects with 10 000 items and 60 000 status-history rows over
// 12 months, 12 ended cycles in O1) and Heavy (one project of 10 000 items,
// 60 000 history rows and 12 ended cycles), both with labels and assignees
// (about 13 000 and 7 000 rows per 10 000 items). Everything is bulk INSERT ...
// SELECT over generate_series with a pseudo-random drawn from the row number
// (deterministic), one transaction per part. It refuses, before writing
// anything, a key that exists (ErrSeedKeyExists). Scale multiplies the item,
// history, relation and sub-task counts (project and cycle counts stay).
//
// The Board's items come on top of the Overview's 10 000: with both parts the
// Overview has 9 projects ({Prefix}O1..O9, 3 private), so Board + Overview
// make the 10 projects of the spec.
//
// Each part commits on its own: if a later part fails, the earlier ones stay
// (e.g. Board written, Overview failed). Remove them by hand before retrying,
// by deleting the projects whose key starts with the prefix (cascade).
func SeedFase3(ctx context.Context, pool *pgxpool.Pool, o SeedFase3Options) (SeedFase3Result, error) {
	var res SeedFase3Result
	if !o.Parts.Board && !o.Parts.Overview && !o.Parts.Heavy {
		return res, errors.New("search: seed fase3 needs at least one part")
	}
	if !seedPrefixRe.MatchString(o.Prefix) {
		return res, fmt.Errorf("search: seed fase3 prefix %q must match %s", o.Prefix, seedPrefixRe)
	}
	if o.Now.IsZero() {
		o.Now = time.Now()
	}
	if o.Scale == 0 {
		o.Scale = 1
	}
	if math.IsNaN(o.Scale) || o.Scale <= 0 || o.Scale > 10 {
		return res, fmt.Errorf("search: seed fase3 scale %v must be in (0, 10]", o.Scale)
	}
	scaled := func(n int) int { return max(1, int(math.Round(float64(n)*o.Scale))) }

	nOverview := f3Projects
	if o.Parts.Board {
		nOverview--
	}
	var keys []string
	if o.Parts.Board {
		keys = append(keys, o.Prefix+"B")
	}
	if o.Parts.Overview {
		for i := 1; i <= nOverview; i++ {
			keys = append(keys, fmt.Sprintf("%sO%d", o.Prefix, i))
		}
	}
	if o.Parts.Heavy {
		keys = append(keys, o.Prefix+"N")
	}
	var taken []string
	if err := pool.QueryRow(ctx, `SELECT coalesce(array_agg(key), '{}') FROM projects WHERE key = ANY($1)`, keys).Scan(&taken); err != nil {
		return res, err
	}
	if len(taken) > 0 {
		return res, fmt.Errorf("%w: %v", ErrSeedKeyExists, taken)
	}
	var creator uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM users WHERE email = $1`, o.CreatorEmail).Scan(&creator); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return res, fmt.Errorf("search: seed creator %q not found", o.CreatorEmail)
		}
		return res, err
	}
	s := &seeder{ctx: ctx, pool: pool, o: o, creator: creator, today: wib.Today(o.Now)}

	if o.Parts.Board {
		id, err := s.board(scaled(f3BoardItems), scaled(f3BoardBlocks), scaled(f3BoardSubtasks))
		if err != nil {
			return res, fmt.Errorf("search: seed fase3 board: %w", err)
		}
		res.Board, res.BoardKey = id, o.Prefix+"B"
		res.Projects = append(res.Projects, id)
		res.Items += scaled(f3BoardItems)
	}
	if o.Parts.Overview {
		ids := make([]uuid.UUID, nOverview)
		pk := make([]string, nOverview)
		priv := make([]bool, nOverview)
		for i := range ids {
			ids[i] = uuid.Must(uuid.NewV7())
			pk[i] = fmt.Sprintf("%sO%d", o.Prefix, i+1)
			priv[i] = i >= nOverview-f3Private
		}
		if err := s.bulk(ids, pk, priv, "Fase 3 proyek", scaled(f3OverviewItems), scaled(f3OverviewHist)); err != nil {
			return res, fmt.Errorf("search: seed fase3 overview: %w", err)
		}
		res.Overview1 = ids[0]
		res.Projects = append(res.Projects, ids...)
		res.Items += scaled(f3OverviewItems)
		res.History += scaled(f3OverviewHist)
	}
	if o.Parts.Heavy {
		id := uuid.Must(uuid.NewV7())
		if err := s.bulk([]uuid.UUID{id}, []string{o.Prefix + "N"}, []bool{false}, "Fase 3 berat", scaled(f3OverviewItems), scaled(f3OverviewHist)); err != nil {
			return res, fmt.Errorf("search: seed fase3 heavy: %w", err)
		}
		res.Heavy, res.HeavyKey = id, o.Prefix+"N"
		res.Items += scaled(f3OverviewItems)
		res.History += scaled(f3OverviewHist)
	}
	return res, nil
}

type seeder struct {
	ctx     context.Context
	pool    *pgxpool.Pool
	o       SeedFase3Options
	creator uuid.UUID
	today   time.Time // 00:00 WIB of today
}

func (s *seeder) tx(fn func(tx pgx.Tx) error) error {
	tx, err := s.pool.Begin(s.ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(s.ctx) }()
	// A pseudo-random in [0,1) from (row number, salt): deterministic.
	if _, err := tx.Exec(s.ctx, `CREATE OR REPLACE FUNCTION pg_temp.f3h(bigint, int) RETURNS float8
		LANGUAGE sql IMMUTABLE AS $$ SELECT (hashint8($1 * 64 + $2)::bigint & 2147483647) / 2147483648.0 $$`); err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(s.ctx)
}

func exec(ctx context.Context, tx pgx.Tx, name, sql string, args ...any) error {
	if _, err := tx.Exec(ctx, sql, args...); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	return nil
}

func sortKeys(n int) ([]string, error) {
	keys := make([]string, n)
	prev := ""
	for i := range keys {
		k, err := rank.After(prev)
		if err != nil {
			return nil, err
		}
		keys[i], prev = k, k
	}
	return keys, nil
}

const f3StatusesSQL = `INSERT INTO statuses (id, project_id, name, category, position, color)
	SELECT gen_random_uuid(), p, s.name, s.category, s.pos, '#64748b'
	FROM unnest($1::uuid[]) AS p
	CROSS JOIN (VALUES ('Backlog','backlog',1), ('To Do','unstarted',2), ('In Progress','started',3),
	                   ('In Review','review',4), ('Menunggu Konfirmasi','awaiting_confirmation',5),
	                   ('Done','done',6), ('Dibatalkan','cancelled',7)) AS s(name, category, pos)`

// board writes the Board project: B items, R blocks relations, S sub-tasks.
func (s *seeder) board(items, blocks, subtasks int) (uuid.UUID, error) {
	pid := uuid.Must(uuid.NewV7())
	keys, err := sortKeys(items)
	if err != nil {
		return uuid.Nil, err
	}
	subtasks = min(subtasks, items/2)
	blocks = min(blocks, items*7/20) // both-dated items are 70%; blockers and blocked are disjoint
	users := []string{"seed1@fase3.test", "seed2@fase3.test", "seed3@fase3.test"}
	err = s.tx(func(tx pgx.Tx) error {
		ctx := s.ctx
		steps := []struct {
			name, sql string
			args      []any
		}{
			{"project", `INSERT INTO projects (id, key, name, emoji, is_private, item_seq, created_by)
				VALUES ($1, $2, 'Fase 3 papan', '📋', false, $3, $4)`, []any{pid, s.o.Prefix + "B", int64(items), s.creator}},
			{"users", `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
				SELECT gen_random_uuid(), e, 'Seed ' || right(split_part(e, '@', 1), 1), split_part(e, '@', 1), 'x', 'member', '#64748b'
				FROM unnest($1::text[]) AS e ON CONFLICT DO NOTHING`, []any{users}},
			{"members", `INSERT INTO project_members (project_id, user_id)
				SELECT $1, id FROM users WHERE email = ANY($2::text[]) OR id = $3`, []any{pid, users, s.creator}},
			{"statuses", f3StatusesSQL, []any{[]uuid.UUID{pid}}},
			{"labels", `INSERT INTO labels (id, project_id, name, color)
				SELECT gen_random_uuid(), $1, l.name, l.color FROM (VALUES ('Frontend','#3b82f6'), ('Backend','#10b981'),
				('Desain','#f59e0b'), ('Mendesak','#ef4444'), ('Riset','#8b5cf6')) AS l(name, color)`, []any{pid}},
			// Items: open categories only. Date class by (n*7) mod 20 (a permutation): 0-13 start+due,
			// 14-16 due only, 17 start only, 18-19 none. All within today +-90, start <= due.
			{"items", `WITH gen AS (
				SELECT n::bigint AS n, pg_temp.f3h(n, 1) f1, pg_temp.f3h(n, 2) f2, pg_temp.f3h(n, 3) f3, pg_temp.f3h(n, 4) f4,
				       pg_temp.f3h(n, 5) f5, pg_temp.f3h(n, 6) f6, ((n * 7) % 20) AS slot
				FROM generate_series(1, $2::int) AS n
			), d AS (
				SELECT gen.*, $5::date + (-90 + floor(f1 * 181))::int AS d1, floor(f2 * 31)::int AS dur FROM gen
			)
			INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, priority, sort_key,
			                        created_by, created_at, updated_at, start_date, due_date, estimate_points)
			SELECT gen_random_uuid(), $1, d.n,
			       (ARRAY['task','bug','feature'])[1 + (d.n % 3)],
			       ($6::text[])[1 + (d.n * 7) % cardinality($6::text[])] || ' ' ||
			         ($7::text[])[1 + (d.n * 13) % cardinality($7::text[])] || ' ' ||
			         ($8::text[])[1 + (d.n * 31) % cardinality($8::text[])],
			       ($6::text[])[1 + (d.n * 11) % cardinality($6::text[])] || ' ' || ($7::text[])[1 + (d.n * 17) % cardinality($7::text[])] || '.',
			       st.id, (ARRAY['none','low','medium','high','urgent'])[1 + (d.n % 5)],
			       ($3::text[])[d.n], $4,
			       $9::timestamptz - make_interval(secs => 86400 * (1 + 59 * d.f6)), $9::timestamptz - make_interval(secs => 86400 * (1 + 59 * d.f6)),
			       CASE WHEN d.slot < 14 OR d.slot = 17 THEN d.d1 END,
			       CASE WHEN d.slot < 14 THEN least($5::date + 90, d.d1 + d.dur)
			            WHEN d.slot < 17 THEN d.d1 END,
			       CASE WHEN d.f5 < 0.6 THEN (ARRAY[1,2,3,5,8])[1 + floor(pg_temp.f3h(d.n, 7) * 5)::int] END
			FROM d JOIN statuses st ON st.project_id = $1 AND st.category =
			     (CASE WHEN d.f3 < 0.30 THEN 'backlog' WHEN d.f3 < 0.60 THEN 'unstarted' WHEN d.f3 < 0.85 THEN 'started' ELSE 'review' END)`,
				[]any{pid, int32(items), keys, s.creator, s.today.Format(time.DateOnly), seedVerbs, seedNouns, seedModifiers, s.o.Now}},
			// Sub-tasks: the last S items hang under one of the first items-S (one level).
			{"subtasks", `UPDATE work_items c SET parent_id = p.id FROM work_items p
				WHERE c.project_id = $1 AND p.project_id = $1 AND c.number > $2::int - $3::int
				  AND p.number = 1 + (c.number % ($2::int - $3::int))`, []any{pid, int32(items), int32(subtasks)}},
			// Blocks: the first R both-dated items block the last R both-dated ones, rank for rank.
			{"relations", `WITH both_ AS (
				SELECT id, row_number() OVER (ORDER BY number) AS up, row_number() OVER (ORDER BY number DESC) AS down
				FROM work_items WHERE project_id = $1 AND start_date IS NOT NULL AND due_date IS NOT NULL)
			INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by)
			SELECT gen_random_uuid(), $1, a.id, z.id, 'blocks', $2
			FROM both_ a JOIN both_ z ON z.down = a.up WHERE a.up <= $3::int`, []any{pid, s.creator, int32(blocks)}},
			// Conflicts: every third blocked item starts on/before its blocker's due date.
			{"conflicts", `UPDATE work_items z SET start_date = least(z.start_date, a.due_date)
				FROM item_relations r JOIN work_items a ON a.id = r.from_item_id
				WHERE r.project_id = $1 AND r.to_item_id = z.id AND z.number % 3 = 0`, []any{pid}},
			{"item labels", `INSERT INTO work_item_labels (item_id, label_id)
				SELECT w.id, l.id FROM work_items w
				JOIN (SELECT id, row_number() OVER (ORDER BY name) - 1 AS i FROM labels WHERE project_id = $1) l
				  ON l.i = w.number % 5 OR (w.number % 3 = 0 AND l.i = (w.number + 2) % 5)
				WHERE w.project_id = $1`, []any{pid}},
			{"assignees", `INSERT INTO work_item_assignees (item_id, user_id)
				SELECT w.id, m.user_id FROM work_items w
				JOIN (SELECT m0.user_id, row_number() OVER (ORDER BY u.email) - 1 AS i FROM project_members m0
				            JOIN users u ON u.id = m0.user_id WHERE m0.project_id = $1) m
				  ON m.i = w.number % 4
				WHERE w.project_id = $1 AND w.number % 8 < 6`, []any{pid}},
			{"history create", `INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name,
					to_category, actor_user_id, source, at)
				SELECT gen_random_uuid(), w.project_id, w.id, NULL, b.id, b.name, b.category, $2, 'create', w.created_at
				FROM work_items w JOIN statuses b ON b.project_id = w.project_id AND b.category = 'backlog' WHERE w.project_id = $1`,
				[]any{pid, s.creator}},
			{"history move", `INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name,
					to_category, actor_user_id, source, at)
				SELECT gen_random_uuid(), w.project_id, w.id, b.id, st.id, st.name, st.category, $2, 'move', w.updated_at + interval '1 minute'
				FROM work_items w JOIN statuses st ON st.id = w.status_id
				JOIN statuses b ON b.project_id = w.project_id AND b.category = 'backlog'
				WHERE w.project_id = $1 AND st.category <> 'backlog'`, []any{pid, s.creator}},
		}
		for _, st := range steps {
			if err := exec(ctx, tx, st.name, st.sql, st.args...); err != nil {
				return err
			}
		}
		return nil
	})
	return pid, err
}

// bulk writes len(ids) projects holding `items` items and `hist` status-history
// rows between them; the first project also gets 12 ended cycles with scope rows.
//
// Item g (1..items) belongs to project (g-1) mod P and has number (g-1)/P+1.
// Its history has 5 + g mod 3 rows (mean 6) plus a correction spread over the
// first non-pending items so the total is exactly hist; a pending intake
// request has only its create row. Row 1 is the
// create row into Backlog at created_at; the last row moves into the item's
// status at updated_at; the rows between alternate between two disjoint
// category sets, so no row moves to the status it is already in. About 5% of
// the items go to Done at row 2 and reopen at row 3; about 1% of the middle
// rows are 'reassign'.
func (s *seeder) bulk(ids []uuid.UUID, pkeys []string, priv []bool, name string, items, hist int) error {
	P := len(ids)
	perProject := make([]int64, P)
	for g := 1; g <= items; g++ {
		perProject[(g-1)%P]++
	}
	keys, err := sortKeys(int(perProject[0]))
	if err != nil {
		return err
	}
	cyc := s.today
	return s.tx(func(tx pgx.Tx) error {
		ctx := s.ctx
		for i, id := range ids {
			if err := exec(ctx, tx, "project", `INSERT INTO projects (id, key, name, emoji, is_private, item_seq, created_by)
				VALUES ($1, $2, $3, '', $4, $5, $6)`, id, pkeys[i], fmt.Sprintf("%s %d", name, i+1), priv[i], perProject[i], s.creator); err != nil {
				return err
			}
			if err := exec(ctx, tx, "member", `INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, id, s.creator); err != nil {
				return err
			}
		}
		if err := exec(ctx, tx, "statuses", f3StatusesSQL, ids); err != nil {
			return err
		}
		// 12 ended cycles of 14 days, the last one ending yesterday (WIB).
		if err := exec(ctx, tx, "cycles", `INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by, created_at, updated_at)
			SELECT gen_random_uuid(), $1, 'Siklus ' || k, $2::date - 1 - 14 * ($3::int - k) - 13, $2::date - 1 - 14 * ($3::int - k),
			       $4, $5::timestamptz - interval '200 days', $5::timestamptz - interval '200 days'
			FROM generate_series(1, $3::int) AS k`, ids[0], cyc.Format(time.DateOnly), int32(f3Cycles), s.creator, s.o.Now); err != nil {
			return err
		}
		if err := exec(ctx, tx, "items", `WITH gen AS (
				SELECT g::bigint AS g, ((g - 1) % $3::int) + 1 AS p, ((g - 1) / $3::int) + 1 AS n,
				       pg_temp.f3h(g, 1) f1, pg_temp.f3h(g, 3) f3, pg_temp.f3h(g, 4) f4, pg_temp.f3h(g, 5) f5,
				       pg_temp.f3h(g, 6) f6, pg_temp.f3h(g, 7) f7, pg_temp.f3h(g, 8) f8
				FROM generate_series(1, $2::int) AS g
			), b AS (
				SELECT gen.*, ($1::uuid[])[p] AS pid,
				       -- the first 12 items of the first project are born mid-way through cycle 1..12
				       CASE WHEN p = 1 AND n <= $12::int
				            THEN ($11::date - 7 - 14 * ($12::int - n)::int + time '12:00') AT TIME ZONE 'Asia/Jakarta'
				            ELSE $5::timestamptz - make_interval(secs => 86400 * (1 + 359 * f1)) END AS created_at,
				       (f3 < 0.02 AND NOT (p = 1 AND n <= $12::int)) AS pending,
				       CASE WHEN f3 < 0.02 AND NOT (p = 1 AND n <= $12::int) THEN 'backlog' WHEN f4 < 0.14 THEN 'backlog' WHEN f4 < 0.34 THEN 'unstarted'
				            WHEN f4 < 0.54 THEN 'started' WHEN f4 < 0.62 THEN 'review' WHEN f4 < 0.64 THEN 'awaiting_confirmation'
				            WHEN f4 < 0.94 THEN 'done' ELSE 'cancelled' END AS cat
				FROM gen
			), c AS (
				SELECT b.*, b.created_at + make_interval(secs => extract(epoch FROM ($5::timestamptz - b.created_at)) * 0.9) AS updated_at,
				       (NOT b.pending AND b.cat IN ('done', 'cancelled') AND b.f5 < 0.14) AS arch
				FROM b
			)
			INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, priority, sort_key,
			                        created_by, created_at, updated_at, archived_at, deleted_at, intake_state, estimate_points, cycle_id)
			SELECT gen_random_uuid(), c.pid, c.n::int,
			       (ARRAY['task','bug','feature'])[1 + (c.g % 3)],
			       ($7::text[])[1 + (c.g * 7) % cardinality($7::text[])] || ' ' || ($8::text[])[1 + (c.g * 13) % cardinality($8::text[])] || ' ' ||
			         ($9::text[])[1 + (c.g * 31) % cardinality($9::text[])] || ' ' || c.g,
			       ($7::text[])[1 + (c.g * 11) % cardinality($7::text[])] || ' ' || ($8::text[])[1 + (c.g * 17) % cardinality($8::text[])] || '.',
			       st.id, (ARRAY['none','low','medium','high','urgent'])[1 + (c.g % 5)],
			       ($6::text[])[c.n], $4, c.created_at, c.updated_at,
			       CASE WHEN c.arch THEN c.updated_at + ($5::timestamptz - c.updated_at) / 2 END,
			       CASE WHEN NOT c.pending AND NOT c.arch AND c.f6 < 0.0105 THEN c.updated_at + ($5::timestamptz - c.updated_at) / 2 END,
			       CASE WHEN c.pending THEN 'pending' END,
			       CASE WHEN c.f7 < 0.6 THEN (ARRAY[1,2,3,5,8])[1 + floor(c.f8 * 5)::int] END,
			       cy.id
			FROM c
			JOIN statuses st ON st.project_id = c.pid AND st.category = c.cat
			LEFT JOIN cycles cy ON cy.project_id = $10::uuid AND c.pid = $10::uuid AND NOT c.pending
			     AND (c.created_at AT TIME ZONE 'Asia/Jakarta')::date BETWEEN cy.start_date AND cy.end_date`,
			ids, int32(items), int32(P), s.creator, s.o.Now, keys, seedVerbs, seedNouns, seedModifiers, ids[0],
			s.today.Format(time.DateOnly), int32(f3Cycles)); err != nil {
			return err
		}
		// Children, so reads of a bulk project carry what a team's project
		// does: 5 labels per project (1 or 2 on an item, 4/3 on average) and one
		// of 8 members assigned to 3 of 4 items; pending intake requests have
		// neither.
		for _, st := range []struct {
			name, sql string
			args      []any
		}{
			{"users", `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
				SELECT gen_random_uuid(), 'seed' || n || '@fase3.test', 'Seed ' || n, 'seed' || n, 'x', 'member', '#64748b'
				FROM generate_series(1, $1::int) AS n ON CONFLICT DO NOTHING`, []any{int32(f3Assignees)}},
			{"members", `INSERT INTO project_members (project_id, user_id)
				SELECT p, u.id FROM unnest($1::uuid[]) AS p CROSS JOIN users u
				WHERE u.email IN (SELECT 'seed' || n || '@fase3.test' FROM generate_series(1, $2::int) AS n)
				ON CONFLICT DO NOTHING`, []any{ids, int32(f3Assignees)}},
			{"labels", `INSERT INTO labels (id, project_id, name, color)
				SELECT gen_random_uuid(), p, l.name, l.color FROM unnest($1::uuid[]) AS p
				CROSS JOIN (VALUES ('Frontend','#3b82f6'), ('Backend','#10b981'), ('Desain','#f59e0b'),
				                   ('Mendesak','#ef4444'), ('Riset','#8b5cf6')) AS l(name, color)`, []any{ids}},
			{"item labels", `INSERT INTO work_item_labels (item_id, label_id)
				SELECT w.id, l.id FROM work_items w
				JOIN (SELECT id, project_id, row_number() OVER (PARTITION BY project_id ORDER BY name) - 1 AS i
				      FROM labels WHERE project_id = ANY($1::uuid[])) l
				  ON l.project_id = w.project_id AND (l.i = w.number % 5 OR (w.number % 3 = 0 AND l.i = (w.number + 2) % 5))
				WHERE w.project_id = ANY($1::uuid[]) AND w.intake_state IS NULL`, []any{ids}},
			{"assignees", `INSERT INTO work_item_assignees (item_id, user_id)
				SELECT w.id, u.id FROM work_items w
				JOIN users u ON u.email = 'seed' || (1 + (w.number / 4) % $2::int) || '@fase3.test'
				WHERE w.project_id = ANY($1::uuid[]) AND w.intake_state IS NULL AND w.number % 4 < 3`, []any{ids, int32(f3Assignees)}},
		} {
			if err := exec(ctx, tx, st.name, st.sql, st.args...); err != nil {
				return err
			}
		}
		// Scope rows: one create row per item in a cycle, and a removed row for the deleted ones.
		if err := exec(ctx, tx, "scope", `INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, removed, actor_user_id, source, at)
			SELECT gen_random_uuid(), project_id, id, cycle_id, estimate_points, false, $2::uuid, 'create', created_at
			FROM work_items WHERE project_id = $1 AND cycle_id IS NOT NULL
			UNION ALL
			SELECT gen_random_uuid(), project_id, id, cycle_id, estimate_points, true, $2::uuid, 'item_delete', deleted_at
			FROM work_items WHERE project_id = $1 AND cycle_id IS NOT NULL AND deleted_at IS NOT NULL`, ids[0], s.creator); err != nil {
			return err
		}
		return exec(ctx, tx, "history", `WITH it AS (
				SELECT w.id AS item_id, w.project_id, w.created_at, w.updated_at, fs.category AS fin, fs.id AS fin_id, w.number,
				       ((w.number - 1) * $3::int + array_position($1::uuid[], w.project_id))::bigint AS g
				FROM work_items w JOIN statuses fs ON fs.id = w.status_id WHERE w.project_id = ANY($1::uuid[])
			), l0 AS (
				SELECT it.*, (w2.intake_state IS NOT DISTINCT FROM 'pending') AS pending,
				       CASE WHEN w2.intake_state = 'pending' THEN 1 ELSE 5 + (g % 3)::int END AS len0
				FROM it JOIN work_items w2 ON w2.id = it.item_id
			), m AS (
				SELECT count(*) FILTER (WHERE NOT pending) AS n, $4::int - sum(len0) AS diff FROM l0
			), l AS (
				-- the correction (floor division, so a negative diff works too) is spread over the non-pending items
				SELECT l0.*, CASE WHEN pending THEN 1 ELSE len0 + floor(m.diff::float8 / m.n)::int
				         + CASE WHEN row_number() OVER (PARTITION BY pending ORDER BY g) <= m.diff - floor(m.diff::float8 / m.n)::int * m.n THEN 1 ELSE 0 END END AS len,
				       (NOT pending AND fin IN ('backlog', 'unstarted', 'started', 'review', 'awaiting_confirmation') AND pg_temp.f3h(g, 9) < 0.078) AS reopen
				FROM l0, m
			), r AS (
				SELECT l.*, j FROM l, LATERAL generate_series(1, l.len) AS j
			), cat AS (
				SELECT r.*,
				  CASE WHEN j = 1 THEN 'backlog'
				       WHEN j = len THEN fin
				       WHEN reopen AND j = 2 THEN 'done'
				       WHEN reopen AND j = 3 THEN 'started'
				       WHEN j % 2 = 0 THEN (ARRAY['unstarted', 'review'])[1 + ((g + j) % 2)::int]
				       ELSE (ARRAY['started', 'awaiting_confirmation'])[1 + ((g + j) % 2)::int] END AS c0
				FROM r
			), fix AS (
				-- the row before the last must differ from the last one
				SELECT cat.*, CASE WHEN j = len - 1 AND c0 = fin THEN 'backlog' ELSE c0 END AS c
				FROM cat
			)
			INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category,
			                                 actor_user_id, source, at)
			SELECT gen_random_uuid(), x.project_id, x.item_id, lag(st.id) OVER (PARTITION BY x.item_id ORDER BY x.j),
			       st.id, st.name, st.category, $2,
			       CASE WHEN x.j = 1 THEN 'create' WHEN x.j < x.len AND pg_temp.f3h(x.g * 16 + x.j, 10) < 0.015 THEN 'reassign' ELSE 'move' END,
			       CASE WHEN x.j = 1 THEN x.created_at WHEN x.j = x.len THEN x.updated_at
			            ELSE x.created_at + (x.updated_at - x.created_at) * (x.j - 1) / greatest(x.len - 1, 1) END
			FROM fix x JOIN statuses st ON st.project_id = x.project_id AND st.category = x.c`,
			ids, s.creator, int32(P), int32(hist))
	})
}
