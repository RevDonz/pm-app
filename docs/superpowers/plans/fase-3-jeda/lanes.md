# Fase 3 lanes (controller map; base daf8593)
| Lane | Worktree | Branch | Plan tasks (serial) | Current | Agent id |
|---|---|---|---|---|---|
| 3a S | wt/f3a-s | feat/fase-3a-seed | T2 | DONE (merged ea2195d) | a132b613e31021230 (Database Optimizer, sonnet) |
| 3a B | wt/f3a-b | feat/fase-3a-api | T1 → T5 → T6 → T7 | T5 (T1 merged) | T1 ac3e938b1422f2a42; T5 a9aac495c58e7dae7 (Database Optimizer) |
| 3a W | wt/f3a-w | feat/fase-3a-web | T3 → T4 → T8 … T17 | T3 | ae6f9482f3facb755 (Frontend Developer) |
| 3b P | wt/f3b-p | feat/fase-3-pages | T1–T13, T17–T27 | T7 | T1–T6 a9dd2adabaf11e8ba; T7+ fresh Backend Architect |
| 3b Y | wt/f3b-y | feat/fase-3-collab | T14–T16 | DONE @7f09337 incl. T16b (merges into P) | ab2e50c294f7f9bb0 (Realtime Collaboration Engineer) |
| 3c P | wt/f3c-p | feat/fase-3c-principal | T1–T5 | T1 | a062862d39574f073 (Backend Architect) |
| 3c E | wt/f3c-e | feat/fase-3c-egress | T6 | DONE @5378c6b (waits for merge) | a8f76dbfb8476a7d2 (Backend Architect) |
| 3c M | wt/f3c-m | feat/fase-3c-import | T7–T11 | T7 | a72c6b667deb0029f (Backend Architect) |
Merge order into feat/fase-3 (X-1): 3a B ckpt1 (0024/25) → 3a T5 (0026) → 3b (0027, one merge with Y) → 3c P (0028) + T12 → 3c L (0029) → 3c M (0030). 3a S merges first (seed). 3a W merges after B ckpt1 etc. per its plan.
| 3c L | wt/f3c-l | feat/fase-3c-webhooks | T13–T17 | DONE @5959eae (in the integration branch) | a83abc42b0c5abc0f |
| 3b W | wt/f3b-w | feat/fase-3-pages-web | T19–T24 | T19 (base cdc22d2 = P @616e834 + feat/fase-3 @fcbbdcd) | af5b67ec0886b03ae (Realtime Collaboration Engineer) |
| 3a K | wt/f3a-k | feat/fase-3a-kalender | T11–T12 | T11 (base 945ea38) | fresh Frontend Developer |
| 3a G | wt/f3a-g | feat/fase-3a-gantt | T13–T14 | T13 (base 945ea38) | fresh Frontend Developer |
| 3c I | wt/f3c | feat/fase-3c | integration: L (P+E+L) + M + feat/fase-3, later 3b + T12; then web T20–T23 branch from it | merging | fresh Backend Architect |
| 3b X | wt/f3b-x | feat/fase-3-pages-web2 | T23–T24 | T23 (base 1ae7df9), merges into 3b W after T22 | fresh Frontend Developer |
| 3c I web | wt/f3c | feat/fase-3c | T20 → T21 (web), G36 fix (api) | T20 | fresh Frontend Developer |
| 3c X | wt/f3c-x | feat/fase-3c-import-web | T22 | base 5f4c54e, merges into feat/fase-3c | fresh Frontend Developer |

## PAUSED 2026-12-12 ~15:00 (owner: stop development, deploy what is ready, continue later; token budget low)
All agents stopped. Unfinished work saved as local WIP commits (untested, unreviewed):
- f3a-k 5f99d6c T12 (T11 fixes 0c7e27d not re-reviewed) · f3a-g 5012ce3 T14 (T13 fixes 2d78371 not re-reviewed; 15 gantt E2E reported green)
- f3b-w f214185 T22 editor: fix list task-22-fix1.md (AppSec M1 open; CR + Realtime reviews were stopped, redo) · f3b-x c151551 T23 ac7d3c5 + T24, not reviewed · f3b-y 1663186 T16d gate (release gate for the editor) · f3b-p 606dfe1 api + deploy DONE
- f3c 3ab434a T20/T21 web · f3c-x ab2bcad T22 import web · integration feat/fase-3c api review-clean @cdd8762
- Dev Caddy has /collab (owner approved, done): run collab-contract.spec without COLLAB_WS_URL.
Order when resuming: 3a K+G → T16, T17; T16d → merge P+W+X+Y → browser run of the editor, T22b, T25–T27; 3b → feat/fase-3 (0027) BEFORE 3c (0028–0030); T12, T18, T19, T23–T26; closeouts.
NEVER deploy 3c before 3b: a DB at 0030 silently skips 0027.
Next actions per stopped agent are in each plan's progress.md.
Release candidate: feat/fase-3 @c2329f8 = 3a T1–T10, T15 (Tabel + Analitik; migrations 0024–0026).

DEPLOYED 2026-12-12 15:25 (owner's request): pm.revdonz.dev = feat/fase-3 @c2329f8, DB 0026. Gates: test-api 37 ok, vitest 1768, E2E on the production build 220/224 (4 = test issues, proven). Rollback: ~/doni/pm-app-pra-3.commit (af314c0), images *:pra-fase-3, backup pm-app-deploy/backups/pra-fase-3/. smoke ok, CSP connect-src wss ok. Not checked: anything behind the login.
