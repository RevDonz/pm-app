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
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"pmapp/internal/config"
	"pmapp/internal/mail"
)

// Set MAILPIT_SMTP=localhost:1785 (dev Mailpit) to run.
func TestSMTPSenderToMailpit(t *testing.T) {
	if os.Getenv("MAILPIT_SMTP") == "" {
		t.Skip("MAILPIT_SMTP not set")
	}
	s := mail.NewSMTPSender(config.Config{SMTPHost: "localhost", SMTPPort: 1785, SMTPFrom: "pm-app@localhost"})
	require.NoError(t, s.Send(context.Background(), "tester@example.com", "Uji kirim", "<p>halo</p>", "halo"))
}

func TestSMTPTimeoutIs30s(t *testing.T) {
	require.Equal(t, 30*time.Second, mail.SMTPTimeout)
}

// A server that accepts the connection and never speaks must not hang the sender.
func TestSMTPSilentServerTimesOut(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	port := ln.Addr().(*net.TCPAddr).Port
	s := mail.NewSMTPSenderWithTimeout(config.Config{SMTPHost: "127.0.0.1", SMTPPort: port, SMTPFrom: "pm-app@localhost"}, 200*time.Millisecond)
	start := time.Now()
	err = s.Send(context.Background(), "a@example.com", "s", "<p>h</p>", "h")
	require.Error(t, err)
	require.Less(t, time.Since(start), 2*time.Second)
}

// A server that greets and then drips one byte per 100 ms never trips a
// per-exchange deadline; only the overall ctx budget may end the send, and the
// socket must be closed when it does.
func TestSMTPSlowDripServerHonoursOverallBudget(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()
	closed := make(chan struct{})
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = c.Write([]byte("220 hi\r\n"))
		for {
			// Client commands are ignored; drip a never-ending reply line.
			if _, err := c.Write([]byte("2")); err != nil {
				close(closed)
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	}()
	port := ln.Addr().(*net.TCPAddr).Port
	s := mail.NewSMTPSenderWithTimeout(config.Config{SMTPHost: "127.0.0.1", SMTPPort: port, SMTPFrom: "pm-app@localhost"}, 30*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	err = s.Send(ctx, "a@example.com", "s", "<p>h</p>", "h")
	require.Error(t, err)
	require.Less(t, time.Since(start), 1500*time.Millisecond)
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("socket was not closed after the budget expired")
	}
}

// fakeImplicitTLSServer is an SMTPS server that offers only AUTH PLAIN LOGIN,
// requires auth before MAIL and records the outcome.
type fakeImplicitTLSServer struct {
	port     int
	pool     *x509.CertPool
	authMech chan string
	gotData  chan struct{}
}

func startFakeImplicitTLSServer(t *testing.T) *fakeImplicitTLSServer {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	tpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
	require.NoError(t, err)
	t.Cleanup(func() { ln.Close() })
	srv := &fakeImplicitTLSServer{port: ln.Addr().(*net.TCPAddr).Port, pool: pool, authMech: make(chan string, 1), gotData: make(chan struct{}, 1)}
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		r := bufio.NewReader(c)
		reply := func(s string) { _, _ = c.Write([]byte(s + "\r\n")) }
		reply("220 fake ESMTP")
		authed := false
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimSpace(line)
			up := strings.ToUpper(line)
			switch {
			case strings.HasPrefix(up, "EHLO"):
				reply("250-fake\r\n250-8BITMIME\r\n250 AUTH PLAIN LOGIN")
			case strings.HasPrefix(up, "AUTH PLAIN"):
				if strings.Fields(line)[len(strings.Fields(line))-1] == "PLAIN" {
					reply("334 ")
					_, _ = r.ReadString('\n')
				}
				authed = true
				srv.authMech <- "PLAIN"
				reply("235 ok")
			case strings.HasPrefix(up, "AUTH LOGIN"):
				reply("334 VXNlcm5hbWU6")
				_, _ = r.ReadString('\n')
				reply("334 UGFzc3dvcmQ6")
				_, _ = r.ReadString('\n')
				authed = true
				srv.authMech <- "LOGIN"
				reply("235 ok")
			case strings.HasPrefix(up, "MAIL"), strings.HasPrefix(up, "RCPT"):
				if !authed {
					reply("530 auth required")
					continue
				}
				reply("250 ok")
			case up == "DATA":
				reply("354 go")
				for {
					l, err := r.ReadString('\n')
					if err != nil || l == ".\r\n" {
						break
					}
				}
				srv.gotData <- struct{}{}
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

// Implicit TLS (port 465) must still discover PLAIN/LOGIN auth, as before the
// socket-closing dialer was added.
func TestSMTPImplicitTLSAuthenticatesWithPlainOrLogin(t *testing.T) {
	srv := startFakeImplicitTLSServer(t)
	s := mail.NewSMTPSenderWithTimeout(config.Config{
		SMTPHost: "127.0.0.1", SMTPPort: srv.port, SMTPUsername: "u", SMTPPassword: "p", SMTPFrom: "pm-app@localhost",
	}, 5*time.Second)
	mail.UseImplicitTLSForTest(s, srv.pool)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	require.NoError(t, s.Send(ctx, "a@example.com", "s", "<p>h</p>", "h"))
	select {
	case m := <-srv.authMech:
		require.Contains(t, []string{"PLAIN", "LOGIN"}, m)
	default:
		t.Fatal("server saw no AUTH")
	}
	select {
	case <-srv.gotData:
	default:
		t.Fatal("message was not delivered")
	}
}
