package config_test

import (
	"net/netip"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/config"
)

// clearEnv blanks every variable Load reads so tests are hermetic.
func clearEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{
		"DATABASE_URL", "HTTP_ADDR", "BASE_URL", "APP_NAME", "SMTP_HOST", "SMTP_PORT",
		"SMTP_USERNAME", "SMTP_PASSWORD", "SMTP_FROM", "COOKIE_SECURE", "UPLOAD_DIR", "TRUSTED_PROXIES",
		"WEBHOOK_ALLOW_HOSTS", "WEBHOOK_TEST_LOOPBACK", "WEBHOOK_ALLOW_BROAD",
		"INTERNAL_HTTP_ADDR", "COLLAB_INTERNAL_URL", "COLLAB_TOKEN_SECRET", "COLLAB_TO_API_SECRET", "API_TO_COLLAB_SECRET", "COLLAB_NOTIFY",
	} {
		t.Setenv(k, "")
	}
}

func TestLoadDefaults(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "http://localhost:8780")
	c, err := config.Load()
	require.NoError(t, err)
	assert.Equal(t, ":8781", c.HTTPAddr)
	assert.Equal(t, "pm-app", c.AppName)
	assert.False(t, c.CookieSecure)
	assert.Equal(t, "postgres://x", c.DatabaseURL)
	assert.Equal(t, "http://localhost:8780", c.BaseURL)
}

func TestLoadRequiresDatabaseURLAndBaseURL(t *testing.T) {
	clearEnv(t)
	_, err := config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "DATABASE_URL")

	t.Setenv("DATABASE_URL", "postgres://x")
	_, err = config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "BASE_URL")
}

func TestLoadOverrides(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "https://pm.example.com")
	t.Setenv("HTTP_ADDR", ":9000")
	t.Setenv("APP_NAME", "Acme PM")
	t.Setenv("SMTP_HOST", "smtp.example.com")
	t.Setenv("SMTP_FROM", "PM App <pm@example.com>")
	t.Setenv("SMTP_PORT", "587")
	t.Setenv("COOKIE_SECURE", "true")
	t.Setenv("UPLOAD_DIR", "/data/up")
	c, err := config.Load()
	require.NoError(t, err)
	assert.Equal(t, ":9000", c.HTTPAddr)
	assert.Equal(t, "Acme PM", c.AppName)
	assert.Equal(t, "smtp.example.com", c.SMTPHost)
	assert.Equal(t, 587, c.SMTPPort)
	assert.True(t, c.CookieSecure)
	assert.Equal(t, "/data/up", c.UploadDir)
}

func TestLoadRejectsBadSMTPPortAndBool(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "http://b")
	t.Setenv("SMTP_PORT", "abc")
	_, err := config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "SMTP_PORT")

	t.Setenv("SMTP_PORT", "")
	t.Setenv("COOKIE_SECURE", "maybe")
	_, err = config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "COOKIE_SECURE")
}

func TestTrustedProxiesDefault(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "http://b")
	c, err := config.Load()
	require.NoError(t, err)
	assert.Equal(t, []netip.Prefix{
		netip.MustParsePrefix("127.0.0.1/32"),
		netip.MustParsePrefix("::1/128"),
		netip.MustParsePrefix("172.16.0.0/12"),
	}, c.TrustedProxies)
}

func TestTrustedProxiesCustomAndInvalid(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "http://b")
	t.Setenv("TRUSTED_PROXIES", "10.0.0.0/8, 192.168.1.0/24")
	c, err := config.Load()
	require.NoError(t, err)
	assert.Equal(t, []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("192.168.1.0/24"),
	}, c.TrustedProxies)

	t.Setenv("TRUSTED_PROXIES", "10.0.0.0/8,not-a-cidr")
	_, err = config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "TRUSTED_PROXIES")
}

