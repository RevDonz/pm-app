package mail_test

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"pmapp/internal/mail"
)

func TestSubjects(t *testing.T) {
	r := newRenderer()
	cases := []struct {
		kind    string
		data    any
		subject string
	}{
		{"invite", mail.InviteData{Link: "http://x/i"}, "Undangan bergabung ke PM App"},
		{"password_reset", mail.PasswordResetData{Link: "http://x/p"}, "Atur ulang password PM App"},
		{"awaiting_confirmation", mail.AwaitingData{Key: "BIL-1", Title: "Judul", Link: "http://x/r", ExpiresAt: time.Now()}, "[BIL-1] Mohon konfirmasi: Judul"},
		{"developer_reply", mail.DeveloperReplyData{Key: "BIL-1", Title: "Judul", ReplyText: "hai", Link: "http://x/r"}, "[BIL-1] Balasan dari tim developer: Judul"},
		{"cancelled", mail.CancelledData{Key: "BIL-1", Title: "Judul"}, "[BIL-1] Permintaan dibatalkan: Judul"},
		{"api_token_created", mail.TokenCreatedData{Name: "Skrip", Scope: "read", Projects: "Semua proyek", IP: "192.0.2.1"}, "Token API baru untuk akun PM App Anda"},
		{"webhook_notice", mail.WebhookNoticeData{Action: mail.WebhookCreated, Project: "Billing\r\nBcc: x@y.z", Host: "h.example.com", Who: "Budi", At: time.Now()}, "Webhook baru di proyek Billing Bcc: x@y.z"},
		{"webhook_notice", mail.WebhookNoticeData{Action: mail.WebhookURLChanged, Host: "h.example.com", Who: "Budi", At: time.Now()}, "URL webhook diubah di proyek privat"},
		{"webhook_notice", mail.WebhookNoticeData{Action: mail.WebhookTakenOver, Project: "Billing", Host: "h.example.com", Who: "Budi", At: time.Now()}, "Webhook diambil alih di proyek Billing"},
		{"notification", mail.NotificationData{Key: "BIL-1", Title: "Judul", Summary: "Budi menugaskan Anda", Link: "http://x/n"}, "[BIL-1] Budi menugaskan Anda"},
	}
	for _, c := range cases {
		t.Run(c.kind, func(t *testing.T) {
			subject, html, text, err := r.Render(c.kind, c.data)
			require.NoError(t, err)
			require.Equal(t, c.subject, subject)
			require.NotEmpty(t, html)
			require.NotEmpty(t, text)
			require.Contains(t, html, "#5b4cf0")
		})
	}
}

func TestRenderMismatchedKindAndData(t *testing.T) {
	r := newRenderer()
	_, _, _, err := r.Render("invite", mail.CancelledData{Key: "A-1", Title: "x"})
	require.Error(t, err)
	_, _, _, err = r.Render("nope", mail.InviteData{})
	require.Error(t, err)
	_, _, _, err = r.Render("invite", nil)
	require.Error(t, err)
}

func TestAwaitingTemplateOmitsDescription(t *testing.T) {
	r := newRenderer()
	data := mail.AwaitingData{
		Key: "BIL-142", Title: "Perbaiki laporan bulanan", RequesterName: "Siti",
		Note: "Sudah diperbaiki, silakan dicek", Link: "http://localhost:8780/r/tok",
		ExpiresAt: time.Date(2026, 12, 17, 7, 30, 0, 0, time.UTC),
	}
	subject, html, text, err := r.Render("awaiting_confirmation", data)
	require.NoError(t, err)
	require.Contains(t, subject, "Perbaiki laporan bulanan")
	for _, body := range []string{html, text} {
		require.Contains(t, body, "Perbaiki laporan bulanan")
		require.Contains(t, body, "Sudah diperbaiki, silakan dicek")
		require.Contains(t, body, "http://localhost:8780/r/tok")
		require.Contains(t, body, "17 Des 2026, 14.30 WIB")
		require.NotContains(t, body, "stack trace rahasia")
	}
	// The data types carry no description field at all, so no code path can render one.
	for _, d := range []any{data, mail.DeveloperReplyData{}, mail.CancelledData{}} {
		for _, f := range fieldNames(d) {
			require.NotContains(t, strings.ToLower(f), "desc")
		}
	}
}

func TestHTMLEscapesUserText(t *testing.T) {
	r := newRenderer()
	_, html, text, err := r.Render("awaiting_confirmation", mail.AwaitingData{
		Key: "BIL-1", Title: "<script>alert(1)</script>", Note: `"><img src=x onerror=alert(2)>`,
		RequesterName: "<b>Siti</b>", Link: "http://x/r", ExpiresAt: time.Now(),
	})
	require.NoError(t, err)
	require.NotContains(t, html, "<script>")
	require.NotContains(t, html, "<img src=x")
	require.NotContains(t, html, "<b>Siti</b>")
	require.Contains(t, html, "&lt;script&gt;")
	require.Contains(t, text, "<script>alert(1)</script>") // plain text is not HTML-escaped
}

func TestSubjectStripsNewlines(t *testing.T) {
	r := newRenderer()
	subject, _, _, err := r.Render("cancelled", mail.CancelledData{Key: "A-1", Title: "baris1\r\nBcc: x@y.z"})
	require.NoError(t, err)
	require.NotContains(t, subject, "\n")
	require.NotContains(t, subject, "\r")
}

func TestJakartaDateFormat(t *testing.T) {
	require.Equal(t, "1 Agu 2026, 07.05 WIB", mail.FormatJakarta(time.Date(2026, 8, 1, 0, 5, 0, 0, time.UTC)))
}
