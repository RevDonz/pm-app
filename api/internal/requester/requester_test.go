package requester_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const linkInvalid = `{"error":{"code":"link_invalid","message":"Tautan tidak berlaku"}}`

func TestRequesterGetNeverMutates(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	before := e.snapshot(d.ID)

	for range 3 {
		v := decodeView(t, e.get(raw))
		assert.Equal(t, "awaiting_confirmation", v.StatusCategory)
		require.NotNil(t, v.Confirmation)
		assert.Equal(t, cid, v.Confirmation.ID)
		assert.Equal(t, "pending", v.Confirmation.Status)
	}
	// A scanner hitting the action URLs with GET changes nothing either.
	assert.Equal(t, http.StatusMethodNotAllowed, e.get(raw+"/confirm").Code)

	assert.Equal(t, before, e.snapshot(d.ID))
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM confirmations WHERE item_id=$1 AND id=$2 AND status='pending' AND resolved_at IS NULL`, d.ID, cid))
}

func TestRequesterGetBody(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	v := decodeView(t, e.get(raw))
	assert.Equal(t, "Flow", v.AppName)
	assert.Equal(t, d.Key, v.Key)
	assert.Equal(t, "Laporan bulanan", v.Title)
	assert.Equal(t, "awaiting_confirmation", v.StatusCategory)
	require.NotNil(t, v.Note)
	assert.Equal(t, "Sudah diperbaiki", *v.Note)
	require.NotNil(t, v.Confirmation)
	assert.Equal(t, cid, v.Confirmation.ID)
	assert.WithinDuration(t, time.Now().Add(7*24*time.Hour), v.Confirmation.ExpiresAt, time.Hour, "the 7-day window")
	assert.NotNil(t, v.Thread)
	assert.Empty(t, v.Thread)
	assert.True(t, v.CanReply)
	assert.Contains(t, e.get(raw).Body.String(), `"thread":[]`, "thread is an empty array, not null")

	var keys map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(e.get(raw).Body.Bytes(), &keys))
	got := make([]string, 0, len(keys))
	for k := range keys {
		got = append(got, k)
	}
	assert.ElementsMatch(t, []string{"app_name", "key", "title", "status_category", "note", "confirmation", "thread", "can_reply"}, got,
		"no status_name: the page shows the category only")
}

func TestConfirmMovesToDone(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	v := decodeView(t, e.post(raw, "confirm", map[string]any{"confirmation_id": cid}))
	assert.Equal(t, "done", v.StatusCategory)
	require.NotNil(t, v.Confirmation)
	assert.Equal(t, cid, v.Confirmation.ID)
	assert.Equal(t, "confirmed", v.Confirmation.Status)
	assert.False(t, v.CanReply)

	assert.Equal(t, "done", e.category(d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_confirmed' AND actor_label='Sari' AND actor_user_id IS NULL`, d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM project_events WHERE type='item.updated' AND entity_id=$1 AND actor_user_id IS NULL`, d.ID),
		"the confirmation is one item.updated event")
}

func TestConfirmTwiceIsIdempotent(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	first := e.post(raw, "confirm", map[string]any{"confirmation_id": cid})
	require.Equal(t, 200, first.Code, first.Body.String())
	after := e.snapshot(d.ID)

	second := e.post(raw, "confirm", map[string]any{"confirmation_id": cid})
	require.Equal(t, 200, second.Code, second.Body.String())
	assert.JSONEq(t, first.Body.String(), second.Body.String())
	assert.Equal(t, after, e.snapshot(d.ID), "no transition, activity, event, email or notification")
	assert.Equal(t, "done", e.category(d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_confirmed'`, d.ID))
}

func TestConfirmDoubleClickConcurrent(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	var wg sync.WaitGroup
	codes := make([]int, 4)
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = e.post(raw, "confirm", map[string]any{"confirmation_id": cid}).Code
		}()
	}
	wg.Wait()
	assert.Equal(t, []int{200, 200, 200, 200}, codes)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_confirmed'`, d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='status_changed' AND actor_label='Sari'`, d.ID))
}