// .env.example ships "ganti-..." placeholders; booting with them must fail loudly.
func TestLoadRejectsPlaceholderSecrets(t *testing.T) {
	clearEnv(t)
	t.Setenv("BASE_URL", "https://pm.example.co.id")
	t.Setenv("DATABASE_URL", "postgres://pm:ganti-dengan-password-acak@db:5432/pm")
	_, err := config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "POSTGRES_PASSWORD")

	t.Setenv("DATABASE_URL", "postgres://pm:s3cret@db:5432/pm")
	t.Setenv("SMTP_USERNAME", "u")
	t.Setenv("SMTP_PASSWORD", "ganti-dengan-password-smtp")
	_, err = config.Load()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "SMTP_PASSWORD")

	// Without SMTP_USERNAME the SMTP password is unused, so it is not checked.
	t.Setenv("SMTP_USERNAME", "")
	_, err = config.Load()
	require.NoError(t, err)
}

func TestSMTPFromRequiredAndValidWhenSMTPHostSet(t *testing.T) {
	for _, tc := range []struct {
		host, from string
		ok         bool
	}{
		{"", "", true}, // email disabled: SMTP_FROM not needed
		{"smtp.example.com", "pm@example.com", true},
		{"smtp.example.com", "PM App <pm@example.com>", true},
		{"smtp.example.com", "", false},
		{"smtp.example.com", "   ", false},
		{"smtp.example.com", "bukan-email", false},
		{"smtp.example.com", "pm@", false},
	} {
		clearEnv(t)
		t.Setenv("DATABASE_URL", "postgres://x")
		t.Setenv("BASE_URL", "http://localhost:8780")
		t.Setenv("SMTP_HOST", tc.host)
		t.Setenv("SMTP_FROM", tc.from)
		_, err := config.Load()
		if tc.ok {
			assert.NoError(t, err, "host=%q from=%q", tc.host, tc.from)
		} else if assert.Error(t, err, "host=%q from=%q", tc.host, tc.from) {
			assert.Contains(t, err.Error(), "SMTP_FROM")
		}
	}
}

func TestBaseURLNormalised(t *testing.T) {
	for _, tc := range []struct {
		in, want string // want "" means Load must fail
	}{
		{"http://localhost:8780", "http://localhost:8780"},
		{"http://localhost:8780/", "http://localhost:8780"},
		{"  https://pm.example.com/  ", "https://pm.example.com"},
		{"HTTPS://PM.Example.COM", "https://pm.example.com"},
		{"https://pm.example.com:443", "https://pm.example.com"},
		{"http://pm.example.com:80/", "http://pm.example.com"},
		{"http://pm.example.com:443", "http://pm.example.com:443"},
		{"https://pm.example.com:8443", "https://pm.example.com:8443"},
		{"http://[::1]:80", "http://[::1]"},
		{"https://pm.example.com/app", ""},
		{"https://pm.example.com/?x=1", ""},
		{"https://pm.example.com/#top", ""},
		{"ftp://pm.example.com", ""},
		{"pm.example.com", ""},
		{"https://user:pw@pm.example.com", ""},
		{"https://", ""},
	} {
		clearEnv(t)
		t.Setenv("DATABASE_URL", "postgres://x")
		t.Setenv("BASE_URL", tc.in)
		c, err := config.Load()
		if tc.want == "" {
			if assert.Error(t, err, tc.in) {
				assert.Contains(t, err.Error(), "BASE_URL", tc.in)
			}
			continue
		}
		if assert.NoError(t, err, tc.in) {
			assert.Equal(t, tc.want, c.BaseURL, tc.in)
		}
	}
}

func TestWebhookAllowHosts(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "https://pm.kantor.id")
	c, err := config.Load()
	require.NoError(t, err)
	assert.Empty(t, c.WebhookAllow)
	assert.False(t, c.WebhookAllowBroad)

	t.Setenv("WEBHOOK_ALLOW_HOSTS", " hooks.kantor.local:9000 ,10.20.0.0/16,, [fd00::1]:8443 , bot.kantor.local ")
	c, err = config.Load()
	require.NoError(t, err)
	assert.Equal(t, []string{"hooks.kantor.local:9000", "10.20.0.0/16", "[fd00::1]:8443", "bot.kantor.local"}, c.WebhookAllow)

	for _, bad := range []string{"https://hooks.kantor.local", "hooks.kantor.local:0", "10.1.2.3/8", "*.kantor.local", "ok.local, bad/x"} {
		t.Setenv("WEBHOOK_ALLOW_HOSTS", bad)
		_, err = config.Load()
		require.Error(t, err, bad)
		assert.Contains(t, err.Error(), "WEBHOOK_ALLOW_HOSTS", bad)
	}
}

