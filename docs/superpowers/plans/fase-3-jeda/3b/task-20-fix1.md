# 3b Task 20 — fix round 1 (CR Approved with Minors; UI APPROVED WITH FIXES)
Worktree f3b-w @51915ed. T21's agent works in the same worktree on new files (components/pages/{pageSchema,PageContent}*, lib/collab*, package.json): leave those alone, commit with explicit paths.
## UI
1. (I1) Tabs at 768: ROW `md:gap-0 lg:gap-1`, link `md:px-2 lg:px-3` (ProjectTabs.tsx:43-44,98) — all seven must fit incl. the Intake badge; measure in an E2E or a test page. At 390: `scroll-px-12 md:scroll-px-0` on ROW so the next chip peeks in.
2. (I2) OpenBy moves to the second line, title keeps its width (PageRow.tsx:109-124): `<div className="flex items-center gap-2"><p title={changed} className="min-w-0 flex-1 truncate text-xs text-muted">{changed}</p>{openBy && <OpenBy people={openBy} />}</div>` at every width.
3. (M1) Move dialog focuses the first AVAILABLE target (MovePageDialog.tsx:36).
4. (M2) Below 768: `Tidak ada halaman berjudul "{q}". Cari isi halaman lewat ikon cari di atas.`
5. (M3) Right-hand **Halaman baru** at ≥ 1280: variant="secondary" (PagesShell.tsx:284).
6. (M4) No subtitle in the drawer (PagesShell.tsx:187).
## Code
7. (CR 1, 2) Radix row menu mounted on first use; Link prefetch={false}. Report the mount time for 1,000 pages before/after, also in a production build if cheap.
8. (CR 3) Hapus awaits queued moves first.
9. (CR 4) A deleted page must not reappear after 5 s while the socket is down: a `removed` confirmation for pages like the one for items (ProjectSync.ts: keep it minimal, T19's tests stay green).
10. (CR 5) Snapshot failure with a page open: the error with **Coba lagi** is visible on phones and at 768–1279 (PagesShell.tsx:260; [id]/page.tsx is replaced by T22, but fix it there too if trivial).
11. (CR 7) Keep the presence map when its content is equal.
12. (CR 8) A refused delete of the open page keeps the user on it.
Ruling: "Pindahkan ke…" offers top-level pages that already have sub-pages (brief), not the literal §5.6.9.
