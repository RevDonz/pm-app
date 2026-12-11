package mail

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"time"

	gomail "github.com/wneessen/go-mail"

	"pmapp/internal/config"
)

// SMTPTimeout bounds the SMTP dial and each protocol exchange.
const SMTPTimeout = 30 * time.Second

type smtpSender struct {
	timeout  time.Duration
	host     string
	port     int
	username string
	password string
	from     string
	// implicitTLS is true for port 465 (TLS from the first byte); rootCAs is test-only.
	implicitTLS bool
	rootCAs     *x509.CertPool
}

// NewSMTPSender builds a Sender from config. Port 587 uses STARTTLS, 465
// implicit TLS; with no username it sends plain and unauthenticated (Mailpit).
func NewSMTPSender(cfg config.Config) Sender { return NewSMTPSenderWithTimeout(cfg, SMTPTimeout) }

// NewSMTPSenderWithTimeout is NewSMTPSender with a custom timeout (tests).
func NewSMTPSenderWithTimeout(cfg config.Config, d time.Duration) Sender {
	return &smtpSender{timeout: d, host: cfg.SMTPHost, port: cfg.SMTPPort, username: cfg.SMTPUsername, password: cfg.SMTPPassword, from: cfg.SMTPFrom, implicitTLS: cfg.SMTPPort == 465}
}

func (s *smtpSender) Send(ctx context.Context, to, subject, html, text string) error {
	// go-mail only bounds the dial with ctx; afterwards each exchange gets its
	// own deadline, so a server dripping bytes could hold a send far past the
	// budget (and past the outbox lease). Close the socket when ctx ends.
	var stops []func() bool
	defer func() {
		for _, stop := range stops {
			stop()
		}
	}()
	dial := func(dctx context.Context, network, addr string) (net.Conn, error) {
		var conn net.Conn
		var err error
		if s.username != "" && s.implicitTLS {
			conn, err = (&tls.Dialer{Config: &tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12, RootCAs: s.rootCAs}}).DialContext(dctx, network, addr)
		} else {
			conn, err = (&net.Dialer{}).DialContext(dctx, network, addr)
		}
		if err == nil {
			stops = append(stops, context.AfterFunc(ctx, func() { _ = conn.Close() }))
		}
		return conn, err
	}
	opts := []gomail.Option{gomail.WithPort(s.port), gomail.WithTimeout(s.timeout), gomail.WithDialContextFunc(dial)}
	switch {
	case s.username == "":
		opts = append(opts, gomail.WithTLSPolicy(gomail.NoTLS))
	case s.implicitTLS:
		opts = append(opts, gomail.WithSSL())
	default:
		opts = append(opts, gomail.WithTLSPolicy(gomail.TLSMandatory))
	}
	if s.username != "" {
		auth := gomail.WithSMTPAuth(gomail.SMTPAuthAutoDiscover)
		if s.implicitTLS {
			// go-mail marks a connection as encrypted only when it made the TLS
			// dial itself, and we dial (to be able to close the socket), so
			// auto-discovery would offer SCRAM/CRAM only. The connection is TLS:
			// state go-mail's own encrypted preference order explicitly.
			auth = gomail.WithOpportunisticSMTPAuth(
				gomail.SMTPAuthSCRAMSHA256PLUS, gomail.SMTPAuthSCRAMSHA256, gomail.SMTPAuthSCRAMSHA1PLUS, gomail.SMTPAuthSCRAMSHA1,
				gomail.SMTPAuthNTLM, gomail.SMTPAuthCramMD5, gomail.SMTPAuthPlain, gomail.SMTPAuthLogin)
		}
		opts = append(opts, auth, gomail.WithUsername(s.username), gomail.WithPassword(s.password))
	}
	c, err := gomail.NewClient(s.host, opts...)
	if err != nil {
		return fmt.Errorf("smtp client: %w", err)
	}
	m := gomail.NewMsg()
	if err := m.From(s.from); err != nil {
		return fmt.Errorf("smtp from: %w", err)
	}
	if err := m.To(to); err != nil {
		return fmt.Errorf("smtp to: %w", err)
	}
	m.Subject(subject)
	m.SetBodyString(gomail.TypeTextPlain, text)
	m.AddAlternativeString(gomail.TypeTextHTML, html)
	if err := c.DialAndSendWithContext(ctx, m); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("smtp send: %w", ctx.Err())
		}
		return fmt.Errorf("smtp send: %w", err)
	}
	return nil
}
