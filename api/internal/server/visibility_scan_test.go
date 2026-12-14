package server_test

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/server"
)

// tokenPackages are the packages with routes in server.TokenRoutes (checked by
// TestTokenRoutePackagesAreScanned), plus mutation, which they share, and
// views, whose SpecForUse analytics calls for a token.
var tokenPackages = []string{"items", "workflow", "comments", "relations", "projects", "search", "attachments", "cycles", "archive", "mutation", "analytics", "pages", "views", "openapi"}

// visibilityTerms are the session-only visibility primitives. In a token
// package every check must go through the principal (package access,
// projects.CanView/Require, or a query on pm_principal_project_ids), so that
// a token's project boundary cannot be skipped.
var visibilityTerms = []string{"CanViewProject(", "pm_visible_project_ids", "pm_can_view_project"}

// sessionQueryAllowlist: sqlc queries built on the session primitives that
// token packages may still call, and why. CanViewProject is not here: only
// package access (not a token package) calls it.
var sessionQueryAllowlist = map[string]string{
	"FilterProjectViewers":              "recipients, not the principal: who may receive a notification or event",
	"ValidAssignees":                    "assignee candidates: who may be assigned, not who is asking",
	"DeleteCollabGrantsOfRemovedMember": "the removed member, not the principal (session-only admin route)",
	// Collaborative editing: no token route reaches these (the internal
	// listener, and the writers and mentions of a collab store).
	"CheckCollabPairs":          "collab's internal check of a session's grant",
	"GetPageForLoad":            "collab's internal load of a session's grant",
	"ListAuthorisedPageWriters": "the authors of a collab store, not a request principal",
	"ListMentionRecipients":     "recipients, not the principal: who may receive a mention",
}

var sqlcName = regexp.MustCompile(`(?m)^--\s*name:\s*(\w+)`)

// sessionQueries returns the sqlc query names in queriesDir whose statement
// (including its comments) mentions a session visibility primitive.
func sessionQueries(t *testing.T, queriesDir string) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	files, err := filepath.Glob(filepath.Join(queriesDir, "*.sql"))
	require.NoError(t, err)
	require.NotEmpty(t, files)
	for _, f := range files {
		b, err := os.ReadFile(f)
		require.NoError(t, err)
		text := string(b)
		locs := sqlcName.FindAllStringSubmatchIndex(text, -1)
		for i, loc := range locs {
			end := len(text)
			if i+1 < len(locs) {
				end = locs[i+1][0]
			}
			stmt := text[loc[0]:end]
			if strings.Contains(stmt, "pm_visible_project_ids") || strings.Contains(stmt, "pm_can_view_project") {
				out[text[loc[2]:loc[3]]] = true
			}
		}
	}
	return out
}

func TestNoDirectVisibilityCallsInTokenPackages(t *testing.T) {
	root, err := filepath.Abs("..") // api/internal
	require.NoError(t, err)
	queries := sessionQueries(t, filepath.Join(root, "db", "queries"))
	for _, must := range []string{"CanViewProject", "FilterProjectViewers", "ValidAssignees", "ListNotifications"} {
		require.True(t, queries[must], "the query scan finds %s", must)
	}
	for _, principal := range []string{"ListViewableProjects", "ListArchivedViewableProjects", "AnalyticsOverview"} {
		assert.False(t, queries[principal], "%s must use pm_principal_project_ids", principal)
	}
	scanned := 0
	for _, pkg := range tokenPackages {
		files, err := filepath.Glob(filepath.Join(root, pkg, "*.go"))
		require.NoError(t, err)
		require.NotEmpty(t, files, pkg)
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			rel, _ := filepath.Rel(root, f)
			// The benchmark seed of pages picks authors; no request reaches it.
			if filepath.ToSlash(rel) == "pages/seed.go" {
				continue
			}
			b, err := os.ReadFile(f)
			require.NoError(t, err)
			src := string(b)
			scanned++
			for _, term := range visibilityTerms {
				if strings.Contains(src, term) {
					t.Errorf("%s names %q: check visibility through the principal (package access)", rel, term)
				}
			}
			for name := range queries {
				if _, ok := sessionQueryAllowlist[name]; ok {
					continue
				}
				if regexp.MustCompile(`\.` + name + `\b`).MatchString(src) {
					t.Errorf("%s calls dbq.%s, a session-only visibility query, from a token package", rel, name)
				}
			}
		}
	}
	assert.Greater(t, scanned, 30)
}

// TestTokenRoutePackagesAreScanned: the package that registers each
// server.TokenRoutes entry (found in the source: r.Get("/pattern", …) with
// the /api prefix removed) is in tokenPackages, so adding a token route in a
// new package cannot skip the visibility scan.
func TestTokenRoutePackagesAreScanned(t *testing.T) {
	root, err := filepath.Abs("..") // api/internal
	require.NoError(t, err)
	type src struct{ pkg, text string }
	var sources []src
	require.NoError(t, filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, filepath.Dir(path))
		sources = append(sources, src{pkg: filepath.ToSlash(rel), text: string(b)})
		return nil
	}))
	methods := map[string]string{"GET": "Get", "POST": "Post", "PATCH": "Patch", "PUT": "Put", "DELETE": "Delete"}
	for _, tr := range server.TokenRoutes {
		sub := strings.TrimPrefix(tr.Pattern, "/api")
		re := regexp.MustCompile(`\.` + methods[tr.Method] + `\(\s*"` + regexp.QuoteMeta(sub) + `"`)
		var pkgs []string
		for _, s := range sources {
			if re.MatchString(s.text) {
				pkgs = append(pkgs, s.pkg)
			}
		}
		require.Len(t, pkgs, 1, "%s %s is registered by exactly one package: %v", tr.Method, tr.Pattern, pkgs)
		assert.True(t, slices.Contains(tokenPackages, pkgs[0]), "%s %s is registered in %s, which tokenPackages does not scan", tr.Method, tr.Pattern, pkgs[0])
	}
}
