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
