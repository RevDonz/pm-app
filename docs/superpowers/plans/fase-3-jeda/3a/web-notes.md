# Notes for the Fase 3a web lane (T9–T16), from T3/T4/T8 and their reviews

## Enabling a layout (T9 Tabel, T11 Kalender, T13 Gantt)
1. `web/src/lib/layouts.ts`: add the value to `ENABLED_LAYOUTS` (keep the order of `LAYOUTS`).
2. `web/src/app/(app)/p/[key]/page.tsx`: add its branch to the `layouts` map. Without it `tsc` fails (`make test-web`): the map is `Record<EnabledLayout, …>`.

Nothing else needs a list edited. The switcher, the palette's "Ke …", the G chords, the `?` overlay, and the assertions in `layouts.test.ts`, `shortcuts.test.ts`, `CommandPalette.test.tsx`, `layouts.spec.ts` and `header.spec.ts` all read the registry. `useSavedViews.test.tsx` mocks `isEnabledLayout` so that gantt stays "not built yet"; leave it.

Also for each layout:
- Render `QuickAdd` (`data-quick-add`) in it, except in an archived project: `N`, the palette's "Buat task baru" and `EmptyProject` depend on it (UI design review I1).
- `boardFills` in page.tsx is for Papan only; a layout that fills the viewport has to opt in there.
- Pass toolbar controls through `FilterBar layoutControls` (icon only below 1280) and, on phones, `PhoneFilterBar more` (Radix `Menu.Item`s). No fourth toolbar line at 768–1279, two lines at 1280.
- `layouts.spec.ts` measures the toolbar with all five layouts through `window.__pmOfferedLayouts` (dev only, compiled out of production). Extend that test with the new layout's controls. When all five are enabled, remove the override from `lib/layouts.ts`, the page (`offeredLayouts()` → `ENABLED_LAYOUTS`) and the spec.

## Writes from a layout (T9/T10 cells, T12 Kalender, T14 Gantt): `useItemPatcher`
- It refuses temp ids (`tmp-…`, code `temp_item`) and writes during a resync (code `resyncing`). It does **not** know about read-only tasks: gate on `itemReadOnly(item, projectArchived)` (`lib/readOnly.ts`) and offer no edit or drag there.
- **Urungkan only after the first `{ ok: true }`.** Show the snackbar with Urungkan when the save resolved ok, never on the optimistic change: an undo sent before the answer races the save it undoes.
- **Assignee, label and module ids: build the list from `sync.getState()` at commit time**, not from the rendered item or from when the editor opened. The PATCH replaces the whole list, so a stale one drops what someone else added meanwhile.
- **Two PATCHes in flight for the same field are not serialised.** The order in which the server takes the row lock decides the final value, not the order of the clicks. If a layout can send a second edit of the same field before the first answer, hold it back or disable that field until the first resolves.
- Status never goes through it: `useMoveItem` + `useWorkflowDialogs`.

## Esc and nested dialogs
- Radix makes a new dialog the top Esc layer one render after it shows. Until then Esc still closes the layer below. The palette and the `?` overlay take Esc in a window capture listener for that reason. Anything new that opens over the task panel from a single key needs the same care.

## Shared states and colours (T4)
- `LoadFailed`, `EmptyState` (`role="status"` when it replaces a list that just loaded), `Skeleton` (no default radius: pass `rounded-*`). `cn()` does not merge Tailwind classes, so `className` there is for layout only.
- Text on a category colour: `CATEGORY_TINT_CLASS` (15 % tint + `text-text`), never white on a fill. Bars without text: `CATEGORY_TOKEN`; closed categories at `MUTED_CATEGORY_OPACITY`, Dibatalkan also `.cat-hatch` / `HatchPattern`.

## Menus
- Radix names a menu after its trigger: `aria-labelledby` beats `aria-label`. Pass `aria-labelledby={undefined}` on `Menu.Content` when the menu has its own `aria-label`.

## Gantt (T13, T14), for T16
- `components/gantt`: `GanttView` (data, quick add, notices, Jadwalkan) → `GanttTimeline` (scroll box, virtualiser, tab stop, arrows, drafts) → `GanttRow` (memo, in GanttBar.tsx: left cell + bar). Every `GanttRow` prop is a primitive or a stable object; keep it that way, or each event renders every row.
- Sideways: `useTimelineScroll` owns the scroll box's ref and is the only writer of `scrollLeft` (`toToday`, `reveal`, `scrollBy`; `dayAt(clientX)` is the date under a pointer).
- x in px starts at the first day of the range (`range`: grown for a bar being moved, stretched to fill the box), right of `--gantt-panel`.
- It is a `role="grid"` with one roving tab stop. The stop's row stays mounted while scrolled away; a removed task hands the focus to its neighbour.
- Dates not saved yet are `drafts` in `useSchedule`. Save only through its `commit(id, key, from, to)`: it holds a second change back while the first is on its way, and sends nothing if the task no longer has the `from` dates.
- `describedBy` on `TaskLink`, not `aria-describedby`: Radix adds an open tooltip's id to the latter, and the bar would be read twice.
- Breakpoints: `min-[90rem]`, not `min-[1440px]`. Tailwind cannot order px against `md` (rem).
- `pm:gantt-arrows` is measured only when dates, rows, relations or the drawn window (steps of 512 px / 8 rows) change.

## Kalender (T11) and what it changed for everyone
- `useCreateItem(...)` returns `create(text, statusId, extra?: CreateExtra)`: `{ parent_id, cycle_id, module_id, due_date }` instead of positional arguments. `ListViewProps.onQuickAdd` takes the same `extra`.
- `Popover` works without a trigger: `open` + `anchorTo` (a stable function, or it is placed again on every render) + `onCloseAutoFocus` (Radix leaves the focus on `<body>` otherwise).
- A task chosen in a popover or sheet opens from its `onCloseAutoFocus`, after the focus went back to the opener: ItemPanel remembers the element that has the focus when it opens (`DayPopover`, `AgendaView`).
- A grid whose tab stop is a date: the URL answers a month change a render or two later, so keys count from the state (`active`), not from the cell on screen, and the focus waits for the new month (`MonthGrid`).
