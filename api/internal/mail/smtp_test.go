package mail_test

import (
	"context"
	"os"
	"testing"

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
