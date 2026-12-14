# 3a Task 13 — fix round 1 (UI approve after Important fixes; CR below when in)
Worktree f3a-g @e3dfe03. Paths in web/src/components/gantt/ (gantt.ts = web/src/lib/gantt.ts).
## UI — Important
1. Start-only bars almost vanish at Bulan (4 px): link width Math.max(g.w, 28) for start-only, label follows (GanttBar.tsx:80,116); tooltip "BIL-142 · Mulai Sel 15 Des · Belum ada tenggat" (gantt.ts:330).
2. "Hari ini" line centred in the day: `+ 0.5` before `* PX_PER_DAY[zoom]` (GanttAxis.tsx:19); adjust gantt.spec.ts:94,146.
3. Opening position: keep the order; on first open and on "Hari ini" also scroll vertically to the first row whose bar crosses today; none → the first that starts later; none → the last row. One row visible above it; the parent's row for a sub-task; no scroll if already in view, nor on zoom or live changes.
4. (Ruling, amends §5.4) Touch from 1024 px: "Di layar sentuh, Gantt hanya untuk melihat. Ubah tanggal lewat panel task."; below 1024 the current text (GanttView.tsx:23,102).
## UI — Minor
5. Inside labels need `g.w >= content + 48` (gantt.ts:164).
6. Conflict also in the left panel: TriangleAlert size-3.5 text-danger aria-hidden after the key (GanttLeftPanel.tsx:43).
7. Arrows notice moves to the legend line, ml-auto (GanttTimeline.tsx:169).
8. Legend: diamond "Hanya tenggat", fading bar "Hanya mulai", when used (GanttView.tsx:165).
9. Empty state where T14 hides "Jadwalkan" (phones): "Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat di panel task."
10. Screenshots of start-only bars at Minggu and Bulan, light and dark.
## Code Reviewer (Approved on condition of item 11)
11. (Important, ruling) ONE roving tab stop for the timeline instead of one per bar: ↑/↓ between bars, Home/End first/last; the stop is the last focused bar, else the first visible one; keep it mounted with the `pinned` mechanism. role="grid" like Tabel so screen readers pass the arrow keys through. Hint and `?` overlay gain "↑/↓ pindah task"; change the Tab loop in gantt.spec.ts:266.
12. (m1) DOM geometry is barely protected: unit tests for firstSaturday/firstMonday; one E2E per scale that a bar's left edge equals its date's tick; one that an arrow starts and ends at its bars' edges. Prove with the reviewer's 7 surviving mutants (weekend shading, week gridlines, header ticks, today line, bar, row, arrow offset).
13. (m2) The 500 limit takes conflict arrows first (gantt.ts:252-272).
14. (m3, ruling, amends R21) No "Bentrok"/"diblokir oleh" on a done or cancelled blocked task (gantt.ts:194-208).
15. (m4, ruling) Zoom change keeps today in place when it is visible, else the centre (not the left edge).
16. (m5) pm:gantt-arrows: clear the previous measure before adding one.
17. (m6) The "Sebagian panah…" live region stays rendered (not empty:hidden).
18. (m8) Read virtualizer.getVirtualItems() before virtualizer.range (GanttTimeline.tsx:105).
19. Unit test for the midnight rollover.
