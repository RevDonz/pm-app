// Package config loads api settings from environment variables.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
)

const placeholderPrefix = "ganti-"

const defaultTrustedProxies = "127.0.0.1/32,::1/128,172.16.0.0/12"

type Config struct {
	DatabaseURL    string
	HTTPAddr       string
	BaseURL        string
	AppName        string
	SMTPHost       string
	SMTPPort       int
	SMTPUsername   string
	SMTPPassword   string
	SMTPFrom       string
	CookieSecure   bool
	UploadDir      string
	TrustedProxies []netip.Prefix
	// WebhookAllow is WEBHOOK_ALLOW_HOSTS, comma-separated and trimmed; main
	// turns it into a webhooks.AllowList with webhooks.ParseAllowHosts.
	WebhookAllow []string
	// WebhookTestLoopback (WEBHOOK_TEST_LOOPBACK=1) lets webhooks reach
	// loopback, for dev and E2E only: refused unless BASE_URL is local.
	WebhookTestLoopback bool
}

// Load reads configuration from the environment. DATABASE_URL and BASE_URL are required.
func Load() (Config, error) {
	c := Config{
		DatabaseURL:  os.Getenv("DATABASE_URL"),
		HTTPAddr:     getenv("HTTP_ADDR", ":8781"),
		BaseURL:      os.Getenv("BASE_URL"),
		AppName:      getenv("APP_NAME", "pm-app"),
		SMTPHost:     os.Getenv("SMTP_HOST"),
		SMTPUsername: os.Getenv("SMTP_USERNAME"),
		SMTPPassword: os.Getenv("SMTP_PASSWORD"),
		SMTPFrom:     os.Getenv("SMTP_FROM"),
		UploadDir:    os.Getenv("UPLOAD_DIR"),
	}
	var errs []error
	if c.DatabaseURL == "" {
		errs = append(errs, errors.New("DATABASE_URL is required"))
	}
	if c.BaseURL == "" {
		errs = append(errs, errors.New("BASE_URL is required"))
	} else if u, err := normalizeBaseURL(c.BaseURL); err != nil {
		errs = append(errs, fmt.Errorf("BASE_URL %q: %w", c.BaseURL, err))
	} else {
		c.BaseURL = u
	}
	if c.SMTPHost != "" {
		if strings.TrimSpace(c.SMTPFrom) == "" {
			errs = append(errs, errors.New("SMTP_FROM is required when SMTP_HOST is set"))
		} else if _, err := mail.ParseAddress(c.SMTPFrom); err != nil {
			errs = append(errs, fmt.Errorf("SMTP_FROM %q is not a valid email address", c.SMTPFrom))
		}
	}
	if v := os.Getenv("SMTP_PORT"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 65535 {
			errs = append(errs, fmt.Errorf("SMTP_PORT %q is not a valid port", v))
		}
		c.SMTPPort = n
	}
	if v := os.Getenv("COOKIE_SECURE"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			errs = append(errs, fmt.Errorf("COOKIE_SECURE %q is not a valid bool", v))
		}
		c.CookieSecure = b
	}
	// Placeholders copied from .env.example must never run in production.
	if u, err := url.Parse(c.DatabaseURL); err == nil && u.User != nil {
		if pw, _ := u.User.Password(); strings.HasPrefix(pw, placeholderPrefix) {
			errs = append(errs, errors.New("POSTGRES_PASSWORD is still the .env.example placeholder (ganti-...): set a real secret"))
		}
	}
	if c.SMTPUsername != "" && strings.HasPrefix(c.SMTPPassword, placeholderPrefix) {
		errs = append(errs, errors.New("SMTP_PASSWORD is still the .env.example placeholder (ganti-...): set a real secret"))
	}
	proxies, err := parseCIDRs(getenv("TRUSTED_PROXIES", defaultTrustedProxies))
	if err != nil {
		errs = append(errs, fmt.Errorf("TRUSTED_PROXIES: %w", err))
	}
	c.TrustedProxies = proxies
	for _, part := range strings.Split(os.Getenv("WEBHOOK_ALLOW_HOSTS"), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if err := checkAllowHost(part); err != nil {
			errs = append(errs, fmt.Errorf("WEBHOOK_ALLOW_HOSTS entry %q: %w", part, err))
			continue
		}
		c.WebhookAllow = append(c.WebhookAllow, part)
	}
	switch v := os.Getenv("WEBHOOK_TEST_LOOPBACK"); v {
	case "", "0":
	case "1":
		c.WebhookTestLoopback = true
		if !localBaseURL(c) {
			errs = append(errs, errors.New("WEBHOOK_TEST_LOOPBACK=1 is for dev and E2E only: BASE_URL must be http://localhost or http://127.0.0.1"))
		}
	default:
		errs = append(errs, fmt.Errorf("WEBHOOK_TEST_LOOPBACK %q must be 1 or unset", v))
	}
	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}
	return c, nil
}

