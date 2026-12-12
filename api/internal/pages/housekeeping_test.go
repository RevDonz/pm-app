package pages_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
)

func TestHousekeepingPurgesAndPrunes(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	// A page deleted 31 days ago, with what cascades from it; a page deleted
	// 29 days ago stays.
	purge := e.create(`{"title":"Lama"}`)
	keep := e.create(`{"title":"Baru dihapus"}`)
	require.Equal(t, 204, e.del(purge.ID).Code)
	require.Equal(t, 204, e.del(keep.ID).Code)
	e.exec(`UPDATE pages SET deleted_at = now() - interval '31 days' WHERE id = $1`, purge.ID)
	e.exec(`UPDATE pages SET deleted_at = now() - interval '29 days' WHERE id = $1`, keep.ID)
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, created_at) VALUES ($1, $2, $3, now())`, uuid.Must(uuid.NewV7()), purge.ID, e.pid)
	e.grant(purge.ID, time.Now().Add(time.Hour))
	e.exec(`INSERT INTO notifications (id, user_id, page_id, kind) VALUES ($1, $2, $3, 'page_mentioned')`, uuid.Must(uuid.NewV7()), e.admin, purge.ID)
	e.exec(`INSERT INTO page_mention_log (page_id, user_id, notified_at) VALUES ($1, $2, now())`, purge.ID, e.admin)

	// 205 recent revisions of one page: the 200 newest stay.
	busy := e.create(`{"title":"Sibuk"}`)
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, created_at)
		SELECT gen_random_uuid(), $1, $2, now() - make_interval(mins => g) FROM generate_series(1, 205) g`, busy.ID, e.pid)
	// Old revisions go, except a page's newest one.
	aged := e.create(`{"title":"Tua"}`)
	newestOld := uuid.Must(uuid.NewV7())
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, created_at) VALUES
		($1, $2, $3, now() - interval '40 days'), (gen_random_uuid(), $2, $3, now() - interval '50 days'), (gen_random_uuid(), $2, $3, now() - interval '60 days')`,
		newestOld, aged.ID, e.pid)
	mixed := e.create(`{"title":"Campur"}`)
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, created_at) VALUES
		(gen_random_uuid(), $1, $2, now() - interval '1 day'), (gen_random_uuid(), $1, $2, now() - interval '31 days')`, mixed.ID, e.pid)

	// Mention log: a row is pruned once both notified_at and emailed_at (if
	// set) are older than a day (P22).
	ml := e.create(`{"title":"Sebut"}`)
	u2, u3, u4 := e.user("u2@x.test", "U2", "member"), e.user("u3@x.test", "U3", "member"), e.user("u4@x.test", "U4", "member")
	e.exec(`INSERT INTO page_mention_log (page_id, user_id, notified_at, emailed_at) VALUES
		($1, $2, now() - interval '2 days', NULL),
		($1, $3, now() - interval '2 days', now() - interval '2 hours'),
		($1, $4, now() - interval '3 hours', NULL)`, ml.ID, u2, u3, u4)
	// Grants: expired ones go.
	e.grant(ml.ID, time.Now().Add(-time.Minute))
	e.grant(ml.ID, time.Now().Add(time.Hour))

	res, err := pages.Housekeep(ctx, e.pool)
	require.NoError(t, err)
	assert.EqualValues(t, 1, res.Purged)
	assert.EqualValues(t, 5+2+1, res.Revisions, "5 beyond 200, 2 old ones of aged, the old one of mixed")
	assert.EqualValues(t, 1, res.MentionLog)
	assert.EqualValues(t, 1, res.Grants)

	assert.Equal(t, 0, e.count(`SELECT count(*) FROM pages WHERE id = $1`, purge.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM pages WHERE id = $1`, keep.ID))
	for _, tbl := range []string{"page_revisions", "collab_grants", "notifications", "page_mention_log"} {
		assert.Equal(t, 0, e.count(`SELECT count(*) FROM `+tbl+` WHERE page_id = $1`, purge.ID), tbl)
	}
	assert.Equal(t, 200, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1`, busy.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1`, aged.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_revisions WHERE id = $1`, newestOld), "the newest is always kept")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_revisions WHERE page_id = $1`, mixed.ID))
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM page_mention_log WHERE page_id = $1`, ml.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM collab_grants WHERE page_id = $1`, ml.ID))

	// A second run finds nothing.
	res, err = pages.Housekeep(ctx, e.pool)
	require.NoError(t, err)
	assert.Equal(t, pages.HousekeepResult{}, res)
}
