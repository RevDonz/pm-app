package notify_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/notify"
	"pmapp/internal/rank"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type published struct {
	user uuid.UUID
	msg  any
}

type fakePub struct {
	mu   sync.Mutex
	msgs []published
}

func (f *fakePub) PublishUser(u uuid.UUID, m any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.msgs = append(f.msgs, published{u, m})
}

func (f *fakePub) to(u uuid.UUID) []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []map[string]any
	for _, m := range f.msgs {
		if m.user != u {
			continue
		}
		b, _ := json.Marshal(m.msg)
		var v map[string]any
		_ = json.Unmarshal(b, &v)
		out = append(out, v)
	}
	return out
}

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	svc  *notify.Service
	pub  *fakePub
	adm  *http.Cookie
	admN uuid.UUID
	p    project
}

type project struct {
	ID  uuid.UUID `json:"id"`
	Key string    `json:"key"`
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	pub := &fakePub{}
	r := mail.NewRenderer("pm-app", baseURL)
	svc := notify.New(pub, r, baseURL)
	e := &env{t: t, pool: pool, pub: pub, svc: svc}
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Mail: r, Notify: svc,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	e.admN = e.user("adm@x.test", "Admin", "admin")
	e.adm = e.login("adm@x.test")
	e.p = e.project("BIL", false)
	return e
}

func (e *env) user(email, name, role string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: "rahasia123", Role: role})
		return err
	}))
	return id
}

func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) login(email string) *http.Cookie {
	e.t.Helper()
	rec := e.do("POST", "/api/auth/login", `{"email":"`+email+`","password":"rahasia123"}`, nil)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.t.Fatal("no cookie")
	return nil
}

func (e *env) project(key string, private bool) project {
	e.t.Helper()
	body, _ := json.Marshal(map[string]any{"name": "P " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", string(body), e.adm)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p project
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

func (e *env) item(p project, extra string) items.DTO {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items", `{"title":"Task`+extra+`}`, e.adm)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

// create runs svc.Create in its own tx.
func (e *env) create(in notify.Input) error {
	return db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return e.svc.Create(ctx, tx, in)
	})
}

func (e *env) list(c *http.Cookie, query string) []map[string]any {
	e.t.Helper()
	rec := e.do("GET", "/api/notifications"+query, "", c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var b struct{ Notifications []map[string]any }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &b))
	return b.Notifications
}

func (e *env) unread(c *http.Cookie) int {
	e.t.Helper()
	rec := e.do("GET", "/api/notifications/unread-count", "", c)
	require.Equal(e.t, 200, rec.Code)
	var b struct {
		UnreadCount int `json:"unread_count"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &b))
	return b.UnreadCount
}

func TestEmailNotificationRespectsPreference(t *testing.T) {
	e := newEnv(t)
	on := e.user("on@x.test", "On", "member")
	off := e.user("off@x.test", "Off", "member")
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET email_notify_kinds='{}', email_notifications=false WHERE id=$1`, off)
	require.NoError(t, err)
	it := e.item(e.p, `"`)

	require.NoError(t, e.create(notify.Input{
		UserIDs: []uuid.UUID{on, off, on}, ItemID: it.ID, Kind: notify.KindMentioned,
		Actor: items.Actor{UserID: &e.admN, Label: "Andi", Kind: "member"}, Excerpt: "cek ini",
	}))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, on), "duplicates collapse")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, off), "in-app regardless of the email preference")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE to_email='on@x.test' AND kind='notification'`))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE to_email='off@x.test'`))

	var subject, text string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT subject, text FROM email_outbox WHERE to_email='on@x.test'`).Scan(&subject, &text))
	assert.Equal(t, "[BIL-1] Andi menyebut Anda di BIL-1", subject)
	assert.Contains(t, text, "cek ini")
	assert.Contains(t, text, baseURL+"/p/BIL?item=BIL-1")

	// Deactivated users get nothing at all.
	_, err = e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now() WHERE id=$1`, on)
	require.NoError(t, err)
	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{on}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "Andi"}}))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, on))
}