func TestConfirmationIDValidated(t *testing.T) {
	e := newEnv(t)
	d, raw, _ := e.awaiting("")
	before := e.snapshot(d.ID)
	for _, body := range []any{map[string]any{}, map[string]any{"confirmation_id": "bukan-uuid"}, map[string]any{"confirmation_id": ""}} {
		rec := e.post(raw, "confirm", body)
		assert.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, "invalid_confirmation_id", errCode(t, rec))
		rec = e.post(raw, "reject", body)
		assert.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, "invalid_confirmation_id", errCode(t, rec))
	}
	assert.Equal(t, before, e.snapshot(d.ID))
}

func TestRejectRequiresComment(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	before := e.snapshot(d.ID)

	for _, c := range []any{nil, "", "   \n\t "} {
		body := map[string]any{"confirmation_id": cid}
		if c != nil {
			body["comment"] = c
		}
		rec := e.post(raw, "reject", body)
		assert.Equal(t, 422, rec.Code)
		assert.JSONEq(t, errBody("comment_required", "Tulis apa yang belum sesuai"), rec.Body.String())
	}
	rec := e.post(raw, "reject", map[string]any{"confirmation_id": cid, "comment": strings.Repeat("é", 5001)})
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "comment_too_long", errCode(t, rec))

	assert.Equal(t, before, e.snapshot(d.ID))
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))

	// Exactly 5000 characters (after trimming) is accepted.
	rec = e.post(raw, "reject", map[string]any{"confirmation_id": cid, "comment": "  " + strings.Repeat("é", 5000) + "  "})
	assert.Equal(t, 200, rec.Code, rec.Body.String())
}