// A CIDR wider than /16 (IPv4) or /48 (IPv6) needs WEBHOOK_ALLOW_BROAD=1.
func TestWebhookAllowBroad(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "https://pm.kantor.id")
	for _, broad := range []string{"10.0.0.0/8", "172.16.0.0/12", "10.0.0.0/15", "0.0.0.0/0", "fd00::/8", "fd00::/47", "::/0"} {
		t.Setenv("WEBHOOK_ALLOW_HOSTS", broad)
		t.Setenv("WEBHOOK_ALLOW_BROAD", "")
		_, err := config.Load()
		require.Error(t, err, broad)
		assert.Contains(t, err.Error(), "WEBHOOK_ALLOW_BROAD", broad)
		t.Setenv("WEBHOOK_ALLOW_BROAD", "1")
		c, err := config.Load()
		require.NoError(t, err, broad)
		assert.True(t, c.WebhookAllowBroad)
		assert.Equal(t, []string{broad}, c.WebhookAllow)
	}
	t.Setenv("WEBHOOK_ALLOW_BROAD", "")
	for _, narrow := range []string{"10.20.0.0/16", "10.20.30.0/24", "fd00:1:2::/48", "fd00:1:2:3::/64", "10.1.2.3/32"} {
		t.Setenv("WEBHOOK_ALLOW_HOSTS", narrow)
		_, err := config.Load()
		require.NoError(t, err, narrow)
	}
	t.Setenv("WEBHOOK_ALLOW_HOSTS", "")
	for _, bad := range []string{"yes", "true", "2"} {
		t.Setenv("WEBHOOK_ALLOW_BROAD", bad)
		_, err := config.Load()
		require.Error(t, err, bad)
		assert.Contains(t, err.Error(), "WEBHOOK_ALLOW_BROAD", bad)
	}
}

func TestParseAllowHost(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want config.AllowHost
	}{
		{"hooks.kantor.local", config.AllowHost{Host: "hooks.kantor.local"}},
		{" HOOKS.Kantor.Local.:9000 ", config.AllowHost{Host: "hooks.kantor.local", Port: 9000}},
		{"bot_1.kantor.local", config.AllowHost{Host: "bot_1.kantor.local"}},
		{"10.1.2.3", config.AllowHost{Host: "10.1.2.3"}},
		{"10.1.2.3:8080", config.AllowHost{Host: "10.1.2.3", Port: 8080}},
		{"FD00::1", config.AllowHost{Host: "fd00::1"}},
		{"[fd00::1]", config.AllowHost{Host: "fd00::1"}},
		{"[fd00::1]:9000", config.AllowHost{Host: "fd00::1", Port: 9000}},
		{"10.20.0.0/16", config.AllowHost{Prefix: netip.MustParsePrefix("10.20.0.0/16")}},
		{"fd00:1:2::/48", config.AllowHost{Prefix: netip.MustParsePrefix("fd00:1:2::/48")}},
	} {
		got, err := config.ParseAllowHost(tc.in, false)
		require.NoError(t, err, tc.in)
		assert.Equal(t, tc.want, got, tc.in)
	}
	for _, bad := range []string{
		"", " ", "https://hooks.kantor.local", "hooks.kantor.local:0", "hooks.kantor.local:70000", "hooks.kantor.local:x",
		"hooks.kantor.local:+80", "hooks.kantor.local/hook", "10.1.2.3/8", "10.0.0.0/33", "*.kantor.local", "a..b", "-",
		"a-.b", ".a", "user@host", "fe80::1%eth0", "[fe80::1%eth0]:80", "::ffff:10.0.0.0/104", "::ffff:10.1.2.3",
		"10.0.0.0/8:443", "[hooks.kantor.local]", "[10.1.2.3]", "[10.1.2.3]:80", "host:", ":9000", "01.2.3.4", "1.2.3",
		strings.Repeat("a", 64) + ".local", "a." + strings.Repeat("b.", 126) + "c",
	} {
		_, err := config.ParseAllowHost(bad, true)
		assert.Error(t, err, "%q", bad)
	}
	_, err := config.ParseAllowHost("10.0.0.0/8", false)
	assert.Error(t, err)
	_, err = config.ParseAllowHost("10.0.0.0/8", true)
	assert.NoError(t, err)
}

