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

	// Collaborative pages (§5.6.4, G73). All five set: the collab server is
	// on; all empty: pages run in read mode (G50). InternalHTTPAddr is the
	// api's internal listener (collab → Go, never routed by Caddy);
	// CollabInternalURL is collab's internal listener (Go → collab). Each
	// direction and the token signer has its own secret.
	InternalHTTPAddr  string
	CollabInternalURL string
	CollabTokenSecret string
	CollabToAPISecret string
	APIToCollabSecret string
	// CollabNotifyOff (COLLAB_NOTIFY=off) stops the Go → collab pushes, so a
	// test can show that collab's 60 s re-check works alone (P23). Dev only.
	CollabNotifyOff bool
}

// minCollabSecret is the shortest accepted collab secret, in bytes.
const minCollabSecret = 32

// CollabEnabled reports whether the collab variables are set (Load accepts
// only all five or none).
func (c Config) CollabEnabled() bool { return c.InternalHTTPAddr != "" }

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

		InternalHTTPAddr:  os.Getenv("INTERNAL_HTTP_ADDR"),
		CollabInternalURL: os.Getenv("COLLAB_INTERNAL_URL"),
		CollabTokenSecret: os.Getenv("COLLAB_TOKEN_SECRET"),
		CollabToAPISecret: os.Getenv("COLLAB_TO_API_SECRET"),
		APIToCollabSecret: os.Getenv("API_TO_COLLAB_SECRET"),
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
	errs = append(errs, c.checkCollab()...)
	switch os.Getenv("COLLAB_NOTIFY") {
	case "":
	case "off":
		if !localBaseURL(c) {
			errs = append(errs, errors.New("COLLAB_NOTIFY=off is for tests: it needs a BASE_URL on http://localhost or http://127.0.0.1"))
		}
		c.CollabNotifyOff = true
	default:
		errs = append(errs, errors.New("COLLAB_NOTIFY must be empty or off"))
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

// localBaseURL reports whether the app is served to this machine only, over
// plain http: the gate of settings that only a test may use.
func localBaseURL(c Config) bool {
	u, err := url.Parse(c.BaseURL)
	return err == nil && u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1")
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

// checkCollab applies the collab rules (3b Global Constraints): all five
// variables or none; each secret at least 32 bytes, not a ganti- placeholder,
// and pairwise different; INTERNAL_HTTP_ADDR per checkInternalAddr;
// COLLAB_INTERNAL_URL an origin like BASE_URL (normalizeBaseURL), stored
// normalised.
func (c *Config) checkCollab() []error {
	vars := []struct{ name, val string }{
		{"INTERNAL_HTTP_ADDR", c.InternalHTTPAddr}, {"COLLAB_INTERNAL_URL", c.CollabInternalURL},
		{"COLLAB_TOKEN_SECRET", c.CollabTokenSecret}, {"COLLAB_TO_API_SECRET", c.CollabToAPISecret},
		{"API_TO_COLLAB_SECRET", c.APIToCollabSecret},
	}
	var set, missing []string
	for _, v := range vars {
		if v.val == "" {
			missing = append(missing, v.name)
		} else {
			set = append(set, v.name)
		}
	}
	if len(set) == 0 {
		return nil
	}
	if len(missing) > 0 {
		return []error{fmt.Errorf("collab: %s set but %s missing: set all five or none (none = pages in read mode)",
			strings.Join(set, ", "), strings.Join(missing, ", "))}
	}
	var errs []error
	if err := checkInternalAddr(c.InternalHTTPAddr); err != nil {
		errs = append(errs, fmt.Errorf("INTERNAL_HTTP_ADDR %q: %w", c.InternalHTTPAddr, err))
	}
	// The value is not echoed: it may carry userinfo.
	if u, err := normalizeBaseURL(c.CollabInternalURL); err != nil {
		errs = append(errs, fmt.Errorf("COLLAB_INTERNAL_URL: %w", err))
	} else {
		c.CollabInternalURL = u
	}
	secrets := vars[2:]
	for i, s := range secrets {
		switch {
		case strings.HasPrefix(s.val, placeholderPrefix):
			errs = append(errs, fmt.Errorf("%s is still the .env.example placeholder (ganti-...): set a real secret", s.name))
		case len(s.val) < minCollabSecret:
			errs = append(errs, fmt.Errorf("%s must be at least %d bytes", s.name, minCollabSecret))
		}
		for _, o := range secrets[i+1:] {
			if s.val == o.val {
				errs = append(errs, fmt.Errorf("%s and %s must be different secrets", s.name, o.name))
			}
		}
	}
	return errs
}

// checkInternalAddr requires an IP literal and a port from 1 to 65535, and
// accepts only loopback and private addresses: the internal listener must
// not be reachable from outside, so wildcards (also IPv4-mapped or zoned)
// and public addresses are refused, and so are host names (they could
// resolve to anything).
func checkInternalAddr(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("must be ip:port")
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return errors.New("must have a port from 1 to 65535")
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return errors.New("must name an IP address (127.0.0.1 in dev), not a host name or every interface")
	}
	ip = ip.WithZone("").Unmap()
	if ip.IsUnspecified() {
		return errors.New("must not listen on every interface: name the address (127.0.0.1 in dev)")
	}
	if !ip.IsLoopback() && !ip.IsPrivate() {
		return errors.New("must be a loopback or private address")
	}
	return nil
}