func TestEmailOnlyForEnabledKinds(t *testing.T) {
	e := newEnv(t)
	u := e.user("k@x.test", "K", "member")
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET email_notify_kinds='{assigned}' WHERE id=$1`, u)
	require.NoError(t, err)
	it := e.item(e.p, `"`)
	actor := items.Actor{UserID: &e.admN, Label: "Andi", Kind: "member"}

	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{u}, ItemID: it.ID, Kind: notify.KindAssigned, Actor: actor}))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE to_email='k@x.test' AND kind='notification'`))

	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{u}, ItemID: it.ID, Kind: notify.KindCommented, Actor: actor}))
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, u), "in-app row regardless of kind")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE to_email='k@x.test' AND kind='notification'`), "no email for a disabled kind")
}

func TestMarkAllRead(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	actor := items.Actor{UserID: &e.admN, Label: "Admin", Kind: "member"}
	for i := 0; i < 3; i++ {
		require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob, e.admN}, ItemID: it.ID, Kind: notify.KindCommented, Actor: actor}))
	}
	assert.Equal(t, 3, e.unread(bobC))
	got := e.list(bobC, "?unread=true")
	require.Len(t, got, 3)

	// An id that belongs to someone else is ignored; own ids are marked.
	var foreign uuid.UUID
	admNotif := e.create(notify.Input{UserIDs: []uuid.UUID{e.admN}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "Bob"}})
	require.NoError(t, admNotif)
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM notifications WHERE user_id=$1`, e.admN).Scan(&foreign))
	first := got[0]["id"].(string)
	rec := e.do("POST", "/api/notifications/read", fmt.Sprintf(`{"ids":["%s","%s"]}`, first, foreign), bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"unread_count":2}`, rec.Body.String())
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE id=$1 AND read_at IS NULL`, foreign), "foreign row untouched")

	rec = e.do("POST", "/api/notifications/read", `{"all":true}`, bobC)
	assert.JSONEq(t, `{"unread_count":0}`, rec.Body.String())
	assert.Empty(t, e.list(bobC, "?unread=true"))
	assert.Len(t, e.list(bobC, ""), 3)
	assert.Equal(t, 1, e.unread(e.adm), "the other user's rows are not marked by all")
}

func TestPrivateProjectNotificationsOnlyToMembers(t *testing.T) {
	e := newEnv(t)
	member := e.user("mem@x.test", "Mem", "member")
	outsider := e.user("out@x.test", "Out", "member")
	priv := e.project("SEC", true)
	rec := e.do("POST", "/api/projects/"+priv.ID.String()+"/members", fmt.Sprintf(`{"user_id":"%s"}`, member), e.adm)
	require.Less(t, rec.Code, 300, rec.Body.String())
	memC, outC := e.login("mem@x.test"), e.login("out@x.test")
	it := e.item(priv, `"`)

	require.NoError(t, e.create(notify.Input{
		UserIDs: []uuid.UUID{member, outsider}, ItemID: it.ID, Kind: notify.KindAssigned, Actor: items.Actor{UserID: &e.admN, Label: "Admin"},
	}))
	assert.Len(t, e.list(memC, ""), 1)
	assert.Empty(t, e.list(outC, ""))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, outsider))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE to_email='out@x.test'`))
	assert.Empty(t, e.pub.to(outsider))
	assert.Len(t, e.pub.to(member), 1)

	// Removing the member hides the row from the list and the unread count.
	require.Equal(t, 1, e.unread(memC))
	rec = e.do("DELETE", "/api/projects/"+priv.ID.String()+"/members/"+member.String(), "", e.adm)
	require.Less(t, rec.Code, 300, rec.Body.String())
	assert.Empty(t, e.list(memC, ""))
	assert.Equal(t, 0, e.unread(memC))
}

func TestNotificationNotPublishedOnRollback(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	it := e.item(e.p, `"`)
	in := notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindAssigned, Actor: items.Actor{UserID: &e.admN, Label: "Admin"}}

	boom := errors.New("boom")
	err := db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		if err := e.svc.Create(ctx, tx, in); err != nil {
			return err
		}
		return boom
	})
	require.ErrorIs(t, err, boom)
	assert.Empty(t, e.pub.to(bob), "nothing is pushed from a rolled-back tx")
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM notifications`))

	require.NoError(t, e.create(in))
	frames := e.pub.to(bob)
	require.Len(t, frames, 1)
	assert.Equal(t, "notification", frames[0]["type"])
	n := frames[0]["notification"].(map[string]any)
	assert.Equal(t, "BIL-1", n["item_key"])
	assert.Equal(t, "Task", n["item_title"])
	assert.Equal(t, "BIL", n["project_key"])
	assert.Equal(t, "assigned", n["kind"])
	assert.Equal(t, "Admin", n["actor_label"])
	assert.Nil(t, n["read_at"])
	assert.Equal(t, it.ID.String(), n["item_id"])
	assert.NotEmpty(t, n["id"])
	assert.NotEmpty(t, n["created_at"])
	assert.Contains(t, n, "data")
}

func TestStatusChangedNotifiesFollowersNotReorder(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	it := e.item(e.p, `","assignee_ids":["`+bob.String()+`"]`)
	st := func(cat string) uuid.UUID {
		s, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: e.p.ID, Category: cat})
		require.NoError(t, err)
		return s.ID
	}
	move := func(to uuid.UUID, sortKey string) {
		rec := e.do("POST", "/api/items/"+it.ID.String()+"/move", fmt.Sprintf(`{"status_id":"%s","sort_key":%q}`, to, sortKey), e.adm)
		require.Equal(t, 200, rec.Code, rec.Body.String())
	}
	started := st("started")
	move(started, "")
	var from, to, kind string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT kind, data->>'from', data->>'to' FROM notifications WHERE user_id=$1 AND kind='status_changed'`, bob).Scan(&kind, &from, &to))
	assert.Equal(t, "In Progress", to)
	assert.NotEmpty(t, from)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1 AND kind='status_changed'`, e.admN), "the actor is excluded")

	// Same column, new position: no notification.
	var key string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT sort_key FROM work_items WHERE id=$1`, it.ID).Scan(&key))
	next, err := rank.After(key)
	require.NoError(t, err)
	move(started, next)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1 AND kind='status_changed'`, bob))
}

