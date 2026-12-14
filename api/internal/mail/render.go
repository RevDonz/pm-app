// Package mail implements the transactional email outbox, its worker, SMTP
// delivery and the email templates.
package mail

import (
	"bytes"
	"embed"
	"fmt"
	htmltemplate "html/template"
	"strings"
	texttemplate "text/template"
	"time"
	_ "time/tzdata" // distroless images have no zoneinfo
)

//go:embed templates/*.html
var templatesFS embed.FS

// Template data per kind. Requester-facing kinds (awaiting_confirmation,
// developer_reply, cancelled) deliberately have no description field (spec 6.3).
type (
	InviteData        struct{ Link string }
	PasswordResetData struct{ Link string }
	AwaitingData      struct {
		Key, Title, RequesterName, Note, Link string
		ExpiresAt                             time.Time
	}
	DeveloperReplyData struct{ Key, Title, RequesterName, ReplyText, Link string }
	CancelledData      struct{ Key, Title, RequesterName string }
	// NotificationData: a non-empty Subject is the whole email subject (a page
	// notification has no item key); empty keeps "[Key] Summary". LinkLabel is
	// the button; empty is "Buka task".
	NotificationData struct{ Key, Title, Summary, Text, Link, Subject, LinkLabel string }
	// TokenCreatedData tells an owner that an API token was made. Scope is
	// "read" or "write"; Projects is "Semua proyek" or the comma-joined keys.
	// It never carries the token.
	TokenCreatedData struct {
		Name, Scope, Projects, IP string
		At                        time.Time
	}
	// WebhookNoticeData tells someone that a project's webhook was created,
	// got a new URL or was taken over (Action: WebhookCreated, …). Who did it,
	// At when. Host is the URL's host only, never the URL: its path may be a
	// credential. PreviousOwner marks the copy for the owner who lost the
	// webhook; Project is empty there when they cannot see the project, and
	// then Host is too for WebhookURLChanged.
	WebhookNoticeData struct {
		Action, Project, Host, Who string
		At                         time.Time
		PreviousOwner              bool
	}
)

// WebhookNoticeData actions.
const (
	WebhookCreated    = "created"
	WebhookURLChanged = "url_changed"
	WebhookTakenOver  = "taken_over"
)

var webhookNoticeTitles = map[string]string{
	WebhookCreated: "Webhook baru", WebhookURLChanged: "URL webhook diubah", WebhookTakenOver: "Webhook diambil alih",
}

type view struct {
	AppName, BaseURL string
	D                any
}

var jakarta = func() *time.Location {
	loc, err := time.LoadLocation("Asia/Jakarta")
	if err != nil {
		return time.FixedZone("WIB", 7*3600)
	}
	return loc
}()

var monthsID = [...]string{"Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"}

// FormatJakarta renders t as e.g. "17 Des 2026, 14.30 WIB".
func FormatJakarta(t time.Time) string {
	t = t.In(jakarta)
	return fmt.Sprintf("%d %s %d, %02d.%02d WIB", t.Day(), monthsID[t.Month()-1], t.Year(), t.Hour(), t.Minute())
}

type kindSpec struct {
	html    *htmltemplate.Template
	text    *texttemplate.Template
	subject func(appName string, d any) (string, bool) // ok=false when d has the wrong type
}

// Renderer renders subject, HTML and text for each email kind.
type Renderer struct {
	appName, baseURL string
	kinds            map[string]kindSpec
}

const textFooter = "\n--\nEmail ini dikirim otomatis oleh {{.AppName}}.\n"

var textBodies = map[string]string{
	"invite": `Anda diundang untuk bergabung ke {{.AppName}}.
Buka tautan ini untuk membuat akun (berlaku 7 hari):
{{.D.Link}}
`,
	"password_reset": `Kami menerima permintaan untuk mengatur ulang password akun {{.AppName}} Anda.
Buka tautan ini (berlaku 1 jam). Abaikan email ini jika bukan Anda yang meminta:
{{.D.Link}}
`,
	"awaiting_confirmation": `[{{.D.Key}}] {{.D.Title}}

{{if .D.RequesterName}}Halo {{.D.RequesterName}}, tim{{else}}Tim{{end}} kami sudah menyelesaikan permintaan Anda. Mohon periksa dan konfirmasi apakah sudah sesuai.
{{if .D.Note}}
Catatan dari developer:
{{.D.Note}}
{{end}}
Buka dan konfirmasi:
{{.D.Link}}

Tanpa respons sampai {{jakarta .D.ExpiresAt}}, permintaan ini ditutup otomatis sebagai selesai.
`,
	"developer_reply": `[{{.D.Key}}] {{.D.Title}}

{{if .D.RequesterName}}Halo {{.D.RequesterName}}, tim{{else}}Tim{{end}} developer membalas permintaan Anda:

{{.D.ReplyText}}

Buka dan balas:
{{.D.Link}}
`,
	"cancelled": `[{{.D.Key}}] {{.D.Title}}

{{if .D.RequesterName}}Halo {{.D.RequesterName}}, permintaan{{else}}Permintaan{{end}} Anda ini telah dibatalkan oleh tim. Tidak ada tindakan yang perlu Anda lakukan.
`,
	"notification": `[{{.D.Key}}] {{.D.Title}}

{{.D.Summary}}
{{if .D.Text}}
{{.D.Text}}
{{end}}
{{or .D.LinkLabel "Buka task"}}:
{{.D.Link}}
`,
	"api_token_created": `Token API baru dibuat untuk akun Anda: {{.D.Name}}, {{if eq .D.Scope "write"}}Baca dan tulis{{else}}Baca saja{{end}}, {{.D.Projects}}, dari IP {{.D.IP}} pada {{jakarta .D.At}}. Bila bukan Anda, cabut token di Pengaturan dan reset password.
`,
	"webhook_notice": `{{if .D.PreviousOwner}}Webhook milik Anda di {{if .D.Project}}proyek {{line .D.Project}}{{else}}sebuah proyek privat{{end}} {{if eq .D.Action "url_changed"}}diubah alamatnya{{else}}diambil alih{{end}} oleh {{line .D.Who}} pada {{jakarta .D.At}}. Event proyek itu kini dikirim ke {{if .D.Host}}{{line .D.Host}}{{else}}alamat lain{{end}}.

{{line .D.Who}} sekarang pemilik webhook itu. Bila ini tidak seharusnya terjadi, hubungi admin proyek.
{{else}}{{if eq .D.Action "created"}}Webhook baru dibuat{{else if eq .D.Action "url_changed"}}URL webhook diubah{{else}}Webhook diambil alih{{end}} lewat akun Anda ({{line .D.Who}}) di proyek {{line .D.Project}} pada {{jakarta .D.At}}. Event proyek itu dikirim ke {{line .D.Host}}.

Bila bukan Anda, hapus webhook itu di Pengaturan proyek dan reset password.
{{end}}`,
}

