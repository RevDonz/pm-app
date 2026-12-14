# 3b Task 21 — fix round 1 (reviews: CR Approved; AppSec and Realtime below when in)
Worktree f3b-w @71f5034; commit with explicit paths (T20's author works there too).
## From the Code Reviewer
1. Unsaved text must not hide behind "Hanya baca" (collab.ts:54): mode read AND unsynced changes → `rejected` banner ("Perubahan terakhir tidak bisa disimpan." with the copy button). Put the rule into lib/collab.ts now (pure, tested); T22 wires it.
2. collab.ts:62-63: chipFor gets a flag for full/rejected: on a full page no "Menyimpan…", after a 1009 close no "Menyambung ulang…".
3. collab.ts:21: drop lastSavedRev from CollabInput or say only the hook uses it.
4. Test MAX_DEPTH at its edge: misfit block with text at depth 64 (kept) and 65 (dropped); the "limits both sides write down" check also reads the web side for depth.
5. collab.test.ts: read mode × unsynced; tones of offline and busy; close codes and message names compared with collab/src/limits.ts and stateless.ts by reading the files (skip with a clear message if collab/ isn't in the tree yet; it is after the lane merge).
6. pageSchema.ts:44 comment: 2 of 400,000 generated links are accepted by the web and refused by Go; if a small change makes the web equal or stricter, do that instead.
## From the Realtime reviewer
7. Read mode and collabDisabled must not hide `unsynced` changes: warning + copy (same rule as item 1, for both).
8. chipFor: `connected` means SYNCED, not socket open (else 4503/4429 loops reset the 30 s warning): name and document the input accordingly.
9. 1009 also means one message > 1 MiB, not only a full page: closeAction/banner copy must not claim "batas 2 MB" for it unless page_full was said.
10. `saved` clears the chip only when the provider's unsynced count is 0.
11. pageExtensions/notes for T22: enableContentCheck on, what onContentError must do (lock this client, show the read-only copy, unlock when the content fits again).
## From AppSec (the XSS gate holds; H1 + L1–L3)
12. (H1) Second layer in the browser: prune the fragment before y-tiptap binds and in beforeObserverCalls for remote transactions — ONLY deletions (idempotent across browsers), only for shapes a normal client can't make: root children that aren't XmlElement, children neither XmlElement nor XmlText, elements named `text`/`doc`, attribute values that aren't string/boolean/finite number/null, depth > 64. Prototype: /tmp/claude-1000/s/113535846256/scratchpad/t21-sec/patch.py (review it, don't paste it). Collab repairs first (T16c), so text is lost here only if collab didn't. Tests with AppSec's documents.
13. (L1) The awareness filter rejects a non-string name or colour (pageSchema.ts:323-326, orNone).
14. (L2) Documents Go accepts must not freeze the tab: 1.9 MB at depth 61 takes 5–10 s, 31 nested tasks 12 s in the editor: cap the visual indentation (e.g. from level 8 on) and measure again.
15. (L3) Refuse `@` in the authority of http(s) links (pageSchema.ts:54). The Go side (SafePageHref) gets the same rule and vectors from another agent; keep the shared vector file in step.
Note for T22: node.attrs still holds raw values: check getAttributes("link").href with isAllowedPageHref before showing or opening it.
