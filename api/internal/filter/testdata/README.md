`cases.json` holds the filter vectors shared by the Go evaluator (`../filter_test.go`, `TestCasesJSON`) and the web
(`web/src/lib/filter.test.ts`): `[{name, item, spec, ctx: {me_id, today, current_cycle_id, category}, want}]`.
Each `item` is the item DTO in its exact wire form: the test decodes it strictly into `items.DTO` and re-encodes it.
A new optional DTO key must be `omitempty` (ruling F3, absent when null/empty/zero) or that round trip fails; add it
to the vectors only where it is set. Names are unique; keep at least 60 cases.