func TestTestLoopbackOnlyForLocalBaseURL(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("WEBHOOK_TEST_LOOPBACK", "1")
	for _, base := range []string{"https://pm.kantor.id", "https://localhost:8780", "http://localhost.evil.example", "http://127.0.0.10:8780", "http://pm.kantor.id"} {
		t.Setenv("BASE_URL", base)
		_, err := config.Load()
		require.Error(t, err, base)
		assert.Contains(t, err.Error(), "WEBHOOK_TEST_LOOPBACK", base)
	}
	for _, base := range []string{"http://localhost:8780", "http://127.0.0.1:8780", "http://localhost", "HTTP://LOCALHOST:8780/"} {
		t.Setenv("BASE_URL", base)
		c, err := config.Load()
		require.NoError(t, err, base)
		assert.True(t, c.WebhookTestLoopback, base)
	}

	t.Setenv("BASE_URL", "https://pm.kantor.id")
	for _, off := range []string{"", "0"} {
		t.Setenv("WEBHOOK_TEST_LOOPBACK", off)
		c, err := config.Load()
		require.NoError(t, err, off)
		assert.False(t, c.WebhookTestLoopback)
	}
	t.Setenv("BASE_URL", "http://localhost:8780")
	for _, bad := range []string{"yes", "true", "2"} {
		t.Setenv("WEBHOOK_TEST_LOOPBACK", bad)
		_, err := config.Load()
		require.Error(t, err, bad)
		assert.Contains(t, err.Error(), "WEBHOOK_TEST_LOOPBACK", bad)
	}
}

// collabEnv sets the five collab variables to a valid, enabled set.
func collabEnv(t *testing.T) {
	t.Helper()
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "http://localhost:8780")
	t.Setenv("INTERNAL_HTTP_ADDR", "127.0.0.1:8790")
	t.Setenv("COLLAB_INTERNAL_URL", "http://127.0.0.1:8784")
	t.Setenv("COLLAB_TOKEN_SECRET", strings.Repeat("t", 32))
	t.Setenv("COLLAB_TO_API_SECRET", strings.Repeat("c", 32))
	t.Setenv("API_TO_COLLAB_SECRET", strings.Repeat("a", 32))
}

func TestCollabConfigAllOrNothing(t *testing.T) {
	clearEnv(t)
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("BASE_URL", "http://localhost:8780")
	c, err := config.Load()
	require.NoError(t, err)
	assert.False(t, c.CollabEnabled(), "all empty: pages in read mode")

	t.Setenv("INTERNAL_HTTP_ADDR", "127.0.0.1:8790")
	_, err = config.Load()
	require.Error(t, err)
	set, rest, ok := strings.Cut(err.Error(), " set but ")
	require.True(t, ok, err.Error())
	missing, _, ok := strings.Cut(rest, " missing")
	require.True(t, ok, err.Error())
	assert.Equal(t, "collab: INTERNAL_HTTP_ADDR", set)
	assert.Equal(t, "COLLAB_INTERNAL_URL, COLLAB_TOKEN_SECRET, COLLAB_TO_API_SECRET, API_TO_COLLAB_SECRET", missing)

	clearEnv(t)
	collabEnv(t)
	c, err = config.Load()
	require.NoError(t, err)
	assert.True(t, c.CollabEnabled())
	assert.Equal(t, "127.0.0.1:8790", c.InternalHTTPAddr)
	assert.Equal(t, "http://127.0.0.1:8784", c.CollabInternalURL)
	assert.Equal(t, strings.Repeat("t", 32), c.CollabTokenSecret)
	assert.Equal(t, strings.Repeat("c", 32), c.CollabToAPISecret)
	assert.Equal(t, strings.Repeat("a", 32), c.APIToCollabSecret)
}

