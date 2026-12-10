-- Delivered emails carry raw requester/invite/reset tokens in their links.
-- From now on the worker redacts a body when it marks the row sent; redact
-- the rows delivered before this migration too (spec §8.3: hashes only).
UPDATE email_outbox
SET html = '(isi email dihapus setelah terkirim)', text = '(isi email dihapus setelah terkirim)'
WHERE status = 'sent';
