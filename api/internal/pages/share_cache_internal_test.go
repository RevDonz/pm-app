package pages

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRenderCacheStaysWithinItsSize(t *testing.T) {
	c := newRenderCache(2*renderEntryCost + 20)
	a, b, d := renderKey{uuid.New(), 1}, renderKey{uuid.New(), 1}, renderKey{uuid.New(), 1}
	put := func(k renderKey, doc []byte) bool {
		_, release, ok := c.add(k, doc)
		if ok {
			release()
		}
		return ok
	}
	has := func(k renderKey) bool {
		_, release, ok := c.acquire(k)
		if ok {
			release()
		}
		return ok
	}
	require.True(t, put(a, make([]byte, 10)))
	require.True(t, put(b, make([]byte, 10)))
	assert.True(t, has(a)) // a is now the most recently used
	require.True(t, put(d, make([]byte, 10)))
	assert.Equal(t, []bool{true, false, true}, []bool{has(a), has(b), has(d)}, "the least recently used goes")

	require.True(t, put(a, make([]byte, 10))) // twice the same key counts once
	assert.Equal(t, 2*renderEntryCost+20, c.size)
	assert.False(t, put(b, make([]byte, 10_000)), "larger than the whole cache")
	assert.Equal(t, []bool{true, false, true}, []bool{has(a), has(b), has(d)}, "nothing lost for it")

	// A document a response still holds is memory in use: never evicted, so
	// what does not fit next to it is refused.
	_, releaseA, ok := c.acquire(a)
	require.True(t, ok)
	_, releaseD1, ok := c.acquire(d)
	require.True(t, ok)
	_, releaseD2, ok := c.acquire(d) // two readers of one document count once
	require.True(t, ok)
	assert.False(t, put(b, make([]byte, 10)))
	releaseD1()
	assert.False(t, put(b, make([]byte, 10)), "the second reader still holds it")
	releaseD2()
	assert.True(t, put(b, make([]byte, 10)))
	assert.Equal(t, []bool{true, true, false}, []bool{has(a), has(b), has(d)})
	releaseA()

	require.True(t, put(d, nil)) // a page never edited
	v, release, ok := c.acquire(d)
	require.True(t, ok)
	release()
	assert.Nil(t, v)
	assert.LessOrEqual(t, c.size, c.max)
}
