package mail_test

import (
	"context"
	"net"
	"os"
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
