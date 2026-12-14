# 3a Task 10 — fix round 1 (CR Needs fixes; UI APPROVED WITH FIXES)
Worktree f3a-w, branch feat/fase-3a-web @945ea38; paths under web/src/components/sheet/ unless said otherwise. Reviewer's probes: /tmp/claude-1000/s/113535846256/scratchpad/t10-review/ (both Important fixes were tried there).

## Important
1. (CR 1) An editor the user never changed must not write. An untouched editor follows the live value: useCellEdit.ts:382, after the `value === o.seen` check: `if (!o.touched) return set({ ...o, seen: value, draft: firstDraft(sync.getState().items.get(o.itemId)!, o.col) });` Also: committing an untouched editor sends no request at all. Tests: Judul open + remote rename + Tab → no PATCH; Status open + remote move + Tab → no POST /move.
2. (CR 2) A commit waiting for an earlier save acts on the wrong editor (useCellEdit.ts:298-333). Each opening gets a session number; leave() while busy sets `left: true`; after `await earlier`: `if (!now || now.session !== o.session) return; if (now.left) then = "none";`. Tests: both reproduced cases (half-typed text saved; focus pulled back into the grid).
3. (UI I1) Phone remote note never mentions Esc (useCellEdit.ts:60,387): text/date "… Simpan untuk menimpanya, atau Batal untuk memakai nilai baru."; single choice without buttons "… Pilih untuk menimpanya, atau tutup untuk memakai nilai baru."
4. (UI I2) Right fade in dark: add `[[data-theme=dark]_&]:from-overlay` (SheetView.tsx:424).

## Minor
5. (CR 3) Dragging to select text on the selected cell doesn't open the editor: skip when window.getSelection() is not collapsed (SheetView.tsx:257). Click-to-edit on the selected cell stays (ruling).
6. (CR 4) Tanggal mulai and Tenggat share ONE waiting key (useCellEdit.ts:266), the api checks them against each other. Test.
7. (CR 5) Reset changedBy after each comparison.
8. (UI M1) Fade hidden while an editor is open at 768–1023: `md:max-lg:peer-has-[[data-editing]]:hidden`.
9. (UI M2) The check mark shows the item's SAVED value; the highlight follows the arrows (editors.tsx:185).
10. (UI M3) Estimasi box: 208 px for errors, 256 for notes, no jump (CellEditor.tsx:67,100).
11. (UI M4) Judul editor min 360 px (CellEditor.tsx:66) and font-semibold (editors.tsx:66).
12. (UI M5) Editable cue: `Pencil` size-3 text-muted aria-hidden at the cell's right edge on hover and focus (editable cells only; none in an archived project).
13. (UI copy) "Pilihan Anda akan digabung dengan perubahannya."
