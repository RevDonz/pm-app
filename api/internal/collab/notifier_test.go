package collab_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/collab"
	"pmapp/internal/events"
	"pmapp/internal/members"
	"pmapp/internal/pages"
)

var (
	_ events.Publisher         = (*collab.Notifier)(nil)
	_ members.Disconnector     = collab.Fanout(nil)
	_ auth.SessionDisconnector = collab.Fanout(nil)
)

const secret = "rahasia-api-ke-collab-0123456789abcdef"

type call struct {
	Method, Path, Auth, Type string
	Body                     map[string]any
	At                       time.Time
}

// fakeCollab answers like collab/src/internal.ts: 202 to a recheck, 200 to
// the others. hold (may be nil) runs before the answer.
type fakeCollab struct {
	*httptest.Server
	mu    sync.Mutex
	calls []call
}

func newFakeCollab(t *testing.T, hold func(call, *http.Request)) *fakeCollab {
	t.Helper()
	f := &fakeCollab{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := call{Method: r.Method, Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Type: r.Header.Get("Content-Type"), At: time.Now()}
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &c.Body)
		f.mu.Lock()
		f.calls = append(f.calls, c)
		f.mu.Unlock()
		if hold != nil {
			hold(c, r)
		}
		if r.URL.Path == "/internal/recheck" {
			w.WriteHeader(http.StatusAccepted)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeCollab) got() []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]call(nil), f.calls...)
}

// rechecks counts the recheck calls for a project.
func (f *fakeCollab) rechecks(project uuid.UUID) (out []call) {
	for _, c := range f.got() {
		if c.Path == "/internal/recheck" && c.Body["project_id"] == project.String() {
			out = append(out, c)
		}
	}
	return out
}

// run starts a notifier for the fake and stops it at the end of the test.
func run(t *testing.T, url string, o collab.NotifierOptions) *collab.Notifier {
	t.Helper()
	n := collab.NewNotifier(url, []byte(secret), o)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); n.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("Run did not return after its context ended")
		}
	})
	return n
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func captureLog(t *testing.T) *syncBuffer {
	t.Helper()
	buf, old := &syncBuffer{}, slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return buf
}

func TestNotifierRecheckOnMembershipAndProjectUpdate(t *testing.T) {
	for _, typ := range []string{events.ProjectMembersChanged, events.ProjectUpdated} {
		f := newFakeCollab(t, nil)
		n := run(t, f.URL, collab.NotifierOptions{})
		p := uuid.New()
		n.PublishProject(p, events.Event{Type: typ, ProjectID: p, Payload: json.RawMessage(`{"name":"rahasia"}`)})
		require.Eventually(t, func() bool { return len(f.got()) == 1 }, time.Second, 5*time.Millisecond, typ)
		c := f.got()[0]
		assert.Equal(t, "POST", c.Method)
		assert.Equal(t, "/internal/recheck", c.Path)
		assert.Equal(t, "Bearer "+secret, c.Auth)
		assert.Equal(t, "application/json", c.Type)
		assert.Equal(t, map[string]any{"project_id": p.String()}, c.Body)
	}
}

func TestNotifierEvictOnPageDeleted(t *testing.T) {
	f := newFakeCollab(t, nil)
	n := run(t, f.URL, collab.NotifierOptions{})
	p, page, sub, actor := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	n.PublishProject(p, events.Event{Type: events.PageDeleted, ProjectID: p, EntityID: page, ActorUserID: &actor})
	n.PublishProject(p, events.Event{Type: events.PageDeleted, ProjectID: p, EntityID: sub})
	require.Eventually(t, func() bool { return len(f.got()) == 2 }, time.Second, 5*time.Millisecond)
	got := f.got()
	assert.Equal(t, "/internal/evict", got[0].Path)
	assert.Equal(t, "Bearer "+secret, got[0].Auth)
	assert.Equal(t, map[string]any{"page_id": page.String(), "actor_user_id": actor.String()}, got[0].Body)
	assert.Equal(t, map[string]any{"page_id": sub.String(), "actor_user_id": ""}, got[1].Body, "no actor: empty, which collab accepts")
}

