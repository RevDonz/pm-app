package pages

// Rendering a public page costs tens of megabytes for a 2 MiB document and
// anyone with a link can ask for it, so only a few run at once and each content
// revision is rendered once. A request holds neither a database connection nor
// the stored document while it waits. A reader may take its answer slowly, or
// not at all: rendered documents count until the last response holding them is
// done, and the answers on their way are bounded in number and in time.

import (
	"container/list"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	// ShareRenderSlots is how many documents are rendered at once.
	ShareRenderSlots = 2
	// shareRenderWait is how long a request waits for a slot before 503.
	shareRenderWait = 2 * time.Second
	// shareCacheBytes bounds the rendered documents in memory: those kept and
	// those still being sent.
	shareCacheBytes = 32 << 20
	// ShareInFlight is how many public requests are served at once.
	ShareInFlight = 64
	// ShareWriteTimeout is how long a reader has to take an answer.
	ShareWriteTimeout = 30 * time.Second
	// renderEntryCost is what an entry counts for besides its document.
	renderEntryCost = 256
)

type renderKey struct {
	page uuid.UUID
	rev  int64 // content_rev: a saved document is a new key
}

type renderEntry struct {
	key  renderKey
	doc  []byte // nil: never edited
	refs int    // responses holding doc
}

// renderCache keeps rendered documents within max bytes, the least recently
// used first out. A document is pinned from acquire or add until its release:
// it is memory in use then, so it is not evicted and still counts. The
// documents are shared between responses: never written to.
type renderCache struct {
	mu        sync.Mutex
	max, size int
	lru       *list.List // of *renderEntry, most recently used in front
	byKey     map[renderKey]*list.Element
}

func newRenderCache(max int) *renderCache {
	return &renderCache{max: max, lru: list.New(), byKey: map[renderKey]*list.Element{}}
}

func (e *renderEntry) cost() int { return renderEntryCost + len(e.doc) }

// pin returns the entry's document and its release. The caller holds c.mu.
func (c *renderCache) pin(el *list.Element) ([]byte, func()) {
	c.lru.MoveToFront(el)
	e := el.Value.(*renderEntry)
	e.refs++
	return e.doc, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		e.refs--
	}
}

func (c *renderCache) acquire(k renderKey) ([]byte, func(), bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.byKey[k]
	if !ok {
		return nil, nil, false
	}
	doc, release := c.pin(el)
	return doc, release, true
}

// add keeps doc and pins it. False: it does not fit beside what is being sent,
// and must not be sent either.
func (c *renderCache) add(k renderKey, doc []byte) ([]byte, func(), bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.byKey[k]; ok { // rendered twice at once
		kept, release := c.pin(el)
		return kept, release, true
	}
	e := &renderEntry{key: k, doc: doc}
	held := 0
	for el := c.lru.Front(); el != nil; el = el.Next() {
		if o := el.Value.(*renderEntry); o.refs > 0 {
			held += o.cost()
		}
	}
	if held+e.cost() > c.max {
		return nil, nil, false
	}
	for el := c.lru.Back(); c.size+e.cost() > c.max; {
		prev := el.Prev()
		if o := el.Value.(*renderEntry); o.refs == 0 {
			c.lru.Remove(el)
			delete(c.byKey, o.key)
			c.size -= o.cost()
		}
		el = prev
	}
	el := c.lru.PushFront(e)
	c.byKey[k] = el
	c.size += e.cost()
	kept, release := c.pin(el)
	return kept, release, true
}
