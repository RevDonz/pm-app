package webhooks_test

import (
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/webhooks"
)

// age moves events of the test project into the past.
func (e *workerEnv) age(days int, seqs ...int64) {
	e.T.Helper()
	e.Exec(`UPDATE project_events SET created_at = now() - $3::int * interval '1 day' WHERE project_id = $1 AND seq = ANY($2)`, e.P.ID, seqs, days)
}

func (e *workerEnv) housekeep() {
	e.T.Helper()
	require.NoError(e.T, webhooks.Housekeep(e.T.Context(), e.Pool, time.Now()))
}

// gapOf is the stored gap as from, to, reason, notified.
func gapOf(r row) []any {
	if r.GapFrom == nil {
		return nil
	}
	return []any{*r.GapFrom, *r.GapTo, *r.GapReason, r.GapNotified}
}

func TestPruneHardLimit37Days(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, nil)
	w := e.to(rec.URL).Webhook
	seqs := e.emitN(e.P.ID, 6)
	e.age(38, seqs[0], seqs[1], seqs[2])
	e.age(31, seqs[3], seqs[4])
	_, err := events.Prune(t.Context(), e.Pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)
	left, err := events.MinRetainedSeq(t.Context(), e.Pool, e.P.ID)
	require.NoError(t, err)
	assert.Equal(t, seqs[3], left, "held for the webhook up to 37 days")

	e.housekeep()
	r := e.row(w.ID)
	assert.Equal(t, []any{w.LastSeq + 1, seqs[2], "pruned", false}, gapOf(r))
	assert.Equal(t, seqs[2], r.LastSeq)
	assert.EqualValues(t, 2, r.Version, "the worker must not take it for another leader")
	assert.Equal(t, "active", r.State)
	e.housekeep()
	assert.Equal(t, r, e.row(w.ID), "found once")
	assert.Equal(t, seqs[2], e.get(w.ID).Gap.ToSeq)

	run(t, e.w)
	hits := rec.wait(t, 4)
	assert.Equal(t, "webhook.gap", hits[0].event)
	assert.Equal(t, fmt.Sprintf("%s.gap.%d", w.ID, seqs[2]), hits[0].delivery)
	assert.Contains(t, string(hits[0].body), fmt.Sprintf(`"data":{"from_seq":%d,"to_seq":%d,"reason":"pruned"}`, w.LastSeq+1, seqs[2]))
	assert.Equal(t, seqs[2:], seqsOf(hits), "the gap, then what is left")
}

// The Fase 2 image, running after a rollback, prunes by time only.
func TestRollbackPruneThenForward(t *testing.T) {
	e := newWorkerEnv(t, nil)
	seen := e.emitN(e.P.ID, 2)
	w := e.rawHook(e.UID, "active")
	paused := e.rawHook(e.UID, "paused")
	ahead := e.rawHook(e.UID, "active")
	seqs := e.emitN(e.P.ID, 5)
	e.Exec(`UPDATE webhooks SET last_seq = $2 WHERE id = $1`, ahead, seqs[3])
	e.age(31, append(seen, seqs[:4]...)...)

	sql, err := os.ReadFile("../events/testdata/fase2_prune_cutoffs.sql")
	require.NoError(t, err)
	var project uuid.UUID
	var maxSeq int64
	require.NoError(t, e.Pool.QueryRow(t.Context(), string(sql), time.Now().Add(-30*24*time.Hour)).Scan(&project, &maxSeq))
	require.Equal(t, seqs[3], maxSeq)
	_, err = dbq.New(e.Pool).PruneProjectEventsUpTo(t.Context(), dbq.PruneProjectEventsUpToParams{ProjectID: project, MaxSeq: maxSeq, BatchSize: 5000})
	require.NoError(t, err)

	n, err := webhooks.DetectGaps(t.Context(), e.Pool)
	require.NoError(t, err)
	assert.Equal(t, 2, n)
	for _, id := range []uuid.UUID{w, paused} {
		assert.Equal(t, []any{seen[1] + 1, seqs[3], "pruned", false}, gapOf(e.row(id)))
		assert.Equal(t, seqs[3], e.row(id).LastSeq)
	}
	assert.Equal(t, "paused", e.row(paused).State)
	assert.Nil(t, gapOf(e.row(ahead)), "it missed nothing")

	// The whole log gone, with nothing new: up to the project's seq.
	e.Exec(`DELETE FROM project_events WHERE project_id = $1`, e.P.ID)
	n, err = webhooks.DetectGaps(t.Context(), e.Pool)
	require.NoError(t, err)
	assert.Equal(t, 3, n)
	assert.Equal(t, []any{seen[1] + 1, seqs[4], "pruned", false}, gapOf(e.row(w)), "one gap over both")
	assert.Equal(t, []any{seqs[4], seqs[4], "pruned", false}, gapOf(e.row(ahead)))
}