func TestNotifierDisconnect(t *testing.T) {
	f := newFakeCollab(t, nil)
	n := run(t, f.URL, collab.NotifierOptions{})
	u, s := uuid.New(), uuid.New()
	n.DisconnectUser(u)
	n.DisconnectSession(s)
	require.Eventually(t, func() bool { return len(f.got()) == 2 }, time.Second, 5*time.Millisecond)
	got := f.got()
	assert.Equal(t, "/internal/disconnect", got[0].Path)
	assert.Equal(t, map[string]any{"user_id": u.String()}, got[0].Body, "exactly one key, or collab answers 400")
	assert.Equal(t, "/internal/disconnect", got[1].Path)
	assert.Equal(t, map[string]any{"session_id": s.String()}, got[1].Body)
}

func TestNotifierIgnoresOtherEvents(t *testing.T) {
	f := newFakeCollab(t, nil)
	n := run(t, f.URL, collab.NotifierOptions{})
	p := uuid.New()
	for _, typ := range []string{events.ItemUpdated, events.PageUpdated, events.PageCreated, events.PageRestored, events.ProjectResync} {
		n.PublishProject(p, events.Event{Type: typ, ProjectID: p, EntityID: uuid.New()})
	}
	n.PublishUser(uuid.New(), events.Event{Type: events.PageDeleted, EntityID: uuid.New()})
	n.DisconnectSession(uuid.New()) // arrives after whatever the others sent
	require.Eventually(t, func() bool { return len(f.got()) >= 1 }, time.Second, 5*time.Millisecond)
	got := f.got()
	require.Len(t, got, 1)
	assert.Equal(t, "/internal/disconnect", got[0].Path)
}

// hang keeps every request open until the client gives up, and reports how
// long that took.
func hang(ended chan<- time.Duration) func(call, *http.Request) {
	return func(_ call, r *http.Request) {
		start := time.Now()
		<-r.Context().Done()
		select {
		case ended <- time.Since(start):
		default:
		}
	}
}

// A collab that accepts connections and never answers must not hold up the
// dispatcher, a logout or a commit. The one request of the sender lasts an
// hour here, so a call that waited for it would never return.
func TestNotifierNeverBlocks(t *testing.T) {
	logs := captureLog(t)
	f := newFakeCollab(t, hang(nil))
	n := run(t, f.URL, collab.NotifierOptions{QueueSize: 8, Timeout: time.Hour})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 2000; i++ {
			n.PublishProject(uuid.New(), events.Event{Type: events.ProjectUpdated})
			n.PublishProject(uuid.New(), events.Event{Type: events.PageDeleted, EntityID: uuid.New()})
			n.DisconnectUser(uuid.New())
			n.DisconnectSession(uuid.New())
		}
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a call waited for collab")
	}
	assert.Contains(t, logs.String(), "collab: queue full")
	assert.LessOrEqual(t, strings.Count(logs.String(), "\n"), 5, "a flood is not a flood of log lines")
}

// One hung request is given up after 3 s; then the queue moves on, and what
// was dropped meanwhile is counted.
func TestNotifierGivesUpAfterThreeSeconds(t *testing.T) {
	logs := captureLog(t)
	ended := make(chan time.Duration, 1)
	f := newFakeCollab(t, hang(ended))
	n := run(t, f.URL, collab.NotifierOptions{QueueSize: 8})
	user := uuid.New()
	n.DisconnectUser(user)
	for i := 0; i < 20; i++ {
		n.PublishProject(uuid.New(), events.Event{Type: events.ProjectUpdated})
	}
	select {
	case d := <-ended:
		assert.GreaterOrEqual(t, d, 2500*time.Millisecond)
	case <-time.After(15 * time.Second):
		t.Fatal("the request was never given up")
	}
	require.Eventually(t, func() bool { return len(f.got()) >= 2 && strings.Contains(logs.String(), "dropped=") }, 10*time.Second, 10*time.Millisecond)
	assert.Contains(t, logs.String(), "collab: push failed")
	assert.NotContains(t, logs.String(), user.String())
	assert.NotContains(t, logs.String(), secret)
}

