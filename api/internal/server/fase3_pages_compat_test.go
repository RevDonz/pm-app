package server_test

// 3b Task 12: a Fase 2 web bundle (protocol 3) against the Fase 3 api, during
// a rolling update and in a tab that was not reloaded yet.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/mail"
	"pmapp/internal/notify"
	"pmapp/internal/pages"
	"pmapp/internal/server"
)

// extends reports where got is not want plus more keys: every object key of
// want is in got with the same value, lists have the same length and order,
// and leaves (their type included) are equal. added collects the new keys.
func extends(path string, want, got any, added map[string]bool) (diffs []string) {
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return []string{fmt.Sprintf("%s: was an object, is %T", path, got)}
		}
		for k, v := range w {
			if x, ok := g[k]; ok {
				diffs = append(diffs, extends(path+"."+k, v, x, added)...)
			} else {
				diffs = append(diffs, fmt.Sprintf("%s.%s is gone", path, k))
			}
		}
		for k := range g {
			if _, ok := w[k]; !ok {
				added[path+"."+k] = true
			}
		}
	case []any:
		g, ok := got.([]any)
		if !ok || len(g) != len(w) {
			return []string{fmt.Sprintf("%s: had %d entries, is %v", path, len(w), got)}
		}
		for i := range w {
			diffs = append(diffs, extends(path+"[]", w[i], g[i], added)...)
		}
	default:
		if want != got {
			return []string{fmt.Sprintf("%s: was %#v, is %#v", path, want, got)}
		}
	}
	return diffs
}

func TestFase2BundleOnFase3Api(t *testing.T) {
	t.Run("every recorded answer only gained keys", func(t *testing.T) {
		raw, err := os.ReadFile(fase2AnswersPath)
		require.NoError(t, err)
		var want []fase2Step
		for line := range bytes.Lines(raw) {
			var s fase2Step
			require.NoError(t, json.Unmarshal(line, &s))
			want = append(want, s)
		}
		e := newEnv(t)
		// Pages are there before the Fase 2 tab comes; the search finds one.
		for _, title := range []string{"Laporan rapat", "Panduan"} {
			e.post("/api/projects/"+e.pid.String()+"/pages", map[string]string{"title": title})
		}
		_, err = e.pool.Exec(context.Background(), `DELETE FROM project_events; UPDATE projects SET event_seq = 0`)
		require.NoError(t, err)
		steps := fase2Scenario(e)
		require.Len(t, steps, len(want))
		added := map[string]bool{}
		for i, w := range want {
			b, err := json.Marshal(steps[i]) // the same Go types as the recorded ones
			require.NoError(t, err)
			var got fase2Step
			require.NoError(t, json.Unmarshal(b, &got))
			require.Equal(t, w.Name, got.Name, "step %d", i)
			assert.Equal(t, w.Status, got.Status, w.Name)
			if w.Name == "snapshot" {
				was, is := w.Body.(map[string]any), got.Body.(map[string]any)
				assert.EqualValues(t, 3, was["protocol"])
				assert.EqualValues(t, events.ProtocolVersion, is["protocol"], "a higher number: the tab shows \"Versi baru\"")
				assert.Greater(t, events.ProtocolVersion, 3)
				was["protocol"] = is["protocol"]
				assert.Len(t, is["pages"], 2)
			}
			if w.Name == "search" {
				assert.Len(t, got.Body.(map[string]any)["pages"], 1)
			}
			for _, d := range extends(w.Name, w.Body, got.Body, added) {
				t.Error(d)
			}
		}
		keys := make([]string, 0, len(added))
		for k := range added {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		// Exactly the additions of Fase 3 so far; a new one is fine for a Fase 2
		// bundle and only has to be listed.
		assert.Equal(t, []string{
			"event intake.created.payload.requesters",
			"event item.updated.payload.requesters",
			"inbox, page two.notifications[].page_id",
			"inbox, page two.notifications[].page_title",
			"inbox, page two.notifications[].target",
			"inbox.notifications[].page_id",
			"inbox.notifications[].page_title",
			"inbox.notifications[].target",
			"intake request.requesters",
			"move.requesters",
			"open task.item.requesters",
			"patch 10 {\"description\":{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Halo\"}]}]},\"expected_description_rev\":0}.item.requesters",
			"patch 12 {\"estimate_points\":null}.requesters",
			"patch 13 {\"cycle_id\":null}.requesters",
			"patch 14 {\"module_ids\":[]}.requesters",
			"patch 15 {\"parent_id\":null}.requesters",
			"patch 16 {\"cycle_id\":\"<id>\"}.requesters",
			"patch 8 {\"requester_name\":\"Sari\",\"requester_email\":\"sari@kantor.id\"}.requesters",
			"patch 9 {\"description\":{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Halo\"}]}]},\"expected_description_rev\":0}.requesters",
			"search.pages",
			"search.results[].item.requesters",
			"snapshot.intake[].requesters",
			"snapshot.items[].requesters",
			"snapshot.pages",
		}, keys)
	})

	t.Run("a page mention is a row that its inbox can show", testFase2InboxPageRow)
}

// userFrames records what is pushed to each user.
type userFrames struct {
	mu     sync.Mutex
	frames map[uuid.UUID][]json.RawMessage
}

func (f *userFrames) PublishUser(u uuid.UUID, msg any) {
	b, _ := json.Marshal(msg)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.frames[u] = append(f.frames[u], b)
}

// fase2NotificationTypes is the Notification of af314c0's
// web/src/lib/types.ts. Its inbox groups by project_key/item_key, prints
// item_key and item_title, and puts both keys in the link.
var fase2NotificationTypes = map[string][]string{
	"id": {"string"}, "item_id": {"string"}, "item_key": {"string"}, "item_title": {"string"}, "project_key": {"string"},
	"kind": {"string"}, "actor_label": {"string", "null"}, "data": {"object", "null"}, "created_at": {"string"},
	"read_at": {"string", "null"}, "excerpt": {"string", "null"},
}

func jsonType(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case string:
		return "string"
	case map[string]any:
		return "object"
	}
	return fmt.Sprintf("%T", v)
}