// A gap the receiver was not told about grows; its reason is the strongest of
// the two: restore, then pruned, then skipped.
func TestGapGrowsAndKeepsTheStrongerReason(t *testing.T) {
	e := newWorkerEnv(t, nil)
	for _, tc := range []struct {
		reason          string
		notified        bool
		pruned, restore string
	}{
		{"skipped", false, "pruned", "restore"},
		{"pruned", false, "pruned", "restore"},
		{"restore", false, "restore", "restore"},
		{"restore", true, "pruned", "restore"},
	} {
		t.Run(fmt.Sprint(tc.reason, tc.notified), func(t *testing.T) {
			e.Exec(`DELETE FROM webhooks`)
			a, b := e.rawHook(e.UID, "active"), e.rawHook(e.UID, "active")
			last := e.row(a).LastSeq
			e.Exec(`UPDATE webhooks SET gap_from_seq = 1, gap_to_seq = last_seq, gap_reason = $1, gap_at = now() - interval '1 day', gap_notified = $2`, tc.reason, tc.notified)
			from := int64(1)
			if tc.notified {
				from = last + 1
			}
			seqs := e.emitN(e.P.ID, 2)
			e.Exec(`DELETE FROM project_events WHERE project_id = $1 AND seq <= $2`, e.P.ID, seqs[0])
			e.Exec(`UPDATE webhooks SET last_seq = $2 WHERE id = $1`, b, seqs[0]) // only for AfterRestore
			e.Exec(`UPDATE webhooks SET gap_to_seq = last_seq WHERE id = $1`, b)
			n, err := webhooks.DetectGaps(t.Context(), e.Pool)
			require.NoError(t, err)
			require.Equal(t, 1, n)
			assert.Equal(t, []any{from, seqs[0], tc.pruned, false}, gapOf(e.row(a)))

			m, err := webhooks.AfterRestore(t.Context(), e.Pool)
			require.NoError(t, err)
			assert.EqualValues(t, 2, m)
			if tc.notified {
				from = seqs[0] + 1
			}
			assert.Equal(t, []any{from, seqs[1], tc.restore, false}, gapOf(e.row(b)))
		})
	}
}

