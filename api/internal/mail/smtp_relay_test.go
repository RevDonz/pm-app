package mail_test

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"pmapp/internal/config"
	"pmapp/internal/mail"
)

// relayServer knows its clients by IP: no AUTH, STARTTLS when offered. It
// records each command as "plain EHLO x" or "tls MAIL ...".
type relayServer struct {
	addr string
	pool *x509.CertPool
	mu   sync.Mutex
	log  []string
}

func (r *relayServer) lines() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.log...)
}

func startRelay(t *testing.T, host string, offerTLS bool) *relayServer {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{host}}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { ln.Close() })
	srv := &relayServer{addr: ln.Addr().String(), pool: x509.NewCertPool()}
	srv.pool.AddCert(cert)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { c.Close() }()
		r, mode := bufio.NewReader(c), "plain "
		reply := func(s string) { _, _ = c.Write([]byte(s + "\r\n")) }
		reply("220 relay ESMTP")
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimSpace(line)
			srv.mu.Lock()
			srv.log = append(srv.log, mode+line)
			srv.mu.Unlock()
			switch up := strings.ToUpper(line); {
			case strings.HasPrefix(up, "EHLO"):
				if offerTLS && mode == "plain " {
					reply("250-relay\r\n250 STARTTLS")
				} else {
					reply("250 relay")
				}
			case up == "STARTTLS":
				reply("220 go")
				tc := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
				c, r, mode = tc, bufio.NewReader(tc), "tls "
			case up == "DATA":
				reply("354 go")
				for {
					if l, err := r.ReadString('\n'); err != nil || l == ".\r\n" {
						break
					}
				}
				reply("250 queued")
			case up == "QUIT":
				reply("221 bye")
				return
			default:
				reply("250 ok")
			}
		}
	}()
	return srv
}

func sendVia(t *testing.T, srv *relayServer, host, baseURL string) error {
	t.Helper()
	s := mail.NewSMTPSenderWithTimeout(config.Config{SMTPHost: host, SMTPPort: 587, SMTPFrom: "PM App <pm@example.co.id>", BaseURL: baseURL}, 5*time.Second)
	mail.DialForTest(s, srv.addr, srv.pool)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.Send(ctx, "a@example.com", "s", "<p>rahasia</p>", "rahasia")
}

// A relay that knows this server by its IP address: no login, but nothing about
// the mail leaves in plaintext, and EHLO names the app's domain.
func TestSMTPRelayWithoutLoginUsesSTARTTLS(t *testing.T) {
	srv := startRelay(t, "relay.example.com", true)
	require.NoError(t, sendVia(t, srv, "relay.example.com", "https://pm.example.co.id"))
	var tlsMail bool
	for _, l := range srv.lines() {
		require.False(t, strings.HasPrefix(l, "plain MAIL") || strings.HasPrefix(l, "plain DATA"), l)
		require.NotContains(t, l, "AUTH")
		if strings.Contains(l, "EHLO") {
			require.Contains(t, l, "EHLO pm.example.co.id")
		}
		tlsMail = tlsMail || strings.HasPrefix(l, "tls MAIL")
	}
	require.True(t, tlsMail, srv.lines())
}

// No STARTTLS offered (or stripped on the way): refuse instead of sending reset links in plaintext.
func TestSMTPRelayWithoutSTARTTLSIsRefused(t *testing.T) {
	srv := startRelay(t, "relay.example.com", false)
	require.Error(t, sendVia(t, srv, "relay.example.com", "https://pm.example.co.id"))
	for _, l := range srv.lines() {
		require.NotContains(t, l, "MAIL FROM")
	}
}

// The relay's certificate must be its own.
func TestSMTPRelayWithWrongCertificateIsRefused(t *testing.T) {
	srv := startRelay(t, "lain.example.com", true)
	require.Error(t, sendVia(t, srv, "relay.example.com", "https://pm.example.co.id"))
	for _, l := range srv.lines() {
		require.NotContains(t, l, "MAIL FROM")
	}
}

// Mailpit on this machine keeps plain SMTP.
func TestSMTPLocalHostStaysPlain(t *testing.T) {
	srv := startRelay(t, "localhost", false)
	require.NoError(t, sendVia(t, srv, "localhost", "http://localhost:8780"))
	for _, h := range []string{"localhost", "127.0.0.1", "::1"} {
		require.True(t, mail.IsLocalHost(h), h)
	}
	for _, h := range []string{"", "mail", "smtp-relay.gmail.com", "10.0.0.5", "localhost.example.com"} {
		require.False(t, mail.IsLocalHost(h), h)
	}
}

func TestHeloName(t *testing.T) {
	for in, want := range map[string]string{"https://pm.example.co.id": "pm.example.co.id", "https://pm.example.co.id:8443/x": "pm.example.co.id", "http://localhost:8780": "", "http://10.0.0.5:8780": "", "": "", "://": ""} {
		require.Equal(t, want, mail.HeloName(in), in)
	}
}
