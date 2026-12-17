package audit

// Actions is every action name the app writes. The viewer labels them in
// Indonesian (web/src/lib/audit.ts) and docs/audit-log.md lists them.
var Actions = []string{
	"auth.login_ok", "auth.login_failed", "auth.logout",
	"auth.password_reset_requested", "auth.password_reset_done", "auth.password_changed",
	"member.invite_created", "member.invite_accepted", "member.role_changed", "member.deactivated", "member.reactivated", "member.admin_created",
	"token.created", "token.revoked", "token.revoked_all",
	"webhook.created", "webhook.updated", "webhook.paused", "webhook.resumed", "webhook.secret_rotated", "webhook.deleted",
	"share.page_on", "share.page_off", "share.task_on", "share.task_off",
	"stakeholder.added", "stakeholder.changed", "stakeholder.deleted", "stakeholder.imported",
	"project.created", "project.renamed", "project.archived", "project.unarchived", "project.settings_changed", "project.member_added", "project.member_removed",
	"page.deleted", "page.restored", "page.purged",
	"task.deleted", "task.bulk_archived",
	"import.done",
	"admin.after_restore",
	"audit.viewed", "audit.exported",
}
