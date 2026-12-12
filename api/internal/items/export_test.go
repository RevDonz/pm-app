package items

import (
	"context"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
)

// LoadProjectFullForTest returns every item of the project with its
// description, i.e. what the snapshot carried before the lean DTO.
func LoadProjectFullForTest(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]FullDTO, error) {
	dtos, err := LoadProject(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]FullDTO, len(dtos))
	for i, d := range dtos {
		if out[i], err = withDescription(ctx, q, d); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// EmitPlacedForTest emits like EmitItemChange for explicit places, so the
// payloads of places PlaceOf cannot produce yet (archived, intake) are tested.
var EmitPlacedForTest = emitPlaced

// LoadAnalyticsByIDForTest is LoadProjectForAnalytics with the children
// read the per-item-id way (assemble): the reference its per-project reads
// must match.
func LoadAnalyticsByIDForTest(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]DTO, error) {
	rows, err := q.ListAnalyticsItems(ctx, projectID)
	if err != nil {
		return nil, err
	}
	lean := make([]Row, len(rows))
	for i, r := range rows {
		lean[i] = rowFromAnalytics(r)
	}
	return LoadRows(ctx, q, projectID, lean)
}
