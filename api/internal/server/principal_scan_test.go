package server_test

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The token id given to pm_principal_project_ids decides whether a token's
// project boundary applies. It must come from exactly one place,
// access.TokenID(user) (nil only for a session): a NULL literal in SQL, or a
// sqlc TokenID field set from anything else, would silently turn a token
// request into a session-wide read.
var (
	principalCall = regexp.MustCompile(`(?is)pm_principal_project_ids\s*\(\s*([^,()]+(?:\([^()]*\))?)\s*,\s*([^()]+?(?:\([^()]*\))?)\s*\)`)
	nullArg       = regexp.MustCompile(`(?i)^\s*null\s*(::\s*uuid)?\s*$`)
	tokenIDField  = regexp.MustCompile(`\bTokenID:\s*([^\n]*)`)
)

// principalViolations reports the problems of one source file's text.
func principalViolations(name, text string) []string {
	var out []string
	for _, m := range principalCall.FindAllStringSubmatch(text, -1) {
		if nullArg.MatchString(m[2]) {
			out = append(out, name+": pm_principal_project_ids called with a NULL token literal: "+strings.TrimSpace(m[0]))
		}
	}
	if strings.HasSuffix(name, ".go") {
		for _, m := range tokenIDField.FindAllStringSubmatch(text, -1) {
			if !strings.HasPrefix(strings.TrimSpace(m[1]), "access.TokenID(") {
				out = append(out, name+": TokenID set from something other than access.TokenID(user): "+strings.TrimSpace(m[0]))
			}
		}
	}
	return out
}

func TestPrincipalScannerBites(t *testing.T) {
	for _, bad := range []string{
		`SELECT 1 FROM pm_principal_project_ids($1, NULL)`,
		`SELECT 1 FROM pm_principal_project_ids(sqlc.arg(user_id), null::uuid)`,
		`SELECT 1 FROM pm_principal_project_ids(
		     $1,
		     NULL :: uuid)`,
	} {
		assert.NotEmpty(t, principalViolations("x.sql", bad), bad)
	}
	for _, bad := range []string{
		"q.ListX(ctx, dbq.ListXParams{UserID: u.ID, TokenID: nil})",
		"p := dbq.P{\n\tTokenID: &u.Token.ID,\n}",
		"p := dbq.P{TokenID: tokenID}",
	} {
		assert.NotEmpty(t, principalViolations("x.go", bad), bad)
	}
	for _, good := range []string{
		`SELECT 1 FROM pm_principal_project_ids($1, $2)`,
		`SELECT 1 FROM pm_principal_project_ids(sqlc.arg(user_id), sqlc.narg(token_id)::uuid)`,
		"q.ListX(ctx, dbq.ListXParams{UserID: u.ID, TokenID: access.TokenID(u)})",
	} {
		assert.Empty(t, principalViolations("x.go", good), good)
	}
}

// TestPrincipalTokenIDOnlyFromAccess scans the api's own code: SQL query
// files and non-test Go files (inline SQL and sqlc params). Tests may pass
// NULL on purpose (the session form); the function's definition lives in a
// migration; package access and the generated dbq code are the source.
func TestPrincipalTokenIDOnlyFromAccess(t *testing.T) {
	root, err := filepath.Abs("..") // api/internal
	require.NoError(t, err)
	skipDirs := map[string]bool{
		filepath.Join(root, "db", "migrations"): true,
		filepath.Join(root, "db", "dbq"):        true,
		filepath.Join(root, "access"):           true,
		filepath.Join(root, "testutil"):         true,
	}
	scanned := 0
	var violations []string
	require.NoError(t, filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if skipDirs[path] {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(path, "_test.go") || !(strings.HasSuffix(path, ".go") || strings.HasSuffix(path, ".sql")) {
			return nil
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		scanned++
		rel, _ := filepath.Rel(root, path)
		violations = append(violations, principalViolations(rel, string(b))...)
		return nil
	}))
	assert.Greater(t, scanned, 100)
	assert.Empty(t, violations)
}