func TestRejectAddsRequesterCommentAndNotifies(t *testing.T) {
	e := newEnv(t)
	dev := e.user("dev@tim.test", "Dev Satu", "member")
	d, raw, cid := e.awaiting(fmt.Sprintf(`,"assignee_ids":["%s"]`, dev))
	// The assignee is not a follower: assignee ∪ followers still reaches them.
	e.exec(`DELETE FROM work_item_followers WHERE item_id=$1 AND user_id=$2`, d.ID, dev)

	v := decodeView(t, e.post(raw, "reject", map[string]any{"confirmation_id": cid, "comment": "  Grafiknya masih kosong  "}))
	assert.Equal(t, "started", v.StatusCategory, "with an assignee the item goes back to In Progress")
	require.NotNil(t, v.Confirmation)
	assert.Equal(t, "rejected", v.Confirmation.Status)
	assert.True(t, v.CanReply)
	require.Len(t, v.Thread, 1)
	assert.Equal(t, "requester", v.Thread[0].Kind)
	assert.Equal(t, "Sari", v.Thread[0].AuthorName)
	assert.Equal(t, "Grafiknya masih kosong", v.Thread[0].BodyText)

	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE item_id=$1 AND kind='requester' AND author_user_id IS NULL
		AND requester_name='Sari' AND requester_email='sari@kantor.id' AND body_text='Grafiknya masih kosong'`, d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM project_events WHERE type='comment.created' AND payload->>'item_id'=$1`, d.ID.String()))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_rejected' AND actor_label='Sari'`, d.ID))

	assert.Equal(t, 1, e.countKind(dev, "requester_replied"), "assignee who does not follow")
	assert.Equal(t, 1, e.countKind(e.uid, "requester_replied"), "follower")
	var data map[string]string
	var raw2 []byte
	require.NoError(t, e.pool.QueryRow(t.Context(), `SELECT data FROM notifications WHERE user_id=$1 AND kind='requester_replied'`, dev).Scan(&raw2))
	require.NoError(t, json.Unmarshal(raw2, &data))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE id::text=$1 AND kind='requester'`, data["comment_id"]))
}

func TestRejectWithoutAssigneeGoesToTodo(t *testing.T) {
	e := newEnv(t)
	_, raw, cid := e.awaiting("")
	v := decodeView(t, e.post(raw, "reject", map[string]any{"confirmation_id": cid, "comment": "Belum"}))
	assert.Equal(t, "unstarted", v.StatusCategory)
}

func TestRejectTwiceIsIdempotent(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	body := map[string]any{"confirmation_id": cid, "comment": "Belum sesuai"}
	first := e.post(raw, "reject", body)
	require.Equal(t, 200, first.Code, first.Body.String())
	after := e.snapshot(d.ID)

	second := e.post(raw, "reject", body)
	require.Equal(t, 200, second.Code, second.Body.String())
	assert.JSONEq(t, first.Body.String(), second.Body.String())
	assert.Equal(t, after, e.snapshot(d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE item_id=$1 AND kind='requester'`, d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE item_id=$1 AND kind='requester_replied'`, d.ID))
}

func TestOldConfirmationIdIsStale(t *testing.T) {
	e := newEnv(t)
	d, raw, oldID := e.awaiting("")
	// The developer pulls it back and sends it again: round 2.
	e.move(d.ID, e.status("started"), nil)
	d2 := e.move(d.ID, e.status("done"), map[string]any{"completion_note": "Coba lagi"})
	newID := d2.Requester.Confirmation.ID
	require.NotEqual(t, oldID, newID)
	before := e.snapshot(d.ID)

	for _, body := range []struct {
		action string
		body   map[string]any
	}{
		{"confirm", map[string]any{"confirmation_id": oldID}},
		{"reject", map[string]any{"confirmation_id": oldID, "comment": "x"}},
	} {
		v := decodeView(t, e.post(raw, body.action, body.body))
		assert.Equal(t, "awaiting_confirmation", v.StatusCategory)
		require.NotNil(t, v.Confirmation)
		assert.Equal(t, newID, v.Confirmation.ID)
		assert.Equal(t, "pending", v.Confirmation.Status)
	}
	// A confirmation of another item is just as stale.
	_, _, foreign := e.awaiting("")
	v := decodeView(t, e.post(raw, "confirm", map[string]any{"confirmation_id": foreign}))
	assert.Equal(t, "awaiting_confirmation", v.StatusCategory)

	after := e.snapshot(d.ID)
	assert.Equal(t, before["version"], after["version"])
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind IN ('confirmation_confirmed','confirmation_rejected')`, d.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM comments WHERE item_id=$1`, d.ID))
}

func TestRevokedOrMismatchedLink404(t *testing.T) {
	check := func(t *testing.T, e *env, raw string, cid uuid.UUID) {
		t.Helper()
		g := e.get(raw)
		assert.Equal(t, 404, g.Code)
		assert.JSONEq(t, linkInvalid, g.Body.String())
		for action, body := range map[string]map[string]any{
			"confirm": {"confirmation_id": cid},
			"reject":  {"confirmation_id": cid, "comment": "halo"},
			"reply":   {"comment": "halo"},
		} {
			rec := e.post(raw, action, body)
			assert.Equal(t, 404, rec.Code, action)
			assert.JSONEq(t, linkInvalid, rec.Body.String(), action)
		}
	}

	t.Run("unknown and malformed tokens", func(t *testing.T) {
		e := newEnv(t)
		check(t, e, strings.Repeat("A", 43), uuid.New())
		check(t, e, "pendek", uuid.New())
		check(t, e, strings.Repeat("A", 42)+"%25", uuid.New())
	})
	t.Run("revoked by an email change", func(t *testing.T) {
		e := newEnv(t)
		d, raw, cid := e.awaiting("")
		rec := e.do("PATCH", "/api/items/"+d.ID.String(), `{"requester_email":"budi@kantor.id"}`, e.c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		before := e.snapshot(d.ID)
		check(t, e, raw, cid)
		assert.Equal(t, before, e.snapshot(d.ID))
		// The new address got a new, working link.
		assert.Equal(t, 200, e.get(e.lastToken(d.ID)).Code)
	})
	t.Run("email differs from the item even when not revoked", func(t *testing.T) {
		e := newEnv(t)
		d, raw, cid := e.awaiting("")
		// The requester list (item_requesters) decides who a link belongs to.
		e.exec(`UPDATE item_requesters SET email='lain@kantor.id' WHERE item_id=$1`, d.ID)
		check(t, e, raw, cid)
		e.exec(`DELETE FROM item_requesters WHERE item_id=$1`, d.ID)
		check(t, e, raw, cid)
		// citext: a different case of the same address still matches.
		e.exec(`INSERT INTO item_requesters (id, item_id, name, email, position) VALUES (gen_random_uuid(), $1, 'Sari', 'SARI@Kantor.ID', 0)`, d.ID)
		assert.Equal(t, 200, e.get(raw).Code)
	})
	t.Run("revoked directly", func(t *testing.T) {
		e := newEnv(t)
		d, raw, cid := e.awaiting("")
		e.exec(`UPDATE requester_links SET revoked_at=now() WHERE item_id=$1`, d.ID)
		check(t, e, raw, cid)
	})
	t.Run("deleted item", func(t *testing.T) {
		e := newEnv(t)
		d, raw, cid := e.awaiting("")
		rec := e.do("DELETE", "/api/items/"+d.ID.String(), "", e.c)
		require.Equal(t, 204, rec.Code, rec.Body.String())
		check(t, e, raw, cid)
	})
	t.Run("deleted item with links left unrevoked", func(t *testing.T) {
		e := newEnv(t)
		d, raw, cid := e.awaiting("")
		e.exec(`UPDATE work_items SET deleted_at=now() WHERE id=$1`, d.ID)
		check(t, e, raw, cid)
	})
}

func TestViewExcludesDescriptionAndInternalComments(t *testing.T) {
	e := newEnv(t)
	staff := e.user("budi.staf@tim.test", "Budi Staf", "member")
	staffCookie := e.login("budi.staf@tim.test")
	d, raw, cid := e.awaiting(fmt.Sprintf(`,"assignee_ids":["%s"]`, staff))

	desc := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"RAHASIA-STAGING password=hunter2"}]}]}`
	rec := e.do("PATCH", "/api/items/"+d.ID.String(), fmt.Sprintf(`{"description":%s,"expected_description_rev":%d}`, desc, d.DescriptionRev), e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	comment := func(c *http.Cookie, text string, toRequester bool) {
		body := fmt.Sprintf(`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":%q}]}]},"to_requester":%t}`, text, toRequester)
		rec := e.do("POST", "/api/items/"+d.ID.String()+"/comments", body, c)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	comment(staffCookie, "KOMENTAR-INTERNAL jangan bocor", false)
	comment(staffCookie, "Mohon kirim tangkapan layar", true)
	rec = e.post(raw, "reply", map[string]any{"comment": "Ini tangkapannya"})
	require.Equal(t, 200, rec.Code, rec.Body.String())
	// A deleted member reply disappears from the page.
	comment(e.c, "Balasan yang dihapus", true)
	var delID uuid.UUID
	require.NoError(t, e.pool.QueryRow(t.Context(), `SELECT id FROM comments WHERE body_text='Balasan yang dihapus'`).Scan(&delID))
	require.Equal(t, 204, e.do("DELETE", "/api/comments/"+delID.String(), "", e.c).Code)

	rec = e.get(raw)
	require.Equal(t, 200, rec.Code)
	body := rec.Body.String()
	for _, secret := range []string{
		"RAHASIA", "hunter2", "KOMENTAR-INTERNAL", "Balasan yang dihapus",
		"Budi Staf", "Admin Utama", "budi.staf@tim.test", "admin@tim.test", "sari@kantor.id", "@",
		d.ID.String(), d.ProjectID.String(), staff.String(), e.uid.String(), d.StatusID.String(),
		`"description"`, `"email"`, `"assignee`, `"user_id"`, `"project_id"`, `"item_id"`,
	} {
		assert.NotContains(t, body, secret)
	}
	var keys map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &keys))
	got := make([]string, 0, len(keys))
	for k := range keys {
		got = append(got, k)
	}
	assert.ElementsMatch(t, []string{"app_name", "key", "title", "status_category", "note", "confirmation", "thread", "can_reply"}, got)
	assert.Contains(t, body, cid.String(), "the confirmation id is the only id exposed")

	v := decodeView(t, rec)
	require.Len(t, v.Thread, 2)
	assert.Equal(t, "member", v.Thread[0].Kind)
	assert.Equal(t, "Tim developer", v.Thread[0].AuthorName)
	assert.Equal(t, "Mohon kirim tangkapan layar", v.Thread[0].BodyText)
	assert.NotEmpty(t, v.Thread[0].CreatedAt)
	assert.Equal(t, "requester", v.Thread[1].Kind)
	assert.Equal(t, "Sari", v.Thread[1].AuthorName)
	assert.Equal(t, "Ini tangkapannya", v.Thread[1].BodyText)
	for _, entry := range rawThread(t, rec.Body.Bytes()) {
		assert.ElementsMatch(t, []string{"kind", "mine", "author_name", "body_text", "created_at"}, entry)
	}
}

