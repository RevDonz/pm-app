# 3a Task 9 — fix round 1 (CR Needs fixes; UI APPROVED WITH FIXES)
Worktree f3a-w @d0e3bd5. The reviewer's harness (real SheetView + ProjectSync, 1,200 tasks): /tmp/claude-1000/s/113535846256/scratchpad/t9-review/

## Important
1. (CR 1) Every realtime event re-renders every mounted row and re-sorts all tasks: ProjectSync.compute() makes new `cycles`/`modules` Maps on each publish, so the `lookup`, `rows` and SheetRow memos never hold (SheetView.tsx:105-113, page.tsx:360-361). Keep the previous Map while its entries are the same, as the page does for `visible` (make sameEntries generic). Test with a real ProjectSync: comment.created → 0 row renders; one task changed → 1.
2. (CR 2) Reaching a sticky cell scrolls the table (header click while scrolled down jumps 88 px; Kode/Judul click while scrolled sideways snaps to 0). Use the reviewer's reveal() in place of the plain scrollIntoView (SheetView.tsx:336, used at :171 and :206):
```ts
function reveal(el: HTMLElement) {
  const box = el.closest<HTMLElement>("[data-sheet-scroller]");
  const cell = el.closest<HTMLElement>('[role="gridcell"], [role="columnheader"]');
  if (!box || !cell) return;
  const { scrollLeft, scrollTop } = box;
  el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  // Sticky cells are always in view on their own axis; scroll-padding makes the browser think otherwise.
  if (cell.getAttribute("role") === "columnheader") box.scrollTop = scrollTop;
  if (getComputedStyle(cell).position === "sticky") box.scrollLeft = scrollLeft;
}
```
   Both cases in sheet.spec.ts.
3. (UI I1) Nothing shows that more columns exist. `data-scrolled-x` / `data-more-x` on the scroller (scroll + ResizeObserver; no React state per scroll tick), then: frozen edge Judul `md:[[data-scrolled-x]_&]:shadow-[6px_0_8px_-6px_var(--overlay)]`, Kode the same with `max-md:`; right edge while data-more-x: an aria-hidden `pointer-events-none absolute inset-y-px right-px w-6 rounded-r-card bg-linear-to-l from-overlay/40 to-transparent` in a relative wrapper. Must not cover the scrollbar or the focus ring of the last cell.

## Minor
4. (UI M1) Sortable header without a direction: `<ArrowUpDown aria-hidden className="size-3 shrink-0 opacity-50" />` (SheetView.tsx:289).
5. (UI M2) Tenggat: DueChip in `<span title={formatDayMonthYear(it.due_date)}>` (SheetRow.tsx:107).
6. (UI M3) Phone Filter icon `cn("size-4", !!more && "max-[430px]:size-5")` (FilterSheet.tsx:195).
7. (UI M4) Skeleton quick-add row `h-14 md:h-12 border-b border-border` unless read-only.
8. (UI) At 768: `md:[--sheet-key:96px] md:[--sheet-title:192px]`. 1280 keeps Judul 280.
9. (CR 4) Archiving/deleting a task from its panel: focus goes to the neighbouring row in Tabel, not <main>. Test.
Ruling: the ? overlay keeps "Ubah sel"/"Batal" because T10 lands right after; T9 never ships alone.
*(plan)* copy approved by the UI Designer.
