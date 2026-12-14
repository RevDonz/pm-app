package realtime

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/events"
)

// Who acted (actor_kind, actor_via) is for webhooks only: the event frame
// keeps its exact keys.
func TestEventFrameHasNoActorKindOrVia(t *testing.T) {
	b, err := encodeEvent(uuid.New(), events.Event{Seq: 1, Type: events.ItemUpdated, ActorKind: events.ActorMember, ActorVia: events.ViaAPI})
	require.NoError(t, err)
	var frame struct {
		Event map[string]json.RawMessage `json:"event"`
	}
	require.NoError(t, json.Unmarshal(b, &frame))
	keys := make([]string, 0, len(frame.Event))
	for k := range frame.Event {
		keys = append(keys, k)
	}
	assert.ElementsMatch(t, []string{"seq", "type", "entity_id", "version", "client_mutation_id", "actor_user_id", "payload"}, keys)
}
