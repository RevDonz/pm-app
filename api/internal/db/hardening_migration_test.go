package db_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// TestHardeningMigrationOnLiveData applies 0023 over existing rows: a
// declined request takes its updated_at as intake_declined_at, other items
// stay null, the CHECK refuses a declined row without the column, the new
// indexes exist, deleted_attachments rows keep working with null uploader
// columns, and down removes everything without touching the rows, after
// which up runs again.
func TestHardeningMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 23)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}

	u, p, s := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	declined, plain := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Batal', 'cancelled', 0, '#999')`, s, p))
	updated := time.Date(2026, 12, 1, 3, 4, 5, 0, time.UTC)
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by, intake_state, updated_at)
		VALUES ($1, $2, 1, 'task', 'Ditolak', $3, 'none', 'a0', $4, 'declined', $5)`, declined, p, s, u, updated))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, 2, 'task', 'Biasa', $3, 'none', 'a1', $4)`, plain, p, s, u))
	require.NoError(t, exec(`INSERT INTO deleted_attachments (storage_key) VALUES ('k1')`))

	require.NoError(t, db.Migrate(url))
	var at *time.Time
	require.NoError(t, conn.QueryRow(ctx, `SELECT intake_declined_at FROM work_items WHERE id=$1`, declined).Scan(&at))
	require.NotNil(t, at, "a declined request is keyed by its updated_at")
	assert.True(t, at.Equal(updated))
	require.NoError(t, conn.QueryRow(ctx, `SELECT intake_declined_at FROM work_items WHERE id=$1`, plain).Scan(&at))
	assert.Nil(t, at)
	assert.Error(t, exec(`UPDATE work_items SET intake_state='declined' WHERE id=$1`, plain), "declined needs intake_declined_at")
	require.NoError(t, exec(`UPDATE work_items SET intake_state='pending', intake_declined_at=NULL WHERE id=$1`, declined))
	var uploader *uuid.UUID
	require.NoError(t, conn.QueryRow(ctx, `SELECT uploader_user_id FROM deleted_attachments WHERE storage_key='k1'`).Scan(&uploader))
	assert.Nil(t, uploader)
	indexes := []string{"item_relations_project_idx", "work_items_declined_idx", "attachments_project_idx",
		"attachments_uploader_idx", "deleted_attachments_uploader_idx", "email_outbox_requester_key_idx",
		"email_outbox_actor_idx", "work_items_intake_live_idx", "work_items_deleted_idx"}
	var n int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname = ANY($1)`, indexes).Scan(&n))
	assert.Equal(t, len(indexes), n)

	// Down: the columns, constraint and indexes go, the rows stay; up again works.
	require.NoError(t, db.MigrateTo(url, before))
	assert.Error(t, exec(`SELECT intake_declined_at FROM work_items`))
	assert.Error(t, exec(`SELECT uploader_user_id FROM deleted_attachments`))
	assert.Error(t, exec(`SELECT actor_user_id FROM email_outbox`))
	assert.Error(t, exec(`SELECT requester_email_skipped FROM comments`))
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname = ANY($1)`, indexes).Scan(&n))
	assert.Zero(t, n)
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM work_items`).Scan(&n))
	assert.Equal(t, 2, n)
	require.NoError(t, exec(`UPDATE work_items SET intake_state='declined' WHERE id=$1`, plain))
	require.NoError(t, db.Migrate(url))
	require.NoError(t, conn.QueryRow(ctx, `SELECT intake_declined_at FROM work_items WHERE id=$1`, plain).Scan(&at))
	assert.NotNil(t, at, "a re-applied 0023 backfills again")
}
