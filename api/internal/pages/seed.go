package pages

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/richtext"
	"pmapp/internal/token"
)

// SeedOptions is the shape of one pages seed (spec §5.0.6). A zero field is
// its default, given in the comment.
type SeedOptions struct {
	ProjectID uuid.UUID
	Pages     int // 200, one in five a sub-page
	TextBytes int // 5 MiB: the text of all pages together
	// BusyPages (5; negative: none) are edited SessionMinutesPerDay (60) on
	// each of the Days (30) before now, with a save every SaveEvery (10 s).
	BusyPages            int
	Days                 int
	SessionMinutesPerDay int
	SaveEvery            time.Duration
}

// SeedReport is what a seed wrote.
type SeedReport struct {
	// Saves and Events (page.updated) include the first save of every page.
	Saves, Events int
	// RevisionsBytes is pg_total_relation_size('page_revisions') afterwards.
	// Likely a lower bound for real pages of this length: the seed has some
	// hundred words, so Postgres compresses its texts better than prose.
	RevisionsBytes int64
	// WALBytes is what the server's write-ahead log grew by during the editing
	// sessions, a VACUUM of pages after each day included. The log belongs to
	// the whole server: writes to other databases meanwhile count too.
	WALBytes int64
}

func (o SeedOptions) withDefaults() SeedOptions {
	def := func(v *int, d int) {
		if *v == 0 {
			*v = d
		}
	}
	def(&o.Pages, 200)
	def(&o.TextBytes, 5<<20)
	def(&o.BusyPages, 5)
	def(&o.Days, 30)
	def(&o.SessionMinutesPerDay, 60)
	if o.SaveEvery == 0 {
		o.SaveEvery = 10 * time.Second
	}
	o.BusyPages = max(0, o.BusyPages)
	return o
}

// Seed fills a project with pages the way collab does: every save goes
// through Store with the clock set back, so revisions, events and the
// project's log come out as after real use. The Yjs states are opaque random
// bytes of the size yjs gives such a history (measured with yjs 13: the text
// plus about a tenth, and some 10 bytes of tombstones per save). The editor is the
// project's creator, or else somebody who can see the project; their session
// and grants are deleted at the end.
//
// For development databases only: callers check the target first
// (search.CheckSeedTargetFase3). The default seed makes some 54,000 saves.
func Seed(ctx context.Context, pool *pgxpool.Pool, o SeedOptions) (SeedReport, error) {
	o = o.withDefaults()
	var rep SeedReport
	if o.Pages < 1 || o.BusyPages > o.Pages || o.Days < 1 || o.SessionMinutesPerDay < 1 || o.SaveEvery <= 0 ||
		o.TextBytes/o.Pages < 1<<10 || o.TextBytes/o.Pages*5/3 > richtext.MaxPageTextBytes {
		return rep, errors.New("pages: seed needs Pages >= 1, BusyPages <= Pages, Days, SessionMinutesPerDay and SaveEvery > 0 and 1 to 78 KiB of text per page")
	}
	var editor uuid.UUID
	err := pool.QueryRow(ctx, `SELECT u.id FROM projects p JOIN users u ON u.deactivated_at IS NULL AND pm_can_view_project(p.id, u.id)
		WHERE p.id = $1 ORDER BY (u.id = p.created_by) DESC, u.id LIMIT 1`, o.ProjectID).Scan(&editor)
	if errors.Is(err, pgx.ErrNoRows) {
		return rep, fmt.Errorf("pages: seed: no project %s with an active member", o.ProjectID)
	} else if err != nil {
		return rep, err
	}
	now := time.Now().UTC().Truncate(time.Second)
	start := now.Add(-time.Duration(o.Days) * 24 * time.Hour)
	session := uuid.Must(uuid.NewV7())
	docs, err := seedPages(ctx, pool, o, editor, session, start)
	if err != nil {
		return rep, err
	}
	defer func() {
		_, _ = pool.Exec(context.WithoutCancel(ctx), `DELETE FROM collab_grants WHERE session_id = $1`, session)
		_, _ = pool.Exec(context.WithoutCancel(ctx), `DELETE FROM sessions WHERE id = $1`, session)
	}()
	for _, d := range docs {
		if err := d.save(ctx, pool, editor, start); err != nil {
			return rep, err
		}
	}

	lsn := func() (n int64, err error) {
		err = pool.QueryRow(ctx, `SELECT (pg_current_wal_insert_lsn() - '0/0'::pg_lsn)::bigint`).Scan(&n)
		return n, err
	}
	walBefore, err := lsn()
	if err != nil {
		return rep, err
	}
	saves := int(time.Duration(o.SessionMinutesPerDay) * time.Minute / o.SaveEvery)
	for day := range o.Days {
		if o.BusyPages == 0 {
			break
		}
		at := start.Add(time.Duration(day) * 24 * time.Hour)
		errs := make([]error, o.BusyPages)
		var wg sync.WaitGroup
		for i, d := range docs[:o.BusyPages] {
			wg.Go(func() {
				for k := 1; k <= saves && errs[i] == nil; k++ {
					d.edit()
					errs[i] = d.save(ctx, pool, editor, at.Add(time.Duration(k)*o.SaveEvery))
				}
			})
		}
		wg.Wait()
		if err := errors.Join(errs...); err != nil {
			return rep, err
		}
		// A day of saves takes seconds here, less than autovacuum's naptime:
		// without this the dead TOAST chunks of all days would pile up.
		if _, err := pool.Exec(ctx, `VACUUM pages`); err != nil {
			return rep, fmt.Errorf("pages: seed vacuum: %w", err)
		}
	}
	walAfter, err := lsn()
	if err != nil {
		return rep, err
	}
	rep.WALBytes = walAfter - walBefore
	for _, d := range docs {
		rep.Saves += d.saves
		rep.Events += d.events
	}
	err = pool.QueryRow(ctx, `SELECT pg_total_relation_size('page_revisions')`).Scan(&rep.RevisionsBytes)
	return rep, err
}

