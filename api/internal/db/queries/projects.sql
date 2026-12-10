-- name: GetProjectEventSeq :one
SELECT event_seq FROM projects WHERE id = $1;
