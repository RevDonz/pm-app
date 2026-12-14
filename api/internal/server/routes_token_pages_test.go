package server_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
)

// page creates a page of a project through the session and returns its id.
func (e *tokenEnv) page(projectID uuid.UUID, title string) uuid.UUID {
	e.T.Helper()
	rec := e.Do("POST", "/api/projects/"+projectID.String()+"/pages", `{"title":"`+title+`"}`, e.C)
	require.Equal(e.T, http.StatusCreated, rec.Code, rec.Body.String())
	var out struct {
		Page struct {
			ID uuid.UUID `json:"id"`
		} `json:"page"`
	}
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Page.ID
}

func TestTokenReadsPagesAndAnalytics(t *testing.T) {
	e := newTokenEnv(t)
	pub, priv := e.page(e.P.ID, "Terbuka"), e.page(e.Private.ID, "Tertutup")
	general := e.page(projects.SystemID, "Umum")
	per := e.token(e.UID, testutil.TokenOpts{Scope: "read", ProjectIDs: []uuid.UUID{e.P.ID}})
	for _, path := range []string{"/api/projects/" + e.P.ID.String() + "/pages", "/api/pages/" + pub.String(),
		"/api/projects/" + e.P.ID.String() + "/analytics", "/api/analytics/overview"} {
		rec := e.DoToken("GET", path, "", per)
		assert.Equal(t, http.StatusOK, rec.Code, "%s: %s", path, rec.Body.String())
	}
	// Outside the token, the general pages included: they are public, so the
	// owner sees them, and a per-project token does not cover them.
	for _, path := range []string{"/api/projects/" + e.Private.ID.String() + "/pages", "/api/pages/" + priv.String(),
		"/api/projects/" + e.Private.ID.String() + "/analytics",
		"/api/projects/" + projects.SystemID.String() + "/pages", "/api/pages/" + general.String()} {
		rec := e.DoToken("GET", path, "", per)
		assert.Equal(t, http.StatusForbidden, rec.Code, "%s: %s", path, rec.Body.String())
		assert.Equal(t, "token_project_forbidden", code(t, rec), path)
	}

	// An all-projects token reads the general pages, as pages only.
	all := e.token(e.UID, testutil.TokenOpts{Scope: "read"})
	for _, path := range []string{"/api/projects/" + projects.SystemID.String() + "/pages", "/api/pages/" + general.String()} {
		rec := e.DoToken("GET", path, "", all)
		assert.Equal(t, http.StatusOK, rec.Code, "%s: %s", path, rec.Body.String())
	}
	rec := e.DoToken("GET", "/api/projects/"+projects.SystemID.String()+"/analytics", "", all)
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Equal(t, "system_project", code(t, rec))

	// Page writes stay session only.
	rec = e.DoToken("POST", "/api/projects/"+e.P.ID.String()+"/pages", `{"title":"x"}`, e.token(e.UID, testutil.TokenOpts{}))
	assert.Equal(t, "token_not_allowed", code(t, rec), rec.Body.String())
}

func TestOverviewAndPageSearchHonourToken(t *testing.T) {
	e := newTokenEnv(t)
	pub := e.page(e.P.ID, "Zebrakata terbuka")
	priv := e.page(e.Private.ID, "Zebrakata tertutup")
	general := e.page(projects.SystemID, "Zebrakata umum")
	found := func(raw string) []uuid.UUID {
		rec := e.DoToken("GET", "/api/search?q=zebrakata", "", raw)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var out struct {
			Pages []struct {
				Page struct {
					ID uuid.UUID `json:"id"`
				} `json:"page"`
			} `json:"pages"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
		ids := []uuid.UUID{}
		for _, p := range out.Pages {
			ids = append(ids, p.Page.ID)
		}
		return ids
	}
	per := e.token(e.UID, testutil.TokenOpts{ProjectIDs: []uuid.UUID{e.P.ID}})
	all := e.token(e.UID, testutil.TokenOpts{})
	assert.ElementsMatch(t, []uuid.UUID{pub}, found(per))
	assert.ElementsMatch(t, []uuid.UUID{pub, priv, general}, found(all))

	rec := e.DoToken("GET", "/api/analytics/overview", "", per)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), e.P.ID.String())
	assert.NotContains(t, rec.Body.String(), e.Private.ID.String())
	assert.NotContains(t, rec.Body.String(), projects.SystemID.String())
}

// The analytics limiter is per user (G84), shared by all of a user's tokens.
func TestAnalyticsLimiterPerUserAcrossTokens(t *testing.T) {
	e := newTokenEnv(t)
	a, b := e.token(e.UID, testutil.TokenOpts{}), e.token(e.UID, testutil.TokenOpts{})
	for i := range analytics.PerMinute {
		raw := a
		if i%2 == 1 {
			raw = b
		}
		rec := e.DoToken("GET", "/api/analytics/overview", "", raw)
		require.Equal(t, http.StatusOK, rec.Code, "request %d: %s", i+1, rec.Body.String())
	}
	rec := e.DoToken("GET", "/api/analytics/overview", "", b)
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, "rate_limited", code(t, rec))
}