func TestAssignedNotificationViaHook(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	assert.Empty(t, e.list(bobC, ""))

	rec := e.do("PATCH", "/api/items/"+it.ID.String(), fmt.Sprintf(`{"assignee_ids":["%s"]}`, bob), e.adm)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	got := e.list(bobC, "")
	require.Len(t, got, 1)
	assert.Equal(t, "assigned", got[0]["kind"])
	assert.Equal(t, "Admin", got[0]["actor_label"])
	assert.Len(t, e.pub.to(bob), 1)
	// Created with an assignee: also notified, and the creator is not.
	e.item(e.p, `","assignee_ids":["`+bob.String()+`"]`)
	assert.Len(t, e.list(bobC, ""), 2)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, e.admN))
}

func TestDeletedItemHidesNotifications(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "X"}}))
	require.Equal(t, 1, e.unread(bobC))

	rec := e.do("DELETE", "/api/items/"+it.ID.String(), "", e.adm)
	require.Equal(t, 204, rec.Code)
	assert.Empty(t, e.list(bobC, ""))
	assert.Equal(t, 0, e.unread(bobC))
	// A deleted item gets no new notifications.
	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "X"}}))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1`, bob))
}

func TestListLimitAndBefore(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	for i := 0; i < 3; i++ {
		require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "X"}}))
		time.Sleep(5 * time.Millisecond)
	}
	all := e.list(bobC, "")
	require.Len(t, all, 3)
	assert.Len(t, e.list(bobC, "?limit=2"), 2)
	assert.Len(t, e.list(bobC, "?limit=1000"), 3, "limit is clamped to 100")

	newest := all[0]["created_at"].(string)
	older := e.list(bobC, "?before="+url.QueryEscape(newest))
	assert.Len(t, older, 2)

	for _, q := range []string{"?before=kemarin", "?limit=0", "?limit=abc"} {
		rec := e.do("GET", "/api/notifications"+q, "", bobC)
		assert.Equal(t, 422, rec.Code, q)
	}
	assert.Equal(t, 401, e.do("GET", "/api/notifications", "", nil).Code)
}

func TestListCursorPaginatesTiesByID(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	for i := 0; i < 3; i++ {
		require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "X"}}))
	}
	_, err := e.pool.Exec(context.Background(), `UPDATE notifications SET created_at = '2026-01-02T03:04:05.123456Z' WHERE user_id = $1`, bob)
	require.NoError(t, err)

	page := func(q string) ([]map[string]any, *string) {
		rec := e.do("GET", "/api/notifications"+q, "", bobC)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var b struct {
			Notifications []map[string]any `json:"notifications"`
			NextCursor    *string          `json:"next_cursor"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
		return b.Notifications, b.NextCursor
	}
	p1, c1 := page("?limit=2")
	require.Len(t, p1, 2)
	require.NotNil(t, c1)
	p2, c2 := page("?limit=2&cursor=" + url.QueryEscape(*c1))
	require.Len(t, p2, 1)
	assert.Nil(t, c2, "short page ends the list")
	seen := map[any]bool{}
	for _, n := range append(p1, p2...) {
		assert.False(t, seen[n["id"]], "no repeats")
		seen[n["id"]] = true
	}
	assert.Len(t, seen, 3)

	for _, bad := range []string{"kemarin", "2026-01-02T03:04:05Z", "2026-01-02T03:04:05Z,bukan-uuid", ",", "x,y,z"} {
		rec := e.do("GET", "/api/notifications?cursor="+url.QueryEscape(bad), "", bobC)
		assert.Equal(t, 422, rec.Code, bad)
		assert.Contains(t, rec.Body.String(), "invalid_cursor", bad)
		assert.Contains(t, rec.Body.String(), "cursor tidak valid", bad)
	}
}

