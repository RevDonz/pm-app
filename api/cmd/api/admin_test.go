package main

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/testutil"
)

// The password flags of `admin create` and `admin reset-password`.
func TestReadPassword(t *testing.T) {
	for name, tc := range map[string]struct {
		args        []string
		stdin       string
		want, error string
	}{
		"flag":                       {args: []string{"--password", "rahasia123"}, want: "rahasia123"},
		"flag ignores stdin":         {args: []string{"--password", "rahasia123"}, stdin: "lain12345", want: "rahasia123"},
		"stdin":                      {args: []string{"--password-stdin"}, stdin: "rahasia123", want: "rahasia123"},
		"stdin, newline":             {args: []string{"--password-stdin"}, stdin: "rahasia123\n", want: "rahasia123"},
		"stdin, CRLF":                {args: []string{"--password-stdin"}, stdin: "rahasia123\r\n", want: "rahasia123"},
		"stdin, a lone CR is kept":   {args: []string{"--password-stdin"}, stdin: "rahasia123\r", want: "rahasia123\r"},
		"stdin, one newline only":    {args: []string{"--password-stdin"}, stdin: "rahasia123\n\n", want: "rahasia123\n"},
		"stdin, spaces are kept":     {args: []string{"--password-stdin"}, stdin: "  dengan spasi \n", want: "  dengan spasi "},
		"stdin, empty":               {args: []string{"--password-stdin"}, error: "empty"},
		"stdin, only a newline":      {args: []string{"--password-stdin"}, stdin: "\n", error: "empty"},
		"stdin, too long":            {args: []string{"--password-stdin"}, stdin: strings.Repeat("x", 5000), error: "too long"},
		"both":                       {args: []string{"--password", "rahasia123", "--password-stdin"}, stdin: "lain12345", error: "not both"},
		"both, the flag empty":       {args: []string{"--password", "", "--password-stdin"}, stdin: "lain12345", error: "not both"},
		"neither":                    {error: "--password-stdin"},
		"an explicit false is none":  {args: []string{"--password-stdin=false"}, stdin: "lain12345", error: "--password-stdin"},
		"an empty flag is no answer": {args: []string{"--password", ""}, error: "--password-stdin"},
	} {
		t.Run(name, func(t *testing.T) {
			fs, read := passwordFlags("admin test")
			require.NoError(t, fs.Parse(tc.args))
			got, err := read(strings.NewReader(tc.stdin))
			if tc.error != "" {
				require.ErrorContains(t, err, tc.error)
				assert.Empty(t, got)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestAdminPasswordFromStdin(t *testing.T) {
	ctx := context.Background()
	pool := testutil.NewTestDB(t)
	require.NotNil(t, pool)
	t.Setenv("DATABASE_URL", pool.Config().ConnString())
	t.Setenv("BASE_URL", "http://localhost:8780")

	hash := func() string {
		var h string
		require.NoError(t, pool.QueryRow(ctx, "SELECT password_hash FROM users WHERE email = 'a@x.test'").Scan(&h))
		return h
	}
	create := []string{"admin", "create", "--email", "a@x.test", "--name", "A", "--password-stdin"}
	require.ErrorContains(t, run(create, strings.NewReader("")), "empty")
	require.NoError(t, run(create, strings.NewReader("rahasia123\n")))
	ok, err := auth.VerifyPassword(hash(), "rahasia123")
	require.NoError(t, err)
	assert.True(t, ok)

	reset := []string{"admin", "reset-password", "--email", "a@x.test", "--password-stdin"}
	require.NoError(t, run(reset, strings.NewReader("password-baru\n")))
	ok, err = auth.VerifyPassword(hash(), "password-baru")
	require.NoError(t, err)
	assert.True(t, ok)
}
