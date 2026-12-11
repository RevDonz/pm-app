package intake_test

import (
	"net/http/httptest"
	"testing"
	"time"

	"pmapp/internal/testutil/apienv"
)

// The shared api test env (ruling F22(d): one copy for intake and archive).
// env embeds it so this package's own helpers can hang methods on it.
type env struct{ *apienv.Env }

type (
	project     = apienv.Project
	versionResp = apienv.VersionResp
	activity    = apienv.Activity
)

const baseURL = apienv.BaseURL

// apiErr is apienv.APIErr as a local type, so the tests' unkeyed
// apiErr{code, message} literals stay vet-clean.
type apiErr struct{ Code, Message string }

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apiErr {
	t.Helper()
	return apiErr(apienv.ErrOf(t, rec))
}

var (
	ofType       = apienv.OfType
	itemEvents   = apienv.ItemEvents
	lastActivity = apienv.LastActivity
)

// newEnv starts a server on a fresh DB, logs in an admin and creates a public
// project with the given key.
func newEnv(t *testing.T, key string) *env { return newEnvAt(t, key, nil) }

// newEnvAt is newEnv with the clock the snooze date is validated against.
func newEnvAt(t *testing.T, key string, now func() time.Time) *env {
	return &env{apienv.New(t, key, now)}
}