// Somebody who logged out, or a deleted page, does not wait behind a full
// queue of re-checks, nor is it dropped because of them.
func TestNotifierUrgentPushesGoFirst(t *testing.T) {
	release := make(chan struct{})
	var once sync.Once
	f := newFakeCollab(t, func(call, *http.Request) { once.Do(func() { <-release }) })
	n := run(t, f.URL, collab.NotifierOptions{QueueSize: 8})
	n.PublishProject(uuid.New(), events.Event{Type: events.ProjectUpdated})
	require.Eventually(t, func() bool { return len(f.got()) == 1 }, 5*time.Second, 2*time.Millisecond)
	for i := 0; i < 50; i++ { // more than fit
		n.PublishProject(uuid.New(), events.Event{Type: events.ProjectUpdated})
	}
	s, page, u := uuid.New(), uuid.New(), uuid.New()
	n.DisconnectSession(s)
	n.PublishProject(uuid.New(), events.Event{Type: events.PageDeleted, EntityID: page})
	n.DisconnectUser(u)
	close(release)
	require.Eventually(t, func() bool { return len(f.got()) == 1+3+8 }, 5*time.Second, 2*time.Millisecond)
	got := f.got()
	assert.Equal(t, s.String(), got[1].Body["session_id"])
	assert.Equal(t, page.String(), got[2].Body["page_id"])
	assert.Equal(t, u.String(), got[3].Body["user_id"])
	for _, c := range got[4:] {
		assert.Equal(t, "/internal/recheck", c.Path)
	}
}

// Deleting the largest possible page tree queues an eviction per page; a
// logout right after it is not dropped.
func TestNotifierUrgentQueueHoldsAWholeProject(t *testing.T) {
	logs := captureLog(t)
	f := newFakeCollab(t, hang(nil))
	n := run(t, f.URL, collab.NotifierOptions{Timeout: time.Hour})
	for i := 0; i < pages.MaxPagesPerProject; i++ {
		n.PublishProject(uuid.New(), events.Event{Type: events.PageDeleted, EntityID: uuid.New()})
	}
	n.DisconnectSession(uuid.New())
	assert.Empty(t, logs.String())
}

// Stopping the api aborts the request that is on its way: that is no failure
// of collab's to warn about.
func TestNotifierShutdownIsQuiet(t *testing.T) {
	logs := captureLog(t)
	f := newFakeCollab(t, hang(nil))
	n := collab.NewNotifier(f.URL, []byte(secret), collab.NotifierOptions{})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); n.Run(ctx) }()
	n.DisconnectUser(uuid.New())
	require.Eventually(t, func() bool { return len(f.got()) == 1 }, 5*time.Second, 2*time.Millisecond)
	cancel()
	<-done
	assert.Empty(t, logs.String())
}

// A bulk change of one project costs collab a few re-checks, not one per
// event, and the last change always gets one that starts after it.
func TestNotifierCoalescesRechecks(t *testing.T) {
	f := newFakeCollab(t, nil)
	n := run(t, f.URL, collab.NotifierOptions{QueueSize: 4})
	bulk, other := uuid.New(), uuid.New()
	start := time.Now()
	for i := 0; i < 100; i++ {
		n.PublishProject(bulk, events.Event{Type: events.ProjectMembersChanged})
		time.Sleep(3 * time.Millisecond)
	}
	last := time.Now()
	n.PublishProject(bulk, events.Event{Type: events.ProjectMembersChanged})
	n.PublishProject(other, events.Event{Type: events.ProjectMembersChanged})
	require.Eventually(t, func() bool { return len(f.rechecks(other)) == 1 }, 300*time.Millisecond, 2*time.Millisecond,
		"another project does not wait for the busy one")
	require.Eventually(t, func() bool {
		r := f.rechecks(bulk)
		return r[len(r)-1].At.After(last)
	}, 2*time.Second, 5*time.Millisecond, "the last change is re-checked")
	calls := f.rechecks(bulk)
	assert.LessOrEqual(t, len(calls), 2+int(time.Since(start)/(500*time.Millisecond)))
	assert.Less(t, calls[0].At.Sub(start), 300*time.Millisecond, "the first one does not wait")
	before := len(f.rechecks(bulk))
	n.PublishProject(bulk, events.Event{Type: events.ProjectMembersChanged})
	require.Eventually(t, func() bool { return len(f.rechecks(bulk)) == before+1 }, 2*time.Second, 5*time.Millisecond, "and later ones too")
}

