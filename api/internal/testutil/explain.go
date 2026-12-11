package testutil

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Explain returns the EXPLAIN (plain, no ANALYZE) text of query run with args.
func Explain(t testing.TB, pool *pgxpool.Pool, query string, args ...any) string {
	t.Helper()
	rows, err := pool.Query(context.Background(), "EXPLAIN "+query, args...)
	if err != nil {
		t.Fatalf("explain: %v", err)
	}
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatalf("explain scan: %v", err)
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("explain rows: %v", err)
	}
	return b.String()
}

// RequireInlinedVisibility fails when pm_visible_project_ids was not inlined:
// a Function Scan or ProjectSet node means it runs as an opaque function, and the
// plan must read project_members (the inlined EXISTS).
func RequireInlinedVisibility(t testing.TB, plan string) {
	t.Helper()
	for _, bad := range []string{"Function Scan", "ProjectSet"} {
		if strings.Contains(plan, bad) {
			t.Fatalf("visibility function not inlined (%s in plan):\n%s", bad, plan)
		}
	}
	if !strings.Contains(plan, "project_members") {
		t.Fatalf("plan does not read project_members:\n%s", plan)
	}
}
