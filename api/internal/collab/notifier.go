// Package collab tells the collab server about revoked access (§5.6.4, "Arah
// Go → collab"), so its connections close in a second instead of at its next
// 60 s re-check.
//
// A push is best effort and only ever a hint. Whoever revokes deletes the
// sessions and grants in the same transaction and pushes after the commit;
// collab asks `check` again every 60 s, so a lost push delays the close, it
// never prevents it (G23, G76).
package collab

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/events"
)

const (
	defaultQueueSize = 1024
	// urgentQueueSize is for the pushes that concern one person or page. It is
	// more than pages.MaxPagesPerProject, so deleting the largest page tree
	// leaves room for a logout.
	urgentQueueSize = 1024
	defaultTimeout  = 3 * time.Second
	// recheckInterval: at most one re-check per project in it. The first goes
	// out at once; what changes meanwhile shares the next one.
	recheckInterval = 500 * time.Millisecond
)

// NotifierOptions are optional; the zero value takes the defaults.
type NotifierOptions struct {
	QueueSize int           // re-checks waiting to be sent (default 1024); more are dropped
	Timeout   time.Duration // per request, answer included (default 3 s)
	Off       bool          // send nothing (COLLAB_NOTIFY=off, dev only)
	Client    *http.Client  // nil: no proxy, no redirects, no kept connections
}

// Notifier sends pushes to collab's internal listener, one at a time, from
// the goroutine calling Run. Everything else only queues and never blocks.
// It implements events.Publisher and is a Fanout member.
type Notifier struct {
	baseURL string
	bearer  string
	timeout time.Duration
	off     bool
	client  *http.Client

	// urgent (disconnects, evictions) is served before rechecks, and has its
	// own room: neither waits for, nor is dropped because of, a bulk change.
	urgent   chan push
	rechecks chan push

	mu sync.Mutex
	// pending are the projects whose next re-check has not started yet: a
	// further change needs no other one.
	pending map[uuid.UUID]bool
	dropped int // since Run last logged it
}

// push is one request. project is set for a re-check only.
type push struct {
	path    string
	body    map[string]string
	project uuid.UUID
}

