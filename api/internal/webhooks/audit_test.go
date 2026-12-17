package webhooks_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Every change of a webhook writes its audit row in the same transaction, with
// the host (never the URL, which may carry a token) and never the secret.
func TestWebhookChangesAreAudited(t *testing.T) {
	e := newHookEnv(t)
	w := e.hook(`{"url":"` + hookURL + `/secret-path?token=abc","description":"Bot"}`)
	var p map[string]any
	e.ok(http.StatusOK, "PATCH", path(w.Webhook.ID, ""), `{"description":"Bot 2"}`, e.C, &p)
	e.ok(http.StatusOK, "PATCH", path(w.Webhook.ID, ""), `{"state":"paused"}`, e.C, &p)
	e.ok(http.StatusOK, "POST", path(w.Webhook.ID, "/resume"), `{"from":"cursor"}`, e.C, &p)
	e.ok(http.StatusOK, "POST", path(w.Webhook.ID, "/rotate-secret"), `{}`, e.C, nil)
	e.ok(http.StatusNoContent, "DELETE", path(w.Webhook.ID, ""), "", e.C, nil)

	rows, err := e.Pool.Query(context.Background(), `SELECT action, target_id::text, project_id::text, actor_user_id::text, data::text FROM audit_events WHERE action LIKE 'webhook.%' ORDER BY at, id`)
	require.NoError(t, err)
	defer rows.Close()
	var got []string
	for rows.Next() {
		var action, target, project, actor, data string
		require.NoError(t, rows.Scan(&action, &target, &project, &actor, &data))
		got = append(got, action)
		assert.Equal(t, w.Webhook.ID.String(), target)
		assert.Equal(t, e.P.ID.String(), project)
		assert.Equal(t, e.UID.String(), actor)
		assert.Contains(t, data, hookHost)
		assert.NotContains(t, data, "secret-path")
		assert.NotContains(t, data, "abc")
		assert.NotContains(t, data, w.Secret)
		assert.NotContains(t, data, "whsec_")
	}
	assert.Equal(t, []string{"webhook.created", "webhook.updated", "webhook.paused", "webhook.resumed", "webhook.secret_rotated", "webhook.deleted"}, got)

	// A refused change leaves no row.
	n := e.Count(`SELECT count(*) FROM audit_events`)
	e.Do("PATCH", path(w.Webhook.ID, ""), `{"description":"x"}`, e.C)
	assert.Equal(t, n, e.Count(`SELECT count(*) FROM audit_events`))
}
