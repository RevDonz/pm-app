package items

import (
	"context"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
)

// LoadProjectFullForTest returns every item of the project with its
// description, i.e. what the snapshot carried before the lean DTO.
func LoadProjectFullForTest(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]FullDTO, error) {
	rows, err := q.ListProjectItems(ctx, projectID)
	if err != nil {
		return nil, err
	}
	key, err := q.GetProjectKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	dtos, err := assemble(ctx, q, key, rows)
	if err != nil {
		return nil, err
	}
	out := make([]FullDTO, len(dtos))
	for i, d := range dtos {
		out[i] = fullOf(d, rows[i].Description)
	}
	return out, nil
}
