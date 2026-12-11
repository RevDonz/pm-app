package db_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
)

// Every timestamptz the pool scans is in UTC, whatever the process zone
// (the dev and prod hosts run in Asia/Jakarta): the api serialises time.Time
// as RFC3339Nano, so a value in the process zone went out as "+07:00".
func TestTimestamptzScansAsUTC(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	const at = "2026-12-11 03:04:05.123456+00"

	var plain time.Time
	var nullable *time.Time
	var pg pgtype.Timestamptz
	require.NoError(t, pool.QueryRow(ctx, `SELECT $1::timestamptz, $1::timestamptz, $1::timestamptz`, at).
		Scan(&plain, &nullable, &pg))
	// A literal in the SQL text (no parameter) is scanned the same way.
	var text time.Time
	require.NoError(t, pool.QueryRow(ctx, `SELECT '`+at+`'::timestamptz`).Scan(&text))

	for name, v := range map[string]time.Time{"time.Time": plain, "*time.Time": *nullable, "pgtype.Timestamptz": pg.Time, "literal": text} {
		assert.Same(t, time.UTC, v.Location(), name)
		b, err := json.Marshal(v)
		require.NoError(t, err)
		assert.Equal(t, `"2026-12-11T03:04:05.123456Z"`, string(b), name)
		assert.False(t, strings.Contains(string(b), "+07:00"), name)
	}
	// The instant is unchanged.
	assert.True(t, plain.Equal(time.Date(2026, 12, 11, 10, 4, 5, 123456000, time.FixedZone("WIB", 7*3600))))
}
