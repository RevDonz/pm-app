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
