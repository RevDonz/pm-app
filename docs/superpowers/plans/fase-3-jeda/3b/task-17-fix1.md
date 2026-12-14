# 3b Task 17 — fix round 1 (AppSec approve + 1 Medium; CR below when in)
Worktree f3b-p @41a67d4.
1. (AppSec M1, older than T17) Dev/E2E api and web listen on ALL interfaces of a VM with a public IP, with the admin password in git: HTTP_ADDR=127.0.0.1:8781 in `make api`, E2E_API_ENV and scripts/perf-board.sh; `next dev -H 127.0.0.1` / `next start -H 127.0.0.1` wherever dev, E2E and perf start the web. Check that Caddy dev and Playwright still reach them.
2. (AppSec L1) yclient.ts:12 refuses a COLLAB_WS_URL whose host isn't loopback.
3. (AppSec L2) umask 077 in scripts/e2e.sh (session cookie and logs are 664 today).
## Code Reviewer (Needs fixes: item 4 only)
4. (Important) scripts/e2e.sh:83-92: a second `make e2e` during the first one's reset/build resets its database and its cleanup deletes the first one's .e2e-api, pid and stop files. Before line 83 take `flock -n` on a FIXED path outside the worktree (ports and pm_e2e are shared across worktrees; a path different from the controller's lock), say who holds it, close the descriptor for background children, and clean up only what this run created. Test with two runs 1.5 s apart (stub servers on shifted ports, as the reviewer did).
5. (m1) Check 8782 too (Playwright has reuseExistingServer: true and would silently test another worktree's web).
6. (m2) scripts/e2e-api.sh:28-29: use jobs -pr like e2e-collab.sh.
7. (m3) scripts/e2e.sh:58: `touch … || true` so a full disk can't stop the cleanup.
8. (m4) collab-contract.spec.ts:131,198,218: the 2 s debounce assumption gets the same clear message in all three.
9. Rerun the contract spec and make test-api on a clean tree once T13's agent has committed.
