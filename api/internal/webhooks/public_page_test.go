package webhooks_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/events"
	"pmapp/internal/projects"
)

// The page events of this api (not the recorded ones of testdata), public
// sharing included: what a webhook sends of them, and that a public link
// never leaves.
func TestPageEventsOfThisAPI(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	var made struct {
		Page struct {
			ID      uuid.UUID `json:"id"`
			Version int64     `json:"version"`
		} `json:"page"`
	}
	e.ok(http.StatusCreated, "POST", "/api/projects/"+e.P.ID.String()+"/pages", `{"title":"Notulen"}`, e.C, &made)
	page := "/api/pages/" + made.Page.ID.String()
	e.ok(http.StatusOK, "PATCH", page, `{"title":"Notulen baru"}`, e.C, nil)
	link := e.ok(http.StatusOK, "POST", page+"/share", "", e.C, nil).Body.String()
	_, after, ok := strings.Cut(link, "/s/")
	require.True(t, ok, link)
	token, _, _ := strings.Cut(after, `"`)
	e.ok(http.StatusOK, "DELETE", page+"/share", "", e.C, nil)
	e.ok(http.StatusNoContent, "DELETE", page, "", e.C, nil)
	e.ok(http.StatusOK, "POST", page+"/restore", "", e.C, nil)

	var sent []string
	for _, ev := range e.Events() {
		if !strings.HasPrefix(ev.Type, "page.") {
			continue
		}
		body := e.build(hook, nil, ev)
		if body == nil {
			continue
		}
		b, err := json.Marshal(body)
		require.NoError(t, err)
		assert.NotContains(t, string(b), token, "%s carries the public link", ev.Type)
		sent = append(sent, ev.Type)
		if ev.Type == "page.deleted" {
			assert.Equal(t, made.Page.ID.String(), dig(t, body, "data", "id"), ev.Type)
		} else {
			assert.Equal(t, made.Page.ID.String(), dig(t, body, "data", "page", "id"), ev.Type)
		}
	}
	// Sharing on and off is a page.updated of "share" alone: not forwarded.
	assert.Equal(t, []string{"page.created", "page.updated", "page.deleted", "page.restored"}, sent)

	// The general pages belong to the system project, which takes no webhook,
	// so their events have nowhere to go.
	e.ok(http.StatusCreated, "POST", "/api/projects/"+projects.SystemID.String()+"/pages", `{"title":"Umum"}`, e.C, nil)
	rec := e.Do("POST", "/api/projects/"+projects.SystemID.String()+"/webhooks", `{"url":"`+hookURL+`"}`, e.C)
	assert.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.Zero(t, e.Count(`SELECT count(*) FROM webhooks`))
	for _, ev := range e.EventsOf(e.P.ID) {
		assert.NotContains(t, string(ev.Payload), "Umum", events.PageCreated)
	}
}