func rawThread(t *testing.T, b []byte) [][]string {
	t.Helper()
	var v struct {
		Thread []map[string]json.RawMessage `json:"thread"`
	}
	require.NoError(t, json.Unmarshal(b, &v))
	out := make([][]string, len(v.Thread))
	for i, m := range v.Thread {
		for k := range m {
			out[i] = append(out[i], k)
		}
	}
	return out
}

func TestReplyOpenItem(t *testing.T) {
	e := newEnv(t)
	dev := e.user("dev@tim.test", "Dev Satu", "member")
	it := e.create(fmt.Sprintf(`{"title":"Laporan","requester_name":"Sari","requester_email":"sari@kantor.id","assignee_ids":["%s"]}`, dev))
	e.exec(`DELETE FROM work_item_followers WHERE item_id=$1 AND user_id=$2`, it.ID, dev)
	// No confirmation round yet: the link comes from a developer reply.
	rec := e.do("POST", "/api/items/"+it.ID.String()+"/comments",
		`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Butuh detail"}]}]},"to_requester":true}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	raw := e.lastToken(it.ID)
	before := e.snapshot(it.ID)

	v := decodeView(t, e.post(raw, "reply", map[string]any{"comment": "Detailnya begini"}))
	assert.Nil(t, v.Confirmation)
	assert.True(t, v.CanReply)
	require.Len(t, v.Thread, 2)
	assert.Equal(t, "Detailnya begini", v.Thread[1].BodyText)

	after := e.snapshot(it.ID)
	assert.Equal(t, before["version"], after["version"], "a reply does not change the item version")
	assert.Equal(t, before["comments"]+1, after["comments"])
	assert.Equal(t, 1, e.countKind(dev, "requester_replied"), "assignee who does not follow")
	assert.Equal(t, 1, e.countKind(e.uid, "requester_replied"), "follower")

	for _, body := range []any{map[string]any{}, map[string]any{"comment": "  "}} {
		rec := e.post(raw, "reply", body)
		assert.Equal(t, 422, rec.Code)
		assert.JSONEq(t, errBody("comment_required", "Tulis balasan Anda dulu"), rec.Body.String())
	}
	rec = e.post(raw, "reply", map[string]any{"comment": strings.Repeat("x", 5001)})
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "comment_too_long", errCode(t, rec))
}

func TestReplyClosedItem409(t *testing.T) {
	closed := `{"error":{"code":"item_closed","message":"Permintaan ini sudah ditutup"}}`
	t.Run("done", func(t *testing.T) {
		e := newEnv(t)
		d, raw, cid := e.awaiting("")
		require.Equal(t, 200, e.post(raw, "confirm", map[string]any{"confirmation_id": cid}).Code)
		before := e.snapshot(d.ID)
		rec := e.post(raw, "reply", map[string]any{"comment": "Terima kasih"})
		assert.Equal(t, 409, rec.Code)
		assert.JSONEq(t, closed, rec.Body.String())
		assert.Equal(t, before, e.snapshot(d.ID))
		// The page stays readable.
		v := decodeView(t, e.get(raw))
		assert.False(t, v.CanReply)
	})
	t.Run("cancelled", func(t *testing.T) {
		e := newEnv(t)
		d, raw, _ := e.awaiting("")
		e.move(d.ID, e.status("cancelled"), map[string]any{"notify_requester": false})
		before := e.snapshot(d.ID)
		rec := e.post(raw, "reply", map[string]any{"comment": "Kenapa dibatalkan?"})
		assert.Equal(t, 409, rec.Code)
		assert.JSONEq(t, closed, rec.Body.String())
		assert.Equal(t, before, e.snapshot(d.ID))
		v := decodeView(t, e.get(raw))
		assert.Equal(t, "cancelled", v.StatusCategory)
		assert.False(t, v.CanReply)
		require.NotNil(t, v.Confirmation)
		assert.Equal(t, "cancelled", v.Confirmation.Status)
	})
}

func TestReferrerPolicyHeader(t *testing.T) {
	e := newEnv(t)
	_, raw, cid := e.awaiting("")
	check := func(name string, rec interface{ Header() http.Header }) {
		t.Helper()
		assert.Equal(t, "no-referrer", rec.Header().Get("Referrer-Policy"), name)
		assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"), name)
	}
	ok := e.get(raw)
	require.Equal(t, 200, ok.Code)
	check("get 200", ok)
	check("get 404", e.get(strings.Repeat("B", 43)))
	check("post 422", e.post(raw, "reject", map[string]any{"confirmation_id": cid}))
	check("post 200", e.post(raw, "confirm", map[string]any{"confirmation_id": cid}))
	check("post 409", e.post(raw, "reply", map[string]any{"comment": "x"}))

	// POSTs still need the Origin check.
	req, _ := http.NewRequest(http.MethodPost, "/api/r/"+raw+"/reply", strings.NewReader(`{"comment":"x"}`))
	req.RemoteAddr = "203.0.113.99:1"
	req.Header.Set("Origin", "http://evil.test")
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, 403, rec.Code)
	assert.Equal(t, "bad_origin", errCode(t, rec))
	check("post 403", rec)
	check("unknown sub-route 404", e.get(raw+"/lain/lagi"))
}

func TestPublicRoutesIgnoreSession(t *testing.T) {
	e := newEnv(t)
	_, raw, _ := e.awaiting("")
	// A bogus session cookie is neither read nor rejected.
	req, _ := http.NewRequest(http.MethodGet, "/api/r/"+raw, nil)
	req.RemoteAddr = "203.0.113.50:1"
	req.AddCookie(&http.Cookie{Name: "pm_session", Value: "bukan-sesi"})
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Empty(t, rec.Result().Cookies(), "no cookie is set or cleared")
}

func TestRequesterRateLimit(t *testing.T) {
	e := newEnv(t)
	_, raw, cid := e.awaiting("")
	for i := range 30 {
		var code int
		if i%2 == 0 {
			code = e.get(raw).Code
		} else {
			code = e.post(raw, "reject", map[string]any{"confirmation_id": cid}).Code // 422, still counted
		}
		require.NotEqual(t, 429, code, "request %d", i+1)
	}
	rec := e.get(raw)
	assert.Equal(t, 429, rec.Code)
	assert.Equal(t, "rate_limited", errCode(t, rec))
	assert.Equal(t, "no-referrer", rec.Header().Get("Referrer-Policy"))
	assert.Equal(t, 429, e.post(raw, "confirm", map[string]any{"confirmation_id": cid}).Code)
	assert.Equal(t, 429, e.get(strings.Repeat("C", 43)).Code, "per IP, not per token")

	e.ip = "198.51.100.7"
	assert.Equal(t, 200, e.get(raw).Code, "another IP has its own budget")
}

// A link revoked by a PATCH that holds the item lock while the POST waits for
// it: the POST re-validates under the lock and answers 404, changing nothing.
func TestLinkRevokedWhileWaitingForLock(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	ctx := t.Context()
	tx, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `SELECT 1 FROM projects WHERE id=$1 FOR NO KEY UPDATE`, d.ProjectID)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `SELECT 1 FROM work_items WHERE id=$1 FOR UPDATE`, d.ID)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `UPDATE requester_links SET revoked_at=now() WHERE item_id=$1`, d.ID)
	require.NoError(t, err)

	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- e.post(raw, "confirm", map[string]any{"confirmation_id": cid}) }()
	require.Eventually(t, func() bool {
		return e.count(`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`) > 0
	}, 5*time.Second, 10*time.Millisecond, "the POST waits for the project lock")
	require.NoError(t, tx.Commit(ctx))

	rec := <-done
	assert.Equal(t, 404, rec.Code)
	assert.JSONEq(t, linkInvalid, rec.Body.String())
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_confirmed'`, d.ID))
}

