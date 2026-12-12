# 3b Task 12/13 — fix round 1 (DB approve + 2 items; CR below when in)
Worktree f3b-p @20425cf; T17's agent works there too (Makefile, scripts/, web/e2e, collab/test, deploy/Caddyfile.dev): commit with explicit paths.
1. (DB, revises the earlier ruling) One revision per session start instead of two: `pages.last_hourly_revision_at timestamptz` (0027 is unmerged: edit it), written in the same UPDATE as last_shrink_revision_at and used for the "an hour has passed" test instead of the LastHourlyRevisionAt query. Tests: session start → one revision; next one after an hour; page edited once a day.
2. (DB) A/B on the bench: ydoc_state STORAGE EXTERNAL (now) vs `STORAGE EXTENDED, COMPRESSION lz4`. Ship lz4 in 0027 if WAL per save drops ≥ 30 % and the store median stays < 100 ms; report both numbers either way. Dev and prod run the same postgres:17 image (check it has lz4).
3. (DB) Report: revision size for a 128 KiB page (~300 KiB per revision, ~60 MiB per page at the 200 cap) — note it for the README (T18/T26).
LEAVE: GIN settings as they are; wal_compression = lz4 server-side goes to T18 as a deploy setting to consider.
4. (AppSec L3 on T21) richtext.SafePageHref refuses `@` in the authority of http(s) links (phishing: https://bank.co.id@evil.example) and everything the web refuses; add the vectors. Existing stored pages don't exist yet in production.
## From the Code Reviewer (T12, T13, leftovers Approved; Minors)
5. access_matrix_test.go:36-40: fail on any route whose handler isn't a plain func, unless allow-listed.
6. cmd/seedsearch/main.go:63: test that `-pages` with a `/pm` URL (unusable credentials) is refused.
7. realtime_test.go:1327: a longer deadline for the 2 s lookup-timeout step.
8. fase2_shapes_test.go:87: the header comment names what isn't recorded (progress, burndown, archived, lookup, attachments, statuses, socket frames), or add the cheap GETs.
9. pages/seed.go:216: label the 6.3 MiB as a likely lower bound (small vocabulary).
10. pages/bench_test.go:147: assert that the plan updated one row.