func TestCollabSecretsRules(t *testing.T) {
	for name, set := range map[string]map[string]string{
		"31 bytes":    {"COLLAB_TOKEN_SECRET": strings.Repeat("t", 31)},
		"equal":       {"COLLAB_TO_API_SECRET": strings.Repeat("a", 32)},
		"placeholder": {"API_TO_COLLAB_SECRET": "ganti-" + strings.Repeat("x", 40)},
		"bad url":     {"COLLAB_INTERNAL_URL": "ftp://x"},
		"userinfo":    {"COLLAB_INTERNAL_URL": "http://u:p@127.0.0.1:8784"},
		"path":        {"COLLAB_INTERNAL_URL": "http://127.0.0.1:8784/internal"},
		"query":       {"COLLAB_INTERNAL_URL": "http://127.0.0.1:8784?x=1"},
		"fragment":    {"COLLAB_INTERNAL_URL": "http://127.0.0.1:8784#x"},
	} {
		clearEnv(t)
		collabEnv(t)
		for k, v := range set {
			t.Setenv(k, v)
		}
		_, err := config.Load()
		require.Error(t, err, name)
		for k := range set {
			assert.Contains(t, err.Error(), k, name)
		}
	}
}

func TestInternalAddrNotWildcard(t *testing.T) {
	for _, addr := range []string{":8790", "0.0.0.0:8790", "[::]:8790", "8790", "127.0.0.1", "[::ffff:0.0.0.0]:8790", "[::%lo]:8790",
		"localhost:8790", "api:8790", "8.8.8.8:8790", "169.254.1.1:8790", "127.0.0.1:0", "127.0.0.1:http"} {
		clearEnv(t)
		collabEnv(t)
		t.Setenv("INTERNAL_HTTP_ADDR", addr)
		_, err := config.Load()
		require.Error(t, err, addr)
		assert.Contains(t, err.Error(), "INTERNAL_HTTP_ADDR", addr)
	}
	for _, addr := range []string{"127.0.0.1:8790", "172.30.81.2:8790", "[::1]:8790", "[fd00::2]:8790"} {
		clearEnv(t)
		collabEnv(t)
		t.Setenv("INTERNAL_HTTP_ADDR", addr)
		c, err := config.Load()
		require.NoError(t, err, addr)
		assert.Equal(t, addr, c.InternalHTTPAddr)
	}
}

func TestCollabInternalURLNormalised(t *testing.T) {
	clearEnv(t)
	collabEnv(t)
	t.Setenv("COLLAB_INTERNAL_URL", "HTTP://Collab.Local:8784/")
	c, err := config.Load()
	require.NoError(t, err)
	assert.Equal(t, "http://collab.local:8784", c.CollabInternalURL)
}

// COLLAB_NOTIFY=off is for the E2E run that proves the 60 s re-check works
// alone (P23); a real deployment must not lose the pushes by accident.
func TestCollabNotifyOffOnlyOnLocalhost(t *testing.T) {
	load := func(baseURL, notify string) (config.Config, error) {
		clearEnv(t)
		collabEnv(t)
		t.Setenv("BASE_URL", baseURL)
		t.Setenv("COLLAB_NOTIFY", notify)
		return config.Load()
	}
	c, err := load("https://pm.example.co.id", "")
	require.NoError(t, err)
	assert.False(t, c.CollabNotifyOff)
	for _, u := range []string{"http://localhost:8780", "http://127.0.0.1:8780", "http://localhost"} {
		c, err := load(u, "off")
		require.NoError(t, err, u)
		assert.True(t, c.CollabNotifyOff, u)
	}
	for _, u := range []string{"https://pm.example.co.id", "http://pm.example.co.id", "http://localhost.example.co.id", "http://127.0.0.1.example.co.id:8780", "https://localhost:8780"} {
		_, err := load(u, "off")
		if assert.Error(t, err, u) {
			assert.Contains(t, err.Error(), "COLLAB_NOTIFY", u)
		}
	}
	_, err = load("http://localhost:8780", "false")
	if assert.Error(t, err, "a typo must not pass for either") {
		assert.Contains(t, err.Error(), "COLLAB_NOTIFY")
	}
}