// NewNotifier returns a Notifier for collab's internal listener at baseURL
// (COLLAB_INTERNAL_URL); secret is API_TO_COLLAB_SECRET.
func NewNotifier(baseURL string, secret []byte, o NotifierOptions) *Notifier {
	if o.QueueSize <= 0 {
		o.QueueSize = defaultQueueSize
	}
	if o.Timeout <= 0 {
		o.Timeout = defaultTimeout
	}
	if o.Client == nil {
		o.Client = &http.Client{
			// Not http.DefaultTransport: the secret goes to collab only, so no
			// HTTP_PROXY and no redirect. No kept connections: Node closes an
			// idle one at any moment, which would lose the next push.
			Transport:     &http.Transport{DisableKeepAlives: true},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}
	return &Notifier{
		baseURL: baseURL, bearer: "Bearer " + string(secret), timeout: o.Timeout, off: o.Off, client: o.Client,
		urgent: make(chan push, urgentQueueSize), rechecks: make(chan push, o.QueueSize), pending: map[uuid.UUID]bool{},
	}
}

// PublishProject pushes what can end access to a page: a re-check of the
// project when its members or its settings changed (privacy, archive: P19),
// and the eviction of a deleted page (P17). Other events are ignored.
func (n *Notifier) PublishProject(projectID uuid.UUID, e events.Event) {
	switch e.Type {
	case events.ProjectMembersChanged, events.ProjectUpdated:
		n.enqueue(push{path: "/internal/recheck", body: map[string]string{"project_id": projectID.String()}, project: projectID})
	case events.PageDeleted:
		actor := ""
		if e.ActorUserID != nil {
			actor = e.ActorUserID.String()
		}
		n.enqueue(push{path: "/internal/evict", body: map[string]string{"page_id": e.EntityID.String(), "actor_user_id": actor}})
	}
}

// PublishUser does nothing: user frames are for the realtime hub.
func (n *Notifier) PublishUser(uuid.UUID, any) {}

// DisconnectUser closes the user's collab connections (deactivation, password
// reset).
func (n *Notifier) DisconnectUser(userID uuid.UUID) {
	n.enqueue(push{path: "/internal/disconnect", body: map[string]string{"user_id": userID.String()}})
}

// DisconnectSession closes the collab connections of one session (logout).
func (n *Notifier) DisconnectSession(sessionID uuid.UUID) {
	n.enqueue(push{path: "/internal/disconnect", body: map[string]string{"session_id": sessionID.String()}})
}

// enqueue never blocks: a push that finds its queue full is dropped (and the
// drops are counted, not logged one by one).
func (n *Notifier) enqueue(p push) {
	if n.off {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	queue := n.urgent
	if p.project != uuid.Nil {
		if n.pending[p.project] {
			return
		}
		queue = n.rechecks
	}
	select {
	case queue <- p:
		if p.project != uuid.Nil {
			n.pending[p.project] = true
		}
	default:
		n.dropped++
		if n.dropped == 1 {
			slog.Warn("collab: queue full, dropping pushes; collab's own re-check will catch up")
		}
	}
}

// rest is a project re-checked less than recheckInterval ago. held is the
// re-check asked for since; it goes out when the rest is over.
type rest struct {
	until time.Time
	held  *push
}

// Run sends the queued pushes until ctx ends; what is still queued then is
// dropped. It must not be called concurrently with itself.
func (n *Notifier) Run(ctx context.Context) {
	resting := map[uuid.UUID]*rest{}
	for {
		p, ok := n.next(ctx, resting)
		if !ok {
			return
		}
		n.mu.Lock()
		// From here on a change needs a new re-check: collab may already have
		// asked about the old state.
		delete(n.pending, p.project)
		dropped := n.dropped
		n.dropped = 0
		n.mu.Unlock()
		if dropped > 0 {
			slog.Warn("collab: pushes were dropped", "dropped", dropped)
		}
		if p.project != uuid.Nil {
			resting[p.project] = &rest{until: time.Now().Add(recheckInterval)}
		}
		n.send(ctx, p)
	}
}

// next waits for the push to send now: an urgent one if there is any, then a
// re-check whose project's rest is over, then the next queued one. false:
// ctx has ended.
func (n *Notifier) next(ctx context.Context, resting map[uuid.UUID]*rest) (push, bool) {
	for ctx.Err() == nil {
		select {
		case p := <-n.urgent:
			return p, true
		default:
		}
		held, wait := nextHeld(resting)
		if held != nil {
			return *held, true
		}
		var over <-chan time.Time
		if wait > 0 {
			over = time.After(wait)
		}
		select {
		case <-ctx.Done():
		case <-over:
		case p := <-n.urgent:
			return p, true
		case p := <-n.rechecks:
			r := resting[p.project]
			if r == nil {
				return p, true
			}
			r.held = &p
		}
	}
	return push{}, false
}

// nextHeld forgets the projects whose rest is over. It returns a held
// re-check among them, else how long until the next rest ends (0: none).
func nextHeld(resting map[uuid.UUID]*rest) (*push, time.Duration) {
	var wait time.Duration
	for id, r := range resting {
		left := time.Until(r.until)
		if left <= 0 {
			delete(resting, id)
			if r.held != nil {
				return r.held, 0
			}
		} else if wait == 0 || left < wait {
			wait = left
		}
	}
	return nil, wait
}

// send makes one request and logs a failure, without the ids it carries. A
// request cut off by the end of Run is no failure.
func (n *Notifier) send(run context.Context, p push) {
	ctx, cancel := context.WithTimeout(run, n.timeout)
	defer cancel()
	status, err := n.post(ctx, p)
	switch {
	case err != nil && run.Err() != nil:
	case err != nil:
		slog.Warn("collab: push failed", "path", p.path, "err", err)
	case status < 200 || status > 299:
		slog.Warn("collab: push failed", "path", p.path, "status", status)
	}
}

func (n *Notifier) post(ctx context.Context, p push) (int, error) {
	b, err := json.Marshal(p.body)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.baseURL+p.path, bytes.NewReader(b))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", n.bearer)
	req.Header.Set("Content-Type", "application/json")
	res, err := n.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	_, _ = io.CopyN(io.Discard, res.Body, 4096)
	return res.StatusCode, nil
}
