package pages_test

// A page under a public page is public too, so only the public page's creator
// or an admin may put one there.

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const publicParent = `{"error":{"code":"public_parent","message":"Halaman induk ini dibagikan ke publik. Hanya pembuatnya atau admin yang bisa menaruh halaman di bawahnya."}}`

// parentFixture: a public project's page P by Cici, who is no admin, and Oto,
// another member.
type parentFixture struct {
	*env
	cici, oto *http.Cookie
	p         uuid.UUID
}

func newParentFixture(t *testing.T) parentFixture {
	t.Helper()
	e := newEnv(t)
	e.user("c@x.test", "Cici", "member")
	e.user("o@x.test", "Oto", "member")
	f := parentFixture{env: e, cici: e.login("c@x.test"), oto: e.login("o@x.test")}
	f.p = e.newPage(f.cici, e.pid, "Induk", nil)
	return f
}

func (f parentFixture) parentOf(id uuid.UUID) *uuid.UUID {
	f.t.Helper()
	var p *uuid.UUID
	require.NoError(f.t, f.pool.QueryRow(context.Background(), `SELECT parent_id FROM pages WHERE id = $1`, id).Scan(&p))
	return p
}

func under(id uuid.UUID) string { return `{"parent_id":"` + id.String() + `"}` }

// state is what a refused request must leave alone.
func (f parentFixture) state() string {
	f.t.Helper()
	var s string
	require.NoError(f.t, f.pool.QueryRow(context.Background(), `SELECT concat_ws('/',
		(SELECT md5(string_agg(p::text, '|' ORDER BY p.id)) FROM pages p), (SELECT count(*) FROM project_events))`).Scan(&s))
	return s
}

func TestOnlyTheOwnerOrAnAdminPutsPagesUnderAPublicPage(t *testing.T) {
	f := newParentFixture(t)
	otos := f.newPage(f.oto, f.pid, "Punya Oto", nil)
	decodeShare(t, f.do("POST", sharePath(f.p), "", f.cici))
	collection := "/api/projects/" + f.pid.String() + "/pages"

	before := f.state()
	for name, rec := range map[string]struct{ method, path, body string }{
		"a new sub-page":          {"POST", collection, under(f.p)},
		"moving their own page":   {"PATCH", "/api/pages/" + otos.String(), under(f.p)},
		"moving with a new title": {"PATCH", "/api/pages/" + otos.String(), `{"title":"x","parent_id":"` + f.p.String() + `"}`},
	} {
		got := f.do(rec.method, rec.path, rec.body, f.oto)
		assert.Equal(t, 403, got.Code, name)
		assert.JSONEq(t, publicParent, got.Body.String(), name)
	}
	assert.Equal(t, before, f.state())

	// The public page's creator and an admin may, also with somebody else's page.
	for _, c := range []*http.Cookie{f.cici, f.c} {
		made := f.newPage(c, f.pid, "Anak", &f.p)
		assert.Equal(t, &f.p, f.parentOf(made))
		require.Equal(t, 200, f.do("PATCH", "/api/pages/"+otos.String(), under(f.p), c).Code)
		require.Equal(t, 200, f.do("PATCH", "/api/pages/"+otos.String(), `{"parent_id":null}`, f.oto).Code, "out is every writer's")
	}

	// Switched off, it is an ordinary page again.
	decodeShare(t, f.do("DELETE", sharePath(f.p), "", f.cici))
	f.newPage(f.oto, f.pid, "Anak Oto", &f.p)
	assert.Equal(t, 200, f.do("PATCH", "/api/pages/"+otos.String(), under(f.p), f.oto).Code)
}

// What is under a public page already stays editable by every writer.
func TestWritersStillWorkOnPublicSubPages(t *testing.T) {
	f := newParentFixture(t)
	a := f.newPage(f.oto, f.pid, "A", &f.p)
	b := f.newPage(f.oto, f.pid, "B", &f.p)
	decodeShare(t, f.do("POST", sharePath(f.p), "", f.c)) // by an admin: Cici is still the page's owner
	for _, step := range []struct{ name, body string }{   // in this order: the last one takes it out
		{"rename", `{"title":"Baru"}`},
		{"reorder", `{"before_id":"` + b.String() + `"}`},
		{"same parent, named", under(f.p)},
		{"same parent, reordering", `{"parent_id":"` + f.p.String() + `","after_id":"` + b.String() + `"}`},
		{"out, to the top", `{"parent_id":null}`},
	} {
		name, body := step.name, step.body
		rec := f.do("PATCH", "/api/pages/"+a.String(), body, f.oto)
		assert.Equal(t, 200, rec.Code, "%s: %s", name, rec.Body.String())
		if name == "out, to the top" {
			continue
		}
		assert.Equal(t, &f.p, f.parentOf(a), name)
	}
	f.newPage(f.cici, f.pid, "Anak Cici", &f.p)
}

// Restoring puts a page back under its parent: not under one that has become
// public for somebody who may not publish there.
func TestRestoreDoesNotPublish(t *testing.T) {
	f := newParentFixture(t)
	restore := func(id uuid.UUID, c *http.Cookie) (moved bool, parent *uuid.UUID, public bool) {
		rec := f.do("POST", "/api/pages/"+id.String()+"/restore", "", c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var out struct {
			Page struct {
				ParentID *uuid.UUID `json:"parent_id"`
				Public   bool       `json:"is_public"`
			}
			MovedToTop bool `json:"moved_to_top"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
		return out.MovedToTop, out.Page.ParentID, out.Page.Public
	}
	var subs []uuid.UUID
	for range 3 {
		id := f.newPage(f.oto, f.pid, "Anak", &f.p)
		require.Equal(t, 204, f.do("DELETE", "/api/pages/"+id.String(), "", f.oto).Code)
		subs = append(subs, id)
	}
	decodeShare(t, f.do("POST", sharePath(f.p), "", f.cici))

	moved, parent, public := restore(subs[0], f.oto)
	assert.True(t, moved)
	assert.Nil(t, parent)
	assert.False(t, public)
	for i, c := range []*http.Cookie{f.cici, f.c} {
		moved, parent, _ := restore(subs[i+1], c)
		assert.False(t, moved)
		assert.Equal(t, &f.p, parent)
	}
}
