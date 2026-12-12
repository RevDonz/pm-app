# 3b Task 16c — collab: repair documents that don't fit the schema; honest `saved`; close on load refusal
Worktree /home/probersama/doni/pm-app-wt/f3b-y, branch feat/fase-3-collab @7f09337. Source: the Realtime review of T21.
1. Repair in collab (the single authority; browsers repairing would duplicate text): right after applyUpdate in admitUpdate, before the batched broadcast, and after load/takeOver.
   - Known nodes: strip marks that aren't allowed there, drop empty lists, fix nesting the schema refuses WITHOUT losing text (bold merged into a code block must not delete the block).
   - Unknown nodes: to paragraphs with their text, ONLY on load (an old web tab during a deploy must not flatten a newer version's nodes live; it locks and reloads).
   - Hostile shapes: flatten depth > the Go limit (64), wrap text at the fragment root in a paragraph. No accepted update may leave a document that Go answers with 422 or that makes y-tiptap throw.
   - Check only changed types per update (a full 2 MiB walk took 88 ms); bound the work per update; no repair loop between two collab instances or against a hostile client that keeps sending misfits (count it, then close the sender).
   - The repair is a normal Yjs transaction: undo of other users, cursors and merge with concurrent edits keep working; the result is deterministic for the same input.
2. A document Go refuses (422) must not clear "unsaved": later text of everyone would be lost on unload. Keep it dirty/retained, tell the clients `rejected`, retry after the next change (and after a repair).
3. A refusal during load (4404, 4410, 4503, 4401) closes the socket with that code; today it only sends the auth failure and the socket stays open.
4. `saved` is sent only when nothing accepted is pending; otherwise a client shows a false "Tersimpan".
5. The schema used here must match Go's pagedoc.go and the web's pageSchema.ts (node/mark names, nesting); a test compares them by reading the files when they're in the tree (they are after the lane merge).
Tests: vitest with real Yjs documents (simultaneous edits producing each misfit, hostile updates, 2 MiB size, two clients typing during a repair: no character lost or doubled), full suite twice. Report task-16c-report.md.
## Addendum from the AppSec review of T21 (proofs: /tmp/claude-1000/s/113535846256/scratchpad/t21-sec/, prototype patch.py)
6. Shapes that must never reach another client or the saver (remove or repair BEFORE the broadcast and after load): root children that aren't XmlElement (Y.Map, XmlHook; root text → paragraph), children that are neither XmlElement nor XmlText, elements named `text` or `doc`, attribute values that aren't string/boolean/finite number/null (objects, Y.Map, BigInt), depth > 64 (300 nested blockquotes around 900 KB crash the browser tab, which no web-side catch can handle).
7. collab/src/saver.ts:245: yDocToProsemirrorJSON throws on a Y.Map inside a paragraph and JSON.stringify on a BigInt: today both become `retry` without end and colleagues' later edits are never stored. After the repair this can't happen; if conversion still throws, treat it like item 2 (dirty + `rejected` + log), not as an endless retry.
8. Awareness: refuse a state whose user.name/user.color aren't strings (one member can hide all carets today).
## Addendum 2 (AppSec re-review of T21)
9. Thousands of junk marks (12,000 `bold--xxxxxxxx`, ~630 KB) still make a browser throw: strip unknown mark names on ANY update (not only on load).
10. Depth trap: an attacker prepares 61 nested quotes, a colleague types there and adds one more → their text sits at level 65; another browser's prune deletes it at its next reconnect. Flatten BEFORE accepting client deletions, so that text survives. Test this exact case with two honest clients.
