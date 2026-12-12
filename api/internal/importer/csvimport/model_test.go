package csvimport_test

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/importer/csvimport"
)

func TestFillMissingCreatedKeepsResolvedAt(t *testing.T) {
	created := time.Date(2026, 1, 5, 2, 0, 0, 0, time.UTC)
	resolved := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	f := csvimport.File{Source: csvimport.SourceJira, Issues: []csvimport.Issue{
		{Ref: "A-1", CreatedAt: &created, ResolvedAt: &resolved, Line: 2},
		{Ref: "A-2", ResolvedAt: &resolved, Line: 3},
		{Ref: "A-3", Line: 4},
	}}
	f.FillMissingCreated()
	f.FillMissingCreated() // idempotent
	assert.True(t, created.Equal(*f.Issues[0].CreatedAt))
	require.NotNil(t, f.Issues[1].CreatedAt)
	assert.True(t, resolved.Equal(*f.Issues[1].CreatedAt))
	assert.NotSame(t, f.Issues[1].ResolvedAt, f.Issues[1].CreatedAt)
	assert.Nil(t, f.Issues[2].CreatedAt, "no resolution: nothing to keep")
	ws := f.Warnings.List()
	require.Len(t, ws, 1)
	assert.Equal(t, "created_from_resolved", ws[0].Code)
	assert.Equal(t, 3, ws[0].Row)
}