// seedPages creates the pages at time at, and the editor's session and write
// grants. The texts have between 1/3 and 5/3 of the average size.
func seedPages(ctx context.Context, pool *pgxpool.Pool, o SeedOptions, editor, session uuid.UUID, at time.Time) ([]*seedDoc, error) {
	docs := make([]*seedDoc, o.Pages)
	err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := dbq.New(tx).LockProject(ctx, o.ProjectID); err != nil {
			return fmt.Errorf("pages: seed lock: %w", err)
		}
		_, hash := token.New() // nobody knows the token
		if _, err := tx.Exec(ctx, `INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '12 hours')`, session, editor, hash); err != nil {
			return fmt.Errorf("pages: seed session: %w", err)
		}
		ids := make([]uuid.UUID, o.Pages)
		var parent uuid.UUID
		for i := range docs {
			d := newSeedDoc(uint64(i), o.TextBytes/o.Pages*(i%5+1)/3)
			in := CreateInput{Title: d.title(i)}
			if i%5 == 4 {
				in.ParentID = &parent
			}
			m, err := Create(ctx, tx, o.ProjectID, in, auth.User{ID: editor}, "")
			if err != nil {
				return err
			}
			if i%5 == 0 {
				parent = m.ID
			}
			d.page, ids[i], docs[i] = m.ID, m.ID, d
		}
		if _, err := tx.Exec(ctx, `UPDATE pages SET created_at = $2, updated_at = $2 WHERE id = ANY($1)`, ids, at); err != nil {
			return fmt.Errorf("pages: seed times: %w", err)
		}
		_, err := tx.Exec(ctx, `INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
			SELECT gen_random_uuid(), unnest($1::uuid[]), $2, $3, $4, 'write', now() + interval '12 hours'`, ids, o.ProjectID, editor, session)
		return err
	})
	return docs, err
}

// seedDoc is one page while it is seeded: its paragraphs and how often it
// was saved. Everything follows from the seed number.
type seedDoc struct {
	page          uuid.UUID
	rnd           *rand.Rand
	paras         []string
	saves, events int
}