func TestActionBodiesRejectUnknownFields(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	before := e.snapshot(d.ID)
	for action, body := range map[string]map[string]any{
		"confirm": {"confirmation_id": cid, "comment": "ikut terkirim"},
		"reply":   {"confirmation_id": cid, "comment": "halo"},
		"reject":  {"confirmation_id": cid, "comment": "halo", "extra": 1},
	} {
		rec := e.post(raw, action, body)
		assert.Equal(t, 400, rec.Code, action)
		assert.Equal(t, "invalid_json", errCode(t, rec), action)
	}
	assert.Equal(t, before, e.snapshot(d.ID))
}

func TestCommentControlCharacters(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	before := e.snapshot(d.ID)
	invalid := errBody("invalid_comment", "Komentar berisi karakter yang tidak valid")
	for _, c := range []string{"halo\x00dunia", "bel\x07", "esc\x1b[31m", "del\x7f", "c1\u0085"} {
		text := c
		rec := e.post(raw, "reply", map[string]any{"comment": text})
		assert.Equal(t, 422, rec.Code, "%q", text)
		assert.JSONEq(t, invalid, rec.Body.String())
		rec = e.post(raw, "reject", map[string]any{"confirmation_id": cid, "comment": text})
		assert.Equal(t, 422, rec.Code, "%q", text)
		assert.JSONEq(t, invalid, rec.Body.String())
	}
	assert.Equal(t, before, e.snapshot(d.ID))

	v := decodeView(t, e.post(raw, "reply", map[string]any{"comment": "baris satu\r\nbaris\tdua"}))
	require.Len(t, v.Thread, 1)
	assert.Contains(t, v.Thread[0].BodyText, "baris satu")
}

