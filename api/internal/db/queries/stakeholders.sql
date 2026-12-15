-- name: ListStakeholders :many
SELECT id, name, email FROM stakeholders ORDER BY lower(name), email;

-- name: CreateStakeholder :one
INSERT INTO stakeholders (id, name, email) VALUES ($1, $2, $3) RETURNING id, name, email;

-- name: UpdateStakeholder :one
UPDATE stakeholders SET name = $2, email = $3, updated_at = now() WHERE id = $1 RETURNING id, name, email;

-- name: DeleteStakeholder :execrows
DELETE FROM stakeholders WHERE id = $1;

-- name: AddStakeholderIfNew :execrows
INSERT INTO stakeholders (id, name, email) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING;
