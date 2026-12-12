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

// plainNameLabel finds an actor label taken from a user's name: an
// items.Actor (or a package's own actor) with Label: x.Name, or x.Name given
// to LogActivity.
var plainNameLabel = regexp.MustCompile(`\bLabel:\s*\w*[uU](ser)?\.Name\b|[lL]ogActivity\([^\n]*\b\w*[uU](ser)?\.Name\b`)

// TestActorLabelsComeFromThePrincipal: every writer of activities and
// notifications takes the label from auth.User.ActorLabel(), the session-only
// ones included, so a route opened to tokens later says "(API)" (G36). Which
// kinds a token causes today: items.TestTokenActivityLabelSaysAPI.
func TestActorLabelsComeFromThePrincipal(t *testing.T) {
	for _, bad := range []string{`items.Actor{UserID: &user.ID, Label: user.Name, Kind: "member"}`,
		`items.LogActivity(ctx, tx, pid, &itemID, &user.ID, user.Name, KindAdded,`, `Actor{Label: u.Name}`} {
		require.True(t, plainNameLabel.MatchString(bad), bad)
	}
	for _, good := range []string{`Label: user.ActorLabel(),`, `label := user.Name // the comment is the owner's`,
		`map[string]any{"id": id, "file_name": a.FileName}`} {
		require.False(t, plainNameLabel.MatchString(good), good)
	}
	root, err := filepath.Abs("..") // api/internal
	require.NoError(t, err)
	scanned := 0
	require.NoError(t, filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		scanned++
		for _, m := range plainNameLabel.FindAllString(string(b), -1) {
			rel, _ := filepath.Rel(root, path)
			assert.Fail(t, "actor label from the user's name", "%s: %s: use ActorLabel()", rel, m)
		}
		return nil
	}))
	assert.Greater(t, scanned, 50)
}