func assertFase2Notification(t *testing.T, n map[string]any) {
	t.Helper()
	for k, types := range fase2NotificationTypes {
		v, ok := n[k]
		assert.True(t, ok, "%s is gone", k)
		assert.Contains(t, types, jsonType(v), k)
	}
	assert.NotEmpty(t, n["project_key"])
}

func testFase2InboxPageRow(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	pub := &userFrames{frames: map[uuid.UUID][]json.RawMessage{}}
	svc := notify.New(pub, mail.NewRenderer("pm-app", baseURL), baseURL)
	secret := []byte("collab-to-api-secret-for-tests-0123456789")
	e.h = server.New(server.Deps{Pool: e.pool, BaseURL: baseURL, Notify: svc,
		Collab: pages.CollabConfig{Enabled: true, TokenSecret: []byte("collab-token-secret-for-tests-0123456789")}})
	internal := server.NewInternal(server.InternalDeps{Pool: e.pool, Secret: secret, Notify: svc, BaseURL: baseURL})

	var budi uuid.UUID
	require.NoError(t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		budi, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: "budi@x.test", Name: "Budi", Password: "rahasia123", Role: "member"})
		return err
	}))
	// An item row and a page row for Budi.
	e.create(map[string]any{"title": "Tugas Budi", "assignee_ids": []uuid.UUID{budi}})
	rec := e.json("POST", "/api/projects/"+e.pid.String()+"/pages", map[string]string{"title": "Notulen"})
	require.Equal(t, 201, rec.Code, rec.Body.String())
	page := decode[struct{ Page struct{ ID uuid.UUID } }](t, rec).Page.ID
	e.post("/api/pages/"+page.String()+"/collab-token", nil)
	me := decode[struct{ User struct{ ID uuid.UUID } }](t, e.do("GET", "/api/me", "")).User.ID
	body, err := json.Marshal(pages.StoreRequest{PageID: page, StateB64: base64.StdEncoding.EncodeToString([]byte("state")),
		Content:   json.RawMessage(`{"type":"doc","content":[{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"` + budi.String() + `"}},{"type":"text","text":" tolong baca"}]}]}`),
		EditorIDs: []uuid.UUID{me}, LastEditorID: &me})
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodPost, "/internal/collab/store", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+string(secret))
	srec := httptest.NewRecorder()
	internal.ServeHTTP(srec, req)
	require.Equal(t, 200, srec.Code, srec.Body.String())

	e.c = nil
	login := e.do("POST", "/api/auth/login", `{"email":"budi@x.test","password":"rahasia123"}`)
	for _, ck := range login.Result().Cookies() {
		if ck.Name == auth.CookieName {
			e.c = ck
		}
	}
	require.NotNil(t, e.c)
	list := decode[struct {
		Notifications []map[string]any `json:"notifications"`
	}](t, e.do("GET", "/api/notifications?limit=50", "")).Notifications
	require.Len(t, list, 2)
	kinds := map[string]map[string]any{}
	for _, n := range list {
		assertFase2Notification(t, n)
		kinds[n["kind"].(string)] = n
	}
	require.Contains(t, kinds, "page_mentioned")
	assert.Equal(t, []any{"", "", ""}, []any{kinds["page_mentioned"]["item_id"], kinds["page_mentioned"]["item_key"], kinds["page_mentioned"]["item_title"]},
		"empty, not null: the inbox shows an untitled group that leads to the project")
	assert.True(t, strings.HasPrefix(kinds["assigned"]["item_key"].(string), "CMP-"))

	// The badge equals the rows, and one click marks the page row read.
	assert.EqualValues(t, 2, decode[map[string]any](t, e.do("GET", "/api/notifications/unread-count", ""))["unread_count"])
	rec = e.do("POST", "/api/notifications/read", `{"ids":["`+kinds["page_mentioned"]["id"].(string)+`"]}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.EqualValues(t, 1, decode[map[string]any](t, rec)["unread_count"])

	// The live frames have the same shape.
	frames := pub.frames[budi]
	require.Len(t, frames, 2)
	for _, f := range frames {
		var m struct {
			Type         string         `json:"type"`
			Notification map[string]any `json:"notification"`
		}
		require.NoError(t, json.Unmarshal(f, &m))
		assert.Equal(t, "notification", m.Type)
		assertFase2Notification(t, m.Notification)
	}
}