func TestAfterRestorePausesAndRecordsGap(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, nil)
	w := e.to(rec.URL).Webhook
	var ids []uuid.UUID
	for _, state := range []string{"active", "failing", "owner_lost", "paused"} {
		ids = append(ids, e.rawHook(e.UID, state))
	}
	ids = append(ids, w.ID)
	e.Exec(`UPDATE webhooks SET attempt = 4, next_attempt_at = now() + interval '1 hour', failing_since = now(), last_error = 'HTTP 500'`)
	e.Exec(`UPDATE webhooks SET paused_reason = 'gone' WHERE state = 'paused'`)
	e.emitN(e.P.ID, 3)
	before := e.seq()

	_, err := events.BumpSeqAfterRestore(t.Context(), e.Pool)
	require.NoError(t, err)
	n, err := webhooks.AfterRestore(t.Context(), e.Pool)
	require.NoError(t, err)
	assert.EqualValues(t, len(ids), n)
	require.Equal(t, before+events.RestoreSeqJump, e.seq())
	for _, id := range ids {
		r := e.row(id)
		assert.Equal(t, "paused", r.State)
		assert.Equal(t, "restore", *r.Reason)
		assert.Equal(t, e.seq(), r.LastSeq)
		assert.Equal(t, []any{w.LastSeq + 1, e.seq(), "restore", false}, gapOf(r))
		assert.Zero(t, r.Attempt)
		assert.False(t, r.Next.Valid)
		assert.False(t, r.FailingSince.Valid)
		assert.EqualValues(t, 2, r.Version)
	}

	// Nothing leaves until an admin looked at the URL and resumed it; then the
	// receiver hears of the gap first.
	run(t, e.w)
	next := e.emitN(e.P.ID, 1)[0]
	idle()
	assert.Empty(t, rec.got())
	e.ok(http.StatusOK, "POST", path(w.ID, "/resume"), `{"from":"cursor"}`, e.C, nil)
	hits := rec.wait(t, 2)
	assert.Equal(t, fmt.Sprintf("%s.gap.%d", w.ID, next-1), hits[0].delivery)
	assert.Contains(t, string(hits[0].body), `"reason":"restore"`)
	assert.Equal(t, next, hits[1].seq)
}

// Housekeeping during a delivery is no other leader.
func TestHousekeepBesideTheWorker(t *testing.T) {
	logs := captureLogs(t)
	e := newWorkerEnv(t, nil)
	hold := newGate(t)
	rec := newReceiver(t, func(n int, _ hit) int {
		if n == 0 {
			hold.wait()
		}
		return http.StatusOK
	})
	w := e.to(rec.URL).Webhook
	seqs := e.emitN(e.P.ID, 4)
	run(t, e.w)
	rec.wait(t, 1)
	pid := e.leaderPID()
	e.Exec(`DELETE FROM project_events WHERE project_id = $1 AND seq <= $2`, e.P.ID, seqs[1])
	e.housekeep()
	assert.Equal(t, seqs[1], e.row(w.ID).LastSeq)
	hold.open()
	e.waitRow(w.ID, func(r row) bool { return r.LastSeq == seqs[3] }, "the rest")
	hits := rec.got()
	assert.Equal(t, []int64{seqs[0], seqs[1], seqs[2], seqs[3]}, seqsOf(hits))
	assert.Equal(t, "webhook.gap", hits[1].event)
	assert.Equal(t, pid, e.leaderPID(), "still the leader")
	// A worker that steps down is elected again on the same connection.
	assert.NotContains(t, logs.String(), "stepping down")
	assert.Equal(t, 1, strings.Count(logs.String(), "webhook worker: leading"))
}

// A hole further on, not right after the cursor: the events before it are
// sent, then the gap, then the rest.
func TestHoleInsideAPage(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, nil)
	e.to(rec.URL)
	seqs := e.emitN(e.P.ID, 5)
	e.Exec(`DELETE FROM project_events WHERE project_id = $1 AND seq = ANY($2)`, e.P.ID, []int64{seqs[2], seqs[3]})
	run(t, e.w)
	hits := rec.wait(t, 4)
	assert.Equal(t, []int64{seqs[0], seqs[1], seqs[3], seqs[4]}, seqsOf(hits))
	assert.Equal(t, "webhook.gap", hits[2].event)
	assert.Contains(t, string(hits[2].body), fmt.Sprintf(`"from_seq":%d,"to_seq":%d`, seqs[2], seqs[3]))
}

