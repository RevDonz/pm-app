package auditview

// eventsSQL: one page of audit_events UNION ALL activities, newest first, with
// what the rows point at. Both branches filter and cut at $10 rows before the
// union (the (at, id) cursor and the filters apply in each), so a page never
// reads more than twice its size. $11 and $12 switch a branch off.
//
// Parameters: $1 cursor at, $2 cursor id, $3 person, $4 group, $5 from, $6 to,
// $7 text pattern, $8 actions whose Indonesian name matches the text, $9 the
// task activity kinds among them, $10 limit, $11 audit branch, $12 task branch.
// The activity data column is never selected: it may hold the text of an edit.
const eventsSQL = `
WITH page AS (
  (SELECT a.id, a.at, a.actor_user_id, a.actor_label, a.action, a.target_type, a.target_id, a.project_id, a.data, 'audit' AS src
   FROM audit_events a
   WHERE $11::bool
     AND ($1::timestamptz IS NULL OR (a.at, a.id) < ($1::timestamptz, $2::uuid))
     AND ($3::uuid IS NULL OR a.actor_user_id = $3::uuid)
     AND ($4::text IS NULL OR a.action LIKE $4::text || '.%')
     AND ($5::timestamptz IS NULL OR a.at >= $5::timestamptz)
     AND ($6::timestamptz IS NULL OR a.at < $6::timestamptz)
     AND ($7::text IS NULL OR a.actor_label ILIKE $7::text OR a.action = ANY($8::text[]) OR a.data::text ILIKE $7::text)
   ORDER BY a.at DESC, a.id DESC LIMIT $10::int)
  UNION ALL
  (SELECT c.id, c.created_at, c.actor_user_id, coalesce(c.actor_label, ''), 'task.' || c.kind, 'task', c.item_id, c.project_id, '{}'::jsonb, 'task'
   FROM activities c
   WHERE $12::bool
     AND ($1::timestamptz IS NULL OR (c.created_at, c.id) < ($1::timestamptz, $2::uuid))
     AND ($3::uuid IS NULL OR c.actor_user_id = $3::uuid)
     AND ($5::timestamptz IS NULL OR c.created_at >= $5::timestamptz)
     AND ($6::timestamptz IS NULL OR c.created_at < $6::timestamptz)
     AND ($7::text IS NULL OR c.actor_label ILIKE $7::text OR c.kind = ANY($9::text[])
          OR EXISTS (SELECT 1 FROM work_items w WHERE w.id = c.item_id AND w.title ILIKE $7::text))
   ORDER BY c.created_at DESC, c.id DESC LIMIT $10::int)
  ORDER BY 2 DESC, 1 DESC LIMIT $10::int
)
SELECT p.id::text, p.at, p.actor_user_id, p.actor_label, p.action, p.target_type, p.target_id, p.project_id, p.data::text, p.src,
       au.name, coalesce(pr.key, ''), coalesce(pr.name, ''), pr.id IS NOT NULL,
       coalesce(wi.title, ''), CASE WHEN wi.id IS NULL THEN '' ELSE wp.key || '-' || wi.number END, coalesce(wi.deleted_at IS NULL, false),
       coalesce(pg.title, ''), coalesce(pg.deleted_at IS NULL, false), coalesce(tu.name, '')
FROM page p
LEFT JOIN users au ON au.id = p.actor_user_id
LEFT JOIN projects pr ON pr.id = p.project_id
LEFT JOIN work_items wi ON p.target_type = 'task' AND wi.id = p.target_id
LEFT JOIN projects wp ON wp.id = wi.project_id
LEFT JOIN pages pg ON p.target_type = 'page' AND pg.id = p.target_id
LEFT JOIN users tu ON p.target_type = 'user' AND tu.id = p.target_id
ORDER BY p.at DESC, p.id DESC`

// emailsSQL: one page of email_outbox, newest first. The body columns (html,
// text) and the dedupe key are never selected: they hold live link tokens.
// $6 is "sent", "failed", "queued" (queued and sending) or null.
const emailsSQL = `
SELECT o.id, o.created_at, o.sent_at, o.kind, o.to_email::text, o.subject, o.status, o.attempts, o.last_error,
       o.item_id, CASE WHEN wi.id IS NULL THEN '' ELSE wp.key || '-' || wi.number END, coalesce(wi.title, ''), coalesce(wp.key, '')
FROM email_outbox o
LEFT JOIN work_items wi ON wi.id = o.item_id AND wi.deleted_at IS NULL
LEFT JOIN projects wp ON wp.id = wi.project_id
WHERE ($1::timestamptz IS NULL OR (o.created_at, o.id) < ($1::timestamptz, $2::uuid))
  AND ($3::timestamptz IS NULL OR o.created_at >= $3::timestamptz)
  AND ($4::timestamptz IS NULL OR o.created_at < $4::timestamptz)
  AND ($5::text IS NULL OR o.to_email::text ILIKE $5::text OR o.subject ILIKE $5::text OR o.kind ILIKE $5::text)
  AND ($6::text IS NULL OR CASE $6::text WHEN 'queued' THEN o.status IN ('queued', 'sending') ELSE o.status = $6::text END)
ORDER BY o.created_at DESC, o.id DESC
LIMIT $7::int`