// oneLine collapses CR/LF so user text cannot inject headers into a subject,
// or lines into a body that uses it ("line" in the templates).
func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func subjectFn[T any](f func(app string, d T) string) func(string, any) (string, bool) {
	return func(app string, d any) (string, bool) {
		v, ok := d.(T)
		if !ok {
			return "", false
		}
		return oneLine(f(app, v)), true
	}
}

// NewRenderer parses the embedded templates. It panics on a broken template,
// which is a programming error caught by tests.
func NewRenderer(appName, baseURL string) *Renderer {
	subjects := map[string]func(string, any) (string, bool){
		"invite":         subjectFn(func(app string, _ InviteData) string { return "Undangan bergabung ke " + app }),
		"password_reset": subjectFn(func(app string, _ PasswordResetData) string { return "Atur ulang password " + app }),
		"awaiting_confirmation": subjectFn(func(_ string, d AwaitingData) string {
			return fmt.Sprintf("[%s] Mohon konfirmasi: %s", d.Key, d.Title)
		}),
		"developer_reply": subjectFn(func(_ string, d DeveloperReplyData) string {
			return fmt.Sprintf("[%s] Balasan dari tim developer: %s", d.Key, d.Title)
		}),
		"cancelled": subjectFn(func(_ string, d CancelledData) string {
			return fmt.Sprintf("[%s] Permintaan dibatalkan: %s", d.Key, d.Title)
		}),
		"notification": subjectFn(func(_ string, d NotificationData) string {
			// A whitespace-only override would yield an empty subject after
			// oneLine: fall back to the item form instead.
			if oneLine(d.Subject) != "" {
				return d.Subject
			}
			return fmt.Sprintf("[%s] %s", d.Key, d.Summary)
		}),
		"api_token_created": subjectFn(func(app string, _ TokenCreatedData) string {
			return "Token API baru untuk akun " + app + " Anda"
		}),
		"webhook_notice": subjectFn(func(_ string, d WebhookNoticeData) string {
			if d.Project == "" {
				return webhookNoticeTitles[d.Action] + " di proyek privat"
			}
			return webhookNoticeTitles[d.Action] + " di proyek " + d.Project
		}),
	}
	r := &Renderer{appName: appName, baseURL: baseURL, kinds: map[string]kindSpec{}}
	for kind, subj := range subjects {
		h := htmltemplate.Must(htmltemplate.New(kind).Funcs(htmltemplate.FuncMap{"jakarta": FormatJakarta, "line": oneLine}).
			ParseFS(templatesFS, "templates/layout.html", "templates/"+kind+".html"))
		t := texttemplate.Must(texttemplate.New(kind).Funcs(texttemplate.FuncMap{"jakarta": FormatJakarta, "line": oneLine}).
			Parse(textBodies[kind] + textFooter))
		r.kinds[kind] = kindSpec{html: h, text: t, subject: subj}
	}
	return r
}

// AppName is the APP_NAME shown in emails and on the public requester page.
func (r *Renderer) AppName() string { return r.appName }

// Render returns subject, HTML and text for kind. data must be the matching
// typed struct; any mismatch is an error.
func (r *Renderer) Render(kind string, data any) (subject, html, text string, err error) {
	k, ok := r.kinds[kind]
	if !ok {
		return "", "", "", fmt.Errorf("mail: unknown kind %q", kind)
	}
	subject, ok = k.subject(r.appName, data)
	if !ok {
		return "", "", "", fmt.Errorf("mail: kind %q does not accept data of type %T", kind, data)
	}
	v := view{AppName: r.appName, BaseURL: r.baseURL, D: data}
	var hb, tb bytes.Buffer
	if err := k.html.ExecuteTemplate(&hb, "layout", v); err != nil {
		return "", "", "", fmt.Errorf("mail: render html %s: %w", kind, err)
	}
	if err := k.text.Execute(&tb, v); err != nil {
		return "", "", "", fmt.Errorf("mail: render text %s: %w", kind, err)
	}
	return subject, hb.String(), tb.String(), nil
}