func TestListBeforeStillAccepted(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	for i := 0; i < 2; i++ {
		require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "X"}}))
		time.Sleep(5 * time.Millisecond)
	}
	all := e.list(bobC, "")
	require.Len(t, all, 2)
	assert.Len(t, e.list(bobC, "?before="+url.QueryEscape(all[0]["created_at"].(string))), 1)
}

// pageNotification inserts a page in p and an unread page_mentioned
// notification of it for user (no page service yet: plain SQL, as 0027 allows).
func (e *env) pageNotification(p project, user uuid.UUID, title string) (pageID, notifID uuid.UUID) {
	e.t.Helper()
	pageID, notifID = uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `INSERT INTO pages (id, project_id, title, sort_key, created_by) VALUES ($1, $2, $3, 'a0', $4)`, pageID, p.ID, title, e.admN)
	require.NoError(e.t, err)
	_, err = e.pool.Exec(ctx, `INSERT INTO notifications (id, user_id, page_id, kind, actor_user_id, actor_label) VALUES ($1, $2, $3, $4, $5, 'Admin')`,
		notifID, user, pageID, notify.KindPageMentioned, e.admN)
	require.NoError(e.t, err)
	return pageID, notifID
}

func TestPageNotificationListed(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	pageID, notifID := e.pageNotification(e.p, bob, "Rapat <Mingguan>")

	got := e.list(bobC, "")
	require.Len(t, got, 1)
	n := got[0]
	assert.Equal(t, notifID.String(), n["id"])
	assert.Equal(t, "page", n["target"])
	assert.Equal(t, "", n["item_id"], "never null: a Fase 2 bundle must not crash")
	assert.Equal(t, "", n["item_key"])
	assert.Equal(t, "", n["item_title"])
	assert.Equal(t, pageID.String(), n["page_id"])
	assert.Equal(t, "Rapat <Mingguan>", n["page_title"], "raw title; the client escapes")
	assert.Equal(t, "BIL", n["project_key"])
	assert.Equal(t, notify.KindPageMentioned, n["kind"])
	assert.Equal(t, 1, e.unread(bobC))
}

