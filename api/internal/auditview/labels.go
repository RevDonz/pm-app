package auditview

import (
	"fmt"
	"sort"
	"strings"
)

// Labels are the Indonesian names of the actions, the single source for the
// viewer and the CSV. An action not listed (a task activity kind the app
// gains later) shows its raw code.
var Labels = map[string]string{
	"auth.login_ok":                 "Masuk",
	"auth.login_failed":             "Gagal masuk",
	"auth.logout":                   "Keluar",
	"auth.password_reset_requested": "Minta atur ulang password",
	"auth.password_reset_done":      "Password diatur ulang",
	"auth.password_changed":         "Password diubah",
	"member.invite_created":         "Undangan dibuat",
	"member.invite_accepted":        "Undangan diterima",
	"member.role_changed":           "Peran diubah",
	"member.deactivated":            "Pengguna dinonaktifkan",
	"member.reactivated":            "Pengguna diaktifkan lagi",
	"member.admin_created":          "Admin dibuat",
	"token.created":                 "Token API dibuat",
	"token.revoked":                 "Token API dicabut",
	"token.revoked_all":             "Token API dicabut massal",
	"webhook.created":               "Webhook dibuat",
	"webhook.updated":               "Webhook diubah",
	"webhook.paused":                "Webhook dijeda",
	"webhook.resumed":               "Webhook dilanjutkan",
	"webhook.secret_rotated":        "Rahasia webhook diganti",
	"webhook.deleted":               "Webhook dihapus",
	"share.page_on":                 "Halaman dibagikan",
	"share.page_off":                "Tautan halaman dimatikan",
	"share.task_on":                 "Task dibagikan",
	"share.task_off":                "Tautan task dimatikan",
	"stakeholder.added":             "Stakeholder ditambah",
	"stakeholder.changed":           "Stakeholder diubah",
	"stakeholder.deleted":           "Stakeholder dihapus",
	"stakeholder.imported":          "Stakeholder diimpor",
	"project.created":               "Proyek dibuat",
	"project.renamed":               "Proyek diganti nama",
	"project.archived":              "Proyek diarsipkan",
	"project.unarchived":            "Proyek dikembalikan dari arsip",
	"project.settings_changed":      "Pengaturan proyek diubah",
	"project.member_added":          "Anggota proyek ditambah",
	"project.member_removed":        "Anggota proyek dikeluarkan",
	"page.deleted":                  "Halaman dihapus",
	"page.restored":                 "Halaman dipulihkan",
	"page.purged":                   "Halaman dihapus permanen",
	"task.deleted":                  "Task dihapus",
	"task.bulk_archived":            "Task diarsipkan massal",
	"import.done":                   "Data diimpor",
	"admin.after_restore":           "Pemulihan database (after-restore)",
	"audit.viewed":                  "Log audit dilihat",
	"audit.exported":                "Log audit diekspor",

	// Task activities (the per-task history), as "task.<kind>".
	"task.created":                 "Task dibuat",
	"task.status_changed":          "Status task diubah",
	"task.assignee_added":          "Penanggung jawab ditambah",
	"task.assignee_removed":        "Penanggung jawab dilepas",
	"task.comment_added":           "Komentar ditambah",
	"task.archived":                "Task diarsipkan",
	"task.unarchived":              "Task dikembalikan dari arsip",
	"task.imported":                "Task diimpor",
	"task.confirmation_sent":       "Konfirmasi dikirim ke pemohon",
	"task.email_failed":            "Email ke pemohon gagal",
	"task.intake_accepted":         "Permintaan intake diterima",
	"task.intake_declined":         "Permintaan intake ditolak",
	"task.intake_snoozed":          "Permintaan intake ditunda",
	"task.intake_reopened":         "Permintaan intake dibuka lagi",
	"task.intake_duplicate":        "Permintaan intake duplikat",
	"task.requester_email_skipped": "Email pemohon dilewati",
	"task.attachment_added":        "Lampiran ditambah",
	"task.attachment_removed":      "Lampiran dihapus",
	"task.module_added":            "Modul ditambah",
	"task.module_removed":          "Modul dilepas",
	"task.start_changed":           "Tanggal mulai diubah",
	"task.estimate_changed":        "Estimasi diubah",
	"task.parent_changed":          "Induk task diubah",
}

// Groups are the filter groups: the part of the action before the dot.
var Groups = []struct{ ID, Label string }{
	{"auth", "Masuk dan password"},
	{"member", "Anggota"},
	{"token", "Token API"},
	{"webhook", "Webhook"},
	{"share", "Tautan publik"},
	{"stakeholder", "Stakeholder"},
	{"project", "Proyek"},
	{"page", "Halaman"},
	{"task", "Task"},
	{"import", "Impor"},
	{"admin", "Admin"},
	{"audit", "Log audit"},
}

// Label is the Indonesian name of action.
func Label(action string) string {
	if l, ok := Labels[action]; ok {
		return l
	}
	return action
}

// actionsMatching lists the actions whose Indonesian name or code contains
// needle (case-insensitive), for the text filter.
func actionsMatching(needle string) []string {
	needle = strings.ToLower(needle)
	var out []string
	for a, l := range Labels {
		if strings.Contains(strings.ToLower(l), needle) || strings.Contains(a, needle) {
			out = append(out, a)
		}
	}
	sort.Strings(out)
	return out
}

// kindOfActivity turns "task.<kind>" back into the activities.kind.
func kindOf(actions []string) []string {
	var out []string
	for _, a := range actions {
		if k, ok := strings.CutPrefix(a, "task."); ok {
			out = append(out, k)
		}
	}
	return out
}

// detail is the short Indonesian line under an event: what the data holds, in
// a fixed order. Names and titles are the target's label, not repeated here.
func detail(data map[string]any) string {
	s := func(k string) string {
		switch v := data[k].(type) {
		case string:
			return v
		case float64:
			return fmt.Sprintf("%d", int64(v))
		case bool:
			if v {
				return "ya"
			}
			return "tidak"
		case []any:
			parts := make([]string, 0, len(v))
			for _, x := range v {
				parts = append(parts, fmt.Sprint(x))
			}
			return strings.Join(parts, ", ")
		}
		return ""
	}
	var parts []string
	add := func(label, v string) {
		if v != "" {
			parts = append(parts, label+": "+v)
		}
	}
	add("Email", s("email"))
	add("Peran", s("role"))
	if f, t := s("from"), s("to"); f != "" || t != "" {
		parts = append(parts, f+" → "+t)
	}
	add("Cakupan", s("scope"))
	add("Jenis", s("kind"))
	add("Sumber", s("source"))
	add("Jumlah", s("count"))
	add("Komentar", s("comments"))
	add("Dilewati", s("skipped"))
	add("Alasan", s("reason"))
	add("Bagian", s("fields"))
	add("Berlaku (hari)", s("expires_in_days"))
	add("Tab", s("tab"))
	return strings.Join(parts, " · ")
}
