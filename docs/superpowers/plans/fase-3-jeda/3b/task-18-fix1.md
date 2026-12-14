# 3b Task 18 — fix round 1 (AppSec: fix M1, M2 before deploy; CR below when in)
Worktree f3b-p @e06896e. Static checks only (ruling F-2).
1. (AppSec M1) collab can reach services on the VM host through the bridge gateways (.1): on `collab`, `collab_edge` and `backend` add driver_opts `com.docker.network.bridge.gateway_mode_ipv4: isolated` (Engine ≥ 28.0; VM has 29.10.2 → README:8). Correct README:111 (host processes no longer reach 8790, 1235, Postgres by container IP: check that backup.sh, smoke.sh and the healthchecks don't need that). Rehearsal check: from collab `nc -w 3 172.30.82.1 443` must fail.
2. (AppSec M2) README leak/restore guidance (README.md:435,520): also rotate SMTP_PASSWORD and POSTGRES_PASSWORD (ALTER USER + .env, in the right order); a restore revives revoked sessions and old password hashes → for incidents `DELETE FROM sessions` before `up` and reset the affected passwords.
3. (AppSec L1) collab: pids_limit 128, cpus 1.0, tmpfs /tmp:size=16m (check against T16's measurements).
4. (AppSec L2) Document that :8781 also listens on the `collab` network (accepted).
5. (AppSec L3) Pin the base image by digest (and say how to update it).
## Code Reviewer (Needs fixes: README only)
6. (Important 1) Repeating step 1 destroys the rollback point (README.md:375-379): tag from the RUNNING containers (`docker inspect -f '{{.Image}}' pm-app-api-1`, same for web), refuse to overwrite an existing commit file/tag, and say when to delete it on purpose.
7. (Important 2) The live stack is Fase 2: one path "Langsung dari Fase 2 ke Fase 3" at the top (skip the 3a checklist; migrations run in one go; rollback to Fase 1.1 is then impossible). Write it so T26 (3c) can extend the same single path to 0030 instead of adding a third checklist.
8. (m1) If the api isn't healthy in ~70 s, collab is created but never started: once the api is healthy run `$DC up -d` again (README.md:410).
9. (m2) Check `df -h` before the backup (README.md:387) with a concrete minimum.
