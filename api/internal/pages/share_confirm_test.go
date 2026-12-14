package pages_test

// Switching a page public takes its sub-pages with it: whoever does it must
// have seen which ones.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/projects"
)

type shareSub struct {
	ID            uuid.UUID  `json:"id"`
	Title         string     `json:"title"`
	CreatedBy     *uuid.UUID `json:"created_by"`
	CreatedByName *string    `json:"created_by_name"`
}

func shareSubs(t *testing.T, rec *httptest.ResponseRecorder) []shareSub {
	t.Helper()
	var out struct {
		Subpages []shareSub `json:"subpages"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Subpages
}

func confirmBody(ids ...uuid.UUID) string {
	b, _ := json.Marshal(map[string]any{"confirmed_subpage_ids": ids})
	return string(b)
}

// confirmShare switches a page on as c after reading its sub-pages, as the
// dialog does.
func (e *env) confirmShare(id uuid.UUID, c *http.Cookie) *httptest.ResponseRecorder {
	e.t.Helper()
	got := e.do("GET", sharePath(id), "", c)
	require.Equal(e.t, 200, got.Code, got.Body.String())
	ids := []uuid.UUID{}
	for _, s := range shareSubs(e.t, got) {
		ids = append(ids, s.ID)
	}
	return e.do("POST", sharePath(id), confirmBody(ids...), c)
}

func TestSharingAPageWithSubPagesNeedsThemConfirmed(t *testing.T) {
	for name, system := range map[string]bool{"in a project": false, "a general page": true} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			pid := e.pid
			if system {
				pid = projects.SystemID
			}
			cici := e.user("c@x.test", "Cici", "member")
			oto := e.user("o@x.test", "Oto", "member")
			cc, oc := e.login("c@x.test"), e.login("o@x.test")
			root := e.newPage(cc, pid, "Induk", nil)
			mine := e.newPage(cc, pid, "Punya Cici", &root)
			theirs := e.newPage(oc, pid, "Punya Oto", &root)
			gone := e.newPage(cc, pid, "Terhapus", &root)
			require.Equal(t, 204, e.do("DELETE", "/api/pages/"+gone.String(), "", cc).Code)

			want := []shareSub{{mine, "Punya Cici", &cici, ptr("Cici")}, {theirs, "Punya Oto", &oto, ptr("Oto")}}
			seen := e.do("GET", sharePath(root), "", cc)
			require.Equal(t, 200, seen.Code, seen.Body.String())
			assert.Equal(t, want, shareSubs(t, seen))

			// Nothing confirmed, or not all of it: nothing is shared.
			for what, body := range map[string]string{"no body": "", "empty list": confirmBody(), "one missing": confirmBody(mine),
				"a stranger's id": confirmBody(mine, uuid.Must(uuid.NewV7()))} {
				rec := e.do("POST", sharePath(root), body, cc)
				require.Equal(t, 409, rec.Code, "%s: %s", what, rec.Body.String())
				assert.Contains(t, rec.Body.String(), `"code":"subpages_changed"`, what)
				assert.Equal(t, want, shareSubs(t, rec), what)
			}
			assert.False(t, decodeShare(t, e.do("GET", sharePath(root), "", cc)).Public)

			// A sub-page added after the list was read: asked again.
			late := e.newPage(oc, pid, "Menyusul", &root)
			rec := e.do("POST", sharePath(root), confirmBody(mine, theirs), cc)
			require.Equal(t, 409, rec.Code, rec.Body.String())
			assert.Len(t, shareSubs(t, rec), 3)

			// One that has gone meanwhile does not matter.
			require.Equal(t, 204, e.do("DELETE", "/api/pages/"+late.String(), "", oc).Code)
			on := decodeShare(t, e.do("POST", sharePath(root), confirmBody(mine, theirs, late), cc))
			assert.True(t, on.Public)
			// On already: no question, the same link.
			assert.Equal(t, on.URL, decodeShare(t, e.do("POST", sharePath(root), "", cc)).URL)
			// Off needs none either.
			assert.False(t, decodeShare(t, e.do("DELETE", sharePath(root), "", cc)).Public)

			// Without sub-pages there is nothing to confirm.
			alone := e.newPage(cc, pid, "Sendiri", nil)
			assert.True(t, decodeShare(t, e.do("POST", sharePath(alone), "", cc)).Public)

			// Somebody who may not share learns nothing by trying.
			assert.Equal(t, 403, e.do("POST", sharePath(root), "", oc).Code)
			assert.Equal(t, 400, e.do("POST", sharePath(root), `{"lain":1}`, cc).Code)
		})
	}
}

func ptr[T any](v T) *T { return &v }

// A sub-page shared by itself shows itself only.
func TestSharedSubPageShowsNeitherParentNorSiblings(t *testing.T) {
	for name, system := range map[string]bool{"in a project": false, "a general page": true} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			pid := e.pid
			if system {
				pid = projects.SystemID
			}
			parent := e.newPage(e.c, pid, "Judul induk", nil)
			sub := e.newPage(e.c, pid, "Anak dibagikan", &parent)
			sibling := e.newPage(e.c, pid, "Saudara rahasia", &parent)
			for _, id := range []uuid.UUID{parent, sub, sibling} {
				e.exec(`UPDATE pages SET content = $2::jsonb, content_rev = 1 WHERE id = $1`, id, pdoc(para("isi "+id.String()[24:])))
			}
			tok := e.share(sub)

			rec := e.public("/api/share/" + tok)
			require.Equal(t, 200, rec.Code, rec.Body.String())
			assert.Contains(t, rec.Body.String(), "Anak dibagikan")
			assert.Empty(t, shareSubs(t, rec))
			for _, f := range []string{"Judul induk", "Saudara rahasia", parent.String(), sibling.String(), "isi " + parent.String()[24:], "isi " + sibling.String()[24:]} {
				assert.NotContains(t, rec.Body.String(), f)
			}
			for what, id := range map[string]uuid.UUID{"parent": parent, "sibling": sibling, "itself": sub} {
				assertUnavailable(t, e.public("/api/share/"+tok+"/pages/"+id.String()), what)
			}
			assert.False(t, decodeShare(t, e.do("GET", sharePath(parent), "", e.c)).Public, "the parent is not")
		})
	}
}
