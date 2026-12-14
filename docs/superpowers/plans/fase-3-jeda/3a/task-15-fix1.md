# 3a Task 15 — fix round 1 (UI approve after Important fixes; CR below when in)
Worktree f3a-w @67a5c1e. Paths in web/src/components/analytics/ unless stated.
## UI — Important
1. Card group captions ABOVE each <dl> (`text-xs font-semibold text-muted`), bigger gap between groups (`lg:gap-6`/`md:gap-6`), StatCards.tsx:14,25. Project page: "Saat ini, di papan" and "{90 hari terakhir}, termasuk arsip".
2. Summaries of the three charts that ignore the range start with "Saat ini: " (AnalyticsScreen.tsx:206,214,227), e.g. "Saat ini: 1.017 task di papan. Terbanyak: Selesai (292)."
3. (Ruling, amends §5.5 copy) Empty states: Kategori "Belum ada task di papan."; Penerima "Tidak ada task terbuka."; Label "Tidak ada task terbuka yang berlabel." (AnalyticsScreen.tsx:207,215,228). The range text stays only for range charts.
4. Dibatalkan line: skip segments where both ends are 0 (its halo hides the column feet; ColumnPlot.tsx:175-180).
5. "Tanpa penerima" is not a person: "Terbanyak: Seed 3 (71). Tanpa penerima: 166."; that row last, outside topN, token var(--cat-backlog).
6. Dark `--chart-3`: #ff9b6a → #ff8f1f (tokens.css:98); keep the rest; the token tests/contrast checks of T4 stay green.
## UI — Minor
7. Filter count "Menampilkan 1.017 dari 1.017 task di papan" with formatNumber, via a `countNoun` prop (FilterBar.tsx:373,416); visible noun here also below 1280. The thousands separator applies to every FilterBar.
8. Velocity summary "Siklus 12: direncanakan 8 poin, selesai 6 poin." (VelocityChart.tsx:14).
9. Value labels vs the line at 30 hari: `names &&` in capped (ColumnPlot.tsx:85).
10. Drop items-start (AnalyticsSkeleton.tsx:6).
11. Cross-project table: visible line above it "Terbuka dan Lewat tenggat: saat ini. Dibuat dan Selesai: {90 hari terakhir}." (OverviewScreen.tsx:80); phones max-md:w-36 (line 113).
12. Bar tooltip only when it adds something: points or a truncated name (HBarChart.tsx:80).
13. Table at 390: max-sm:tracking-normal (DataTable.tsx:28).
14. Evidence: retake the filter screenshots with Prioritas (every F3O1 task is a Bug); six long cycle names at 390 must not break mid-word (ColumnPlot.tsx:220).
## Code Reviewer (Needs fixes; probes in /tmp/claude-1000/s/113535846256/scratchpad/t15-review/)
15. (Important 1) Clearing a filter that had no matches says "Belum ada task untuk dianalisis." in a project with tasks (AnalyticsScreen.tsx:158): use the SHOWN report's filter: `filtered ? <NoFilterMatches …>` without `&& isFilterActive(spec)`. Test the case, also with a failing follow-up request.
16. (Important 2) No test ties the report to the page: assignee bars showing `done`, shuffled table columns, doubled label values and Lewat tenggat forced to 0 all passed. One unit test renders AnalyticsScreen (and one OverviewScreen) with a full report of DISTINCT non-zero numbers: 17 people, one with open 0/done 3, labels, points, overdue; check cards, bars, tables. E2E handBuilt gets an assignee, a label, an estimate and a past due date. Prove it with the reviewer's four mutations.
17. (m1) Covered by items 1 and 7 (captions say "termasuk arsip" / "di papan"); OverviewScreen.tsx:55 too. Update the E2E's exact match on "90 hari terakhir".
18. (m2) isEmptyReport also requires velocity.cycles.length === 0 (lib/analytics.ts:66).
19. (m3) The assignee card keeps its table button when nobody has open tasks but someone finished some (AnalyticsScreen.tsx:215).
20. (m4) Row links in /analytics carry the range (range or from/to) (OverviewScreen.tsx:112).
21. (m5) Non-zero columns at least 2 px (ColumnPlot.tsx:167-169).
22. (m6) No automatic retry for the client timeout (status 0, code timeout) (lib/analytics.ts:268).
23. (m7) 422 shows the api's message (states.tsx:31).
24. (m8) Pressing the active bucket sends nothing (lib/analytics.ts:287).