const (
	seedParaBytes = 400
	// seedTyped is the text one save adds and removes: 10 s of typing at
	// about 40 words a minute.
	seedTyped = 33
	// seedTombstones is what one save leaves in the Yjs state for good.
	seedTombstones = 10
)

// The words of the seeded texts; most are in the search benchmark's queries.
var seedWords = strings.Fields(`perbaiki tambahkan periksa rapikan selesaikan tinjau hapus ubah susun kirim hitung
	sinkronkan optimalkan uji pindahkan laporan pembayaran faktur jadwal pengguna notifikasi halaman formulir anggaran
	pelanggan gudang pengiriman kontrak dasbor sandi lampiran invoice stok bulanan harian mingguan cabang pusat internal
	eksternal otomatis manual baru lama darurat tahunan tim keuangan pembukuan tepat waktu angka cocok rapat data ganda
	proses selesai muat turun detik pedoman desain sepakat kuitansi notulensi tenggat pelunasan rekonsiliasi verifikasi
	dan yang untuk dengan pada dari tidak sudah akan agar karena setelah sebelum oleh kami mereka`)

func newSeedDoc(n uint64, textBytes int) *seedDoc {
	d := &seedDoc{rnd: rand.New(rand.NewPCG(n, 27))}
	for left := textBytes; left > 0; left -= seedParaBytes + 1 {
		d.paras = append(d.paras, d.words(min(left, seedParaBytes)))
	}
	return d
}

// words is text of exactly n bytes.
func (d *seedDoc) words(n int) string {
	var b strings.Builder
	for b.Len() < n {
		if d.rnd.IntN(12) == 0 {
			fmt.Fprintf(&b, "%d ", d.rnd.IntN(10000))
		} else {
			b.WriteString(seedWords[d.rnd.IntN(len(seedWords))] + " ")
		}
	}
	return strings.TrimRight(b.String()[:n-1], " ") + "." // a byte or two less when it ends in a space
}

func (d *seedDoc) title(i int) string {
	w := func() string { return seedWords[d.rnd.IntN(len(seedWords))] }
	return fmt.Sprintf("Catatan %s %s %s %d", w(), w(), w(), i+1)
}

// edit types into one paragraph and removes as much at its start.
func (d *seedDoc) edit() {
	i := d.rnd.IntN(len(d.paras))
	p := d.paras[i]
	d.paras[i] = p[min(seedTyped, len(p)):] + " " + d.words(seedTyped-1)
}

func (d *seedDoc) save(ctx context.Context, pool *pgxpool.Pool, editor uuid.UUID, at time.Time) error {
	var b strings.Builder
	b.WriteString(`{"type":"doc","content":[`)
	text := 0
	for i, p := range d.paras {
		if i > 0 {
			b.WriteByte(',')
		}
		if i%10 == 0 {
			b.WriteString(`{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"` + p + `"}]}`)
		} else {
			b.WriteString(`{"type":"paragraph","content":[{"type":"text","text":"` + p + `"}]}`)
		}
		text += len(p)
	}
	b.WriteString(`]}`)
	state := make([]byte, min(text*11/10+d.saves*seedTombstones, MaxStateBytes)/8*8+8)
	for i := 0; i < len(state); i += 8 {
		binary.LittleEndian.PutUint64(state[i:], d.rnd.Uint64())
	}
	res, err := Store(ctx, pool, StoreRequest{PageID: d.page, BaseRev: int64(d.saves), StateB64: base64.StdEncoding.EncodeToString(state),
		Content: json.RawMessage(b.String()), EditorIDs: []uuid.UUID{editor}, LastEditorID: &editor}, StoreDeps{Now: func() time.Time { return at }})
	if err != nil {
		return fmt.Errorf("pages: seed save %d of page %s: %w", d.saves+1, d.page, err)
	}
	d.saves++
	if res.Emitted {
		d.events++
	}
	return nil
}