func TestItemNotificationShape(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindAssigned, Actor: items.Actor{UserID: &e.admN, Label: "Admin"}}))

	frames := e.pub.to(bob)
	require.Len(t, frames, 1)
	live := frames[0]["notification"].(map[string]any)
	got := e.list(bobC, "")
	require.Len(t, got, 1)
	for name, n := range map[string]map[string]any{"list": got[0], "frame": live} {
		// The Fase 2 keys, with the same JSON types.
		assert.IsType(t, "", n["id"], name)
		assert.Equal(t, it.ID.String(), n["item_id"], name)
		assert.Equal(t, "BIL-1", n["item_key"], name)
		assert.Equal(t, "Task", n["item_title"], name)
		assert.Equal(t, "BIL", n["project_key"], name)
		assert.Equal(t, notify.KindAssigned, n["kind"], name)
		assert.Equal(t, "Admin", n["actor_label"], name)
		assert.IsType(t, "", n["created_at"], name)
		for _, k := range []string{"data", "read_at", "excerpt"} {
			_, ok := n[k]
			assert.True(t, ok, "%s: key %s", name, k)
		}
		// Plus the generic target.
		assert.Equal(t, "item", n["target"], name)
		assert.Equal(t, "", n["page_id"], name)
		assert.Equal(t, "", n["page_title"], name)
	}
}

func TestPageNotificationHidden(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	pageID, _ := e.pageNotification(e.p, bob, "Akan dihapus")
	require.Len(t, e.list(bobC, ""), 1)
	_, err := e.pool.Exec(context.Background(), `UPDATE pages SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, pageID, e.admN)
	require.NoError(t, err)
	assert.Empty(t, e.list(bobC, ""))
	assert.Equal(t, 0, e.unread(bobC))

	// A private project bob is not a member of hides its page notifications.
	priv := e.project("SEC", true)
	e.pageNotification(priv, bob, "Rahasia")
	assert.Empty(t, e.list(bobC, ""))
	assert.Equal(t, 0, e.unread(bobC))
}

func TestUnreadCountEqualsListedUnread(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	actor := items.Actor{UserID: &e.admN, Label: "Admin"}
	live, gone := e.item(e.p, `"`), e.item(e.p, ` 2"`)
	for _, it := range []items.DTO{live, gone} {
		require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: actor}))
	}
	e.pageNotification(e.p, bob, "Hidup")
	deadPage, _ := e.pageNotification(e.p, bob, "Mati")
	_, readNotif := e.pageNotification(e.p, bob, "Sudah dibaca")
	priv := e.project("SEC", true)
	e.pageNotification(priv, bob, "Tersembunyi")
	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `UPDATE pages SET deleted_at = now() WHERE id = $1`, deadPage)
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, `UPDATE notifications SET read_at = now() WHERE id = $1`, readNotif)
	require.NoError(t, err)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+gone.ID.String(), "", e.adm).Code)

	unread := e.list(bobC, "?unread=true")
	assert.Len(t, unread, 2, "one live item, one live page")
	assert.Equal(t, len(unread), e.unread(bobC))
	assert.Len(t, e.list(bobC, ""), 3)
}

func TestMarkAllReadIncludesPages(t *testing.T) {
	e := newEnv(t)
	bob := e.user("bob@x.test", "Bob", "member")
	bobC := e.login("bob@x.test")
	it := e.item(e.p, `"`)
	require.NoError(t, e.create(notify.Input{UserIDs: []uuid.UUID{bob}, ItemID: it.ID, Kind: notify.KindCommented, Actor: items.Actor{Label: "X"}}))
	e.pageNotification(e.p, bob, "Halaman")
	require.Equal(t, 2, e.unread(bobC))
	rec := e.do("POST", "/api/notifications/read", `{"all":true}`, bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"unread_count":0}`, rec.Body.String())
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL`, bob))
}

func TestEmailPreferenceKind(t *testing.T) {
	assert.Equal(t, notify.KindMentioned, notify.EmailPreferenceKind(notify.KindPageMentioned))
	for _, k := range []string{notify.KindAssigned, notify.KindMentioned, notify.KindCommented, notify.KindRequesterReplied, notify.KindStatusChanged} {
		assert.Equal(t, k, notify.EmailPreferenceKind(k))
	}
}
