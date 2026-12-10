package config_test

import (
	"net/netip"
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
