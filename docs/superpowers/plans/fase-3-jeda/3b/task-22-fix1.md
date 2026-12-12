# 3b Task 22 — fix round 1 (AppSec below; CR and Realtime when in)
Worktree f3b-w @f214185.
## AppSec (not approved until 1)
1. (M1) One person's unsent text can be sent under another account: collabSession.ts connect() and token() fetch a collab token with whatever cookie the browser has now and never check that it belongs to this.userId (reproduced: Sari types while collab is unreachable, Budi signs in from another tab, collab returns → Sari's text goes out on Budi's token, also after she left the screen; it also gets past her own logout/revocation). Fix: the collab-token answer carries `user_id` (api: small addition in api/internal/pages, on lane P; the token's uid claim works meanwhile); a mismatch = session ended, in BOTH places; the unsent text stays copyable only for its owner. Tests for all three leaks.
2. (L1) copyAsText.ts: type checks before String/Number on attrs ({toString:1} throws); the button catches errors and says so.
3. (L2) transformPasted cleans attribute values (crafted data-pm-slice).
