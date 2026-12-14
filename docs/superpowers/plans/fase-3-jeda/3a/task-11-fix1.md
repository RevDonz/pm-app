# 3a Task 11 — fix round 1 (UI approve after Important fixes; CR below when in)
Worktree f3a-k @812d9de. Paths in web/src/components/calendar/.
## UI — Important
1. Wrong keys at 768: BIL-20 shows as "BIL-2…" (CalendarChip.tsx:27,56-59). Two-line chips below 1024: `max-lg:h-[34px] max-lg:flex-col max-lg:items-start max-lg:gap-0 max-lg:leading-4`; line 1 the whole key alone, line 2 ✓/alert icon + title; at most 2 chips there (`max` from MonthGrid via useMediaQuery, replaces MAX_CHIPS in DayCell.tsx:42,89).
2. Category not by tint only (CalendarChip.tsx:60,75): tooltip `{KEY} {title} · {CATEGORY_LABEL}` (+ " · Lewat tenggat"); sr text ", review" / ", review, lewat tenggat"; in `list` and `row` sizes also the visible label `ml-auto shrink-0 text-xs text-muted`.
3. (Ruling, amends the spec copy) Overflow button's accessible name "+1 lainnya pada Sel, 22 Des" (`+${rest} lainnya pada ${name}`, DayCell.tsx:98), tests and calendar.spec.ts:197 with it. Day cell name stays "Sel, 22 Des, 3 task". Axe rule back on, ignoring only `[data-cal-day]` nodes (calendar.spec.ts:42).
## UI — Minor
4. Filter matches but none this month: "Tidak ada task yang cocok di bulan ini." on both widths (CalendarView.tsx:102, AgendaView.tsx:131).
5. Week strip: weekday names for out-of-month days (AgendaView.tsx:109).
6. Dark --surface-muted #181925 → #13141c; check Gantt weekends, chart hover and tokens.test.ts:123.
7. Retake the dark month screenshots with transitions off.
## Code Reviewer (Needs fixes; probes in /tmp/claude-1000/s/113535846256/scratchpad/t11-review/)
8. (Important 1) A failed create is lost silently when the day popover is already closed (DayPopover.tsx:103; useCreateItem.ts:164): snackbar with the api's message and the title, with an action that reopens that day with the text. Test: Enter, Esc, failure.
9. (Important 2) A second "Hari ini" does nothing and the page can jump later (MonthGrid.tsx:124-128): force a render as AgendaView.goToday does, or scroll at once. Test with two clicks, and that a colleague's change never scrolls.
10. (m1) A new task on a full day doesn't vanish behind "+n lainnya" once confirmed: temporary tasks sort last, or the new one stays visible for a moment (calendar.ts:62).
11. (m2) Unsent text survives a stray click: a draft per date in MonthGrid (can hold the text for item 8).
12. (m3) page.tsx:230: leave `item` out of linkKey so opening a task doesn't re-render all days (check Papan, Daftar, Tabel, Gantt links still right).
13. (m4) The "+" popover closes when readOnly turns true.