// One webhook that cannot be changed does not keep the others from being
// looked after.
func TestHousekeepGoesOnAfterAnError(t *testing.T) {
	e := newWorkerEnv(t, nil)
	budi := e.User("budi@x.test", "Budi", "member")
	var lost, behind []uuid.UUID
	for range 3 {
		lost = append(lost, e.rawHook(budi, "active"))
		behind = append(behind, e.rawHook(e.UID, "paused"))
	}
	e.Exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, budi)
	e.emitN(e.P.ID, 2)
	e.Exec(`DELETE FROM project_events`)
	e.Exec(`UPDATE webhooks SET last_seq = (SELECT event_seq FROM projects WHERE id = project_id) WHERE id = ANY($1)`, lost)
	e.Exec(`INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, event_type, attempt, duration_ms, at)
		SELECT gen_random_uuid(), w.id, 'd', 'x', 1, 5, now() + g * interval '1 second' FROM webhooks w, generate_series(1, 120) g WHERE w.id = ANY($1)`, behind)
	e.Exec(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused %', TG_TABLE_NAME; END $$`)
	e.Exec(fmt.Sprintf(`CREATE TRIGGER refuse BEFORE UPDATE ON webhooks FOR EACH ROW WHEN (OLD.id IN ('%s', '%s')) EXECUTE FUNCTION refuse()`, lost[0], behind[0]))
	e.Exec(fmt.Sprintf(`CREATE TRIGGER refuse BEFORE DELETE ON webhook_deliveries FOR EACH ROW WHEN (OLD.webhook_id = '%s') EXECUTE FUNCTION refuse()`, behind[0]))

	err := webhooks.Housekeep(t.Context(), e.Pool, time.Now())
	require.Error(t, err)
	assert.Equal(t, 2, strings.Count(err.Error(), "refused webhooks"))
	assert.Contains(t, err.Error(), "refused webhook_deliveries")
	assert.Equal(t, 2, e.Count(`SELECT count(*) FROM webhooks WHERE state = 'owner_lost'`))
	assert.Equal(t, 2, e.Count(`SELECT count(*) FROM webhooks WHERE gap_reason = 'pruned'`))
	assert.Equal(t, 120+100+100, e.Count(`SELECT count(*) FROM webhook_deliveries`))
}

func TestHousekeepOwnerLost(t *testing.T) {
	e := newWorkerEnv(t, nil)
	budi := e.User("budi@x.test", "Budi", "member")
	lost, failing, paused, fine := e.rawHook(budi, "active"), e.rawHook(budi, "failing"), e.rawHook(budi, "paused"), e.rawHook(e.UID, "active")
	e.housekeep()
	assert.Equal(t, "active", e.row(lost).State, "a public project: he sees it")
	e.Exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, budi)
	e.housekeep() // with nothing to send
	assert.Equal(t, "owner_lost", e.row(lost).State)
	assert.EqualValues(t, 2, e.row(lost).Version)
	assert.Equal(t, "failing", e.row(failing).State)
	assert.Equal(t, "paused", e.row(paused).State)
	assert.Equal(t, "active", e.row(fine).State)
}

func TestDeliveriesTrimmedTo100(t *testing.T) {
	defer webhooks.SetTrimBatch(40)()
	e := newWorkerEnv(t, nil)
	many, few, none := e.rawHook(e.UID, "active"), e.rawHook(e.UID, "paused"), e.rawHook(e.UID, "active")
	log := func(id uuid.UUID, n int) {
		e.Exec(`INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, event_type, attempt, duration_ms, at)
			SELECT gen_random_uuid(), $1, 'd' || g, 'label.deleted', 1, 5, now() + g / 10 * interval '1 second' FROM generate_series(1, $2::int) g`, id, n)
	}
	log(many, 251) // ten a second: the bound falls between equal times
	log(few, 30)
	var kept []string
	q := `SELECT array_agg(delivery_id ORDER BY at DESC, id DESC) FROM (SELECT * FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY at DESC, id DESC LIMIT 100) x`
	require.NoError(t, e.Pool.QueryRow(t.Context(), q, many).Scan(&kept))
	e.housekeep()
	count := func(id uuid.UUID) int {
		return e.Count(`SELECT count(*) FROM webhook_deliveries WHERE webhook_id = $1`, id)
	}
	assert.Equal(t, []int{100, 30, 0}, []int{count(many), count(few), count(none)})
	var left []string
	require.NoError(t, e.Pool.QueryRow(t.Context(), q, many).Scan(&left))
	assert.Equal(t, kept, left, "the newest")
}
