# 3b Task 16d — collab: a gate before apply replaces the moving repair (ruling after the T16c reviews)
Worktree /home/probersama/doni/pm-app-wt/f3b-y, branch feat/fase-3-collab @6dd6cef. Prototype: /tmp/claude-1000/s/113535846256/scratchpad/t16c-rt/gate.mjs (and map, leafreplay, undo1, adj, hook, minadj2, twice, …). AppSec's proofs: /tmp/claude-1000/s/113535846256/scratchpad/t21-sec/ (and its T16c folder).
KEEP from T16c: honest `saved`, the 422 path (dirty + rejected), close on a refused load, the awareness checks. REMOVE: regions, replay, `parts`, live copying/moving of nodes.
## Gate (before applying any update)
- Decode once; per struct find the parent through origin, else rightOrigin, else parent, in the update or the store; iterate (no recursion, no push(...big)), memoise; inherit parentSub from the sibling. Never read pendingStructs. Skip known structs, GC, ContentDeleted; content under a deleted parent: still check its type.
- REFUSE the whole update and close the sender: another root than `default`; types other than XmlElement/XmlText; unknown node or mark names; a child its parent may never hold; attribute values that aren't string/boolean/finite number/null; embeds, subdocuments; depth > 64; origins with different parents.
- A GAP is not hostile (typing after a reconnect before sync step 2; an update following a page_full/page_busy refusal): don't apply; hold it with a limit (count, bytes, time), retry after the next admitted update, then close with a resync code.
- Close codes: hostile → the existing refused/rate code; unknown node/mark from a newer web tab after a rollback → its OWN code and reason (`schema`), so the web stops reconnecting, offers the text to copy and reloads. Document both for T22.
- Everything inside admitUpdate's try; a failed apply closes the page and reloads it from Go (never a silently broken document).
- Cost: linear in the update + O(depth); all time charged to the sender; a per-user budget over time, not per message only.
## Repair (honest misfits only; INSERTS only, never moves, copies or deletes)
A paragraph in an empty root or quote, or in an item lacking its first one; an item with a paragraph in an empty list. Use `_length`, don't walk tombstones. Settle each parent once. Undo in the browsers keeps working.
## Load
Unknown nodes → paragraphs with their text, hostile shapes flattened/dropped, without replay; a version in the hash so a changed rule re-normalises. Bounded time for 2 MB (and for 60,000 unknown nodes).
## Retention
Refused (422) pages are kept with a time limit and a log line.
## Proof
- The Realtime reviewer's randomised runs (honest: 0 refused, 0 unfit, 0 characters lost by the server; hostile: 0 stuck pages, 0 honest updates refused) as a suite with real y-tiptap/TipTap transactions, seeds printed; a longer run outside the suite.
- AppSec's proofs: crash, second root, every freeze (time limits with margin), memory.
- Vitest twice; size of repair+gate reported (target ≈ 250–350 lines).
## Addendum (from T22)
- A client that reconnects and syncs with nothing unsaved gets an answer it can show as "Tersimpan" (`saved` with the current rev) instead of waiting 12 s and comparing the stored page.
- Fix the codes and reasons for hostile/`schema`/resync closes and put them in one exported table; the web matches `schema` by reason until then.
- T16d: send the `schema` close only to the SENDER of the update (that tab never reconnects by itself).