// normalizeBaseURL returns BASE_URL as a browser serialises an Origin:
// lowercase scheme and host, no default port (:80 http, :443 https), no
// trailing slash. The Origin check compares against this exact string, and
// links in emails are built from it. A path, query, fragment or userinfo is
// rejected: the app is served from the root of its origin.
func normalizeBaseURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", errors.New("not a valid URL")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("must start with http:// or https://")
	}
	if u.Host == "" || u.Hostname() == "" {
		return "", errors.New("has no host")
	}
	if u.User != nil {
		return "", errors.New("must not contain user info")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.Contains(raw, "#") {
		return "", errors.New("must be scheme://host[:port] without a path, query or fragment")
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") { // IPv6 literal
		host = "[" + host + "]"
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		host += ":" + port
	}
	return scheme + "://" + host, nil
}

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func parseCIDRs(s string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		p, err := netip.ParsePrefix(part)
		if err != nil {
			return nil, fmt.Errorf("invalid CIDR %q", part)
		}
		out = append(out, p)
	}
	return out, nil
}

// localBaseURL reports a dev/E2E deployment: BASE_URL (already normalised)
// is http://localhost or http://127.0.0.1, with any port. Switches that
// weaken a guard for tests (WEBHOOK_TEST_LOOPBACK) require it.
func localBaseURL(c Config) bool {
	u, err := url.Parse(c.BaseURL)
	if err != nil || u.Scheme != "http" {
		return false
	}
	h := u.Hostname()
	return h == "localhost" || h == "127.0.0.1"
}

// checkAllowHost validates one WEBHOOK_ALLOW_HOSTS entry with the rules of
// webhooks.ParseAllowHosts ("host", "host:port", "[v6]:port", a bare IP, or
// a CIDR in network form). config does not import webhooks;
// webhooks.TestParseAllowHostsAgreesWithConfig keeps the two in step.
func checkAllowHost(s string) error {
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return errors.New("not a CIDR")
		}
		if p.Addr().Is4In6() || p != p.Masked() {
			return errors.New("CIDR must be a network address (host bits zero, no IPv4-mapped form)")
		}
		return nil
	}
	if a, err := netip.ParseAddr(s); err == nil {
		if a.Zone() != "" || a.Is4In6() {
			return errors.New("IP with a zone or in IPv4-mapped form")
		}
		return nil
	}
	host, bracketed := s, strings.HasPrefix(s, "[")
	if h, p, err := net.SplitHostPort(s); err == nil {
		if n, err := strconv.ParseUint(p, 10, 16); err != nil || n == 0 {
			return errors.New("port must be 1-65535")
		}
		host = h
	} else if bracketed && strings.HasSuffix(s, "]") {
		host = s[1 : len(s)-1]
	}
	if a, err := netip.ParseAddr(host); err == nil {
		if a.Zone() != "" || a.Is4In6() || bracketed != a.Is6() {
			return errors.New("brackets only around an IPv6 literal, without a zone")
		}
		return nil
	}
	if bracketed {
		return errors.New("brackets only around an IPv6 literal")
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "" || len(host) > 253 {
		return errors.New("not a host name")
	}
	labels := strings.Split(host, ".")
	for _, l := range labels {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return errors.New("not a host name")
		}
		for i := 0; i < len(l); i++ {
			c := l[i]
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
				return errors.New("not a host name")
			}
		}
	}
	if strings.Trim(labels[len(labels)-1], "0123456789") == "" {
		return errors.New("not a host name")
	}
	return nil
}
