// Package config loads api settings from environment variables.
package config

import (
	"errors"
	"fmt"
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
	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}
	return c, nil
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