// While a re-check is on its way, a further change needs another one: collab
// may have read the memberships already.
func TestNotifierRecheckDuringRecheck(t *testing.T) {
	release := make(chan struct{})
	var once sync.Once
	f := newFakeCollab(t, func(call, *http.Request) { once.Do(func() { <-release }) })
	n := run(t, f.URL, collab.NotifierOptions{})
	p := uuid.New()
	n.PublishProject(p, events.Event{Type: events.ProjectUpdated})
	require.Eventually(t, func() bool { return len(f.rechecks(p)) == 1 }, time.Second, 2*time.Millisecond)
	n.PublishProject(p, events.Event{Type: events.ProjectUpdated})
	n.PublishProject(p, events.Event{Type: events.ProjectUpdated})
	close(release)
	require.Eventually(t, func() bool { return len(f.rechecks(p)) == 2 }, 2*time.Second, 2*time.Millisecond)
	time.Sleep(700 * time.Millisecond)
	assert.Len(t, f.rechecks(p), 2)
}

// A refusal or an unreachable collab is logged and the next push goes out.
func TestNotifierFailuresAreLogged(t *testing.T) {
	logs := captureLog(t)
	f := newFakeCollab(t, nil)
	f.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1:1/", http.StatusTemporaryRedirect)
	})
	n := run(t, f.URL, collab.NotifierOptions{})
	s := uuid.New()
	n.DisconnectSession(s)
	require.Eventually(t, func() bool { return strings.Contains(logs.String(), "status=307") }, time.Second, 5*time.Millisecond,
		"a redirect is not followed: the secret goes to collab only")
	f.Close()
	n.DisconnectSession(s)
	require.Eventually(t, func() bool { return strings.Count(logs.String(), "collab: push failed") == 2 }, 4*time.Second, 5*time.Millisecond)
	assert.Contains(t, logs.String(), "path=/internal/disconnect")
	assert.NotContains(t, logs.String(), s.String())
	assert.NotContains(t, logs.String(), secret)
}

func TestNotifierOff(t *testing.T) {
	f := newFakeCollab(t, nil)
	n := run(t, f.URL, collab.NotifierOptions{Off: true})
	p := uuid.New()
	n.PublishProject(p, events.Event{Type: events.ProjectUpdated})
	n.PublishProject(p, events.Event{Type: events.PageDeleted, EntityID: uuid.New()})
	n.DisconnectUser(uuid.New())
	n.DisconnectSession(uuid.New())
	time.Sleep(200 * time.Millisecond)
	assert.Empty(t, f.got())
}

type fakeDisc struct{ users, sessions []uuid.UUID }

func (f *fakeDisc) DisconnectUser(id uuid.UUID)    { f.users = append(f.users, id) }
func (f *fakeDisc) DisconnectSession(id uuid.UUID) { f.sessions = append(f.sessions, id) }

func TestFanoutReachesEveryMember(t *testing.T) {
	a, b := &fakeDisc{}, &fakeDisc{}
	fan := collab.Fanout{a, b}
	u, s := uuid.New(), uuid.New()
	fan.DisconnectUser(u)
	fan.DisconnectSession(s)
	for _, m := range []*fakeDisc{a, b} {
		assert.Equal(t, []uuid.UUID{u}, m.users)
		assert.Equal(t, []uuid.UUID{s}, m.sessions)
	}
}