func TestRequesterReplyExcerptTruncated(t *testing.T) {
	e := newEnv(t)
	_, raw, cid := e.awaiting("")
	long := strings.Repeat("é", 200) + "EKOR-TIDAK-TAMPIL"
	require.Equal(t, 200, e.post(raw, "reject", map[string]any{"confirmation_id": cid, "comment": long}).Code)
	var text string
	require.NoError(t, e.pool.QueryRow(t.Context(),
		`SELECT text FROM email_outbox WHERE kind='notification' AND to_email='admin@tim.test' ORDER BY created_at DESC, id DESC LIMIT 1`).Scan(&text))
	assert.Contains(t, text, strings.Repeat("é", 200)+"…")
	assert.NotContains(t, text, "EKOR")
	// The stored comment is complete.
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE kind='requester' AND body_text=$1`, long))
}

func TestPerLinkBudget(t *testing.T) {
	e := newEnv(t)
	d, raw, _ := e.awaiting("")
	other, otherRaw, _ := e.awaiting("")
	for i := range 5 {
		rec := e.post(raw, "reply", map[string]any{"comment": fmt.Sprintf("balasan %d", i+1)})
		require.Equal(t, 200, rec.Code, "reply %d: %s", i+1, rec.Body.String())
	}
	// Validation failures do not spend the link's budget.
	require.Equal(t, 422, e.post(raw, "reply", map[string]any{"comment": " "}).Code)

	for _, rec := range []*httptest.ResponseRecorder{
		e.post(raw, "reply", map[string]any{"comment": "keenam"}),
		e.post(raw, "reject", map[string]any{"confirmation_id": uuid.New(), "comment": "tolak"}),
	} {
		assert.Equal(t, 429, rec.Code)
		assert.Equal(t, "rate_limited", errCode(t, rec))
		assert.Equal(t, "no-referrer", rec.Header().Get("Referrer-Policy"))
	}
	assert.Equal(t, 5, e.count(`SELECT count(*) FROM comments WHERE item_id=$1`, d.ID))
	assert.Equal(t, 200, e.get(raw).Code, "reading the page is not limited per link")
	assert.Equal(t, 200, e.post(otherRaw, "reply", map[string]any{"comment": "link lain"}).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE item_id=$1`, other.ID))
}

// After the requester changes, the new requester's page shows no comment,
// name or text of the previous requester.
func TestThreadScopedToCurrentRequester(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Laporan","requester_name":"Sari","requester_email":"sari@kantor.id"}`)
	devReply := func(text string) {
		body := fmt.Sprintf(`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":%q}]}]},"to_requester":true}`, text)
		rec := e.do("POST", "/api/items/"+it.ID.String()+"/comments", body, e.c)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	devReply("Pesan pertama")
	sariRaw := e.lastToken(it.ID)
	require.Equal(t, 200, e.post(sariRaw, "reply", map[string]any{"comment": "Balasan rahasia Sari"}).Code)

	rec := e.do("PATCH", "/api/items/"+it.ID.String(), `{"requester_name":"Budi","requester_email":"BUDI@kantor.id"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	devReply("Pesan kedua")
	budiRaw := e.lastToken(it.ID)
	require.NotEqual(t, sariRaw, budiRaw)
	require.Equal(t, 200, e.post(budiRaw, "reply", map[string]any{"comment": "Balasan Budi"}).Code)

	rec = e.get(budiRaw)
	body := rec.Body.String()
	assert.NotContains(t, body, "Sari")
	v := decodeView(t, rec)
	var got []string
	for _, c := range v.Thread {
		got = append(got, c.Kind+"|"+c.AuthorName+"|"+c.BodyText)
	}
	assert.Equal(t, []string{
		"member|Tim developer|Pesan pertama", // sent to Sari; no recipient column: accepted
		"member|Tim developer|Pesan kedua",
		"requester|Budi|Balasan Budi",
	}, got)
	assert.Equal(t, 404, e.get(sariRaw).Code)
}

// The public routes never read X-Client-Mutation-Id: any value, however long,
// leaves status and body untouched.
func TestRequesterIgnoresMutationIDHeader(t *testing.T) {
	e := newEnv(t)
	d, raw, cid := e.awaiting("")
	long := strings.Repeat("a", 200)
	send := func(action string, body map[string]any, withHeader bool) *httptest.ResponseRecorder {
		b, err := json.Marshal(body)
		require.NoError(t, err)
		req := httptest.NewRequest(http.MethodPost, "/api/r/"+raw+"/"+action, strings.NewReader(string(b)))
		req.RemoteAddr = e.ip + ":40000"
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Content-Type", "application/json")
		if withHeader {
			req.Header.Set("X-Client-Mutation-Id", long)
		}
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		return rec
	}

	// Stale confirmation id: a transaction runs and yields the same 409 either way.
	stale := map[string]any{"confirmation_id": uuid.Must(uuid.NewV7()).String(), "comment": "x"}
	without := send("reject", stale, false)
	with := send("reject", stale, true)
	assert.Equal(t, without.Code, with.Code)
	assert.Equal(t, without.Body.String(), with.Body.String())
	assert.NotEqual(t, 422, with.Code)
	assert.NotContains(t, with.Body.String(), "invalid_mutation_id")

	// The real action succeeds with the long header.
	rec := send("reject", map[string]any{"confirmation_id": cid, "comment": "Belum sesuai"}, true)
	assert.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE item_id=$1 AND kind='requester'`, d.ID))
}

// Ruling F21: the public page never shows attachments, even when the task
// has some (spec §5.6): the key set stays as it was and the body does not
// mention them.
func TestRequesterViewHasNoAttachmentKeys(t *testing.T) {
	e := newEnv(t)
	d, raw, _ := e.awaiting("")
	e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key, thumb_key, width, height)
		VALUES ($1, $2, $3, $4, 'rahasia-internal.png', 'image/png', 1, sha256('x'), repeat('a',64), repeat('b',64), 10, 10)`,
		uuid.Must(uuid.NewV7()), e.pid, d.ID, e.uid)
	rec := e.get(raw)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var keys map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &keys))
	got := make([]string, 0, len(keys))
	for k := range keys {
		got = append(got, k)
	}
	assert.ElementsMatch(t, []string{"app_name", "key", "title", "status_category", "note", "confirmation", "thread", "can_reply"}, got)
	assert.NotContains(t, strings.ToLower(rec.Body.String()), "attachment")
	assert.NotContains(t, rec.Body.String(), "rahasia-internal")
}
